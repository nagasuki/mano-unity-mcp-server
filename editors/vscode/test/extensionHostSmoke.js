"use strict";

// Runs inside a real VS Code Extension Host launched with
// --extensionDevelopmentPath (and --extensionTestsPath pointing at this file).
// It verifies activation, command registration and one real command-to-CLI
// invocation. The native binary is replaced by a deterministic fake executable
// via the isolated user-data settings; this file is excluded from the VSIX.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const vscode = require("vscode");

async function run() {
  const reportPath = process.env.MANO_VSCODE_HOST_REPORT;
  const logPath = process.env.MANO_FAKE_CLI_LOG;
  const report = {
    status: "failed",
    startedAtUtc: new Date().toISOString(),
    vscodeVersion: vscode.version,
    extensionFound: false,
    active: false,
    commands: [],
    configuredExecutable: null,
    fakeCliLines: [],
  };
  try {
    assert.ok(reportPath, "MANO_VSCODE_HOST_REPORT is set");
    assert.ok(logPath, "MANO_FAKE_CLI_LOG is set");
    const extension = vscode.extensions.getExtension("mano-studio.mano-unity-mcp");
    report.extensionFound = Boolean(extension);
    assert.ok(extension, "extension is discoverable in the extension host");
    report.packageJSON = {
      name: extension.packageJSON.name,
      version: extension.packageJSON.version,
      publisher: extension.packageJSON.publisher,
    };
    await extension.activate();
    report.active = extension.isActive;
    assert.equal(extension.isActive, true, "extension activates in the real extension host");

    const allCommands = await vscode.commands.getCommands(true);
    report.commands = allCommands.filter((name) => name.startsWith("manoUnityMCP.")).sort();
    for (const id of [
      "manoUnityMCP.selectProject",
      "manoUnityMCP.showHierarchy",
      "manoUnityMCP.inspectObject",
      "manoUnityMCP.showConsole",
      "manoUnityMCP.previewScene",
      "manoUnityMCP.doctor",
    ]) {
      assert.ok(report.commands.includes(id), `command is registered: ${id}`);
    }

    const configuration = vscode.workspace.getConfiguration("manoUnityMCP");
    report.configuredExecutable = String(configuration.get("executablePath", "") || "");
    assert.ok(report.configuredExecutable.toLowerCase().endsWith("fake-manou.exe"), "isolated settings point the extension at the fake CLI");

    await vscode.commands.executeCommand("manoUnityMCP.doctor");
    let lines = [];
    for (let attempt = 0; attempt < 100; attempt++) {
      if (fs.existsSync(logPath)) {
        const text = fs.readFileSync(logPath, "utf8").trim();
        if (text) {
          lines = text.split(/\r?\n/);
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    report.fakeCliLines = lines;
    assert.ok(lines.some((line) => line === "doctor\u001f--json"), "doctor command invokes the CLI with doctor --json through the extension host");
    report.status = "pass";
  } catch (error) {
    report.error = String(error && error.stack || error);
    throw error;
  } finally {
    report.finishedAtUtc = new Date().toISOString();
    if (reportPath) {
      try {
        fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
      } catch {
        // The host process exit is still the failure signal.
      }
    }
  }
}

module.exports = { run };
