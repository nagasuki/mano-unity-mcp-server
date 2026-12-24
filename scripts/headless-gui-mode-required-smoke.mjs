#!/usr/bin/env node
// Headless GUI-only ROUTE guard smoke: these visual routes must fail with a
// structured mode_required result (requiredMode gui) and a safe alternative in a
// batch/headless worker instead of returning empty/error strings or claiming a
// scheduled screenshot. GUI-mode success is not verified by this smoke.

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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "gui-mode-required-state")));
const instance = arg("--instance", "guimoderequired");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "gui-mode-required-smoke.json")));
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
const runId = Date.now();
const assertions = [];
const results = {};
const steps = [];
let report = null;
let failure = null;

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function runCli(args, timeout = 1200000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout, maxBuffer: 32 * 1024 * 1024 });
  return { exitCode: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
}
let argCounter = 0;
function invokeTool(name, toolArgs = {}) {
  argCounter++;
  const argsPath = join(stateDir, `${String(argCounter).padStart(2, "0")}-${name}.json`);
  writeFileSync(argsPath, JSON.stringify(toolArgs), "utf8");
  const result = runCli(["call", name, "--project", projectName, "--args-file", argsPath, "--json"]);
  let outer = null;
  for (const line of result.stdout.split(/\r?\n/).reverse()) {
    if (!line.startsWith("{")) continue;
    try { outer = JSON.parse(line); break; } catch { /* next line */ }
  }
  const content = Array.isArray(outer?.content) ? outer.content : [];
  const text = content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
  const images = content.filter((block) => block.type === "image").length;
  steps.push({ tool: name, exitCode: result.exitCode, isError: outer?.isError === true || result.exitCode !== 0, resultBytes: text.length, images });
  return { outer, text, images, exitCode: result.exitCode };
}
function assertModeRequired(name, response) {
  const text = response.text;
  const ok = text.includes("mode_required") && text.includes("requiredMode") && text.includes("gui") && text.includes("safeAlternative") && !response.images;
  assert(ok, `${name} returns structured mode_required/gui with a safe alternative in a headless batch worker`);
}

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  const registration = runCli(["project", "add", "--path", projectPath, "--json"]);
  if (registration.exitCode !== 0) throw new Error(`project add failed: ${registration.stdout}${registration.stderr}`);
  const worker = runCli(["worker", "start", "--project", projectName, "--mode", "batch-gpu", "--policy", "warm", "--json"], 1500000);
  if (worker.exitCode !== 0) throw new Error(`worker start failed: ${worker.stdout}${worker.stderr}`);

  const gamePath = `Assets/Screenshots/ManoModeRequiredGame-${runId}.png`;
  const scenePath = `Assets/Screenshots/ManoModeRequiredScene-${runId}.png`;
  const windowPath = `Assets/Screenshots/ManoModeRequiredWindow-${runId}.png`;
  const checks = [
    ["unity_sceneview_info", {}],
    ["unity_sceneview_set_camera", { pivot: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, size: 5 }],
    ["unity_screenshot_game", { path: gamePath, superSize: 1 }],
    ["unity_screenshot_scene", { path: scenePath, width: 64, height: 64 }],
    ["unity_screenshot_editor_window", { window: "Console", path: windowPath }],
    ["unity_graphics_scene_capture", { width: 64, height: 64 }],
    ["unity_debugger_events", {}],
    ["unity_debugger_event_details", { eventIndex: 0 }],
  ];
  for (const [name, args] of checks) {
    const response = invokeTool(name, args);
    assertModeRequired(name, response);
    results[name] = { exitCode: response.exitCode, hasModeRequired: response.text.includes("mode_required"), hasRequiredGui: response.text.includes('"requiredMode":"gui"'), images: response.images, resultBytes: response.text.length };
  }
  for (const [name, pathValue] of [["unity_screenshot_game", gamePath], ["unity_screenshot_scene", scenePath], ["unity_screenshot_editor_window", windowPath]]) {
    const absolute = join(projectPath, pathValue);
    assert(!existsSync(absolute), `${name} creates no screenshot file in headless mode`);
    results[name].fileCreated = existsSync(absolute);
  }
  assert(results["unity_sceneview_info"].images === 0 && results["unity_graphics_scene_capture"].images === 0, "scene-view routes return no image payloads in the headless worker");

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "gui-mode-required-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      mode: "batch-gpu managed worker, warm policy",
      frontend: "manou CLI generic call (native Rust routing)",
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    results,
    steps,
    limitations: [
      "These tools are GUI-only visual routes; this smoke verifies the structured headless mode_required response and safe alternative, not GUI-mode success. GUI mode was not opened and success in an interactive Unity Editor remains unverified.",
      "The routes now return code mode_required / requiredMode gui instead of unstructured 'No active Scene View' errors or a scheduled Game View screenshot that never writes in batch mode. A GUI Editor test is still required before promoting success/full parity.",
      "Frame Debugger events/event-details now also return mode_required/gui in batch mode when no rendered frame events exist. Frame Debugger enable/disable and headless profiler frame-data were verified by separate Play Mode evidence; event/event-detail success requires an interactive rendered view.",
      "The safe alternative for scene-view capture is unity_graphics_game_capture, which is separately verified in docs/evidence/phase-7/remaining-core-utilities-smoke.json.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`GUI mode-required smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1, phase: 7, component: "gui-mode-required-smoke", status: "failed",
    assertions: assertions.map((item) => item.label), assertionsPassed: assertions.length,
    error: String(error?.stack ?? error), results, steps,
  };
  try { writeFileSync(reportPath, JSON.stringify(report, null, 2)); } catch { /* best effort */ }
  console.error(String(error?.stack ?? error));
} finally {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
}
if (failure) process.exitCode = 1;
