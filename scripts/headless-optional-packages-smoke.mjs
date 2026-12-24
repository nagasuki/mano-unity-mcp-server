#!/usr/bin/env node
// Optional-package smoke: verifies the disposable fixture with ProBuilder,
// Input System, Memory Profiler, Multiplayer Play Mode and Shader Graph (via
// ProBuilder dependency). Exercises package discovery/info plus basic APIs in
// each optional family. A disposable named scene and uniquely named assets are
// used; the Memory Profiler snapshot API is exercised and its file is checked.
//
// Usage: node scripts/headless-optional-packages-smoke.mjs --exe <manou.exe> --project <optional-fixture> --report <json>

import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, basename } from "node:path";

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const exe = resolve(arg("--exe", join(process.cwd(), "target", "release", "manou.exe")));
const projectPath = resolve(arg("--project"));
const projectName = basename(projectPath);
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-optional-state")));
const instance = arg("--instance", "headlessoptional");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-optional-packages-smoke.json")));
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
const inputPath = `Assets/ManoOptionalInput-${runId}.inputactions`;
const shaderGraphPath = `Assets/ManoOptionalShaderGraph-${runId}.shadergraph`;
const scenePath = "Assets/ManoOptionalSmokeScene.unity";
const pbCubeName = "ManoOptionalPBCube";
const assertions = [];
const results = {};
const steps = [];
let report = null;
let failure = null;

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function runCli(args, timeout = 1200000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024 });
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
  const text = (Array.isArray(outer?.content) ? outer.content : [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
  steps.push({ tool: name, isError: outer?.isError === true || result.exitCode !== 0, exitCode: result.exitCode, resultBytes: text.length });
  if ((result.exitCode !== 0 || outer?.isError === true || !outer) && !allowError) {
    throw new Error(`${name} failed (exit ${result.exitCode}): ${result.stdout.slice(0, 800)} ${result.stderr.slice(0, 400)}`);
  }
  return { outer, text };
}
function callTool(name, toolArgs = {}) {
  const { text } = invokeTool(name, toolArgs);
  let inner;
  try {
    inner = JSON.parse(text);
  } catch {
    throw new Error(`${name} returned no JSON text payload`);
  }
  if (inner?.success === false) throw new Error(inner.error ?? `${name} reported success=false`);
  return inner?.data && typeof inner.data === "object" ? inner.data : inner;
}
function packageRecord(list, name) {
  return (list.packages ?? []).find((item) => item.name === name);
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

  const packageList = callTool("unity_packages_list");
  assert(packageList.count >= 54 && Array.isArray(packageList.packages), "package list reports the optional-package fixture inventory");
  const expectedPackages = [
    ["com.unity.probuilder", "6.1.4"],
    ["com.unity.inputsystem", "1.20.2"],
    ["com.unity.memoryprofiler", "1.2.2"],
    ["com.unity.multiplayer.playmode", "3.0.0"],
  ];
  for (const [name, version] of expectedPackages) {
    const packageInfo = packageRecord(packageList, name);
    assert(packageInfo && packageInfo.version === version, `package list contains ${name} ${version}`);
  }
  results.packages = {
    count: packageList.count,
    present: expectedPackages.map(([name]) => {
      const packageInfo = packageRecord(packageList, name);
      return { name, version: packageInfo.version, source: packageInfo.source };
    }),
  };

  for (const [name, version] of expectedPackages) {
    const info = callTool("unity_packages_info", { name });
    assert(info.name === name && info.version === version && typeof info.description === "string" && info.description.length > 0, `packages/info returns metadata for ${name}`);
  }
  results.packageInfo = { directPackageInfoVerified: expectedPackages.map(([name]) => name) };

  const probuilderCreate = callTool("unity_probuilder_create_shape", { shape: "cube", name: pbCubeName, width: 1, height: 1, depth: 1 });
  assert(probuilderCreate.success === true && probuilderCreate.name === pbCubeName && probuilderCreate.shape === "cube", "ProBuilder creates a cube shape");
  assert(probuilderCreate.faceCount === 6 && probuilderCreate.vertexCount === 24, "ProBuilder cube reports six faces and 24 vertices");
  const probuilderInfo = callTool("unity_probuilder_info", { path: pbCubeName });
  assert(probuilderInfo.isProBuilder === true && probuilderInfo.faceCount === 6 && probuilderInfo.vertexCount === 24, "ProBuilder info reports the editable cube topology");
  assert(typeof probuilderInfo.edgeCount === "number" && typeof probuilderInfo.bounds?.size?.x === "number", "ProBuilder info reports edges and bounds");
  results.probuilder = { shape: probuilderCreate.shape, faceCount: probuilderInfo.faceCount, vertexCount: probuilderInfo.vertexCount, edgeCount: probuilderInfo.edgeCount, isProBuilder: probuilderInfo.isProBuilder };

  const shaderStatus = callTool("unity_shadergraph_status");
  assert(shaderStatus.shaderGraphInstalled === true && shaderStatus.vfxGraphInstalled === false, "Shader Graph is installed and VFX Graph is absent");
  assert(Array.isArray(shaderStatus.availableCommands) && shaderStatus.availableCommands.includes("shadergraph/create"), "Shader Graph status advertises the graph APIs");
  const shaderList = callTool("unity_shadergraph_list", { maxResults: 5 });
  assert(shaderList.totalFound >= 1 && Array.isArray(shaderList.graphs) && shaderList.graphs.length > 0, "Shader Graph list returns installed graphs");
  assert(shaderList.graphs.every((graph) => typeof graph.assetPath === "string" && typeof graph.propertyCount === "number"), "Shader Graph list entries include asset paths and property counts");
  const shaderCreate = callTool("unity_shadergraph_create", { path: shaderGraphPath, template: "blank", overwrite: true });
  assert(shaderCreate.success === true && shaderCreate.assetPath === shaderGraphPath && shaderCreate.template === "blank", "Shader Graph creates a blank graph asset");
  const shaderInfo = callTool("unity_shadergraph_info", { path: shaderGraphPath });
  assert(shaderInfo.isSupported === true && shaderInfo.assetPath === shaderGraphPath && typeof shaderInfo.graphMetadata?.fileSizeKB === "number", "Shader Graph info reads the created graph metadata");
  const nodeTypes = callTool("unity_shadergraph_get_node_types");
  assert(nodeTypes.count >= 100 && Array.isArray(nodeTypes.nodeTypes) && nodeTypes.nodeTypes.some((node) => node.name === "AddNode"), "Shader Graph node types include AddNode");
  results.shaderGraph = { installed: shaderStatus.shaderGraphInstalled, vfxInstalled: shaderStatus.vfxGraphInstalled, listTotalFound: shaderList.totalFound, nodeTypeCount: nodeTypes.count, blankGraphCreated: true };

  invokeTool("unity_asset_delete", { path: inputPath }, true);
  const inputCreate = callTool("unity_input_create", { path: inputPath, name: "ManoOptionalInput", maps: [{ name: "Gameplay" }] });
  assert(inputCreate.success === true && inputCreate.path === inputPath && inputCreate.maps === 1, "Input System creates an .inputactions asset with one map");
  const inputInfo1 = callTool("unity_input_info", { path: inputPath });
  assert(inputInfo1.mapCount === 1 && inputInfo1.maps[0].name === "Gameplay" && inputInfo1.maps[0].actionCount === 0, "Input System info reports the initial Gameplay map");
  const addMap = callTool("unity_input_add_map", { path: inputPath, mapName: "UI" });
  assert(addMap.success === true && addMap.mapName === "UI" && addMap.totalMaps === 2, "Input System adds a second action map");
  const addAction = callTool("unity_input_add_action", { path: inputPath, mapName: "Gameplay", actionName: "Move", actionType: "Value", expectedControlType: "Vector2" });
  assert(addAction.success === true && addAction.actionName === "Move" && addAction.actionType === "Value", "Input System adds a Value action");
  const addBinding = callTool("unity_input_add_binding", { path: inputPath, mapName: "Gameplay", actionName: "Move", bindingPath: "<Keyboard>/w" });
  assert(addBinding.success === true && addBinding.bindingPath === "<Keyboard>/w", "Input System adds a keyboard binding");
  const inputInfo2 = callTool("unity_input_info", { path: inputPath });
  const gameplay = inputInfo2.maps.find((map) => map.name === "Gameplay");
  assert(inputInfo2.mapCount === 2 && gameplay.actionCount === 1 && gameplay.actions[0].name === "Move" && gameplay.actions[0].expectedControlType === "Vector2", "Input System info shows the added action and expected control type after save");
  assert(gameplay.bindingCount === 1 && gameplay.bindings[0].path === "<Keyboard>/w", "Input System info shows the keyboard binding after save");
  const removeAction = callTool("unity_input_remove_action", { path: inputPath, mapName: "Gameplay", actionName: "Move" });
  assert(removeAction.success === true && removeAction.removedAction === "Move", "Input System removes the action");
  const removeMap = callTool("unity_input_remove_map", { path: inputPath, mapName: "UI" });
  assert(removeMap.success === true && removeMap.removedMap === "UI" && removeMap.totalMaps === 1, "Input System removes the UI map");
  const inputInfo3 = callTool("unity_input_info", { path: inputPath });
  assert(inputInfo3.mapCount === 1 && inputInfo3.maps[0].actionCount === 0 && inputInfo3.maps[0].bindingCount === 0, "Input System info confirms the final map is empty");
  results.input = { created: true, addMap: true, addAction: true, addBinding: true, removeAction: true, removeMap: true, finalMapCount: inputInfo3.mapCount };

  const mppmInfo = callTool("unity_mppm_info");
  assert(mppmInfo.mppmAvailable === true && mppmInfo.packageInstalled === true && mppmInfo.playerWorkflowInitialized === true, "MPPM info reports an available, initialized package");
  assert(typeof mppmInfo.mppmVersion === "string" && mppmInfo.isMainEditor === true, "MPPM info reports version and main-editor identity");
  const mppmStatus = callTool("unity_mppm_status");
  assert(typeof mppmStatus.isRunning === "boolean" && typeof mppmStatus.state === "string" && typeof mppmStatus.currentStage === "string", "MPPM status returns scenario execution state fields");
  const scenarios = callTool("unity_mppm_list_scenarios");
  assert(Array.isArray(scenarios.scenarios) && scenarios.count === scenarios.scenarios.length, "MPPM list-scenarios returns a consistent scenario list");
  assert(mppmInfo.tags && Array.isArray(mppmInfo.tags), "MPPM info includes a tags array");
  results.mppm = { available: mppmInfo.mppmAvailable, version: mppmInfo.mppmVersion, packageInstalled: mppmInfo.packageInstalled, playerWorkflowInitialized: mppmInfo.playerWorkflowInitialized, scenarioCount: scenarios.count, isRunning: mppmStatus.isRunning };

  const memoryStatus = callTool("unity_memory_status");
  assert(memoryStatus.memoryProfilerPackageInstalled === true && memoryStatus.availableCommands.includes("profiler/memory-snapshot"), "memory status reports the installed Memory Profiler package and snapshot command");
  results.memoryProfiler = { packageInstalled: memoryStatus.memoryProfilerPackageInstalled, totalAllocatedMB: memoryStatus.quickSummary?.totalAllocatedMB };
  const snapshotDir = join(stateDir, "memory-snapshot");
  rmSync(snapshotDir, { recursive: true, force: true });
  mkdirSync(snapshotDir, { recursive: true });
  const snapshot = callTool("unity_memory_snapshot", { path: snapshotDir });
  assert(typeof snapshot.snapshotPath === "string" && snapshot.snapshotPath.endsWith(".snap"), "memory snapshot returns a .snap path");
  let snapshotBytes = 0;
  for (let attempt = 0; attempt < 120; attempt++) {
    const files = readdirSync(snapshotDir).filter((name) => name.endsWith(".snap"));
    if (files.length > 0) {
      const snapshotInfo = statSync(join(snapshotDir, files[0]));
      if (snapshotInfo.size > 0) {
        snapshotBytes = snapshotInfo.size;
        break;
      }
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
  assert(snapshotBytes > 0, "memory snapshot produces a non-empty .snap file within 60 seconds");
  results.memorySnapshot = { packageInstalled: true, succeeded: true, snapshotFile: basename(snapshot.snapshotPath), bytes: snapshotBytes, inspected: false };
  rmSync(snapshotDir, { recursive: true, force: true });

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "optional-packages-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      mode: "batch-gpu managed worker, warm policy",
      frontend: "manou CLI generic call (native Rust routing)",
      fixture: "disposable copy of the phase-5 fixture plus optional packages",
      fixtureSetupScript: "scripts/new-optional-packages-fixture.ps1",
      workerStartupTimeoutMs: 1200000,
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    results,
    steps,
    limitations: [
      "Optional packages were present via registry/Unity dependencies: ProBuilder 6.1.4, Input System 1.20.2, Memory Profiler 1.2.2, Multiplayer Play Mode 3.0.0; Shader Graph 17.6.0 was installed via ProBuilder's dependency. UMA and Amplify Shader Editor are Asset Store packages and were not installed.",
      "Only basic operations were verified per family: ProBuilder create/info; Shader Graph status/list/create/info/node-type catalog; Input System create/info/add-map/add-action/add-binding/remove-action/remove-map; MPPM status/info/list-scenarios. Deep ProBuilder editing, Shader Graph node editing, Input composite bindings, MPPM scenario/player execution, package add/remove/search and other optional families remain unverified.",
      "Memory Profiler 1.2.2 snapshot capture was verified through the Unity.Profiling.Memory.MemoryProfiler API in UnityEngine.CoreModule; a non-empty .snap file was produced and removed after sizing, but its contents were not parsed/inspected.",
      "VFX Graph is not installed and its tools were not exercised. The package manager add/remove paths were not exercised in this smoke.",
      "First import after adding packages needs a longer startup budget; the worker readiness fix lets capability verification use that budget. Only Windows 11 x64, Unity 6000.6.0f1 was exercised.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Optional packages smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 7,
    component: "optional-packages-smoke",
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
  try { invokeTool("unity_asset_delete", { path: shaderGraphPath }, true); } catch { /* best effort */ }
  try { invokeTool("unity_asset_delete", { path: inputPath }, true); } catch { /* best effort */ }
  try { invokeTool("unity_scene_new", { discardUnsavedChanges: true }, true); } catch { /* best effort */ }
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
}
if (failure) process.exitCode = 1;
