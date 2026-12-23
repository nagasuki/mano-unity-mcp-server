# Mano Unity MCP — VS Code companion

Lightweight companion for the native `manou` CLI. It adds a project picker,
scene hierarchy view, GameObject inspector, Unity console view, scene preview
and a doctor check, without webviews or a background Unity process of its own.

## Requirements

- VS Code 1.85 or newer.
- The native `manou` executable (built from the phase-9 release package or
  `cargo build --release -p mano-cli`) available on `PATH`, or configured with
  `manoUnityMCP.executablePath`.
- The `manou` CLI must already be able to reach the project through its own
  project catalog and managed worker/supervisor setup. The extension does not
  launch Unity directly.

## Commands

| Command | Action |
|---|---|
| `Mano: Select Project` | Quick-pick a registered project; can register a new folder with `manou project add`. |
| `Mano: Show Hierarchy` | Calls `unity_scene_hierarchy` and prints the result in the **Mano Unity MCP** output channel. |
| `Mano: Inspect Object` | Prompts for a GameObject path, calls `unity_gameobject_info`, and prints the result. |
| `Mano: Show Console` | Calls `unity_console_log` for the latest 100 messages. |
| `Mano: Preview Scene` | Runs `manou preview scene --out <global storage>/previews --size <configured>` and offers to open the saved PNG. |
| `Mano: Doctor` | Runs `manou doctor --json` and prints native runtime diagnostics. |

Settings:

- `manoUnityMCP.executablePath` (default `manou`)
- `manoUnityMCP.previewSize` (default `1280x720`)

The selected project is stored per workspace (`workspaceState`); no global
project/port is changed.

## Development and tests

This extension is plain JavaScript and has no npm dependencies.

```powershell
node --check extension.js
node --check lib/cli.js
node test/run-tests.js
# optional machine-readable report
node test/run-tests.js --report ..\..\..\.work\vscode-extension-smoke.json
```

The test drives activation and all commands with a mocked VS Code API and a
deterministic fake CLI. It verifies command registration, project
picking/adding, tool routing/arguments, output-channel formatting, preview
image opening, doctor output and error handling. It does not replace a live
VS Code host/VSIX installation test.

## Packaging (next step)

The extension is currently an unpacked source extension under
`editors/vscode/`. A VSIX packaging/install check and Marketplace metadata are
planned; until then, developers can copy this folder into their VS Code
extensions folder or load it in an Extension Development Host.

## Attribution

Mano Unity MCP is powered by AnkleBreaker MCP under the AnkleBreaker Open
License v1.0. See `LICENSE` and `NOTICE`; upstream attribution is preserved.
