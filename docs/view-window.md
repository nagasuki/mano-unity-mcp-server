# Live Editor views: GameView and Device Simulator

`manou view open` (CLI) and `mano_view` (MCP, additive) provide an explicit
interactive-Editor visual handoff for a registered project. They are opt-in:
the default Mano workflow remains a headless managed batch worker.

Unity's Game view and Simulator view (Device Simulator) exist only inside the
Unity Editor GUI. A standalone player has no Simulator view, and a batch worker
has no Game view at all. This command therefore opens or reuses a real Unity
Editor, launches Unity itself when needed, and switches the Editor's
PlayModeView.

## Usage

```powershell
manou view open --project monster-delicious --view game --json
manou view open --project monster-delicious --view simulator --json
manou view open --project monster-delicious --view simulator --no-focus
```

MCP tool (`mano_view`):

```json
{ "action": "open", "project": "monster-delicious", "view": "game" }
```

`project` may be omitted when `_meta.project` or the server's
`MANO_DEFAULT_PROJECT` identifies the project. `view` is `game` (GameView) or
`simulator` (Device Simulator); `GameView`/`SimulatorView` aliases are also
accepted. `timeoutMs` defaults to 300000 (maximum 900000). `focus` defaults to
true and can be disabled with `focus:false` or `--no-focus`.

## Behavior

1. **Reuse an interactive Editor.** If a live interactive Unity Editor for the
   project already answers bridge discovery, the command targets that Editor
   (non-clone instances are preferred). If a fresh registry entry shows an
   Editor is still starting or compiling, the command waits for it instead of
   launching a second one.
2. **Safely stop the managed worker.** When no interactive Editor exists and
   the shared supervisor is running, `worker.stop` asks the project's managed
   batch worker to exit safely. Refusals (active lease, Play Mode, compiler
   activity, dirty scenes, or an unresponsive worker) are returned as errors;
   the worker is never force-killed. A worker that is simply idle stops first.
3. **Launch the Unity Editor GUI.** The Editor executable is resolved from the
   catalog project's Unity version and `MANO_UNITY_EDITOR_PATH`/the normal Hub
   install path. It is launched with `-projectPath` and `-logFile` through a
   non-inheriting Windows `CreateProcessW` call, so the long-lived Editor does
   not keep an MCP stdio or captured CLI stdout pipe open. The wait budget
   starts after launch.
4. **Switch and verify the view.** The command first asks the Unity package's
   native `editor/set-play-mode-view` route (plugin 2.43.0+, 343 routes). On
   Unity 2022.2+ that route calls `UnityEditor.PlayModeWindow.SetViewType` and
   verifies the result with `GetViewType` (through reflection so the package
   still compiles against the Unity 2021.3 API). If the public API is
   unavailable it falls back to the matching menu item
   (`Window/General/Game` or `Window/General/Device Simulator`) and reports that
   verification is menu-only. Plugin 2.42.0 lacks the native route, so the
   server falls back to the equivalent `unity_execute_code` snippet; both paths
   report which one ran as `switchMethod`.
5. **Bring the Editor forward.** On Windows the command restores and activates
   the Editor's main window. Windows can refuse foreground activation for a
   background process; that is reported as a warning in `focus`, not as a view
   failure.
6. **Leave the Editor open.** The command controls the view, not the Editor
   lifecycle. The Editor stays open after the call. The managed batch worker
   remains stopped; closing the Editor lets later project-routed work acquire a
   worker again. Callers using the default-project route automatically prefer
   the live Editor while it is open.

## Output

```json
{
  "success": true,
  "project": "monster-delicious",
  "view": "game",
  "viewType": "GameView",
  "verified": true,
  "editor": {
    "port": 7895,
    "pid": 12345,
    "launched": true,
    "reused": false,
    "logPath": "...\\logs\\editor-monster-delicious-....log",
    "processId": 12345
  },
  "focus": { "requested": true, "focused": true },
  "playModeWindowApi": true,
  "menuFallback": null,
  "switchMethod": "editor/set-play-mode-view",
  "note": "Unity Editor GUI remains open after this command. ..."
}
```

`verified` is true only when the read-back `viewType` matches the requested
PlayModeView. A timeout or failure includes the Editor log path and its tail so
a modal dialog, compile error, or slow import can be diagnosed.

## Limits and failure modes

- Native Unity verification in this change used Unity 6000.6.0f1 on Windows 11.
  The installed 6000.7.0f1 editor assemblies/XML were checked for
  `PlayModeWindow` and both menu paths, but 6000.7.0f1 was not launched by this
  verification. Other Unity versions and platforms are unverified.
- The Simulator view requires Unity's Device Simulator module. If Unity cannot
  switch to it, the command returns an error instead of claiming success.
- A fresh or user-managed Editor can be blocked by a modal dialog (for example
  a package-resolution or safe-mode dialog); bridge requests then time out. The
  command does not dismiss dialogs or modify project packages.
- The full Unity Editor GUI uses more memory than a headless worker. This is an
  intentional visual handoff; use offscreen previews for low-memory automation.
- This command does not open a standalone player window. The Editor's GameView
  and Simulator view are the two implemented targets.
- The Editor is not terminated or owned by the supervisor. If the launch
  succeeds, later calls must not start a second Editor for the same project.

## Verification evidence

- Plugin coverage: package 2.43.0 adds the native `editor/set-play-mode-view`
  route (343 routes, `MCPBridgeServer.Routes.g.cs` regenerated and checked).
  Verified natively on Unity 6000.6.0f1 with the fixture Editor: the native
  route reported `switchMethod:"editor/set-play-mode-view"` and verified
  GameView/SimulatorView, and ping reported `pluginVersion:"2.43.0"`. A detached
  worktree of plugin 2.42.0 (feae0b3) was also tested; the server fell back
  automatically (`switchMethod:"unity_execute_code"`) and still verified both
  views. The temporary old-plugin worktree and fixture catalog entry were
  removed afterward.
- MCP stdio probe: `mano_view` exposed in a 92-tool `tools/list` with its input
  schema, simulator and game switches verified, reused the live fixture editor,
  and rejected an invalid view (`docs/evidence/phase-11/view-window-smoke.json`).
- CLI checks on Windows 11 / Unity 6000.6.0f1 with a disposable registered
  fixture: auto-launch with no Editor (including with plugin 2.43.0), switch to
  Simulator and back to GameView, reuse of the live Editor, and automatic safe
  stop of an idle batch worker before Editor launch. The release binary was used
  for the earlier reuse and auto-launch checks.
- Full Rust verification: `cargo fmt --check`, Clippy `-D warnings`, all tests
  and the release build passed after the change (97 tests after the native
  route preference and its validation test).
