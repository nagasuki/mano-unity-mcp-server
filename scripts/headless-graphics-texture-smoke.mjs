#!/usr/bin/env node
// Phase 7 texture/graphics/material smoke: import a PNG, inspect and update
// texture import settings, reimport, set Sprite/NormalMap modes, inspect through
// graphics texture info, create a Standard material, assign it to a cube and
// verify material/renderer info. Generated assets are deleted afterward.
//
// Usage: node scripts/headless-graphics-texture-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-graphics-state")));
const instance = arg("--instance", "headlessgraphics");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-graphics-texture-smoke.json")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "180000",
  UNITY_BRIDGE_TIMEOUT: "300000",
};
const texturePath = "Assets/ManoAdvGfxSmokeTexture.png";
const materialPath = "Assets/ManoAdvGfxSmokeMaterial.mat";
const sourceTexturePath = join(stateDir, "gfx-smoke-texture.png");
const cubeName = "ManoAdvGfxSmokeCube";
const scenePath = "Assets/ManoAdvGfxSmokeScene.unity";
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
  assert(existsSync(sourceTexturePath), "generated a source PNG for import");

  const registration = runCli(["project", "add", "--path", projectPath, "--json"]);
  if (registration.exitCode !== 0) throw new Error(`project add failed: ${registration.stdout}${registration.stderr}`);
  const worker = runCli(["worker", "start", "--project", projectName, "--mode", "batch-gpu", "--json"], 600000);
  if (worker.exitCode !== 0) throw new Error(`worker start failed: ${worker.stdout}${worker.stderr}`);
  callTool("unity_scene_new", { discardUnsavedChanges: true });
  callTool("unity_scene_save", { path: scenePath, overwrite: true });

  const imported = callTool("unity_asset_import", { sourcePath: sourceTexturePath, destinationPath: texturePath, overwrite: true });
  assert(imported.success === true && imported.importedPath === texturePath, "asset import placed the PNG in Assets");

  const infoBefore = callTool("unity_texture_info", { path: texturePath });
  assert(
    infoBefore.path === texturePath && infoBefore.width === 1 && infoBefore.height === 1 && typeof infoBefore.textureType === "string",
    "texture info returned the imported 1x1 asset",
  );

  const setImport = callTool("unity_texture_set_import", {
    path: texturePath,
    textureType: "Default",
    sRGB: true,
    readable: true,
    mipmapEnabled: false,
    filterMode: "Bilinear",
    wrapMode: "Clamp",
    maxTextureSize: 256,
    textureCompression: "Uncompressed",
    anisoLevel: 4,
  });
  assert(setImport.success === true && setImport.path === texturePath && Array.isArray(setImport.updated), "texture set-import accepted the settings");
  for (const field of ["sRGB", "readable", "mipmapEnabled", "filterMode", "wrapMode", "maxTextureSize", "textureCompression", "anisoLevel"]) {
    assert(setImport.updated.includes(field), `texture set-import reported updated ${field}`);
  }
  const infoAfter = callTool("unity_texture_info", { path: texturePath });
  assert(
    infoAfter.readable === true &&
      infoAfter.mipmapEnabled === false &&
      infoAfter.filterMode === "Bilinear" &&
      infoAfter.wrapMode === "Clamp" &&
      infoAfter.anisoLevel === 4 &&
      infoAfter.maxTextureSize === 256 &&
      infoAfter.textureCompression === "Uncompressed",
    "texture info reflects the updated import settings",
  );

  const reimport = callTool("unity_texture_reimport", { path: texturePath });
  assert(reimport.success === true && reimport.path === texturePath, "texture reimport succeeded");
  const gfxTexture = callTool("unity_graphics_texture_info", { assetPath: texturePath, previewSize: 0 });
  assert(
    gfxTexture.name === "ManoAdvGfxSmokeTexture" && gfxTexture.assetPath === texturePath && gfxTexture.width === 1 && gfxTexture.height === 1,
    "graphics texture info returned the expected 1x1 asset and dimensions",
  );
  assert(
    gfxTexture.filterMode === "Bilinear" &&
      gfxTexture.wrapMode === "Clamp" &&
      gfxTexture.anisoLevel === 4 &&
      gfxTexture.isReadable === true &&
      gfxTexture.importSettings?.readWriteEnabled === true &&
      gfxTexture.importSettings?.textureType === "Default",
    "graphics texture info reflects filter/wrap/aniso/readability and importer settings",
  );

  const sprite = callTool("unity_texture_set_sprite", { path: texturePath, pixelsPerUnit: 64, multiple: false });
  assert(sprite.success === true && sprite.textureType === "Sprite" && sprite.spriteMode === "Single", "texture set-sprite switched to Sprite/Single");
  const infoSprite = callTool("unity_texture_info", { path: texturePath });
  assert(infoSprite.textureType === "Sprite" && infoSprite.spriteMode === "Single" && roughly(infoSprite.spritePixelsPerUnit, 64), "texture info reflects Sprite/Single and 64 pixels per unit");

  const normal = callTool("unity_texture_set_normalmap", { path: texturePath });
  assert(normal.success === true && normal.textureType === "NormalMap", "texture set-normalmap switched to NormalMap");
  const infoNormal = callTool("unity_texture_info", { path: texturePath });
  assert(infoNormal.textureType === "NormalMap", "texture info reflects NormalMap mode");

  const material = callTool("unity_material_create", {
    path: materialPath,
    shader: "Standard",
    color: { r: 1, g: 0, b: 0, a: 1 },
    overwrite: true,
  });
  assert(material.success === true && material.path === materialPath && material.shader === "Standard", "material create made a Standard material asset");
  const materialInfo = callTool("unity_graphics_material_info", { assetPath: materialPath, includePreview: false });
  assert(
    materialInfo && typeof materialInfo.shaderName === "string" && materialInfo.shaderName.includes("Standard") && typeof materialInfo.renderQueue === "number",
    "graphics material info returned a Standard shader and render queue",
  );

  const cube = callTool("unity_gameobject_create", { name: cubeName, primitiveType: "Cube", position: { x: 0, y: 0, z: 0 } });
  assert(cube.success === true && cube.name === cubeName, "material fixture cube created");
  const setMaterial = callTool("unity_renderer_set_material", { gameObjectPath: cubeName, materialPath, materialIndex: 0 });
  assert(setMaterial.success === true && setMaterial.gameObject === cubeName && setMaterial.index === 0 && typeof setMaterial.material === "string", "renderer set-material assigned slot 0");
  const rendererInfo = callTool("unity_graphics_renderer_info", { objectPath: cubeName });
  assert(
    Array.isArray(rendererInfo.materials) && rendererInfo.materials.some((entry) => entry.assetPath === materialPath || entry.name === "ManoAdvGfxSmokeMaterial"),
    "graphics renderer info lists the assigned material",
  );

  const deletedTexture = callTool("unity_asset_delete", { path: texturePath }, true);
  const deletedMaterial = callTool("unity_asset_delete", { path: materialPath }, true);
  assert(deletedTexture?.success === true && deletedMaterial?.success === true, "generated texture and material assets were deleted");

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-graphics-texture-smoke",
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
    graphics: {
      texture: {
        path: texturePath,
        imported: imported.importedPath,
        before: { width: infoBefore.width, height: infoBefore.height, textureType: infoBefore.textureType },
        setImport: { updated: setImport.updated },
        after: {
          readable: infoAfter.readable,
          mipmapEnabled: infoAfter.mipmapEnabled,
          filterMode: infoAfter.filterMode,
          wrapMode: infoAfter.wrapMode,
          anisoLevel: infoAfter.anisoLevel,
          maxTextureSize: infoAfter.maxTextureSize,
          textureCompression: infoAfter.textureCompression,
        },
        reimported: reimport.path,
        graphicsInfo: {
          name: gfxTexture.name,
          format: gfxTexture.format,
          importSettings: gfxTexture.importSettings,
        },
        sprite: { textureType: infoSprite.textureType, spriteMode: infoSprite.spriteMode, spritePixelsPerUnit: infoSprite.spritePixelsPerUnit },
        normalMap: { textureType: infoNormal.textureType },
      },
      material: {
        path: materialPath,
        create: { shader: material.shader },
        info: { name: materialInfo.name, shaderName: materialInfo.shaderName, renderQueue: materialInfo.renderQueue },
        assignedTo: cubeName,
        rendererInfoMaterials: rendererInfo.materials?.map((entry) => ({ name: entry.name, assetPath: entry.assetPath })),
      },
      cleanup: { textureDeleted: deletedTexture?.success === true, materialDeleted: deletedMaterial?.success === true },
    },
    steps,
    knownLimitations: [
      "Texture coverage used a 1x1 imported PNG; larger textures, sprite extraction, texture compression effects and preview rendering remain unverified.",
      "Material coverage used one Standard material and one renderer slot; property conversion, non-Standard or URP shaders, preview thumbnails and multi-material renderers remain unverified.",
      "Only Windows 11 x64, Unity 6000.6.0f1, batch-gpu worker verified.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Graphics/texture smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-graphics-texture-smoke",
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
