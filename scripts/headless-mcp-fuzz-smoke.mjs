#!/usr/bin/env node
// Deterministic malformed-input and framing robustness smoke for the native
// MCP stdio server. Sends malformed JSON, invalid JSON-RPC shapes, bad tool
// arguments, deep nesting, duplicate keys, Unicode methods, notifications,
// a JSON-RPC batch array and a 200-request rapid burst, then proves the server
// still answers valid requests. No Unity worker or Node runtime is required by
// the server under test.

import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const exe = resolve(arg("--exe", join(process.cwd(), "target", "release", "manou.exe")));
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "mcp-fuzz-state")));
const instance = arg("--instance", "mcpfuzz");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "mcp-fuzz-smoke.json")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "300000",
};
const assertions = [];
const caseResults = [];
let report = null;
let failure = null;
let child = null;
let nextProbeId = 1;
const pending = new Map();
let stdoutNoise = [];

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}
function startServer() {
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  const proc = spawn(exe, ["mcp", "serve"], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let buffer = "";
  let stderr = "";
  proc.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index < 0) break;
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        stdoutNoise.push(line.slice(0, 200));
        continue;
      }
      if (message.id !== undefined && pending.has(message.id)) {
        const resolvePending = pending.get(message.id);
        pending.delete(message.id);
        resolvePending(message);
        continue;
      }
      if (message.id !== undefined) {
        // Unmatched response (for example a JSON-RPC parse error with id null);
        // record it without failing.
        caseResults.push({ unsolicited: message.error ?? message.result ?? null });
      }
    }
  });
  proc.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-8000); });
  proc.once("exit", (code) => {
    for (const [id, resolvePending] of pending) {
      pending.delete(id);
      resolvePending({ __closed: true, code });
    }
  });
  return { proc, stderr: () => stderr };
}
function sendRaw(server, line) {
  server.proc.stdin.write(`${line}\n`);
}
async function waitFor(id, timeoutMs = 5000) {
  const response = await Promise.race([
    new Promise((resolvePending) => pending.set(id, resolvePending)),
    sleep(timeoutMs).then(() => ({ __timeout: true })),
  ]);
  if (response && (response.__timeout || response.__closed)) {
    pending.delete(id);
  }
  return response;
}
function sendRequest(server, method, params, id) {
  const message = { jsonrpc: "2.0", id, method };
  if (params !== undefined) message.params = params;
  sendRaw(server, JSON.stringify(message));
  return waitFor(id);
}
async function probePing(server) {
  const id = nextProbeId++;
  const response = await sendRequest(server, "ping", undefined, id);
  return response && !response.error && response.result !== undefined;
}

