#!/usr/bin/env node
// Phase 7 advanced-family smoke: physics queries (raycast / overlap sphere /
// overlap box, collision matrix) against a real freshly-created cube collider,
// plus particle-system creation, inspection, main/emission/shape updates and
// playback through the CLI advanced-tool gateway.
//
// Usage: node scripts/headless-physics-particles-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-physics-particles-state")));
const instance = arg("--instance", "headlessphys");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-physics-particles-smoke.json")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "180000",
  UNITY_BRIDGE_TIMEOUT: "300000",
};
const cubeName = "ManoAdvPhysicsCube";
const particlesName = "ManoAdvParticles";
const assertions = [];
const steps = [];
let report = null;
let failure = null;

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
function jsonClean(value) {
  return JSON.parse(JSON.stringify(value));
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
  // Give the worker a named scene so a later worker stop can discard the
  // disposable modifications instead of refusing an unnamed dirty scene.
  callTool("unity_scene_save", { path: "Assets/ManoAdvPhysicsSmokeScene.unity", overwrite: true });

  const cube = callTool("unity_gameobject_create", {
    name: cubeName,
    primitiveType: "Cube",
    position: { x: 0, y: 0, z: 0 },
  });
  assert(cube.success === true && cube.name === cubeName && typeof cube.instanceId === "string", "physics fixture cube created with a collider-bearing primitive");

  const raycast = callTool("unity_physics_raycast", {
    origin: { x: 0, y: 5, z: 0 },
    direction: { x: 0, y: -1, z: 0 },
    maxDistance: 20,
  });
  assert(raycast.hit === true, "raycast hit the fixture cube");
  assert(raycast.hitInfo?.gameObject === cubeName && raycast.hitInfo?.colliderType === "BoxCollider", "raycast hit info names the cube and its BoxCollider");
  assert(
    Math.abs(raycast.hitInfo?.distance - 4.5) < 0.001 && Math.abs(raycast.hitInfo?.point?.y - 0.5) < 0.001 && raycast.hitInfo?.normal?.y === 1,
    "raycast distance, point and normal match the cube top face",
  );

  const sphere = callTool("unity_physics_overlap_sphere", { center: { x: 0, y: 0, z: 0 }, radius: 1.1 });
  assert(sphere.count >= 1 && sphere.colliders.some((collider) => collider.gameObject === cubeName && collider.colliderType === "BoxCollider"), "overlap-sphere returned the fixture cube collider");

  const box = callTool("unity_physics_overlap_box", {
    center: { x: 0, y: 0, z: 0 },
    halfExtents: { x: 1, y: 1, z: 1 },
  });
  assert(box.count >= 1 && box.colliders.some((collider) => collider.gameObject === cubeName), "overlap-box returned the fixture cube collider");

  const matrix = callTool("unity_physics_collision_matrix");
  assert(
    matrix.matrix && Array.isArray(matrix.matrix.Default) && matrix.matrix.Default.includes("Default") && matrix.matrix.Default.includes("UI"),
    "collision matrix returned layer names with Default/UI layers",
  );

  const particle = callTool("unity_particle_create", {
    name: particlesName,
    position: { x: 2, y: 0, z: 0 },
    duration: 2,
    loop: false,
    startLifetime: 1,
    startSpeed: 2,
    startSize: 0.2,
    maxParticles: 50,
  });
  assert(particle.success === true && particle.name === particlesName && typeof particle.instanceId === "string", "particle system created with the requested name");
  const defaultInfo = callTool("unity_particle_info", { path: particlesName });
  assert(defaultInfo.name === particlesName && defaultInfo.main?.duration === 2 && defaultInfo.main?.loop === false && defaultInfo.main?.startSpeed === 2, "particle info returned the created main-module defaults");
  assert(defaultInfo.main?.maxParticles === 50 && defaultInfo.main?.startSize === 0.2 && defaultInfo.emission?.rateOverTime === 10, "particle info returned created max particles, start size and emission rate");
  assert(defaultInfo.shape?.shapeType === "Cone", "particle info returned the default shape module");

  const setMain = callTool("unity_particle_set_main", { path: particlesName, startSpeed: 3.5, maxParticles: 42, loop: true });
  assert(["loop", "startSpeed", "maxParticles"].every((name) => (setMain.updated ?? []).includes(name)), "particle set-main reported the requested updates");
  const emission = callTool("unity_particle_set_emission", { path: particlesName, enabled: true, rateOverTime: 12 });
  assert(["enabled", "rateOverTime"].every((name) => (emission.updated ?? []).includes(name)), "particle set-emission reported the requested updates");
  const shape = callTool("unity_particle_set_shape", { path: particlesName, shapeType: "Sphere", radius: 0.5 });
  assert(["shapeType", "radius"].every((name) => (shape.updated ?? []).includes(name)), "particle set-shape reported the requested updates");
  const updatedInfo = callTool("unity_particle_info", { path: particlesName });
  assert(
    updatedInfo.main?.startSpeed === 3.5 &&
      updatedInfo.main?.maxParticles === 42 &&
      updatedInfo.main?.loop === true &&
      updatedInfo.emission?.rateOverTime === 12 &&
      updatedInfo.shape?.shapeType === "Sphere" &&
      Math.abs(updatedInfo.shape?.radius - 0.5) < 0.0001,
    "particle info confirms main, emission and shape updates",
  );
  const play = callTool("unity_particle_playback", { path: particlesName, action: "play" });
  const stop = callTool("unity_particle_playback", { path: particlesName, action: "stop" });
  assert(play.success === true && play.action === "play" && stop.success === true && stop.action === "stop", "particle playback accepted play and stop");

  try {
    callTool("unity_gameobject_delete", { path: particlesName });
    callTool("unity_gameobject_delete", { path: cubeName });
  } catch {
    // The disposable smoke scene is discarded on worker stop anyway.
  }

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-physics-particles-smoke",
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
    physics: {
      fixtureCube: { name: cube.name, instanceId: cube.instanceId },
      raycast: jsonClean(raycast),
      overlapSphere: jsonClean(sphere),
      overlapBox: jsonClean(box),
      collisionMatrix: jsonClean(matrix),
    },
    particles: {
      created: { name: particlesName, instanceId: particle.instanceId },
      defaultInfo: jsonClean(defaultInfo),
      updatedInfo: jsonClean(updatedInfo),
      setMain: jsonClean(setMain),
      setEmission: jsonClean(emission),
      setShape: jsonClean(shape),
      playback: { play: jsonClean(play), stop: jsonClean(stop) },
    },
    steps,
    knownLimitations: [
      "Physics queries were verified against a simple BoxCollider cube in a disposable unsaved scene; layer masks, triggers, non-primitive colliders, gravity/layer-setting mutations remain unverified.",
      "Particle coverage was verified for create/info/main/emission/shape/playback in edit mode only; Play Mode particle simulation, rendering and VFX Graph remain unverified.",
      "Only Windows 11 x64, Unity 6000.6.0f1, batch-gpu worker verified; optional packages and rendering effects remain unverified.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Physics/particles smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-physics-particles-smoke",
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
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
}
if (failure) process.exitCode = 1;
