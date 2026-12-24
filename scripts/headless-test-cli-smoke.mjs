#!/usr/bin/env node
// CLI test-runner smoke: exercises manou test list/run/job against the fixture
// tests created by the test-runner smoke. Covers EditMode pass, deliberate
// EditMode failure, PlayMode pass across reload polling, job inspection,
// pass/fail exit codes and result-page pagination (including invalid pages).
//
// Usage: node scripts/headless-test-cli-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve, basename } from "node:path";

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const exe = resolve(arg("--exe", join(process.cwd(), "target", "release", "manou.exe")));
const projectPath = resolve(arg("--project"));
const projectName = basename(projectPath);
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-test-cli-state")));
const instance = arg("--instance", "headlesstestcli");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-test-cli-smoke.json")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "180000",
  UNITY_BRIDGE_TIMEOUT: "300000",
};
const testDir = join(projectPath, "Assets", "ManoHeadlessTests");
const testScene = join(projectPath, "Assets", "ManoHeadlessTestsScene.unity");
const assertions = [];
const commands = [];
let report = null;
let failure = null;

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function run(args, timeout = 300000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout });
  return { exitCode: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
}
function runJson(args, timeout = 300000) {
  const result = run(args, timeout);
  let parsed = null;
  for (const line of result.stdout.split(/\r?\n/).reverse()) {
    if (!line.startsWith("{")) continue;
    try {
      parsed = JSON.parse(line);
      break;
    } catch {
      // keep looking
    }
  }
  return { ...result, parsed };
}
function parseToolPayload(cliResult) {
  const blocks = Array.isArray(cliResult.parsed?.content) ? cliResult.parsed.content : [];
  const text = blocks
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
  let parsedText = null;
  for (const block of blocks) {
    if (block.type !== "text") continue;
    try {
      parsedText = JSON.parse(block.text ?? "");
      break;
    } catch {
      // keep looking
    }
  }
  if (parsedText && typeof parsedText === "object") {
    return { payload: parsedText.data && typeof parsedText.data === "object" ? parsedText.data : parsedText, text, outer: cliResult.parsed };
  }
  return { payload: cliResult.parsed, text, outer: cliResult.parsed };
}
function removePath(path) {
  rmSync(path, { recursive: true, force: true });
}
function writeArgs(name, value) {
  const path = join(stateDir, `${name}.json`);
  writeFileSync(path, JSON.stringify(value), "utf8");
  return path;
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

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  removePath(stateDir);
  mkdirSync(stateDir, { recursive: true });
  assert(existsSync(testDir), "fixture test scripts exist (prerequisite: headless test-runner smoke)");
  assert(existsSync(testScene), "fixture test scene exists (prerequisite: headless test-runner smoke)");
  const registration = run(["project", "add", "--path", projectPath, "--json"]);
  assert(registration.exitCode === 0, "project registered");
  const worker = run(["worker", "start", "--project", projectName, "--mode", "batch-gpu", "--json"], 600000);
  assert(worker.exitCode === 0, "managed worker started");
  const open = run(["call", "unity_scene_open", "--project", projectName, "--args-file", writeArgs("open-scene", { path: "Assets/ManoHeadlessTestsScene.unity", discardUnsavedChanges: true }), "--json"]);
  assert(open.exitCode === 0, "test fixture scene opened (clean saved scene required by test runner)");

  const listEdit = runJson(["test", "list", "--project", projectName, "--mode", "EditMode", "--name-filter", "HeadlessAuthoringTests", "--json"]);
  commands.push({ command: "manou test list --mode EditMode --name-filter HeadlessAuthoringTests --json", exitCode: listEdit.exitCode, resultBytes: listEdit.stdout.length });
  assert(listEdit.exitCode === 0 && listEdit.parsed, "test list EditMode returned JSON and exit 0");
  assert(
    listEdit.parsed.totalTests >= 1 && JSON.stringify(listEdit.parsed.tests ?? []).includes("HeadlessAuthoringTests.EditMode_SceneAndPrefabAuthoringWorks"),
    "test list found the EditMode fixture test",
  );
  const listPlay = runJson(["test", "list", "--project", projectName, "--mode", "PlayMode", "--name-filter", "HeadlessPlayModeTests", "--json"]);
  commands.push({ command: "manou test list --mode PlayMode --name-filter HeadlessPlayModeTests --json", exitCode: listPlay.exitCode, resultBytes: listPlay.stdout.length });
  assert(listPlay.exitCode === 0 && listPlay.parsed && listPlay.parsed.totalTests >= 1, "test list found the PlayMode fixture test");

  const runPass = runJson(["test", "run", "--project", projectName, "--mode", "EditMode", "--filter", "HeadlessAuthoringTests", "--wait", "--timeout-ms", "240000", "--json"]);
  commands.push({ command: "manou test run --mode EditMode --filter HeadlessAuthoringTests --wait --json", exitCode: runPass.exitCode, resultBytes: runPass.stdout.length });
  assert(runPass.exitCode === 0, "passing EditMode run exited 0");
  assert(findKey(runPass.parsed, "status") === "succeeded", "passing EditMode run reached status succeeded");
  assert(findKey(runPass.parsed, "summary")?.passed >= 1 && findKey(runPass.parsed, "summary")?.failed === 0, "passing EditMode summary reports passed >= 1 and failed = 0");
  const passJobId = findKey(runPass.parsed, "jobId");
  assert(typeof passJobId === "string" && passJobId.length > 0, "passing EditMode run returned a jobId");

  const inspect = runJson(["test", "job", "--project", projectName, "--job-id", passJobId, "--json"]);
  commands.push({ command: "manou test job --job-id <pass-job> --json", exitCode: inspect.exitCode, resultBytes: inspect.stdout.length });
  assert(inspect.exitCode === 0 && findKey(inspect.parsed, "jobId") === passJobId, "test job inspection returned the requested job");
  assert(findKey(inspect.parsed, "status") === "succeeded", "job inspection reports succeeded after completion");

  // Two-result job (one pass, one deliberate failure) for result pagination.
  const runPaged = runJson([
    "test",
    "run",
    "--project",
    projectName,
    "--mode",
    "EditMode",
    "--filter",
    "HeadlessAuthoringTests,HeadlessFailureTests",
    "--wait",
    "--timeout-ms",
    "240000",
    "--json",
  ]);
  commands.push({ command: "manou test run --mode EditMode --filter HeadlessAuthoringTests,HeadlessFailureTests --wait --json", exitCode: runPaged.exitCode, resultBytes: runPaged.stdout.length });
  assert(runPaged.exitCode === 1 && findKey(runPaged.parsed, "status") === "failed", "combined two-test EditMode run fails on the deliberate failure");
  assert(Array.isArray(findKey(runPaged.parsed, "tests")) && findKey(runPaged.parsed, "tests").length === 2, "combined two-test EditMode run includes both results");
  const pagedJobId = findKey(runPaged.parsed, "jobId");
  const pageCall = (name, args) => {
    const result = runJson(["call", "unity_testing_get_job", "--project", projectName, "--args-file", writeArgs(`${name}.json`, args), "--json"]);
    commands.push({ command: `unity_testing_get_job ${name}`, exitCode: result.exitCode, resultBytes: result.stdout.length });
    return { ...result, ...parseToolPayload(result) };
  };
  const page0 = pageCall("page0", { jobId: pagedJobId, resultOffset: 0, resultLimit: 1 });
  assert(
    page0.exitCode === 0 &&
      page0.payload?.resultPage?.offset === 0 &&
      page0.payload?.resultPage?.limit === 1 &&
      page0.payload?.resultPage?.returned === 1 &&
      page0.payload?.resultPage?.total === 2 &&
      page0.payload?.resultPage?.hasMore === true &&
      page0.payload?.resultPage?.nextOffset === 1 &&
      Array.isArray(page0.payload?.tests) &&
      page0.payload.tests.length === 1,
    "paged job result offset 0/limit 1 returns resultPage metadata and one test",
  );
  const page1 = pageCall("page1", { jobId: pagedJobId, resultOffset: 1, resultLimit: 1 });
  const page0Name = page0.payload?.tests?.[0]?.fullName;
  assert(
    page1.exitCode === 0 &&
      page1.payload?.resultPage?.offset === 1 &&
      page1.payload?.resultPage?.returned === 1 &&
      page1.payload?.resultPage?.total === 2 &&
      page1.payload?.resultPage?.hasMore === false &&
      page1.payload?.resultPage?.nextOffset === null &&
      page1.payload?.tests?.length === 1 &&
      page1.payload?.tests?.[0]?.fullName !== page0Name,
    "paged job result offset 1/limit 1 returns the second distinct test and hasMore false",
  );
  const pastEnd = pageCall("past-end", { jobId: pagedJobId, resultOffset: 2, resultLimit: 1 });
  assert(
    pastEnd.exitCode === 0 &&
      pastEnd.payload?.resultPage?.returned === 0 &&
      pastEnd.payload?.resultPage?.hasMore === false &&
      Array.isArray(pastEnd.payload?.tests) &&
      pastEnd.payload.tests.length === 0,
    "result page past the end is empty with stable total metadata",
  );
  assert(
    page0.payload?.historyRetention?.maxJobs === 128 &&
      page0.payload?.historyRetention?.expiryMinutes === 30 &&
      page0.payload?.historyRetention?.retainedJobs >= 1,
    "job response includes history retention metadata",
  );
  const badLimit = pageCall("bad-limit", { jobId: pagedJobId, resultOffset: 0, resultLimit: 0 });
  assert(badLimit.text.includes("resultLimit must be an integer from 1 to 10000"), "resultLimit below the supported range is rejected");
  const badOffset = pageCall("bad-offset", { jobId: pagedJobId, resultOffset: -1, resultLimit: 1 });
  assert(badOffset.text.includes("resultOffset must be an integer from 0 to 2147483647"), "negative resultOffset is rejected");

  const runFail = runJson(["test", "run", "--project", projectName, "--mode", "EditMode", "--filter", "HeadlessFailureTests", "--wait", "--timeout-ms", "180000", "--json"]);
  commands.push({ command: "manou test run --mode EditMode --filter HeadlessFailureTests --wait --json", exitCode: runFail.exitCode, resultBytes: runFail.stdout.length });
  assert(runFail.exitCode === 1, "failing EditMode run exited 1");
  assert(findKey(runFail.parsed, "status") === "failed", "failing EditMode run reached status failed");
  assert(findKey(runFail.parsed, "summary")?.failed >= 1, "failing EditMode summary reports failed >= 1");
  assert(JSON.stringify(runFail.parsed.tests ?? []).includes("IntentionalFailureForRunnerReporting"), "failing job includes the failing fixture test result");

  const runPlay = runJson(["test", "run", "--project", projectName, "--mode", "PlayMode", "--filter", "HeadlessPlayModeTests", "--wait", "--timeout-ms", "300000", "--json"]);
  commands.push({ command: "manou test run --mode PlayMode --filter HeadlessPlayModeTests --wait --json", exitCode: runPlay.exitCode, resultBytes: runPlay.stdout.length });
  assert(runPlay.exitCode === 0, "passing PlayMode run exited 0");
  assert(findKey(runPlay.parsed, "status") === "succeeded", "PlayMode run succeeded across reload polling");
  assert(JSON.stringify(runPlay.parsed.tests ?? []).includes("PlayMode_RunsFramesWithoutGui"), "PlayMode job includes the fixture coroutine test result");

  const latest = runJson(["test", "job", "--project", projectName, "--wait", "--timeout-ms", "30000", "--json"]);
  commands.push({ command: "manou test job --wait --json (latest job)", exitCode: latest.exitCode, resultBytes: latest.stdout.length });
  assert(latest.exitCode === 0 && findKey(latest.parsed, "status") === "succeeded", "latest terminal test job can be inspected and waited on");

  report = {
    schemaVersion: 1,
    phase: 8,
    component: "test-cli-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      mode: "batch-gpu",
      frontend: "manou test CLI through the shared supervisor",
      pluginVersion: "2.42.0",
    },
    prerequisites: [
      "Assets/ManoHeadlessTests/* and Assets/ManoHeadlessTestsScene.unity were created by the earlier test-runner smoke.",
    ],
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    jobs: {
      editModePass: { jobId: passJobId, status: findKey(runPass.parsed, "status"), summary: findKey(runPass.parsed, "summary") },
      editModePaged: { jobId: pagedJobId, status: findKey(runPaged.parsed, "status"), summary: findKey(runPaged.parsed, "summary") },
      editModeFailure: { jobId: findKey(runFail.parsed, "jobId"), status: findKey(runFail.parsed, "status"), summary: findKey(runFail.parsed, "summary") },
      playModePass: { jobId: findKey(runPlay.parsed, "jobId"), status: findKey(runPlay.parsed, "status"), summary: findKey(runPlay.parsed, "summary") },
      inspected: { jobId: findKey(inspect.parsed, "jobId"), status: findKey(inspect.parsed, "status") },
    },
    pagination: {
      jobId: pagedJobId,
      page0: page0.payload?.resultPage,
      page1: page1.payload?.resultPage,
      pastEnd: pastEnd.payload?.resultPage,
      firstTest: page0.payload?.tests?.[0]?.fullName,
      secondTest: page1.payload?.tests?.[0]?.fullName,
      invalidLimitRejected: badLimit.text.includes("resultLimit must be an integer from 1 to 10000"),
      invalidOffsetRejected: badOffset.text.includes("resultOffset must be an integer from 0 to 2147483647"),
      historyRetention: page0.payload?.historyRetention,
    },
    commands,
    knownLimitations: [
      "This smoke covers one EditMode pass, a combined two-test EditMode job with result pagination (offset 0/1, past-end, invalid offset/limit), one deliberate EditMode failure, one PlayMode pass and job inspection; filters by category/assembly/test-name, cancellation/clearStuck, history eviction/expiry and player-build workflows remain unverified.",
      "Pagination was verified through the generic MCP tool route while the CLI test-runner operates in --wait mode; the CLI test job command itself does not expose result offset/limit flags.",
      "The fixture test scripts and test scene are prerequisites generated by the earlier PowerShell test-runner smoke; this smoke does not recreate them.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Test CLI smoke passed: ${assertions.length} assertions, PlayMode job ${findKey(runPlay.parsed, "jobId")}`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 8,
    component: "test-cli-smoke",
    status: "failed",
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    error: String(error?.stack ?? error),
    commands,
  };
  try {
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
  } catch {
    // best effort
  }
  console.error(String(error?.stack ?? error));
} finally {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
}
if (failure) process.exitCode = 1;
