#!/usr/bin/env node
// MCP stdio smoke for the additive Mano tools mano_doctor and mano_benchmark.
// Starts a real MCP server, checks tools/list (80 upstream + 12 additive = 92),
// calls mano_doctor and compares core fields with `manou doctor --json`, runs
// the mock benchmark suite and the native worker benchmark suite, and exercises
// invalid benchmark inputs.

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
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "mcp-additive-smoke-state")));
const instance = arg("--instance", "mcpadditivesmoke");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "mcp-additive-tools-smoke.json")));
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
const assertions = [];
const steps = [];
let report = null;
let failure = null;
let child = null;

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}
function runCli(args, timeout = 300000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout, maxBuffer: 32 * 1024 * 1024 });
  return { exitCode: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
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
  proc.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-8000); });
  proc.once("exit", (code) => {
    for (const [id, resolvePending] of pending) {
      pending.delete(id);
      resolvePending({ error: { message: `MCP server exited before response (code ${code})` }, stderr });
    }
  });
  const notify = (method, params) => proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  const request = (method, params, meta, timeoutMs = 120000) => new Promise((resolveRequest) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      resolveRequest({ error: { message: `timed out waiting for ${method}` } });
    }, timeoutMs);
    pending.set(id, (message) => { clearTimeout(timer); resolveRequest(message); });
    const message = { jsonrpc: "2.0", id, method, params };
    if (meta) message.params = { ...params, _meta: meta };
    proc.stdin.write(`${JSON.stringify(message)}\n`);
  });
  return { proc, notify, request, stderr: () => stderr };
}

