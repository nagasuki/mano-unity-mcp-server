"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  createCli,
  parseJsonOutput,
  extractToolPayload,
  newestPng,
} = require("./lib/cli.js");

const PROJECT_STATE_KEY = "manoUnityMCP.project";

function activate(context, dependencies = {}) {
  const vscode = dependencies.vscode || require("vscode");
  const cli = dependencies.cli || createCli(vscode);
  const output = vscode.window.createOutputChannel("Mano Unity MCP");
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.command = "manoUnityMCP.selectProject";
  context.subscriptions.push(output, status);

  let selectedProject = context.workspaceState.get(PROJECT_STATE_KEY) || undefined;

  function format(value) {
    return JSON.stringify(value, null, 2);
  }

  function updateStatus() {
    if (selectedProject) {
      status.text = `$(plug) Mano: ${selectedProject}`;
      status.tooltip = `Mano Unity project: ${selectedProject}`;
    } else {
      status.text = "Mano: Select Project";
      status.tooltip = "Select a Unity project for Mano commands";
    }
    status.show();
  }

  function showError(error) {
    const message = error instanceof Error ? error.message : String(error);
    vscode.window.showErrorMessage(`Mano: ${message}`);
  }

  function withProgress(title, task) {
    return vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: false },
      async () => task()
    );
  }

  async function run(args, options) {
    return cli.run(args, options);
  }

  async function listProjects() {
    const result = await run(["project", "list", "--json"]);
    const parsed = parseJsonOutput(result.stdout);
    return Array.isArray(parsed.projects) ? parsed.projects : [];
  }

  async function addProjectFromPrompt() {
    const projectPath = await vscode.window.showInputBox({
      prompt: "Path to the Unity project folder",
      placeHolder: "D:/Projects/MyGame",
    });
    if (!projectPath || !projectPath.trim()) {
      return null;
    }
    const result = await run(["project", "add", "--path", projectPath.trim(), "--json"]);
    const record = parseJsonOutput(result.stdout);
    if (record && record.name) {
      return String(record.name);
    }
    const projects = await listProjects();
    const normalized = projectPath.trim().replace(/\\/g, "/").toLowerCase();
    const match = projects.find(
      (project) => String(project.path || "").replace(/\\/g, "/").toLowerCase() === normalized
    );
    return match ? String(match.name) : null;
  }

  async function chooseProject() {
    const projects = await withProgress("Mano: Loading projects", listProjects);
    const items = projects.map((project) => ({
      label: String(project.name ?? project.path ?? "Unnamed project"),
      description: String(project.path ?? ""),
      detail: project.unity_version ? `Unity ${project.unity_version}` : undefined,
      project,
    }));
    items.push({
      label: "Add Unity project...",
      description: "Register a folder with the manou CLI",
      action: "add",
    });
    const choice = await vscode.window.showQuickPick(items, {
      placeHolder: "Select a Unity project",
      matchOnDescription: true,
    });
    if (!choice) {
      return null;
    }
    if (choice.action === "add") {
      return withProgress("Mano: Registering project", addProjectFromPrompt);
    }
    return choice.project ? String(choice.project.name) : null;
  }

  async function setSelectedProject(name) {
    selectedProject = name;
    await context.workspaceState.update(PROJECT_STATE_KEY, name);
    updateStatus();
    vscode.window.showInformationMessage(`Mano project: ${name}`);
  }

  async function ensureProject() {
    if (selectedProject) {
      return selectedProject;
    }
    const chosen = await chooseProject();
    if (!chosen) {
      return null;
    }
    await setSelectedProject(chosen);
    return chosen;
  }

  async function callTool(project, tool, toolArgs) {
    const args = ["call", tool, "--project", project, "--json"];
    if (toolArgs && Object.keys(toolArgs).length > 0) {
      args.push("--args", JSON.stringify(toolArgs));
    }
    const result = await withProgress(`Mano: ${tool}`, () => run(args));
    return extractToolPayload(result.stdout);
  }

  function writeOperation(title, value) {
    output.appendLine(`[Mano] ${title}`);
    output.appendLine(format(value));
    output.show(true);
  }

  async function selectProjectCommand() {
    const chosen = await chooseProject();
    if (chosen) {
      await setSelectedProject(chosen);
    }
  }

  async function showHierarchyCommand() {
    const project = await ensureProject();
    if (!project) {
      return;
    }
    const value = await callTool(project, "unity_scene_hierarchy", {
      maxDepth: 10,
      maxNodes: 2000,
    });
    writeOperation("Scene hierarchy", value);
  }

  async function inspectObjectCommand() {
    const project = await ensureProject();
    if (!project) {
      return;
    }
    const target = await vscode.window.showInputBox({
      prompt: "GameObject hierarchy path or name",
      placeHolder: "Canvas/Panel",
    });
    if (!target || !target.trim()) {
      return;
    }
    const value = await callTool(project, "unity_gameobject_info", {
      path: target.trim(),
    });
    writeOperation("Inspector", value);
  }

  async function showConsoleCommand() {
    const project = await ensureProject();
    if (!project) {
      return;
    }
    const value = await callTool(project, "unity_console_log", {
      count: 100,
      type: "all",
      includeStackTrace: "errors",
    });
    writeOperation("Console", value);
  }

  async function previewSceneCommand() {
    const project = await ensureProject();
    if (!project) {
      return;
    }
    const configuration = vscode.workspace.getConfiguration("manoUnityMCP");
    const size = String(configuration.get("previewSize", "1280x720") || "1280x720").trim();
    const previewDir = path.join(context.globalStorageUri.fsPath, "previews");
    fs.mkdirSync(previewDir, { recursive: true });
    const started = Date.now() - 1000;
    const result = await withProgress("Mano: Rendering scene preview", () =>
      run(
        ["preview", "scene", "--project", project, "--out", previewDir, "--size", size, "--json"],
        { timeout: 300000 }
      )
    );
    const parsed = parseJsonOutput(result.stdout);
    output.appendLine(`[Mano] Scene preview (${project})`);
    output.appendLine(format(parsed));
    output.show(true);
    const imagePath = newestPng(previewDir, started);
    if (!imagePath) {
      vscode.window.showWarningMessage("Mano: preview command finished but no PNG was found.");
      return;
    }
    const action = await vscode.window.showInformationMessage(
      `Mano: scene preview saved (${path.basename(imagePath)})`,
      "Open"
    );
    if (action === "Open") {
      await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(imagePath));
    }
  }

  async function doctorCommand() {
    const result = await withProgress("Mano: Doctor", () => run(["doctor", "--json"]));
    const parsed = parseJsonOutput(result.stdout);
    writeOperation("Doctor", parsed);
  }

  const handlers = {
    "manoUnityMCP.selectProject": selectProjectCommand,
    "manoUnityMCP.showHierarchy": showHierarchyCommand,
    "manoUnityMCP.inspectObject": inspectObjectCommand,
    "manoUnityMCP.showConsole": showConsoleCommand,
    "manoUnityMCP.previewScene": previewSceneCommand,
    "manoUnityMCP.doctor": doctorCommand,
  };
  for (const [id, handler] of Object.entries(handlers)) {
    context.subscriptions.push(
      vscode.commands.registerCommand(id, async (...args) => {
        try {
          await handler(...args);
        } catch (error) {
          showError(error);
        }
      })
    );
  }

  updateStatus();
  return { selectedProject };
}

function deactivate() {}

module.exports = { activate, deactivate };
