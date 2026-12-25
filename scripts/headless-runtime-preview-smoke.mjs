#!/usr/bin/env node
// Headless MCP smoke for mano_preview_runtime: writes a tiny runtime script,
// builds a camera scene, verifies the edit-time frame is black, enters Play Mode
// through the MCP tool, verifies the captured runtime frame is magenta (set by
// the running script), confirms Play Mode is stopped and the scene bytes are
// unchanged. Also checks interactive-mode rejection.
//
// Usage: node scripts/headless-runtime-preview-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, dirname, basename } from "node:path";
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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-runtime-state")));
const instance = arg("--instance", "headlessruntime");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-runtime-preview-smoke.json")));
const runtimeDir = join(projectPath, "Assets", "ManoRuntimePreviewFixture");
const tickerPath = join(runtimeDir, "ManoRuntimePreviewTicker.cs");
const generatedScene = join(projectPath, "Assets", "ManoRuntimePreviewScene.unity");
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
    colorCount(predicate, step = 2) {
      let count = 0;
      for (let y = 0; y < height; y += step) {
        for (let x = 0; x < width; x += step) {
          if (predicate(this.pixel(x, y))) count++;
        }
      }
      return count;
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
function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

const tickerSource = `using UnityEngine;

public class ManoRuntimePreviewTicker : MonoBehaviour
{
    private void Start()
    {
        Camera camera = Camera.main;
        if (camera != null)
        {
            camera.clearFlags = CameraClearFlags.SolidColor;
            camera.backgroundColor = new Color(1f, 0f, 1f, 1f);
        }
    }
}
`;

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  removePath(stateDir);
  mkdirSync(stateDir, { recursive: true });
  removePath(runtimeDir);
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(tickerPath, tickerSource, "utf8");
  removePath(generatedScene);
  removePath(`${generatedScene}.meta`);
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
  const request = (method, params, timeoutMs = 300000) => {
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
    clientInfo: { name: "mano-runtime-preview-smoke", version: "0.1.0" },
  });
  assert(init && init.serverInfo && init.serverInfo.name === "mano-unity", "MCP initialize identifies mano-unity");
  send({ jsonrpc: "2.0", method: "notifications/initialized" });

  const meta = { project: projectName, agentId: "runtime-preview-smoke" };
  const callToolRaw = async (name, args, timeoutMs = 300000) => {
    const response = await request("tools/call", { name, arguments: args ?? {}, _meta: meta }, timeoutMs);
    const texts = (response.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "");
    const images = (response.content ?? [])
      .filter((block) => block.type === "image")
      .map((block) => ({ mimeType: block.mimeType, data: block.data }));
    const isError = response.isError === true;
    let parsed = null;
    for (const text of texts) {
      try {
        const candidate = JSON.parse(text);
        if (candidate && typeof candidate === "object") parsed = candidate;
      } catch {
        // context summaries and other non-JSON text blocks are expected
      }
    }
    steps.push({ tool: name, isError, resultBytes: texts.join("\n").length, images: images.length });
    return { texts, text: texts.join("\n"), images, isError, parsed };
  };
  const callTool = async (name, args, timeoutMs = 300000) => {
    const result = await callToolRaw(name, args, timeoutMs);
    if (result.isError) throw new Error(`${name} returned an MCP tool error: ${result.text}`);
    return result;
  };
  const toolList = await request("tools/list", {});
  const exposed = new Set((toolList.tools ?? []).map((tool) => tool.name));
  assert(
    [...exposed].filter((name) => name.startsWith("unity_")).length === 80 &&
      [...exposed].filter((name) => name.startsWith("mano_")).length === 12 &&
      exposed.size === 92,
    "MCP tools/list exposes 80 upstream tools plus 12 additive Mano tools",
  );
  assert(exposed.has("mano_preview_runtime"), "mano_preview_runtime is exposed in tools/list");
  const callUnity = async (name, args, timeoutMs = 300000) =>
    exposed.has(name) ? callTool(name, args, timeoutMs) : callTool("unity_advanced_tool", { tool: name, params: args }, timeoutMs);

  await callUnity("unity_scene_new", { discardUnsavedChanges: true });
  const setupCode = `
foreach (var existingCamera in UnityEngine.Object.FindObjectsByType<UnityEngine.Camera>(UnityEngine.FindObjectsSortMode.None))
{
    UnityEngine.Object.DestroyImmediate(existingCamera.gameObject);
}
var cameraObject = new GameObject("Runtime Preview Camera");
cameraObject.tag = "MainCamera";
var previewCamera = cameraObject.AddComponent<UnityEngine.Camera>();
previewCamera.clearFlags = UnityEngine.CameraClearFlags.SolidColor;
previewCamera.backgroundColor = new UnityEngine.Color(0f, 0f, 0f, 1f);
cameraObject.transform.position = new UnityEngine.Vector3(0f, 0f, -5f);
var tickerObject = new GameObject("Runtime Preview Ticker");
var tickerType = System.Type.GetType("ManoRuntimePreviewTicker, Assembly-CSharp");
if (tickerType == null) return new { success = false, error = "ManoRuntimePreviewTicker type was not loaded from Assembly-CSharp" };
tickerObject.AddComponent(tickerType);
return new { success = true, camera = cameraObject.name, ticker = tickerType.FullName };
`;
  const setup = await callUnity("unity_execute_code", { code: setupCode }, 300000);
  assert(setup.text.includes('"success":true') && setup.text.includes("ManoRuntimePreviewTicker"), "runtime ticker script and preview camera were created");
  await callUnity("unity_scene_save", { path: "Assets/ManoRuntimePreviewScene.unity", overwrite: true });
  const sceneHashBefore = sha256(generatedScene);

  const baseline = await callTool("mano_preview_scene", { project: projectName, size: "320x180" }, 300000);
  assert(baseline.images.length === 1 && baseline.images[0].mimeType === "image/png", "edit-time scene preview returned one PNG");
  const baselinePng = decodePng(Buffer.from(baseline.images[0].data, "base64"));
  const baselineCorner = baselinePng.pixel(2, 2);
  assert(
    baselineCorner[0] < 20 && baselineCorner[1] < 20 && baselineCorner[2] < 20,
    `edit-time camera background is black before Play Mode (got ${baselineCorner.join(",")})`,
  );

  const runtime = await callTool("mano_preview_runtime", { project: projectName, size: "320x180", settleMs: 1500 }, 900000);
  assert(runtime.images.length === 1 && runtime.images[0].mimeType === "image/png", "runtime preview returned one PNG");
  const runtimePng = decodePng(Buffer.from(runtime.images[0].data, "base64"));
  assert(runtimePng.width === 320 && runtimePng.height === 180, "runtime PNG has the requested 320x180 dimensions");
  const runtimeCorner = runtimePng.pixel(2, 2);
  const runtimeCenter = runtimePng.pixel(160, 90);
  const magentaPixels = runtimePng.colorCount(
    (pixel) => pixel[0] > 200 && pixel[1] < 60 && pixel[2] > 200,
  );
  assert(
    runtimeCorner[0] > 200 && runtimeCorner[1] < 60 && runtimeCorner[2] > 200,
    `runtime frame corner is magenta from the Play Mode Start() script (got ${runtimeCorner.join(",")})`,
  );
  assert(
    runtimeCenter[0] > 200 && runtimeCenter[1] < 60 && runtimeCenter[2] > 200 && magentaPixels > 1000,
    "runtime frame is predominantly magenta as changed by the running script",
  );
  let runtimeMetadata = null;
  for (const text of runtime.texts) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && parsed.manoPreview && parsed.manoPreview.kind === "runtime-camera-capture") runtimeMetadata = parsed.manoPreview;
    } catch {
      // ignore context summaries
    }
  }
  assert(Boolean(runtimeMetadata), "runtime preview includes manoPreview metadata");
  assert(
    runtimeMetadata.runtimeFrame === true &&
      runtimeMetadata.playMode === true &&
      runtimeMetadata.enteredPlayMode === true &&
      runtimeMetadata.stoppedPlayModeByTool === true &&
      runtimeMetadata.preExistingPlayMode === false &&
      runtimeMetadata.stateRestored === true &&
      runtimeMetadata.interactive === false &&
      runtimeMetadata.composedGameView === false,
    "runtime metadata distinguishes a Play Mode capture and restored state",
  );
  assert(
    runtimeMetadata.project === projectName &&
      runtimeMetadata.requestedSize === "320x180" &&
      runtimeMetadata.captureMethod === "Camera.Render offscreen",
    "runtime metadata identifies project, requested size and capture method",
  );
  assert(sha256(generatedScene) === sceneHashBefore, "runtime preview did not change the saved scene bytes");

  const stateAfter = await callUnity("unity_editor_state", {});
  const isPlayingAfter = findKey(stateAfter.parsed, "isPlaying");
  assert(isPlayingAfter === false, "worker editor state is not playing after runtime preview");

  const interactive = await callToolRaw("mano_preview_runtime", { project: projectName, interactive: true }, 120000);
  assert(interactive.isError === true, "interactive runtime preview is rejected");
  assert(interactive.text.includes("mode_required") && interactive.text.includes("interactive_player"), "interactive rejection is structured as mode_required");
  const stateAfterInteractive = await callUnity("unity_editor_state", {});
  assert(findKey(stateAfterInteractive.parsed, "isPlaying") === false, "interactive rejection did not start Play Mode");

  // CLI runtime preview shares the same worker and must reach the same result.
  const cliOutDir = join(stateDir, "cli-runtime-previews");
  removePath(cliOutDir);
  const cliStdout = runCli(
    ["preview", "runtime", "--project", projectName, "--size", "320x180", "--settle-ms", "1500", "--out", cliOutDir, "--json"],
    600000,
  );
  let cliResult = null;
  for (const line of cliStdout.split(/\r?\n/).reverse()) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && parsed.kind === "runtime-preview") {
        cliResult = parsed;
        break;
      }
    } catch {
      // ignore non-JSON diagnostics
    }
  }
  assert(Boolean(cliResult) && cliResult.success === true, "CLI preview runtime returned a successful runtime-preview JSON result");
  assert(
    cliResult.metadata &&
      cliResult.metadata.runtimeFrame === true &&
      cliResult.metadata.composedGameView === false &&
      cliResult.metadata.enteredPlayMode === true &&
      cliResult.metadata.stoppedPlayModeByTool === true &&
      cliResult.metadata.stateRestored === true &&
      cliResult.metadata.interactive === false,
    "CLI runtime metadata distinguishes Play Mode capture and restored state",
  );
  assert(
    Array.isArray(cliResult.images) &&
      cliResult.images.length === 1 &&
      cliResult.images[0].width === 320 &&
      cliResult.images[0].height === 180 &&
      existsSync(cliResult.images[0].path),
    "CLI preview runtime saved one PNG with the requested dimensions",
  );
  const cliPng = decodePng(readFileSync(cliResult.images[0].path));
  const cliCorner = cliPng.pixel(2, 2);
  assert(
    cliCorner[0] > 200 && cliCorner[1] < 60 && cliCorner[2] > 200,
    `CLI runtime frame corner is magenta from the Play Mode Start() script (got ${cliCorner.join(",")})`,
  );
  const cliStateAfter = await callUnity("unity_editor_state", {});
  assert(findKey(cliStateAfter.parsed, "isPlaying") === false, "worker is not playing after CLI runtime preview");

  const cliInteractive = spawnSync(
    exe,
    ["preview", "runtime", "--project", projectName, "--size", "320x180", "--interactive", "--json"],
    { env, encoding: "utf8", timeout: 120000 },
  );
  const cliInteractiveText = `${cliInteractive.stdout ?? ""}${cliInteractive.stderr ?? ""}`;
  assert(cliInteractive.status === 4, `CLI interactive runtime request exits 4 (got ${cliInteractive.status})`);
  assert(cliInteractiveText.toLowerCase().includes("interactive"), "CLI interactive runtime rejection mentions interactive player control");
  const stateAfterCliInteractive = await callUnity("unity_editor_state", {});
  assert(findKey(stateAfterCliInteractive.parsed, "isPlaying") === false, "CLI interactive rejection did not start Play Mode");

  // Pre-existing Play Mode must be left running: the tool captures without an
  // exit transition and reports preExistingPlayMode=true.
  await callToolRaw("unity_play_mode", { action: "play" }, 120000);
  const waitForPlaying = async (expected, timeoutMs = 90000) => {
    const started = Date.now();
    let last = "no state yet";
    while (Date.now() - started < timeoutMs) {
      try {
        const state = await callUnity("unity_editor_state", {}, 60000);
        const playing = findKey(state.parsed, "isPlaying");
        const compiling = findKey(state.parsed, "isCompiling");
        last = `isPlaying=${playing}, isCompiling=${compiling}`;
        if (playing === expected && compiling !== true) return state.parsed;
      } catch (error) {
        last = String(error?.message ?? error);
      }
      await sleep(300);
    }
    throw new Error(`timed out waiting for isPlaying=${expected}: ${last}`);
  };
  await waitForPlaying(true);
  const preexisting = await callTool("mano_preview_runtime", { project: projectName, size: "320x180", settleMs: 500 }, 900000);
  assert(preexisting.images.length === 1, "pre-existing Play Mode runtime preview returned one PNG");
  let preexistingMetadata = null;
  for (const text of preexisting.texts) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && parsed.manoPreview && parsed.manoPreview.kind === "runtime-camera-capture") preexistingMetadata = parsed.manoPreview;
    } catch {
      // ignore non-JSON context
    }
  }
  assert(
    preexistingMetadata &&
      preexistingMetadata.preExistingPlayMode === true &&
      preexistingMetadata.enteredPlayMode === false &&
      preexistingMetadata.stoppedPlayModeByTool === false &&
      preexistingMetadata.stateRestored === true,
    "pre-existing Play Mode is preserved and labeled by the runtime preview tool",
  );
  const preexistingPng = decodePng(Buffer.from(preexisting.images[0].data, "base64"));
  const preexistingCorner = preexistingPng.pixel(2, 2);
  assert(
    preexistingCorner[0] > 200 && preexistingCorner[1] < 60 && preexistingCorner[2] > 200,
    `pre-existing Play Mode capture still sees the runtime-changed magenta background (got ${preexistingCorner.join(",")})`,
  );
  const stateWhileStillPlaying = await waitForPlaying(true, 10000);
  assert(stateWhileStillPlaying, "worker remains in Play Mode after pre-existing runtime preview");
  await callToolRaw("unity_play_mode", { action: "stop" }, 120000);
  await waitForPlaying(false);
  const stateAfterManualStop = await callUnity("unity_editor_state", {});
  assert(findKey(stateAfterManualStop.parsed, "isPlaying") === false, "manual Play Mode stop after pre-existing capture completed");

  // A failed runtime camera capture must still stop Play Mode that the tool
  // entered and must not return image data for the failed capture.
  const captureFailure = await callToolRaw(
    "mano_preview_runtime",
    { project: projectName, size: "320x180", camera: "NoSuchCameraForSmoke", settleMs: 0 },
    900000,
  );
  assert(captureFailure.isError === true && captureFailure.images.length === 0, "missing-camera runtime capture is a structured error without image data");
  assert(captureFailure.text.includes("runtime_capture_failed") || captureFailure.text.includes("Camera capture during Play Mode failed"), "missing-camera runtime error explains the capture failure");
  const stateAfterCaptureFailure = await waitForPlaying(false);
  assert(stateAfterCaptureFailure, "Play Mode is restored to stopped after a failed runtime capture");

  const sourcePreservation = {
    scene: "Assets/ManoRuntimePreviewScene.unity",
    sha256Before: sceneHashBefore,
    sha256After: sha256(generatedScene),
  };
  report = {
    schemaVersion: 1,
    phase: 6,
    component: "native-runtime-preview-smoke",
    status: "partial-pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      mode: "batch-gpu",
      pluginVersion: "2.42.0",
      protocolVersion: 3,
      frontend: "MCP stdio via manou.exe",
    },
    toolList: { total: 92, upstream: 80, additiveMano: 12, runtimePreviewExposed: true },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    baseline: {
      size: [baselinePng.width, baselinePng.height],
      cornerPixel: baselineCorner,
      note: "edit-time camera background was black",
    },
    runtime: {
      size: [runtimePng.width, runtimePng.height],
      cornerPixel: runtimeCorner,
      centerPixel: runtimeCenter,
      magentaSampledPixels: magentaPixels,
      metadata: runtimeMetadata,
      note: "Play Mode Start() changed Camera.main background from black to magenta; runtime capture saw the change",
    },
    stateAfter: { isPlaying: isPlayingAfter },
    interactiveRejection: {
      isError: interactive.isError,
      code: "mode_required",
      text: interactive.text,
      playModeStarted: false,
    },
    preExistingPlayMode: {
      metadata: preexistingMetadata,
      size: [preexistingPng.width, preexistingPng.height],
      cornerPixel: preexistingCorner,
      note: "tool captured while Play Mode was already active and left Play Mode running; the smoke then stopped it manually",
    },
    captureFailureCleanup: {
      isError: captureFailure.isError,
      imageCount: captureFailure.images.length,
      resultText: captureFailure.text,
      stateAfterIsPlaying: false,
    },
    cliRuntime: {
      command: "manou preview runtime --project <project> --size 320x180 --settle-ms 1500 --out <dir> --json",
      success: cliResult.success,
      kind: cliResult.kind,
      image: {
        width: cliResult.images[0].width,
        height: cliResult.images[0].height,
        mimeType: cliResult.images[0].mimeType,
        bytes: cliResult.images[0].bytes,
        cornerPixel: cliCorner,
      },
      metadata: cliResult.metadata,
      interactiveRejection: {
        exitCode: cliInteractive.status,
        textMentionsInteractive: cliInteractiveText.toLowerCase().includes("interactive"),
        playModeStarted: false,
      },
    },
    sourcePreservation,
    steps,
    knownLimitations: [
      "Runtime capture is an offscreen Camera.Render from Play Mode, not a composed Game View or engine-presented frame and not an interactive player capture.",
      "Project-only interactive Editor Play Mode input returns mode_required/interactive_player with no Play Mode transition; interactive windowed-player keyboard input is implemented and verified separately in docs/evidence/phase-6/player-input-smoke.json (D-047).",
      "Runtime preview does not save or modify the active scene; it restores the prior stopped state after a tool-entered Play Mode session.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Runtime preview smoke passed: ${assertions.length} assertions, runtime images ${runtime.images.length}`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 6,
    component: "native-runtime-preview-smoke",
    status: "failed",
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    error: String(error?.stack ?? error),
    logs: logs.stderr.slice(-4000),
    steps,
  };
  try {
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
  } catch {
    // best effort
  }
  console.error(String(error?.stack ?? error));
} finally {
  if (child) {
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
  // Best-effort stop: clear Play Mode before discarding the worker/scene state.
  spawnSync(exe, ["call", "unity_play_mode", "--project", projectName, "--args", '{"action":"stop"}', "--json"], {
    env,
    encoding: "utf8",
    timeout: 120000,
  });
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
}
if (failure) process.exitCode = 1;
