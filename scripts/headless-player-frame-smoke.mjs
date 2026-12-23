#!/usr/bin/env node
// Standalone-player frame smoke: builds a fixture player whose runtime script
// composes a magenta camera background plus a blue uGUI overlay, then captures
// the player's own screenshot and verifies it. Both launches force Direct3D 11:
// the batchmode launch writes a black capture in this environment, so the test
// then uses a short-lived explicit windowed player (never the Unity Editor GUI)
// and records which mode produced the usable composed frame.
//
// Prerequisites: the managed worker/Unity project fixture. Usage:
// node scripts/headless-player-frame-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, dirname, basename } from "node:path";
import { inflateSync } from "node:zlib";

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const exe = resolve(arg("--exe", join(process.cwd(), "target", "release", "manou.exe")));
const projectPath = resolve(arg("--project"));
const projectName = basename(projectPath);
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-player-frame-state")));
const instance = arg("--instance", "headlessplayer");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-player-frame-smoke.json")));
const workRoot = resolve(join(process.cwd(), "..", ".work"));
const captureDir = join(projectPath, "Assets", "ManoPlayerCaptureFixture");
const captureScript = join(captureDir, "ManoPlayerFrameCapture.cs");
const captureScene = join(projectPath, "Assets", "ManoPlayerCaptureScene.unity");
const buildDir = join(workRoot, "player-frame-build");
const buildExe = join(buildDir, "ManoPlayerFrame.exe");
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "180000",
  // Builds are synchronous and can exceed the default bridge timeout.
  UNITY_BRIDGE_TIMEOUT: "900000",
};

function runCli(args, timeout = 300000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout });
  return { ...result, text: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}
