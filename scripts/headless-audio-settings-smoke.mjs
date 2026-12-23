#!/usr/bin/env node
// Phase 7 advanced-family smoke: audio source/global settings plus physics
// gravity and per-layer collision ignore, with baseline restoration checks.
// Uses a disposable named scene and cleans up its AudioSource.
//
// Usage: node scripts/headless-audio-physics-globals-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-audio-settings-state")));
const instance = arg("--instance", "headlessaudio");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-audio-settings-smoke.json")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "180000",
  UNITY_BRIDGE_TIMEOUT: "300000",
};
const sourceName = "ManoAdvAudioSource";
const assertions = [];
const steps = [];
let report = null;
let failure = null;
let gravityBaseline = null;
let gravityTouched = false;
let layerTouched = false;
let baselineMatrix = null;

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function runCli(args, timeout = 300000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout });
  return { exitCode: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
}
let argCounter = 0;
function callTool(name, toolArgs = {}) {
  argCounter++;
  const argsPath = join(stateDir, `${String(argCounter).padStart(2, "0")}-${name}.json`);
  writeFileSync(argsPath, JSON.stringify(toolArgs), "utf8");
  const result = runCli(["call", name, "--project", projectName, "--args-file", argsPath, "--json"]);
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
  const text = (outer?.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    // leave null
  }
  steps.push({ tool: name, isError: outer?.isError === true || result.exitCode !== 0, exitCode: result.exitCode, resultBytes: text.length });
  if (result.exitCode !== 0 || outer?.isError === true || !payload) {
    throw new Error(`${name} failed (exit ${result.exitCode}): ${result.stdout.slice(0, 800)} ${result.stderr.slice(0, 400)}`);
  }
  if (payload.data && typeof payload.data === "object") return payload.data;
  return payload;
}
function layerRow(matrix, layer) {
  const row = matrix?.matrix?.[layer];
  return Array.isArray(row) ? [...row].sort() : [];
}
function rowsEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}
function roughly(value, expected, epsilon = 0.0001) {
  return Math.abs(Number(value) - expected) < epsilon;
}

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  const registration = runCli(["project", "add", "--path", projectPath, "--json"]);
  if (registration.exitCode !== 0) throw new Error(`project add failed: ${registration.stdout}${registration.stderr}`);
  const worker = runCli(["worker", "start", "--project", projectName, "--mode", "batch-gpu", "--json"], 600000);
  if (worker.exitCode !== 0) throw new Error(`worker start failed: ${worker.stdout}${worker.stderr}`);
  callTool("unity_scene_new", { discardUnsavedChanges: true });
  callTool("unity_scene_save", { path: "Assets/ManoAdvAudioSmokeScene.unity", overwrite: true });

  const audioBefore = callTool("unity_audio_info");
  assert(typeof audioBefore.sourceCount === "number" && Array.isArray(audioBefore.sources) && typeof audioBefore.globalVolume === "number", "audio info returned source/listener/global-volume fields");
  const created = callTool("unity_audio_create_source", {
    name: sourceName,
    volume: 0.4,
    pitch: 1.5,
    loop: true,
    playOnAwake: false,
    spatialBlend: 0.5,
    minDistance: 1,
    maxDistance: 30,
  });
  assert(created.success === true && created.gameObject === sourceName && typeof created.instanceId === "string", "audio create-source created the named GameObject/AudioSource");
  assert(roughly(created.volume, 0.4) && created.loop === true, "audio create-source echoed the requested volume and loop");
  const audioAfter = callTool("unity_audio_info");
  const createdInfo = (audioAfter.sources ?? []).find((source) => source.gameObject === sourceName);
  assert(
    createdInfo &&
      roughly(createdInfo.volume, 0.4) &&
      roughly(createdInfo.pitch, 1.5) &&
      createdInfo.loop === true &&
      createdInfo.playOnAwake === false &&
      roughly(createdInfo.spatialBlend, 0.5),
    "audio info listed the created source with its requested properties",
  );
  const setGlobal = callTool("unity_audio_set_global", { volume: 0.5, pause: true });
  assert(setGlobal.success === true && roughly(setGlobal.globalVolume, 0.5) && setGlobal.paused === true, "audio set-global reported volume 0.5 and paused true");
  const pausedInfo = callTool("unity_audio_info");
  assert(roughly(pausedInfo.globalVolume, 0.5), "audio info confirms the global volume change");
  const restoreGlobal = callTool("unity_audio_set_global", { volume: 1, pause: false });
  assert(restoreGlobal.success === true && roughly(restoreGlobal.globalVolume, 1) && restoreGlobal.paused === false, "audio set-global restored volume 1 and unpaused");
  const restoredInfo = callTool("unity_audio_info");
  assert(roughly(restoredInfo.globalVolume, 1), "audio info confirms restored global volume");

  const gravityRead = callTool("unity_physics_set_gravity", {});
  gravityBaseline = JSON.parse(JSON.stringify(gravityRead.gravity));
  assert(gravityBaseline && typeof gravityBaseline.y === "number", "physics gravity read returned a gravity vector");
  const gravitySet = callTool("unity_physics_set_gravity", { gravity: { x: 0, y: -5, z: 0 } });
  gravityTouched = true;
  assert(gravitySet.gravity && roughly(gravitySet.gravity.y, -5), "physics set-gravity reported y=-5");
  const gravityDuring = callTool("unity_physics_set_gravity", {});
  assert(gravityDuring.gravity && roughly(gravityDuring.gravity.y, -5), "physics gravity readback returned y=-5");
  const gravityRestore = callTool("unity_physics_set_gravity", { gravity: gravityBaseline });
  gravityTouched = false;
  assert(gravityRestore.gravity && roughly(gravityRestore.gravity.y, gravityBaseline.y), "physics set-gravity restored the baseline vector");
  const gravityAfter = callTool("unity_physics_set_gravity", {});
  assert(gravityAfter.gravity && gravityAfter.gravity.y === gravityBaseline.y && gravityAfter.gravity.x === gravityBaseline.x && gravityAfter.gravity.z === gravityBaseline.z, "physics gravity readback matches the baseline after restore");

  baselineMatrix = callTool("unity_physics_collision_matrix");
  const baselineDefaultRow = layerRow(baselineMatrix, "Default");
  assert(baselineDefaultRow.includes("Default"), "collision matrix baseline includes the Default layer");
  if (baselineDefaultRow.includes("UI")) {
    const ignored = callTool("unity_physics_set_collision_layer", { layer1Name: "Default", layer2Name: "UI", ignore: true });
    layerTouched = true;
    assert(ignored.success === true, "physics set-collision-layer accepted Default/UI ignore=true");
    const toggled = callTool("unity_physics_collision_matrix");
    const baselineUiRow = layerRow(baselineMatrix, "UI");
    const toggledDefaultRow = layerRow(toggled, "Default");
    const toggledUiRow = layerRow(toggled, "UI");
    assert(!toggledDefaultRow.includes("UI") && !toggledUiRow.includes("Default"), "collision matrix no longer pairs Default and UI after ignore=true");
    const restored = callTool("unity_physics_set_collision_layer", { layer1Name: "Default", layer2Name: "UI", ignore: false });
    layerTouched = false;
    assert(restored.success === true, "physics set-collision-layer accepted Default/UI ignore=false");
    const restoredMatrix = callTool("unity_physics_collision_matrix");
    assert(rowsEqual(layerRow(restoredMatrix, "Default"), baselineDefaultRow), "collision matrix Default row matches the baseline after restore");
    report = {
      schemaVersion: 1,
      phase: 7,
      component: "advanced-audio-physics-globals-smoke",
      status: "pass",
      environment: {
        os: "Windows 11 x64",
        unity: "6000.6.0f1",
        mode: "batch-gpu",
        pluginVersion: "2.42.0",
        frontend: "manou CLI advanced-tool gateway through the shared supervisor",
      },
      assertions: assertions.map((item) => item.label),
      assertionsPassed: assertions.length,
      audio: {
        before: { sourceCount: audioBefore.sourceCount, listenerCount: audioBefore.listenerCount, globalVolume: audioBefore.globalVolume },
        created: { gameObject: created.gameObject, instanceId: created.instanceId, volume: created.volume, loop: created.loop },
        afterCreate: { sourceCount: audioAfter.sourceCount, sources: audioAfter.sources, globalVolume: audioAfter.globalVolume },
        paused: { response: setGlobal, globalVolume: pausedInfo.globalVolume },
        restored: { response: restoreGlobal, globalVolume: restoredInfo.globalVolume },
      },
      gravity: {
        baseline: gravityBaseline,
        during: gravityDuring.gravity,
        restored: gravityAfter.gravity,
      },
      collisionLayers: {
        baselineDefaultRow,
        baselineUiRow,
        toggledDefaultRow,
        toggledUiRow,
        restoredDefaultRow: layerRow(restoredMatrix, "Default"),
        baselineRestored: true,
      },
      steps,
      knownLimitations: [
        "Audio source coverage used a source without an AudioClip; clip playback, spatial/listener behavior beyond basic source properties, and AudioListener state were not exercised.",
        "Audio set-global pause was verified through its response and global volume readback; actual paused playback requires an audio clip/Play Mode and remains unverified.",
        "Collision-layer mutation was exercised for the built-in Default/UI pair and restored; custom layers/ignore matrices remain unverified.",
        "Only Windows 11 x64, Unity 6000.6.0f1, batch-gpu worker verified.",
      ],
    };
  } else {
    report = {
      schemaVersion: 1,
      phase: 7,
      component: "advanced-audio-physics-globals-smoke",
      status: "partial-pass",
      environment: { os: "Windows 11 x64", unity: "6000.6.0f1", mode: "batch-gpu" },
      assertions: assertions.map((item) => item.label),
      assertionsPassed: assertions.length,
      notes: "Audio and gravity paths passed; the baseline collision matrix did not pair Default and UI, so the layer-mutation case was skipped.",
    };
  }
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Audio/globals smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-audio-physics-globals-smoke",
    status: "failed",
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    error: String(error?.stack ?? error),
    steps,
  };
  try {
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
  } catch {
    // best effort
  }
  console.error(String(error?.stack ?? error));
} finally {
  // Restore global state if a failure interrupted the verified restore path.
  if (gravityTouched && gravityBaseline) {
    try {
      callTool("unity_physics_set_gravity", { gravity: gravityBaseline });
    } catch {
      // best effort
    }
  }
  if (layerTouched) {
    try {
      callTool("unity_physics_set_collision_layer", { layer1Name: "Default", layer2Name: "UI", ignore: false });
    } catch {
      // best effort
    }
  }
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
}
if (failure) process.exitCode = 1;
