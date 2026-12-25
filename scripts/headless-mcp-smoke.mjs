#!/usr/bin/env node
// Headless MCP stdio smoke: drive a managed Unity batch worker without an
// interactive Editor by sending JSON-RPC `_meta.project` requests to
// `manou mcp serve`. Verifies scene editing, prefab editing, native scene
// previews, additive Mano tools and an EditMode test through the real MCP
// stdio frontend.
//
// Usage: node scripts/headless-mcp-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-mcp-state")));
const instance = arg("--instance", "headlessmcp");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-mcp-smoke.json")));
const generatedDir = join(projectPath, "Assets", "ManoMcpHeadlessTests");
const generatedAsmdef = join(generatedDir, "EditMode", "ManoMcpHeadlessTests.EditMode.asmdef");
const generatedTest = join(generatedDir, "EditMode", "McpHeadlessTest.cs");
const generatedScene = join(projectPath, "Assets", "ManoMcpHeadlessScene.unity");
const generatedPrefab = join(projectPath, "Assets", "ManoMcpHeadlessPrefab.prefab");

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
function jsonStrings(text) {
  // A tool payload can be JSON, or a JSON document nested inside a text block.
  try {
    const parsed = JSON.parse(text);
    return [parsed];
  } catch {
    return [];
  }
}

function decodePng(buffer) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.length < 33 || !buffer.subarray(0, 8).equals(signature)) {
    throw new Error("not a PNG: bad signature");
  }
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

const asmdef = `{
  "name": "ManoMcpHeadlessTests.EditMode",
  "rootNamespace": "",
  "references": ["UnityEngine.TestRunner", "UnityEditor.TestRunner"],
  "includePlatforms": ["Editor"],
  "excludePlatforms": [],
  "allowUnsafeCode": false,
  "overrideReferences": true,
  "precompiledReferences": ["nunit.framework.dll"],
  "autoReferenced": false,
  "defineConstraints": ["UNITY_INCLUDE_TESTS"],
  "versionDefines": [],
  "noEngineReferences": false
}
`;
const testSource = `using NUnit.Framework;
using UnityEngine;

public class McpHeadlessTest
{
    [Test]
    public void PassesThroughMcpProjectRoute()
    {
        var probe = new GameObject("McpHeadlessProbe");
        probe.transform.position = new Vector3(5, 6, 7);
        Assert.AreEqual(5f, probe.transform.position.x);
        Object.DestroyImmediate(probe);
    }
}
`;

let child = null;
let mcp = null;
let report = null;
let failure = null;
let contextProbeFile = null;
let contextProbeDir = null;
let contextProbeDirExisted = false;
const steps = [];
const assertions = [];
const logs = { stderr: "" };

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}

