#!/usr/bin/env node
// Productized player-frame capture smoke: builds a player with the shipped
// Mano runtime capture helper (Unity package Runtime/ManoPlayerCapture.cs),
// runs `manou player capture`, and checks the composed frame and CLI JSON.
//
// Usage: node scripts/headless-player-capture-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, basename } from "node:path";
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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-player-capture-state")));
const instance = arg("--instance", "headlessplayercapture");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-player-capture-smoke.json")));
const workRoot = resolve(join(process.cwd(), "..", ".work"));
const sceneFile = join(projectPath, "Assets", "ManoHelperCaptureScene.unity");
const buildDir = join(workRoot, "helper-capture-build");
const buildExe = join(buildDir, "ManoHelperCapture.exe");
const outDir = join(workRoot, "helper-capture-out");
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "180000",
  UNITY_BRIDGE_TIMEOUT: "900000",
};

function checkCli(args, timeout = 300000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout });
  if (result.status !== 0) {
    throw new Error(`manou ${args.join(" ")} failed (${result.status}): ${`${result.stdout ?? ""}${result.stderr ?? ""}`.slice(-2500)}`);
  }
  return (result.stdout ?? "").trim();
}
function removePath(path) {
  rmSync(path, { recursive: true, force: true });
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
  if (!channels || bitDepth !== 8 || interlace !== 0) throw new Error(`unsupported PNG profile: bitDepth=${bitDepth} colorType=${colorType} interlace=${interlace}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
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

let report = null;
let failure = null;
let mcpChild = null;
const assertions = [];
const steps = [];
function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function callTool(name, args, timeout = 300000) {
  const argsPath = join(stateDir, `${name}-args.json`);
  writeFileSync(argsPath, JSON.stringify(args), "utf8");
  const text = checkCli(["call", name, "--project", projectName, "--args-file", argsPath, "--json"], timeout);
  const outer = JSON.parse(text.trim());
  steps.push({ tool: name, isError: outer.isError === true, resultBytes: JSON.stringify(outer.content ?? []).length });
  if (outer.isError) throw new Error(`${name} returned an error: ${JSON.stringify(outer.content)}`);
  return outer;
}
function toolData(outer) {
  const content = outer.content ?? [];
  const text = content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
  const parsed = JSON.parse(text);
  if (parsed && typeof parsed === "object" && parsed.data && typeof parsed.data === "object") return parsed.data;
  return parsed;
}

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  removePath(stateDir);
  mkdirSync(stateDir, { recursive: true });
  removePath(buildDir);
  mkdirSync(buildDir, { recursive: true });
  removePath(outDir);
  removePath(sceneFile);
  removePath(`${sceneFile}.meta`);
  checkCli(["project", "add", "--path", projectPath, "--json"]);
  checkCli(["worker", "start", "--project", projectName, "--mode", "batch-gpu", "--json"], 600000);
  checkCli(["compile", "--project", projectName, "--wait-ms", "180000", "--json"], 300000);

  callTool("unity_scene_new", { discardUnsavedChanges: true });
  const setupCode = `
foreach (var existingCamera in UnityEngine.Object.FindObjectsByType<UnityEngine.Camera>(UnityEngine.FindObjectsSortMode.None))
{
    UnityEngine.Object.DestroyImmediate(existingCamera.gameObject);
}
var cameraObject = new GameObject("Helper Capture Camera");
cameraObject.tag = "MainCamera";
var captureCamera = cameraObject.AddComponent<UnityEngine.Camera>();
captureCamera.clearFlags = UnityEngine.CameraClearFlags.SolidColor;
captureCamera.backgroundColor = new UnityEngine.Color(1f, 0f, 1f, 1f);
cameraObject.transform.position = new UnityEngine.Vector3(0f, 0f, -5f);
var canvasObject = new GameObject("Helper Capture Canvas");
var canvas = canvasObject.AddComponent<UnityEngine.Canvas>();
canvas.renderMode = UnityEngine.RenderMode.ScreenSpaceOverlay;
var imageObject = new GameObject("Helper Capture Image");
imageObject.transform.SetParent(canvasObject.transform, false);
var overlayImage = imageObject.AddComponent<UnityEngine.UI.Image>();
overlayImage.color = new UnityEngine.Color(0f, 0f, 1f, 1f);
var rect = overlayImage.rectTransform;
rect.anchorMin = new UnityEngine.Vector2(0.25f, 0.25f);
rect.anchorMax = new UnityEngine.Vector2(0.75f, 0.75f);
rect.offsetMin = UnityEngine.Vector2.zero;
rect.offsetMax = UnityEngine.Vector2.zero;
return new { success = true, camera = cameraObject.name };
`;
  const setupPayload = toolData(callTool("unity_execute_code", { code: setupCode }));
  const setup = setupPayload && setupPayload.result && typeof setupPayload.result === "object" ? setupPayload.result : setupPayload;
  assert(setup.success === true, "editor fixture scene created with a magenta camera and blue uGUI overlay");
  callTool("unity_scene_save", { path: "Assets/ManoHelperCaptureScene.unity", overwrite: true });
  assert(existsSync(sceneFile), "helper capture scene saved");

  const build = toolData(
    callTool(
      "unity_build",
      {
        target: "StandaloneWindows64",
        outputPath: buildExe.replace(/\\/g, "/"),
        scenes: ["Assets/ManoHelperCaptureScene.unity"],
        developmentBuild: false,
        managedCodeVariant: "Release",
      },
      1200000,
    ),
  );
  assert(build.success === true && build.result === "Succeeded" && build.totalErrors === 0, "player with the shipped Mano capture helper built successfully");
  assert(existsSync(buildExe), "capture player executable exists");

  const captureText = checkCli(
    ["player", "capture", "--exe", buildExe, "--out", outDir, "--width", "320", "--height", "180", "--frames", "2", "--timeout-ms", "60000", "--json"],
    300000,
  );
  let capture = null;
  for (const line of captureText.split(/\r?\n/).reverse()) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && parsed.kind === "player-frame-capture") {
        capture = parsed;
        break;
      }
    } catch {
      // ignore diagnostics
    }
  }
  assert(Boolean(capture) && capture.success === true, "manou player capture returned a success JSON summary");
  assert(capture.helper === "mano-runtime-capture" && capture.launch?.mode === "windowed" && capture.launch?.graphicsApi === "d3d11", "player capture identifies the shipped helper and windowed D3D11 launch");
  assert(capture.launch?.timedOut === false && capture.launch?.exitCode === 0, "player exited cleanly after the helper captured its frame");
  assert(existsSync(capture.image.path), "captured frame PNG exists");
  const png = decodePng(readFileSync(capture.image.path));
  assert(png.width === capture.image.width && png.height === capture.image.height, "CLI image dimensions match the actual PNG");
  const corner = png.pixel(2, 2);
  const center = png.pixel(Math.floor(png.width / 2), Math.floor(png.height / 2));
  assert(
    corner[0] > 200 && corner[1] < 60 && corner[2] > 200,
    `captured player frame corner is magenta (got ${corner.join(",")})`,
  );
  assert(
    center[0] < 60 && center[1] < 60 && center[2] > 200,
    `captured player frame center is blue from the scene uGUI overlay (got ${center.join(",")})`,
  );
  const magenta = png.colorCount((p) => p[0] > 200 && p[1] < 60 && p[2] > 200);
  const blue = png.colorCount((p) => p[0] < 60 && p[1] < 60 && p[2] > 200);
  assert(magenta > 1000 && blue > 1000, "captured frame contains both camera and overlay pixels");

  // The same helper-built player must be capturable through MCP using the
  // playerExe mode of mano_preview_runtime (no worker lease needed).
  mcpChild = spawn(exe, ["mcp", "serve"], { env, stdio: ["pipe", "pipe", "pipe"] });
  let mcpStderr = "";
  mcpChild.stderr.on("data", (chunk) => {
    mcpStderr = `${mcpStderr}${chunk.toString()}`.slice(-8000);
  });
  const mcpReader = createInterface({ input: mcpChild.stdout });
  const mcpPending = new Map();
  let mcpNextId = 1;
  mcpReader.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id === undefined || !mcpPending.has(message.id)) return;
    const entry = mcpPending.get(message.id);
    mcpPending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(`MCP error ${JSON.stringify(message.error)}`));
    else entry.resolve(message.result);
  });
  mcpChild.on("exit", (code) => {
    for (const [, entry] of mcpPending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`MCP process exited (${code}); stderr tail: ${mcpStderr.slice(-1000)}`));
    }
    mcpPending.clear();
  });
  const mcpRequest = (method, params, timeoutMs = 300000) => {
    const id = mcpNextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        mcpPending.delete(id);
        rejectRequest(new Error(`timed out waiting for MCP ${method}`));
      }, timeoutMs);
      mcpPending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer });
      mcpChild.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  };
  const mcpInit = await mcpRequest("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "mano-player-capture-smoke", version: "0.1.0" },
  });
  assert(mcpInit?.serverInfo?.name === "mano-unity", "MCP initialize identifies mano-unity for player capture");
  mcpChild.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const mcpCall = await mcpRequest(
    "tools/call",
    {
      name: "mano_preview_runtime",
      arguments: {
        project: projectName,
        playerExe: buildExe,
        size: "320x180",
        playerFrames: 2,
        playerTimeoutMs: 60000,
      },
    },
    300000,
  );
  assert(mcpCall.isError !== true, "MCP mano_preview_runtime player mode returned a non-error result");
  const mcpBlocks = mcpCall.content ?? [];
  const mcpImage = mcpBlocks.find((block) => block.type === "image");
  const mcpText = mcpBlocks
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
  let mcpPayload = null;
  try {
    mcpPayload = JSON.parse(mcpText);
  } catch {
    // assertion below reports the failure
  }
  const mcpMetadata = mcpPayload?.manoPreview;
  assert(Boolean(mcpImage) && mcpImage.mimeType === "image/png", "MCP player capture returned an image/png block");
  assert(
    mcpMetadata &&
      mcpMetadata.kind === "player-frame-capture" &&
      mcpMetadata.composedGameView === true &&
      mcpMetadata.runtimeFrame === true &&
      mcpMetadata.playerFrame === true &&
      mcpMetadata.interactive === false &&
      mcpMetadata.helper === "mano-runtime-capture" &&
      mcpMetadata.project === projectName &&
      mcpMetadata.requestedSize === "320x180" &&
      mcpMetadata.capturedSize === `${png.width}x${png.height}` &&
      mcpMetadata.playerExitCode === 0,
    "MCP player capture metadata distinguishes the composed player frame and helper",
  );
  const mcpPng = decodePng(Buffer.from(mcpImage.data, "base64"));
  const mcpCorner = mcpPng.pixel(2, 2);
  const mcpCenter = mcpPng.pixel(Math.floor(mcpPng.width / 2), Math.floor(mcpPng.height / 2));
  assert(
    mcpPng.width === png.width &&
      mcpPng.height === png.height &&
      mcpCorner[0] > 200 &&
      mcpCorner[1] < 60 &&
      mcpCorner[2] > 200 &&
      mcpCenter[0] < 60 &&
      mcpCenter[1] < 60 &&
      mcpCenter[2] > 200,
    "MCP player capture image contains the same magenta camera and blue overlay pixels",
  );
  mcpChild.kill();
  mcpChild = null;

  report = {
    schemaVersion: 1,
    phase: 6,
    component: "shipped-player-capture-helper-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      playerTarget: "StandaloneWindows64",
      frontend: "manou CLI player capture + code in the Mano Unity package runtime helper",
      pluginVersion: "2.42.0",
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    build: {
      result: build.result,
      totalErrors: build.totalErrors,
      totalWarnings: build.totalWarnings,
      totalSizeBytes: build.totalSize,
      managedCodeVariant: build.managedCodeVariant,
      outputRelativePath: ".work/helper-capture-build/ManoHelperCapture.exe",
    },
    capture: {
      helper: capture.helper,
      launch: capture.launch,
      image: { width: png.width, height: png.height, bytes: capture.image.bytes, relativePath: ".work/helper-capture-out" },
      pixels: { corner, center, magentaSampledPixels: magenta, blueSampledPixels: blue },
      note: "The scene contains an editor-authored magenta camera and blue uGUI overlay; the runtime helper added by the Mano Unity package captured the composed frame and quit the player.",
    },
    mcpPlayerCapture: {
      tool: "mano_preview_runtime",
      arguments: { project: projectName, playerExe: "<capture-player-exe>", size: "320x180", playerFrames: 2, playerTimeoutMs: 60000 },
      image: { width: mcpPng.width, height: mcpPng.height },
      pixels: { corner: mcpCorner, center: mcpCenter },
      metadata: mcpMetadata,
      note: "The playerExe mode launches the explicit player host-side and does not require a project worker lease; project is retained for metadata.",
    },
    steps,
    playerLaunchNote:
      "The player is launched explicitly in windowed D3D11 mode; a short-lived player window appears and auto-exits. No Unity Editor window is opened.",
    knownLimitations: [
      "Only StandaloneWindows64 on Windows 11 with Unity 6000.6.0f1 and forced D3D11 is verified.",
      "The player must be rebuilt after the Mano Unity package runtime helper is added; older players without the helper time out and are stopped by the CLI.",
      "Player capture is exposed through the CLI and the MCP `mano_preview_runtime` playerExe mode; interactive input driving is still not implemented.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Player capture smoke passed: ${assertions.length} assertions, frame=${png.width}x${png.height}`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 6,
    component: "shipped-player-capture-helper-smoke",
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
  if (mcpChild) {
    try {
      mcpChild.kill();
    } catch {
      // ignore
    }
  }
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
}
if (failure) process.exitCode = 1;