try {
  child = startServer();
  const server = child;
  const initId = nextProbeId++;
  const init = await sendRequest(server, "initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "mcp-fuzz-smoke", version: "0.1.0" },
  }, initId);
  assert(init?.result?.serverInfo?.name === "mano-unity", "server initializes over MCP stdio");
  sendRaw(server, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));

  const deepParams = `${"[".repeat(200)}0${"]".repeat(200)}`;
  const hugeMethod = "x".repeat(65536);
  const cases = [
    { name: "invalid-json", raw: "{not-json}", expectId: null },
    { name: "json-array-not-object", raw: "[]", expectId: null },
    { name: "unknown-method", raw: JSON.stringify({ jsonrpc: "2.0", id: 9001, method: "fuzz/unknown" }), expectId: 9001 },
    { name: "method-wrong-type", raw: JSON.stringify({ jsonrpc: "2.0", id: 9002, method: 123 }), expectId: null },
    { name: "missing-method", raw: JSON.stringify({ jsonrpc: "2.0", id: 9003 }), expectId: null },
    { name: "notification-ping", raw: JSON.stringify({ jsonrpc: "2.0", method: "ping" }), expectId: null },
    { name: "tools-call-missing-name", raw: JSON.stringify({ jsonrpc: "2.0", id: 9004, method: "tools/call", params: { arguments: {} } }), expectId: 9004 },
    { name: "tools-call-name-number", raw: JSON.stringify({ jsonrpc: "2.0", id: 9005, method: "tools/call", params: { name: 42, arguments: {} } }), expectId: null },
    { name: "unknown-tool", raw: JSON.stringify({ jsonrpc: "2.0", id: 9006, method: "tools/call", params: { name: "unity_does_not_exist", arguments: {} } }), expectId: 9006 },
    { name: "tools-call-arguments-array", raw: JSON.stringify({ jsonrpc: "2.0", id: 9007, method: "tools/call", params: { name: "mano_project", arguments: [] } }), expectId: null },
    { name: "mano-project-missing-action", raw: JSON.stringify({ jsonrpc: "2.0", id: 9008, method: "tools/call", params: { name: "mano_project", arguments: {} } }), expectId: 9008 },
    { name: "deep-nesting", raw: `{"jsonrpc":"2.0","id":9009,"method":"ping","params":${deepParams}}`, expectId: null },
    { name: "trailing-garbage", raw: '{"jsonrpc":"2.0","id":9010,"method":"ping"} trailing', expectId: null },
    { name: "huge-method-name", raw: JSON.stringify({ jsonrpc: "2.0", id: 9011, method: hugeMethod }), expectId: null },
    { name: "duplicate-method-key", raw: '{"jsonrpc":"2.0","id":9012,"method":"ping","method":"tools/list"}', expectId: null },
    { name: "unicode-method", raw: JSON.stringify({ jsonrpc: "2.0", id: 9013, method: "méthod-🙂-方法" }), expectId: null },
    { name: "batch-array", raw: '[{"jsonrpc":"2.0","id":9014,"method":"ping"}]', expectId: null },
  ];
  for (const testCase of cases) {
    // For requests with IDs, register a waiter before writing so a fast
    // response cannot race the stdout pump.
    let responsePromise = null;
    if (testCase.expectId !== null) {
      responsePromise = new Promise((resolveResponse) => pending.set(testCase.expectId, resolveResponse));
      sendRaw(server, testCase.raw);
      const response = await Promise.race([responsePromise, sleep(5000).then(() => ({ __timeout: true }))]);
      if (response && response.__timeout) pending.delete(testCase.expectId);
      const validEnvelope = response && response.jsonrpc === "2.0" && (response.error !== undefined || response.result !== undefined);
      assert(validEnvelope, `${testCase.name} receives a JSON-RPC result or error without crashing`);
      caseResults.push({ name: testCase.name, kind: response.error !== undefined ? "error" : "result" });
    } else {
      sendRaw(server, testCase.raw);
      await sleep(100);
      caseResults.push({ name: testCase.name, kind: "no-response-expected" });
    }
    assert(await probePing(server), `${testCase.name} leaves the server responsive to ping`);
  }

  const burstCount = 200;
  const burstIds = Array.from({ length: burstCount }, (_, index) => 10000 + index);
  const burstPromises = burstIds.map((id) => new Promise((resolveBurst) => pending.set(id, resolveBurst)));
  for (const id of burstIds) {
    sendRaw(server, JSON.stringify({ jsonrpc: "2.0", id, method: "ping" }));
  }
  const burstResponses = await Promise.race([
    Promise.all(burstPromises),
    sleep(10000).then(() => null),
  ]);
  assert(Array.isArray(burstResponses) && burstResponses.length === burstCount, "a 200-request rapid ping burst receives all responses");
  assert(burstResponses.every((response) => response?.result !== undefined && response.error === undefined), "every burst ping returns a successful result");

  const listId = nextProbeId++;
  const toolsList = await sendRequest(server, "tools/list", {}, listId);
  const toolCount = toolsList?.result?.tools?.length ?? 0;
  assert(toolCount === 92, "tools/list still returns 92 tools after malformed traffic");

  const capId = nextProbeId++;
  const caps = await sendRequest(server, "tools/call", { name: "mano_capabilities", arguments: {} }, capId);
  const capText = (caps?.result?.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
  let capJson = null;
  try { capJson = JSON.parse(capText); } catch { /* handled by assertion */ }
  assert(capJson?.success === true && capJson?.toolCounts?.manoImplemented === 12, "mano_capabilities still answers correctly after malformed traffic");
  assert(stdoutNoise.length === 0, "stdout contains only JSON-RPC frames (no parser/debug noise)");
  assert(server.proc.exitCode === null, "server process remains alive after fuzz traffic");

  report = {
    schemaVersion: 1,
    phase: 10,
    component: "mcp-fuzz-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      runtime: "manou release binary",
      transport: "raw MCP stdio newline-delimited JSON-RPC",
      unityRequired: false,
      nodeRequiredByServer: false,
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    results: {
      malformedCases: caseResults.filter((item) => item.name),
      malformedResponseKinds: caseResults.filter((item) => item.name).map((item) => ({ name: item.name, kind: item.kind })),
      livenessProbes: cases.length,
      rapidBurst: { requests: burstCount, responses: burstResponses?.length ?? 0 },
      toolsListAfterFuzz: toolCount,
      capabilitiesAfterFuzz: { manoImplemented: capJson?.toolCounts?.manoImplemented ?? null, manoReserved: capJson?.toolCounts?.manoReserved ?? null },
      stdoutNoiseFrames: stdoutNoise.length,
    },
    limitations: [
      "This is a deterministic malformed-input/framing smoke, not a coverage-guided fuzzer (no cargo-fuzz/libFuzzer). It covers 17 malformed/edge frames plus a 200-request burst and liveness probes.",
      "It exercises MCP stdio framing/tool validation and local-handler paths only; no Unity worker/bridge, queue protocol, filesystem path traversal, HTTP request bodies or resource reads were fuzzed here.",
      "Only Windows 11 x64 and the current release binary were tested; no memory sanitizer/ASAN run or long-duration soak was performed.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`MCP fuzz smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1, phase: 10, component: "mcp-fuzz-smoke", status: "failed",
    assertions: assertions.map((item) => item.label), assertionsPassed: assertions.length,
    error: String(error?.stack ?? error), caseResults,
    stdoutNoiseFrames: stdoutNoise.length,
    stderrTail: child ? child.stderr().slice(-1500) : null,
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
}
if (failure) process.exitCode = 1;
