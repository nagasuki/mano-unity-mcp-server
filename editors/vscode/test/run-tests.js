"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { activate, deactivate } = require("../extension.js");

const argv = process.argv.slice(2);
const reportArgIndex = argv.indexOf("--report");
const reportPath = reportArgIndex >= 0 ? path.resolve(argv[reportArgIndex + 1]) : null;
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mano-vscode-extension-"));
const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const assertions = [];
let failure = null;

function check(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  assert.ok(condition, label);
}

function createHarness() {
  const calls = [];
  const messages = [];
  const opened = [];
  const commands = new Map();
  const mementos = new Map();
  const projects = [
    { name: "GameOne", path: "D:/Projects/GameOne", unity_version: "6000.6.0f1" },
    { name: "GameTwo", path: "D:/Projects/GameTwo", unity_version: "6000.6.0f1" },
  ];
  const behavior = {
    quickPick: async () => undefined,
    inputBox: async () => undefined,
    infoAction: async () => undefined,
    failTool: null,
  };
  const outputChannel = {
    lines: [],
    shown: 0,
    appendLine(line) {
      this.lines.push(String(line));
    },
    show() {
      this.shown += 1;
    },
    clear() {
      this.lines.length = 0;
    },
    dispose() {},
  };
  const statusItem = {
    text: "",
    tooltip: "",
    command: "",
    visible: false,
    show() {
      this.visible = true;
    },
    hide() {
      this.visible = false;
    },
    dispose() {},
  };
  const toolPayloads = {
    unity_scene_hierarchy: {
      success: true,
      name: "SampleScene",
      nodes: [{ name: "MainCamera" }, { name: "Player", children: [{ name: "Weapon" }] }],
    },
    unity_gameobject_info: {
      name: "Player",
      path: "Player",
      components: [{ type: "Transform" }, { type: "PlayerController" }],
    },
    unity_console_log: {
      count: 1,
      entries: [{ type: "Log", message: "hello from test" }],
    },
  };
  const vscode = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ProgressLocation: { Notification: 15 },
    Uri: {
      file(fsPath) {
        return { scheme: "file", fsPath, path: fsPath };
      },
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: tempRoot } }],
      getConfiguration(section) {
        return {
          get(key, fallback) {
            if (section !== "manoUnityMCP") return fallback;
            if (key === "executablePath") return "manou";
            if (key === "previewSize") return "1280x720";
            return fallback;
          },
        };
      },
    },
    window: {
      createOutputChannel() {
        return outputChannel;
      },
      createStatusBarItem() {
        return statusItem;
      },
      async showQuickPick(items) {
        return behavior.quickPick(items);
      },
      async showInputBox(options) {
        return behavior.inputBox(options);
      },
      async showInformationMessage(message, ...actions) {
        messages.push({ type: "info", message, actions });
        return behavior.infoAction(message, actions);
      },
      async showWarningMessage(message, ...actions) {
        messages.push({ type: "warning", message, actions });
        return undefined;
      },
      async showErrorMessage(message, ...actions) {
        messages.push({ type: "error", message, actions });
        return undefined;
      },
      async withProgress(_options, task) {
        return task(
          { report() {} },
          { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) }
        );
      },
    },
    commands: {
      registerCommand(name, handler) {
        commands.set(name, handler);
        return { dispose() {} };
      },
      async executeCommand(name, ...args) {
        if (name === "vscode.open") {
          opened.push(args[0]);
        }
        return undefined;
      },
    },
  };
  const context = {
    subscriptions: [],
    workspaceState: {
      get(key) {
        return mementos.get(key);
      },
      async update(key, value) {
        if (value === undefined) mementos.delete(key);
        else mementos.set(key, value);
      },
    },
    globalStorageUri: vscode.Uri.file(tempRoot),
    extensionPath: path.join(__dirname, ".."),
  };
  const cli = {
    async run(args) {
      calls.push(args.slice());
      if (args[0] === "project" && args[1] === "list") {
        return {
          stdout: JSON.stringify({ count: projects.length, projects: projects.slice() }),
          stderr: "",
        };
      }
      if (args[0] === "project" && args[1] === "add") {
        const addPath = args[args.indexOf("--path") + 1];
        const name = path.win32.basename(String(addPath).replace(/\\/g, "/"));
        const record = { name, path: addPath };
        projects.push(record);
        return { stdout: JSON.stringify(record), stderr: "" };
      }
      if (args[0] === "call") {
        const tool = args[1];
        if (behavior.failTool === tool) {
          throw new Error("simulated tool failure");
        }
        const payload = toolPayloads[tool];
        if (!payload) throw new Error(`unexpected tool ${tool}`);
        return {
          stdout: JSON.stringify({
            success: true,
            isError: false,
            tool,
            outcomeCertainty: "known",
            content: [{ type: "text", text: JSON.stringify({ success: true, data: payload }) }],
          }),
          stderr: "",
        };
      }
      if (args[0] === "preview" && args[1] === "scene") {
        const outDir = args[args.indexOf("--out") + 1];
        fs.mkdirSync(outDir, { recursive: true });
        const imagePath = path.join(outDir, "ScenePreview.png");
        fs.writeFileSync(imagePath, Buffer.from(pngBase64, "base64"));
        return { stdout: JSON.stringify({ success: true, kind: "scene-preview", outputs: [imagePath] }), stderr: "" };
      }
      if (args[0] === "doctor") {
        return {
          stdout: JSON.stringify({
            product: "Mano Unity MCP",
            version: "0.1.0",
            runtime: { native: true },
            capabilities: { mcpStdio: true, cliBench: true },
          }),
          stderr: "",
        };
      }
      throw new Error(`unexpected CLI args: ${args.join(" ")}`);
    },
  };
  return {
    vscode,
    context,
    cli,
    calls,
    behavior,
    outputChannel,
    statusItem,
    commands,
    mementos,
    messages,
    opened,
    projects,
  };
}

