#!/usr/bin/env node
// Differential contract oracle: pinned Node server vs native Rust server.
//
// Developer-only. Both servers are real MCP stdio processes; both talk to
// separate instances of the pinned protocol-faithful mock bridge. For every
// declared upstream tool this script compares:
//   - the MCP tool result (content blocks + isError after normalizing JSON key order)
//   - the exact sequence of Unity bridge routes and parameters sent
//
// It also runs focused cases for gateway rules, dynamic routes, argument
// aliases, image/console shaping, queue/legacy fallback-sensitive handlers and
// the few tools whose Node handlers do client-side validation.
//
// Usage:
//   node tests/oracle/differential.mjs --rust-binary target/debug/manou.exe \
//     --fake-hub tests/fixtures/fake-unity-hub/target/debug/fake-unity-hub.exe \
//     --report docs/evidence/phase-2/differential-report.json

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MockBridge } from "../../oracle/node/tests/helpers/mock-bridge.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const NODE_ENTRY = join(ROOT, "oracle", "node", "src", "index.js");

function parseArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const key = argv[i].slice(2);
      const value = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
      result[key] = value;
    }
  }
  return result;
}

const OPTIONS = parseArgs(process.argv.slice(2));
const RUST_BINARY = resolve(OPTIONS["rust-binary"] || join(ROOT, "target", "debug", "manou.exe"));
const FAKE_HUB = OPTIONS["fake-hub"]
  ? resolve(OPTIONS["fake-hub"])
  : join(ROOT, "tests", "fixtures", "fake-unity-hub", "target", "debug", "fake-unity-hub.exe");
const REPORT_PATH = resolve(
  OPTIONS.report || join(ROOT, "docs", "evidence", "phase-2", "differential-report.json"),
);
const ONLY = OPTIONS.only ? new Set(OPTIONS.only.split(",")) : null;

const manifest = JSON.parse(readFileSync(join(ROOT, "manifests", "upstream-tools.json"), "utf8"));
const routesManifest = JSON.parse(readFileSync(join(ROOT, "manifests", "upstream-routes.json"), "utf8"));
const TOOLS = manifest.tools;
const REGISTERED_ROUTES = routesManifest.routes.map((route) => route.route);

class RawMcpClient {
  constructor({ label, command, args, env, timeoutMs = 30_000 }) {
    this.label = label;
    this.command = command;
    this.args = args;
    this.env = env;
    this.timeoutMs = timeoutMs;
    this.child = null;
    this.nextId = 0;
    this.pending = new Map();
    this.stdoutBuffer = "";
    this.stdoutViolations = [];
    this.stderr = "";
  }

  start() {
    this.child = spawn(this.command, this.args, {
      env: { ...process.env, ...this.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child.stdout.on("data", (chunk) => this._onStdout(chunk.toString("utf8")));
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString("utf8");
      if (this.stderr.length > 64 * 1024) this.stderr = this.stderr.slice(-32 * 1024);
    });
    this.child.on("error", (error) => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(error);
      }
      this.pending.clear();
    });
    return this;
  }

  _onStdout(text) {
    this.stdoutBuffer += text;
    let newlineIndex;
    while ((newlineIndex = this.stdoutBuffer.indexOf("\n")) >= 0) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line.trim() === "") continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        this.stdoutViolations.push(line);
        continue;
      }
      if (message.jsonrpc !== "2.0") this.stdoutViolations.push(line);
      if (message.id !== undefined && this.pending.has(message.id)) {
        const { resolve: done, timer } = this.pending.get(message.id);
        this.pending.delete(message.id);
        clearTimeout(timer);
        done(message);
      }
    }
  }

  request(method, params = {}) {
    const id = ++this.nextId;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `[${this.label}] timeout waiting for ${method} (id ${id}); stderr tail:\n${this.stderr.slice(-3000)}`,
          ),
        );
      }, this.timeoutMs);
      this.pending.set(id, {
        timer,
        resolve: (message) => {
          if (message.error) {
            reject(new Error(`[${this.label}] RPC error for ${method}: ${JSON.stringify(message.error)}`));
          } else {
            resolvePromise(message.result);
          }
        },
      });
      this.child.stdin.write(payload + "\n");
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async initialize() {
    const result = await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "mano-differential", version: "1.0.0" },
    });
    this.notify("notifications/initialized");
    return result;
  }

  callTool(name, args, agentId) {
    return this.request("tools/call", {
      name,
      arguments: args,
      _meta: { agentId },
    });
  }

  listTools() {
    return this.request("tools/list", {});
  }

  async close() {
    if (!this.child) return;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error(`[${this.label}] closed`));
    }
    this.pending.clear();
    if (this.child.exitCode === null) {
      this.child.stdin.end();
      const exited = new Promise((resolveExit) => this.child.once("exit", () => resolveExit(true)));
      const graceful = await Promise.race([
        exited,
        new Promise((resolveTimeout) => setTimeout(() => resolveTimeout(false), 1500)),
      ]);
      if (!graceful) {
        this.child.kill();
        await Promise.race([
          new Promise((resolveExit) => this.child.once("exit", () => resolveExit(true))),
          new Promise((resolveTimeout) => setTimeout(() => resolveTimeout(false), 1000)),
        ]);
      }
    }
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const result = {};
    for (const key of Object.keys(value).sort()) result[key] = canonical(value[key]);
    return result;
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(canonical(value));
}

