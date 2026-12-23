#!/usr/bin/env node
// Phase 7 renderer/LOD + constraint-family smoke: create a cube LODGroup and
// inspect its LOD levels, then add position and rotation constraints with
// source transforms and verify ConstraintInfo readback.
//
// Usage: node scripts/headless-lod-constraints-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-lod-constraints-state")));
const instance = arg("--instance", "headlesslod");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-lod-constraints-smoke.json")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "180000",
  UNITY_BRIDGE_TIMEOUT: "300000",
};
const lodCube = "ManoAdvLODCube";
const positionTarget = "ManoAdvConstraintTarget";
const positionSource = "ManoAdvConstraintSource";
const rotationTarget = "ManoAdvRotationTarget";
const rotationSource = "ManoAdvRotationSource";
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
  if (payload?.data && typeof payload.data === "object") return payload.data;
  return payload;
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
  callTool("unity_scene_save", { path: "Assets/ManoAdvLodConstraintsSmokeScene.unity", overwrite: true });

  const cube = callTool("unity_gameobject_create", { name: lodCube, primitiveType: "Cube", position: { x: 0, y: 0, z: 0 } });
  assert(cube.success === true && cube.name === lodCube, "LOD fixture cube created");
  const target = callTool("unity_gameobject_create", { name: positionTarget, primitiveType: "Empty", position: { x: 0, y: 0, z: 0 } });
  const source = callTool("unity_gameobject_create", { name: positionSource, primitiveType: "Empty", position: { x: 2, y: 0, z: 0 } });
  const rotationTargetObject = callTool("unity_gameobject_create", { name: rotationTarget, primitiveType: "Empty", position: { x: 0, y: 1, z: 0 } });
  const rotationSourceObject = callTool("unity_gameobject_create", { name: rotationSource, primitiveType: "Empty", position: { x: 0, y: 1, z: 2 } });
  assert(
    [target, source, rotationTargetObject, rotationSourceObject].every((object) => object.success === true),
    "constraint source/target empties created",
  );

  const lodCreate = callTool("unity_lod_create", { path: lodCube, levels: 3 });
  assert(lodCreate.success === true && lodCreate.gameObject === lodCube && lodCreate.lodLevels === 3, "LOD create added a 3-level LODGroup to the cube");
  const lodInfo = callTool("unity_lod_info", { path: lodCube });
  assert(lodInfo.gameObject === lodCube && lodInfo.lodCount === 3 && Array.isArray(lodInfo.lods) && lodInfo.lods.length === 3, "LOD info returned three levels for the cube");
  assert(lodInfo.lods[0].rendererCount >= 1 && lodInfo.lods[1].rendererCount === 0 && lodInfo.lods[2].rendererCount === 0, "LOD level renderer assignment matches the implemented level scheme");
  assert(
    lodInfo.lods.every((lod) => typeof lod.screenRelativeTransitionHeight === "number") && typeof lodInfo.size === "number",
    "LOD info includes transition heights and size",
  );

  const positionAdd = callTool("unity_constraint_add", { path: positionTarget, type: "position", source: positionSource, activate: true });
  assert(positionAdd.success === true && positionAdd.gameObject === positionTarget && positionAdd.constraintType === "PositionConstraint" && positionAdd.hasSource === true, "position constraint added with a source and activate=true");
  const positionInfo = callTool("unity_constraint_info", { path: positionTarget });
  assert(
    positionInfo.gameObject === positionTarget && positionInfo.count === 1 && positionInfo.constraints[0].type === "PositionConstraint",
    "constraint info listed the position constraint",
  );
  assert(
    positionInfo.constraints[0].active === true && positionInfo.constraints[0].sourceCount === 1 && positionInfo.constraints[0].weight === 1,
    "position constraint info reports active=true, one source and weight 1",
  );

  const rotationAdd = callTool("unity_constraint_add", { path: rotationTarget, type: "rotation", source: rotationSource, activate: false });
  assert(rotationAdd.success === true && rotationAdd.constraintType === "RotationConstraint" && rotationAdd.hasSource === true, "rotation constraint added with a source and activate=false");
  const rotationInfo = callTool("unity_constraint_info", { path: rotationTarget });
  assert(
    rotationInfo.count === 1 && rotationInfo.constraints[0].type === "RotationConstraint" && rotationInfo.constraints[0].active === false && rotationInfo.constraints[0].sourceCount === 1,
    "rotation constraint info reports inactive with one source",
  );

  const noSourceAdd = callTool("unity_constraint_add", { path: rotationTarget, type: "scale", activate: false });
  assert(noSourceAdd.success === true && noSourceAdd.constraintType === "ScaleConstraint" && noSourceAdd.hasSource === false, "scale constraint without a source reports hasSource=false");
  const multiInfo = callTool("unity_constraint_info", { path: rotationTarget });
  assert(multiInfo.count === 2 && multiInfo.constraints.some((constraint) => constraint.type === "ScaleConstraint" && constraint.sourceCount === 0), "constraint info lists multiple constraints with source counts");

  try {
    for (const path of [rotationTarget, rotationSource, positionTarget, positionSource, lodCube]) {
      callTool("unity_gameobject_delete", { path });
    }
  } catch {
    // The disposable named scene is discarded on worker stop.
  }

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-lod-constraints-smoke",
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
    lod: { create: lodCreate, info: lodInfo },
    constraints: {
      position: { add: positionAdd, info: positionInfo },
      rotation: { add: rotationAdd, info: rotationInfo },
      scaleWithoutSource: { add: noSourceAdd, info: multiInfo },
    },
    steps,
    knownLimitations: [
      "LOD coverage checked LODGroup creation/info on one renderer; LOD switching/culling, multi-renderer level assignment and custom transition arrays remain unverified.",
      "Constraint coverage added position/rotation/scale constraints and checked info (active/weight/sourceCount); actual solve behavior, aim/parent/lookat types, activation progression and removal were not exercised.",
      "Only Windows 11 x64, Unity 6000.6.0f1, batch-gpu worker verified.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`LOD/constraints smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-lod-constraints-smoke",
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