function hasCall(harness, predicate) {
  return harness.calls.some(predicate);
}

(async () => {
  try {
    check(typeof activate === "function" && typeof deactivate === "function", "extension exports activate/deactivate");
    const harness = createHarness();
    const api = activate(harness.context, { vscode: harness.vscode, cli: harness.cli });
    check(api && typeof api === "object", "activate returns a small API object");
    const expectedCommands = [
      "manoUnityMCP.selectProject",
      "manoUnityMCP.showHierarchy",
      "manoUnityMCP.inspectObject",
      "manoUnityMCP.showConsole",
      "manoUnityMCP.previewScene",
      "manoUnityMCP.doctor",
    ];
    check(expectedCommands.every((name) => harness.commands.has(name)), "all contributed commands are registered");
    check(harness.statusItem.visible && harness.statusItem.text === "Mano: Select Project", "status bar starts with Select Project");

    harness.behavior.quickPick = async (items) => items.find((item) => item.label === "GameOne");
    await harness.commands.get("manoUnityMCP.selectProject")();
    check(harness.mementos.get("manoUnityMCP.project") === "GameOne", "project picker stores the selected project in workspace state");
    check(harness.statusItem.text.includes("GameOne"), "status bar shows the selected project");
    check(hasCall(harness, (args) => args.join(" ") === "project list --json"), "project picker calls manou project list --json");

    harness.outputChannel.lines.length = 0;
    await harness.commands.get("manoUnityMCP.showHierarchy")();
    const hierarchyText = harness.outputChannel.lines.join("\n");
    check(hierarchyText.includes("Scene hierarchy") && hierarchyText.includes("SampleScene") && hierarchyText.includes("MainCamera"), "hierarchy command prints scene data");
    check(hasCall(harness, (args) => args[0] === "call" && args[1] === "unity_scene_hierarchy" && args.includes("GameOne")), "hierarchy command routes unity_scene_hierarchy through manou call");
    check(harness.outputChannel.shown > 0, "workbench output channel is shown");

    harness.outputChannel.lines.length = 0;
    harness.behavior.inputBox = async (options) =>
      String(options.prompt || "").includes("GameObject") ? "Player" : undefined;
    await harness.commands.get("manoUnityMCP.inspectObject")();
    const inspectorText = harness.outputChannel.lines.join("\n");
    check(inspectorText.includes("Inspector") && inspectorText.includes("PlayerController"), "inspector command prints GameObject details");
    check(hasCall(harness, (args) => args[0] === "call" && args[1] === "unity_gameobject_info" && args.join(" ").includes('"path":"Player"')), "inspector command passes the prompted object path");
    harness.behavior.inputBox = async () => undefined;

    harness.outputChannel.lines.length = 0;
    await harness.commands.get("manoUnityMCP.showConsole")();
    check(harness.outputChannel.lines.join("\n").includes("hello from test"), "console command prints Unity console messages");
    check(hasCall(harness, (args) => args[0] === "call" && args[1] === "unity_console_log" && args.join(" ").includes('"count":100')), "console command requests recent messages");

    harness.outputChannel.lines.length = 0;
    harness.opened.length = 0;
    harness.behavior.infoAction = async (_message, actions) => (actions.includes("Open") ? "Open" : undefined);
    await harness.commands.get("manoUnityMCP.previewScene")();
    check(hasCall(harness, (args) => args[0] === "preview" && args[1] === "scene" && args.includes("1280x720") && args.join(" ").includes("--out")), "scene preview command calls manou preview scene with size and output directory");
    check(harness.opened.length === 1 && harness.opened[0].fsPath.endsWith(".png") && fs.existsSync(harness.opened[0].fsPath), "scene preview opens the saved PNG when the user chooses Open");
    check(harness.messages.some((message) => message.type === "info" && message.message.includes("scene preview saved")), "scene preview reports the saved preview");
    harness.behavior.infoAction = async () => undefined;

    harness.outputChannel.lines.length = 0;
    await harness.commands.get("manoUnityMCP.doctor")();
    const doctorText = harness.outputChannel.lines.join("\n");
    check(doctorText.includes("Doctor") && doctorText.includes("Mano Unity MCP") && doctorText.includes("native"), "doctor command prints native runtime diagnostics");
    check(hasCall(harness, (args) => args.join(" ") === "doctor --json"), "doctor command calls manou doctor --json");

    harness.behavior.quickPick = async (items) => items.find((item) => item.action === "add");
    harness.behavior.inputBox = async (options) =>
      String(options.prompt || "").includes("Unity project folder") ? "D:/Projects/NewGame" : undefined;
    await harness.commands.get("manoUnityMCP.selectProject")();
    check(harness.mementos.get("manoUnityMCP.project") === "NewGame", "project picker can add and select a new project");
    check(hasCall(harness, (args) => args[0] === "project" && args[1] === "add" && args.includes("D:/Projects/NewGame")), "add-project flow calls manou project add with the path");
    check(harness.projects.some((project) => project.name === "NewGame"), "fake catalog contains the added project");
    harness.behavior.inputBox = async () => undefined;

    const errorsBefore = harness.messages.filter((message) => message.type === "error").length;
    harness.behavior.failTool = "unity_scene_hierarchy";
    await harness.commands.get("manoUnityMCP.showHierarchy")();
    const errorsAfter = harness.messages.filter((message) => message.type === "error").length;
    check(errorsAfter === errorsBefore + 1 && harness.messages.some((message) => message.message.includes("simulated tool failure")), "command failures surface through showErrorMessage without rejecting");
    harness.behavior.failTool = null;

    const report = {
      schemaVersion: 1,
      phase: 9,
      component: "vscode-extension-smoke",
      status: "pass",
      environment: {
        os: process.platform,
        node: process.version,
        extensionVersion: require("../package.json").version,
        vscodeEngine: require("../package.json").engines.vscode,
        host: "mocked VS Code API + fake CLI (no live VS Code host)",
      },
      assertions: assertions.map((assertion) => assertion.label),
      assertionsPassed: assertions.length,
      files: [
        "editors/vscode/package.json",
        "editors/vscode/extension.js",
        "editors/vscode/lib/cli.js",
        "editors/vscode/test/run-tests.js",
      ],
      commands: expectedCommands,
      knownLimitations: [
        "Commands were exercised with a mocked VS Code API and a deterministic fake CLI; a live VS Code host, real extension activation, VSIX packaging and installation were not run.",
        "Hierarchy/inspector/console requests use a fake tool payload in this test; native Unity worker execution for those three commands is covered by other Mano smokes, not this extension test.",
        "The extension requires the native manou executable on PATH or via manoUnityMCP.executablePath; this validation did not perform a clean-machine installation.",
      ],
    };
    if (reportPath) {
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    }
    console.log(`VS Code extension smoke passed: ${assertions.length} assertions.`);
  } catch (error) {
    failure = error;
    const report = {
      schemaVersion: 1,
      phase: 9,
      component: "vscode-extension-smoke",
      status: "failed",
      assertions: assertions.map((assertion) => assertion.label),
      assertionsPassed: assertions.length,
      error: String(error?.stack ?? error),
    };
    if (reportPath) {
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    }
    console.error(String(error?.stack ?? error));
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  if (failure) process.exitCode = 1;
})();