function replacePortDeep(value, port) {
  if (typeof value === "number") return value === port ? "<PORT>" : value;
  if (typeof value === "string") return value.split(String(port)).join("<PORT>");
  if (Array.isArray(value)) return value.map((item) => replacePortDeep(item, port));
  if (value && typeof value === "object") {
    const result = {};
    for (const [key, child] of Object.entries(value)) result[key] = replacePortDeep(child, port);
    return result;
  }
  return value;
}

function normalizeToolResult(result, port, toolName) {
  const blocks = (result?.content || []).map((block) => {
    if (block.type === "text") {
      const text = block.text || "";
      try {
        let parsed = JSON.parse(text);
        if (toolName === "unity_queue_info" && parsed && typeof parsed === "object") {
          delete parsed.serverAgentState;
          for (const holder of [parsed, parsed.data]) {
            if (holder && typeof holder === "object") {
              if ("queueSessionId" in holder) holder.queueSessionId = "<SESSION>";
              if ("queueSessionTimeMs" in holder) holder.queueSessionTimeMs = "<TIME>";
            }
          }
        }
        parsed = replacePortDeep(parsed, port);
        return { type: "text", json: canonical(parsed) };
      } catch {
        return { type: "text", text: replacePortDeep(text, port) };
      }
    }
    if (block.type === "image") {
      return {
        type: "image",
        mimeType: block.mimeType,
        dataLength: (block.data || "").length,
        data: block.data,
      };
    }
    return replacePortDeep(block, port);
  });
  return { isError: result?.isError === true, blocks };
}

function normalizeSeen(seen, port) {
  return seen.map((entry) => ({
    route: entry.route,
    params: replacePortDeep(entry.params, port),
    via: entry.via,
  }));
}

function difference(label, expected, actual) {
  if (stableStringify(expected) === stableStringify(actual)) return null;
  return {
    label,
    expected: stableStringify(expected).slice(0, 4000),
    actual: stableStringify(actual).slice(0, 4000),
  };
}

function sampleObject(schema) {
  const result = {};
  for (const [key, prop] of Object.entries(schema?.properties || {})) {
    result[key] = sampleValue(prop, key);
  }
  return result;
}

function sampleString(propertyName, schema) {
  if (propertyName === "path") return "Assets/Test.prefab";
  if (propertyName === "filePath") return "Assets/Test.raw";
  if (propertyName === "filePath") return "Assets/Test.raw";
  if (propertyName === "version") return "6000.6.0f1";
  if (propertyName === "identifier") return "com.unity.test-framework";
  if (propertyName === "code") return "return 1;";
  if (propertyName === "menuPath") return "File/Save";
  if (propertyName === "filter") return "testFilter";
  if (propertyName === "format") return "raw16";
  if (propertyName === "className") return "TestClass";
  if (propertyName === "componentType") return "UnityEngine.BoxCollider";
  if (propertyName === "reference") return "Assets/Test.prefab";
  if (propertyName === "type") return "UnityEngine.GameObject";
  if (propertyName === "typeName") return "UnityEngine.BoxCollider";
  if (propertyName === "field") return "testField";
  if (propertyName === "key") return "testKey";
  if (propertyName === "tag") return "Untagged";
  if (propertyName === "layer") return "Default";
  if (propertyName === "module") return "webgl";
  if (propertyName === "modules") return "webgl";
  if (propertyName === "name") return "TestObject";
  if (propertyName === "objectName") return "TestObject";
  if (propertyName === "sceneName") return "TestScene";
  if (propertyName === "prefabPath") return "Assets/Test.prefab";
  if (propertyName === "assetPath") return "Assets/Test.asset";
  if (propertyName === "sourcePath") return "Assets/Test.prefab";
  if (propertyName === "destinationPath") return "Assets/Test2.prefab";
  if (propertyName === "savePath") return "Assets/TestSaved.prefab";
  if (propertyName === "controllerPath") return "Assets/Test.controller";
  if (propertyName === "clipPath") return "Assets/Test.anim";
  if (propertyName === "outputPath") return "Assets/TestOutput";
  if (propertyName === "transformPath") return "TestObject";
  if (propertyName === "nodeType") return "AddNode";
  if (propertyName === "nodeId") return "node-1";
  if (propertyName === "outputNodeId") return "node-2";
  if (propertyName === "inputNodeId") return "node-1";
  if (propertyName === "shaderName") return "TestShader";
  if (propertyName === "shader") return "TestShader";
  if (propertyName === "template") return "Default";
  if (propertyName === "terrain") return "Terrain";
  if (propertyName === "fbxPath") return "Assets/Test.fbx";
  if (propertyName === "smrName") return "TestSMR";
  if (propertyName === "slotName") return "TestSlot";
  if (propertyName === "overlayName") return "TestOverlay";
  if (propertyName === "recipeName") return "TestRecipe";
  if (propertyName === "wardrobeSlot") return "Chest";
  if (propertyName === "raceName") return "HumanMale";
  if (propertyName === "recipePath") return "Assets/Test.asset";
  if (propertyName === "material") return "TestMaterial";
  if (propertyName === "materialPath") return "Assets/Test.mat";
  if (propertyName === "umaMaterialPath") return "Assets/Test.asset";
  if (propertyName === "operation") return "add";
  if (propertyName === "action") return "play";
  if (propertyName === "window") return "General";
  if (propertyName === "query") return "Test";
  if (propertyName === "target") return "Assets/Test.prefab";
  if (propertyName === "destination" || propertyName === "origin" || propertyName === "center") return "Test";
  if (propertyName === "tool") return "unity_scene_info";
  if (propertyName === "agentId") return "agent-reader";
  if (propertyName === "targetAssetPath") return "Assets/Target.asset";
  if (propertyName === "sourceAssetPath") return "Assets/Source.asset";
  if (propertyName === "basePrefabPath") return "Assets/Base.prefab";
  if (propertyName === "variantPath") return "Assets/Variant.prefab";
  if (propertyName === "prefabPath") return "Assets/Prefab.prefab";
  if (propertyName === "type") return "Renderer";
  if (propertyName === "value") return "Sample";
  if (propertyName === "content") return "// test content";
  if (propertyName === "destinationState") return "State2";
  if (propertyName === "sourceState") return "State1";
  if (propertyName === "stateName") return "State1";
  if (propertyName === "blendParameter") return "Speed";
  if (propertyName === "blendTreeName") return "BlendTree";
  if (propertyName === "parameterName") return "Speed";
  if (propertyName === "parameterType") return "Float";
  if (propertyName === "layerName") return "Base Layer";
  if (propertyName === "mapName") return "TestMap";
  if (propertyName === "actionName") return "TestAction";
  if (propertyName === "bindingPath") return "<Keyboard>/w";
  if (propertyName === "compositeName") return "WASD";
  if (propertyName === "functionName") return "TestFunction";
  if (propertyName === "outputFolder") return "Assets/UMA";
  if (propertyName === "objectPath") return "TestObject";
  if (propertyName === "texturePath") return "Assets/Test.png";
  if (propertyName === "sourceType") return "Sprite";
  if (propertyName === "tool") return "unity_scene_info";
  if (schema?.format === "uri") return "https://example.test";
  return `${propertyName || "value"}Value`;
}

