#!/usr/bin/env node
// EditMode test filter smoke: creates a temporary categorized test assembly,
// then proves CLI test-run filters by assembly, category and full test name
// select the expected tests and no others. The group/class alias filter is
// covered by scripts/headless-test-cli-smoke.mjs.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, basename } from "node:path";

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const exe = resolve(arg("--exe", join(process.cwd(), "target", "release", "manou.exe")));
const projectPath = resolve(arg("--project"));
const projectName = basename(projectPath);
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-test-filters-state")));
const instance = arg("--instance", "headlesstestfilters");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-test-filters-smoke.json")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "600000",
  MANO_WORKER_STARTUP_TIMEOUT_MS: "1200000",
  UNITY_BRIDGE_TIMEOUT: "600000",
};
const filterRootRel = "Assets/ManoFilterSmoke";
const editDirRel = `${filterRootRel}/EditMode`;
const filterRoot = join(projectPath, "Assets", "ManoFilterSmoke");
const editDir = join(projectPath, "Assets", "ManoFilterSmoke", "EditMode");
const asmdefPath = join(editDir, "ManoFilterSmoke.Editor.asmdef");
const testPath = join(editDir, "ManoFilterSmokeTests.cs");
const assemblyName = "ManoFilterSmoke.Editor";
const testClass = "ManoFilterSmokeTests";
const categoryName = "ManoFilterCategoryA";
const categoryFullName = `${testClass}.CategoryFilteredTestPasses`;
const uncategorizedFullName = `${testClass}.UnCategorizedTestPasses`;
const asmdefSource = `{
  "name": "${assemblyName}",
  "rootNamespace": "",
  "references": [],
  "includePlatforms": [
    "Editor"
  ],
  "excludePlatforms": [],
  "allowUnsafeCode": false,
  "overrideReferences": false,
  "precompiledReferences": [],
  "autoReferenced": false,
  "defineConstraints": [],
  "versionDefines": [],
  "noEngineReferences": false,
  "optionalUnityReferences": [
    "TestAssemblies"
  ]
}
`;
const testSource = `using NUnit.Framework;

public class ${testClass}
{
    [Test]
    [Category("${categoryName}")]
    public void CategoryFilteredTestPasses()
    {
        Assert.Pass("category-filtered test");
    }

    [Test]
    public void UnCategorizedTestPasses()
    {
        Assert.Pass("uncategorized test");
    }
}
`;
const assertions = [];
let report = null;
let failure = null;

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function run(args, timeout = 600000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout, maxBuffer: 32 * 1024 * 1024 });
  return { exitCode: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
}
function parseJson(text) {
  for (const line of text.split(/\r?\n/).reverse()) {
    if (!line.startsWith("{")) continue;
    try { return JSON.parse(line); } catch { /* keep looking */ }
  }
  return null;
}
function runJson(args, timeout = 600000) {
  const result = run(args, timeout);
  return { ...result, parsed: parseJson(result.stdout) };
}
function findKey(value, key) {
  if (value && typeof value === "object") {
    if (Object.prototype.hasOwnProperty.call(value, key)) return value[key];
    for (const child of Object.values(value)) {
      const found = findKey(child, key);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}
function testNames(parsed) {
  const tests = parsed?.tests ?? findKey(parsed, "tests") ?? [];
  return Array.isArray(tests)
    ? tests.map((entry) => typeof entry === "string" ? entry : entry?.fullName ?? entry?.name ?? JSON.stringify(entry))
    : [];
}
function cleanupTempTest() {
  rmSync(filterRoot, { recursive: true, force: true });
  rmSync(`${filterRoot}.meta`, { force: true });
}
function jobSummary(parsed) {
  return parsed?.summary ?? findKey(parsed, "summary") ?? null;
}

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  cleanupTempTest();
  mkdirSync(editDir, { recursive: true });
  writeFileSync(asmdefPath, asmdefSource, "utf8");
  writeFileSync(testPath, testSource, "utf8");

  const registration = run(["project", "add", "--path", projectPath, "--json"]);
  assert(registration.exitCode === 0, "project registered");
  const worker = run(["worker", "start", "--project", projectName, "--mode", "batch-gpu", "--policy", "warm", "--json"], 1500000);
  assert(worker.exitCode === 0 && /"state"\s*:\s*"READY"/.test(worker.stdout), "managed batch-gpu worker is READY with temporary test assembly compiled");

  let listed = null;
  for (let attempt = 0; attempt < 30; attempt++) {
    const list = runJson(["test", "list", "--project", projectName, "--mode", "EditMode", "--name-filter", testClass, "--json"]);
    listed = list.parsed;
    if (listed && (listed.totalTests ?? 0) >= 2) break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1000));
  }
  const listedNames = Array.isArray(listed?.tests) ? listed.tests.map((entry) => typeof entry === "string" ? entry : entry.fullName ?? entry.name) : [];
  assert(listed?.totalTests === 2 && listedNames.includes(categoryFullName) && listedNames.includes(uncategorizedFullName), "temporary categorized test assembly is discovered");

  const assemblyRun = runJson([
    "test", "run", "--project", projectName, "--mode", "EditMode",
    "--assembly", assemblyName, "--wait", "--timeout-ms", "240000", "--json",
  ]);
  assert(assemblyRun.exitCode === 0 && findKey(assemblyRun.parsed, "status") === "succeeded", "assembly-filtered run succeeds");
  const assemblySummary = jobSummary(assemblyRun.parsed);
  assert(assemblySummary?.total === 2 && assemblySummary?.passed === 2 && assemblySummary?.failed === 0, "assembly filter selects both temporary tests");
  assert(JSON.stringify(testNames(assemblyRun.parsed)).includes(categoryFullName) && JSON.stringify(testNames(assemblyRun.parsed)).includes(uncategorizedFullName), "assembly-filtered result contains both test full names");

  const categoryRun = runJson([
    "test", "run", "--project", projectName, "--mode", "EditMode",
    "--assembly", assemblyName, "--category", categoryName, "--wait", "--timeout-ms", "240000", "--json",
  ]);
  assert(categoryRun.exitCode === 0 && findKey(categoryRun.parsed, "status") === "succeeded", "category-filtered run succeeds");
  const categorySummary = jobSummary(categoryRun.parsed);
  assert(categorySummary?.total === 1 && categorySummary?.passed === 1 && categorySummary?.failed === 0, "category filter selects exactly one categorized test");
  assert(JSON.stringify(testNames(categoryRun.parsed)).includes(categoryFullName) && !JSON.stringify(testNames(categoryRun.parsed)).includes("UnCategorizedTestPasses"), "category-filtered result contains only the categorized test");

  const nameRun = runJson([
    "test", "run", "--project", projectName, "--mode", "EditMode",
    "--assembly", assemblyName, "--name", uncategorizedFullName, "--wait", "--timeout-ms", "240000", "--json",
  ]);
  assert(nameRun.exitCode === 0 && findKey(nameRun.parsed, "status") === "succeeded", "full-test-name-filtered run succeeds");
  const nameSummary = jobSummary(nameRun.parsed);
  assert(nameSummary?.total === 1 && nameSummary?.passed === 1 && nameSummary?.failed === 0, "testNames filter selects exactly one exact test");
  assert(JSON.stringify(testNames(nameRun.parsed)).includes(uncategorizedFullName) && !JSON.stringify(testNames(nameRun.parsed)).includes("CategoryFilteredTestPasses"), "testNames result contains only the requested test");

  cleanupTempTest();
  assert(!existsSync(filterRoot), "temporary filter test assembly was removed after runs");

  report = {
    schemaVersion: 1,
    phase: 8,
    component: "test-filters-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      mode: "EditMode batch-gpu managed worker",
      frontend: "manou test list/run --json",
      temporaryAssembly: assemblyName,
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    results: {
      listed: { totalTests: listed?.totalTests ?? null, names: listedNames },
      assemblyFilter: { summary: assemblySummary, tests: testNames(assemblyRun.parsed) },
      categoryFilter: { category: categoryName, summary: categorySummary, tests: testNames(categoryRun.parsed) },
      testNamesFilter: { requested: uncategorizedFullName, summary: nameSummary, tests: testNames(nameRun.parsed) },
    },
    knownLimitations: [
      "Filter smoke covers EditMode test assembly, category and exact testNames filters; the class/group alias filter is covered separately by docs/evidence/phase-8/test-cli-smoke.json. PlayMode filtering was not repeated here.",
      "The temporary assembly has only two tests and is removed after the smoke; results are not a broad test-selection performance claim.",
      "Native Unity test history retention eviction/expiry remains unverified; only historyRetention metadata was previously observed in pagination evidence.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Test filters smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1, phase: 8, component: "test-filters-smoke", status: "failed",
    assertions: assertions.map((item) => item.label), assertionsPassed: assertions.length,
    error: String(error?.stack ?? error),
  };
  try { writeFileSync(reportPath, JSON.stringify(report, null, 2)); } catch { /* best effort */ }
  console.error(String(error?.stack ?? error));
} finally {
  try { spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 }); } catch { /* best effort */ }
  try { cleanupTempTest(); } catch { /* best effort */ }
}
if (failure) process.exitCode = 1;
