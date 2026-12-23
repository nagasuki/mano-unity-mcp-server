#!/usr/bin/env node
// Terrain details/holes/grid smoke: default detail resolution on script-created
// terrain data, detail prototype add/paint/scatter/clear with detail-layer
// readback, xBase/yBase/2D-holes region plus circle fallback with hole-map
// readback, 2x2 terrain grid creation and neighbor assignment with Terrain
// neighbor readback.
//
// Usage: node scripts/headless-terrain-details-holes-grid-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-terrain-details-state")));
const instance = arg("--instance", "headlessterraindetails");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-terrain-details-holes-grid-smoke.json")));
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
const terrainName = `ManoTerrainSmoke-${runId}`;
const terrainDataPath = `Assets/${terrainName}_Data.asset`;
const tileBaseName = `ManoTerrainGrid-${runId}`;
const tileNames = [0, 1].flatMap((z) => [0, 1].map((x) => `${tileBaseName}_${x}_${z}`));
const tileDataPaths = tileNames.map((tile) => `Assets/TerrainData/${tile}_Data.asset`);
const scenePath = "Assets/ManoTerrainDetailsSmokeScene.unity";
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
    throw new Error(`${tool} failed (exit ${result.exitCode}): ${result.stdout.slice(0, 900)} ${result.stderr.slice(0, 400)}`);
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
function detailReadCode(name) {
  return `var t = GameObject.Find("${name}")?.GetComponent<Terrain>(); if (t == null) return "missing"; ` +
    `var d = t.terrainData; var layer = d.GetDetailLayer(0, 0, d.detailResolution, d.detailResolution, 0); ` +
    `int sum = 0; for (int z = 0; z < d.detailResolution; z++) for (int x = 0; x < d.detailResolution; x++) sum += layer[z, x]; ` +
    `return "res=" + d.detailResolution + ";sum=" + sum;`;
}
function holesReadCode(name) {
  return `var t = GameObject.Find("${name}")?.GetComponent<Terrain>(); if (t == null) return "missing"; ` +
    `var d = t.terrainData; var h = d.GetHoles(0, 0, 2, 2); ` +
    `return h[0, 0] + "," + h[0, 1] + "," + h[1, 0] + "," + h[1, 1] + ";res=" + d.holesResolution;`;
}
function neighborReadCode(name) {
  return `var t = GameObject.Find("${name}")?.GetComponent<Terrain>(); if (t == null) return "missing"; ` +
    `return "L=" + (t.leftNeighbor ? t.leftNeighbor.name : "none") + ";T=" + (t.topNeighbor ? t.topNeighbor.name : "none") + ` +
    `";R=" + (t.rightNeighbor ? t.rightNeighbor.name : "none") + ";B=" + (t.bottomNeighbor ? t.bottomNeighbor.name : "none");`;
}
function parseDetailResult(result) {
  const match = /^res=(\d+);sum=(\d+)$/.exec(String(result ?? "").trim());
  if (!match) throw new Error(`unexpected detail readback: ${result}`);
  return { resolution: Number(match[1]), sum: Number(match[2]) };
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

  const created = callTool("unity_terrain_create", {
    name: terrainName,
    width: 200,
    length: 200,
    height: 50,
    heightmapResolution: 129,
    position: { x: -800, y: 0, z: -800 },
    dataPath: terrainDataPath,
  });
  assert(created.success === true && created.name === terrainName && created.heightmapResolution === 129, "terrain-create creates the fixture terrain");
  let info = callTool("unity_terrain_info", { name: terrainName });
  assert(info.detailResolution === 1024, "script-created terrain initializes a usable detail resolution (1024)");
  assert(info.size.x === 200 && info.size.z === 200 && info.detailPrototypes.length === 0, "terrain info reports size and empty prototypes before detail work");

  const prototype = callTool("unity_terrain_add_detail_prototype", { name: terrainName, prefabPath: "Assets/AuthoringCube.prefab" });
  assert(prototype.success === true && prototype.prototypeIndex === 0 && prototype.totalPrototypes === 1, "add-detail-prototype installs the first prefab prototype");
  info = callTool("unity_terrain_info", { name: terrainName });
  assert(info.detailPrototypes.length === 1 && info.detailPrototypes[0].prototype === "Assets/AuthoringCube.prefab", "terrain info reports the added detail prototype");
  const initial = parseDetailResult(callTool("unity_execute_code", { code: detailReadCode(terrainName) }).result);
  assert(initial.resolution === 1024 && initial.sum === 0, "detail layer starts empty at resolution 1024");

  const painted = callTool("unity_terrain_paint_detail", { name: terrainName, x: 0.5, z: 0.5, detailIndex: 0, radius: 10, density: 8 });
  assert(painted.success === true && painted.prototypeIndex === 0 && painted.radius === 10 && painted.density === 8, "paint-detail accepts the documented detailIndex and brush settings");
  let detail = parseDetailResult(callTool("unity_execute_code", { code: detailReadCode(terrainName) }).result);
  assert(detail.sum > 0, "paint-detail writes non-zero density into the detail layer");
  const paintedSum = detail.sum;

  const scattered = callTool("unity_terrain_scatter_detail", { name: terrainName, detailIndex: 0, density: 4, coverage: 0.25, seed: 123 });
  assert(scattered.success === true && scattered.prototypeIndex === 0 && scattered.resolution === 1024 && scattered.pixelsPainted > 0, "scatter-detail paints deterministic coverage");
  detail = parseDetailResult(callTool("unity_execute_code", { code: detailReadCode(terrainName) }).result);
  assert(detail.sum > 0 && detail.sum >= paintedSum, "scatter-detail leaves a populated detail layer");
  const scatteredSum = detail.sum;

  const cleared = callTool("unity_terrain_clear_detail", { name: terrainName, detailIndex: 0 });
  assert(cleared.success === true && cleared.resolution === 1024, "clear-detail accepts the documented detailIndex");
  detail = parseDetailResult(callTool("unity_execute_code", { code: detailReadCode(terrainName) }).result);
  assert(detail.sum === 0, "clear-detail empties the detail layer");
  results.details = { detailResolution: info.detailResolution, prototypeIndex: prototype.prototypeIndex, paintedSum, scatterPixels: scattered.pixelsPainted, scatterSum: scatteredSum, clearedSum: detail.sum };

  const holes = callTool("unity_terrain_set_holes", { name: terrainName, xBase: 0, yBase: 0, holes: [[true, false], [false, true]] });
  assert(holes.success === true && holes.startX === 0 && holes.startZ === 0 && holes.width === 2 && holes.height === 2 && holes.pointsSet === 4, "set-holes applies an xBase/yBase/holes region of the documented shape");
  assert(holes.holesCut === 2, "set-holes reports two cut holes in the mixed 2x2 region");
  const holeReadback = String(callTool("unity_execute_code", { code: holesReadCode(terrainName) }).result);
  assert(holeReadback.startsWith("True,False,False,True;"), "hole-map readback matches true/false rows from the requested region");
  assert(holeReadback.includes("res=128"), "readback reports the terrain holes resolution");
  const circle = callTool("unity_terrain_set_holes", { name: terrainName, x: 0.5, z: 0.5, radius: 2, fill: true });
  assert(circle.success === true && circle.isHole === false && circle.radius === 2, "circle-form set-holes remains supported for fill operations");
  results.holes = { region: { startX: holes.startX, startZ: holes.startZ, width: holes.width, height: holes.height, cut: holes.holesCut }, readback: holeReadback, circleFill: circle.isHole === false };

  const grid = callTool("unity_terrain_create_grid", {
    rows: 2,
    cols: 2,
    tileWidth: 20,
    tileLength: 20,
    tileHeight: 10,
    heightmapResolution: 33,
    baseName: tileBaseName,
    startPosition: { x: 1000, y: 0, z: 1000 },
  });
  assert(grid.success === true && grid.columns === 2 && grid.rows === 2 && grid.totalTiles === 4 && grid.terrains.length === 4, "create-grid creates four terrain tiles");
  assert(grid.terrains.map((tile) => tile.name).join(",") === tileNames.join(","), "create-grid names tiles by baseName and grid coordinates");
  const g0 = tileNames[0];
  const g10 = tileNames[1];
  const g01 = tileNames[2];
  const g11 = tileNames[3];
  const neighbors = callTool("unity_terrain_set_neighbors", { terrain: g0, left: g11, top: g01, right: g10 });
  assert(neighbors.success === true && neighbors.terrain === g0 && neighbors.left === g11 && neighbors.top === g01 && neighbors.right === g10 && neighbors.bottom === "none", "set-neighbors assigns the requested directional neighbors and leaves bottom unset");
  const neighborReadback = String(callTool("unity_execute_code", { code: neighborReadCode(g0) }).result);
  assert(neighborReadback === `L=${g11};T=${g01};R=${g10};B=none`, "Terrain neighbor readback matches the assignment");
  const tileInfo = callTool("unity_terrain_info", { name: g0 });
  assert(tileInfo.detailResolution === 1024, "grid-created terrain data also initializes detail resolution 1024");
  results.grid = { tiles: grid.totalTiles, neighborReadback, tileDetailResolution: tileInfo.detailResolution };

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "terrain-details-holes-grid-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      mode: "batch-gpu managed worker, warm policy",
      frontend: "manou CLI generic call (native Rust routing)",
      terrainPluginFixes: ["set-holes region (xBase,yBase,2D holes)", "script-created TerrainData detailResolution=1024"],
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    results,
    steps,
    limitations: [
      "Details verification used one prefab prototype, one paint brush, one seeded scatter configuration and one clear call; billboard textures, dry/healthy colors, other densities/radii, multiple prototypes and runtime rendering were not exercised.",
      "Holes region verification covered only a 2x2 region at the origin and a circle fill fallback; other offsets/resolutions, malformed-region error paths and large regions were not exercised by this smoke.",
      "Grid verification used a 2x2 tile grid and one neighbor assignment with Terrain left/top/right/bottom readback; LOD seams, cross-tile collision and multi-grid layouts were not exercised.",
      "Detail-layer and hole-map readback used unity_execute_code for verification; only Windows 11 x64 and Unity 6000.6.0f1 were tested.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Terrain details/holes/grid smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 7,
    component: "terrain-details-holes-grid-smoke",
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
  try { invokeTool("unity_scene_new", { discardUnsavedChanges: true }, true); } catch { /* best effort */ }
  try { invokeTool("unity_asset_delete", { path: terrainDataPath }, true); } catch { /* best effort */ }
  for (const path of tileDataPaths) {
    try { invokeTool("unity_asset_delete", { path }, true); } catch { /* best effort */ }
  }
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
}
if (failure) process.exitCode = 1;
