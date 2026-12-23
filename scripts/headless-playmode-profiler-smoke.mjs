#!/usr/bin/env node
// Play Mode / profiler smoke: play, poll editor state, pause toggle, resume,
// stop; with the profiler enabled, read the latest frame via frameIndex=-1 and
// via the omitted default. Frame Debugger enable/events are also exercised as a
// headless observation (batch mode does not render a Game view).
//
// Usage: node scripts/headless-playmode-profiler-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-playmode-state")));
const instance = arg("--instance", "headlessplaymode");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-playmode-profiler-smoke.json")));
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
const scenePath = "Assets/ManoPlayModeSmokeScene.unity";
const assertions = [];
const results = {};
const steps = [];
let report = null;
let failure = null;
let playAttempted = false;

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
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
function parseInner(text) {
  const inner = JSON.parse(text);
  if (inner?.success === false) throw new Error(inner.error ?? "tool reported success=false");
  return inner?.data && typeof inner.data === "object" ? inner.data : inner;
}
function callTool(tool, toolArgs = {}) {
  return parseInner(invokeTool(tool, toolArgs).text);
}
function isBusy(response) {
  return response.exitCode === 3 || response.outer?.code === "busy";
}
async function callToolWhenReady(tool, toolArgs = {}, timeoutMs = 120000) {
  const started = Date.now();
  let attempts = 0;
  let busyPolls = 0;
  while (Date.now() - started < timeoutMs) {
    attempts++;
    const response = invokeTool(tool, toolArgs, true);
    if (isBusy(response)) {
      busyPolls++;
      await sleep(1500);
      continue;
    }
    if (response.exitCode !== 0 || response.outer?.isError === true) {
      throw new Error(`${tool} failed (exit ${response.exitCode}): ${response.text || response.outer?.error || ""}`);
    }
    return parseInner(response.text);
  }
  throw new Error(`timed out waiting for ${tool} (${attempts} attempts, ${busyPolls} busy)`);
}
async function readEditorState() {
  const started = Date.now();
  let attempts = 0;
  let busyPolls = 0;
  while (Date.now() - started < 120000) {
    attempts++;
    const response = invokeTool("unity_editor_state", {}, true);
    if (isBusy(response)) {
      busyPolls++;
      await sleep(1500);
      continue;
    }
    if (response.exitCode !== 0 || response.outer?.isError === true) {
      throw new Error(`editor-state failed: ${response.text || response.outer?.error || ""}`);
    }
    const state = parseInner(response.text);
    // Do not persist host-specific paths in the committed evidence report.
    delete state.projectPath;
    return { state, attempts, busyPolls, elapsedMs: Date.now() - started };
  }
  throw new Error("timed out reading editor state");
}
async function waitForEditorState(predicate, timeoutMs = 120000) {
  const started = Date.now();
  let attempts = 0;
  let last = null;
  while (Date.now() - started < timeoutMs) {
    attempts++;
    const read = await readEditorState();
    last = read.state;
    if (predicate(last)) return { state: last, attempts, elapsedMs: Date.now() - started };
    await sleep(700);
  }
  throw new Error(`editor state predicate not met; last=${JSON.stringify(last)}`);
}
function assertFrameData(frame, label) {
  assert(typeof frame.frameIndex === "number" && frame.frameIndex >= 0, `${label}: frame index is numeric`);
  assert(frame.firstFrame <= frame.frameIndex && frame.frameIndex <= frame.lastFrame, `${label}: frame index is within recorded range`);
  assert(typeof frame.threadIndex === "number" && frame.threadIndex === 0 && frame.threadName === "Main Thread", `${label}: main-thread data is returned`);
  assert(typeof frame.frameTotalMs === "number" && frame.frameTotalMs >= 0 && typeof frame.sampleCount === "number" && frame.sampleCount > 0, `${label}: frame timing/sample metadata is populated`);
  assert(Array.isArray(frame.items) && frame.items.length > 0 && frame.itemCount === frame.items.length && typeof frame.items[0].name === "string", `${label}: timing hierarchy items are returned`);
}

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
  const setup = callTool("unity_execute_code", { code: `var cam = new GameObject("PlayModeProbeCamera"); cam.AddComponent<Camera>(); cam.AddComponent<AudioListener>(); cam.transform.position = new Vector3(0, 1, -5); var cube = GameObject.CreatePrimitive(PrimitiveType.Cube); cube.name = "PlayModeProbeCube"; cube.transform.position = new Vector3(0, 1, 0); cam.transform.LookAt(cube.transform); return "playmode probe scene ready";` });
  assert(String(setup.result).includes("ready"), "Play Mode probe scene has a camera and cube");

  const initial = await readEditorState();
  assert(initial.state.isPlaying === false && initial.state.isPaused === false, "editor starts in edit mode");
  const enabled = callTool("unity_profiler_enable", { enabled: true, deepProfile: false });
  assert(enabled.profilerEnabled === true, "profiler enable reports profilerEnabled true");

  const play = callTool("unity_play_mode", { action: "play" });
  playAttempted = true;
  assert(play.success === true && play.action === "play", "play-mode play action succeeds");
  const playing = await waitForEditorState((state) => state.isPlaying === true);
  assert(playing.state.isPlaying === true && playing.state.isPaused === false, "editor reports playing and unpaused after play");
  results.playMode = { entered: true, wait: playing };

  await sleep(2000);
  const latest = await callToolWhenReady("unity_profiler_frame_data", { frameIndex: -1, maxItems: 5 });
  assertFrameData(latest, "frameIndex -1");
  assert(latest.itemCount <= 5, "frameIndex -1 respects maxItems");
  const defaults = await callToolWhenReady("unity_profiler_frame_data", { maxItems: 5 });
  assertFrameData(defaults, "omitted frameIndex");
  results.profilerFrame = {
    latestFrameIndex: latest.frameIndex,
    firstFrame: latest.firstFrame,
    lastFrame: latest.lastFrame,
    frameTotalMs: latest.frameTotalMs,
    frameGpuMs: latest.frameGpuMs,
    frameFps: latest.frameFps,
    sampleCount: latest.sampleCount,
    itemCount: latest.itemCount,
    topItems: latest.items.slice(0, 5).map((item) => ({ name: item.name, depth: item.depth, totalMs: item.totalMs })),
    omittedFrameIndexReturned: defaults.frameIndex,
  };

  const pause = callTool("unity_play_mode", { action: "pause" });
  assert(pause.success === true && pause.isPaused === true, "pause action toggles into paused state");
  const paused = await waitForEditorState((state) => state.isPaused === true && state.isPlaying === true);
  assert(paused.state.isPaused === true && paused.state.isPlaying === true, "editor reports paused while still playing");
  const resume = callTool("unity_play_mode", { action: "pause" });
  assert(resume.success === true && resume.isPaused === false, "second pause action toggles back to unpaused");
  const resumed = await waitForEditorState((state) => state.isPaused === false && state.isPlaying === true);
  assert(resumed.state.isPaused === false && resumed.state.isPlaying === true, "editor reports unpaused and still playing");
  results.pauseToggle = { paused: true, resumed: true };

  const debuggerEnabled = await callToolWhenReady("unity_debugger_enable", { enabled: true });
  assert(debuggerEnabled.enabled === true, "Frame Debugger enable succeeds while playing");
  await sleep(1200);
  const debuggerEvents = invokeTool("unity_debugger_events", {}, true);
  let debuggerObservation = { isError: debuggerEvents.outer?.isError === true || debuggerEvents.exitCode !== 0, text: debuggerEvents.text.slice(0, 500) };
  const debuggerDisabled = await callToolWhenReady("unity_debugger_enable", { enabled: false });
  assert(debuggerDisabled.enabled === false, "Frame Debugger disable succeeds");
  results.frameDebuggerObservation = {
    enabled: true,
    eventsError: debuggerObservation.isError,
    eventText: debuggerObservation.text,
    note: "Batchmode worker did not produce Frame Debugger events; events/event-details remain unverified in headless mode.",
  };

  const stop = callTool("unity_play_mode", { action: "stop" });
  assert(stop.success === true && stop.action === "stop", "play-mode stop action succeeds");
  const stopped = await waitForEditorState((state) => state.isPlaying === false && state.isPaused === false);
  assert(stopped.state.isPlaying === false && stopped.state.isPaused === false, "editor returns to edit mode after stop");
  const profilerOff = callTool("unity_profiler_enable", { enabled: false });
  assert(profilerOff.profilerEnabled === false, "profiler disable reports profilerEnabled false");
  results.stop = { stopped: true, wait: stopped, profilerDisabled: true };

  report = {
    schemaVersion: 1,
    phase: 8,
    component: "playmode-profiler-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      mode: "batch-gpu managed worker, warm policy",
      frontend: "manou CLI generic call (native Rust routing)",
      pluginFix: "profiler/frame-data resolves frameIndex -1/omitted to latest recorded frame",
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    results,
    steps,
    limitations: [
      "Profiler frame data was read for the main thread, at the latest recorded frame, with five hierarchy items; deep profiling, other threads, frame-index browsing and long-running profiling were not exercised.",
      "Play Mode play/pause-toggle/stop and editor-state transitions were verified. Play Mode step, long-running jobs, domain-reload behavior with script changes and interactive game input were not.",
      "A Frame Debugger was enabled while playing and queried, but the batchmode worker produced no Game-view frame events (structured no-events error). Frame Debugger events/event-details remain unverified in headless mode.",
      "Only Windows 11 x64 and Unity 6000.6.0f1 were tested.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Play Mode profiler smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 8,
    component: "playmode-profiler-smoke",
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
  try { invokeTool("unity_play_mode", { action: "stop" }, true); } catch { /* best effort */ }
  try { invokeTool("unity_debugger_enable", { enabled: false }, true); } catch { /* best effort */ }
  try { invokeTool("unity_profiler_enable", { enabled: false }, true); } catch { /* best effort */ }
  await sleep(1000);
  try { invokeTool("unity_scene_new", { discardUnsavedChanges: true }, true); } catch { /* best effort */ }
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
}
if (failure) process.exitCode = 1;
