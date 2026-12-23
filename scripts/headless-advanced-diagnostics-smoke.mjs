#!/usr/bin/env node
// Advanced diagnostics/settings smoke (Phase 7 start): profiler stats/memory/
// analyze, player settings read, and PlayerPrefs string/int/float set-get-delete
// through the CLI advanced-tool gateway. Uses unique PlayerPrefs keys and cleans
// them up; deliberately does not call playerprefs/delete-all.
//
// Usage: node scripts/headless-advanced-diagnostics-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, basename } from "node:path";

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const exe = resolve(arg("--exe", join(process.cwd(), "target", "release", "manou.exe")));
const projectPath = resolve(arg("--project"));
const projectName = basename(projectPath);
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-advanced-diag-state")));
const instance = arg("--instance", "headlessadvanced");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-advanced-diagnostics-smoke.json")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "180000",
  UNITY_BRIDGE_TIMEOUT: "300000",
};
const prefsKeys = {
  string: "ManoAdvSmoke.String",
  int: "ManoAdvSmoke.Int",
  float: "ManoAdvSmoke.Float",
};
const assertions = [];
const steps = [];
let report = null;
let failure = null;
let cleanupNeeded = false;

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function runCli(args, timeout = 300000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout });
  return { exitCode: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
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
function callTool(name, toolArgs = {}) {
  const argsPath = join(stateDir, `${name}-args.json`);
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
  if (result.exitCode !== 0 || outer?.isError === true || !payload) {
    throw new Error(`${name} failed (exit ${result.exitCode}): ${result.stdout.slice(0, 800)} ${result.stderr.slice(0, 400)}`);
  }
  if (payload.data && typeof payload.data === "object") return payload.data;
  return payload;
}

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  const registration = runCli(["project", "add", "--path", projectPath, "--json"]);
  if (registration.exitCode !== 0) throw new Error(`project add failed: ${registration.stdout}${registration.stderr}`);
  const worker = runCli(["worker", "start", "--project", projectName, "--mode", "batch-gpu", "--json"], 600000);
  if (worker.exitCode !== 0) throw new Error(`worker start failed: ${worker.stdout}${worker.stderr}`);
  cleanupNeeded = true;

  for (const key of Object.values(prefsKeys)) {
    callTool("unity_playerprefs_delete", { key });
  }

  const stats = callTool("unity_profiler_stats");
  assert(
    stats && typeof stats.drawCalls === "number" && typeof stats.triangles === "number" && typeof stats.frameTime === "number" && stats.note,
    "profiler stats returned draw-call, triangle, frame-time and note fields",
  );
  assert(stats.isPlaying === false, "profiler stats reports edit-time isPlaying=false in this smoke");

  const memory = callTool("unity_profiler_memory");
  assert(
    typeof memory.totalAllocatedMB === "number" &&
      memory.totalAllocatedMB > 0 &&
      typeof memory.monoUsedMB === "number" &&
      typeof memory.gfxDriverMB === "number",
    "profiler memory returned allocated, Mono and graphics-driver memory figures",
  );

  const analysis = callTool("unity_profiler_analyze");
  assert(
    analysis && analysis.memory && analysis.rendering && analysis.sceneComplexity && Array.isArray(analysis.suggestions) && typeof analysis.suggestionCount === "number",
    "profiler analyze returned memory/rendering/scene sections and suggestions",
  );

  const settings = callTool("unity_settings_player");
  assert(
    typeof settings.companyName === "string" && typeof settings.productName === "string" && typeof settings.bundleVersion === "string",
    "player settings returned company, product and version fields",
  );
  assert(
    typeof settings.scriptingBackend === "string" && typeof settings.colorSpace === "string",
    "player settings returned scripting backend and color space",
  );

  const prefValues = { string: "alpha", int: 42, float: 1.5 };
  const prefReadBack = {};
  for (const type of ["string", "int", "float"]) {
    const key = prefsKeys[type];
    callTool("unity_playerprefs_set", { key, value: prefValues[type], type });
    const fetched = callTool("unity_playerprefs_get", { key, type });
    prefReadBack[type] = fetched;
    assert(fetched.exists === true, `PlayerPrefs ${type} key exists after set`);
    if (type === "string") assert(fetched.value === prefValues[type], "PlayerPrefs string value round-trips");
    if (type === "int") assert(Number(fetched.value) === prefValues[type], "PlayerPrefs int value round-trips");
    if (type === "float") assert(Math.abs(Number(fetched.value) - prefValues[type]) < 0.0001, "PlayerPrefs float value round-trips");
    const deleted = callTool("unity_playerprefs_delete", { key });
    assert(deleted.success === true && deleted.existed === true, `PlayerPrefs ${type} delete reports the key existed`);
    const after = callTool("unity_playerprefs_get", { key, type });
    assert(after.exists === false, `PlayerPrefs ${type} key is absent after delete`);
  }
  cleanupNeeded = false;

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-diagnostics-settings-prefs-smoke",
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
    results: {
      profiler: {
        stats: {
          drawCalls: stats.drawCalls,
          triangles: stats.triangles,
          frameTime: stats.frameTime,
          isPlaying: stats.isPlaying,
          note: stats.note,
        },
        memory: {
          totalAllocatedMB: memory.totalAllocatedMB,
          totalReservedMB: memory.totalReservedMB,
          monoUsedMB: memory.monoUsedMB,
          gfxDriverMB: memory.gfxDriverMB,
        },
        analysis: {
          suggestionCount: analysis.suggestionCount,
          suggestionSample: analysis.suggestions.slice(0, 2),
          sceneComplexity: analysis.sceneComplexity,
        },
        note: "Stats are edit-time values; Live Play Mode profiler frame/rendering coverage is a separate smoke.",
      },
      settings: {
        companyName: settings.companyName,
        productName: settings.productName,
        bundleVersion: settings.bundleVersion,
        scriptingBackend: settings.scriptingBackend,
        colorSpace: settings.colorSpace,
        targetArchitecture: settings.targetArchitecture,
      },
      playerPrefs: {
        keys: Object.values(prefsKeys),
        roundTrippedTypes: ["string", "int", "float"],
        allDeleted: true,
        deleteAllExercised: false,
      },
    },
    steps,
    knownLimitations: [
      "Profiler stats/memory/analyze were exercised in edit mode on a batch-gpu worker; Play Mode live profiler frame data and profiler enable/deep-profile were not part of this smoke.",
      "PlayerPrefs delete-all was intentionally not called to avoid wiping the project/user prefs; only three unique keys were set, read and deleted.",
      "Settings writes (settings_set_player etc.) were not re-exercised here; the already-verified read path is checked for context.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Advanced diagnostics smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 7,
    component: "advanced-diagnostics-settings-prefs-smoke",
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
  if (cleanupNeeded) {
    for (const key of Object.values(prefsKeys)) {
      try {
        callTool("unity_playerprefs_delete", { key });
      } catch {
        // best-effort cleanup
      }
    }
  }
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
}
if (failure) process.exitCode = 1;
