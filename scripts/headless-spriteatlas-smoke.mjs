#!/usr/bin/env node
// Phase 7 sprite-atlas smoke: import a texture, switch it to Sprite, create an
// atlas, add/inspect/list/configure/remove/delete through the CLI advanced
// gateway. Generated atlas/texture assets and folder are cleaned up.
//
// Usage: node scripts/headless-spriteatlas-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-spriteatlas-state")));
const instance = arg("--instance", "headlessspriteatlas");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-spriteatlas-smoke.json")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "180000",
  UNITY_BRIDGE_TIMEOUT: "300000",
};
const folderPath = "Assets/ManoAdvAtlasSmoke";
const atlasPath = `${folderPath}/ManoAdvSmoke.spriteatlas`;
const texturePath = "Assets/ManoAdvAtlasSmokeSprite.png";
const sourceTexturePath = join(stateDir, "spriteatlas-smoke-sprite.png");
const scenePath = "Assets/ManoAdvAtlasSmokeScene.unity";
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
function roughly(value, expected, epsilon = 0.0001) {
  return Math.abs(Number(value) - expected) <= epsilon;
}

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    sourceTexturePath,
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
  );
  assert(existsSync(sourceTexturePath), "generated a source PNG for the sprite texture");

  const registration = runCli(["project", "add", "--path", projectPath, "--json"]);
  if (registration.exitCode !== 0) throw new Error(`project add failed: ${registration.stdout}${registration.stderr}`);
  const worker = runCli(["worker", "start", "--project", projectName, "--mode", "batch-gpu", "--json"], 600000);
  if (worker.exitCode !== 0) throw new Error(`worker start failed: ${worker.stdout}${worker.stderr}`);
  callTool("unity_scene_new", { discardUnsavedChanges: true });
  callTool("unity_scene_save", { path: scenePath, overwrite: true });

  const imported = callTool("unity_asset_import", { sourcePath: sourceTexturePath, destinationPath: texturePath, overwrite: true });
  assert(imported.success === true && imported.importedPath === texturePath, "asset import placed the sprite PNG in Assets");
  const asSprite = callTool("unity_texture_set_sprite", { path: texturePath, pixelsPerUnit: 100, multiple: false });
  assert(asSprite.success === true && asSprite.textureType === "Sprite", "texture switched to Sprite mode for atlas packing");

  const created = callTool("unity_spriteatlas_create", { path: atlasPath, includeInBuild: true });
  assert(created.success === true && created.path === atlasPath && created.includeInBuild === true, "sprite-atlas create returned the atlas path and include flag");
  const emptyInfo = callTool("unity_spriteatlas_info", { path: atlasPath });
  assert(
    emptyInfo.path === atlasPath && emptyInfo.name === "ManoAdvSmoke" && emptyInfo.includeInBuild === true && Array.isArray(emptyInfo.packables) && emptyInfo.packables.length === 0,
    "new atlas info shows no packables and includeInBuild true",
  );
  assert(
    emptyInfo.textureSettings && emptyInfo.packingSettings && typeof emptyInfo.spriteCount === "number",
    "atlas info includes texture/packing settings and a sprite count",
  );

  const added = callTool("unity_spriteatlas_add", { path: atlasPath, assetPath: texturePath });
  assert(added.success === true && added.path === atlasPath && added.totalPackables === 1 && added.added.includes(texturePath), "atlas add recorded the texture packable");
  const afterAdd = callTool("unity_spriteatlas_info", { path: atlasPath });
  assert(
    afterAdd.packables?.length === 1 && afterAdd.packables[0].assetPath === texturePath,
    "atlas info lists the added texture packable",
  );

  const listed = callTool("unity_spriteatlas_list", { folder: folderPath });
  assert(
    listed.count >= 1 && listed.atlases.some((atlas) => atlas.path === atlasPath && atlas.name === "ManoAdvSmoke" && atlas.packableCount === 1),
    "atlas list found the new atlas with one packable",
  );

  const settings = callTool("unity_spriteatlas_settings", {
    path: atlasPath,
    includeInBuild: false,
    enableRotation: true,
    enableTightPacking: true,
    padding: 8,
    readable: true,
    generateMipMaps: true,
    sRGB: true,
    filterMode: "Bilinear",
  });
  assert(
    settings.success === true &&
      ["includeInBuild", "enableRotation", "enableTightPacking", "padding", "readable", "generateMipMaps", "sRGB", "filterMode"].every((field) => (settings.updated ?? []).includes(field)),
    "atlas settings reported all requested updates",
  );
  const changedInfo = callTool("unity_spriteatlas_info", { path: atlasPath });
  assert(
    changedInfo.includeInBuild === false &&
      changedInfo.packingSettings?.enableRotation === true &&
      changedInfo.packingSettings?.enableTightPacking === true &&
      changedInfo.packingSettings?.padding === 8 &&
      changedInfo.textureSettings?.readable === true &&
      changedInfo.textureSettings?.generateMipMaps === true &&
      changedInfo.textureSettings?.sRGB === true &&
      changedInfo.textureSettings?.filterMode === "Bilinear",
    "atlas info reflects the changed packing and texture settings",
  );

  const removed = callTool("unity_spriteatlas_remove", { path: atlasPath, assetPath: texturePath });
  assert(removed.success === true && removed.totalPackables === 0 && removed.removed.includes(texturePath), "atlas remove reported the texture was removed");
  const afterRemove = callTool("unity_spriteatlas_info", { path: atlasPath });
  assert(afterRemove.packables?.length === 0, "atlas info shows no packables after removal");

  const deleted = callTool("unity_spriteatlas_delete", { path: atlasPath });
  assert(deleted.success === true && deleted.deleted === atlasPath, "atlas delete removed the atlas asset");
  const listedAfterDelete = callTool("unity_spriteatlas_list", { folder: folderPath }, true);
  assert(listedAfterDelete?.count === 0, "atlas list is empty after delete");

  const deletedTexture = callTool("unity_asset_delete", { path: texturePath }, true);
  const deletedFolder = callTool("unity_asset_delete", { path: folderPath, recursive: true }, true);
  assert(deletedTexture?.success === true, "generated sprite texture was deleted");
  if (existsSync(sourceTexturePath)) rmSync(join(stateDir, "spriteatlas-smoke-sprite.png"), { force: true });

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-spriteatlas-smoke",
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
    spriteAtlas: {
      atlasPath,
      texturePath,
      create: { path: created.path, includeInBuild: created.includeInBuild },
      emptyInfo: { name: emptyInfo.name, packables: emptyInfo.packables, textureSettings: emptyInfo.textureSettings, packingSettings: emptyInfo.packingSettings },
      add: { added: added.added, totalPackables: added.totalPackables },
      list: { count: listed.count, path: listed.atlases.find((atlas) => atlas.path === atlasPath)?.path },
      settings: { updated: settings.updated, changed: changedInfo.textureSettings, packing: changedInfo.packingSettings },
      remove: { removed: removed.removed, totalPackables: removed.totalPackables },
      delete: { deleted: deleted.deleted, listAfter: listedAfterDelete?.count },
      cleanup: { textureDeleted: deletedTexture?.success === true, folderDeleted: deletedFolder?.success === true },
    },
    steps,
    knownLimitations: [
      "Sprite-atlas coverage added a single 1x1 Sprite texture and verified atlas create/info/list/add/settings/remove/delete at the API/readback level; packing results, sprite counts after packing, variants, late binding and rendering were not exercised.",
      "Only Windows 11 x64, Unity 6000.6.0f1, batch-gpu worker verified.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Sprite atlas smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-spriteatlas-smoke",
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
