#!/usr/bin/env node
// Phase 7 terrain asset-workflow smoke: import a texture, add/paint/fill/remove
// a TerrainLayer, add a tree prototype, place three manual trees, inspect and
// clear them, then remove the prototype. A disposable named scene and generated
// TerrainData/layer/texture assets are cleaned up afterward.
//
// Usage: node scripts/headless-terrain-assets-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve, basename } from "node:path";

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const exe = resolve(arg("--exe", join(process.cwd(), "target", "release", "manou.exe")));
const projectPath = resolve(arg("--project"));
const projectName = basename(projectPath);
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-terrain-assets-state")));
const instance = arg("--instance", "headlessterrainassets");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-terrain-assets-smoke.json")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "180000",
  UNITY_BRIDGE_TIMEOUT: "300000",
};
const terrainName = "ManoAdvTerrainAssets";
const dataPath = "Assets/ManoAdvTerrainAssetsData.asset";
const scenePath = "Assets/ManoAdvTerrainAssetsSmokeScene.unity";
const texturePath = "Assets/ManoAdvTerrainAssetsLayer.png";
const treePrefabPath = "Assets/AuthoringCube.prefab";
const sourceTexturePath = join(stateDir, "terrain-layer-texture.png");
const assertions = [];
const steps = [];
let report = null;
let failure = null;
let layerPath = null;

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
function roughly(value, expected, epsilon = 0.001) {
  return Math.abs(Number(value) - expected) <= epsilon;
}

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  // 1x1 RGB PNG (known-valid) used as the imported layer texture.
  writeFileSync(
    sourceTexturePath,
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
  );
  assert(existsSync(sourceTexturePath), "generated a source PNG for the layer texture");

  const registration = runCli(["project", "add", "--path", projectPath, "--json"]);
  if (registration.exitCode !== 0) throw new Error(`project add failed: ${registration.stdout}${registration.stderr}`);
  const worker = runCli(["worker", "start", "--project", projectName, "--mode", "batch-gpu", "--json"], 600000);
  if (worker.exitCode !== 0) throw new Error(`worker start failed: ${worker.stdout}${worker.stderr}`);
  callTool("unity_scene_new", { discardUnsavedChanges: true });
  callTool("unity_scene_save", { path: scenePath, overwrite: true });

  const created = callTool("unity_terrain_create", {
    name: terrainName,
    width: 100,
    length: 100,
    height: 50,
    heightmapResolution: 65,
    position: { x: 0, y: 0, z: 0 },
    dataPath,
    overwrite: true,
  });
  assert(created.success === true && created.name === terrainName && created.heightmapResolution === 65, "terrain fixture created at resolution 65");

  const imported = callTool("unity_asset_import", { sourcePath: sourceTexturePath, destinationPath: texturePath, overwrite: true });
  assert(imported.success === true && imported.importedPath === texturePath, "asset import placed the texture in Assets");

  const addLayer = callTool("unity_terrain_add_layer", { name: terrainName, texturePath, tileSizeX: 4, tileSizeY: 6 });
  layerPath = addLayer.layerPath;
  assert(addLayer.success === true && addLayer.layerIndex === 0 && addLayer.totalLayers === 1 && typeof addLayer.layerPath === "string", "terrain add-layer created layer 0");
  const infoAfterLayer = callTool("unity_terrain_info", { name: terrainName });
  const layerInfo = infoAfterLayer.terrainLayers?.[0];
  assert(
    infoAfterLayer.terrainLayers?.length === 1 && layerInfo.diffuseTexture === texturePath && roughly(layerInfo.tileSize?.x, 4) && roughly(layerInfo.tileSize?.y, 6),
    "terrain info lists the layer texture and tile size",
  );
  const paint = callTool("unity_terrain_paint_layer", { name: terrainName, x: 0.5, z: 0.5, layerIndex: 0, radius: 8, opacity: 0.25 });
  assert(
    paint.success === true && paint.layerIndex === 0 && roughly(paint.strength, 0.25) && paint.radius === 8 && paint.center?.x === 0.5 && paint.center?.z === 0.5,
    "terrain paint-layer honored schema opacity 0.25 and the center/radius brush",
  );
  const fill = callTool("unity_terrain_fill_layer", { name: terrainName, layerIndex: 0 });
  assert(fill.success === true && fill.layerIndex === 0 && fill.resolution > 0, "terrain fill-layer accepted layer 0");
  const removeLayer = callTool("unity_terrain_remove_layer", { name: terrainName, layerIndex: 0 });
  assert(removeLayer.success === true && removeLayer.removedIndex === 0 && removeLayer.remainingLayers === 0, "terrain remove-layer removed layer 0");
  const infoAfterLayerRemove = callTool("unity_terrain_info", { name: terrainName });
  assert(infoAfterLayerRemove.terrainLayers?.length === 0, "terrain info reflects zero layers after removal");

  const addTree = callTool("unity_terrain_add_tree_prototype", { name: terrainName, prefabPath: treePrefabPath, bendFactor: 0.5 });
  assert(addTree.success === true && addTree.prototypeIndex === 0 && addTree.totalPrototypes === 1, "terrain add-tree-prototype registered the fixture prefab");
  const infoAfterTree = callTool("unity_terrain_info", { name: terrainName });
  assert(
    infoAfterTree.treePrototypes?.length === 1 && infoAfterTree.treePrototypes[0].prefab === treePrefabPath && roughly(infoAfterTree.treePrototypes[0].bendFactor, 0.5),
    "terrain info lists the tree prefab and bend factor",
  );
  const positions = [
    { x: 0.25, z: 0.25 },
    { x: 0.5, z: 0.5 },
    { x: 0.75, z: 0.75 },
  ];
  const placed = callTool("unity_terrain_place_trees", { name: terrainName, prototypeIndex: 0, positions });
  assert(placed.success === true && placed.placedCount === 3 && placed.totalTreeInstances === 3, "terrain place-trees added three manual trees");
  const instances = callTool("unity_terrain_get_tree_instances", { name: terrainName, limit: 10 });
  assert(
    instances.returned === 3 && instances.total === 3 && instances.truncated === false && instances.trees.every((tree) => tree.prototypeIndex === 0),
    "terrain get-tree-instances returned the three prototype-0 trees",
  );
  const cleared = callTool("unity_terrain_clear_trees", { name: terrainName, prototypeIndex: 0 });
  assert(cleared.success === true && cleared.removedCount === 3 && cleared.remainingCount === 0, "terrain clear-trees removed all three trees");
  const removedProto = callTool("unity_terrain_remove_tree_prototype", { name: terrainName, prototypeIndex: 0 });
  assert(removedProto.success === true && removedProto.removedIndex === 0 && removedProto.remainingPrototypes === 0 && removedProto.remainingInstances === 0, "terrain remove-tree-prototype removed the prototype");
  const infoAfterTreeRemove = callTool("unity_terrain_info", { name: terrainName });
  assert(infoAfterTreeRemove.treePrototypes?.length === 0 && infoAfterTreeRemove.treeInstanceCount === 0, "terrain info reflects zero tree prototypes and instances after removal");

  // Clean up generated assets; the disposable scene itself is discarded by
  // the worker on stop (the generated scene asset remains fixture-only).
  const deletedLayer = layerPath ? callTool("unity_asset_delete", { path: layerPath }, true) : null;
  const deletedTexture = callTool("unity_asset_delete", { path: texturePath }, true);
  const deletedData = callTool("unity_asset_delete", { path: dataPath }, true);
  assert(deletedLayer?.success === true && deletedTexture?.success === true && deletedData?.success === true, "generated layer, texture and TerrainData assets were deleted");

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-terrain-assets-smoke",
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
    terrainAssets: {
      terrain: { name: terrainName, size: created.size, heightmapResolution: created.heightmapResolution, dataPath },
      textureImport: { texturePath, importedPath: imported.importedPath },
      layer: {
        add: { layerIndex: addLayer.layerIndex, totalLayers: addLayer.totalLayers, layerPath, tileSize: addLayer.tileSize },
        info: { name: layerInfo.name, diffuseTexture: layerInfo.diffuseTexture, tileSize: layerInfo.tileSize },
        paint: { layerIndex: paint.layerIndex, strength: paint.strength, radius: paint.radius, center: paint.center },
        fill: { layerIndex: fill.layerIndex, resolution: fill.resolution },
        remove: { removedIndex: removeLayer.removedIndex, remainingLayers: removeLayer.remainingLayers },
      },
      trees: {
        addTree: { prototypeIndex: addTree.prototypeIndex, totalPrototypes: addTree.totalPrototypes, prefabPath: treePrefabPath, bendFactor: 0.5 },
        placed: { placedCount: placed.placedCount, totalTreeInstances: placed.totalTreeInstances },
        instances: { returned: instances.returned, total: instances.total, positions: instances.trees.map((tree) => tree.position) },
        cleared: { removedCount: cleared.removedCount, remainingCount: cleared.remainingCount },
        removedPrototype: { removedIndex: removedProto.removedIndex, remainingPrototypes: removedProto.remainingPrototypes },
      },
      cleanup: { layerDeleted: deletedLayer?.success === true, textureDeleted: deletedTexture?.success === true, dataDeleted: deletedData?.success === true },
    },
    steps,
    knownLimitations: [
      "Terrain layer coverage used a 1x1 imported texture and checked layer create/info/paint/fill/remove at the API/readback level; rendering, normal maps, mask maps and custom layer assets were not exercised.",
      "Tree coverage used the existing AuthoringCube prefab with manual positions; prefab visual quality, random scatter, per-area filters, bend/rendering and Play Mode were not exercised.",
      "Terrain details, holes, grid/neighbors and raw8/texture heightmaps remain unverified.",
      "Only Windows 11 x64, Unity 6000.6.0f1, batch-gpu worker verified.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Terrain assets smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-terrain-assets-smoke",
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
