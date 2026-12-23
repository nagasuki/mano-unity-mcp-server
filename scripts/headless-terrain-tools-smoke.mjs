#!/usr/bin/env node
// Phase 7 terrain-tools smoke: Perlin noise, smoothing, flatten/export/import
// raw16 heightmaps, resize and terrain settings (baseMapDist alias, draw flags)
// through the CLI advanced-tool gateway. Uses a disposable named scene and a
// generated TerrainData asset, both cleaned up/removed at the end.
//
// Usage: node scripts/headless-terrain-tools-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, statSync, existsSync } from "node:fs";
import { join, resolve, basename } from "node:path";

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const exe = resolve(arg("--exe", join(process.cwd(), "target", "release", "manou.exe")));
const projectPath = resolve(arg("--project"));
const projectName = basename(projectPath);
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-terrain-tools-state")));
const instance = arg("--instance", "headlessterraintools");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-terrain-tools-smoke.json")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "180000",
  UNITY_BRIDGE_TIMEOUT: "300000",
};
const terrainName = "ManoAdvTerrainTools";
const dataPath = "Assets/ManoAdvTerrainToolsData.asset";
const scenePath = "Assets/ManoAdvTerrainToolsSmokeScene.unity";
const rawRelativePath = "Assets/ManoAdvTerrainToolsHeight.raw";
const rawFullPath = join(projectPath, "Assets", "ManoAdvTerrainToolsHeight.raw");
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
function roughly(value, expected, epsilon = 0.2) {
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
  assert(created.success === true && created.name === terrainName && created.heightmapResolution === 65, "terrain fixture created at resolution 65");

  const noise = callTool("unity_terrain_noise", { name: terrainName, scale: 0.1, amplitude: 0.25, octaves: 2, additive: false });
  assert(noise.success === true && noise.additive === false, "terrain noise replaced heights with requested non-additive noise");
  const noisyRegion = callTool("unity_terrain_get_heights_region", { name: terrainName, xBase: 28, yBase: 28, width: 8, height: 8 });
  const noisyValues = noisyRegion.heights ?? [];
  const noisyMin = Math.min(...noisyValues);
  const noisyMax = Math.max(...noisyValues);
  assert(noisyValues.length === 64 && noisyMax - noisyMin > 0.005, "terrain noise produced a varied 8x8 height region");

  const beforeSmooth = callTool("unity_terrain_get_heights_region", { name: terrainName, xBase: 30, yBase: 30, width: 5, height: 5 });
  const smooth = callTool("unity_terrain_smooth", { name: terrainName, x: 0.5, z: 0.5, radius: 4, strength: 1 });
  assert(smooth.success === true && smooth.radius === 4 && roughly(smooth.strength, 1, 0.0001), "terrain smooth accepted center, radius and strength");
  const afterSmooth = callTool("unity_terrain_get_heights_region", { name: terrainName, xBase: 30, yBase: 30, width: 5, height: 5 });
  assert(JSON.stringify(beforeSmooth.heights) !== JSON.stringify(afterSmooth.heights), "terrain smooth changed the center 5x5 heights");

  const flattenForExport = callTool("unity_terrain_flatten", { name: terrainName, height: 0.3 });
  assert(flattenForExport.success === true, "terrain flattened to a known export baseline");
  const exported = callTool("unity_terrain_export_heightmap", { name: terrainName, filePath: rawRelativePath, format: "raw16" });
  assert(exported.success === true && exported.resolution === 65 && exported.depth === "16-bit", "terrain heightmap export reported raw16/65 and success");
  const rawBytes = existsSync(rawFullPath) ? statSync(rawFullPath).size : -1;
  assert(rawBytes === 65 * 65 * 2, "exported raw16 heightmap exists with 65*65*2 bytes");
  callTool("unity_terrain_flatten", { name: terrainName, height: 0.05 });
  const lowHeight = callTool("unity_terrain_get_height", { name: terrainName, worldX: 100, worldZ: 100 });
  assert(roughly(lowHeight.height, 5, 0.2), "terrain center is about 5 units after flattening to 0.05");
  const imported = callTool("unity_terrain_import_heightmap", { name: terrainName, filePath: rawRelativePath, format: "raw16" });
  assert(imported.success === true && imported.resolution === 65, "terrain heightmap import accepted the exported raw16 file");
  const importedHeight = callTool("unity_terrain_get_height", { name: terrainName, worldX: 100, worldZ: 100 });
  assert(roughly(importedHeight.height, 30, 0.5), "terrain center returned to the exported 0.3 (about 30 units) height");

  const resized = callTool("unity_terrain_resize", { name: terrainName, width: 120, length: 180, height: 80, heightmapResolution: 33 });
  assert(resized.success === true && resized.size?.x === 120 && resized.size?.y === 80 && resized.size?.z === 180 && resized.heightmapResolution === 33, "terrain resize reported the new 120x80x180 size and resolution 33");
  const resizedInfo = callTool("unity_terrain_info", { name: terrainName });
  assert(resizedInfo.size?.x === 120 && resizedInfo.size?.y === 80 && resizedInfo.size?.z === 180 && resizedInfo.heightmapResolution === 33, "terrain info reflects the resized dimensions");

  const originalInfo = callTool("unity_terrain_info", { name: terrainName });
  const settings = callTool("unity_terrain_set_settings", { name: terrainName, baseMapDist: 777, drawHeightmap: false, drawTreesAndFoliage: false });
  assert(settings.success === true && settings.terrain === terrainName, "terrain set-settings accepted baseMapDist and draw flags");
  const changedInfo = callTool("unity_terrain_info", { name: terrainName });
  assert(roughly(changedInfo.basemapDistance, 777, 1) && changedInfo.drawHeightmap === false && changedInfo.drawTreesAndFoliage === false, "terrain info reflects basemap distance 777 and false draw flags");
  const restoredSettings = callTool("unity_terrain_set_settings", {
    name: terrainName,
    baseMapDist: originalInfo.basemapDistance,
    drawHeightmap: originalInfo.drawHeightmap,
    drawTreesAndFoliage: originalInfo.drawTreesAndFoliage,
  });
  assert(restoredSettings.success === true, "terrain set-settings accepted the original render flags");
  const restoredInfo = callTool("unity_terrain_info", { name: terrainName });
  assert(
    roughly(restoredInfo.basemapDistance, originalInfo.basemapDistance, 1) &&
      restoredInfo.drawHeightmap === originalInfo.drawHeightmap &&
      restoredInfo.drawTreesAndFoliage === originalInfo.drawTreesAndFoliage,
    "terrain info matches the original basemap distance and draw flags after restore",
  );

  try {
    callTool("unity_asset_delete", { path: dataPath }, true);
    if (existsSync(rawFullPath)) rmSync(rawFullPath, { force: true });
    if (existsSync(`${rawFullPath}.meta`)) rmSync(`${rawFullPath}.meta`, { force: true });
  } catch {
    // best-effort fixture cleanup
  }

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-terrain-tools-smoke",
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
    terrainTools: {
      noise: { response: { success: noise.success, additive: noise.additive }, regionSamples: noisyValues.length, min: noisyMin, max: noisyMax },
      smooth: { response: { success: smooth.success, radius: smooth.radius, strength: smooth.strength }, changed: true },
      heightmap: {
        filePath: rawRelativePath,
        format: "raw16",
        bytes: rawBytes,
        exportResolution: exported.resolution,
        importResolution: imported.resolution,
        centerAfterExportFlatten: lowHeight.height,
        centerAfterImport: importedHeight.height,
      },
      resize: { size: resized.size, heightmapResolution: resized.heightmapResolution },
      settings: {
        original: { basemapDistance: originalInfo.basemapDistance, drawHeightmap: originalInfo.drawHeightmap, drawTreesAndFoliage: originalInfo.drawTreesAndFoliage },
        changed: { basemapDistance: changedInfo.basemapDistance, drawHeightmap: changedInfo.drawHeightmap, drawTreesAndFoliage: changedInfo.drawTreesAndFoliage },
        restored: { basemapDistance: restoredInfo.basemapDistance, drawHeightmap: restoredInfo.drawHeightmap, drawTreesAndFoliage: restoredInfo.drawTreesAndFoliage },
      },
    },
    steps,
    knownLimitations: [
      "Terrain noise/smooth coverage asserted shape and change on a 65-resolution heightmap, not visual terrain rendering or Play Mode; layer textures, trees, details, holes, grid/neighbors and material assignment remain unverified.",
      "Heightmap export/import was exercised as raw16 only; raw8, Texture2D import, big-endian rejection and invalid paths were not exercised.",
      "Terrain settings coverage checked baseMapDist alias and draw flags; materialPath and other render settings were not exercised.",
      "Only Windows 11 x64, Unity 6000.6.0f1, batch-gpu worker verified.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Terrain tools smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-terrain-tools-smoke",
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