try {
  // Isolate supervisor state and clean test fixtures that this smoke owns.
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8" });
  removePath(stateDir);
  mkdirSync(stateDir, { recursive: true });
  removePath(generatedDir);
  for (const path of [generatedScene, `${generatedScene}.meta`, generatedPrefab, `${generatedPrefab}.meta`]) {
    removePath(path);
  }
  mkdirSync(dirname(generatedAsmdef), { recursive: true });
  writeFileSync(generatedAsmdef, asmdef, "utf8");
  writeFileSync(generatedTest, testSource, "utf8");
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
  const request = (method, params, timeoutMs = 120000) => {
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
    clientInfo: { name: "mano-headless-mcp-smoke", version: "0.1.0" },
  });
  assert(init && init.serverInfo && init.serverInfo.name === "mano-unity", "MCP initialize identifies mano-unity");
  send({ jsonrpc: "2.0", method: "notifications/initialized" });

  const meta = { project: projectName, agentId: "mcp-headless-smoke" };
  const callTool = async (name, args, timeoutMs = 300000, recordStep = true) => {
    const response = await request("tools/call", { name, arguments: args ?? {}, _meta: meta }, timeoutMs);
    const texts = (response.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "");
    const text = texts.join("\n");
    let parsed = null;
    for (const block of texts) {
      const parsedBlocks = jsonStrings(block);
      if (parsedBlocks.length) parsed = parsedBlocks[0];
    }
    const isError = response.isError === true;
    if (recordStep) steps.push({ tool: name, isError, resultBytes: text.length, preview: text.slice(0, 240) });
    if (isError) throw new Error(`${name} returned an MCP tool error: ${text}`);
    const images = (response.content ?? [])
      .filter((block) => block.type === "image")
      .map((block) => ({ mimeType: block.mimeType, data: block.data }));
    return { text, parsed, images };
  };

  const toolList = await request("tools/list", {});
  const exposed = new Set((toolList.tools ?? []).map((tool) => tool.name));
  const upstreamExposed = [...exposed].filter((name) => name.startsWith("unity_"));
  const manoExposed = [...exposed].filter((name) => name.startsWith("mano_"));
  assert(
    upstreamExposed.length === 80 && manoExposed.length === 12 && exposed.size === 92,
    `MCP tools/list exposes 80 pinned upstream tools + 12 additive Mano tools (got ${upstreamExposed.length}+${manoExposed.length})`,
  );
  for (const name of ["mano_project", "mano_worker", "mano_resources", "mano_daemon", "mano_capabilities", "mano_compile", "mano_preview_scene", "mano_preview_ui", "mano_preview_runtime"]) {
    assert(exposed.has(name), `MCP tools/list includes ${name}`);
  }
  const callUnity = async (name, args, timeoutMs = 300000) =>
    exposed.has(name)
      ? callTool(name, args, timeoutMs)
      : callTool("unity_advanced_tool", { tool: name, params: args }, timeoutMs);

  // Scene and prefab editing over the MCP stdio frontend, with automatic
  // headless worker startup via the supervisor.
  await callUnity("unity_scene_new", { discardUnsavedChanges: true });
  await callUnity("unity_scene_save", { path: "Assets/ManoMcpHeadlessScene.unity", overwrite: true });
  await callUnity("unity_gameobject_create", { name: "McpHeadlessCube", primitiveType: "Cube", position: { x: 1, y: 2, z: 3 } });
  await callUnity("unity_asset_create_prefab", { gameObjectPath: "McpHeadlessCube", savePath: "Assets/ManoMcpHeadlessPrefab.prefab" });
  await callUnity("unity_asset_instantiate_prefab", { prefabPath: "Assets/ManoMcpHeadlessPrefab.prefab", name: "McpHeadlessInstance", position: { x: 4, y: 0, z: 0 } });
  const hierarchy = await callUnity("unity_scene_hierarchy", {});
  assert(hierarchy.text.includes("McpHeadlessCube"), "MCP headless scene edit created McpHeadlessCube");
  assert(hierarchy.text.includes("McpHeadlessInstance"), "MCP headless prefab instantiate created McpHeadlessInstance");
  assert(existsSync(generatedPrefab), "MCP headless prefab asset exists on disk");
  await callUnity("unity_scene_save", { path: "Assets/ManoMcpHeadlessScene.unity", overwrite: true });

  // Native scene preview tool: actual PNG frames at multiple viewport sizes.
  const camBefore = await callUnity("unity_component_get_properties", {
    gameObjectPath: "Main Camera",
    componentType: "Camera",
  });
  const sceneHashBefore = createHash("sha256").update(readFileSync(generatedScene)).digest("hex");
  const previews = [];
  for (const [label, expectedWidth, expectedHeight] of [
    ["720p", 1280, 720],
    ["1920x1080", 1920, 1080],
    ["2560x1440", 2560, 1440],
    ["4k", 3840, 2160],
    ["ultrawide", 3440, 1440],
  ]) {
    const capture = await callTool("mano_preview_scene", { project: projectName, size: label });
    assert(capture.images.length === 1, `mano_preview_scene(${label}) returned one image block`);
    const image = capture.images[0];
    assert(image.mimeType === "image/png", `mano_preview_scene(${label}) image MIME is image/png`);
    const raw = image.data.replace(/^data:image\/png;base64,/, "");
    const png = Buffer.from(raw, "base64");
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    assert(
      png.length > 24 && png.subarray(0, 8).equals(signature) && width === expectedWidth && height === expectedHeight,
      `mano_preview_scene(${label}) PNG signature and IHDR match ${expectedWidth}x${expectedHeight} (got ${width}x${height})`,
    );
    assert(
      capture.text.includes("manoPreview") && capture.text.includes("scene-camera-capture") && capture.text.includes('"runtimeFrame":false'),
      `mano_preview_scene(${label}) labels provenance and non-runtime capture`,
    );
    previews.push({ requested: label, width, height, imageBytes: png.length });
  }
  const camAfter = await callUnity("unity_component_get_properties", {
    gameObjectPath: "Main Camera",
    componentType: "Camera",
  });
  assert(camBefore.text === camAfter.text, "scene previews restored Camera state");
  const sceneHashAfter = createHash("sha256").update(readFileSync(generatedScene)).digest("hex");
  assert(sceneHashBefore === sceneHashAfter, "scene previews left the saved scene asset unchanged");

  // Deterministic pixel assertion: configure the camera to a solid pure-green
  // background with all layers culled, capture, decode the PNG and inspect
  // corner/center pixels. Restore the exact serialized camera values afterward.
  const cameraProperties = findKey(camBefore.parsed, "properties") ?? [];
  const cameraProperty = (name) => cameraProperties.find((entry) => entry && entry.name === name);
  const clearFlags = cameraProperty("m_ClearFlags");
  const backgroundColor = cameraProperty("m_BackGroundColor");
  const cullingMask = cameraProperty("m_CullingMask");
  assert(
    Boolean(clearFlags?.enumValue !== undefined && backgroundColor?.value && cullingMask?.value !== undefined),
    "Camera exposes serialized clear flags, background color and culling mask",
  );
  const setCameraProperty = async (propertyName, value) => {
    const result = await callUnity("unity_component_set_property", {
      gameObjectPath: "Main Camera",
      componentType: "Camera",
      propertyName,
      value,
    });
    if (result.parsed?.error || /"error"\s*:/.test(result.text)) {
      throw new Error(`failed to set camera property ${propertyName}: ${result.text.slice(0, 500)}`);
    }
  };
  await setCameraProperty("m_ClearFlags", { enumValue: 2 });
  await setCameraProperty("m_BackGroundColor", { r: 0, g: 1, b: 0, a: 1 });
  await setCameraProperty("m_CullingMask", 0);
  const colorCapture = await callTool("mano_preview_scene", { project: projectName, size: "160x90" });
  assert(colorCapture.images.length === 1, "solid-green camera capture returned one image block");
  const colorPng = decodePng(Buffer.from(colorCapture.images[0].data.replace(/^data:image\/png;base64,/, ""), "base64"));
  const cornerPixel = colorPng.pixel(4, 4);
  const centerPixel = colorPng.pixel(80, 45);
  const colorProbe = { width: colorPng.width, height: colorPng.height, cornerPixel, centerPixel };
  const isPureGreen = (pixel) => pixel[0] <= 2 && pixel[1] >= 253 && pixel[2] <= 2;
  assert(
    colorPng.width === 160 && colorPng.height === 90 && isPureGreen(cornerPixel) && isPureGreen(centerPixel),
    `solid-green camera background decoded as expected pixels (got corner ${cornerPixel.join(",")}, center ${centerPixel.join(",")})`,
  );
  await setCameraProperty("m_ClearFlags", { enumValue: clearFlags.enumValue });
  await setCameraProperty("m_BackGroundColor", backgroundColor.value);
  await setCameraProperty("m_CullingMask", cullingMask.value);
  const camRestored = await callUnity("unity_component_get_properties", {
    gameObjectPath: "Main Camera",
    componentType: "Camera",
  });
  assert(camRestored.text === camBefore.text, "camera state restored after solid-color preview setup");
  const sceneHashAfterColor = createHash("sha256").update(readFileSync(generatedScene)).digest("hex");
  assert(sceneHashAfterColor === sceneHashBefore, "color preview setup left the saved scene asset unchanged");
  // The camera test setup leaves the scene dirty. Unity's Test Runner would call
  // SaveCurrentModifiedScenesIfUserWantsTo and block on a batch-mode dialog, so
  // the plugin must refuse early with a structured error instead of hanging.
  const dirtyGuardResponse = await request(
    "tools/call",
    {
      name: "unity_advanced_tool",
      arguments: { tool: "unity_testing_run_tests", params: { mode: "EditMode", filter: "McpHeadlessTest" } },
      _meta: meta,
    },
    60000,
  );
  const dirtyGuardText = (dirtyGuardResponse.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
  assert(
    dirtyGuardText.includes("scene_dirty") && dirtyGuardText.includes("dirtyScenes") && dirtyGuardText.includes("ManoMcpHeadlessScene"),
    `dirty-scene test run is refused early with scene_dirty (got ${dirtyGuardText.slice(0, 600)})`,
  );
  const sceneDirtyGuard = {
    isError: dirtyGuardResponse.isError === true,
    code: "scene_dirty",
    responseBytes: dirtyGuardText.length,
  };
  // Clear the dirty flag before the real test job.
  await callUnity("unity_scene_save", { path: "Assets/ManoMcpHeadlessScene.unity", overwrite: true });

  // 50 warmed captures with a bounded worker RSS delta (5 warm-up calls first).
  for (let i = 0; i < 5; i++) {
    const warm = await callTool("mano_preview_scene", { project: projectName, size: "320x180" }, 300000, false);
    if (warm.images.length !== 1) throw new Error(`warm-up capture ${i + 1} returned no image block`);
  }
  const resourcesBefore = await callTool("mano_resources", { project: projectName });
  let warmedCaptures = 0;
  for (let i = 0; i < 50; i++) {
    const warm = await callTool("mano_preview_scene", { project: projectName, size: "320x180" }, 300000, false);
    if (warm.images.length === 1) warmedCaptures++;
  }
  assert(warmedCaptures === 50, "50 warmed native captures each returned one image block");
  const resourcesAfter = await callTool("mano_resources", { project: projectName });
  const rssBefore = Number(findKey(resourcesBefore.parsed, "totalRssBytes") ?? NaN);
  const rssAfter = Number(findKey(resourcesAfter.parsed, "totalRssBytes") ?? NaN);
  const rssDeltaBytes = rssAfter - rssBefore;
  assert(
    Number.isFinite(rssBefore) && Number.isFinite(rssAfter) && rssDeltaBytes < 96 * 1024 * 1024,
    `warmed captures keep worker RSS growth bounded (${rssBefore} -> ${rssAfter}, delta ${rssDeltaBytes})`,
  );

  let approximateRejected = false;
  try {
    await callTool("mano_preview_scene", { project: projectName, size: "720p", approximateOverlay: true });
  } catch {
    approximateRejected = true;
  }
  assert(approximateRejected, "approximateOverlay preview is rejected rather than silently faked");

  // Run an EditMode test through the same MCP stdio session and _meta.project.
  const run = await callUnity("unity_testing_run_tests", { mode: "EditMode", filter: "McpHeadlessTest" });
  let runJson = run.parsed;
  let jobId = findKey(runJson, "jobId");
  if (!jobId) {
    const regex = /"jobId"\s*:\s*"([^"]+)"/.exec(run.text);
    if (regex) jobId = regex[1];
  }
  if (!jobId) throw new Error(`testing_run_tests did not return a jobId: ${run.text.slice(0, 1000)}`);
  let job = null;
  for (let attempt = 0; attempt < 30; attempt++) {
    const get = await callUnity("unity_testing_get_job", { jobId, includeDetails: true, waitTimeout: 60 });
    job = get.parsed;
    const status = String(findKey(job, "status") ?? "");
    if (["succeeded", "failed", "error", "cancelled", "canceled", "timedout"].includes(status.toLowerCase())) break;
    await sleep(1000);
  }
  const status = String(findKey(job, "status") ?? "").toLowerCase();
  assert(status === "succeeded", `MCP headless EditMode test status succeeded (got ${status})`);
  const passed = Number(findKey(job, "passed") ?? 0);
  const failed = Number(findKey(job, "failed") ?? 0);
  assert(passed >= 1 && failed === 0, "MCP headless EditMode test passed with zero failures");
  assert(existsSync(generatedTest), "generated test source exists");

  // Additive Mano management tools over the same MCP session.
  const projectList = await callTool("mano_project", { action: "list" });
  assert(projectList.text.includes(projectName), "mano_project list returns the registered fixture project");
  const workerStatus = await callTool("mano_worker", { action: "status", project: projectName });
  assert(workerStatus.text.includes('"READY"'), "mano_worker status reports READY");
  const resources = await callTool("mano_resources", { project: projectName });
  assert(resources.text.includes("processTree") && resources.text.includes("totalRssBytes"), "mano_resources returns the owned worker process tree and RSS");
  const daemonStatus = await callTool("mano_daemon", { action: "status" });
  assert(daemonStatus.text.includes("workerCount") && daemonStatus.text.includes("maxWorkers"), "mano_daemon status returns supervisor configuration");
  const capabilities = await callTool("mano_capabilities", { project: projectName });
  const capSummary = capabilities.parsed?.matrixSummary ?? {};
  const capVerified = Number(capSummary.verified ?? 0);
  const capBlocked = Number(capSummary.blocked ?? 0);
  assert(capVerified >= 115 && capBlocked >= 1, "mano_capabilities reports the embedded verified/blocked matrix counts");
  const compile = await callTool("mano_compile", { project: projectName, wait: true });
  assert(compile.text.includes('"phase":"compiled"'), "mano_compile reports compiled state");
  const fileProject = await callTool("mano_project", { action: "refresh", id: projectName });
  assert(fileProject.text.includes(projectName), "mano_project refresh returns the project record");

  // MCP resources routed through `_meta.project`: create a unique project
  // context Markdown file, then list/read it without any GUI editor or prior
  // unity_select_instance. The file is removed again before the rest of the run.
  contextProbeDir = join(projectPath, "Assets", "MCP", "Context");
  contextProbeDirExisted = existsSync(contextProbeDir);
  mkdirSync(contextProbeDir, { recursive: true });
  const resourceCategory = `ManoResourceProbe${process.pid}${Date.now()}`;
  contextProbeFile = join(contextProbeDir, `${resourceCategory}.md`);
  const resourceMarker = `Mano project resource routing marker ${Date.now()}`;
  writeFileSync(contextProbeFile, `# ${resourceCategory}\n\n${resourceMarker}\n`, "utf8");
  const resourceMeta = { project: projectName, agentId: "resource-routing-smoke" };
  const resourceList = await request("resources/list", { _meta: resourceMeta }, 60000);
  const resourceUris = (resourceList.resources ?? []).map((resource) => resource.uri);
  assert(
    resourceUris.includes(`unity-context://${resourceCategory}`),
    `resources/list with _meta.project returned the project context category ${resourceCategory}`,
  );
  const resourceRead = await request(
    "resources/read",
    { uri: `unity-context://${resourceCategory}`, _meta: resourceMeta },
    60000,
  );
  const resourceText = (resourceRead.contents ?? []).map((content) => content.text ?? "").join("\n");
  assert(resourceText.includes(resourceMarker), "resources/read with _meta.project returned the Markdown context content");
  rmSync(contextProbeFile, { force: true });
  rmSync(`${contextProbeFile}.meta`, { force: true });
  contextProbeFile = null;

  // No-GPU mode: switch the same project to a batch-cpu (-nographics) worker and
  // verify capture routes fail with a structured gpu_required result instead of
  // rendering a bogus image or hanging.
  await callUnity("unity_scene_save", { path: "Assets/ManoMcpHeadlessScene.unity", overwrite: true });
  const noGpuSwitch = await callTool("mano_worker", { action: "switch", project: projectName, mode: "batch-cpu" }, 300000);
  assert(noGpuSwitch.text.length > 0, "mano_worker switch to batch-cpu returned a result");
  const noGpuStatus = await callTool("mano_worker", { action: "status", project: projectName });
  assert(noGpuStatus.text.includes('"mode":"batch-cpu"'), "mano_worker status reports batch-cpu after switch");
  let previewGpuError = null;
  try {
    await callTool("mano_preview_scene", { project: projectName, size: "320x180" });
  } catch (error) {
    previewGpuError = String(error?.message ?? error);
  }
  assert(
    previewGpuError?.includes("gpu_required") && previewGpuError.includes("batch-gpu") && previewGpuError.includes("graphics/game-capture"),
    `mano_preview_scene returns structured gpu_required on batch-cpu (got ${previewGpuError?.slice(0, 500)})`,
  );
  let genericGpuError = null;
  try {
    await callTool("unity_graphics_game_capture", { width: 160, height: 90 });
  } catch (error) {
    genericGpuError = String(error?.message ?? error);
  }
  assert(
    genericGpuError?.includes("gpu_required"),
    `unity_graphics_game_capture returns structured gpu_required on batch-cpu (got ${genericGpuError?.slice(0, 500)})`,
  );
  let runtimeGpuError = null;
  try {
    await callTool("mano_preview_runtime", { project: projectName, size: "320x180", settleMs: 0 });
  } catch (error) {
    runtimeGpuError = String(error?.message ?? error);
  }
  assert(
    runtimeGpuError?.includes("gpu_required") && runtimeGpuError.includes("batch-gpu") && runtimeGpuError.includes("playModeRestored"),
    `mano_preview_runtime returns structured gpu_required with restored Play Mode state on batch-cpu (got ${runtimeGpuError?.slice(0, 500)})`,
  );
  const noGpuState = await callUnity("unity_editor_state", {});
  assert(findKey(noGpuState.parsed, "isPlaying") === false, "batch-cpu runtime preview leaves editor state isPlaying=false");
  const noGpuEvidence = {
    mode: "batch-cpu",
    previewGpuError: previewGpuError?.slice(0, 1000) ?? null,
    genericCaptureGpuError: genericGpuError?.slice(0, 1000) ?? null,
    runtimeGpuError: runtimeGpuError?.slice(0, 1000) ?? null,
    stateAfterRuntimeGpu: { isPlaying: false },
  };

  report = {
    schemaVersion: 1,
    component: "headless-mcp-smoke",
    status: "pass",
    transport: "MCP stdio JSON-RPC via tools/call _meta.project (no interactive Unity Editor)",
    project: projectName,
    projectPath: ".work/phase5-upm-fixture",
    environment: { os: "Windows 11 x64", unity: "6000.6.0f1", workerMode: "batch-gpu then batch-cpu final phase", runtime: "manou.exe release", supervisor: "isolated headlessmcp daemon" },
    steps,
    assertions,
    scenePreviews: previews,
    colorProbe,
    sceneDirtyGuard,
    warmedCaptures,
    workerRssDeltaBytes: { before: rssBefore, after: rssAfter, deltaBytes: rssDeltaBytes },
    resourceRouting: { listContainedCategory: true, readReturnedMarker: true, readTextBytes: resourceText.length },
    noGpuEvidence,
    testJob: { jobId, status, summary: findKey(job, "summary") ?? null, tests: findKey(job, "tests") ?? null },
  };
  console.log(`Headless MCP smoke passed: ${assertions.length} assertions, test job ${jobId} ${status}`);
} catch (error) {
  failure = error;
  process.exitCode = 1;
  console.error(error?.stack ?? String(error));
} finally {
  if (contextProbeFile) rmSync(contextProbeFile, { force: true });
  if (contextProbeDir && !contextProbeDirExisted) rmSync(contextProbeDir, { recursive: true, force: true });
  try {
    if (child) {
      child.stdin.end();
      await Promise.race([new Promise((resolveExit) => child.once("exit", resolveExit)), sleep(3000)]);
      if (child.exitCode === null) child.kill();
    }
  } catch { /* ignore */ }
  // Close the worker cleanly with the normal supervisor path. The scene was
  // saved with an explicit path above, so discard-unsaved can drain safely.
  const stop = spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  if (stop.status !== 0) {
    console.error(`warning: daemon stop failed: ${(stop.stdout ?? "") + (stop.stderr ?? "")}`);
  }
  if (!report) {
    report = {
      schemaVersion: 1,
      component: "headless-mcp-smoke",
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
