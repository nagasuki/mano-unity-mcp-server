#!/usr/bin/env node
// Headless MCP smoke for the native uGUI prefab preview tool. Sets up a UI
// prefab through MCP authoring tools, captures it with mano_preview_ui at two
// viewport sizes, decodes the PNGs, checks rendered pixels and source hashes.
//
// Usage: node scripts/headless-ui-preview-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, basename } from "node:path";
import { createInterface } from "node:readline";
import { inflateSync } from "node:zlib";

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const exe = resolve(arg("--exe", join(process.cwd(), "target", "release", "manou.exe")));
const projectPath = resolve(arg("--project"));
const projectName = basename(projectPath);
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-ui-state")));
const instance = arg("--instance", "headlessui");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-ui-preview-smoke.json")));
const generatedPrefab = join(projectPath, "Assets", "ManoUiPreviewFixture.prefab");
const generatedScene = join(projectPath, "Assets", "ManoUiPreviewScene.unity");
const generatedBaseScene = join(projectPath, "Assets", "ManoUiPreviewBase.unity");
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "180000",
};

function runCli(args, timeout = 120000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout });
  if (result.status !== 0) {
    throw new Error(`manou ${args.join(" ")} failed (${result.status}): ${(result.stdout ?? "") + (result.stderr ?? "")}`);
  }
  return (result.stdout ?? "").trim();
}
function removePath(path) {
  rmSync(path, { recursive: true, force: true });
}
function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
function findKey(value, key) {
  if (value && typeof value === "object") {
    if (Object.prototype.hasOwnProperty.call(value, key)) return value[key];
    for (const child of Object.values(value)) {
      const found = findKey(child, key);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}
function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
function decodePng(buffer) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.length < 33 || !buffer.subarray(0, 8).equals(signature)) throw new Error("not a PNG: bad signature");
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!channels || bitDepth !== 8 || interlace !== 0) {
    throw new Error(`unsupported PNG profile: bitDepth=${bitDepth} colorType=${colorType} interlace=${interlace}`);
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) throw new Error("PNG pixel stream is truncated");
  const pixels = Buffer.alloc(height * stride);
  let source = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[source++];
    const row = raw.subarray(source, source + stride);
    source += stride;
    const outStart = y * stride;
    const out = pixels.subarray(outStart, outStart + stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? out[x - channels] : 0;
      const above = y > 0 ? pixels[outStart - stride + x] : 0;
      const upperLeft = y > 0 && x >= channels ? pixels[outStart - stride + x - channels] : 0;
      let value;
      if (filter === 0) value = row[x];
      else if (filter === 1) value = (row[x] + left) & 0xff;
      else if (filter === 2) value = (row[x] + above) & 0xff;
      else if (filter === 3) value = (row[x] + Math.floor((left + above) / 2)) & 0xff;
      else if (filter === 4) {
        const p = left + above - upperLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - above);
        const pc = Math.abs(p - upperLeft);
        const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? above : upperLeft;
        value = (row[x] + predictor) & 0xff;
      } else {
        throw new Error(`unsupported PNG filter ${filter}`);
      }
      out[x] = value;
    }
  }
  return {
    width,
    height,
    pixel(x, y) {
      const index = (y * width + x) * channels;
      return [pixels[index], pixels[index + 1], pixels[index + 2]];
    },
  };
}

