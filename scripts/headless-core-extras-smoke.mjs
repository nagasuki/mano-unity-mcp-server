#!/usr/bin/env node
// Phase 7 extras smoke: EditorPrefs CRUD, built-in memory status/breakdown/top
// assets, memory-snapshot package-absent guard, agent action log, profiler and
// Frame Debugger enable/disable, mesh metadata, and rendered PNG bytes for
// graphics asset-preview and prefab-render. Uses a disposable named scene.
//
// Usage: node scripts/headless-core-extras-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import zlib from "node:zlib";

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const exe = resolve(arg("--exe", join(process.cwd(), "target", "release", "manou.exe")));
const projectPath = resolve(arg("--project"));
const projectName = basename(projectPath);
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-core-extras-state")));
const instance = arg("--instance", "headlesscoreextras");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-core-extras-smoke.json")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "180000",
  UNITY_BRIDGE_TIMEOUT: "300000",
};
const marker = `ManoCoreExtras-${Date.now()}`;
const prefKeys = {
  string: `${marker}.String`,
  int: `${marker}.Int`,
  float: `${marker}.Float`,
  bool: `${marker}.Bool`,
};
const cubeName = "ManoCoreExtrasCube";
const scenePath = "Assets/ManoCoreExtrasSmokeScene.unity";
const assertions = [];
const results = {};
const steps = [];
let report = null;
let failure = null;
let profilerOn = false;
let debuggerOn = false;

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function runCli(args, timeout = 300000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024 });
  return { exitCode: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
}
let argCounter = 0;
function invokeTool(name, toolArgs = {}, allowError = false) {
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
  const content = Array.isArray(outer?.content) ? outer.content : [];
  const textBlocks = content.filter((block) => block.type === "text").map((block) => block.text ?? "");
  const images = content.filter((block) => block.type === "image" && block.data).map((block) => ({
    mimeType: block.mimeType ?? "",
    data: block.data,
  }));
  steps.push({ tool: name, isError: outer?.isError === true || result.exitCode !== 0, exitCode: result.exitCode, resultBytes: textBlocks.join("\n").length, images: images.length });
  if ((result.exitCode !== 0 || outer?.isError === true || !outer) && !allowError) {
    throw new Error(`${name} failed (exit ${result.exitCode}): ${result.stdout.slice(0, 800)} ${result.stderr.slice(0, 400)}`);
  }
  return { outer, result, text: textBlocks.join("\n"), images };
}
function callTool(name, toolArgs = {}) {
  const response = invokeTool(name, toolArgs);
  let inner = null;
  try {
    inner = JSON.parse(response.text);
  } catch {
    // leave null
  }
  if (!inner) throw new Error(`${name} returned no JSON text payload`);
  if (inner?.success === false) throw new Error(inner.error ?? `${name} reported success=false`);
  return inner?.data && typeof inner.data === "object" ? inner.data : inner;
}
function inspectPng(base64) {
  const buffer = Buffer.from(base64, "base64");
  if (buffer.length < 8 || buffer.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") {
    return { validSignature: false };
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  const info = { validSignature: true, bytes: buffer.length, width, height, bitDepth, colorType };
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    return { ...info, decoded: false };
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  let cursor = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[cursor++];
    for (let x = 0; x < stride; x++) {
      const current = raw[cursor++];
      const left = x >= channels ? pixels[y * stride + x - channels] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = x >= channels && y > 0 ? pixels[(y - 1) * stride + x - channels] : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = Math.floor((left + up) / 2);
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      } else if (filter !== 0) {
        return { ...info, decoded: false };
      }
      pixels[y * stride + x] = (current + predictor) & 0xff;
    }
  }
  let nonTransparent = 0;
  let samples = 0;
  const colors = new Set();
  const step = Math.max(1, Math.floor((width * height) / 5000));
  for (let index = 0; index < width * height; index += step) {
    const offsetPx = index * channels;
    const alpha = channels === 4 ? pixels[offsetPx + 3] : 255;
    if (alpha > 0) nonTransparent += 1;
    colors.add(`${pixels[offsetPx]},${pixels[offsetPx + 1]},${pixels[offsetPx + 2]},${alpha}`);
    samples += 1;
  }
  return {
    ...info,
    decoded: true,
    nonTransparentRatio: samples ? nonTransparent / samples : 0,
    sampledUniqueColors: colors.size,
  };
}

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  const registration = runCli(["project", "add", "--path", projectPath, "--json"]);
  if (registration.exitCode !== 0) throw new Error(`project add failed: ${registration.stdout}${registration.stderr}`);
  const worker = runCli(["worker", "start", "--project", projectName, "--mode", "batch-gpu", "--policy", "warm", "--json"], 600000);
  if (worker.exitCode !== 0) throw new Error(`worker start failed: ${worker.stdout}${worker.stderr}`);
  callTool("unity_scene_new", { discardUnsavedChanges: true });
  callTool("unity_scene_save", { path: scenePath, overwrite: true });

  for (const type of ["string", "int", "float", "bool"]) {
    const value = { string: "alpha", int: 42, float: 1.5, bool: true }[type];
    const key = prefKeys[type];
    callTool("unity_editorprefs_set", { key, value, type });
    const fetched = callTool("unity_editorprefs_get", { key, type });
    assert(fetched.exists === true, `EditorPrefs ${type} key exists after set`);
    if (type === "string") assert(fetched.value === value, "EditorPrefs string round-trips");
    if (type === "int") assert(Number(fetched.value) === value, "EditorPrefs int round-trips");
    if (type === "float") assert(Math.abs(Number(fetched.value) - value) < 0.0001, "EditorPrefs float round-trips");
    if (type === "bool") assert(fetched.value === true, "EditorPrefs bool round-trips");
    const deleted = callTool("unity_editorprefs_delete", { key });
    assert(deleted.success === true && deleted.existed === true, `EditorPrefs ${type} delete reports the key existed`);
    const after = callTool("unity_editorprefs_get", { key, type });
    assert(after.exists === false, `EditorPrefs ${type} key is absent after delete`);
  }
  results.editorPrefs = { roundTrippedTypes: ["string", "int", "float", "bool"], allDeleted: true };

  const memoryStatus = callTool("unity_memory_status");
  assert(typeof memoryStatus.quickSummary?.totalAllocatedMB === "number" && memoryStatus.quickSummary.totalAllocatedMB > 0, "memory status reports positive total allocated memory");
  assert(Array.isArray(memoryStatus.availableCommands) && memoryStatus.availableCommands.includes("profiler/memory-breakdown") && memoryStatus.memoryProfilerPackageInstalled === false, "memory status reports built-in commands and absent Memory Profiler package");
  results.memoryStatus = { totalAllocatedMB: memoryStatus.quickSummary.totalAllocatedMB, memoryProfilerPackageInstalled: memoryStatus.memoryProfilerPackageInstalled };

  const memoryBreakdown = callTool("unity_memory_breakdown", { includeDetails: false });
  assert(memoryBreakdown.categories && memoryBreakdown.categories.textures && typeof memoryBreakdown.categories.textures.count === "number", "memory breakdown returns texture category counts");
  assert(memoryBreakdown.scannedAssetTotalMB > 0 && typeof memoryBreakdown.systemMemory?.totalAllocatedMB === "number", "memory breakdown returns scanned-asset and system memory totals");
  results.memoryBreakdown = { scannedAssetTotalMB: memoryBreakdown.scannedAssetTotalMB, categories: Object.keys(memoryBreakdown.categories) };

  const topAssets = callTool("unity_memory_top_assets", { count: 5 });
  assert(topAssets.totalScannedAssets > 0 && Array.isArray(topAssets.assets) && topAssets.assets.length > 0 && topAssets.assets.length <= 5, "memory top-assets returns up to five assets from a scanned set");
  assert(topAssets.assets.every((asset) => typeof asset.name === "string" && typeof asset.type === "string" && typeof asset.sizeMB === "number"), "memory top-assets entries include name, type and size");
  results.memoryTopAssets = { totalScannedAssets: topAssets.totalScannedAssets, returnedCount: topAssets.returnedCount, sample: topAssets.assets.slice(0, 2).map((asset) => ({ name: asset.name, type: asset.type, sizeMB: asset.sizeMB })) };

  const snapshotResponse = invokeTool("unity_memory_snapshot", { path: "D:/ManoUnityMCP/.work/core-extras-memory-snapshot" }, true);
  const snapshotError = snapshotResponse.text;
  assert(snapshotResponse.outer?.isError === true && snapshotError.includes("com.unity.memoryprofiler package is not installed"), "memory snapshot returns the structured package-absent guard");
  results.memorySnapshot = { packageInstalled: false, guard: "com.unity.memoryprofiler package is not installed" };

  const agentLog = callTool("unity_agent_log", { agentId: "anonymous" });
  assert(agentLog.agentId === "anonymous" && Array.isArray(agentLog.log) && agentLog.log.length > 0, "agent log returns a non-empty action list for the anonymous agent");
  results.agentLog = { agentId: agentLog.agentId, entries: agentLog.log.length, sample: agentLog.log.slice(0, 3) };

  const profilerEnable = callTool("unity_profiler_enable", { enabled: true, deepProfile: false });
  profilerOn = true;
  assert(profilerEnable.profilerEnabled === true, "profiler enable reports profilerEnabled true");
  const profilerDisable = callTool("unity_profiler_enable", { enabled: false });
  profilerOn = false;
  assert(profilerDisable.profilerEnabled === false, "profiler disable reports profilerEnabled false");
  results.profiler = { enable: profilerEnable.profilerEnabled, disable: profilerDisable.profilerEnabled };

  const debuggerEnable = callTool("unity_debugger_enable", { enabled: true });
  debuggerOn = true;
  assert(debuggerEnable.success === true && debuggerEnable.enabled === true, "Frame Debugger enable reports enabled true");
  const debuggerDisable = callTool("unity_debugger_enable", { enabled: false });
  debuggerOn = false;
  assert(debuggerDisable.success === true && debuggerDisable.enabled === false, "Frame Debugger disable reports enabled false");
  results.debugger = { enable: debuggerEnable.enabled, disable: debuggerDisable.enabled };

  const created = callTool("unity_gameobject_create", { name: cubeName, primitiveType: "Cube" });
  assert(created.success === true, "mesh metadata fixture cube created");
  const mesh = callTool("unity_graphics_mesh_info", { objectPath: cubeName });
  assert(mesh.name === "Cube" && mesh.vertexCount > 0 && mesh.triangleCount > 0 && mesh.subMeshCount >= 1, "mesh info reports cube mesh topology");
  assert(mesh.hasNormals === true && typeof mesh.bounds?.size?.x === "number" && typeof mesh.isReadable === "boolean", "mesh info reports normals, bounds and readability");
  results.meshInfo = { name: mesh.name, vertexCount: mesh.vertexCount, triangleCount: mesh.triangleCount, subMeshCount: mesh.subMeshCount, bounds: mesh.bounds, hasNormals: mesh.hasNormals };

  const assetPreviewRaw = invokeTool("unity_graphics_asset_preview", { assetPath: "Assets/AuthoringCube.prefab", width: 128, height: 128 });
  const assetPreviewImages = assetPreviewRaw.images;
  assert(assetPreviewImages.length >= 1, "asset preview returned at least one image block");
  const assetPreview = inspectPng(assetPreviewImages[0].data);
  assert(assetPreview.validSignature && assetPreview.decoded && assetPreview.width === 128 && assetPreview.height === 128, "asset preview PNG decodes at 128x128");
  assert(assetPreview.nonTransparentRatio > 0.01, "asset preview contains non-transparent pixels");
  results.assetPreview = { width: assetPreview.width, height: assetPreview.height, bytes: assetPreview.bytes, nonTransparentRatio: assetPreview.nonTransparentRatio, sampledUniqueColors: assetPreview.sampledUniqueColors, contentTypes: assetPreviewRaw.outer?.content?.map((block) => block.type) };

  const prefabRaw = invokeTool("unity_graphics_prefab_render", { assetPath: "Assets/AuthoringCube.prefab", width: 128, height: 128 });
  const prefabImages = prefabRaw.images;
  assert(prefabImages.length >= 1, "prefab render returned at least one image block");
  const prefabImage = inspectPng(prefabImages[0].data);
  assert(prefabImage.validSignature && prefabImage.decoded && prefabImage.width === 128 && prefabImage.height === 128, "prefab render PNG decodes at 128x128");
  assert(prefabImage.nonTransparentRatio > 0.01, "prefab render contains non-transparent pixels");
  results.prefabRender = { width: prefabImage.width, height: prefabImage.height, bytes: prefabImage.bytes, nonTransparentRatio: prefabImage.nonTransparentRatio, sampledUniqueColors: prefabImage.sampledUniqueColors, contentTypes: prefabRaw.outer?.content?.map((block) => block.type) };

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "core-extras-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      mode: "batch-gpu worker, warm policy",
      pluginVersion: "2.42.0",
      frontend: "manou CLI generic call (native Rust routing)",
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    results,
    steps,
    limitations: [
      "EditorPrefs CRUD used four unique keys and removed them; other preference types and concurrent agents were not exercised.",
      "Memory snapshot is unavailable without com.unity.memoryprofiler and returned a structured package-absent guard (not promoted as a successful tool). Profiler/frame-debugger frame data, events and Play Mode capture remain unverified.",
      "Graphics asset/prefab previews were verified as decoded 128x128 PNGs with non-transparent pixels for one prefab; pixel-accurate/golden visual comparisons, other sizes/assets and rotation/padding compatibility arguments were not exercised.",
      "Only Windows 11 x64, Unity 6000.6.0f1 was exercised.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Core extras smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 7,
    component: "core-extras-smoke",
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
  for (const key of Object.values(prefKeys)) {
    try { invokeTool("unity_editorprefs_delete", { key }, true); } catch { /* best effort */ }
  }
  if (profilerOn) {
    try { invokeTool("unity_profiler_enable", { enabled: false }, true); } catch { /* best effort */ }
  }
  if (debuggerOn) {
    try { invokeTool("unity_debugger_enable", { enabled: false }, true); } catch { /* best effort */ }
  }
  try { invokeTool("unity_scene_new", { discardUnsavedChanges: true }, true); } catch { /* best effort */ }
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
}
if (failure) process.exitCode = 1;