function checkCli(args, timeout = 300000) {
  const result = runCli(args, timeout);
  if (result.status !== 0) throw new Error(`manou ${args.join(" ")} failed (${result.status}): ${result.text.slice(-2000)}`);
  return result.text.trim();
}
function removePath(path) {
  rmSync(path, { recursive: true, force: true });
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
function describePixels(png) {
  const corner = png.pixel(2, 2);
  const center = png.pixel(Math.floor(png.width / 2), Math.floor(png.height / 2));
  return {
    size: [png.width, png.height],
    corner,
    center,
    magentaPixels: png.colorCount((p) => p[0] > 200 && p[1] < 60 && p[2] > 200),
    bluePixels: png.colorCount((p) => p[0] < 60 && p[1] < 60 && p[2] > 200),
  };
}

const runtimeSource = `using System.Collections;
using System.IO;
using UnityEngine;
using UnityEngine.UI;

public class ManoPlayerFrameCapture : MonoBehaviour
{
    private IEnumerator Start()
    {
        string capturePath = null;
        string[] arguments = System.Environment.GetCommandLineArgs();
        for (int i = 0; i < arguments.Length - 1; i++)
        {
            if (arguments[i] == "-manoCapturePath") capturePath = arguments[i + 1];
        }
        if (string.IsNullOrEmpty(capturePath))
        {
            Debug.LogWarning("ManoPlayerFrameCapture: -manoCapturePath was not supplied");
            yield break;
        }
        Camera camera = Camera.main;
        if (camera != null)
        {
            camera.clearFlags = CameraClearFlags.SolidColor;
            camera.backgroundColor = new Color(1f, 0f, 1f, 1f);
        }
        GameObject canvasObject = new GameObject("ManoPlayerOverlayCanvas");
        Canvas canvas = canvasObject.AddComponent<Canvas>();
        canvas.renderMode = RenderMode.ScreenSpaceOverlay;
        canvasObject.AddComponent<CanvasScaler>();
        GameObject imageObject = new GameObject("ManoPlayerOverlayImage");
        imageObject.transform.SetParent(canvasObject.transform, false);
        Image image = imageObject.AddComponent<Image>();
        image.color = new Color(0f, 0f, 1f, 1f);
        RectTransform rect = image.rectTransform;
        rect.anchorMin = new Vector2(0.25f, 0.25f);
        rect.anchorMax = new Vector2(0.75f, 0.75f);
        rect.offsetMin = Vector2.zero;
        rect.offsetMax = Vector2.zero;
        yield return null;
        yield return null;
        yield return new WaitForEndOfFrame();
        Debug.Log("ManoPlayerFrameCapture attempt batch=" + Application.isBatchMode + " screen=" + Screen.width + "x" + Screen.height + " graphics=" + SystemInfo.graphicsDeviceType);
        bool wrote = false;
        try
        {
            Texture2D shot = ScreenCapture.CaptureScreenshotAsTexture();
            if (shot != null)
            {
                File.WriteAllBytes(capturePath, shot.EncodeToPNG());
                UnityEngine.Object.Destroy(shot);
                wrote = true;
                Debug.Log("ManoPlayerFrameCapture texture capture wrote the frame");
            }
            else
            {
                Debug.LogWarning("ManoPlayerFrameCapture texture capture returned null");
            }
        }
        catch (System.Exception error)
        {
            Debug.LogWarning("ManoPlayerFrameCapture texture capture failed: " + error.Message);
        }
        if (!wrote)
        {
            ScreenCapture.CaptureScreenshot(capturePath, 1);
            float deadline = Time.realtimeSinceStartup + 8f;
            while (!File.Exists(capturePath) && Time.realtimeSinceStartup < deadline)
            {
                yield return null;
            }
            if (File.Exists(capturePath))
            {
                wrote = true;
                Debug.Log("ManoPlayerFrameCapture file capture wrote the frame");
            }
            else
            {
                Debug.LogWarning("ManoPlayerFrameCapture file capture produced no file");
            }
        }
        yield return new WaitForEndOfFrame();
        Application.Quit(0);
    }
}
`;

let player = null;
const assertions = [];
const steps = [];
let report = null;
let failure = null;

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
async function launchPlayer(args, timeoutMs = 60000) {
  return await new Promise((resolveLaunch, rejectLaunch) => {
    // Do not set windowsHide: the explicit windowed player needs a visible
    // window to produce a composed frame in this environment. Batchmode has
    // no window regardless.
    const child = spawn(buildExe, args, { cwd: buildDir, stdio: "ignore" });
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveLaunch(outcome);
    };
    const timer = setTimeout(() => {
      if (!settled) {
        try {
          if (process.platform === "win32") {
            spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          // process already exited
        }
        finish({ exitCode: null, timedOut: true, pid: child.pid });
      }
    }, timeoutMs);
    child.on("error", (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectLaunch(error);
      }
    });
    child.on("exit", (code, signal) => finish({ exitCode: code, timedOut: false, signal, pid: child.pid }));
    player = child;
  });
}

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  removePath(stateDir);
  mkdirSync(stateDir, { recursive: true });
  removePath(captureDir);
  mkdirSync(captureDir, { recursive: true });
  writeFileSync(captureScript, runtimeSource, "utf8");
  removePath(captureScene);
  removePath(`${captureScene}.meta`);
  removePath(buildDir);
  mkdirSync(buildDir, { recursive: true });
  checkCli(["project", "add", "--path", projectPath, "--json"]);
  checkCli(["worker", "start", "--project", projectName, "--mode", "batch-gpu", "--json"], 600000);
  // Ensure the new runtime script has been compiled before attaching its type.
  checkCli(["compile", "--project", projectName, "--wait-ms", "180000", "--json"], 300000);

  callTool("unity_scene_new", { discardUnsavedChanges: true });
  const setupCode = `
foreach (var existingCamera in UnityEngine.Object.FindObjectsByType<UnityEngine.Camera>(UnityEngine.FindObjectsSortMode.None))
{
    UnityEngine.Object.DestroyImmediate(existingCamera.gameObject);
}
var cameraObject = new GameObject("Player Capture Camera");
cameraObject.tag = "MainCamera";
var captureCamera = cameraObject.AddComponent<UnityEngine.Camera>();
captureCamera.clearFlags = UnityEngine.CameraClearFlags.SolidColor;
captureCamera.backgroundColor = new UnityEngine.Color(0f, 0f, 0f, 1f);
cameraObject.transform.position = new UnityEngine.Vector3(0f, 0f, -5f);
var driver = new GameObject("Player Capture Driver");
var scriptType = System.Type.GetType("ManoPlayerFrameCapture, Assembly-CSharp");
if (scriptType == null) return new { success = false, error = "ManoPlayerFrameCapture type was not loaded from Assembly-CSharp" };
driver.AddComponent(scriptType);
return new { success = true, component = scriptType.FullName };
`;
  const setupPayload = toolData(callTool("unity_execute_code", { code: setupCode }));
  const setup = setupPayload && setupPayload.result && typeof setupPayload.result === "object" ? setupPayload.result : setupPayload;
  assert(setup.success === true && setup.component === "ManoPlayerFrameCapture", "runtime capture script attached to the player fixture scene");
  callTool("unity_scene_save", { path: "Assets/ManoPlayerCaptureScene.unity", overwrite: true });
  assert(existsSync(captureScene), "player capture scene was saved");

  const build = toolData(
    callTool(
      "unity_build",
      {
        target: "StandaloneWindows64",
        outputPath: buildExe.replace(/\\/g, "/"),
        scenes: ["Assets/ManoPlayerCaptureScene.unity"],
        developmentBuild: false,
        managedCodeVariant: "Release",
      },
      1200000,
    ),
  );
  assert(build.success === true && build.result === "Succeeded", "player frame fixture build succeeded");
  assert(existsSync(buildExe), "player frame fixture executable exists");
  assert(build.totalErrors === 0, "player frame fixture build reported zero errors");

  const logPath = join(stateDir, "player.log");
  const capturePath = join(stateDir, "player-frame.png");
  async function attempt(mode, extraArgs) {
    removePath(capturePath);
    removePath(logPath);
    // A fresh log and capture per attempt; stale files would hide a failure.
    const args = [
      ...extraArgs,
      "-manoCapturePath",
      capturePath,
      "-logFile",
      logPath,
    ];
    const outcome = await launchPlayer(args, 90000);
    const fileExists = existsSync(capturePath);
    let png = null;
    let pixels = null;
    let usable = false;
    if (fileExists) {
      png = decodePng(readFileSync(capturePath));
      pixels = describePixels(png);
      usable =
        pixels.corner[0] > 200 &&
        pixels.corner[1] < 60 &&
        pixels.corner[2] > 200 &&
        pixels.center[0] < 60 &&
        pixels.center[1] < 60 &&
        pixels.center[2] > 200;
    }
    return { mode, argsForReport: args.map((item) => (item === capturePath ? "<capture>" : item === logPath ? "<player-log>" : item === buildExe ? "<player-exe>" : item)), outcome, fileExists, png, pixels, usable };
  }

  const batchAttempt = await attempt("batchmode", ["-force-d3d11", "-batchmode", "-screen-width", "320", "-screen-height", "180", "-screen-fullscreen", "0"]);
  let selected = batchAttempt;
  let windowedAttempt = null;
  if (!batchAttempt.usable) {
    windowedAttempt = await attempt("windowed", ["-force-d3d11", "-screen-width", "320", "-screen-height", "180", "-screen-fullscreen", "0"]);
    if (windowedAttempt.usable) selected = windowedAttempt;
  }
  assert(selected.fileExists && selected.usable, "standalone player wrote a usable composed-frame PNG (explicit windowed player with D3D11)");
  const pixels = describePixels(selected.png);
  assert(
    pixels.corner[0] > 200 && pixels.corner[1] < 60 && pixels.corner[2] > 200,
    `player frame corner is magenta from the runtime camera setup (got ${pixels.corner.join(",")})`,
  );
  assert(
    pixels.center[0] < 60 && pixels.center[1] < 60 && pixels.center[2] > 200,
    `player frame center is blue from the runtime-created overlay canvas (got ${pixels.center.join(",")})`,
  );
  assert(pixels.magentaPixels > 1000 && pixels.bluePixels > 1000, "player frame contains both background and overlay pixels");
  assert(selected.outcome.timedOut === false, "selected player run exited on its own before the watchdog");

  report = {
    schemaVersion: 1,
    phase: 6,
    component: "standalone-player-frame-smoke",
    status: "partial-pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      playerTarget: "StandaloneWindows64",
      playerMode: selected.mode,
      playerBuild: { result: build.result, totalErrors: build.totalErrors, totalWarnings: build.totalWarnings, totalSizeBytes: build.totalSize, managedCodeVariant: build.managedCodeVariant },
      frontend: "manou CLI + explicit standalone Windows player",
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    batchmodeAttempt: { fileExists: batchAttempt.fileExists, usableComposedFrame: batchAttempt.usable, exitCode: batchAttempt.outcome.exitCode, timedOut: batchAttempt.outcome.timedOut, args: batchAttempt.argsForReport },
    windowedAttempt: windowedAttempt
      ? { attempted: true, fileExists: windowedAttempt.fileExists, usableComposedFrame: windowedAttempt.usable, exitCode: windowedAttempt.outcome.exitCode, timedOut: windowedAttempt.outcome.timedOut, args: windowedAttempt.argsForReport }
      : { attempted: false },
    selectedMode: selected.mode,
    frame: {
      ...pixels,
      note: "ScreenCapture from the running standalone player; magenta camera background plus runtime-created blue uGUI overlay proves composed player-frame capture.",
      capturePathRelative: ".work/headless-player-frame-state/player-frame.png",
    },
    playerLaunchNote:
      selected.mode === "batchmode"
        ? "The player was launched with -batchmode and produced a frame without opening a player window."
        : "The player was launched windowed with -force-d3d11 (a small explicit player window that auto-quits after capture). The batchmode launch could not produce a usable composed frame. No Unity Editor window was opened.",
    steps,
    knownLimitations: [
      "This is a test harness with a runtime capture script compiled into the player scene, not yet a general Mano tool/CLI command for arbitrary player builds.",
      "Only StandaloneWindows64/Unity 6000.6.0f1 was exercised; macOS/Linux and other player resolutions are unverified.",
      "The windowed launch briefly opens an explicit player window; the batchmode player with forced D3D11 produced a file but only black pixels in this environment. This is distinct from the interactive Unity Editor, which was never opened.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Player frame smoke passed: ${assertions.length} assertions, mode=${selected.mode}, frame=${pixels.size.join("x")}`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 6,
    component: "standalone-player-frame-smoke",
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
  if (player && !player.killed) {
    try {
      player.kill();
    } catch {
      // ignore
    }
  }
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
}
if (failure) process.exitCode = 1;