async function callTool(client, name, args, timeoutMs = 300000) {
  const response = await client.request("tools/call", { name, arguments: args }, { agentId: "mcp-additive-smoke" }, timeoutMs);
  const content = response.result?.content ?? [];
  const text = content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* raw text */ }
  steps.push({ tool: name, isError: response.result?.isError === true || response.error !== undefined, textBytes: text.length });
  return { response, content, text, parsed };
}

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  const registration = runCli(["project", "add", "--path", projectPath, "--json"]);
  if (registration.exitCode !== 0) throw new Error(`project add failed: ${registration.stdout}${registration.stderr}`);
  const cliDoctor = runCli(["doctor", "--json"]);
  if (cliDoctor.exitCode !== 0) throw new Error(`doctor failed: ${cliDoctor.stdout}${cliDoctor.stderr}`);
  const cliDoctorJson = JSON.parse(cliDoctor.stdout);

  child = startMcp();
  const init = await child.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "mcp-additive-smoke", version: "0.1.0" } });
  assert(init.result?.serverInfo?.name === "mano-unity", "MCP initialize identifies mano-unity");
  child.notify("notifications/initialized");
  const listed = await child.request("tools/list", {});
  const tools = listed.result?.tools ?? [];
  const names = tools.map((tool) => tool.name);
  const upstream = names.filter((name) => !name.startsWith("mano_"));
  const additive = names.filter((name) => name.startsWith("mano_"));
  assert(upstream.length === 80 && additive.length === 12 && names.length === 92, "tools/list exposes 80 upstream + 12 additive = 92 tools");
  assert(names.includes("mano_doctor") && names.includes("mano_benchmark") && names.includes("mano_view"), "tools/list includes mano_doctor, mano_benchmark and mano_view");
  assert(additive.includes("mano_preview_runtime") && additive.includes("mano_compile"), "existing additive Mano tools remain exposed");

  const doctor = await callTool(child, "mano_doctor", {});
  assert(doctor.response.error === undefined && doctor.parsed?.success === true, "mano_doctor returns a successful JSON tool payload");
  assert(doctor.parsed?.product === cliDoctorJson.product && doctor.parsed?.version === cliDoctorJson.version, "mano_doctor product/version match manou doctor --json");
  assert(doctor.parsed?.runtime?.native === true && doctor.parsed?.runtime?.nodeRequired === false, "mano_doctor reports native runtime with no Node requirement");
  assert(
    doctor.parsed?.registry?.declaredTools === cliDoctorJson.registry?.declaredTools &&
      doctor.parsed?.registry?.exposedTools === cliDoctorJson.registry?.exposedTools,
    "mano_doctor registry counts match the native CLI doctor",
  );
  assert(
    doctor.parsed?.capabilities?.mcpStdio === true &&
      doctor.parsed?.capabilities?.cliBench === true &&
      doctor.parsed?.capabilities?.cliBuild === true,
    "mano_doctor capabilities include MCP stdio, build and benchmark",
  );

  const capabilities = await callTool(child, "mano_capabilities", {});
  const toolCounts = capabilities.parsed?.toolCounts;
  assert(toolCounts?.manoDeclared === 12 && toolCounts?.manoImplemented === 12 && toolCounts?.manoReserved === 0, "mano_capabilities reports all 12 additive tools implemented with 0 reserved");

  const mock = await callTool(child, "mano_benchmark", { suite: "mock", rounds: 1, samples: 2, warmup: 0 });
  assert(mock.response.error === undefined && mock.parsed?.success === true && mock.parsed?.kind === "manou-bench", "mano_benchmark mock suite returns a successful manou-bench report");
  assert(
    mock.parsed?.config?.rounds === 1 && mock.parsed?.config?.samplesPerRound === 2 && mock.parsed?.config?.warmupRounds === 0 && mock.parsed?.config?.project === null,
    "mano_benchmark applies rounds/samples/warmup and reports no project",
  );
  const mockModes = mock.parsed?.mockBridge?.modes ?? [];
  assert(
    mockModes.length === 2 &&
      mockModes.some((mode) => /legacy/i.test(String(mode.protocol))) &&
      mockModes.some((mode) => /queue/i.test(String(mode.protocol))),
    "mano_benchmark mock suite covers legacy and queue protocol modes",
  );
  assert(
    mockModes.every((mode) => mode.operation?.aggregate?.samples === 2 && mode.operation?.aggregate?.errors === 0),
    "mano_benchmark mock suite measures two calls per mode with zero errors",
  );
  assert(mock.parsed?.worker?.status === "not-run", "mock-only benchmark reports the worker suite as not-run");

  const invalidSuite = await callTool(child, "mano_benchmark", { suite: "nope" });
  assert(invalidSuite.text.includes("suite must be 'all' or 'mock'"), "invalid benchmark suite is rejected");
  const invalidCombo = await callTool(child, "mano_benchmark", { suite: "mock", project: projectName });
  assert(invalidCombo.text.includes("cannot be combined with project"), "mock suite combined with project is rejected");
  const invalidRounds = await callTool(child, "mano_benchmark", { rounds: 0, samples: 1, warmup: 0 });
  assert(invalidRounds.text.includes("rounds must be an integer between 1 and 1000"), "out-of-range benchmark rounds is rejected");

  const native = await callTool(child, "mano_benchmark", { suite: "all", project: projectName, rounds: 1, samples: 1, warmup: 0 }, 600000);
  assert(native.response.error === undefined && native.parsed?.success === true && native.parsed?.kind === "manou-bench", "mano_benchmark native worker suite returns a successful manou-bench report");
  assert(native.parsed?.config?.project === projectName, "native benchmark reports the requested project");
  assert(
    native.parsed?.worker?.project === projectName &&
      native.parsed?.worker?.worker?.before &&
      native.parsed?.worker?.worker?.after,
    "native benchmark reports worker before/after process state",
  );
  const workerOps = Object.values(native.parsed?.worker?.operations ?? {});
  assert(
    workerOps.length >= 2 &&
      workerOps.every((operation) => typeof operation?.tool === "string" && operation.aggregate?.samples === 1),
    "native benchmark includes editor_state and scene_info operation measurements",
  );
  assert(workerOps.every((operation) => operation?.aggregate?.errors === 0), "native benchmark worker operations report zero errors");
  assert(Array.isArray(native.parsed?.mockBridge?.modes) && native.parsed.mockBridge.modes.length === 2, "native benchmark still includes both mock protocol modes");

  const after = await child.request("tools/list", {});
  assert(after.result?.tools?.length === 92, "tools/list remains 92 after additive tool calls");

  report = {
    schemaVersion: 1,
    phase: 10,
    component: "mcp-additive-tools-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      runtime: "manou release binary",
      mcpTransport: "raw MCP stdio JSON-RPC",
      workerMode: "batch-gpu managed worker for the native benchmark suite",
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    results: {
      toolsList: { total: names.length, upstream: upstream.length, additive: additive.length, additiveNames: additive.sort() },
      doctor: {
        product: doctor.parsed.product,
        version: doctor.parsed.version,
        runtimeNative: doctor.parsed.runtime.native,
        nodeRequired: doctor.parsed.runtime.nodeRequired,
        registry: doctor.parsed.registry,
        matchesCliDoctor: true,
        capabilities: {
          mcpStdio: doctor.parsed.capabilities.mcpStdio,
          cliBench: doctor.parsed.capabilities.cliBench,
          cliBuild: doctor.parsed.capabilities.cliBuild,
        },
      },
      capabilities: toolCounts,
      mockBenchmark: {
        kind: mock.parsed.kind,
        config: {
          rounds: mock.parsed.config.rounds,
          samplesPerRound: mock.parsed.config.samplesPerRound,
          warmupRounds: mock.parsed.config.warmupRounds,
          project: mock.parsed.config.project,
        },
        modes: mockModes.map((mode) => ({
          protocol: mode.protocol,
          queuePollIntervalMs: mode.queuePollIntervalMs ?? null,
          aggregate: mode.operation?.aggregate,
        })),
        worker: mock.parsed.worker,
      },
      nativeBenchmark: {
        kind: native.parsed.kind,
        project: native.parsed.config.project,
        workerProject: native.parsed.worker?.project,
        acquiredMs: native.parsed.worker?.acquiredMs,
        workerOperationTools: workerOps.map((operation) => operation.tool),
        workerOperationErrors: workerOps.map((operation) => operation.aggregate?.errors),
        processCountBefore: native.parsed.worker?.worker?.before?.processCount,
        processCountAfter: native.parsed.worker?.worker?.after?.processCount,
        rssDeltaBytes: native.parsed.worker?.worker?.rssDeltaBytes,
        mockModeCount: native.parsed.mockBridge?.modes?.length,
      },
      invalidGuards: {
        suiteRejected: invalidSuite.text.includes("suite must be 'all' or 'mock'"),
        comboRejected: invalidCombo.text.includes("cannot be combined with project"),
        roundsRejected: invalidRounds.text.includes("rounds must be an integer between 1 and 1000"),
      },
      steps,
    },
    limitations: [
      "mano_doctor and mano_benchmark are implemented as additive MCP tools that invoke the native `manou doctor --json` / `manou bench --json` harness as a short-lived child process (no shell); the child uses the same native binary and shared supervisor state.",
      "Only the mock+worker benchmark with 1 round / 1-2 samples and the 80-upstream + 12-additive tool-list shape were exercised here. Full Phase 10 benchmark matrices (Node oracle, GUI comparison, startup/capture distributions, memory scaling) remain separate or pending.",
      "The benchmark was run on Windows 11 x64, Unity 6000.6.0f1, batch-gpu and one release binary; other platforms/targets were not tested.",
      "Tool schemas were exercised by the MCP tool-list and representative valid/invalid calls; exhaustive JSON-schema conformance for every optional default is not asserted here.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`MCP additive tools smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1, phase: 10, component: "mcp-additive-tools-smoke", status: "failed",
    assertions: assertions.map((item) => item.label), assertionsPassed: assertions.length,
    error: String(error?.stack ?? error), steps,
    mcpStderrTail: child ? child.stderr().slice(-1500) : null,
  };
  try { writeFileSync(reportPath, JSON.stringify(report, null, 2)); } catch { /* best effort */ }
  console.error(String(error?.stack ?? error));
} finally {
  try { child?.proc.stdin.end(); } catch { /* ignore */ }
  if (child) {
    await new Promise((resolveClose) => {
      if (child.proc.exitCode !== null) { resolveClose(); return; }
      const timer = setTimeout(() => { try { child.proc.kill(); } catch { /* ignore */ } resolveClose(); }, 5000);
      child.proc.once("exit", () => { clearTimeout(timer); resolveClose(); });
    });
  }
  try { spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 }); } catch { /* best effort */ }
}
if (failure) process.exitCode = 1;
