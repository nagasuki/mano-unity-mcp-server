#!/usr/bin/env node
// Phase 0 baseline extraction for Mano Unity MCP.
// Developer-only tooling: reads the pinned upstream Node oracle + C# route registry
// and writes deterministic, reviewable parity inventories. This script is never used
// by the Rust runtime.
//
// Usage: node scripts/generate-baseline-manifests.mjs [--plugin <path>] [--out <path>]

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { editorTools } from "../src/tools/editor-tools.js";
import { hubTools } from "../src/tools/hub-tools.js";
import { instanceTools } from "../src/tools/instance-tools.js";
import { contextTools } from "../src/tools/context-tools.js";
import { probuilderTools } from "../src/tools/probuilder-tools.js";
import { umaTools } from "../src/tools/uma-tools.js";
import { splitToolTiers } from "../src/tool-tiers.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const REPO_ROOT = join(ROOT, "..", "..");
const PLUGIN = resolve(argValue("--plugin", join(REPO_ROOT, "..", "mano-unity-mcp-plugin")));
const OUT = resolve(argValue("--out", join(REPO_ROOT, "manifests")));

const BASELINE = {
  generatedAt: "2026-12-23T00:00:00Z",
  server: {
    repository: "https://github.com/AnkleBreaker-Studio/unity-mcp-server",
    version: "2.36.0",
    commit: "a669788cd367de7f0b7bfd657a66807a9156628a",
    tagCommit: "9c84ff9fe22db1202bc003a56910f3add7a18d08",
  },
  plugin: {
    repository: "https://github.com/AnkleBreaker-Studio/unity-mcp-plugin",
    version: "2.41.5",
    commit: "44f072f8f27042ce4f1d6642d8db7e5b11762247",
  },
};
const HANDOFF = {
  product: "Mano Unity MCP",
  upstreamAttribution: "Powered by AnkleBreaker MCP",
  upstreamLicense: "AnkleBreaker Open License v1.0",
  serverRepository: "mano-unity-mcp-server",
  pluginRepository: "mano-unity-mcp-plugin",
  upmPackageId: "com.manostudio.unity-mcp",
  executable: "manou",
  mcpServerName: "mano-unity",
};

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const canonical = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
};
const writeJson = (name, value) => {
  mkdirSync(OUT, { recursive: true });
  const text = `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(join(OUT, name), text);
  return { name, sha256: sha256(text), bytes: Buffer.byteLength(text) };
};

const read = (path) => readFileSync(path, "utf8");

// ── Parse bespoke bridge modules into method → route descriptors ──
function parseBridgeModule(path, label) {
  const source = read(path);
  const methods = new Map();
  const starts = [...source.matchAll(/^export (?:async )?function (\w+)\s*\(/gm)];
  for (let i = 0; i < starts.length; i++) {
    const name = starts[i][1];
    const begin = starts[i].index;
    const end = i + 1 < starts.length ? starts[i + 1].index : source.length;
    const body = source.slice(begin, end);
    const routes = [...new Set([...body.matchAll(/sendCommand\(\s*["'`]([^"'`]+)["'`]/g)].map((m) => m[1]))];
    const endpoints = [...new Set([...body.matchAll(/\/api\/([a-z0-9\-/]+)/g)].map((m) => m[1]))];
    methods.set(name, { routes, endpoints, module: label });
  }
  return methods;
}

const bridgeMethods = new Map([
  ...parseBridgeModule(join(ROOT, "src", "unity-editor-bridge.js"), "src/unity-editor-bridge.js"),
  ...parseBridgeModule(join(ROOT, "src", "uma-bridge.js"), "src/uma-bridge.js"),
  ...parseBridgeModule(join(ROOT, "src", "probuilder-bridge.js"), "src/probuilder-bridge.js"),
]);
// Special direct endpoints are not registered queue routes.
for (const [method, endpoint] of Object.entries({
  ping: "ping",
  getQueueInfo: "queue/info",
  getTicketStatus: "queue/status",
})) {
  const entry = bridgeMethods.get(method);
  if (entry) entry.specialEndpoint = endpoint;
}

