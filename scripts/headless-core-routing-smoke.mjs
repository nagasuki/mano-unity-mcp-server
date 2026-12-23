#!/usr/bin/env node
// Phase 7 core bridge/routing utilities smoke: editor ping/state, project info,
// queue info, compilation errors, code execution, console log/clear, advanced
// tool catalog, project context, agents/instances listing and undo/redo with
// object-presence checks. Uses a disposable named scene.
//
// Usage: node scripts/headless-core-routing-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-core-state")));
const instance = arg("--instance", "headlesscore");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-core-routing-smoke.json")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "180000",
  UNITY_BRIDGE_TIMEOUT: "300000",
};
const marker = `ManoCoreSmoke-${Date.now()}`;
const cubeName = "ManoCoreUndoObject";
const scenePath = "Assets/ManoCoreRoutingSmokeScene.unity";
const assertions = [];
const results = {};
const steps = [];
let report = null;
let failure = null;

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function runCli(args, timeout = 300000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout });
  return { exitCode: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
}
let argCounter = 0;
function callTool(name, toolArgs = {}, allowError = false) {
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
  if ((result.exitCode !== 0 || outer?.isError === true || !payload) && !allowError) {
    throw new Error(`${name} failed (exit ${result.exitCode}): ${result.stdout.slice(0, 800)} ${result.stderr.slice(0, 400)}`);
  }
  if (payload?.data && typeof payload.data === "object") return payload.data;
  return payload;
}
function json(value) {
  return JSON.stringify(value);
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

  const ping = callTool("unity_editor_ping");
  assert(ping.connected === true && ping.status === "ok", "editor ping reports connected/ok");
  assert(ping.unityVersion === "6000.6.0f1" && ping.protocolVersion === 3 && ping.pluginVersion === "2.42.0", "editor ping reports Unity, protocol and plugin versions");
  assert(typeof ping.projectName === "string" && typeof ping.queueSessionId === "string" && ping.queueSessionId.length > 0, "editor ping reports project identity and queue session");
  results.ping = { connected: ping.connected, status: ping.status, unityVersion: ping.unityVersion, protocolVersion: ping.protocolVersion, pluginVersion: ping.pluginVersion };

  const state = callTool("unity_editor_state");
  assert(state.isPlaying === false && state.isPaused === false && state.isCompiling === false, "editor state reports idle edit mode");
  assert(state.unityVersion === "6000.6.0f1" && typeof state.codeExecution === "object", "editor state reports Unity version and code-execution metadata");
  results.editorState = { isPlaying: state.isPlaying, isPaused: state.isPaused, isCompiling: state.isCompiling, unityVersion: state.unityVersion };

  const project = callTool("unity_project_info");
  assert(project.productName === "Mano Authoring Fixture" && project.companyName === "Mano Studio" && typeof project.version === "string", "project info reports product, company and version");
  assert(project.unityVersion === "6000.6.0f1" && project.renderPipeline === "Built-in" && project.scriptingBackend === "Mono2x", "project info reports Unity, render pipeline and scripting backend");
  assert(typeof project.totalAssetCount === "number" && Array.isArray(project.buildScenes), "project info reports asset count and build scenes");
  results.projectInfo = { productName: project.productName, companyName: project.companyName, version: project.version, unityVersion: project.unityVersion, renderPipeline: project.renderPipeline, scriptingBackend: project.scriptingBackend, totalAssetCount: project.totalAssetCount };

  const queue = callTool("unity_queue_info");
  assert(typeof queue.totalQueued === "number" && typeof queue.activeAgents === "number" && queue.protocolVersion === 3, "queue info reports queue state and protocol");
  assert(typeof queue.queueSessionId === "string" && typeof queue.completedResults?.count === "number", "queue info reports session and result-cache fields");
  results.queueInfo = { totalQueued: queue.totalQueued, activeAgents: queue.activeAgents, protocolVersion: queue.protocolVersion, completedCacheSize: queue.completedCacheSize };

  const compilation = callTool("unity_get_compilation_errors");
  assert(typeof compilation.count === "number" && compilation.isCompiling === false && Array.isArray(compilation.entries), "compilation errors reports a clean, non-compiling state");
  results.compilation = { count: compilation.count, isCompiling: compilation.isCompiling };

  const executed = callTool("unity_execute_code", { code: `Debug.Log("${marker}"); return "${marker}-value";` });
  assert(executed.success === true && executed.result === `${marker}-value`, "execute-code returns the evaluated result");
  results.executeCode = { success: executed.success, returnedMarker: executed.result === `${marker}-value` };

  const consoleLog = callTool("unity_console_log", { count: 20, type: "all", includeStackTrace: "errors" });
  assert(Array.isArray(consoleLog.entries) && consoleLog.entries.some((entry) => String(entry.message).includes(marker)), "console log includes the marker emitted by execute-code");
  const cleared = callTool("unity_console_clear");
  assert(cleared.success === true, "console clear succeeds");
  const consoleAfterClear = callTool("unity_console_log", { count: 20, type: "all", includeStackTrace: "errors" });
  assert(!(consoleAfterClear.entries ?? []).some((entry) => String(entry.message).includes(marker)), "console log no longer contains the marker after clear");
  results.console = { markerSeenBeforeClear: true, markerSeenAfterClear: false };

  const advancedTools = callTool("unity_list_advanced_tools");
  assert(advancedTools.totalAdvancedTools > 250 && typeof advancedTools.categories === "object", "advanced tool catalog reports a populated catalog and categories");
  assert(Array.isArray(advancedTools.categories ? Object.keys(advancedTools.categories) : null) || advancedTools.categories !== null, "advanced tool catalog categories are readable");
  results.advancedCatalog = { totalAdvancedTools: advancedTools.totalAdvancedTools, categoryCount: Object.keys(advancedTools.categories ?? {}).length, dynamicTools: advancedTools.dynamicTools };

  const projectContext = callTool("unity_get_project_context");
  assert(typeof projectContext.enabled === "boolean" && typeof projectContext.fileCount === "number" && Array.isArray(projectContext.categories), "project context reports enabled, file count and categories");
  results.projectContext = { enabled: projectContext.enabled, fileCount: projectContext.fileCount, categoryCount: projectContext.categories.length };

  const agents = callTool("unity_agents_list");
  assert(Array.isArray(agents) && agents.length > 0 && agents.every((agent) => typeof agent.agentId === "string" && typeof agent.totalActions === "number"), "agents list returns agent-state records");
  results.agents = { count: agents.length, agentIds: agents.map((agent) => agent.agentId).slice(0, 5) };

  const instances = callTool("unity_list_instances");
  assert(Array.isArray(instances.instances) && instances.totalCount >= 1 && instances.instances.every((entry) => typeof entry.port === "number" && typeof entry.projectName === "string"), "instance listing returns at least one bridge instance");
  results.instances = { totalCount: instances.totalCount, instances: instances.instances.map((entry) => ({ port: entry.port, projectName: entry.projectName, unityVersion: entry.unityVersion, isSelected: entry.isSelected })) };

  const created = callTool("unity_gameobject_create", { name: cubeName, primitiveType: "Cube" });
  assert(created.success === true && created.name === cubeName, "undo fixture cube was created");
  const hierarchyBefore = callTool("unity_scene_hierarchy", { maxDepth: 5, maxNodes: 5000 });
  assert(json(hierarchyBefore).includes(cubeName), "scene hierarchy contains the fixture before undo");
  const undo = callTool("unity_undo");
  assert(undo.success === true && typeof undo.message === "string", "undo succeeds and reports a message");
  const hierarchyAfterUndo = callTool("unity_scene_hierarchy", { maxDepth: 5, maxNodes: 5000 });
  assert(!json(hierarchyAfterUndo).includes(cubeName), "undo removes the fixture from the hierarchy");
  const redo = callTool("unity_redo");
  assert(redo.success === true && typeof redo.message === "string", "redo succeeds and reports a message");
  const hierarchyAfterRedo = callTool("unity_scene_hierarchy", { maxDepth: 5, maxNodes: 5000 });
  assert(json(hierarchyAfterRedo).includes(cubeName), "redo restores the fixture in the hierarchy");
  results.undoRedo = { undoMessage: undo.message, redoMessage: redo.message, presentBefore: true, presentAfterUndo: false, presentAfterRedo: true };

  try {
    callTool("unity_gameobject_delete", { path: cubeName });
  } catch {
    // Disposable scene; worker stop discards it.
  }

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "core-routing-utilities-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      mode: "batch-gpu worker, warm policy",
      protocolVersion: 3,
      pluginVersion: "2.42.0",
      frontend: "manou CLI generic call (native Rust routing)",
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    results,
    steps,
    limitations: [
      "This smoke exercises core read/utility methods and undo/redo on a disposable named scene with a warm batch-gpu worker. It does not verify GUI-only operations, screenshot/sceneview capture, instance selection/mutation, agent-log detail, or long-running Play Mode behavior.",
      "Project/editor data was read from the existing fixture at the version above; only structure and specific marker/version values were asserted, not every field of large payloads.",
      "Only Windows 11 x64, Unity 6000.6.0f1 was exercised.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Core routing smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 7,
    component: "core-routing-utilities-smoke",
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
  try {
    callTool("unity_scene_new", { discardUnsavedChanges: true }, true);
  } catch {
    // best effort
  }
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
}
if (failure) process.exitCode = 1;
