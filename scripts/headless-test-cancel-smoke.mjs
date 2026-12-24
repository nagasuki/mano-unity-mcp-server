#!/usr/bin/env node
// Test-runner cancellation/clearStuck smoke. Writes a temporary EditMode UnityTest
// that yields for 12 seconds, starts it through the native CLI tool route, proves
// a second run is refused while active, force-clears the job with clearStuck,
// verifies the failed "Force-cleared" result, then runs a normal test to prove
// recovery. No Unity Editor GUI is opened.

import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, basename } from "node:path";

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const exe = resolve(arg("--exe", join(process.cwd(), "target", "release", "manou.exe")));
const projectPath = resolve(arg("--project"));
const projectName = basename(projectPath);
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "test-cancel-state")));
const instance = arg("--instance", "testcancelsmoke");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "test-cancel-smoke.json")));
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
const slowTestRelPath = "Assets/ManoHeadlessTests/EditMode/ManoSlowCancelTests.cs";
const slowTestPath = join(projectPath, ...slowTestRelPath.split("/"));
const slowTestMetaPath = `${slowTestPath}.meta`;
const slowTestSource = `using System.Collections;
using NUnit.Framework;
using UnityEngine.TestTools;

public class ManoSlowCancelTests
{
    [UnityTest]
    public IEnumerator SlowRunKeepsJobOpen()
    {
        var deadline = UnityEngine.Time.realtimeSinceStartup + 12f;
        while (UnityEngine.Time.realtimeSinceStartup < deadline)
            yield return null;
        Assert.Pass("slow test completed");
    }
}
`;
const assertions = [];
const steps = [];
let report = null;
let failure = null;
let workerStarted = false;
let argCounter = 0;

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}
function runCli(args, timeout = 1200000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout, maxBuffer: 32 * 1024 * 1024 });
  return { exitCode: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
}
function parseLastJson(text) {
  for (const line of text.split(/\r?\n/).reverse()) {
    if (!line.trim().startsWith("{")) continue;
    try { return JSON.parse(line.trim()); } catch { /* keep looking */ }
  }
  return null;
}
function callTool(name, args) {
  argCounter++;
  const argsPath = join(stateDir, `args-${String(argCounter).padStart(2, "0")}-${name}.json`);
  writeFileSync(argsPath, JSON.stringify(args), "utf8");
  const started = Date.now();
  const result = runCli(["call", name, "--project", projectName, "--args-file", argsPath, "--json"]);
  const outer = parseLastJson(result.stdout);
  const text = (Array.isArray(outer?.content) ? outer.content : [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* raw text */ }
  let payload = parsed;
  if (parsed && typeof parsed === "object" && parsed.data && typeof parsed.data === "object") payload = parsed.data;
  const isError = outer?.isError === true || result.exitCode !== 0 || !outer;
  steps.push({ tool: name, ms: Date.now() - started, exitCode: result.exitCode, isError, textBytes: text.length });
  return { exitCode: result.exitCode, outer, text, payload, isError };
}

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(slowTestPath, slowTestSource, "utf8");
  const registration = runCli(["project", "add", "--path", projectPath, "--json"]);
  if (registration.exitCode !== 0) throw new Error(`project add failed: ${registration.stdout}${registration.stderr}`);
  const worker = runCli(["worker", "start", "--project", projectName, "--mode", "batch-gpu", "--policy", "warm", "--json"], 1500000);
  if (worker.exitCode !== 0) throw new Error(`worker start failed: ${worker.stdout}${worker.stderr}`);
  workerStarted = true;
  assert(/"state"\s*:\s*"READY"/.test(worker.stdout), "managed batch-gpu worker is READY after compiling the temporary slow test");

  let listParsed = null;
  for (let attempt = 0; attempt < 20; attempt++) {
    const listed = runCli(["test", "list", "--project", projectName, "--mode", "EditMode", "--name-filter", "ManoSlowCancelTests", "--json"]);
    listParsed = parseLastJson(listed.stdout);
    if (listParsed && (listParsed.totalTests ?? 0) >= 1) break;
    await sleep(1000);
  }
  assert(
    listParsed &&
      (listParsed.totalTests ?? 0) >= 1 &&
      JSON.stringify(listParsed.tests ?? []).includes("ManoSlowCancelTests.SlowRunKeepsJobOpen"),
    "slow UnityTest is discovered in EditMode test list",
  );

  const started = callTool("unity_testing_run_tests", {
    mode: "EditMode",
    testNames: ["ManoSlowCancelTests.SlowRunKeepsJobOpen"],
  });
  if (!(typeof started.payload?.jobId === "string" && started.payload.jobId.length > 0)) {
    console.error(`START RESPONSE (isError=${started.isError}): ${started.text.slice(0, 1500)}`);
  }
  assert(!started.isError && typeof started.payload?.jobId === "string" && started.payload.jobId.length > 0, "slow test run is accepted with a jobId");
  const slowJobId = started.payload.jobId;
  await sleep(500);

  const conflict = callTool("unity_testing_run_tests", {
    mode: "EditMode",
    testNames: ["HeadlessAuthoringTests.EditMode_SceneAndPrefabAuthoringWorks"],
  });
  assert(
    conflict.text.includes("A test run is already in progress") && conflict.text.includes(slowJobId),
    "second test run while slow job is active is refused with the active jobId",
  );

  const cleared = callTool("unity_testing_run_tests", { clearStuck: true });
  const clearedData = cleared.payload;
  assert(
    clearedData?.success === true &&
      clearedData?.clearedJobId === slowJobId &&
      /Stuck job cleared/i.test(String(clearedData?.message ?? "")),
    "clearStuck force-clears the active slow job",
  );
  assert(
    typeof clearedData?.cancellationRequested === "boolean" && typeof clearedData?.nativeRunMayContinue === "boolean",
    "clearStuck reports cancellationRequested and nativeRunMayContinue booleans",
  );

  const jobAfterClear = callTool("unity_testing_get_job", { jobId: slowJobId });
  const jobPayload = jobAfterClear.payload;
  assert(
    jobPayload?.status === "failed" && /Force-cleared by user/i.test(jobAfterClear.text),
    "force-cleared job is reported failed with Force-cleared reason",
  );

  let recoveryStart = null;
  let acceptedRecovery = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    const recovery = callTool("unity_testing_run_tests", {
      mode: "EditMode",
      testNames: ["HeadlessAuthoringTests.EditMode_SceneAndPrefabAuthoringWorks"],
    });
    if (typeof recovery.payload?.jobId === "string" && recovery.payload.jobId.length > 0) {
      recoveryStart = recovery.payload;
      acceptedRecovery = true;
      break;
    }
    await sleep(1000);
  }
  assert(acceptedRecovery && recoveryStart?.jobId, "a normal test job is accepted after clearStuck recovery");
  let recoveryJob = null;
  for (let attempt = 0; attempt < 60; attempt++) {
    const polled = callTool("unity_testing_get_job", { jobId: recoveryStart.jobId });
    recoveryJob = polled.payload;
    if (["succeeded", "failed", "cancelled", "canceled", "error"].includes(String(recoveryJob?.status ?? "").toLowerCase())) break;
    await sleep(1000);
  }
  assert(
    recoveryJob?.status === "succeeded" && (recoveryJob?.summary?.passed ?? 0) >= 1,
    "normal EditMode test succeeds after clearStuck recovery",
  );

  const status = runCli(["worker", "status", "--project", projectName, "--json"]);
  assert(status.exitCode === 0 && /"state"\s*:\s*"READY"/.test(status.stdout), "worker remains READY after cancellation and recovery");

  report = {
    schemaVersion: 1,
    phase: 8,
    component: "test-cancel-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      workerMode: "batch-gpu managed worker, warm policy",
      testFramework: "Unity Test Framework 1.8.0",
      frontend: "manou call unity_testing_* through the native Rust tool route",
      temporaryFixture: slowTestRelPath,
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    results: {
      slowJobId,
      conflict: { error: "A test run is already in progress", currentJobIdMatched: true },
      clearStuck: {
        returnedJobId: clearedData.clearedJobId,
        cancellationRequested: clearedData.cancellationRequested,
        cancellationError: clearedData.cancellationError ?? null,
        nativeRunMayContinue: clearedData.nativeRunMayContinue,
      },
      clearedJob: { status: jobPayload.status, errorMessage: jobPayload.errorMessage ?? jobPayload.error ?? null },
      recoveryJob: { jobId: recoveryStart.jobId, status: recoveryJob.status, summary: recoveryJob.summary ?? null },
    },
    limitations: [
      "A temporary EditMode [UnityTest] that yields for 12 seconds was added to the disposable fixture for this check and removed in cleanup; it is not part of the permanent test fixtures.",
      "clearStuck force-clears MCP job state and requests native cancellation; the response's nativeRunMayContinue/cancellationRequested values are recorded as observed. A normal recovery job was required to succeed within the polling window.",
      "Only one active-job conflict, one clearStuck and one recovery run were tested on Windows 11 x64 / Unity 6000.6.0f1 / batch-gpu. Long-running job timeout semantics, multiple stacked runs and native cancellation failures remain unverified.",
    ],
    steps,
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Test cancellation smoke passed: ${assertions.length} assertions, slow job ${slowJobId}`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1, phase: 8, component: "test-cancel-smoke", status: "failed",
    assertions: assertions.map((item) => item.label), assertionsPassed: assertions.length,
    error: String(error?.stack ?? error), steps,
  };
  try { writeFileSync(reportPath, JSON.stringify(report, null, 2)); } catch { /* best effort */ }
  console.error(String(error?.stack ?? error));
} finally {
  if (workerStarted) {
    try { runCli(["daemon", "stop", "--discard-unsaved", "--json"], 120000); } catch { /* best effort */ }
  }
  try { rmSync(slowTestPath, { force: true }); rmSync(slowTestMetaPath, { force: true }); } catch { /* ignore */ }
}
if (failure) process.exitCode = 1;