// ── tool-tier metadata from the pinned server ──
const tiersSrc = read(join(ROOT, "src", "tool-tiers.js"));
const overridesBlock = tiersSrc.match(/const ROUTE_OVERRIDES = \{([\s\S]*?)\n\};/)?.[1] ?? "";
const ROUTE_OVERRIDES = Object.fromEntries(
  [...overridesBlock.matchAll(/(\w+):\s*"([^"]+)"/g)].map((m) => [m[1], m[2]]),
);
const coreBlock = tiersSrc.match(/const CORE_TOOLS = new Set\(\[([\s\S]*?)\n\]\);/)?.[1] ?? "";
const CORE_TOOLS = new Set([...coreBlock.matchAll(/"([^"]+)"/g)].map((m) => m[1]));
const readOnlyCoreBlock = tiersSrc.match(/const READ_ONLY_CORE_TOOLS = new Set\(\[([\s\S]*?)\n\]\);/)?.[1] ?? "";
const READ_ONLY_CORE_TOOLS = new Set([...readOnlyCoreBlock.matchAll(/"([^"]+)"/g)].map((m) => m[1]));
const lazyRoute = (name) => {
  if (Object.hasOwn(ROUTE_OVERRIDES, name)) return ROUTE_OVERRIDES[name];
  if (!/^unity_[a-z0-9]+(_[a-z0-9]+)+$/.test(name)) return null;
  const parts = name.slice("unity_".length).split("_");
  return `${parts[0]}/${parts.slice(1).join("-")}`;
};

// ── collect tool definitions and their source arrays ──
const allEditor = [...editorTools, ...umaTools, ...probuilderTools];
const tiers = splitToolTiers(allEditor);
const sourceArrays = new Map([
  ...instanceTools.map((t) => [t, "src/tools/instance-tools.js"]),
  ...hubTools.map((t) => [t, "src/tools/hub-tools.js"]),
  ...contextTools.map((t) => [t, "src/tools/context-tools.js"]),
  ...editorTools.map((t) => [t, "src/tools/editor-tools.js"]),
  ...umaTools.map((t) => [t, "src/tools/uma-tools.js"]),
  ...probuilderTools.map((t) => [t, "src/tools/probuilder-tools.js"]),
  ...tiers.coreTools.map((t) => [t, "src/tools/editor-tools.js"]),
  ...tiers.metaTools.map((t) => [t, "src/tool-tiers.js"]),
]);
const sourceFor = (tool) => sourceArrays.get(tool) ?? "generated";
const w = process.env.MCP_PLUGIN_PATH ?? PLUGIN;
const pluginPkg = JSON.parse(read(join(w, "package.json")));
const routesSrc = read(join(w, "Editor", "MCPBridgeServer.Routes.g.cs"));
const pluginRouteIds = [...routesSrc.matchAll(/^\s+"([^"]+)",\s*$/gm)].map((m) => m[1]);
const pluginRouteSet = new Set(pluginRouteIds);
const pluginBridgeSrc = read(join(w, "Editor", "MCPBridgeServer.cs"));
const pluginPolicySrc = read(join(w, "Editor", "MCPCommandPolicy.cs"));
const policyReadOnly = new Set(
  [...(pluginPolicySrc.match(/ReadOnlyRoutes[^{]*\{([\s\S]*?)\};/)?.[1] ?? "").matchAll(/"([^"\r\n]+)"/g)].map((m) => m[1]),
);

// Route handler fingerprints: slice each case block from the dispatcher switch.
const switchStart = pluginBridgeSrc.indexOf("private static object RouteRequest");
const switchEnd = switchStart >= 0 ? pluginBridgeSrc.indexOf("\n                default:", switchStart) : -1;
const switchBody = switchStart >= 0 && switchEnd > switchStart ? pluginBridgeSrc.slice(switchStart, switchEnd) : "";
const routeHandlerFingerprint = new Map();
for (const match of switchBody.matchAll(/^\s*case "([^"]+)":/gm)) {
  const start = match.index;
  const next = switchBody.slice(match.index + match[0].length);
  const nextCase = next.search(/^\s*case "/m);
  const nextDefault = next.search(/^\s*default:/m);
  const stops = [nextCase, nextDefault].filter((n) => n >= 0);
  const end = stops.length ? match.index + match[0].length + Math.min(...stops) : switchBody.length;
  const normalized = switchBody.slice(start, end).replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
  routeHandlerFingerprint.set(match[1], sha256(normalized));
}
const deferredBlock = pluginBridgeSrc.match(/_deferredRoutes[^{]*\{([\s\S]*?)\};/)?.[1] ?? "";
const deferredRoutes = new Set([...deferredBlock.matchAll(/\{\s*"([^"]+)"\s*,/g)].map((m) => m[1]));

function inspectHandler(tool) {
  let src;
  try {
    src = Function.prototype.toString.call(tool.handler);
  } catch {
    src = "";
  }
  const methods = [];
  for (const match of src.matchAll(/bridge\.([A-Za-z0-9_]+)\s*\(/g)) {
    if (match[1] !== "sendCommand" && !methods.includes(match[1])) methods.push(match[1]);
  }
  const directRoutes = [...new Set([...src.matchAll(/bridge\.sendCommand\(\s*["']([^"']+)["']/g)].map((m) => m[1]))];
  const methodRoutes = [];
  const specialEndpoints = [];
  for (const method of methods) {
    const info = bridgeMethods.get(method);
    if (!info) continue;
    for (const route of info.routes) if (!methodRoutes.includes(route)) methodRoutes.push(route);
    if (info.specialEndpoint) specialEndpoints.push(info.specialEndpoint);
    for (const url of info.endpoints) {
      if (!["ping", "queue/info", "queue/status"].includes(url)) specialEndpoints.push(url);
    }
  }
  return { methods, directRoutes, methodRoutes, specialEndpoints };
}

const toolDefsInOrder = [];
for (const tool of [...instanceTools, ...hubTools, ...tiers.coreTools, ...tiers.metaTools, ...contextTools, ...tiers.advancedTools ?? []]) {
  toolDefsInOrder.push(tool);
}
// splitToolTiers does not return advancedTools; derive it from the editor arrays.
const returnedCore = new Set(tiers.coreTools);
const returnedMeta = new Set(tiers.metaTools);
for (const tool of allEditor) if (!returnedCore.has(tool) && !returnedMeta.has(tool)) toolDefsInOrder.push(tool);

const seenToolNames = new Set();
const tools = [];
for (const tool of toolDefsInOrder) {
  if (seenToolNames.has(tool.name)) throw new Error(`duplicate tool name: ${tool.name}`);
  seenToolNames.add(tool.name);
  const fromEditor = allEditor.includes(tool);
  const meta = tiers.metaTools.includes(tool);
  const tier = meta ? "meta" : tiers.coreTools.includes(tool) ? "core" : fromEditor ? "advanced" : instanceTools.includes(tool) ? "instance" : hubTools.includes(tool) ? "hub" : "context";
  const inspected = inspectHandler(tool);
  const derived = lazyRoute(tool.name);
  let route = null;
  let routeSource = "none";
  let specialEndpoint = null;
  if (fromEditor) {
    const direct = inspected.directRoutes[0];
    if (direct) {
      route = direct;
      routeSource = "handler-direct-route";
    } else if (inspected.methodRoutes.length > 0) {
      route = inspected.methodRoutes[0];
      routeSource = ROUTE_OVERRIDES[tool.name] ? "route-override" : "handler-bridge-route";
    } else if (inspected.specialEndpoints.includes("queue/info") || inspected.specialEndpoints.includes("queue/status")) {
      specialEndpoint = inspected.specialEndpoints.find((e) => e === "queue/info" || e === "queue/status");
      routeSource = "special-endpoint";
    } else if (tool.name === "unity_editor_ping") {
      route = "ping";
      routeSource = "route-override";
    }
    // Only accept a route that is actually registered by the pinned plugin.
    if (route && !pluginRouteSet.has(route) && route !== "ping") {
      throw new Error(`tool ${tool.name} resolved to unregistered route ${route}`);
    }
  } else if (meta) {
    route = null;
    routeSource = "gateway";
  } else if (tier === "hub") {
    routeSource = "host-unity-hub";
  } else if (tier === "instance") {
    routeSource = "instance-discovery";
  } else if (tier === "context") {
    routeSource = "context-resource";
    specialEndpoint = "context";
  }
  const resolvedByHandler = fromEditor && (route !== null || specialEndpoint !== null);
  tools.push({
    name: tool.name,
    tier,
    operation: tier !== "meta",
    source: sourceFor(tool),
    description: tool.description ?? "",
    descriptionSha256: sha256(tool.description ?? ""),
    inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
    inputSchemaSha256: sha256(canonical(tool.inputSchema ?? {})),
    required: Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : [],
    route,
    routeSource,
    specialEndpoint,
    lazyRoute: tier === "advanced" ? derived : null,
    lazyDispatchMatchesHandler: tier === "advanced" ? derived === route : null,
    readOnlyPolicy: route ? policyReadOnly.has(route) : null,
    gateway: tier === "advanced" ? "unity_advanced_tool" : tier === "core" && READ_ONLY_CORE_TOOLS.has(tool.name) ? "core-read-only-proxy" : "direct",
    exposedDirectly: tier !== "advanced",
    handlerBridgeMethods: inspected.methods,
    handlerDirectRoutes: inspected.directRoutes,
    handlerMethodRoutes: inspected.methodRoutes,
    handlerSpecialEndpoints: inspected.specialEndpoints,
  });
}

// ── plugin route inventory ──
const routes = pluginRouteIds.map((route) => {
  const category = route === "ping" || route === "_meta/routes" ? "internal" : route.split("/")[0];
  const mappedTools = tools.filter((t) => t.route === route).map((t) => t.name);
  const internalUsers = route === "_meta/routes" ? ["unity_list_advanced_tools"] : [];
  return {
    route,
    category,
    readOnly: policyReadOnly.has(route),
    registeredByPlugin: true,
    dispatch: routeHandlerFingerprint.has(route) ? "switch" : deferredRoutes.has(route) ? "deferred-dictionary" : "special",
    handlerFingerprint: routeHandlerFingerprint.get(route) ?? null,
    tools: mappedTools.length ? mappedTools : internalUsers,
    toolNamesByLazyDerivation: tools.filter((t) => t.lazyRoute === route).map((t) => t.name),
    graphicsRequirement: "unknown",
    nativeModes: [],
    packageDependency: null,
    status: "unverified",
  };
});

const routeToolMap = new Map(tools.filter((t) => t.route).map((t) => [t.name, t.route]));
const routedTools = [...routeToolMap.values()];
const unmappedPluginRoutes = pluginRouteIds.filter((r) => r !== "_meta/routes" && !routedTools.includes(r));
const unregisteredToolRoutes = tools.filter((t) => t.route && !pluginRouteSet.has(t.route)).map((t) => ({ tool: t.name, route: t.route }));
const lazyMismatches = tools
  .filter((t) => t.tier === "advanced" && t.lazyDispatchMatchesHandler === false)
  .map((t) => ({ tool: t.name, lazyRoute: t.lazyRoute, handlerRoute: t.route }));

const counts = {
  declaredTools: tools.length,
  namedOperations: tools.filter((t) => t.operation).length,
  metaGateways: tools.filter((t) => !t.operation).length,
  individualToolsExposed: tools.filter((t) => t.exposedDirectly).length,
  pluginTools: allEditor.length,
  coreTools: tools.filter((t) => t.tier === "core").length,
  advancedTools: tools.filter((t) => t.tier === "advanced").length,
  hubTools: tools.filter((t) => t.tier === "hub").length,
  instanceTools: tools.filter((t) => t.tier === "instance").length,
  contextTools: tools.filter((t) => t.tier === "context").length,
  pluginRoutes: pluginRouteIds.length,
  routesDispatchedBySwitch: routeHandlerFingerprint.size,
  routesDispatchedByDeferredOnly: pluginRouteIds.filter((r) => !routeHandlerFingerprint.has(r) && deferredRoutes.has(r)).length,
  deferredDictionaryEntries: deferredRoutes.size,
  readOnlyRoutes: policyReadOnly.size,
  toolsMappedToPluginRoutes: routedTools.length,
  toolsWithNonRouteEndpoints: tools.filter((t) => t.specialEndpoint).length,
  advancedLazyDispatchMismatches: lazyMismatches.length,
};

const upstreamTools = {
  schemaVersion: 1,
  product: HANDOFF.product,
  manifest: "upstream-tools",
  generatedBy: "scripts/generate-baseline-manifests.mjs",
  baseline: BASELINE,
  provenance: {
    nodePackage: { name: "anklebreaker-unity-mcp", version: "2.36.0" },
    pluginPackage: { name: pluginPkg.name, version: pluginPkg.version, unity: pluginPkg.unity, unityRelease: pluginPkg.unityRelease },
    note: "Frozen from the pinned server/plugin commits. batching/advanced-oracle behavior is the compatibility authority.",
  },
  counts,
  sha256: {
    canonicalToolNames: sha256([...seenToolNames].sort().join("\n")),
    canonicalRouteIds: sha256([...pluginRouteIds].sort().join("\n")),
    toolSchemas: sha256(tools.map((t) => `${t.name}:${t.inputSchemaSha256}`).join("\n")),
    pluginRoutesFile: sha256(routesSrc),
  },
  reconciliation: {
    unmappedPluginRoutes,
    unregisteredToolRoutes,
    lazyMismatches,
    dynamicOnlyToolNames: pluginRouteIds
      .filter((r) => r !== "_meta/routes" && !routedTools.includes(r))
      .map((r) => ({ route: r, toolName: `unity_${r.replace(/\//g, "_").replace(/-/g, "_")}`, note: "Registered plugin route with no cached Node tool. The pinned server advertises it through dynamic discovery when a live plugin returns _meta/routes." })),
    note: "A lazy mismatch means unity_advanced_tool resolves the cached handler correctly, while name-derived lazy dispatch would target a different route. The pinned server's dynamic discovery excludes these names; the Rust port must preserve that guard.",
  },
  tools,
};

const upstreamRoutes = {
  schemaVersion: 1,
  product: HANDOFF.product,
  manifest: "upstream-routes",
  generatedBy: "scripts/generate-baseline-manifests.mjs",
  baseline: BASELINE,
  provenance: {
    routeRegistryFile: "Editor/MCPBridgeServer.Routes.g.cs",
    dispatcherFile: "Editor/MCPBridgeServer.cs",
    policyFile: "Editor/MCPCommandPolicy.cs",
    pluginPackage: pluginPkg.name,
    pluginVersion: pluginPkg.version,
    unityFloor: pluginPkg.unity,
    unityReleaseFloor: pluginPkg.unityRelease,
    note: "Route IDs come from the generated registry. The registry is generated from the native dispatcher; it is not hand-edited.",
  },
  counts,
  sha256: {
    canonicalRouteIds: sha256([...pluginRouteIds].sort().join("\n")),
    dispatcher: sha256(pluginBridgeSrc),
    policy: sha256(pluginPolicySrc),
    generatedRegistry: sha256(routesSrc),
  },
  routes,
};

const plannedManoTools = [
  {
    name: "mano_project",
    phase: 4,
    purpose: "Project catalog: add/list/remove/refresh known Unity projects and resolve Unity versions.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "list", "remove", "refresh"] },
        path: { type: "string" },
        id: { type: "string" },
        json: { type: "boolean" },
      },
      required: ["action"],
    },
  },
  {
    name: "mano_worker",
    phase: 4,
    purpose: "Start/stop/restart/switch/drain the managed per-project Unity worker with explicit mode and policy.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["start", "stop", "status", "restart", "switch", "drain"] },
        project: { type: "string" },
        mode: { type: "string", enum: ["batch-gpu", "batch-cpu", "runtime", "gui", "offline"] },
        policy: { type: "string", enum: ["cold", "warm", "persistent"] },
        wait: { type: "boolean" },
      },
      required: ["action", "project"],
    },
  },
  {
    name: "mano_resources",
    phase: 4,
    purpose: "Report owned worker process trees, private memory, idle leases and configured budgets.",
    inputSchema: { type: "object", properties: { project: { type: "string" }, json: { type: "boolean" } } },
  },
  {
    name: "mano_daemon",
    phase: 4,
    purpose: "User-scoped supervisor status, start/stop, and configuration inspection.",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string", enum: ["status", "start", "stop", "reload"] } },
      required: ["action"],
    },
  },
  {
    name: "mano_capabilities",
    phase: 1,
    purpose: "Inspect native, plugin, supervisor and package capability matrix without guessing.",
    inputSchema: { type: "object", properties: { project: { type: "string" }, json: { type: "boolean" } } },
  },
  {
    name: "mano_compile",
    phase: 4,
    purpose: "Wait for compilation and return durable compiler diagnostics across domain reloads.",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string" }, wait: { type: "boolean" }, baseline: { type: "string" } },
    },
  },
  {
    name: "mano_preview_ui",
    phase: 6,
    purpose: "Render an isolated, source-preserving UI snapshot at explicit viewport sizes.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        prefab: { type: "string" },
        scene: { type: "string" },
        sizes: { type: "array", items: { type: "string" } },
        state: { type: "string" },
      },
    },
  },
  {
    name: "mano_preview_scene",
    phase: 6,
    purpose: "Render a 3D scene camera offscreen using the native camera/render-texture path.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        camera: { type: "string" },
        size: { type: "string" },
        approximateOverlay: { type: "boolean" },
      },
    },
  },
  {
    name: "mano_preview_runtime",
    phase: 6,
    purpose: "Start explicit runtime/Play Mode preview, drive actual input and capture real frames.",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string" }, interactive: { type: "boolean" }, action: { type: "string" } },
    },
  },
  {
    name: "mano_doctor",
    phase: 9,
    purpose: "Check binaries, Unity installs, licenses, native bridge reachability and safe-mode requirements.",
    inputSchema: { type: "object", properties: { json: { type: "boolean" } } },
  },
  {
    name: "mano_benchmark",
    phase: 10,
    purpose: "Run reproducible mock/native benchmark workloads and report measured latency/memory.",
    inputSchema: { type: "object", properties: { suite: { type: "string" }, json: { type: "boolean" } } },
  },
];

