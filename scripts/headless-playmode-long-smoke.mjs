#!/usr/bin/env node
// Long-running PlayMode test job smoke. Writes a temporary PlayMode UnityTest
// that yields for ~15 seconds, starts it via unity_testing_run_tests, polls
// unity_testing_get_job repeatedly to observe a sustained Running state, and
// verifies the job completes successfully with the worker still READY.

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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-playmode-long-state")));
const instance = arg("--instance", "headlessplaymodelong");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-playmode-long-smoke.json")));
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
const testRelPath = "Assets/ManoHeadlessTests/PlayMode/ManoSlowPlayModeTests.cs";
const testPath = join(projectPath, ...testRelPath.split("/"));
const testMetaPath = `${testPath}.meta`;
const testScene = "Assets/ManoHeadlessTestsScene.unity";
const testSource = `using System.Collections;
using NUnit.Framework;
using UnityEngine;
using UnityEngine.TestTools;

public class ManoSlowPlayModeTests
{
    [UnityTest]
    public IEnumerator PlayMode_LongRunningJobSurvivesPolling()
    {
        var deadline = Time.realtimeSinceStartup + 15f;
        var frames = 0;
        while (Time.realtimeSinceStartup < deadline)
        {
            frames++;
            yield return null;
        }
        Assert.Greater(frames, 10, "PlayMode long-running test yielded too few frames");
    }
}
`;
const assertions = [];
const steps = [];
let report = null;
let failure = null;
let workerStarted = false;
let argCounter = 0;
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function parseLastJson(text) {
  for (const line of text.split(/\r?\n/).reverse()) {
    if (!line.trim().startsWith("{")) continue;
    try { return JSON.parse(line.trim()); } catch { /* keep looking */ }
  }
  return null;
}
function runCli(args, timeout = 1200000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout, maxBuffer: 32 * 1024 * 1024 });
  return { exitCode: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
}
function callTool(name, args, allowedError = false) {
  argCounter++;
  const argsPath = join(stateDir, `${String(argCounter).padStart(2, "0")}-${name}.json`);
  writeFileSync(argsPath, JSON.stringify(args), "utf8");
  const started = Date.now();
  const result = runCli(["call", name, "--project", projectName, "--args-file", argsPath, "--json"]);
  const outer = parseLastJson(result.stdout);
  const text = (Array.isArray(outer?.content) ? outer.content : [])
    .filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* raw text */ }
  let payload = parsed;
  if (parsed && typeof parsed === "object" && parsed.data && typeof parsed.data === "object") payload = parsed.data;
  const isError = outer?.isError === true || result.exitCode !== 0 || !outer;
  steps.push({ tool: name, ms: Date.now() - started, exitCode: result.exitCode, isError, textBytes: text.length });
  if (isError && !allowedError) throw new Error(`${name} failed: ${text.slice(0, 1200)}${result.stderr.slice(0, 400)}`);
  return { exitCode: result.exitCode, outer, text, payload, isError };
}
function cleanupTest() {
  rmSync(testPath, { force: true });
  rmSync(testMetaPath, { force: true });
}

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  if (!existsSync(join(projectPath, "Assets", "ManoHeadlessTests"))) {
    throw new Error("prerequisite missing: run node scripts/headless-test-cli-smoke.mjs first to create fixture tests/scene");
  }
  cleanupTest();
  writeFileSync(testPath, testSource, "utf8");
  const registration = runCli(["project", "add", "--path", projectPath, "--json"]);
  if (registration.exitCode !== 0) throw new Error(`project add failed: ${registration.stdout}${registration.stderr}`);
  const worker = runCli(["worker", "start", "--project", projectName, "--mode", "batch-gpu", "--policy", "warm", "--json"], 1500000);
  if (worker.exitCode !== 0) throw new Error(`worker start failed: ${worker.stdout}${worker.stderr}`);
  workerStarted = true;
  assert(/"state"\s*:\s*"READY"/.test(worker.stdout), "managed batch-gpu worker is READY with temporary long PlayMode test compiled");
  if (existsSync(join(projectPath, ...testScene.split("/")))) {
    const opened = callTool("unity_scene_open", { path: testScene, discardUnsavedChanges: true }, true);
    assert(!opened.isError, "fixture test scene opened");
  }

  let listed = null;
  for (let attempt = 0; attempt < 30; attempt++) {
    const list = runCli(["test", "list", "--project", projectName, "--mode", "PlayMode", "--name-filter", "ManoSlowPlayModeTests", "--json"]);
    listed = parseLastJson(list.stdout);
    if (listed && (listed.totalTests ?? 0) >= 1) break;
    await sleep(1000);
  }
  assert(
    listed && (listed.totalTests ?? 0) >= 1 && JSON.stringify(listed.tests ?? []).includes("ManoSlowPlayModeTests.PlayMode_LongRunningJobSurvivesPolling"),
    "slow PlayMode UnityTest is discovered in the PlayMode test list",
  );

  const started = callTool("unity_testing_run_tests", {
    mode: "PlayMode",
    testNames: ["ManoSlowPlayModeTests.PlayMode_LongRunningJobSurvivesPolling"],
  });
  const jobId = started.payload?.jobId;
  assert(typeof jobId === "string" && jobId.length > 0, "long-running PlayMode job accepted with jobId");

  const startedMs = Date.now();
  const observations = [];
  let finalJob = null;
  for (;;) {
    const polled = callTool("unity_testing_get_job", { jobId }, true);
    if (!polled.isError && polled.payload) {
      const status = String(polled.payload.status ?? "").toLowerCase();
      observations.push({ elapsedMs: Date.now() - startedMs, status, jobStatus: polled.payload.status ?? null });
      if (["succeeded", "failed", "cancelled", "canceled", "error", "timedout"].includes(status)) {
        finalJob = polled.payload;
        break;
      }
    }
    if (Date.now() - startedMs > 240000) {
      throw new Error(`long PlayMode job ${jobId} did not reach a terminal state within 240s; observations=${JSON.stringify(observations)}`);
    }
    await sleep(1000);
  }
  const detailed = callTool("unity_testing_get_job", { jobId, includeDetails: true }, true);
  if (!detailed.isError && detailed.payload) finalJob = detailed.payload;
  const runningObservations = observations.filter((item) => item.status === "running");
  const runningSpanMs = runningObservations.length >= 2
    ? runningObservations[runningObservations.length - 1].elapsedMs - runningObservations[0].elapsedMs
    : 0;
  assert(runningObservations.length >= 5, `long-running job observed in Running state at least 5 times (got ${runningObservations.length})`);
  assert(runningSpanMs >= 8000, `Running state sustained at least 8 seconds (got ${runningSpanMs} ms)`);
  assert(String(finalJob?.status ?? "").toLowerCase() === "succeeded", "long-running PlayMode job succeeds");
  assert(
    finalJob?.summary?.total === 1 && finalJob?.summary?.passed === 1 && finalJob?.summary?.failed === 0,
    "long-running PlayMode job summary reports 1 passed test",
  );
  assert(
    JSON.stringify(finalJob).includes("PlayMode_LongRunningJobSurvivesPolling"),
    "final job payload includes the long-running test result",
  );

  const status = runCli(["worker", "status", "--project", projectName, "--json"]);
  assert(status.exitCode === 0 && /"state"\s*:\s*"READY"/.test(status.stdout), "worker remains READY after long PlayMode job");

  report = {
    schemaVersion: 1,
    phase: 8,
    component: "playmode-long-job-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      mode: "PlayMode batch-gpu managed worker",
      frontend: "manou call unity_testing_run_tests / unity_testing_get_job",
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    results: {
      jobId,
      totalElapsedMs: Date.now() - startedMs,
      runningObservations: runningObservations.length,
      runningSpanMs,
      firstObservations: observations.slice(0, 4),
      finalStatus: finalJob?.status ?? null,
      finalSummary: finalJob?.summary ?? null,
    },
    steps,
    knownLimitations: [
      "This verifies a ~15-second PlayMode job that yields frames while polled; it does not implement manual Play Mode step/pause control. Manual step execution remains a GUI/editor-debugger action outside the headless batch workflow.",
      "Only one long-running PlayMode test in one batch-gpu worker was exercised; multiple stacked long jobs and multi-hour jobs were not tested.",
      "Temporary PlayMode test file was removed after the worker stopped; fixture scene and existing tests are unchanged in content.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`PlayMode long-job smoke passed: ${assertions.length} assertions; running span ${runningSpanMs}ms`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1, phase: 8, component: "playmode-long-job-smoke", status: "failed",
    assertions: assertions.map((item) => item.label), assertionsPassed: assertions.length,
    error: String(error?.stack ?? error), steps,
  };
  try { writeFileSync(reportPath, JSON.stringify(report, null, 2)); } catch { /* best effort */ }
  console.error(String(error?.stack ?? error));
} finally {
  try { spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 }); } catch { /* best effort */ }
  try { cleanupTest(); } catch { /* best effort */ }
}
if (failure) process.exitCode = 1;
