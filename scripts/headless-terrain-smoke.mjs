#!/usr/bin/env node
// Phase 7 terrain-family smoke: create/list/inspect a 65-resolution terrain,
// flatten, set/get heights, raise/lower, set/get a height region and read
// steepness through the CLI advanced-tool gateway. Uses a disposable named
// scene and a generated terrain-data asset which is removed at the end.
//
// Usage: node scripts/headless-terrain-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-terrain-state")));
const instance = arg("--instance", "headlessterrain");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-terrain-smoke.json")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "180000",
  UNITY_BRIDGE_TIMEOUT: "300000",
};
const terrainName = "ManoAdvTerrain";
const dataPath = "Assets/ManoAdvTerrainSmokeData.asset";
const scenePath = "Assets/ManoAdvTerrainSmokeScene.unity";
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
function callTool(name, toolArgs = {}, allowError = false) {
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
  if ((result.exitCode !== 0 || outer?.isError === true || !payload) && !allowError) {
    throw new Error(`${name} failed (exit ${result.exitCode}): ${result.stdout.slice(0, 800)} ${result.stderr.slice(0, 400)}`);
  }
  if (payload?.data && typeof payload.data === "object") return payload.data;
  return payload;
}
function roughly(value, expected, epsilon = 0.15) {
  return Math.abs(Number(value) - expected) <= epsilon;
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
  callTool("unity_scene_save", { path: scenePath, overwrite: true });

  const created = callTool("unity_terrain_create", {
    name: terrainName,
    width: 200,
    length: 200,
    height: 100,
    heightmapResolution: 65,
    position: { x: 0, y: 0, z: 0 },
    dataPath,
    overwrite: true,
  });
  assert(
    created.success === true && created.name === terrainName && created.dataPath === dataPath && created.heightmapResolution === 65,
    "terrain create returned the requested name, data path and 65 heightmap resolution",
  );
  assert(created.size?.x === 200 && created.size?.y === 100 && created.size?.z === 200, "terrain create reported the requested 200x100x200 size");

  const info = callTool("unity_terrain_info", { name: terrainName });
  assert(
    info.name === terrainName && info.size?.x === 200 && info.size?.y === 100 && info.size?.z === 200 && info.heightmapResolution === 65 && info.drawHeightmap === true,
    "terrain info returned name, size, resolution and draw flags",
  );
  const list = callTool("unity_terrain_list");
  assert(
    list.count >= 1 && list.terrains.some((terrain) => terrain.name === terrainName && terrain.isActive === true),
    "terrain list returned the created active terrain",
  );

  const flatten = callTool("unity_terrain_flatten", { name: terrainName, height: 0.25 });
  assert(flatten.success === true && roughly(flatten.height, 0.25, 0.0001) && flatten.resolution === 65, "terrain flatten accepted height 0.25 at resolution 65");
  const flatHeight = callTool("unity_terrain_get_height", { name: terrainName, worldX: 100, worldZ: 100 });
  assert(roughly(flatHeight.height, 25, 0.2), "terrain height after flatten is 25 units at the center");
  assert(flatHeight.worldX === 100 && flatHeight.worldZ === 100, "terrain get-height echoes the world coordinates");

  const setHeight = callTool("unity_terrain_set_height", { name: terrainName, x: 0.5, z: 0.5, height: 0.8, radius: 1 });
  assert(setHeight.success === true && roughly(setHeight.height, 0.8, 0.0001), "terrain set-height accepted height 0.8 at normalized center");
  const raisedHeight = callTool("unity_terrain_get_height", { name: terrainName, worldX: 100, worldZ: 100 });
  assert(roughly(raisedHeight.height, 80, 0.2), "terrain height after set-height is 80 units at the center");

  const raiseLower = callTool("unity_terrain_raise_lower", { name: terrainName, x: 0.5, z: 0.5, delta: 0.1, radius: 3, falloff: "smooth" });
  assert(raiseLower.success === true && roughly(raiseLower.delta, 0.1, 0.0001) && raiseLower.falloff === "smooth", "terrain raise-lower accepted delta 0.1 with smooth falloff");
  const raisedHeight2 = callTool("unity_terrain_get_height", { name: terrainName, worldX: 100, worldZ: 100 });
  assert(roughly(raisedHeight2.height, 90, 0.2), "terrain height after raise-lower is about 90 units at the center");

  const region = callTool("unity_terrain_set_heights_region", {
    name: terrainName,
    xBase: 10,
    yBase: 10,
    heights: [
      [0.1, 0.2],
      [0.3, 0.4],
    ],
  });
  assert(region.success === true && region.startX === 10 && region.startZ === 10 && region.width === 2 && region.height === 2 && region.pointsSet === 4, "terrain set-heights-region reported the 2x2 region at (10,10)");
  const regionRead = callTool("unity_terrain_get_heights_region", { name: terrainName, xBase: 10, yBase: 10, width: 2, height: 2 });
  const regionValues = regionRead.heights;
  assert(
    regionRead.startX === 10 && regionRead.startZ === 10 && regionRead.width === 2 && regionRead.height === 2,
    "terrain get-heights-region returned the requested 2x2 region at (10,10)",
  );
  assert(
    Array.isArray(regionValues) && regionValues.length === 4 && Array.isArray(regionRead.heights),
    "terrain get-heights-region returned a flat 4-value height array",
  );
  assert(
    Array.isArray(regionValues) &&
      roughly(regionValues[0], 0.1, 0.02) &&
      roughly(regionValues[1], 0.2, 0.02) &&
      roughly(regionValues[2], 0.3, 0.02) &&
      roughly(regionValues[3], 0.4, 0.02),
    "terrain region readback matches the written 2x2 heights row-major",
  );
  const regionHeight = callTool("unity_terrain_get_height", { name: terrainName, worldX: 31.25, worldZ: 31.25 });
  assert(roughly(regionHeight.height, 10, 0.5), "terrain height inside the written region is about 10 units");
  const steepness = callTool("unity_terrain_get_steepness", { name: terrainName, worldX: 50, worldZ: 50 });
  assert(typeof steepness.steepness === "number", "terrain get-steepness returned a numeric slope");
  assert(roughly(steepness.x, 0.25, 0.01) && roughly(steepness.z, 0.25, 0.01), "terrain get-steepness converted world (50,50) to normalized (0.25,0.25)");

  const deleted = callTool("unity_asset_delete", { path: dataPath }, true);
  if (deleted?.success === true) {
    steps.push({ tool: "terrain data cleanup", isError: false, exitCode: 0, resultBytes: 0 });
  }

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-terrain-smoke",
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
    terrain: {
      created: { name: created.name, instanceId: created.instanceId, size: created.size, heightmapResolution: created.heightmapResolution, dataPath },
      info: { name: info.name, size: info.size, heightmapResolution: info.heightmapResolution, drawHeightmap: info.drawHeightmap, materialType: info.materialType },
      list: { count: list.count, names: list.terrains.map((terrain) => terrain.name) },
      heights: {
        afterFlatten: flatHeight.height,
        afterSetHeight: raisedHeight.height,
        afterRaiseLower: raisedHeight2.height,
        region: { written: [[0.1, 0.2], [0.3, 0.4]], read: regionValues, worldSample: regionHeight.height },
        steepness,
      },
    },
    steps,
    knownLimitations: [
      "Terrain coverage exercised create/list/info, flatten, set/get height, raise/lower, set/get a 2x2 height region and steepness; terrain layers/textures, trees, details, holes, resize, neighbor connections, heightmap import/export and grid creation remain unverified.",
      "Only Windows 11 x64, Unity 6000.6.0f1, batch-gpu worker with the built-in Terrain module verified; rendering/tessellation and custom terrain materials were not exercised.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Terrain smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-terrain-smoke",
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