const manoManifest = {
  schemaVersion: 1,
  product: HANDOFF.product,
  manifest: "mano-tools",
  description: "Mano-specific MCP tools. Reserved names do not collide with any upstream tool; implementation and evidence are tracked in capability-matrix.json.",
  namingRule: "Mano-specific capabilities use the mano_ prefix; upstream names remain unchanged.",
  tools: plannedManoTools,
};

const capabilityEntries = [
  ...tools.map((t) => ({
    id: t.name,
    surface: "upstream-tool",
    tier: t.tier,
    route: t.route,
    specialEndpoint: t.specialEndpoint,
    sourceRef: `${BASELINE.server.repository}@${BASELINE.server.commit}`,
    handlerSchemaFingerprint: `schema:${t.inputSchemaSha256};handler:${t.handlerBridgeMethods.join(",") || "none"}`,
    aliases: t.lazyRoute && t.lazyRoute !== t.route ? [{ kind: "lazy-route", route: t.lazyRoute, dispatchable: false }] : [],
    nativeModes: [],
    graphicsRequirement: "unknown",
    requirements: "to-be-verified-in-native-fixtures",
    expectedContract: "Controlled by pinned Node oracle and Rust differential contract tests",
    contractTestId: null,
    nativeTestId: null,
    status: "unverified",
    evidence: [],
  })),
  ...routes
    .filter((r) => r.route === "_meta/routes" || r.tools.length === 0)
    .map((r) => ({
      id: `route:${r.route}`,
      surface: "upstream-route",
      tier: "internal",
      route: r.route,
      specialEndpoint: null,
      sourceRef: `${BASELINE.plugin.repository}@${BASELINE.plugin.commit}`,
      handlerSchemaFingerprint: `handler:${r.handlerFingerprint ?? "special"}`,
      aliases: [],
      nativeModes: [],
      graphicsRequirement: "unknown",
      requirements: "to-be-verified-in-native-fixtures",
      expectedContract: "Controlled by generated route registry and native fixture tests",
      contractTestId: null,
      nativeTestId: null,
      status: "unverified",
      evidence: [],
    })),
  ...plannedManoTools.map((t) => ({
    id: t.name,
    surface: "mano-tool",
    tier: "new",
    route: null,
    specialEndpoint: null,
    sourceRef: "docs/DECISIONS.md#new-mano-capabilities",
    handlerSchemaFingerprint: `planned-schema:${sha256(canonical(t.inputSchema))}`,
    aliases: [],
    nativeModes: [],
    graphicsRequirement: "unknown",
    requirements: "phase-gated",
    expectedContract: "Implemented and verified in its declared phase",
    contractTestId: null,
    nativeTestId: null,
    status: "unverified",
    evidence: [],
  })),
];