function sampleValue(schema, propertyName) {
  if (!schema || typeof schema !== "object") return "value";
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  if (Array.isArray(schema.anyOf)) {
    const preferred =
      schema.anyOf.find((option) => option.type && option.type !== "null") || schema.anyOf[0];
    return sampleValue(preferred, propertyName);
  }
  if (Array.isArray(schema.oneOf)) return sampleValue(schema.oneOf[0], propertyName);
  if (Array.isArray(schema.type)) {
    const type = schema.type.find((entry) => entry !== "null") || "string";
    return sampleValue({ ...schema, type }, propertyName);
  }
  switch (schema.type) {
    case "string":
      return sampleString(propertyName, schema);
    case "number":
    case "integer":
      if (propertyName === "keyframeIndex") return 0;
      if (propertyName === "layerIndex") return 0;
      if (propertyName === "x" || propertyName === "y" || propertyName === "z") return 1;
      if (propertyName === "width" || propertyName === "height" || propertyName === "rows" || propertyName === "cols") return 2;
      return schema.minimum ?? 1;
    case "boolean":
      return true;
    case "array": {
      if (propertyName === "heights") return [[0, 0], [0, 0]];
      if (propertyName === "holes") return [[true, true], [true, true]];
      if (propertyName === "references") return [{ path: "TestObject", componentType: "UnityEngine.BoxCollider", propertyName: "m_Size", referencePath: "TestRef" }];
      if (propertyName === "parts") return [{ name: "positive", path: "<Keyboard>/w" }];
      if (propertyName === "modules") return ["webgl"];
      if (schema.items?.type === "array") return [[1]];
      if (schema.items) return [sampleValue(schema.items, propertyName)];
      return [];
    }
    case "object":
      return sampleObject(schema);
    case "null":
      return null;
    default:
      return "value";
  }
}

function argumentsForTool(tool) {
  const args = {};
  for (const required of tool.required || []) {
    if (required === "port") continue;
    args[required] = sampleValue(tool.inputSchema?.properties?.[required] || {}, required);
  }
  return args;
}

function advancedInvocation(tool, params, agentId, port) {
  return {
    name: "unity_advanced_tool",
    arguments: { tool, params, port },
    agentId,
  };
}

function directInvocation(tool, params, agentId, port, skipPort = false) {
  return {
    name: tool,
    arguments: skipPort ? { ...params } : { ...params, port },
    agentId,
  };
}

function makeBridges() {
  return [new MockBridge({ mode: "queue", instance: { protocolVersion: 2, pluginVersion: "2.41.5" } }),
    new MockBridge({ mode: "queue", instance: { protocolVersion: 2, pluginVersion: "2.41.5" } })];
}

const CONTEXT = {
  enabled: true,
  categories: [
    { category: "Rules", content: "Contract test rules." },
    { category: "Architecture", content: "Native Unity APIs are the source of truth." },
  ],
};

