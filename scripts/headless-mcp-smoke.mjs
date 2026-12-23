#!/usr/bin/env node
// Headless MCP stdio smoke: drive a managed Unity batch worker without an
// interactive Editor by sending JSON-RPC `_meta.project` requests to
// `manou mcp serve`. Verifies scene editing, prefab editing and an EditMode test
// through the real MCP stdio frontend.
//
// Usage: node scripts/headless-mcp-smoke.mjs --exe <manou.exe> --project <fixture> --report <json>

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, basename } from "node:path";
import { createInterface } from "node:readline";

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
  const callTool = async (name, args, timeoutMs = 300000) => {
    const response = await request("tools/call", { name, arguments: args ?? {}, _meta: meta }, timeoutMs);
    const texts = (response.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "");
    const text = texts.join("\n");
    let parsed = null;
    for (const block of texts) {
      const parsedBlocks = jsonStrings(block);
      if (parsedBlocks.length) parsed = parsedBlocks[0];
    }
    const isError = response.isError === true;
    steps.push({ tool: name, isError, resultBytes: text.length, preview: text.slice(0, 240) });
    if (isError) throw new Error(`${name} returned an MCP tool error: ${text}`);
    return { text, parsed };
  };

  const toolList = await request("tools/list", {});
  const exposed = new Set((toolList.tools ?? []).map((tool) => tool.name));
  const upstreamExposed = [...exposed].filter((name) => name.startsWith("unity_"));
  const manoExposed = [...exposed].filter((name) => name.startsWith("mano_"));
  assert(
    upstreamExposed.length === 80 && manoExposed.length === 6 && exposed.size === 86,
    `MCP tools/list exposes 80 pinned upstream tools + 6 additive Mano tools (got ${upstreamExposed.length}+${manoExposed.length})`,
  );
  for (const name of ["mano_project", "mano_worker", "mano_resources", "mano_daemon", "mano_capabilities", "mano_compile"]) {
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

  report = {
    schemaVersion: 1,
    component: "headless-mcp-smoke",
    status: "pass",
    transport: "MCP stdio JSON-RPC via tools/call _meta.project (no interactive Unity Editor)",
    project: projectName,
    projectPath: ".work/phase5-upm-fixture",
    environment: { os: "Windows 11 x64", unity: "6000.6.0f1", workerMode: "batch-gpu", runtime: "manou.exe release", supervisor: "isolated headlessmcp daemon" },
    steps,
    assertions,
    testJob: { jobId, status, summary: findKey(job, "summary") ?? null, tests: findKey(job, "tests") ?? null },
  };
  console.log(`Headless MCP smoke passed: ${assertions.length} assertions, test job ${jobId} ${status}`);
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