const capabilityMatrix = {
  schemaVersion: 1,
  product: HANDOFF.product,
  manifest: "capability-matrix",
  generatedBy: "scripts/generate-baseline-manifests.mjs",
  baseline: BASELINE,
  statusLegend: ["unverified", "implemented_unverified", "verified", "blocked"],
  notes: [
    "Every entry starts unverified at Phase 0. Only actual tests may promote it.",
    "NativeModes and graphics/package requirements are populated from native evidence, not guessed.",
    "A skipped or mock-only test never counts as verified native parity.",
  ],
  summary: {
    total: capabilityEntries.length,
    unverified: capabilityEntries.filter((e) => e.status === "unverified").length,
    implementedUnverified: 0,
    verified: 0,
    blocked: 0,
  },
  entries: capabilityEntries,
};

const manifestWrites = [
  ["upstream-tools.json", upstreamTools],
  ["upstream-routes.json", upstreamRoutes],
  ["mano-tools.json", manoManifest],
  ["capability-matrix.json", capabilityMatrix],
].map(([name, data]) => writeJson(name, data));

const index = {
  schemaVersion: 1,
  product: HANDOFF.product,
  generatedBy: "scripts/generate-baseline-manifests.mjs",
  baseline: BASELINE,
  counts,
  reconciliation: { ...upstreamTools.reconciliation },
  files: manifestWrites,
};
writeJson("INDEX.json", index);

console.log(JSON.stringify({ counts, manifests: manifestWrites, reconciliation: upstreamTools.reconciliation }, null, 2));
if (unmappedPluginRoutes.length) console.warn(`WARN: ${unmappedPluginRoutes.length} plugin routes have no handler tool mapping`);