let child = null;
let report = null;
let failure = null;
const steps = [];
const assertions = [];
const logs = { stderr: "" };

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function whiteTextPixelCount(png, x0 = 340, y0 = 310, x1 = 940, y1 = 410) {
  let count = 0;
  for (let y = y0; y < y1; y += 2) {
    for (let x = x0; x < x1; x += 2) {
      const pixel = png.pixel(x, y);
      if (pixel[0] > 200 && pixel[1] > 200 && pixel[2] > 200) count++;
    }
  }
  return count;
}
function yellowPixelCount(png) {
  let count = 0;
  for (let y = 0; y < png.height; y += 2) {
    for (let x = 0; x < png.width; x += 2) {
      const pixel = png.pixel(x, y);
      if (pixel[0] > 200 && pixel[1] > 200 && pixel[2] < 60) count++;
    }
  }
  return count;
}

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8" });
  removePath(stateDir);
  mkdirSync(stateDir, { recursive: true });
  for (const path of [
    generatedPrefab,
    `${generatedPrefab}.meta`,
    generatedScene,
    `${generatedScene}.meta`,
    generatedBaseScene,
    `${generatedBaseScene}.meta`,
  ]) {
    removePath(path);
  }
  // UI Toolkit fixture inputs are plain UXML text written before the worker
  // starts so Unity imports them natively; no Unity YAML is authored by hand.
  const uitkDir = join(projectPath, "Assets", "ManoUitkPreview");
  const uitkUxmlPath = join(uitkDir, "ManoUitkPreview.uxml");
  const uitkPrefabPath = join(uitkDir, "ManoUitkFixture.prefab");
  const uitkPanelSettingsPath = join(uitkDir, "ManoUitkPanelSettings.asset");
  removePath(uitkDir);
  mkdirSync(uitkDir, { recursive: true });
  writeFileSync(
    uitkUxmlPath,
    `<ui:UXML xmlns:ui="UnityEngine.UIElements">
    <ui:VisualElement name="root" style="flex-grow: 1; background-color: rgb(0, 0, 255);">
        <ui:Label name="label" text="UITK" style="font-size: 64px; color: rgb(255, 255, 0); -unity-text-align: middle-center;" />
    </ui:VisualElement>
</ui:UXML>
`,
    "utf8",
  );
  runCli(["project", "add", "--path", projectPath, "--json"]);

  child = spawn(exe, ["mcp", "serve"], { env, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.on("data", (chunk) => {
    logs.stderr += chunk.toString();
    if (logs.stderr.length > 64 * 1024) logs.stderr = logs.stderr.slice(-32 * 1024);
  });
  const reader = createInterface({ input: child.stdout });
  const pending = new Map();
  let nextId = 1;
  reader.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id === undefined || !pending.has(message.id)) return;
    const entry = pending.get(message.id);
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(`MCP error ${JSON.stringify(message.error)}`));
    else entry.resolve(message.result);
  });
  child.on("exit", (code) => {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`MCP process exited (${code}); stderr tail: ${logs.stderr.slice(-1000)}`));
    }
    pending.clear();
  });
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const request = (method, params, timeoutMs = 180000) => {
    const id = nextId++;
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectRequest(new Error(`timed out waiting for ${method} (id ${id})`));
      }, timeoutMs);
      pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer });
      send({ jsonrpc: "2.0", id, method, params });
    });
  };

  const init = await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "mano-ui-preview-smoke", version: "0.1.0" },
  });
  assert(init && init.serverInfo && init.serverInfo.name === "mano-unity", "MCP initialize identifies mano-unity");
  send({ jsonrpc: "2.0", method: "notifications/initialized" });

  const meta = { project: projectName, agentId: "ui-preview-smoke" };
  const callTool = async (name, args, timeoutMs = 300000) => {
    const response = await request("tools/call", { name, arguments: args ?? {}, _meta: meta }, timeoutMs);
    const texts = (response.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "");
    const text = texts.join("\n");
    let parsed = null;
    for (const block of texts) {
      try {
        parsed = JSON.parse(block);
      } catch {
        // context summary and other non-JSON text blocks are expected
      }
    }
    const images = (response.content ?? [])
      .filter((block) => block.type === "image")
      .map((block) => ({ mimeType: block.mimeType, data: block.data }));
    const isError = response.isError === true;
    steps.push({ tool: name, isError, resultBytes: text.length, images: images.length });
    if (isError) throw new Error(`${name} returned an MCP tool error: ${text}`);
    return { text, texts, parsed, images };
  };

  const toolList = await request("tools/list", {});
  const exposed = new Set((toolList.tools ?? []).map((tool) => tool.name));
  assert(
    [...exposed].filter((name) => name.startsWith("unity_")).length === 80 &&
      [...exposed].filter((name) => name.startsWith("mano_")).length === 12 &&
      exposed.size === 92,
    "MCP tools/list exposes 80 upstream tools plus 12 additive Mano tools",
  );
  assert(exposed.has("mano_preview_ui"), "mano_preview_ui is exposed in tools/list");
  const callUnity = async (name, args, timeoutMs = 300000) =>
    exposed.has(name) ? callTool(name, args, timeoutMs) : callTool("unity_advanced_tool", { tool: name, params: args }, timeoutMs);

  // Set up an isolated uGUI fixture through native MCP authoring tools.
  await callUnity("unity_scene_new", { discardUnsavedChanges: true });

  // TMP is an optional installed dependency. If its Essential Resources are
  // missing, import the package resource through Unity's native AssetDatabase
  // API (never hand-written TMP YAML) and wait for the assets to land.
  const tmpSettingsPath = join(projectPath, "Assets", "TextMesh Pro", "Resources", "TMP Settings.asset");
  let tmpImportedNow = false;
  if (!existsSync(tmpSettingsPath)) {
    const importCode = `
var root = System.IO.Directory.GetParent(Application.dataPath).FullName;
var cache = System.IO.Path.Combine(root, "Library", "PackageCache");
if (!System.IO.Directory.Exists(cache)) return new { requested = false, error = "PackageCache missing" };
foreach (var dir in System.IO.Directory.GetDirectories(cache, "com.unity.ugui@*"))
{
    var pkg = System.IO.Path.Combine(dir, "Package Resources", "TMP Essential Resources.unitypackage");
    if (System.IO.File.Exists(pkg))
    {
        AssetDatabase.ImportPackage(pkg, false);
        return new { requested = true, package = pkg };
    }
}
return new { requested = false, error = "TMP Essential Resources.unitypackage not found" };
`;
    const importResult = await callUnity("unity_execute_code", { code: importCode }, 120000);
    assert(importResult.text.includes('"requested":true'), "TMP Essential Resources native import was requested");
    tmpImportedNow = true;
    for (let attempt = 0; attempt < 120 && !existsSync(tmpSettingsPath); attempt++) {
      await sleep(1000);
    }
  }
  assert(existsSync(tmpSettingsPath), "TMP Essential Resources are present before TMP fixture setup");

  await callUnity("unity_ui_create_canvas", { name: "PreviewCanvas", renderMode: "overlay" });
  await callUnity("unity_ui_create_element", {
    type: "image",
    name: "Swatch",
    parent: "PreviewCanvas",
    anchoredPosition: { x: 0, y: 0 },
    sizeDelta: { x: 640, y: 360 },
  });
  await callUnity("unity_ui_set_image", { path: "PreviewCanvas/Swatch", color: { r: 1, g: 0, b: 1, a: 1 }, raycastTarget: false });
  await callUnity("unity_ui_create_element", {
    type: "text",
    name: "Label",
    parent: "PreviewCanvas",
    anchoredPosition: { x: 0, y: 0 },
    sizeDelta: { x: 600, y: 100 },
  });
  await callUnity("unity_ui_set_text", {
    path: "PreviewCanvas/Label",
    text: "UI",
    fontSize: 64,
    color: { r: 1, g: 1, b: 1, a: 1 },
    alignment: "MiddleCenter",
  });
  const tmpLabelCode = `
var canvas = GameObject.Find("PreviewCanvas");
if (canvas == null) return new { success = false, error = "PreviewCanvas not found" };
var go = new GameObject("TmpLabel");
go.transform.SetParent(canvas.transform, false);
var tmp = go.AddComponent<TMPro.TextMeshProUGUI>();
tmp.text = "TMP";
tmp.fontSize = 48f;
tmp.color = Color.white;
tmp.alignment = TMPro.TextAlignmentOptions.Center;
var rt = go.GetComponent<RectTransform>();
rt.sizeDelta = new Vector2(600f, 100f);
rt.anchoredPosition = new Vector2(0f, -180f);
tmp.ForceMeshUpdate();
return new { success = true, type = tmp.GetType().FullName, font = tmp.font != null ? tmp.font.name : null, text = tmp.text };
`;
  const tmpLabel = await callUnity("unity_execute_code", { code: tmpLabelCode }, 120000);
  assert(
    tmpLabel.text.includes("TMPro.TextMeshProUGUI") && tmpLabel.text.includes("TMP") && tmpLabel.text.includes("LiberationSans SDF"),
    "TMP label was created through native editor code with a real TMP font asset",
  );
  const tmpFontName = findKey(tmpLabel.parsed, "font") ?? "unknown";
  await callUnity("unity_asset_create_prefab", { gameObjectPath: "PreviewCanvas", savePath: "Assets/ManoUiPreviewFixture.prefab" });
  await callUnity("unity_scene_save", { path: "Assets/ManoUiPreviewScene.unity", overwrite: true });
  assert(existsSync(generatedPrefab) && existsSync(generatedScene), "UI prefab and saved scene exist on disk");
  const prefabHashBefore = sha256(generatedPrefab);
  const sceneHashBefore = sha256(generatedScene);

  // Two explicit viewport sizes in one tool response.
  const preview = await callTool(
    "mano_preview_ui",
    { project: projectName, prefab: "Assets/ManoUiPreviewFixture.prefab", sizes: ["320x180", "1280x720"] },
    300000,
  );
  assert(preview.images.length === 2, "mano_preview_ui returned two image blocks for two sizes");
  const metadataBlocks = [];
  for (const block of preview.texts) {
    try {
      const parsedBlock = JSON.parse(block);
      if (parsedBlock && parsedBlock.manoPreview) metadataBlocks.push(parsedBlock.manoPreview);
    } catch {
      // ignore context summaries
    }
  }
  assert(metadataBlocks.length === 2, "mano_preview_ui metadata appears once per requested size");
  assert(
    metadataBlocks.every((info) => info.kind === "ui-prefab-capture" && info.runtimeFrame === false && info.prefab === "Assets/ManoUiPreviewFixture.prefab"),
    "UI preview metadata identifies prefab capture and non-runtime frames",
  );
  assert(
    metadataBlocks.every((info) => info.approximate === true && info.convertedOverlayCanvases >= 1 && String(info.approximationReason).includes("ScreenSpaceOverlay")),
    "overlay-canvas conversion is labeled approximate with a reason",
  );
  const requestedSizes = new Set(metadataBlocks.map((info) => info.requestedSize));
  assert(requestedSizes.has("320x180") && requestedSizes.has("1280x720"), "UI preview metadata records both requested sizes");

  const decoded = preview.images.map((image) => {
    assert(image.mimeType === "image/png", "UI preview image MIME is image/png");
    const raw = Buffer.from(image.data.replace(/^data:image\/png;base64,/, ""), "base64");
    return decodePng(raw);
  });
  const small = decoded.find((png) => png.width === 320 && png.height === 180);
  const large = decoded.find((png) => png.width === 1280 && png.height === 720);
  assert(Boolean(small) && Boolean(large), "UI preview PNG dimensions match the two requested viewports");
  const isMagenta = (pixel) => pixel[0] >= 253 && pixel[1] <= 2 && pixel[2] >= 253;
  const isBlack = (pixel) => pixel[0] <= 2 && pixel[1] <= 2 && pixel[2] <= 2;
  const largeCorner = large.pixel(8, 8);
  const largeSwatch = large.pixel(400, 200);
  const smallCorner = small.pixel(4, 4);
  const whiteTextPixels = whiteTextPixelCount(large);
  const tmpTextPixels = whiteTextPixelCount(large, 340, 490, 940, 590);
  assert(isBlack(largeCorner), `1280x720 corner is black clear color (got ${largeCorner.join(",")})`);
  assert(isMagenta(largeSwatch), `1280x720 swatch interior is magenta (got ${largeSwatch.join(",")})`);
  assert(isMagenta(smallCorner), `320x180 corner is magenta because the swatch covers the smaller viewport (got ${smallCorner.join(",")})`);
  assert(whiteTextPixels > 20, `legacy UI Text rendered white pixels inside the label region (found ${whiteTextPixels})`);
  assert(tmpTextPixels > 20, `TMP label rendered white pixels in its own region (found ${tmpTextPixels})`);

  const hierarchy = await callUnity("unity_scene_hierarchy", {});
  assert(hierarchy.text.includes("PreviewCanvas") && !hierarchy.text.includes("ManoPreview"), "current scene remains present and no preview-only objects leak into it");
  assert(sha256(generatedPrefab) === prefabHashBefore, "UI prefab asset bytes unchanged by previews");
  assert(sha256(generatedScene) === sceneHashBefore, "saved scene asset bytes unchanged by previews");

  let stateRejected = false;
  try {
    await callTool("mano_preview_ui", { project: projectName, prefab: "Assets/ManoUiPreviewFixture.prefab", sizes: ["320x180"], state: "pressed" });
  } catch (error) {
    stateRejected = String(error?.message ?? error).includes("state variants are not implemented");
  }
  assert(stateRejected, "non-default UI state is rejected rather than silently ignored");
  let sceneAlreadyOpenRejected = false;
  try {
    await callTool("mano_preview_ui", { project: projectName, scene: "Assets/ManoUiPreviewScene.unity", sizes: ["320x180"] });
  } catch (error) {
    sceneAlreadyOpenRejected = String(error?.message ?? error).includes("scene_already_open");
  }
  assert(sceneAlreadyOpenRejected, "previewing an already-open scene returns structured scene_already_open");
  let missingPrefabRejected = false;
  try {
    await callTool("mano_preview_ui", { project: projectName, prefab: "Assets/DoesNotExist.prefab", sizes: ["320x180"] });
  } catch (error) {
    missingPrefabRejected = String(error?.message ?? error).includes("asset_not_found");
  }
  assert(missingPrefabRejected, "missing UI prefab returns structured asset_not_found");

  // Scene input: switch away from the saved UI scene, then preview it by path so
  // the plugin opens an isolated additive copy and restores this active scene.
  await callUnity("unity_scene_new", { discardUnsavedChanges: true });
  const scenePreview = await callTool(
    "mano_preview_ui",
    { project: projectName, scene: "Assets/ManoUiPreviewScene.unity", sizes: ["320x180", "1280x720"] },
    300000,
  );
  assert(scenePreview.images.length === 2, "mano_preview_ui scene input returned two image blocks");
  const sceneMetadataBlocks = [];
  for (const block of scenePreview.texts) {
    try {
      const parsedBlock = JSON.parse(block);
      if (parsedBlock && parsedBlock.manoPreview) sceneMetadataBlocks.push(parsedBlock.manoPreview);
    } catch {
      // ignore context summaries
    }
  }
  assert(
    sceneMetadataBlocks.length === 2 &&
      sceneMetadataBlocks.every(
        (info) => info.kind === "ui-scene-capture" && info.scene === "Assets/ManoUiPreviewScene.unity" && info.runtimeFrame === false,
      ),
    "scene UI preview metadata identifies ui-scene-capture and the source scene",
  );
  assert(
    sceneMetadataBlocks.every((info) => info.approximate === true && info.convertedOverlayCanvases >= 1),
    "scene UI overlay-canvas conversion is labeled approximate",
  );
  const sceneDecoded = scenePreview.images.map((image) => {
    assert(image.mimeType === "image/png", "scene UI preview image MIME is image/png");
    return decodePng(Buffer.from(image.data.replace(/^data:image\/png;base64,/, ""), "base64"));
  });
  const sceneSmall = sceneDecoded.find((png) => png.width === 320 && png.height === 180);
  const sceneLarge = sceneDecoded.find((png) => png.width === 1280 && png.height === 720);
  assert(Boolean(sceneSmall) && Boolean(sceneLarge), "scene UI preview PNG dimensions match the two requested viewports");
  const sceneLargeCorner = sceneLarge.pixel(8, 8);
  const sceneLargeSwatch = sceneLarge.pixel(400, 200);
  const sceneSmallCorner = sceneSmall.pixel(4, 4);
  const sceneWhiteTextPixels = whiteTextPixelCount(sceneLarge);
  const sceneTmpTextPixels = whiteTextPixelCount(sceneLarge, 340, 490, 940, 590);
  assert(isBlack(sceneLargeCorner), `scene 1280x720 corner is black clear color (got ${sceneLargeCorner.join(",")})`);
  assert(isMagenta(sceneLargeSwatch), `scene 1280x720 swatch interior is magenta (got ${sceneLargeSwatch.join(",")})`);
  assert(isMagenta(sceneSmallCorner), `scene 320x180 corner is magenta at the smaller viewport (got ${sceneSmallCorner.join(",")})`);
  assert(sceneWhiteTextPixels > 20, `scene preview legacy UI Text rendered white pixels (found ${sceneWhiteTextPixels})`);
  assert(sceneTmpTextPixels > 20, `scene preview TMP label rendered white pixels (found ${sceneTmpTextPixels})`);
  const afterSceneHierarchy = await callUnity("unity_scene_hierarchy", {});
  assert(
    !afterSceneHierarchy.text.includes("PreviewCanvas") && !afterSceneHierarchy.text.includes("ManoPreview"),
    "scene preview restored the previous active scene and left no preview-only objects",
  );
  assert(sha256(generatedScene) === sceneHashBefore, "scene file bytes unchanged after scene preview");
  assert(sha256(generatedPrefab) === prefabHashBefore, "prefab file bytes unchanged after scene preview");

  // The scene input test left an untitled in-memory scene active. Unity refuses
  // to create an additive scene from an untitled/unsaved active scene; the
  // preview must report that structured reason rather than a generic failure.
  let untitledSceneRejected = false;
  try {
    await callTool("mano_preview_ui", {
      project: projectName,
      prefab: "Assets/ManoUiPreviewFixture.prefab",
      sizes: ["320x180"],
    });
  } catch (error) {
    untitledSceneRejected = String(error?.message ?? error).includes("active_scene_unsaved");
  }
  assert(untitledSceneRejected, "prefab preview with an untitled active scene returns structured active_scene_unsaved");
  // Save this scratch scene before creating the UI Toolkit fixture.
  await callUnity("unity_scene_save", { path: "Assets/ManoUiPreviewBase.unity", overwrite: true });

  // UI Toolkit fixture and deferred native PanelSettings.targetTexture capture.
  const uitkSetupCode = `
var uxml = AssetDatabase.LoadAssetAtPath<UnityEngine.UIElements.VisualTreeAsset>("Assets/ManoUitkPreview/ManoUitkPreview.uxml");
if (uxml == null) return new { success = false, error = "UXML asset not imported" };
var psPath = "Assets/ManoUitkPreview/ManoUitkPanelSettings.asset";
var ps = AssetDatabase.LoadAssetAtPath<UnityEngine.UIElements.PanelSettings>(psPath);
if (ps == null)
{
    ps = ScriptableObject.CreateInstance<UnityEngine.UIElements.PanelSettings>();
    AssetDatabase.CreateAsset(ps, psPath);
}
var go = new GameObject("ManoUitkRoot");
var doc = go.AddComponent<UnityEngine.UIElements.UIDocument>();
doc.panelSettings = ps;
doc.visualTreeAsset = uxml;
string prefabPath = "Assets/ManoUitkPreview/ManoUitkFixture.prefab";
PrefabUtility.SaveAsPrefabAsset(go, prefabPath);
UnityEngine.Object.DestroyImmediate(go);
AssetDatabase.SaveAssets();
return new { success = true, uxml = uxml.name, panelSettings = ps.name, prefab = prefabPath };
`;
  const uitkSetup = await callUnity("unity_execute_code", { code: uitkSetupCode }, 120000);
  assert(
    uitkSetup.text.includes('"success":true') && existsSync(uitkPrefabPath) && existsSync(uitkPanelSettingsPath),
    "UI Toolkit fixture assets were created through native editor code",
  );
  const uitkHashesBefore = {
    prefab: sha256(uitkPrefabPath),
    uxml: sha256(uitkUxmlPath),
    panelSettings: sha256(uitkPanelSettingsPath),
  };
  const uitkPreview = await callTool(
    "mano_preview_ui",
    { project: projectName, prefab: "Assets/ManoUitkPreview/ManoUitkFixture.prefab", sizes: ["320x180", "640x360"] },
    300000,
  );
  assert(uitkPreview.images.length === 2, "UI Toolkit preview returned two image blocks for two sizes");
  const uitkMetadataBlocks = [];
  for (const block of uitkPreview.texts) {
    try {
      const parsedBlock = JSON.parse(block);
      if (parsedBlock && parsedBlock.manoPreview) uitkMetadataBlocks.push(parsedBlock.manoPreview);
    } catch {
      // ignore context summaries
    }
  }
  assert(
    uitkMetadataBlocks.length === 2 &&
      uitkMetadataBlocks.every(
        (info) => info.kind === "ui-toolkit-prefab-capture" && info.renderer === "ui-toolkit" && info.approximate === false && info.runtimeFrame === false,
      ),
    "UI Toolkit preview metadata identifies deferred native targetTexture capture",
  );
  const uitkDecoded = uitkPreview.images.map((image) => {
    assert(image.mimeType === "image/png", "UI Toolkit preview image MIME is image/png");
    return decodePng(Buffer.from(image.data.replace(/^data:image\/png;base64,/, ""), "base64"));
  });
  const uitkSmall = uitkDecoded.find((png) => png.width === 320 && png.height === 180);
  const uitkLarge = uitkDecoded.find((png) => png.width === 640 && png.height === 360);
  assert(Boolean(uitkSmall) && Boolean(uitkLarge), "UI Toolkit preview PNG dimensions match the two requested viewports");
  const uitkCorner = uitkLarge.pixel(2, 2);
  const uitkYellowPixels = yellowPixelCount(uitkLarge);
  const uitkSmallYellowPixels = yellowPixelCount(uitkSmall);
  assert(uitkCorner[0] <= 2 && uitkCorner[1] <= 2 && uitkCorner[2] >= 253, `UI Toolkit root background is blue (got ${uitkCorner.join(",")})`);
  assert(uitkYellowPixels > 20 && uitkSmallYellowPixels > 20, "UI Toolkit Label text rendered yellow pixels at both sizes");
  assert(sha256(uitkPrefabPath) === uitkHashesBefore.prefab, "UI Toolkit prefab bytes unchanged by preview");
  assert(sha256(uitkUxmlPath) === uitkHashesBefore.uxml, "UXML asset bytes unchanged by preview");
  assert(sha256(uitkPanelSettingsPath) === uitkHashesBefore.panelSettings, "PanelSettings asset bytes unchanged by preview");

  // UI Toolkit scene input: put the UIDocument prefab into a scene, save it,
  // switch away so the source scene is not loaded, then preview it by path.
  const uitkScenePath = join(uitkDir, "ManoUitkScene.unity");
  await callUnity("unity_scene_new", { discardUnsavedChanges: true });
  await callUnity("unity_asset_instantiate_prefab", {
    prefabPath: "Assets/ManoUitkPreview/ManoUitkFixture.prefab",
    name: "UitkSceneRoot",
  });
  await callUnity("unity_scene_save", { path: "Assets/ManoUitkPreview/ManoUitkScene.unity", overwrite: true });
  const uitkSceneHashBefore = sha256(uitkScenePath);
  await callUnity("unity_scene_new", { discardUnsavedChanges: true });
  const uitkScenePreview = await callTool(
    "mano_preview_ui",
    { project: projectName, scene: "Assets/ManoUitkPreview/ManoUitkScene.unity", sizes: ["320x180", "640x360"] },
    300000,
  );
  assert(uitkScenePreview.images.length === 2, "UI Toolkit scene preview returned two image blocks");
  const uitkSceneMetadata = [];
  for (const block of uitkScenePreview.texts) {
    try {
      const parsedBlock = JSON.parse(block);
      if (parsedBlock && parsedBlock.manoPreview) uitkSceneMetadata.push(parsedBlock.manoPreview);
    } catch {
      // ignore context summaries
    }
  }
  assert(
    uitkSceneMetadata.length === 2 &&
      uitkSceneMetadata.every(
        (info) =>
          info.kind === "ui-toolkit-scene-capture" &&
          info.renderer === "ui-toolkit" &&
          info.scene === "Assets/ManoUitkPreview/ManoUitkScene.unity" &&
          info.approximate === false &&
          info.runtimeFrame === false,
      ),
    "UI Toolkit scene metadata identifies isolated scene capture",
  );
  const uitkSceneDecoded = uitkScenePreview.images.map((image) => {
    assert(image.mimeType === "image/png", "UI Toolkit scene preview image MIME is image/png");
    return decodePng(Buffer.from(image.data.replace(/^data:image\/png;base64,/, ""), "base64"));
  });
  const uitkSceneSmall = uitkSceneDecoded.find((png) => png.width === 320 && png.height === 180);
  const uitkSceneLarge = uitkSceneDecoded.find((png) => png.width === 640 && png.height === 360);
  assert(Boolean(uitkSceneSmall) && Boolean(uitkSceneLarge), "UI Toolkit scene preview PNG dimensions match the requested viewports");
  const uitkSceneCorner = uitkSceneLarge.pixel(2, 2);
  const uitkSceneYellow = yellowPixelCount(uitkSceneLarge);
  const uitkSceneSmallYellow = yellowPixelCount(uitkSceneSmall);
  assert(uitkSceneCorner[0] <= 2 && uitkSceneCorner[1] <= 2 && uitkSceneCorner[2] >= 253, `UI Toolkit scene root background is blue (got ${uitkSceneCorner.join(",")})`);
  assert(uitkSceneYellow > 20 && uitkSceneSmallYellow > 20, "UI Toolkit scene Label text rendered yellow pixels at both sizes");
  const afterUitkSceneHierarchy = await callUnity("unity_scene_hierarchy", {});
  assert(
    !afterUitkSceneHierarchy.text.includes("UitkSceneRoot") && !afterUitkSceneHierarchy.text.includes("ManoPreview"),
    "UI Toolkit scene preview restored the previous active scene without leaking capture objects",
  );
  assert(sha256(uitkScenePath) === uitkSceneHashBefore, "UI Toolkit scene bytes unchanged by preview");
  assert(sha256(uitkPrefabPath) === uitkHashesBefore.prefab, "UI Toolkit prefab bytes unchanged after scene preview");

  report = {
    schemaVersion: 1,
    phase: 6,
    component: "native-ui-preview-smoke",
    status: "partial-pass",
    transport: "MCP stdio JSON-RPC via mano_preview_ui",
    environment: { os: "Windows 11 x64", unity: "6000.6.0f1", mode: "batch-gpu", pluginVersion: "2.42.0", protocolVersion: 3 },
    assertions,
    tmp: {
      importedNow: tmpImportedNow,
      font: tmpFontName,
      prefabWhiteTextPixelsInTmpRegion: tmpTextPixels,
      sceneWhiteTextPixelsInTmpRegion: sceneTmpTextPixels,
    },
    previews: [
      {
        requested: "320x180",
        width: 320,
        height: 180,
        cornerPixel: smallCorner,
        note: "swatch (640x360, centered) covers the smaller viewport",
      },
      {
        requested: "1280x720",
        width: 1280,
        height: 720,
        cornerPixel: largeCorner,
        swatchInteriorPixel: largeSwatch,
        whiteTextPixelsInLabelRegion: whiteTextPixels,
        tmpWhiteTextPixelsInRegion: tmpTextPixels,
        note: "centered 640x360 magenta Image with centered legacy Text and TMP labels",
      },
    ],
    metadataBlocks,
    scenePreview: {
      widths: sceneDecoded.map((png) => [png.width, png.height]),
      cornerPixel: sceneLargeCorner,
      swatchInteriorPixel: sceneLargeSwatch,
      smallViewportCornerPixel: sceneSmallCorner,
      whiteTextPixelsInLabelRegion: sceneWhiteTextPixels,
      tmpWhiteTextPixelsInRegion: sceneTmpTextPixels,
      metadataBlocks: sceneMetadataBlocks,
      note: "scene input opened as an isolated additive copy; previous active scene restored after capture",
    },
    uiToolkit: {
      prefab: "Assets/ManoUitkPreview/ManoUitkFixture.prefab",
      renderer: "ui-toolkit",
      viewports: uitkDecoded.map((png) => [png.width, png.height]),
      backgroundPixel: uitkCorner,
      yellowLabelPixels: { "640x360": uitkYellowPixels, "320x180": uitkSmallYellowPixels },
      metadataBlocks: uitkMetadataBlocks,
      sourcePreservation: {
        prefab: uitkHashesBefore.prefab,
        uxml: uitkHashesBefore.uxml,
        panelSettings: uitkHashesBefore.panelSettings,
      },
      scenePreview: {
        scene: "Assets/ManoUitkPreview/ManoUitkScene.unity",
        viewports: uitkSceneDecoded.map((png) => [png.width, png.height]),
        backgroundPixel: uitkSceneCorner,
        yellowLabelPixels: { "640x360": uitkSceneYellow, "320x180": uitkSceneSmallYellow },
        metadataBlocks: uitkSceneMetadata,
        sourceHash: uitkSceneHashBefore,
      },
    },
    sourcePreservation: { prefabSha256Before: prefabHashBefore, prefabSha256After: sha256(generatedPrefab), sceneSha256Before: sceneHashBefore, sceneSha256After: sha256(generatedScene) },
    limitations: [
      "Geometry/script side effects: opening a scene/prefab in edit mode can run editor callbacks; no source files are saved or rewritten but arbitrary script side effects are not sandboxed.",
      "Non-default presenter state variants are rejected.",
      "UI Toolkit preview is verified for prefab and scene UIDocument inputs with UXML + panel settings; runtime-panel interaction and advanced UI Toolkit content remain follow-up work.",
      "TMP coverage uses the imported TMP Essential Resources and LiberationSans SDF in this fixture; custom fonts, fallbacks, sprite assets and rich-text states are not covered.",
      "batch-cpu capture requires the graphics guard path (no preview).",
      "No per-call caching; preview objects and render textures are destroyed in finally.",
      "Overlay canvases are converted to camera rendering on an isolated copy and labeled approximate; these are not exact composed Game View captures.",
    ],
  };
  console.log(`UI preview smoke passed: ${assertions.length} assertions, previews ${preview.images.length}`);
} catch (error) {
  failure = error;
  process.exitCode = 1;
  console.error(error?.stack ?? String(error));
} finally {
  try {
    if (child) {
      child.stdin.end();
      await Promise.race([new Promise((resolveExit) => child.once("exit", resolveExit)), sleep(3000)]);
      if (child.exitCode === null) child.kill();
    }
  } catch {
    // ignore
  }
  const stop = spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  if (stop.status !== 0) console.error(`warning: daemon stop failed: ${(stop.stdout ?? "") + (stop.stderr ?? "")}`);
  if (!report) {
    report = {
      schemaVersion: 1,
      phase: 6,
      component: "native-ui-prefab-preview-smoke",
      status: "failed",
      error: String(failure?.message ?? failure),
      steps,
      assertions,
      stderrTail: logs.stderr.slice(-2000),
    };
  }
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}
if (failure) process.exitCode = 1;

