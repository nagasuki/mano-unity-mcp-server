#!/usr/bin/env node
// Remaining core utilities smoke: shader listing/properties, advanced-tool
// gateway, PlayerPrefs delete-all, execute-menu-item, object-reference
// assignment with readback, and a decoded graphics game capture.
//
// Usage: node scripts/headless-remaining-core-utilities-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-remaining-core-state")));
const instance = arg("--instance", "headlessremainingcore");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-remaining-core-utilities-smoke.json")));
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
const markerKey = `ManoRound49Marker-${runId}`;
const markerValue = `round49-${runId}`;
const meshPath = `Assets/ManoRound49RefMesh-${runId}.asset`;
const meshName = `ManoRound49RefMesh-${runId}`;
const targetCube = `Round49RefTarget-${runId}`;
const scenePath = `Assets/ManoRound49SmokeScene-${runId}.unity`;
const assertions = [];
const results = {};
const steps = [];
let report = null;
let failure = null;
let meshCreated = false;

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function runCli(args, timeout = 1200000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024 });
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
  const content = Array.isArray(outer?.content) ? outer.content : [];
  const text = content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
  const images = content.filter((block) => block.type === "image" && block.data).map((block) => ({ mimeType: block.mimeType ?? "", data: block.data }));
  steps.push({ tool, exitCode: result.exitCode, isError: outer?.isError === true || result.exitCode !== 0, resultBytes: text.length, images: images.length });
  if ((result.exitCode !== 0 || outer?.isError === true || !outer) && !allowError) {
    throw new Error(`${tool} failed (exit ${result.exitCode}): ${result.stdout.slice(0, 900)} ${result.stderr.slice(0, 400)}`);
  }
  return { outer, text, images, exitCode: result.exitCode };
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
function inspectPng(base64) {
  const buffer = Buffer.from(base64, "base64");
  if (buffer.length < 8 || buffer.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") return { validSignature: false };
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
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    offset += 12 + length;
  }
  const info = { validSignature: true, bytes: buffer.length, width, height, bitDepth, colorType };
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) return { ...info, decoded: false };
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
      } else if (filter !== 0) return { ...info, decoded: false };
      pixels[y * stride + x] = (current + predictor) & 0xff;
    }
  }
  let nonTransparent = 0;
  let samples = 0;
  const colors = new Set();
  const step = Math.max(1, Math.floor((width * height) / 5000));
  for (let index = 0; index < width * height; index += step) {
    const p = index * channels;
    const alpha = channels === 4 ? pixels[p + 3] : 255;
    if (alpha > 0) nonTransparent += 1;
    colors.add(`${pixels[p]},${pixels[p + 1]},${pixels[p + 2]},${alpha}`);
    samples += 1;
  }
  return { ...info, decoded: true, nonTransparentRatio: samples ? nonTransparent / samples : 0, sampledUniqueColors: colors.size };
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
  const setup = callTool("unity_execute_code", { code: `var cam = new GameObject("Round49SmokeCamera"); cam.tag = "MainCamera"; cam.AddComponent<Camera>(); cam.transform.position = new Vector3(2, 2, -5); cam.transform.LookAt(Vector3.zero); var cube = GameObject.CreatePrimitive(PrimitiveType.Cube); cube.name = "Round49SmokeCube"; return "camera and cube ready";` });
  assert(String(setup.result).includes("ready"), "probe camera and cube are created");

  const shaderList = callTool("unity_shader_list", { maxResults: 5, includeBuiltin: false });
  assert(shaderList.totalFound === 5 && shaderList.shaders.length === 5, "shader-list returns the requested five project shaders");
  assert(shaderList.shaders.every((shader) => typeof shader.name === "string" && typeof shader.assetPath === "string" && typeof shader.propertyCount === "number" && typeof shader.isSupported === "boolean"), "shader-list entries include name, path, property count and support");
  const filtered = callTool("unity_shader_list", { filter: "TextMeshPro", maxResults: 3, includeBuiltin: false });
  assert(filtered.totalFound === 3 && filtered.filter === "TextMeshPro" && filtered.shaders.every((shader) => shader.name.toLowerCase().includes("textmeshpro") || shader.assetPath.toLowerCase().includes("textmeshpro")), "shader-list filter matches case-insensitive shader names/paths");
  const shaderPath = shaderList.shaders[0].assetPath;
  const properties = callTool("unity_shader_get_properties", { path: shaderPath });
  assert(properties.shaderName === shaderList.shaders[0].name && properties.propertyCount === shaderList.shaders[0].propertyCount, "shader-get-properties matches the listed shader name and property count");
  assert(Array.isArray(properties.properties) && properties.properties.length === properties.propertyCount && properties.properties.every((property) => typeof property.name === "string" && typeof property.type === "string" && typeof property.isHidden === "boolean"), "shader-get-properties returns typed property metadata");
  results.shader = { totalFound: shaderList.totalFound, filterFound: filtered.totalFound, shaderPath, shaderName: properties.shaderName, propertyCount: properties.propertyCount, sampleProperties: properties.properties.slice(0, 5).map((property) => ({ name: property.name, type: property.type })) };

  const advanced = callTool("unity_advanced_tool", { tool: "unity_profiler_analyze", params: {} });
  assert(typeof advanced.memory === "object" && typeof advanced.memory.totalAllocatedMB === "number" && advanced.memory.totalAllocatedMB > 0, "advanced-tool gateway returns memory analysis for an advanced target");
  assert(typeof advanced.sceneComplexity === "object" && advanced.sceneComplexity.gameObjectCount >= 1 && Array.isArray(advanced.suggestions), "advanced-tool gateway returns scene complexity and suggestions");
  results.advancedTool = { tool: "unity_profiler_analyze", totalAllocatedMB: advanced.memory.totalAllocatedMB, gameObjectCount: advanced.sceneComplexity.gameObjectCount, suggestionCount: advanced.suggestions.length };

  const menu = callTool("unity_execute_menu_item", { menuPath: "Window/AB Unity MCP/Action History" });
  assert(menu.success === true && menu.menuPath === "Window/AB Unity MCP/Action History", "execute-menu-item invokes an existing plugin menu item");
  const invalidMenu = invokeTool("unity_execute_menu_item", { menuPath: "Tools/AnkleBreaker/Unity MCP/NoSuchItem" }, true);
  assert(invalidMenu.outer?.isError === true && invalidMenu.text.includes('"success":false'), "execute-menu-item reports false/error for a missing menu item");
  results.menuItem = { existing: true, missingReported: true };

  const setPref = callTool("unity_playerprefs_set", { key: markerKey, value: markerValue, type: "string" });
  assert(setPref.success === true && setPref.value === markerValue, "playerprefs-set writes the marker");
  const beforeDelete = callTool("unity_playerprefs_get", { key: markerKey, type: "string" });
  assert(beforeDelete.exists === true && beforeDelete.value === markerValue, "playerprefs-get reads the marker before delete-all");
  const cleared = callTool("unity_playerprefs_delete_all");
  assert(cleared.success === true && typeof cleared.message === "string", "playerprefs-delete-all reports success");
  const afterDelete = callTool("unity_playerprefs_get", { key: markerKey, type: "string" });
  assert(afterDelete.exists === false, "playerprefs marker is absent after delete-all");
  results.playerPrefs = { markerKey, existedBefore: true, existedAfter: false, note: "All PlayerPrefs of the disposable fixture were deleted." };

  const meshCreate = callTool("unity_execute_code", { code: `var m = new Mesh(); m.name = "${meshName}"; AssetDatabase.CreateAsset(m, "${meshPath}"); return "mesh asset created";` });
  meshCreated = String(meshCreate.result).includes("created");
  assert(meshCreated, "mesh reference asset is created");
  awaitPromise(callTool("unity_gameobject_create", { name: targetCube, primitiveType: "Cube", position: { x: 4, y: 0, z: 0 } }));
  const assignment = callTool("unity_set_object_reference", { path: targetCube, componentType: "MeshFilter", propertyName: "m_Mesh", referencePath: meshPath });
  assert(assignment.success === true && assignment.component === "MeshFilter" && assignment.property === "m_Mesh" && assignment.referenceType === "Mesh" && assignment.reference === meshName, "set-object-reference assigns the mesh reference");
  const readback = callTool("unity_component_get_properties", { path: targetCube, componentType: "MeshFilter" });
  const meshProperty = (readback.properties ?? []).find((property) => property.name === "m_Mesh");
  assert(meshProperty?.type === "ObjectReference" && meshProperty?.value?.assetPath === meshPath && meshProperty?.value?.name === meshName, "component property readback confirms the assigned mesh reference");
  results.objectReference = { component: assignment.component, property: assignment.property, referenceType: assignment.referenceType, readbackPath: meshProperty.value.assetPath };

  const captureRaw = invokeTool("unity_graphics_game_capture", { width: 128, height: 128 });
  const captureImages = captureRaw.images;
  assert(captureImages.length >= 1, "graphics game-capture returns an image block");
  const capture = inspectPng(captureImages[0].data);
  assert(capture.validSignature && capture.decoded && capture.width === 128 && capture.height === 128, "game-capture PNG decodes at 128x128");
  assert(capture.nonTransparentRatio > 0.01 && capture.sampledUniqueColors > 1, "game-capture contains rendered non-transparent content");
  results.gameCapture = { width: capture.width, height: capture.height, bytes: capture.bytes, nonTransparentRatio: capture.nonTransparentRatio, sampledUniqueColors: capture.sampledUniqueColors };

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "remaining-core-utilities-smoke",
    status: "pass",
    environment: { os: "Windows 11 x64", unity: "6000.6.0f1", mode: "batch-gpu managed worker, warm policy", frontend: "manou CLI generic call (native Rust routing)" },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    results,
    steps,
    limitations: [
      "Shader listing/properties was verified for TMP project shaders; built-in shaders, shader compilation variants and shaders with range/texture-edge properties beyond the sampled set were not exhaustively checked.",
      "advanced-tool was verified with unity_profiler_analyze; other gateway targets, parameter forwarding edge cases and rejection of core-tier targets were not part of this smoke.",
      "PlayerPrefs delete-all was intentionally run on the disposable fixture; all fixture PlayerPrefs were wiped. Marker verification is by key presence only; no pre-existing preference keys were backed up or restored.",
      "execute-menu-item was verified by opening the plugin Action History window and by an invalid-menu negative check; no other menu items or their side effects were tested.",
      "set-object-reference was verified with a MeshFilter m_Mesh assignment and component property readback; scene-object references, component-type search fallback and other property types were not.",
      "graphics game-capture was verified through a decoded 128x128 PNG with rendered content; scene capture, screenshots of Game/Scene/editor windows, scene-view tools and queue-ticket success paths were probed separately and are not claimed verified here.",
      "Only Windows 11 x64 and Unity 6000.6.0f1 were tested.",
    ],
    headlessLimitationsObserved: [
      "unity_sceneview_info / unity_screenshot_scene / unity_graphics_scene_capture: No active Scene View found in the batch worker.",
      "unity_screenshot_editor_window: no matching EditorWindow (probe used Console).",
      "unity_screenshot_game: accepted and scheduled a screenshot, but no PNG was written in the batch worker before the probe ended.",
      "unity_queue_ticket_status(ticketId=0): structured HTTP 404 ticket not found; no live queued ticket was exercised.",
      "unity_hub_* read-only probes: Unity Hub executable not found at the configured/default path (UNITY_HUB_PATH unset).",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Remaining core utilities smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 7,
    component: "remaining-core-utilities-smoke",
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
  if (meshCreated) {
    try { invokeTool("unity_asset_delete", { path: meshPath }, true); } catch { /* best effort */ }
  }
  try { invokeTool("unity_scene_new", { discardUnsavedChanges: true }, true); } catch { /* best effort */ }
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
}
if (failure) process.exitCode = 1;

function awaitPromise(value) {
  // Intentionally synchronous helper name retained for call readability; throws on a Promise.
  if (value && typeof value.then === "function") {
    throw new Error("unexpected Promise in synchronous tool helper");
  }
  return value;
}
