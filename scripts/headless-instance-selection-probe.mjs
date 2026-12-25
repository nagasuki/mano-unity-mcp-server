#!/usr/bin/env node
// Records the headless limitation of unity_select_instance: a ready managed
// batch-gpu worker is controlled through daemon/project routing and is not
// returned by the interactive instance registry query used by the instance
// tools. The report status is "blocked" (the observed limitation), while every
// expectation probe below must match.

import { spawn, spawnSync } from "node:child_process";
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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "instance-selection-probe-state")));
const instance = arg("--instance", "instanceselectionprobe");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "instance-selection-headless-probe.json")));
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
const probes = [];
let child = null;
let report = null;
let failure = null;

function expect(condition, label) {
  probes.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`probe failed: ${label}`);
}
function runCli(args, timeout = 300000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout, maxBuffer: 32 * 1024 * 1024 });
  return { exitCode: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
}
function parseContent(content) {
  const text = (content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* raw */ }
  return { text, parsed };
}
function startMcp() {
  const proc = spawn(exe, ["mcp", "serve"], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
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
      resolvePending({ error: { message: `MCP server closed (${code})` } });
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

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  const registration = runCli(["project", "add", "--path", projectPath, "--json"]);
  if (registration.exitCode !== 0) throw new Error(`project add failed: ${registration.stdout}${registration.stderr}`);
  const worker = runCli(["worker", "start", "--project", projectName, "--mode", "batch-gpu", "--policy", "warm", "--json"], 1500000);
  if (worker.exitCode !== 0) throw new Error(`worker start failed: ${worker.stdout}${worker.stderr}`);
  let workerJson = null;
  for (const line of worker.stdout.split(/\r?\n/).reverse()) {
    try {
      const parsed = JSON.parse(line);
      if (parsed.worker) { workerJson = parsed; break; }
    } catch { /* next */ }
  }
  expect(workerJson?.worker?.state === "READY", "managed batch-gpu worker is READY before MCP instance probing");
  const port = Number(workerJson.worker.port);
  expect(Number.isInteger(port) && port > 0 && port <= 65535, "managed worker port is available");
  const status = runCli(["worker", "status", "--project", projectName, "--json"]);
  expect(status.exitCode === 0 && status.stdout.includes('"state":"READY"'), "worker.status confirms READY after starting the MCP session");

  child = startMcp();
  const init = await child.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "instance-selection-probe", version: "0.1.0" } });
  expect(init.result?.serverInfo?.name === "mano-unity", "MCP initialize identifies mano-unity");
  child.notify("notifications/initialized");
  const list = await child.request("tools/list", {});
  const names = (list.result?.tools ?? []).map((tool) => tool.name);
  expect(names.length === 92 && names.includes("unity_list_instances") && names.includes("unity_select_instance"), "MCP tools/list exposes instance tools among 92 tools");

  const meta = { agentId: "instance-selection-probe" };
  const callTool = async (name, args) => {
    const response = await child.request("tools/call", { name, arguments: args, _meta: meta });
    return { response, ...parseContent(response.result?.content) };
  };
  const listedInstances = await callTool("unity_list_instances", {});
  const listData = listedInstances.parsed?.data ?? listedInstances.parsed;
  expect(
    listedInstances.response.result?.isError !== true &&
      listData?.totalCount === 0 &&
      Array.isArray(listData?.instances) &&
      listData.instances.length === 0 &&
      /No Unity Editor instances found/i.test(String(listData?.message ?? "")),
    "unity_list_instances returns no discoverable Editor instances while the managed worker is READY",
  );
  const selected = await callTool("unity_select_instance", { port, projectName });
  const selectData = selected.parsed?.data ?? selected.parsed;
  expect(
    selectData?.success === false &&
      /No Unity instance found on port/i.test(String(selectData?.error ?? selected.text)),
    "unity_select_instance by the managed worker port refuses selection (no interactive registry entry)",
  );
  const selectedByName = await callTool("unity_select_instance", { projectName });
  const selectByNameData = selectedByName.parsed?.data ?? selectedByName.parsed;
  expect(
    selectByNameData?.success === false &&
      /No running instance named/i.test(String(selectByNameData?.error ?? selectedByName.text)),
    "unity_select_instance by projectName refuses selection (no interactive registry entry)",
  );

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "instance-selection-headless-probe",
    status: "blocked",
    blockedTool: "unity_select_instance",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      workerMode: "batch-gpu managed worker, warm policy, READY",
      runtime: "manou release binary",
    },
    probes: probes.map((item) => item.label),
    probesPassed: probes.length,
    results: {
      managedWorker: { project: workerJson.worker.project, port, state: workerJson.worker.state },
      listInstances: { totalCount: listData?.totalCount, instances: listData?.instances, message: listData?.message },
      selectByPort: { success: selectData?.success, error: selectData?.error },
      selectByProjectName: { success: selectByNameData?.success, error: selectByNameData?.error },
    },
    reason: "Headless managed batch workers are leased and selected by the shared supervisor via MCP _meta.project; they are intentionally addressed through daemon routing rather than the interactive Editor instance registry used by unity_list_instances/unity_select_instance. No interactive Unity Editor GUI is permitted in this headless workflow.",
    limitations: [
      "No interactive Unity Editor was launched (headless-only objective). The probe records that managed workers are not selectable through unity_select_instance; GUI-mode success would require a separate opt-in interactive Editor session.",
      "Only one managed worker on Windows 11 x64 / Unity 6000.6.0f1 was probed; multi-editor selection in GUI mode remains unverified.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Instance selection headless probe recorded as blocked: ${probes.length} probes matched`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1, phase: 7, component: "instance-selection-headless-probe", status: "failed",
    probes: probes.map((item) => item.label), probesPassed: probes.length,
    error: String(error?.stack ?? error),
    stderrTail: child ? child.stderr().slice(-1200) : null,
  };
  try { writeFileSync(reportPath, JSON.stringify(report, null, 2)); } catch { /* best effort */ }
  console.error(String(error?.stack ?? error));
} finally {
  try { child?.proc.stdin.end(); } catch { /* ignore */ }
  if (child) {
    await new Promise((resolveClose) => {
      if (child.proc.exitCode !== null) { resolveClose(); return; }
      const timer = setTimeout(() => { try { child.proc.kill(); } catch { /* ignore */ } resolveClose(); }, 4000);
      child.proc.once("exit", () => { clearTimeout(timer); resolveClose(); });
    });
  }
  try { runCli(["daemon", "stop", "--discard-unsaved", "--json"], 120000); } catch { /* best effort */ }
}
if (failure) process.exitCode = 1;
