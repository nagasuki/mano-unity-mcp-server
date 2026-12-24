#!/usr/bin/env node
// Interactive standalone-player input smoke. Builds a helper-capture player
// whose runtime script reacts to a real Space key by changing the camera color
// and writing a marker file, then proves the Mano player capture CLI and MCP
// interactive path deliver OS keyboard input to the focused player window
// before the runtime helper captures a composed frame.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import { inflateSync } from "node:zlib";

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const exe = resolve(arg("--exe", join(process.cwd(), "target", "release", "manou.exe")));
const projectPath = resolve(arg("--project"));
const projectName = basename(projectPath);
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-player-input-state")));
const instance = arg("--instance", "headlessplayerinput");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-player-input-smoke.json")));
const workRoot = resolve(join(process.cwd(), "..", ".work"));
const sceneRel = "Assets/ManoInputResponderScene.unity";
const sceneFile = join(projectPath, ...sceneRel.split("/"));
const runtimeScript = join(projectPath, "Assets", "ManoInputResponder.cs");
const buildDir = join(workRoot, "player-input-build");
const buildExe = join(buildDir, "ManoInputPlayer.exe");
const outDir = join(workRoot, "player-input-out");
const markerCli = join(workRoot, "player-input-marker-cli.txt");
const markerMcp = join(workRoot, "player-input-marker-mcp.txt");
const markerBaseline = join(workRoot, "player-input-marker-baseline.txt");
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "180000",
  UNITY_BRIDGE_TIMEOUT: "900000",
};
const runtimeSource = `using System.IO;
using UnityEngine;

public class ManoInputResponder : MonoBehaviour
{
    private static bool _spaceHandled;

    private static string MarkerPath()
    {
        return System.Environment.GetEnvironmentVariable("MANO_INPUT_MARKER");
    }

    private void Start()
    {
        string marker = MarkerPath();
        if (!string.IsNullOrEmpty(marker))
        {
            File.WriteAllText(marker + ".started", "RESPONDER_STARTED");
        }
    }

    private void Update()
    {
        if (_spaceHandled || !Input.GetKeyDown(KeyCode.Space))
        {
            return;
        }
        _spaceHandled = true;
        foreach (var camera in Camera.allCameras)
        {
            camera.backgroundColor = new Color(0f, 1f, 0f, 1f);
        }
        string marker = MarkerPath();
        if (!string.IsNullOrEmpty(marker))
        {
            File.WriteAllText(marker, "SPACE_KEYDOWN");
        }
        Debug.Log("[mano-input-test] Space keydown received");
    }
}
`;
const assertions = [];
const steps = [];
let report = null;
let failure = null;
let mcpChild = null;

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function run(args, timeout = 300000, extraEnv = {}) {
  const result = spawnSync(exe, args, { env: { ...env, ...extraEnv }, encoding: "utf8", timeout, maxBuffer: 32 * 1024 * 1024 });
  return { exitCode: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
}
function checkCli(args, timeout = 300000, extraEnv = {}) {
  const result = run(args, timeout, extraEnv);
  if (result.exitCode !== 0) {
    throw new Error(`manou ${args.join(" ")} failed (${result.exitCode}): ${`${result.stdout}${result.stderr}`.slice(-2500)}`);
  }
  return result.stdout;
}
function parseLastJson(text) {
  for (const line of text.split(/\r?\n/).reverse()) {
    if (!line.trim().startsWith("{")) continue;
    try { return JSON.parse(line.trim()); } catch { /* keep looking */ }
  }
  return null;
}
let argCounter = 0;
function callTool(name, args, timeout = 900000) {
  argCounter++;
  const argsPath = join(stateDir, `${String(argCounter).padStart(2, "0")}-${name}.json`);
  writeFileSync(argsPath, JSON.stringify(args), "utf8");
  const text = checkCli(["call", name, "--project", projectName, "--args-file", argsPath, "--json"], timeout);
  const outer = parseLastJson(text);
  steps.push({ tool: name, isError: outer?.isError === true });
  if (outer?.isError) throw new Error(`${name} failed: ${JSON.stringify(outer.content).slice(0, 1500)}`);
  return outer;
}
function toolData(outer) {
  const content = outer?.content ?? [];
  const text = content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
  const parsed = JSON.parse(text);
  if (parsed && typeof parsed === "object" && parsed.data && typeof parsed.data === "object") return parsed.data;
  return parsed;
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
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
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
      } else throw new Error(`unsupported PNG filter ${filter}`);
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
function startMcp() {
  const proc = spawn(exe, ["mcp", "serve"], { env: { ...env, MANO_INPUT_MARKER: markerMcp }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let buffer = "";
  let nextId = 1;
  const pending = new Map();
  let stderr = "";
  proc.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index < 0) break;
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line.startsWith("{")) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.id === undefined || !pending.has(message.id)) continue;
      const resolvePending = pending.get(message.id);
      pending.delete(message.id);
      resolvePending(message);
    }
  });
  proc.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-4000); });
  proc.once("exit", (code) => {
    for (const [id, resolvePending] of pending) {
      pending.delete(id);
      resolvePending({ error: { message: `MCP server exited (${code})` } });
    }
  });
  const notify = (method, params) => proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  const request = (method, params, timeoutMs = 120000) => new Promise((resolveRequest) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      resolveRequest({ error: { message: `timeout waiting for ${method}` } });
    }, timeoutMs);
    pending.set(id, (message) => { clearTimeout(timer); resolveRequest(message); });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  return { proc, notify, request, stderr: () => stderr };
}
function captureArgs(extra = []) {
  return ["player", "capture", "--exe", buildExe, "--out", outDir, "--width", "320", "--height", "180", "--frames", "2", "--timeout-ms", "30000", ...extra, "--json"];
}
function parseCaptureCli(text) {
  for (const line of text.split(/\r?\n/).reverse()) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && parsed.kind === "player-frame-capture") return parsed;
    } catch { /* ignore */ }
  }
  return null;
}

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  rmSync(buildDir, { recursive: true, force: true });
  mkdirSync(buildDir, { recursive: true });
  rmSync(outDir, { recursive: true, force: true });
  for (const marker of [markerCli, markerMcp, markerBaseline]) {
    rmSync(marker, { force: true });
    rmSync(`${marker}.started`, { force: true });
    rmSync(`${marker}.state`, { force: true });
  }
  rmSync(runtimeScript, { force: true });
  rmSync(`${runtimeScript}.meta`, { force: true });
  rmSync(sceneFile, { force: true });
  rmSync(`${sceneFile}.meta`, { force: true });
  writeFileSync(runtimeScript, runtimeSource, "utf8");

  checkCli(["project", "add", "--path", projectPath, "--json"]);
  checkCli(["worker", "start", "--project", projectName, "--mode", "batch-gpu", "--json"], 900000);
  checkCli(["compile", "--project", projectName, "--wait-ms", "180000", "--json"], 300000);
  assert(existsSync(runtimeScript), "temporary input responder script exists before compilation");

  callTool("unity_scene_new", { discardUnsavedChanges: true });
  const setupCode = `
foreach (var existingCamera in UnityEngine.Object.FindObjectsByType<UnityEngine.Camera>(UnityEngine.FindObjectsSortMode.None))
{
    UnityEngine.Object.DestroyImmediate(existingCamera.gameObject);
}
var cameraObject = new GameObject("Input Capture Camera");
cameraObject.tag = "MainCamera";
var captureCamera = cameraObject.AddComponent<UnityEngine.Camera>();
captureCamera.clearFlags = UnityEngine.CameraClearFlags.SolidColor;
captureCamera.backgroundColor = new UnityEngine.Color(1f, 0f, 1f, 1f);
cameraObject.transform.position = new UnityEngine.Vector3(0f, 0f, -5f);
var canvasObject = new GameObject("Input Capture Canvas");
var canvas = canvasObject.AddComponent<UnityEngine.Canvas>();
canvas.renderMode = UnityEngine.RenderMode.ScreenSpaceOverlay;
var imageObject = new GameObject("Input Capture Image");
imageObject.transform.SetParent(canvasObject.transform, false);
var overlayImage = imageObject.AddComponent<UnityEngine.UI.Image>();
overlayImage.color = new UnityEngine.Color(0f, 0f, 1f, 1f);
var rect = overlayImage.rectTransform;
rect.anchorMin = new UnityEngine.Vector2(0.25f, 0.25f);
rect.anchorMax = new UnityEngine.Vector2(0.75f, 0.75f);
rect.offsetMin = UnityEngine.Vector2.zero;
rect.offsetMax = UnityEngine.Vector2.zero;
var driver = new GameObject("Input Responder");
var responderType = System.Type.GetType("ManoInputResponder, Assembly-CSharp");
if (responderType == null) return new { success = false, error = "ManoInputResponder type was not loaded from Assembly-CSharp" };
driver.AddComponent(responderType);
return new { success = true, component = responderType.FullName };
`;
  const setupPayload = toolData(callTool("unity_execute_code", { code: setupCode }));
  const setup = setupPayload && setupPayload.result && typeof setupPayload.result === "object" ? setupPayload.result : setupPayload;
  assert(setup.success === true && setup.component === "ManoInputResponder", "input responder attached to the player fixture scene");
  callTool("unity_scene_save", { path: sceneRel, overwrite: true });
  assert(existsSync(sceneFile), "input fixture scene saved");

  const build = toolData(
    callTool(
      "unity_build",
      {
        target: "StandaloneWindows64",
        outputPath: buildExe.replace(/\\/g, "/"),
        scenes: [sceneRel],
        developmentBuild: false,
        managedCodeVariant: "Release",
      },
      1200000,
    ),
  );
  assert(build.success === true && build.result === "Succeeded" && build.totalErrors === 0, "input-responsive player built successfully");
  assert(existsSync(buildExe), "input-responsive player executable exists");

  const baseText = checkCli(captureArgs([]), 300000, { MANO_INPUT_MARKER: markerBaseline });
  const baseCapture = parseCaptureCli(baseText);
  assert(baseCapture?.success === true && baseCapture?.interactive !== true, "non-interactive capture remains the default");
  const basePng = decodePng(readFileSync(baseCapture.image.path));
  const baseCorner = basePng.pixel(2, 2);
  assert(baseCorner[0] > 200 && baseCorner[1] < 60 && baseCorner[2] > 200, "non-interactive baseline frame has the magenta camera background");
  assert(!existsSync(markerBaseline), "baseline player received no Space input");
  assert(existsSync(`${markerBaseline}.started`), "input responder Start ran in the baseline player");

  const inputs = [{ type: "key", key: "Space", action: "press", holdMs: 80 }, { type: "wait", ms: 250 }];
  const cliText = checkCli(captureArgs(["--interactive", "--inputs", JSON.stringify(inputs), "--input-settle-ms", "300"]), 300000, { MANO_INPUT_MARKER: markerCli });
  const cliCapture = parseCaptureCli(cliText);
  assert(cliCapture?.success === true && cliCapture?.interactive === true && cliCapture?.launch?.interactive === true, "interactive CLI capture reports interactive mode");
  assert(Array.isArray(cliCapture?.launch?.inputs) && cliCapture.launch.inputs.length === 2 && cliCapture.launch.inputs[0].key === "SPACE", "interactive CLI capture records the normalized key/wait inputs");
  const cliPng = decodePng(readFileSync(cliCapture.image.path));
  const cliCorner = cliPng.pixel(2, 2);
  const cliCenter = cliPng.pixel(Math.floor(cliPng.width / 2), Math.floor(cliPng.height / 2));
  assert(cliCorner[0] < 60 && cliCorner[1] > 200 && cliCorner[2] < 60, `interactive CLI frame camera switched to green after Space (got ${cliCorner.join(",")})`);
  assert(cliCenter[0] < 60 && cliCenter[1] < 60 && cliCenter[2] > 200, "interactive CLI frame retains the blue uGUI overlay");
  assert(existsSync(markerCli) && readFileSync(markerCli, "utf8").includes("SPACE_KEYDOWN"), "interactive CLI player received and handled a real Space keydown");
  assert(existsSync(`${markerCli}.started`), "input responder Start ran in the interactive CLI player");

  mcpChild = startMcp();
  const init = await mcpChild.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "player-input-smoke", version: "0.1.0" } });
  assert(init.result?.serverInfo?.name === "mano-unity", "MCP initialize identifies mano-unity");
  mcpChild.notify("notifications/initialized");
  const mcpResponse = await mcpChild.request(
    "tools/call",
    {
      name: "mano_preview_runtime",
      arguments: {
        playerExe: buildExe.replace(/\\/g, "/"),
        size: "320x180",
        playerFrames: 2,
        playerTimeoutMs: 30000,
        interactive: true,
        inputs,
        inputSettleMs: 300,
      },
    },
    120000,
  );
  const mcpContent = mcpResponse.result?.content ?? [];
  const mcpImage = mcpContent.find((block) => block.type === "image");
  const mcpText = mcpContent.filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
  let mcpMetadata = null;
  try { mcpMetadata = JSON.parse(mcpText); } catch { /* handled below */ }
  if (!(mcpResponse.result?.isError !== true && Boolean(mcpImage) && mcpImage.mimeType === "image/png")) {
    console.error(`MCP interactive response (isError=${mcpResponse.result?.isError === true}): ${mcpText.slice(0, 1500)}`);
  }
  assert(mcpResponse.result?.isError !== true && Boolean(mcpImage) && mcpImage.mimeType === "image/png", "MCP interactive player capture returns an image/png block");
  const mcpPreview = mcpMetadata?.manoPreview ?? mcpMetadata?.data ?? {};
  assert(mcpPreview?.interactive === true && Array.isArray(mcpPreview?.inputs) && mcpPreview.inputs.length === 2, "MCP interactive player metadata reports interactive mode and input steps");
  const mcpPng = decodePng(Buffer.from(mcpImage.data, "base64"));
  const mcpCorner = mcpPng.pixel(2, 2);
  const mcpCenter = mcpPng.pixel(Math.floor(mcpPng.width / 2), Math.floor(mcpPng.height / 2));
  assert(mcpCorner[0] < 60 && mcpCorner[1] > 200 && mcpCorner[2] < 60, `MCP interactive frame camera switched to green after Space (got ${mcpCorner.join(",")})`);
  assert(mcpCenter[0] < 60 && mcpCenter[1] < 60 && mcpCenter[2] > 200, "MCP interactive frame retains the blue uGUI overlay");
  assert(existsSync(markerMcp) && readFileSync(markerMcp, "utf8").includes("SPACE_KEYDOWN"), "MCP interactive player received and handled a real Space keydown");
  assert(existsSync(`${markerMcp}.started`), "input responder Start ran in the interactive MCP player");

  const invalid = run(captureArgs(["--interactive"]), 60000, { MANO_INPUT_MARKER: markerCli });
  assert(invalid.exitCode !== 0 && `${invalid.stdout}${invalid.stderr}`.toLowerCase().includes("requires at least one step"), "CLI interactive mode without inputs is rejected");
  const invalidMcp = await mcpChild.request(
    "tools/call",
    { name: "mano_preview_runtime", arguments: { playerExe: buildExe.replace(/\\/g, "/"), interactive: true } },
    30000,
  );
  const invalidMcpText = (invalidMcp.result?.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
  assert(invalidMcpText.includes("interactive player capture requires at least one step in inputs"), "MCP interactive mode without inputs is rejected");

  report = {
    schemaVersion: 1,
    phase: 6,
    component: "player-input-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      playerBuild: "StandaloneWindows64 Release, windowed D3D11",
      frontend: "manou player capture --interactive via CLI and MCP mano_preview_runtime",
      inputDelivery: "Windows SendInput to the focused player window (real keyboard events)",
      helper: "Mano.UnityMcp.Runtime/ManoPlayerCapture.cs with -manoCaptureTrigger",
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    results: {
      build: { result: build.result, totalErrors: build.totalErrors, sizeBytes: build.totalSize ?? null },
      baseline: { interactive: baseCapture.launch.interactive, corner: baseCorner },
      cli: {
        interactive: cliCapture.launch.interactive,
        inputs: cliCapture.launch.inputs,
        inputSettleMs: cliCapture.launch.inputSettleMs,
        corner: cliCorner,
        center: cliCenter,
        marker: readFileSync(markerCli, "utf8").trim(),
        imageBytes: cliCapture.image.bytes,
      },
      mcp: {
        interactive: mcpPreview.interactive,
        inputs: mcpPreview.inputs,
        corner: mcpCorner,
        center: mcpCenter,
        marker: readFileSync(markerMcp, "utf8").trim(),
        mimeType: mcpImage.mimeType,
      },
      invalidInputs: { cliExit: invalid.exitCode, mcpRejected: true },
    },
    limitations: [
      "This is scripted keyboard input (key/wait steps) delivered as real Windows keyboard events to one focused windowed player, followed by one triggered frame capture. Mouse input, text entry, continuous manual sessions and multiple captures per launch are not implemented.",
      "A player must be rebuilt with the current Mano Unity package runtime helper that understands -manoCaptureTrigger, and the Windows desktop session must allow the player window to be focused. Locked/headless desktops or blocked SetForegroundWindow will fail with a structured error before input is sent.",
      "Input requires OS focus; test verifies Space keydown by camera color and marker file. The player used a custom runtime responder script built for this smoke; shipped helper only handles capture/trigger, not game-specific input reactions.",
      "Only Windows 11 x64 and Unity 6000.6.0f1 were tested.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Player input smoke passed: ${assertions.length} assertions, cli=${cliCapture.image.bytes}B mcp=${mcpImage.data.length}B(base64)`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1, phase: 6, component: "player-input-smoke", status: "failed",
    assertions: assertions.map((item) => item.label), assertionsPassed: assertions.length,
    error: String(error?.stack ?? error), steps,
    stderrTail: mcpChild ? mcpChild.stderr().slice(-1500) : null,
  };
  try { writeFileSync(reportPath, JSON.stringify(report, null, 2)); } catch { /* best effort */ }
  console.error(String(error?.stack ?? error));
} finally {
  try { mcpChild?.proc.stdin.end(); } catch { /* ignore */ }
  if (mcpChild) {
    await new Promise((resolveClose) => {
      if (mcpChild.proc.exitCode !== null) { resolveClose(); return; }
      const timer = setTimeout(() => { try { mcpChild.proc.kill(); } catch { /* ignore */ } resolveClose(); }, 4000);
      mcpChild.proc.once("exit", () => { clearTimeout(timer); resolveClose(); });
    });
  }
  try { spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 }); } catch { /* best effort */ }
  for (const file of [runtimeScript, `${runtimeScript}.meta`, sceneFile, `${sceneFile}.meta`]) {
    try { rmSync(file, { force: true }); } catch { /* ignore */ }
  }
}
if (failure) process.exitCode = 1;
