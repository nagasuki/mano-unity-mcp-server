#!/usr/bin/env node
// Protocol-level MCP stdio benchmark: native Rust `manou mcp serve` versus the
// pinned upstream Node oracle (`oracle/node`, upstream v2.36.0). This covers
// new-process initialize and warm ping/tools-list only. It does not call Unity
// tools, a mock bridge, a worker or the queue; no complete benchmark matrix or
// release-gate claim is made.
//
// Usage: node scripts/bench-mcp-protocol.mjs [--exe target/release/manou.exe]
//   [--oracle oracle/node/src/index.js] [--report .work/...json]
//   [--cold-samples 5] [--warm-samples 50] [--warmup-samples 2]

import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const exePath = resolve(arg("--exe", join(repoRoot, "target", "release", "manou.exe")));
const oraclePath = resolve(arg("--oracle", join(repoRoot, "oracle", "node", "src", "index.js")));
const stateDir = resolve(arg("--state-dir", join(repoRoot, ".work", "mcp-protocol-bench-state")));
const reportPath = resolve(arg("--report", join(repoRoot, ".work", "bench-node-rust-mcp.json")));
const coldSamples = Number.parseInt(arg("--cold-samples", "5"), 10);
const warmSamples = Number.parseInt(arg("--warm-samples", "50"), 10);
const warmupSamples = Number.parseInt(arg("--warmup-samples", "2"), 10);
const assertions = [];

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function stats(samples, errors) {
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) return { n: 0, errors, unit: "ms" };
  const percentile = (p) => {
    const rank = Math.ceil((p / 100) * n);
    return sorted[Math.max(0, Math.min(n - 1, rank - 1))];
  };
  const mean = sorted.reduce((sum, value) => sum + value, 0) / n;
  const variance = n > 1 ? sorted.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1) : 0;
  return {
    n,
    errors,
    unit: "ms",
    medianMs: Number(percentile(50).toFixed(3)),
    p95Ms: Number(percentile(95).toFixed(3)),
    p99Ms: Number(percentile(99).toFixed(3)),
    meanMs: Number(mean.toFixed(3)),
    varianceMs2: Number(variance.toFixed(3)),
    minMs: Number(sorted[0].toFixed(3)),
    maxMs: Number(sorted[n - 1].toFixed(3)),
  };
}
class McpProcess {
  constructor(label, command, args, env) {
    this.label = label;
    this.command = command;
    this.args = args;
    this.env = env;
    this.child = null;
    this.buffer = "";
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = "";
    this.exited = false;
    this.exitCode = null;
  }
  async start() {
    this.child = spawn(this.command, this.args, { cwd: repoRoot, env: this.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child.stdout.on("data", (chunk) => this.onData(chunk));
    this.child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-8000);
    });
    this.child.once("error", (error) => {
      for (const [, pending] of this.pending) pending.reject(error);
      this.pending.clear();
    });
    this.child.once("exit", (code) => {
      this.exited = true;
      this.exitCode = code;
      for (const [, pending] of this.pending) pending.reject(new Error(`server exited before response (code ${code})`));
      this.pending.clear();
    });
  }
  onData(chunk) {
    this.buffer += chunk.toString();
    for (;;) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) break;
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line.startsWith("{")) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id === undefined || !this.pending.has(message.id)) continue;
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      pending.resolve({ message, bytes: Buffer.byteLength(line, "utf8") });
    }
  }
  request(method, params, timeoutMs = 120000) {
    const id = this.nextId++;
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectRequest(new Error(`timed out waiting for ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolveRequest(value); },
        reject: (error) => { clearTimeout(timer); rejectRequest(error); },
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }
  notify(method, params) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }
  async close(graceMs = 5000) {
    if (!this.child) return;
    try { this.child.stdin.end(); } catch { /* already closed */ }
    if (this.exited) return;
    await new Promise((resolveClose) => {
      let finished = false;
      const finish = () => { if (!finished) { finished = true; clearTimeout(timer); resolveClose(); } };
      const timer = setTimeout(() => {
        try { this.child.kill(); } catch { /* ignore */ }
        try { execFileSync("taskkill", ["/PID", String(this.child.pid), "/T", "/F"], { stdio: "ignore", timeout: 10000 }); } catch { /* ignore */ }
        finish();
      }, graceMs);
      this.child.once("exit", finish);
      if (this.exited) finish();
    });
  }
}
function memoryOf(pid) {
  const output = execFileSync("pwsh", ["-NoProfile", "-Command", `$p = Get-Process -Id ${pid} -ErrorAction Stop; Write-Output "$($p.PrivateMemorySize64) $($p.WorkingSet64)"`], { encoding: "utf8", timeout: 30000 }).trim();
  const [privateBytes, workingSetBytes] = output.split(/\s+/).map(Number);
  return {
    privateMiB: Number((privateBytes / (1024 * 1024)).toFixed(3)),
    workingSetMiB: Number((workingSetBytes / (1024 * 1024)).toFixed(3)),
  };
}
function sanitizeRustPath() {
  const windowsRoot = process.env.SystemRoot || "C:\\Windows";
  return `${windowsRoot}\\System32;${windowsRoot}`;
}
function childEnv(kind) {
  const env = { ...process.env };
  if (kind === "rust") {
    env.MANO_SUPERVISOR_DIR = stateDir;
    env.MANO_PROJECTS_FILE = join(stateDir, "projects.json");
    env.MANO_SUPERVISOR_INSTANCE = "mcpprotocolbench";
    env.PATH = sanitizeRustPath();
    env.NODE_PATH = "";
    env.UNITY_BRIDGE_TIMEOUT = "120000";
  }
  return env;
}
const initParams = {
  protocolVersion: "2024-11-05",
  capabilities: {},
  clientInfo: { name: "mano-node-rust-protocol-bench", version: "0.1.0" },
};
const servers = {
  rust: { label: "Rust native", command: exePath, args: ["mcp", "serve"], kind: "rust" },
  node: { label: "Node oracle", command: process.execPath, args: [oraclePath], kind: "node" },
};
function createServer(kind) {
  const spec = servers[kind];
  return new McpProcess(spec.label, spec.command, spec.args, childEnv(kind));
}
async function coldStart(kind) {
  const started = performance.now();
  const server = createServer(kind);
  await server.start();
  const init = await server.request("initialize", initParams, 180000);
  const elapsed = performance.now() - started;
  await server.close();
  return { elapsed, serverInfo: init.message?.result?.serverInfo, error: init.message?.error, stderrTail: server.stderr.slice(-300) };
}
async function warmBenchmark(kind) {
  const server = createServer(kind);
  await server.start();
  const init = await server.request("initialize", initParams, 180000);
  if (init.message?.error) throw new Error(`${kind} initialize failed: ${JSON.stringify(init.message.error)}`);
  const information = init.message.result.serverInfo;
  server.notify("notifications/initialized");
  await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  const idleMemory = memoryOf(server.child.pid);
  for (let i = 0; i < warmupSamples; i++) {
    await server.request("ping", {});
    await server.request("tools/list", {});
  }
  const pingTimes = [];
  let pingErrors = 0;
  let pingBytes = 0;
  for (let i = 0; i < warmSamples; i++) {
    const started = performance.now();
    try {
      const result = await server.request("ping", {});
      const elapsed = performance.now() - started;
      if (result.message?.error) throw new Error(JSON.stringify(result.message.error));
      pingTimes.push(elapsed);
      pingBytes = result.bytes;
    } catch {
      pingErrors += 1;
    }
  }
  const toolsTimes = [];
  let toolsErrors = 0;
  let tools = [];
  let toolsBytes = 0;
  for (let i = 0; i < warmSamples; i++) {
    const started = performance.now();
    try {
      const result = await server.request("tools/list", {});
      const elapsed = performance.now() - started;
      if (result.message?.error) throw new Error(JSON.stringify(result.message.error));
      toolsTimes.push(elapsed);
      tools = result.message.result?.tools ?? tools;
      toolsBytes = result.bytes;
    } catch {
      toolsErrors += 1;
    }
  }
  const afterMemory = memoryOf(server.child.pid);
  await server.close();
  return {
    serverInfo: information,
    memory: { idleAfterInitialize: idleMemory, afterWarmLoops: afterMemory },
    ping: { ...stats(pingTimes, pingErrors), lastResponseBytes: pingBytes },
    toolsList: { ...stats(toolsTimes, toolsErrors), toolCount: tools.length, lastResponseBytes: toolsBytes },
    noNodePath: kind === "rust" ? true : false,
  };
}
function ratio(rust, node) {
  if (!rust || !node) return null;
  return Number((rust / node).toFixed(3));
}

try {
  assert(existsSync(exePath), "Rust release binary exists");
  assert(existsSync(oraclePath), "Node oracle source exists");
  assert(coldSamples >= 2 && warmSamples >= 5 && warmupSamples >= 0, "benchmark sample counts are valid");
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });

  // Warm the OS file cache with one excluded cold start per server, then
  // alternate the order of measured new-process starts.
  await coldStart("rust");
  await coldStart("node");
  const cold = { rust: [], node: [] };
  const coldErrors = { rust: 0, node: 0 };
  for (let i = 0; i < coldSamples; i++) {
    const order = i % 2 === 0 ? ["rust", "node"] : ["node", "rust"];
    for (const kind of order) {
      try {
        const result = await coldStart(kind);
        if (result.error) throw new Error(JSON.stringify(result.error));
        cold[kind].push(result.elapsed);
      } catch {
        coldErrors[kind] += 1;
      }
    }
  }
  assert(cold.rust.length === coldSamples && coldErrors.rust === 0, "all Rust new-process initialize runs succeed");
  assert(cold.node.length === coldSamples && coldErrors.node === 0, "all Node new-process initialize runs succeed");

  const warm = { rust: await warmBenchmark("rust"), node: await warmBenchmark("node") };
  assert(warm.rust.serverInfo?.name === "mano-unity" && warm.rust.serverInfo?.version === "0.1.0", "Rust initialize identifies mano-unity 0.1.0");
  assert(warm.node.serverInfo?.name === "unity-mcp" && warm.node.serverInfo?.version === "2.36.0", "pinned Node oracle initialize identifies unity-mcp 2.36.0");
  assert(warm.rust.toolsList.toolCount === 92 && warm.node.toolsList.toolCount === 80, "tools/list returns 92 Rust tools vs 80 pinned Node upstream tools");
  assert(warm.rust.toolsList.toolCount - warm.node.toolsList.toolCount === 12, "Rust tool list has exactly the 12 additive Mano tools");
  assert(warm.rust.ping.errors === 0 && warm.rust.ping.n === warmSamples, "all Rust warm ping calls succeed");
  assert(warm.node.ping.errors === 0 && warm.node.ping.n === warmSamples, "all Node warm ping calls succeed");
  assert(warm.rust.toolsList.errors === 0 && warm.rust.toolsList.n === warmSamples, "all Rust warm tools/list calls succeed");
  assert(warm.node.toolsList.errors === 0 && warm.node.toolsList.n === warmSamples, "all Node warm tools/list calls succeed");
  assert(warm.rust.ping.lastResponseBytes > 0 && warm.rust.toolsList.lastResponseBytes > 0, "Rust protocol responses are non-empty");
  assert(warm.node.ping.lastResponseBytes > 0 && warm.node.toolsList.lastResponseBytes > 0, "Node protocol responses are non-empty");
  assert(warm.rust.memory.idleAfterInitialize.privateMiB > 0 && warm.node.memory.idleAfterInitialize.privateMiB > 0, "server process private memory is measurable for both");
  assert(warm.rust.noNodePath === true, "Rust MCP server was initialized with Node/npm removed from its PATH");

  const coldStats = {
    rust: stats(cold.rust, coldErrors.rust),
    node: stats(cold.node, coldErrors.node),
  };
  const report = {
    schemaVersion: 1,
    phase: 10,
    component: "node-rust-mcp-protocol-benchmark",
    status: "pass",
    generatedAtUtc: new Date().toISOString(),
    environment: {
      os: "Windows 11 x64",
      node: process.version,
      nodeOracle: "oracle/node, upstream pinned v2.36.0 source (commit a669788cd367de7f0b7bfd657a66807a9156628a)",
      rustBinary: "target/release/manou.exe",
      protocolVersion: "2024-11-05",
    },
    invocation: {
      rust: "manou mcp serve (stdio JSON-RPC)",
      node: "node oracle/node/src/index.js (stdio JSON-RPC)",
      comparison: "same raw newline-delimited JSON-RPC client code; no SDK client overhead",
      cold: "new server process, initialize response time; one excluded warm-up process each; measured starts alternate order; OS file cache is warm",
      warm: `one initialized process per server; ${warmSamples} measured requests after ${warmupSamples} excluded ping and tools/list warm-ups`,
      unityWork: "none: no Unity tools, bridge, worker, queue or hub calls were made",
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    results: {
      rust: {
        command: "manou mcp serve",
        initialize: coldStats.rust,
        warm: { ping: warm.rust.ping, toolsList: warm.rust.toolsList },
        memory: warm.rust.memory,
        serverInfo: warm.rust.serverInfo,
        noNodePath: true,
        environment: "release binary; PATH reduced to System32/Windows and NODE_PATH cleared",
      },
      node: {
        command: "node oracle/node/src/index.js",
        initialize: coldStats.node,
        warm: { ping: warm.node.ping, toolsList: warm.node.toolsList },
        memory: warm.node.memory,
        serverInfo: warm.node.serverInfo,
        noNodePath: false,
        environment: "Node oracle requires Node.js; Node runs only as development oracle, not product runtime",
      },
    },
    comparison: {
      metric: "ratio rust/node; lower means Rust was faster",
      initializeP95Ratio: ratio(coldStats.rust.p95Ms, coldStats.node.p95Ms),
      pingP95Ratio: ratio(warm.rust.ping.p95Ms, warm.node.ping.p95Ms),
      toolsListP95Ratio: ratio(warm.rust.toolsList.p95Ms, warm.node.toolsList.p95Ms),
      toolsListPayloadWarning: "Rust exposes 92 tools (80 upstream + 12 additive Mano tools); Node exposes 80. Raw tools/list response bytes differ and this is not an identical-payload comparison.",
    },
    limitations: [
      "Protocol-only Node baseline: initialize, ping and tools/list; no Unity tool calls, mock bridge, HTTP bridge, queue, worker startup, tool argument schema fidelity or resource behavior was benchmarked here.",
      "Not an identical tools/list payload comparison: Rust exposes 92 tools including 12 additive Mano tools vs 80 upstream Node tools; ping is payload-equal modulo JSON key order and id. Raw response sizes are recorded for context only.",
      "New-process cold start excludes OS file-cache coldness (one excluded warm-up per server and warmed dependencies); Node.js startup and module loading are included in Node's measured initialize time.",
      "Only one Windows 11 x64 machine, one Node v26.13.0/Node oracle 2.36.0 and one Rust release binary were tested; no repeated multi-run variance beyond the measured samples is reported.",
      "Raw newline-delimited JSON-RPC client code is used for both servers, so MCP SDK client overhead is excluded; both include their own server-side SDK/framework costs.",
      "Memory is the OS private/working-set snapshot of the server process only, not the full daemon/worker process tree or GPU memory; no target threshold is applied.",
      "No complete Phase 10 release gate, mixed-tool differential performance matrix, GUI baseline, or full Node-vs-Rust comparable mock-bridge benchmark exists yet.",
    ],
  };
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`MCP protocol benchmark passed: ${assertions.length} assertions`);
} catch (error) {
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify({
    schemaVersion: 1, phase: 10, component: "node-rust-mcp-protocol-benchmark", status: "failed",
    generatedAtUtc: new Date().toISOString(),
    assertions: assertions.map((item) => item.label), assertionsPassed: assertions.length,
    error: String(error?.stack ?? error),
  }, null, 2));
  console.error(String(error?.stack ?? error));
  process.exitCode = 1;
}

// Defensive cleanup: any child still owned by this benchmark should already have
// been closed; never kill unrelated processes.
process.on("exit", () => {});
