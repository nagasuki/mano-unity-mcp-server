#!/usr/bin/env node
// Shader Graph editing + Input System composite-binding smoke on the optional
// fixture: create/open graph, list subgraphs, add nodes, read nodes/edges,
// connect, set a node property, disconnect, remove nodes; create an input
// action and a 2DVector WASD composite binding and read it back.
//
// Usage: node scripts/headless-shadergraph-editing-smoke.mjs --exe <manou.exe> --project <optional-fixture> --report <json>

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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-shadergraph-state")));
const instance = arg("--instance", "headlessshadergraph");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-shadergraph-editing-smoke.json")));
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
const graphPath = `Assets/ManoSGEditing-${runId}.shadergraph`;
const inputPath = `Assets/ManoSGInput-${runId}.inputactions`;
const scenePath = "Assets/ManoSGEditingSmokeScene.unity";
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
  const text = (Array.isArray(outer?.content) ? outer.content : [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
  steps.push({ tool, isError: outer?.isError === true || result.exitCode !== 0, exitCode: result.exitCode, resultBytes: text.length });
  if ((result.exitCode !== 0 || outer?.isError === true || !outer) && !allowError) {
    throw new Error(`${tool} failed (exit ${result.exitCode}): ${result.stdout.slice(0, 800)} ${result.stderr.slice(0, 400)}`);
  }
  return { outer, text };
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

  const shaderStatus = callTool("unity_shadergraph_status");
  assert(shaderStatus.shaderGraphInstalled === true && shaderStatus.vfxGraphInstalled === false, "Shader Graph is installed (VFX Graph absent)");
  const created = callTool("unity_shadergraph_create", { path: graphPath, template: "blank", overwrite: true });
  assert(created.success === true && created.assetPath === graphPath && created.template === "blank", "blank Shader Graph asset is created");
  const emptyNodes = callTool("unity_shadergraph_get_nodes", { path: graphPath });
  assert(emptyNodes.nodeCount === 0 && Array.isArray(emptyNodes.nodes) && emptyNodes.nodes.length === 0, "fresh blank graph has no serialized nodes");
  const opened = callTool("unity_shadergraph_open", { path: graphPath });
  assert(opened.success === true && opened.assetPath === graphPath, "open reports success for the graph asset");
  const subgraphs = callTool("unity_shadergraph_list_subgraphs");
  assert(subgraphs.count >= 40 && Array.isArray(subgraphs.subGraphs) && subgraphs.subGraphs.length > 0, "Shader Graph subgraph catalog returns installed subgraphs");
  assert(subgraphs.subGraphs.every((item) => typeof item.assetPath === "string" && item.assetPath.endsWith(".shadersubgraph") && typeof item.name === "string"), "subgraph catalog entries have asset paths and names");

  const add = callTool("unity_shadergraph_add_node", { path: graphPath, nodeType: "Add", positionX: 0, positionY: 0 });
  const multiply = callTool("unity_shadergraph_add_node", { path: graphPath, nodeType: "Multiply", positionX: 200, positionY: 0 });
  assert(add.success === true && typeof add.nodeId === "string" && add.nodeType === "Add" && add.position?.x === 0, "add-node adds an Add node at the requested position");
  assert(multiply.success === true && typeof multiply.nodeId === "string" && multiply.nodeType === "Multiply" && multiply.position?.x === 200, "add-node adds a Multiply node at the requested position");
  let nodes = callTool("unity_shadergraph_get_nodes", { path: graphPath });
  assert(nodes.nodeCount === 8 && Array.isArray(nodes.nodes), "get-nodes lists node and slot objects after adding two nodes");
  const addNode = nodes.nodes.find((node) => node.objectId === add.nodeId);
  const multiplyNode = nodes.nodes.find((node) => node.objectId === multiply.nodeId);
  assert(addNode?.type === "UnityEditor.ShaderGraph.AddNode" && multiplyNode?.type === "UnityEditor.ShaderGraph.MultiplyNode", "get-nodes reports the AddNode and MultiplyNode types and ids");
  assert(nodes.nodes.some((node) => node.type?.includes("MaterialSlot")), "get-nodes exposes serialized slot objects");

  const connected = callTool("unity_shadergraph_connect", { path: graphPath, outputNodeId: add.nodeId, outputSlotId: 2, inputNodeId: multiply.nodeId, inputSlotId: 0 });
  assert(connected.success === true && connected.outputNodeId === add.nodeId && connected.outputSlotId === 2 && connected.inputNodeId === multiply.nodeId && connected.inputSlotId === 0, "connect accepts Add output slot 2 to Multiply input slot 0");
  let edges = callTool("unity_shadergraph_get_edges", { path: graphPath });
  assert(edges.edgeCount === 1 && Array.isArray(edges.edges) && edges.edges.length === 1, "get-edges reports one edge after connect");
  const edge = edges.edges[0];
  assert(edge.outputNodeId === add.nodeId && edge.outputSlotId === 2 && edge.inputNodeId === multiply.nodeId && edge.inputSlotId === 0, "get-edges returns the exact connected slot tuple");

  const propertySet = callTool("unity_shadergraph_set_node_property", { path: graphPath, nodeId: add.nodeId, propertyName: "m_Precision", value: "1" });
  assert(propertySet.success === true && propertySet.nodeId === add.nodeId && propertySet.propertyName === "m_Precision" && propertySet.value === "1", "set-node-property updates m_Precision on the Add node");
  nodes = callTool("unity_shadergraph_get_nodes", { path: graphPath });
  assert(nodes.nodeCount === 8 && nodes.nodes.some((node) => node.objectId === add.nodeId), "graph remains loadable after setting a node property");

  const disconnected = callTool("unity_shadergraph_disconnect", { path: graphPath, outputNodeId: add.nodeId, outputSlotId: 2, inputNodeId: multiply.nodeId, inputSlotId: 0 });
  assert(disconnected.success === true && disconnected.removedEdges === 1, "disconnect removes the connected edge");
  edges = callTool("unity_shadergraph_get_edges", { path: graphPath });
  assert(edges.edgeCount === 0 && edges.edges.length === 0, "get-edges reports no edges after disconnect");

  const removedMultiply = callTool("unity_shadergraph_remove_node", { path: graphPath, nodeId: multiply.nodeId });
  assert(removedMultiply.success === true && removedMultiply.removedNodeId === multiply.nodeId, "remove-node removes the Multiply node");
  nodes = callTool("unity_shadergraph_get_nodes", { path: graphPath });
  assert(nodes.nodeCount === 4 && !nodes.nodes.some((node) => node.objectId === multiply.nodeId), "Multiply node and its slots are absent after removal");
  const removedAdd = callTool("unity_shadergraph_remove_node", { path: graphPath, nodeId: add.nodeId });
  assert(removedAdd.success === true && removedAdd.removedNodeId === add.nodeId, "remove-node removes the Add node");
  nodes = callTool("unity_shadergraph_get_nodes", { path: graphPath });
  assert(nodes.nodeCount === 0, "graph is empty after removing both nodes");
  results.shaderGraph = { installed: shaderStatus.shaderGraphInstalled, subgraphCount: subgraphs.count, addNodeId: add.nodeId, multiplyNodeId: multiply.nodeId, edgeTuple: { outputSlot: 2, inputSlot: 0 }, propertySet: "m_Precision=1", connectDisconnectRoundTrip: true, nodesRemoved: true };

  invokeTool("unity_asset_delete", { path: inputPath }, true);
  const inputCreated = callTool("unity_input_create", { path: inputPath, name: "ManoSGInput", maps: [{ name: "Gameplay" }] });
  assert(inputCreated.success === true && inputCreated.path === inputPath && inputCreated.maps === 1, "Input System fixture asset is created");
  const inputAction = callTool("unity_input_add_action", { path: inputPath, mapName: "Gameplay", actionName: "Move", actionType: "Value", expectedControlType: "Vector2" });
  assert(inputAction.success === true && inputAction.actionName === "Move", "Value action Move is added to Gameplay");
  const composite = callTool("unity_input_add_composite_binding", {
    path: inputPath,
    mapName: "Gameplay",
    actionName: "Move",
    compositeName: "WASD",
    compositeType: "2DVector",
    parts: [
      { name: "up", path: "<Keyboard>/w" },
      { name: "down", path: "<Keyboard>/s" },
      { name: "left", path: "<Keyboard>/a" },
      { name: "right", path: "<Keyboard>/d" },
    ],
  });
  assert(composite.success === true && composite.compositeName === "WASD" && composite.actionName === "Move", "2DVector composite binding WASD is added");
  const inputInfo = callTool("unity_input_info", { path: inputPath });
  const gameplay = inputInfo.maps.find((map) => map.name === "Gameplay");
  const compositeBinding = gameplay?.bindings?.find((binding) => binding.isComposite === true);
  const compositeParts = (gameplay?.bindings ?? []).filter((binding) => binding.isPartOfComposite === true);
  assert(gameplay?.bindingCount === 5 && gameplay?.actions?.[0]?.expectedControlType === "Vector2", "input info reports five bindings and a Vector2 Move action");
  assert(compositeBinding?.name === "WASD" && compositeBinding?.path === "2DVector", "input info reports the composite binding name/type");
  assert(compositeParts.length === 4 && compositeParts.map((part) => part.name).join(",") === "up,down,left,right" && compositeParts.every((part) => part.path.startsWith("<Keyboard>/")), "input info lists the four composite parts with keyboard paths");
  results.inputComposite = { bindingCount: gameplay?.bindingCount, compositeName: compositeBinding?.name, compositePath: compositeBinding?.path, partNames: compositeParts.map((part) => part.name) };

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "shadergraph-editing-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      mode: "batch-gpu managed worker, warm policy",
      frontend: "manou CLI generic call (native Rust routing)",
      optionalPackages: { shaderGraph: "17.6.0", inputSystem: "1.20.2" },
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    results,
    steps,
    limitations: [
      "Shader Graph editing was verified on one blank (targetless) graph using Add and Multiply nodes. URP-target templates, Property-node binding, additional node types, graph compilation/rendering and visual Shader Graph window interaction were not exercised.",
      "The connected edge used Add output slot 2 to Multiply input slot 0; slot-discovery behavior beyond serialized node/slot reads was not exercised.",
      "Input System composite verification used one 2DVector WASD composite; 1DAxis composites, other device paths and player-input behavior were not exercised.",
      "Shader Graph was available through ProBuilder's package dependency; VFX Graph was absent. Only Windows 11 x64 and Unity 6000.6.0f1 were tested.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Shader Graph editing smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 7,
    component: "shadergraph-editing-smoke",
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
  try { invokeTool("unity_asset_delete", { path: graphPath }, true); } catch { /* best effort */ }
  try { invokeTool("unity_asset_delete", { path: inputPath }, true); } catch { /* best effort */ }
  try { invokeTool("unity_scene_new", { discardUnsavedChanges: true }, true); } catch { /* best effort */ }
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
}
if (failure) process.exitCode = 1;