function configureBridge(bridge) {
  bridge.contextProvider = (category) =>
    category
      ? { enabled: true, content: `Context for ${category}.` }
      : CONTEXT;
  bridge.on("_meta/routes", () => ({
    routes: REGISTERED_ROUTES,
    categories: {},
    totalRoutes: REGISTERED_ROUTES.length,
  }));
}

async function compareCase({ id, invocation, node, rust, nodeBridge, rustBridge, setup }) {
  const mismatches = [];
  try {
    // Setup may mutate route handlers (deterministic). Run it on both bridges first.
    if (setup) {
      await setup(nodeBridge);
      await setup(rustBridge);
    }
    const beforeNode = nodeBridge.seen.length;
    const beforeRust = rustBridge.seen.length;
    const [nodeResult, rustResult] = await Promise.all([
      node.client.callTool(invocation.name, invocation.nodeArgs ?? invocation.arguments, invocation.agentId),
      rust.client.callTool(invocation.name, invocation.rustArgs ?? invocation.arguments, invocation.agentId),
    ]);
    const nodeSeen = nodeBridge.seen.slice(beforeNode);
    const rustSeen = rustBridge.seen.slice(beforeRust);
    const normalizedNode = normalizeToolResult(nodeResult, nodeBridge.port, invocation.name);
    const normalizedRust = normalizeToolResult(rustResult, rustBridge.port, invocation.name);
    const outputDiff = difference("mcp-result", normalizedNode, normalizedRust);
    if (outputDiff) mismatches.push(outputDiff);
    const requestDiff = difference(
      "bridge-requests",
      normalizeSeen(nodeSeen, nodeBridge.port),
      normalizeSeen(rustSeen, rustBridge.port),
    );
    if (requestDiff) mismatches.push(requestDiff);
    return { id, ok: mismatches.length === 0, mismatches, nodeSeen, rustSeen };
  } catch (error) {
    mismatches.push({ label: "exception", message: String(error.stack || error) });
    return { id, ok: false, mismatches };
  }
}

