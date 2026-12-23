#!/usr/bin/env node
// Phase 7 navigation-family smoke: build a NavMesh from static floor/wall
// primitives, inspect it, add a NavMeshAgent and carving obstacle, set a
// destination, then clear the NavMesh and verify all readbacks.
//
// Usage: node scripts/headless-navigation-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-navigation-state")));
const instance = arg("--instance", "headlessnav");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-navigation-smoke.json")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "180000",
  UNITY_BRIDGE_TIMEOUT: "300000",
};
const floorName = "ManoAdvNavFloor";
const wallName = "ManoAdvNavWall";
const agentName = "ManoAdvNavAgentObject";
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
  callTool("unity_scene_save", { path: "Assets/ManoAdvNavigationSmokeScene.unity", overwrite: true });

  const floor = callTool("unity_gameobject_create", { name: floorName, primitiveType: "Cube", position: { x: 0, y: 0, z: 0 }, scale: { x: 20, y: 0.2, z: 20 } });
  const wall = callTool("unity_gameobject_create", { name: wallName, primitiveType: "Cube", position: { x: 3, y: 1, z: 0 }, scale: { x: 2, y: 2, z: 2 } });
  const agentObject = callTool("unity_gameobject_create", { name: agentName, primitiveType: "Empty", position: { x: 0, y: 1, z: 0 } });
  assert([floor, wall, agentObject].every((object) => object.success === true), "navigation floor, wall and agent-object fixtures created");

  const floorStatic = callTool("unity_taglayer_set_static", { path: floorName, isStatic: true });
  const wallStatic = callTool("unity_taglayer_set_static", { path: wallName, isStatic: true });
  assert(floorStatic.isStatic === true && wallStatic.isStatic === true, "floor and wall marked static so the NavMesh bake can consume their geometry");

  const bake = callTool("unity_navmesh_bake", {});
  assert(bake.success === true && bake.vertices > 0 && bake.triangles > 0, "navmesh bake produced vertices and triangles");
  const infoAfterBake = callTool("unity_navmesh_info");
  assert(
    infoAfterBake.hasNavMesh === true && infoAfterBake.vertices > 0 && infoAfterBake.triangles > 0 && infoAfterBake.agentCount === 0 && infoAfterBake.obstacleCount === 0,
    "navmesh info reports a baked mesh with no agents or obstacles",
  );
  assert(
    Array.isArray(infoAfterBake.agentTypes) && infoAfterBake.agentTypes.some((type) => type.name === "Humanoid" && typeof type.radius === "number" && typeof type.height === "number"),
    "navmesh info returned agent type settings",
  );

  const addedAgent = callTool("unity_navmesh_add_agent", { path: agentName, speed: 2, angularSpeed: 120, acceleration: 8, stoppingDistance: 0.5, radius: 0.5, height: 2 });
  assert(addedAgent.success === true && addedAgent.gameObject === agentName && addedAgent.speed === 2 && addedAgent.radius === 0.5 && addedAgent.height === 2, "navmesh add-agent applied the requested agent settings");
  const infoAfterAgent = callTool("unity_navmesh_info");
  assert(infoAfterAgent.agentCount === 1 && infoAfterAgent.hasNavMesh === true, "navmesh info reports the added agent");

  const obstacle = callTool("unity_navmesh_add_obstacle", { path: wallName, carve: true, shape: "box" });
  assert(obstacle.success === true && obstacle.gameObject === wallName && obstacle.carving === true && obstacle.shape === "Box", "navmesh add-obstacle added a carving Box obstacle");
  const infoAfterObstacle = callTool("unity_navmesh_info");
  assert(infoAfterObstacle.obstacleCount === 1 && infoAfterObstacle.hasNavMesh === true, "navmesh info reports the added obstacle");

  const destination = callTool("unity_navmesh_set_destination", { path: agentName, destination: { x: 5, y: 0.1, z: 5 } });
  assert(destination.success === true && destination.gameObject === agentName && typeof destination.destination === "string", "navmesh set-destination accepted the agent destination");
  const infoAfterDestination = callTool("unity_navmesh_info");
  assert(infoAfterDestination.hasNavMesh === true && infoAfterDestination.agentCount === 1 && infoAfterDestination.obstacleCount === 1, "navmesh info remains consistent after setting a destination");

  const clear = callTool("unity_navmesh_clear", {});
  assert(clear.success === true, "navmesh clear accepted the request");
  const infoAfterClear = callTool("unity_navmesh_info");
  assert(
    infoAfterClear.hasNavMesh === false && infoAfterClear.vertices === 0 && infoAfterClear.triangles === 0 && infoAfterClear.agentCount === 1 && infoAfterClear.obstacleCount === 1,
    "navmesh info reports cleared geometry while agent/obstacle counts remain",
  );

  try {
    for (const path of [agentName, wallName, floorName]) callTool("unity_gameobject_delete", { path });
  } catch {
    // The disposable named scene is discarded on worker stop.
  }

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-navigation-smoke",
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
    navigation: {
      fixtures: { floor: floor.name, wall: wall.name, agentObject: agentObject.name, staticFlags: { floor: floorStatic.isStatic, wall: wallStatic.isStatic } },
      bake,
      infoAfterBake,
      agent: { add: addedAgent, infoAfter: infoAfterAgent },
      obstacle: { add: obstacle, infoAfter: infoAfterObstacle },
      destination: { response: destination, infoAfter: infoAfterDestination },
      clear: { response: clear, infoAfter: infoAfterClear },
    },
    steps,
    knownLimitations: [
      "NavMesh geometry was made static via unity_taglayer_set_static; the bake tools themselves do not mark renderers as navigation-static. Baking without static flags is reported as success with zero geometry.",
      "Agent movement and obstacle carving behavior were verified only at the API/readback level in edit mode; no Play Mode pathfinding/steering simulation was exercised.",
      "Custom agent types, off-mesh links, NavMeshSurface/AI Navigation package workflows and runtime rebaking remain unverified.",
      "Only Windows 11 x64, Unity 6000.6.0f1, batch-gpu worker verified.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Navigation smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-navigation-smoke",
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
