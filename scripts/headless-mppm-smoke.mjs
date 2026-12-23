#!/usr/bin/env node
// Multiplayer Play Mode smoke on the optional fixture: info/status, create/list/
// activate scenario, start/stop without Play Mode entry, list players and
// activate/deactivate a clone player slot. Uses a uniquely named scenario asset.
//
// Usage: node scripts/headless-mppm-smoke.mjs --exe <manou.exe> --project <optional-fixture> --report <json>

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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-mppm-state")));
const instance = arg("--instance", "headlessmppm");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-mppm-smoke.json")));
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
const scenarioName = `ManoMPPMSmoke-${runId}`;
const scenarioPath = `Assets/MPPM/${scenarioName}.asset`;
const scenePath = "Assets/ManoMPPMSmokeScene.unity";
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
  steps.push({ tool, isError: outer?.isError === true || result.exitCode !== 0, exitCode: result.exitCode, resultBytes: text.length });
  if ((result.exitCode !== 0 || outer?.isError === true || !outer) && !allowError) {
    throw new Error(`${tool} failed (exit ${result.exitCode}): ${result.stdout.slice(0, 800)} ${result.stderr.slice(0, 400)}`);
  }
  return { outer, text };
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
function playersArray(listing) {
  if (!Array.isArray(listing.players) || listing.players.length !== 4) {
    throw new Error("list-players did not return four player slots");
  }
  return listing.players;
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

  const info = callTool("unity_mppm_info");
  assert(info.mppmAvailable === true && info.packageInstalled === true && info.playerWorkflowInitialized === true, "MPPM info reports an available initialized package");
  assert(typeof info.mppmVersion === "string" && info.isMainEditor === true, "MPPM info reports version and main-editor identity");
  const statusBefore = callTool("unity_mppm_status");
  assert(statusBefore.isRunning === false && typeof statusBefore.state === "string" && typeof statusBefore.currentStage === "string", "MPPM status starts not running with state/stage fields");
  const scenariosBefore = callTool("unity_mppm_list_scenarios");
  assert(Array.isArray(scenariosBefore.scenarios) && scenariosBefore.count === scenariosBefore.scenarios.length, "MPPM scenario list has consistent count/list fields");
  let players = playersArray(callTool("unity_mppm_list_players"));
  assert(players[0].index === 1 && players[0].type === "Main" && players[0].state === "Launched", "MPPM player listing identifies the launched main editor");
  assert(players.slice(1).every((player) => typeof player.available === "boolean" && typeof player.name === "string"), "MPPM player listing includes clone player slots");

  const created = callTool("unity_mppm_create_scenario", { name: scenarioName, mainRole: "Host", virtualEditors: 1, virtualRole: "Client", description: "Mano headless smoke scenario" });
  assert(created.success === true && created.name === scenarioName && created.path === scenarioPath, "MPPM creates a named scenario asset at the default path");
  assert(created.mainRole === "Host" && created.virtualEditors === 1 && created.virtualRole === "Client", "MPPM scenario reports the requested roles and virtual editor count");
  const scenariosAfter = callTool("unity_mppm_list_scenarios");
  const scenario = scenariosAfter.scenarios.find((item) => item.path === scenarioPath);
  assert(Boolean(scenario) && scenario.name === scenarioName && scenario.virtualInstanceCount === 1, "MPPM lists the new scenario with one virtual instance");
  assert(Array.isArray(scenario.instances) && scenario.instances.length === 2 && scenario.instances.some((entry) => entry.type === "Editor") && scenario.instances.some((entry) => entry.type === "VirtualEditor0"), "MPPM scenario graph contains a main and a virtual editor instance");
  results.scenarios = { countBefore: scenariosBefore.count, countAfter: scenariosAfter.count, scenarioName, virtualInstanceCount: scenario.virtualInstanceCount };

  const activated = callTool("unity_mppm_activate_scenario", { path: scenarioPath });
  assert(activated.success === true && activated.scenario === scenarioName && activated.path === scenarioPath, "MPPM activates the scenario asset");
  const statusActivated = callTool("unity_mppm_status");
  assert(statusActivated.isRunning === false && statusActivated.activeScenarioName === scenarioName, "MPPM status reports the activated scenario while not running");

  const activatePlayer = callTool("unity_mppm_activate_player", { index: 2 });
  assert(activatePlayer.success === true && activatePlayer.index === 2 && typeof activatePlayer.stateAfter === "string", "MPPM activate-player launches player slot 2");
  assert(activatePlayer.stateAfter === "Launching" || activatePlayer.stateAfter === "Launched", "MPPM activate-player transitions player 2 out of NotLaunched");
  players = playersArray(callTool("unity_mppm_list_players"));
  assert(players[1].state === "Launching" || players[1].state === "Launched", "MPPM list-players reflects player 2 as launched/launching after activation");
  const deactivatePlayer = callTool("unity_mppm_deactivate_player", { index: 2 });
  assert(deactivatePlayer.success === true && deactivatePlayer.index === 2 && deactivatePlayer.stateAfter === "NotLaunched", "MPPM deactivate-player returns player slot 2 to NotLaunched");
  players = playersArray(callTool("unity_mppm_list_players"));
  assert(players[1].state === "NotLaunched", "MPPM list-players reflects player 2 deactivated");

  const started = callTool("unity_mppm_start", { enterPlayMode: false });
  assert(started.success === true && started.enteredPlayMode === false && typeof started.message === "string", "MPPM starts the scenario with Play Mode entry skipped");
  const statusRunning = callTool("unity_mppm_status");
  assert(statusRunning.isRunning === true && statusRunning.activeScenarioName === scenarioName && statusRunning.state === "Running", "MPPM status reports the scenario running");
  const stopped = callTool("unity_mppm_stop", { exitPlayMode: false });
  assert(stopped.success === true && stopped.exitedPlayMode === false, "MPPM stops the scenario without exiting Play Mode");
  const statusStopped = callTool("unity_mppm_status");
  assert(statusStopped.isRunning === false && statusStopped.activeScenarioName === scenarioName, "MPPM status reports the scenario stopped");
  players = playersArray(callTool("unity_mppm_list_players"));
  assert(players.slice(1).every((player) => player.state === "NotLaunched"), "MPPM all clone player slots are NotLaunched after stop");
  results.mppm = {
    version: info.mppmVersion,
    activate: true,
    activatePlayer: { slot: activatePlayer.index, stateAfter: activatePlayer.stateAfter },
    start: { enteredPlayMode: started.enteredPlayMode, state: statusRunning.state },
    stop: { exitedPlayMode: stopped.exitedPlayMode, running: statusStopped.isRunning },
    finalCloneStates: players.slice(1).map((player) => ({ index: player.index, state: player.state })),
  };

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "mppm-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      mode: "batch-gpu managed worker, warm policy",
      frontend: "manou CLI generic call (native Rust routing)",
      mppmVersion: info.mppmVersion,
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    results,
    steps,
    limitations: [
      "MPPM was exercised in a batch-gpu worker with start/stop called using enterPlayMode:false and exitPlayMode:false. Play Mode entry, Multiplayer Roles, a separate virtual-editor executable/window and interactive player input were not verified.",
      "One Host scenario with one Client virtual editor was created; other role combinations, multiple virtual editors and populated-scenario persistence across editor restarts were not exercised.",
      "Player slot transitions were verified through MPPM state/list APIs (Launching/NotLaunched/Running), not by a live virtual-editor process inspection. Only Windows 11 x64 and Unity 6000.6.0f1 were tested.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`MPPM smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 7,
    component: "mppm-smoke",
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
  try { invokeTool("unity_asset_delete", { path: scenarioPath }, true); } catch { /* best effort */ }
  try { invokeTool("unity_scene_new", { discardUnsavedChanges: true }, true); } catch { /* best effort */ }
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
}
if (failure) process.exitCode = 1;