async function main() {
  const nodeServer = new RawMcpClient({
    label: "node-oracle",
    command: process.execPath,
    args: [NODE_ENTRY],
  });
  const [nodeBridge, rustBridge] = makeBridges();
  await nodeBridge.start();
  await rustBridge.start();
  configureBridge(nodeBridge);
  configureBridge(rustBridge);

  const nodeEnv = {
    ...nodeBridge.env(),
    LOG_LEVEL: "error",
    UNITY_HUB_PATH: FAKE_HUB,
  };
  const rustEnv = {
    ...rustBridge.env(),
    MANO_LOG: "error",
    UNITY_HUB_PATH: FAKE_HUB,
  };
  nodeServer.env = nodeEnv;
  const rustServer = new RawMcpClient({
    label: "rust-native",
    command: RUST_BINARY,
    args: ["mcp", "serve"],
    env: rustEnv,
  });

  const checks = [];
  const toolResults = [];
  const extraResults = [];
  try {
    nodeServer.start();
    rustServer.start();
    await Promise.all([nodeServer.initialize(), rustServer.initialize()]);

    // ── tools/list contract ───────────────────────────────────────────
    const [nodeToolsResult, rustToolsResult] = await Promise.all([
      nodeServer.listTools(),
      rustServer.listTools(),
    ]);
    const nodeTools = nodeToolsResult.tools || [];
    const rustTools = rustToolsResult.tools || [];
    const nodeUpstream = nodeTools.filter((tool) => !tool.name.startsWith("mano_"));
    const rustUpstream = rustTools.filter((tool) => !tool.name.startsWith("mano_"));
    const listedDiff = difference(
      "tools-list",
      canonical(nodeUpstream),
      canonical(rustUpstream),
    );
    // Additive Mano tools are expected on the Rust side; keep the pinned 80
    // upstream tools exact and check only the implemented Mano names.
    const expectedMano = [
      "mano_project",
      "mano_worker",
      "mano_resources",
      "mano_daemon",
      "mano_capabilities",
      "mano_compile",
      "mano_preview_scene",
      "mano_preview_ui",
      "mano_preview_runtime",
    ];
    const rustMano = rustTools.filter((tool) => tool.name.startsWith("mano_"));
    const missingMano = expectedMano.filter(
      (name) => !rustMano.some((tool) => tool.name === name),
    );
    const unknownMano = rustMano
      .map((tool) => tool.name)
      .filter((name) => !expectedMano.includes(name));
    const manoDiff =
      missingMano.length || unknownMano.length
        ? `Mano tools mismatch; missing=[${missingMano.join(", ")}], unexpected=[${unknownMano.join(", ")}]`
        : "";
    checks.push({
      id: "tools-list",
      ok: !listedDiff && !manoDiff,
      detail:
        listedDiff ||
        manoDiff ||
        `matched ${nodeUpstream.length} pinned upstream tools + ${rustMano.length} additive Mano tools`,
    });

    // ── every declared tool ───────────────────────────────────────────
    for (const tool of TOOLS) {
      if (ONLY && !ONLY.has(tool.name)) continue;
      const agentId = `diff-${tool.name}`;
      let invocation;
      if (tool.name === "unity_list_instances") {
        invocation = {
          name: tool.name,
          nodeArgs: {},
          rustArgs: {},
          arguments: {},
          agentId,
        };
      } else if (tool.name === "unity_select_instance") {
        invocation = {
          name: tool.name,
          nodeArgs: { port: nodeBridge.port },
          rustArgs: { port: rustBridge.port },
          arguments: { port: nodeBridge.port },
          agentId,
        };
      } else if (tool.name === "unity_advanced_tool") {
        invocation = directInvocation(
          tool.name,
          { tool: "unity_scene_info", params: {} },
          agentId,
          nodeBridge.port,
        );
        invocation.rustArgs = { tool: "unity_scene_info", params: {}, port: rustBridge.port };
      } else if (tool.name === "unity_list_advanced_tools") {
        invocation = {
          name: tool.name,
          nodeArgs: { port: nodeBridge.port },
          rustArgs: { port: rustBridge.port },
          arguments: { port: nodeBridge.port },
          agentId,
        };
      } else {
        const params = argumentsForTool(tool);
        const nodeInvocation = tool.exposedDirectly
          ? directInvocation(tool.name, params, agentId, nodeBridge.port, tool.name.startsWith("unity_hub_"))
          : advancedInvocation(tool.name, params, agentId, nodeBridge.port);
        const rustInvocation = tool.exposedDirectly
          ? directInvocation(tool.name, params, agentId, rustBridge.port, tool.name.startsWith("unity_hub_"))
          : advancedInvocation(tool.name, params, agentId, rustBridge.port);
        invocation = {
          name: nodeInvocation.name,
          nodeArgs: nodeInvocation.arguments,
          rustArgs: rustInvocation.arguments,
          arguments: nodeInvocation.arguments,
          agentId,
        };
      }
      const result = await compareCase({
        id: tool.name,
        invocation,
        node: { client: nodeServer },
        rust: { client: rustServer },
        nodeBridge,
        rustBridge,
      });
      toolResults.push({
        name: tool.name,
        tier: tool.tier,
        mode: tool.exposedDirectly ? "direct" : "advanced-gateway",
        ok: result.ok,
        mismatches: result.mismatches,
      });
      if (!result.ok) {
        console.error(`MISMATCH ${tool.name}`);
        for (const mismatch of result.mismatches) {
          console.error(`  ${mismatch.label}: ${mismatch.message || ""}${mismatch.label !== "exception" ? `\n    node=${mismatch.expected}\n    rust=${mismatch.actual}` : ""}`);
        }
      }
    }

    // ── focused gateway/special cases ─────────────────────────────────
    const extraCases = [
      {
        id: "gateway-readonly-core-proxy",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_scene_info", params: {}, port: nodeBridge.port },
        rustArgs: { tool: "unity_scene_info", params: {}, port: rustBridge.port },
        agentId: "diff-extra-core-proxy",
      },
      {
        id: "gateway-refuses-core-write",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_execute_code", params: { code: "return 1;" }, port: nodeBridge.port },
        rustArgs: { tool: "unity_execute_code", params: { code: "return 1;" }, port: rustBridge.port },
        agentId: "diff-extra-core-gate",
      },
      {
        id: "gateway-capture-core-escape-hatch",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_graphics_game_capture", params: {}, port: nodeBridge.port },
        rustArgs: { tool: "unity_graphics_game_capture", params: {}, port: rustBridge.port },
        agentId: "diff-extra-capture-proxy",
      },
      {
        id: "gateway-dynamic-only-route",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_uma_rename_asset", params: { assetPath: "Assets/Test.asset", newName: "Renamed" }, port: nodeBridge.port },
        rustArgs: { tool: "unity_uma_rename_asset", params: { assetPath: "Assets/Test.asset", newName: "Renamed" }, port: rustBridge.port },
        agentId: "diff-extra-dynamic-route",
      },
      {
        id: "gateway-unknown-tool-suggestions",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_scene_inf", params: {}, port: nodeBridge.port },
        rustArgs: { tool: "unity_scene_inf", params: {}, port: rustBridge.port },
        agentId: "diff-extra-unknown-tool",
      },
      {
        id: "gateway-missing-tool-param",
        name: "unity_advanced_tool",
        nodeArgs: { port: nodeBridge.port },
        rustArgs: { port: rustBridge.port },
        agentId: "diff-extra-missing-tool",
      },
      {
        id: "catalog-search",
        name: "unity_list_advanced_tools",
        nodeArgs: { search: "terrain raise", port: nodeBridge.port },
        rustArgs: { search: "terrain raise", port: rustBridge.port },
        agentId: "diff-extra-search",
      },
      {
        id: "catalog-category-schemas",
        name: "unity_list_advanced_tools",
        nodeArgs: { category: "terrain", includeSchemas: true, port: nodeBridge.port },
        rustArgs: { category: "terrain", includeSchemas: true, port: rustBridge.port },
        agentId: "diff-extra-category",
      },
      {
        id: "catalog-category-unknown",
        name: "unity_list_advanced_tools",
        nodeArgs: { category: "nope", port: nodeBridge.port },
        rustArgs: { category: "nope", port: rustBridge.port },
        agentId: "diff-extra-category-unknown",
      },
      {
        id: "catalog-core-tool",
        name: "unity_list_advanced_tools",
        nodeArgs: { tool: "unity_scene_info", port: nodeBridge.port },
        rustArgs: { tool: "unity_scene_info", port: rustBridge.port },
        agentId: "diff-extra-catalog-core",
      },
      {
        id: "catalog-dynamic-only-tool",
        name: "unity_list_advanced_tools",
        nodeArgs: { tool: "unity_uma_rename_asset", port: nodeBridge.port },
        rustArgs: { tool: "unity_uma_rename_asset", port: rustBridge.port },
        agentId: "diff-extra-catalog-dynamic",
      },
      {
        id: "catalog-invalid-search-type",
        name: "unity_list_advanced_tools",
        nodeArgs: { search: 5, port: nodeBridge.port },
        rustArgs: { search: 5, port: rustBridge.port },
        agentId: "diff-extra-catalog-invalid",
      },
      {
        id: "component-set-property-numeric-string",
        name: "unity_component_set_property",
        nodeArgs: { gameObjectPath: "TestObject", componentType: "BoxCollider", propertyName: "m_Size", value: "5.0", port: nodeBridge.port },
        rustArgs: { gameObjectPath: "TestObject", componentType: "BoxCollider", propertyName: "m_Size", value: "5.0", port: rustBridge.port },
        agentId: "diff-extra-coerce",
      },
      {
        id: "component-set-property-bool-string",
        name: "unity_component_set_property",
        nodeArgs: { gameObjectPath: "TestObject", componentType: "BoxCollider", propertyName: "m_Enabled", value: "TRUE", port: nodeBridge.port },
        rustArgs: { gameObjectPath: "TestObject", componentType: "BoxCollider", propertyName: "m_Enabled", value: "TRUE", port: rustBridge.port },
        agentId: "diff-extra-coerce-bool",
      },
      {
        id: "animation-typeName-alias",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_animation_add_keyframe", params: { clipPath: "Assets/Test.anim", typeName: "Renderer", propertyName: "m_Enabled", time: 1, value: 1 }, port: nodeBridge.port },
        rustArgs: { tool: "unity_animation_add_keyframe", params: { clipPath: "Assets/Test.anim", typeName: "Renderer", propertyName: "m_Enabled", time: 1, value: 1 }, port: rustBridge.port },
        agentId: "diff-extra-anim-alias",
      },
      {
        id: "animation-blend-tree-alias",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_animation_create_blend_tree", params: { controllerPath: "Assets/Test.controller", blendTreeName: "Locomotion", blendParameter: "Speed" }, port: nodeBridge.port },
        rustArgs: { tool: "unity_animation_create_blend_tree", params: { controllerPath: "Assets/Test.controller", blendTreeName: "Locomotion", blendParameter: "Speed" }, port: rustBridge.port },
        agentId: "diff-extra-blend-alias",
      },
      {
        id: "prefab-asset-add-gameobject-alias",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_prefab_add_gameobject", params: { prefabPath: "Assets/Test.prefab", name: "Child" }, port: nodeBridge.port },
        rustArgs: { tool: "unity_prefab_add_gameobject", params: { prefabPath: "Assets/Test.prefab", name: "Child" }, port: rustBridge.port },
        agentId: "diff-extra-prefab-alias",
      },
      {
        id: "profiler-enable-alias",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_profiler_enable", params: { deepProfile: true }, port: nodeBridge.port },
        rustArgs: { tool: "unity_profiler_enable", params: { deepProfile: true }, port: rustBridge.port },
        agentId: "diff-extra-profiler-alias",
      },
      {
        id: "debugger-event-details-alias",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_debugger_event_details", params: { eventIndex: 0 }, port: nodeBridge.port },
        rustArgs: { tool: "unity_debugger_event_details", params: { eventIndex: 0 }, port: rustBridge.port },
        agentId: "diff-extra-debugger-alias",
      },
      {
        id: "terrain-heights-2d",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_terrain_set_heights_region", params: { terrain: "Terrain", xBase: 0, yBase: 0, width: 2, heightSize: 2, heights: [[0.1, 0.2], [0.3, 0.4]] }, port: nodeBridge.port },
        rustArgs: { tool: "unity_terrain_set_heights_region", params: { terrain: "Terrain", xBase: 0, yBase: 0, width: 2, heightSize: 2, heights: [[0.1, 0.2], [0.3, 0.4]] }, port: rustBridge.port },
        agentId: "diff-extra-heights",
      },
      {
        id: "terrain-heights-ragged-refusal",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_terrain_set_heights_region", params: { terrain: "Terrain", heights: [[0.1, 0.2], [0.3]] }, port: nodeBridge.port },
        rustArgs: { tool: "unity_terrain_set_heights_region", params: { terrain: "Terrain", heights: [[0.1, 0.2], [0.3]] }, port: rustBridge.port },
        agentId: "diff-extra-heights-ragged",
      },
      {
        id: "terrain-holes-refusal",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_terrain_set_holes", params: { terrain: "Terrain", holes: [[true, false], [false, true]] }, port: nodeBridge.port },
        rustArgs: { tool: "unity_terrain_set_holes", params: { terrain: "Terrain", holes: [[true, false], [false, true]] }, port: rustBridge.port },
        agentId: "diff-extra-holes-region",
      },
      {
        id: "terrain-holes-circle",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_terrain_set_holes", params: { terrain: "Terrain", x: 0.5, z: 0.5, radius: 5, fill: false }, port: nodeBridge.port },
        rustArgs: { tool: "unity_terrain_set_holes", params: { terrain: "Terrain", x: 0.5, z: 0.5, radius: 5, fill: false }, port: rustBridge.port },
        agentId: "diff-extra-holes-circle",
      },
      {
        id: "heightmap-import-raw-depth",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_terrain_import_heightmap", params: { terrain: "Terrain", filePath: "Assets/height.raw" }, port: nodeBridge.port },
        rustArgs: { tool: "unity_terrain_import_heightmap", params: { terrain: "Terrain", filePath: "Assets/height.raw" }, port: rustBridge.port },
        agentId: "diff-extra-heightmap-import",
      },
      {
        id: "heightmap-export-bad-byte-order",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_terrain_export_heightmap", params: { terrain: "Terrain", filePath: "Assets/height.raw", byteOrder: "big" }, port: nodeBridge.port },
        rustArgs: { tool: "unity_terrain_export_heightmap", params: { terrain: "Terrain", filePath: "Assets/height.raw", byteOrder: "big" }, port: rustBridge.port },
        agentId: "diff-extra-heightmap-byteorder",
      },
      {
        id: "heightmap-export-unsupported-format",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_terrain_export_heightmap", params: { terrain: "Terrain", filePath: "Assets/height.png", format: "png" }, port: nodeBridge.port },
        rustArgs: { tool: "unity_terrain_export_heightmap", params: { terrain: "Terrain", filePath: "Assets/height.png", format: "png" }, port: rustBridge.port },
        agentId: "diff-extra-heightmap-format",
      },
      {
        id: "terrain-place-trees-aliases",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_terrain_place_trees", params: { terrain: "Terrain", minHeight: 1, maxHeight: 2, minWidth: 1, maxWidth: 2, area: { xMin: 0, xMax: 1, zMin: 0, zMax: 1 } }, port: nodeBridge.port },
        rustArgs: { tool: "unity_terrain_place_trees", params: { terrain: "Terrain", minHeight: 1, maxHeight: 2, minWidth: 1, maxWidth: 2, area: { xMin: 0, xMax: 1, zMin: 0, zMax: 1 } }, port: rustBridge.port },
        agentId: "diff-extra-place-trees",
      },
      {
        id: "terrain-create-grid-aliases",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_terrain_create_grid", params: { terrain: "Terrain", cols: 2, rows: 2, startPosition: { x: 0, y: 0, z: 0 } }, port: nodeBridge.port },
        rustArgs: { tool: "unity_terrain_create_grid", params: { terrain: "Terrain", cols: 2, rows: 2, startPosition: { x: 0, y: 0, z: 0 } }, port: rustBridge.port },
        agentId: "diff-extra-create-grid",
      },
      {
        id: "terrain-steepness-world-position",
        setup: async (bridge) => {
          bridge.on("terrain/info", () => ({
            name: "Terrain",
            position: { x: 0, y: 0, z: 0 },
            size: { x: 100, y: 10, z: 100 },
          }));
        },
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_terrain_get_steepness", params: { terrain: "Terrain", worldX: 25, worldZ: 75 }, port: nodeBridge.port },
        rustArgs: { tool: "unity_terrain_get_steepness", params: { terrain: "Terrain", worldX: 25, worldZ: 75 }, port: rustBridge.port },
        agentId: "diff-extra-steepness",
      },
      {
        id: "terrain-steepness-outside",
        setup: async (bridge) => {
          bridge.on("terrain/info", () => ({
            name: "Terrain",
            position: { x: 0, y: 0, z: 0 },
            size: { x: 100, y: 10, z: 100 },
          }));
        },
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_terrain_get_steepness", params: { terrain: "Terrain", worldX: 150, worldZ: 75 }, port: nodeBridge.port },
        rustArgs: { tool: "unity_terrain_get_steepness", params: { terrain: "Terrain", worldX: 150, worldZ: 75 }, port: rustBridge.port },
        agentId: "diff-extra-steepness-outside",
      },
      {
        id: "console-stack-shaping",
        setup: async (bridge) => {
          bridge.on("console/log", () => ({
            entries: [
              { type: "Log", message: "info", stackTrace: "a\nb\nc" },
              { type: "Error", message: "bad", stackTrace: "f1\nf2\nf3\nf4\nf5\nf6\nf7" },
            ],
          }));
        },
        name: "unity_console_log",
        nodeArgs: { port: nodeBridge.port },
        rustArgs: { port: rustBridge.port },
        agentId: "diff-extra-console",
      },
      {
        id: "component-batch-wire-degrade",
        setup: async (bridge) => {
          bridge.on("component/batch-wire", () => ({ __fail: "HTTP 404: Unknown route component/batch-wire" }));
        },
        name: "unity_component_batch_wire",
        nodeArgs: { references: [{ path: "TestObject", componentType: "UnityEngine.BoxCollider", propertyName: "m_Size", referencePath: "TestRef" }], port: nodeBridge.port },
        rustArgs: { references: [{ path: "TestObject", componentType: "UnityEngine.BoxCollider", propertyName: "m_Size", referencePath: "TestRef" }], port: rustBridge.port },
        agentId: "diff-extra-batch-wire-degrade",
      },
      {
        id: "build-managed-code-variant-protocol-gate",
        name: "unity_build",
        nodeArgs: { managedCodeVariant: "Release", port: nodeBridge.port },
        rustArgs: { managedCodeVariant: "Release", port: rustBridge.port },
        agentId: "diff-extra-build-gate",
      },
      {
        id: "testing-run-tests-filter-alias",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_testing_run_tests", params: { mode: "EditMode", filter: "Alpha, Beta" }, port: nodeBridge.port },
        rustArgs: { tool: "unity_testing_run_tests", params: { mode: "EditMode", filter: "Alpha, Beta" }, port: rustBridge.port },
        agentId: "diff-extra-run-tests-filter",
      },
      {
        id: "advanced-tool-invalid-params-type",
        name: "unity_advanced_tool",
        nodeArgs: { tool: "unity_scene_info", params: "not-an-object", port: nodeBridge.port },
        rustArgs: { tool: "unity_scene_info", params: "not-an-object", port: rustBridge.port },
        agentId: "diff-extra-bad-params",
      },
      {
        id: "queue-info-server-agent-state",
        name: "unity_queue_info",
        nodeArgs: { port: nodeBridge.port },
        rustArgs: { port: rustBridge.port },
        agentId: "diff-extra-queue-info",
      },
    ];

    const nodeWrapper = { client: nodeServer };
    const rustWrapper = { client: rustServer };
    for (const extra of extraCases.filter((extra) => !ONLY || ONLY.has(extra.id))) {
      const result = await compareCase({
        id: extra.id,
        invocation: extra,
        node: nodeWrapper,
        rust: rustWrapper,
        nodeBridge,
        rustBridge,
        setup: extra.setup,
      });
      extraResults.push({
        id: extra.id,
        ok: result.ok,
        mismatches: result.mismatches,
      });
      if (!result.ok) {
        console.error(`MISMATCH ${extra.id}`);
        for (const mismatch of result.mismatches) {
          console.error(`  ${mismatch.label}: ${mismatch.message || ""}${mismatch.label !== "exception" ? `\n    node=${mismatch.expected}\n    rust=${mismatch.actual}` : ""}`);
        }
      }
    }

    // stdout purity for both processes
    checks.push({
      id: "node-stdout-json-only",
      ok: nodeServer.stdoutViolations.length === 0,
      detail: nodeServer.stdoutViolations.slice(0, 3),
    });
    checks.push({
      id: "rust-stdout-json-only",
      ok: rustServer.stdoutViolations.length === 0,
      detail: rustServer.stdoutViolations.slice(0, 3),
    });

    const toolsPassed = toolResults.filter((result) => result.ok).length;
    const extrasPassed = extraResults.filter((result) => result.ok).length;
    const checksPassed = checks.filter((check) => check.ok).length;
    const allOk = toolsPassed === toolResults.length
      && extrasPassed === extraResults.length
      && checksPassed === checks.length;
    const report = {
      schemaVersion: 1,
      kind: "node-rust-differential-contract-oracle",
      generatedAt: new Date().toISOString(),
      baselines: manifest.baseline,
      environment: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        rustBinary: RUST_BINARY.endsWith("manou.exe") ? "manou.exe" : RUST_BINARY.split(/[\\/]/).pop(),
        fakeHub: FAKE_HUB.endsWith("fake-unity-hub.exe") ? "fake-unity-hub.exe" : FAKE_HUB.split(/[\\/]/).pop(),
      },
      invocationModel: {
        node: "pinned Node server over stdio, protocol-2 mock bridge",
        rust: "native manou.exe mcp serve over stdio, independent protocol-2 mock bridge",
        context: "unique agent per case; context provider enabled; explicit port override",
        comparison: "parsed MCP result (content blocks + isError) and bridge request sequence",
      },
      counts: {
        declaredTools: TOOLS.length,
        toolsTested: toolResults.length,
        toolsPassed,
        toolsFailed: toolResults.length - toolsPassed,
        extraCasesTested: extraResults.length,
        extraCasesPassed: extrasPassed,
        extraCasesFailed: extraResults.length - extrasPassed,
        checks: checks.length,
        checksPassed,
      },
      checks,
      tools: toolResults,
      extraCases: extraResults,
      status: allOk ? "pass" : "fail",
    };
    mkdirSync(dirname(REPORT_PATH), { recursive: true });
    writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + "\n");
    console.log(
      `\nDifferential parity: tools ${toolsPassed}/${toolResults.length}, extras ${extrasPassed}/${extraResults.length}, checks ${checksPassed}/${checks.length} -> ${report.status}`,
    );
    console.log(`Report: ${REPORT_PATH}`);
    process.exitCode = allOk ? 0 : 1;
  } finally {
    await Promise.allSettled([nodeServer.close(), rustServer.close()]);
    await Promise.allSettled([nodeBridge.stop(), rustBridge.stop()]);
  }
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});

