#!/usr/bin/env node
// Package-manager operations smoke on a disposable fixture: registry search by
// fully-qualified package id, add com.unity.memoryprofiler@1.2.2, wait through
// the post-add domain reload, confirm package info/list, remove it, wait for
// the post-remove reload and confirm it is gone. Package identity is left at
// the initial state.
//
// Usage: node scripts/headless-package-operations-smoke.mjs --exe <manou.exe> --project <disposable-fixture> --report <json>

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, basename } from "node:path";

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const exe = resolve(arg("--exe", join(process.cwd(), "target", "release", "manou.exe")));
const projectPath = resolve(arg("--project"));
const projectName = basename(projectPath);
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-package-ops-state")));
const instance = arg("--instance", "headlesspackageops");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-package-operations-smoke.json")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "900000",
  MANO_WORKER_STARTUP_TIMEOUT_MS: "1200000",
  UNITY_BRIDGE_TIMEOUT: "600000",
};
const packageName = "com.unity.memoryprofiler";
const packageVersion = "1.2.2";
const scenePath = "Assets/ManoPackageOpsSmokeScene.unity";
const manifestPath = join(projectPath, "Packages", "manifest.json");
const lockPath = join(projectPath, "Packages", "packages-lock.json");
const manifestBefore = existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : null;
const lockBefore = existsSync(lockPath) ? readFileSync(lockPath, "utf8") : null;
const assertions = [];
const results = {};
const steps = [];
let report = null;
let failure = null;
let packageAdded = false;
let packageRemoved = false;

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
function runCli(args, timeout = 1200000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024 });
  return { exitCode: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
}
let argCounter = 0;
function invokeTool(tool, toolArgs = {}, allowError = false) {
  argCounter++;
  const argsPath = join(stateDir, `${String(argCounter).padStart(2, "0")}-${tool}.json`);
  writeFileSync(argsPath, JSON.stringify(toolArgs), "utf8");
  const result = runCli(["call", tool, "--project", projectName, "--args-file", argsPath, "--json"]);
  let outer = null;
  for (const line of result.stdout.split(/\r?\n/).reverse()) {
    if (!line.startsWith("{")) continue;
    try {
      outer = JSON.parse(line);
      break;
    } catch {
      // keep looking
    }
  }
  const text = (Array.isArray(outer?.content) ? outer.content : [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
  steps.push({ tool, exitCode: result.exitCode, isError: outer?.isError === true || result.exitCode !== 0, resultBytes: text.length });
  if ((result.exitCode !== 0 || outer?.isError === true || !outer) && !allowError) {
    throw new Error(`${tool} failed (exit ${result.exitCode}): ${result.stdout.slice(0, 800)} ${result.stderr.slice(0, 400)}`);
  }
  return { outer, text, exitCode: result.exitCode };
}
function callTool(tool, toolArgs = {}) {
  const { text } = invokeTool(tool, toolArgs);
  let inner;
  try {
    inner = JSON.parse(text);
  } catch {
    throw new Error(`${tool} returned no JSON text payload`);
  }
  if (inner?.success === false) throw new Error(inner.error ?? `${tool} reported success=false`);
  return inner?.data && typeof inner.data === "object" ? inner.data : inner;
}
function isBusy(response) {
  return response.exitCode === 3 || response.outer?.code === "busy";
}
async function waitForPackageState(present, timeoutMs = 300000) {
  const started = Date.now();
  let attempts = 0;
  let sawBusy = 0;
  while (Date.now() - started < timeoutMs) {
    attempts++;
    const response = invokeTool("unity_packages_info", { name: packageName }, true);
    if (isBusy(response)) {
      sawBusy++;
      await sleep(2500);
      continue;
    }
    if (present) {
      if (response.exitCode === 0 && response.outer?.isError !== true && response.text.includes(`"name":"${packageName}"`)) {
        return { attempts, busyPolls: sawBusy, elapsedMs: Date.now() - started };
      }
    } else if (response.outer?.isError === true && response.text.includes("not found")) {
      return { attempts, busyPolls: sawBusy, elapsedMs: Date.now() - started };
    }
    await sleep(2500);
  }
  throw new Error(`timed out waiting for package ${packageName} to be ${present ? "present" : "absent"} (${attempts} attempts, ${sawBusy} busy)`);
}
function packageNames(list) {
  return (list.packages ?? []).map((item) => item.name);
}
function packageEntry(list, name) {
  return (list.packages ?? []).find((item) => item.name === name);
}

(async () => {
  try {
    spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
    rmSync(stateDir, { recursive: true, force: true });
    mkdirSync(stateDir, { recursive: true });
    const registration = runCli(["project", "add", "--path", projectPath, "--json"]);
    if (registration.exitCode !== 0) throw new Error(`project add failed: ${registration.stdout}${registration.stderr}`);
    const worker = runCli(["worker", "start", "--project", projectName, "--mode", "batch-gpu", "--policy", "warm", "--json"], 1500000);
    if (worker.exitCode !== 0) throw new Error(`worker start failed: ${worker.stdout}${worker.stderr}`);
    callTool("unity_scene_new", { discardUnsavedChanges: true });
    callTool("unity_scene_save", { path: scenePath, overwrite: true });

    const baselineInfo = invokeTool("unity_packages_info", { name: packageName }, true);
    assert(baselineInfo.outer?.isError === true && baselineInfo.text.includes("not found"), "fixture starts without the target package");
    const baselineList = callTool("unity_packages_list");
    assert(packageNames(baselineList).length === baselineList.count && !packageNames(baselineList).includes(packageName), "baseline package list does not contain the target package");
    const baselineCount = baselineList.count;

    const search = callTool("unity_packages_search", { query: packageName });
    assert(search.query === packageName && search.count >= 1 && Array.isArray(search.results), "packages/search finds the fully-qualified registry package");
    assert(search.results.some((item) => item.name === packageName && typeof item.version === "string" && typeof item.displayName === "string"), "packages/search result includes the package name, version and display name");
    const shortSearch = invokeTool("unity_packages_search", { query: "cinemachine" }, true);
    assert(shortSearch.outer?.isError === true && shortSearch.text.includes("cannot be found"), "partial display-name search is rejected in this Unity build (recorded limitation)");
    results.search = { query: packageName, count: search.count, names: search.results.map((item) => item.name), shortQueryRejected: true };

    // Failure paths before any successful mutation: removing a package that is
    // not in the manifest and adding a nonexistent package must return errors
    // without touching the manifest/lockfile or package list.
    const missingRemoveStarted = Date.now();
    const missingRemove = invokeTool("unity_packages_remove", { name: "com.mano.not-installed.package" }, true);
    const missingRemoveMs = Date.now() - missingRemoveStarted;
    assert(
      (missingRemove.exitCode !== 0 || missingRemove.outer?.isError === true) &&
        missingRemove.text.includes("cannot be found in the project manifest"),
      "removing a package absent from the manifest fails with a clear error",
    );
    const missingAddStarted = Date.now();
    const missingAdd = invokeTool("unity_packages_add", { identifier: "com.mano.nonexistent.package.xyz@1.0.0" }, true);
    const missingAddMs = Date.now() - missingAddStarted;
    assert(
      (missingAdd.exitCode !== 0 || missingAdd.outer?.isError === true) &&
        missingAdd.text.includes("cannot be found"),
      "adding a nonexistent package fails with a clear error",
    );
    const afterFailuresList = callTool("unity_packages_list");
    assert(
      afterFailuresList.count === baselineCount && !packageNames(afterFailuresList).includes("com.mano.nonexistent.package.xyz"),
      "package list is unchanged after failed add/remove",
    );
    assert(manifestBefore !== null && readFileSync(manifestPath, "utf8") === manifestBefore, "failed package operations leave Packages/manifest.json unchanged");
    assert(lockBefore !== null && readFileSync(lockPath, "utf8") === lockBefore, "failed package operations leave Packages/packages-lock.json unchanged");
    results.negativePaths = {
      missingRemove: { exitCode: missingRemove.exitCode, ms: missingRemoveMs, errorContains: "cannot be found in the project manifest" },
      missingAdd: { exitCode: missingAdd.exitCode, ms: missingAddMs, errorContains: "cannot be found" },
      packageListCount: afterFailuresList.count,
      manifestUnchanged: true,
      lockfileUnchanged: true,
    };

    let addStarted = Date.now();
    const added = callTool("unity_packages_add", { identifier: `${packageName}@${packageVersion}` });
    const addCallMs = Date.now() - addStarted;
    packageAdded = true;
    assert(added.success === true && added.name === packageName && added.version === packageVersion, "packages/add installs the requested identifier and version");
    const addWait = await waitForPackageState(true);
    const afterAddInfo = callTool("unity_packages_info", { name: packageName });
    assert(afterAddInfo.name === packageName && afterAddInfo.version === packageVersion && afterAddInfo.source === "Registry", "packages/info reports the installed package after domain reload");
    const afterAddList = callTool("unity_packages_list");
    assert(packageNames(afterAddList).includes(packageName) && packageEntry(afterAddList, packageName).version === packageVersion, "package list contains the installed package after add");
    results.add = { identifier: `${packageName}@${packageVersion}`, callMs: addCallMs, wait: addWait, installedVersion: afterAddInfo.version, listCount: afterAddList.count };

    const removeStarted = Date.now();
    const removed = callTool("unity_packages_remove", { name: packageName });
    const removeCallMs = Date.now() - removeStarted;
    packageRemoved = true;
    assert(removed.success === true && removed.removed === packageName, "packages/remove removes the package by name");
    const removeWait = await waitForPackageState(false);
    const finalList = callTool("unity_packages_list");
    assert(!packageNames(finalList).includes(packageName), "package list no longer contains the removed package");
    assert(finalList.count === baselineCount, "package list returns to the baseline count");
    results.remove = { callMs: removeCallMs, wait: removeWait, finalCount: finalList.count };

    report = {
      schemaVersion: 1,
      phase: 8,
      component: "package-operations-smoke",
      status: "pass",
      environment: {
        os: "Windows 11 x64",
        unity: "6000.6.0f1",
        mode: "batch-gpu managed worker, warm policy",
        frontend: "manou CLI generic call (native Rust routing)",
        fixture: "disposable copy of the phase-5 fixture (no extra packages)",
      },
      assertions: assertions.map((item) => item.label),
      assertionsPassed: assertions.length,
      results,
      steps,
      limitations: [
        "One package (com.unity.memoryprofiler@1.2.2) was added and removed on a disposable fixture. Missing-manifest remove and nonexistent-package add were verified as error paths with unchanged manifest/lockfile; version conflicts, downgrades, duplicate installs, transitive dependency changes and offline/cache-only resolution were not exercised.",
        "packages/search succeeded with fully-qualified package ids; short display-name queries (for example 'cinemachine') returned 'Package [...] cannot be found' in this Unity build. Search is also registry/network dependent.",
        "Package add/remove triggered a domain reload; subsequent calls returned busy (CLI exit 3) until compilation finished and the smoke polled packages/info. The server does not automatically wait for post-package-operation readiness in this evidence.",
        "Only Windows 11 x64 and Unity 6000.6.0f1 were tested.",
      ],
    };
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(`Package operations smoke passed: ${assertions.length} assertions`);
  } catch (error) {
    failure = error;
    report = {
      schemaVersion: 1,
      phase: 8,
      component: "package-operations-smoke",
      status: "failed",
      assertions: assertions.map((item) => item.label),
      assertionsPassed: assertions.length,
      error: String(error?.stack ?? error),
      results,
      steps,
    };
    try {
      writeFileSync(reportPath, JSON.stringify(report, null, 2));
    } catch {
      // best effort
    }
    console.error(String(error?.stack ?? error));
  } finally {
    if (packageAdded && !packageRemoved) {
      try { invokeTool("unity_packages_remove", { name: packageName }, true); } catch { /* best effort */ }
    }
    try { invokeTool("unity_scene_new", { discardUnsavedChanges: true }, true); } catch { /* best effort */ }
    spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  }
  if (failure) process.exitCode = 1;
})();
