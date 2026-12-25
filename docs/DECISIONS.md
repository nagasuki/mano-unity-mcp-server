# Decisions

This file records decisions as they are actually made. It is not a substitute for
tests or benchmarks. Statuses are explicit.

## D-001 — Local history-preserving derivatives first
- Status: accepted (2026-12-23)
- Context: the workspace had empty target directories, a clean GitHub login
  (`nagasuki`) and upstream public repositories. The task did not name an
  authorized destination owner/org or visibility for public forks.
- Decision: clone both upstreams with full history into the product
  repositories, pin the required commits, keep the original `upstream` remote
  and development branches, and leave `origin` unset. No public fork was created.
- Consequence: the repositories are clearly identified local derivatives. A
  GitHub push/fork can be added once the user names the destination and
  visibility. This is recorded as a distribution blocker, not hidden.

## D-002 — Pinned compatibility authority
- Status: accepted
- Server baseline: `AnkleBreaker-Studio/unity-mcp-server` v2.36.0,
  `a669788cd367de7f0b7bfd657a66807a9156628a`.
- Plugin baseline: `AnkleBreaker-Studio/unity-mcp-plugin` v2.41.5,
  `44f072f8f27042ce4f1d6642d8db7e5b11762247`.
- Newer upstream commits are not silently adopted. Upstream behavior at these
  refs, including its Node tests, is the compatibility oracle.

## D-003 — Upstream license and attribution are preserved
- Status: accepted
- Both upstreams use AnkleBreaker Open License v1.0. `LICENSE` files are not
  changed. `NOTICE` files and product documentation keep the required
  "Powered by AnkleBreaker MCP" attribution and the upstream logo.
- The derivative is not relicensed as MIT or sold. Dependency licenses are
  tracked separately in `LICENSES/`. This is engineering hygiene, not a legal
  opinion; unclear distribution use should be raised with the upstream author.

## D-004 — Node is a developer-only oracle
- Status: accepted; isolation completed during Phase 1
- The pinned Node server is kept to generate contracts and differential tests.
  The production `manou` executable must not require, spawn or otherwise execute
  Node/npm at runtime. C# remains the native Unity Editor API executor.

## D-005 — Baseline identifier reconciliation
- Status: measured
- 349 declared tool names = 347 named operations + 2 meta gateways
  (`unity_list_advanced_tools`, `unity_advanced_tool`).
- 80 tools are exposed individually; 269 advanced tools are exposed through
  `unity_advanced_tool`; 338 plugin tools = 69 core + 269 advanced.
- 338 registered plugin routes = 331 switch routes + 6 deferred-only routes +
  1 special `_meta/routes`. Ten routes are in the deferred dictionary; four also
  have switch entries. 92 routes are marked read-only by the pinned plugin.
- Mapping found two non-queue plugin endpoints exposed as tools
  (`unity_queue_info` → `/api/queue/info`, `unity_queue_ticket_status` →
  `/api/queue/status`), one dynamic-only route (`uma/rename-asset` →
  dynamic tool name `unity_uma_rename_asset`), and 30 advanced tools whose
  name-derived lazy route differs from their cached handler route (or has no
  route). The Rust port must preserve cached-handler dispatch and dynamic-route
  guards rather than blindly deriving routes from names.

## D-006 — Additive Mano capability names use `mano_`
- Status: accepted
- Existing upstream tool and route names are never renamed. New capabilities
  reserve distinct `mano_*` names (list in `manifests/mano-tools.json`).
- Core tools are not bulk-proxied by `unity_advanced_tool`; its read-only core
  proxy boundary is part of the contract.

## D-007 — Safe batch-worker design constraints
- Status: accepted design, implementation follows in Phase 3
- Do not merely remove the two `Application.isBatchMode` guards. A managed worker
  must opt in through an explicit launch role backed by a private launch
  manifest/nonce, reject `AssetDatabase.IsAssetImportWorkerProcess`, validate
  canonical project identity/PID/start time/generation natively, and keep normal
  CI batch behavior untouched. GUI/news/welcome startup stays suppressed.
- This decision preserves the pinned plugin's queue policy and legacy GUI path.

- Additive Mano tools may appear in MCP `tools/list` only when implemented and
  backed by real tests. Nine are exposed now: `mano_project`, `mano_worker`,
  `mano_resources`, `mano_daemon`, `mano_capabilities`, `mano_compile`,
  `mano_preview_scene`, `mano_preview_ui` and `mano_preview_runtime` (Phase 6
  capture slice). Unimplemented reserved names (`mano_doctor`, `mano_benchmark`)
  stay hidden. The upstream 80-tool list remains byte-for-byte unchanged after
  filtering out `mano_*` tools, and the differential check enforces exactly
  those nine additive names.

## D-008 — Mano tool result contract
- Status: accepted design
- CLI JSON and MCP payloads preserve upstream envelopes. Additive Mano results
  include outcome certainty (`outcome_known`/`outcome_unknown`), request and
  worker/session IDs, structured error codes and artifact paths when relevant.
  A write accepted before a lost response is never blindly replayed.

## D-009 — Headless operation is the product baseline; GUI-only routes are explicit handoffs
- Status: accepted (user clarification, 2026-12-23)
- The user's product goal is to use the MCP without opening an interactive
  Unity Editor window while still editing scenes/prefabs and running test cases.
- Mano runs a managed Unity batch worker (`Unity.exe -batchmode`; no GUI
  window) behind the shared supervisor. Scene, prefab, asset and test operations
  go through native Unity APIs on that worker.
- A Unity process is still required for native scene/prefab/test work. Editing
  Unity assets without any Unity process is rejected because raw YAML/FileID/GUID
  serialization is forbidden by the master prompt.
- `unity_selection_focus_scene_view` is visual-only and needs an interactive
  SceneView. In batch it returns structured `mode_required` with
  `requiredMode: "gui"`, a reason and a safe alternative. It stays `blocked` for
  full upstream GUI parity, but is not part of the required headless workflow.
- Verified in Phase 5 headless scope: 115 authoring tools with native evidence,
  scene/prefab edits via MCP stdio and CLI, EditMode pass/failure reporting and
  a PlayMode coroutine test, all without a GUI Editor.

## D-010 — Dirty scenes fail tests early with structured `scene_dirty` in batch mode
- Status: accepted and verified (2026-12-23)
- Unity Test Framework's `SaveModifiedSceneTask` calls
  `SaveCurrentModifiedScenesIfUserWantsTo`; in batch mode that opens a modal
  dialog with no way to answer and blocks the managed worker's main thread.
- Plugin `MCPTestRunnerCommands.RunTests` checks open scene dirty flags when
  `Application.isBatchMode` and returns a structured error
  `{ success:false, code:"scene_dirty", dirtyScenes, requiredMode, safeAlternative }`
  before invoking the native Test Runner.
- Headless callers must save named scenes (or explicitly discard/rewrite an
  untitled scene) before starting a test run. Interactive GUI mode is unchanged.
- Verified via MCP: the dirty-scene request is refused immediately with
  `isError=true` and `code=scene_dirty`; after `unity_scene_save` the same
  EditMode job completes 1 passed / 0 failed.

## D-011 — Offscreen capture in batch-cpu fails explicitly with `gpu_required`
- Status: accepted and verified (2026-12-23)
- A `batch-cpu` managed worker is launched by the supervisor with `-nographics`.
  Unity native graphics capture is not available in that mode; silently
  returning a black PNG or hanging would be unsafe for headless callers.
- Plugin `MCPGraphicsCommands` checks for a non-null graphics device and
  render-texture support at game capture, Scene View capture and asset preview
  entry points, returning `{success:false, code:"gpu_required",
  requiredMode:"batch-gpu", safeAlternative}` before attempting rendering.
- Verified on a real batch-cpu generation-2 worker: both `mano_preview_scene`
  and direct `unity_graphics_game_capture` returned structured `gpu_required`
  while the worker stayed responsive. Headless callers should switch the project
  to `batch-gpu` for previews (or use the CLI/supervisor mode switch).
- The batch-cpu mode itself is now verified for managed-worker startup and
  non-rendering commands; full batch-cpu authoring parity remains untested.

## D-012 — Converted overlay-canvas UI snapshots are labeled approximate
- Status: accepted and verified (2026-12-23)
- Unity's ScreenSpaceOverlay canvases cannot be captured as a composed Game
  View overlay through `Camera.Render`. `mano_preview_ui` therefore converts
  overlay canvases on the isolated copy to ScreenSpaceCamera and captures via a
  private camera/RenderTexture. This is a real native uGUI snapshot but not an
  exact composed Game View capture.
- The plugin route reports `convertedOverlayCanvases`, `approximate` and a
  reason. The MCP metadata marks `approximate:true` and
  `convertedOverlayCanvases` whenever overlay canvases were converted; if the
  conversion count cannot be read, the result is conservatively treated as
  approximate.
- Exact composed overlay/runtime frames remain the job of the future runtime
  preview path; the UI preview must never claim to be that path.
- Verified for both uGUI prefab and additive-scene inputs (35-assertion smoke).

## D-013 — Runtime preview is explicit Play Mode capture, not an interactive player
- Status: accepted and verified for the non-interactive capture slice (2026-12-23).
- `mano_preview_runtime` enters Play Mode on the managed worker, waits for a
  runtime `Start()` ticker to change camera state, then captures with
  `Camera.Render` offscreen and must restore the prior stopped state. This is
  distinct from editor-time previews and is labeled `runtimeFrame:true`.
- It is still not a composed Game View or engine-presented frame, and it is not
  an interactive player. Metadata therefore also carries `composedGameView:false`
  and `interactive:false`; docs and tests must not claim composed frames.
- `interactive:true` is an explicit structured handoff
  (`mode_required`/`interactive_player`). No GUI window is launched and no
  Play Mode transition occurs for that rejection. Input-driving controls and
  actual player frames remain future Phase-6/Phase-8 work.

## D-014 — Composed frames require an explicit windowed player (D3D11); the batch Editor cannot compose
- Status: refined by a standalone player probe (2026-12-23).
- In the headless batch-gpu Editor worker, upstream `unity_screenshot_game`
  (`ScreenCapture.CaptureScreenshot`) scheduled a screenshot but produced no
  file after 3 seconds. The batch Editor has no Game View window to compose.
- A built fixture player confirmed the separate explicit-player path:
  `-batchmode -force-d3d11` wrote a PNG containing only black pixels, while the
  short-lived **windowed** player with `-force-d3d11` wrote a real composed
  320x1080 frame (magenta camera background plus blue runtime-created uGUI
  overlay) and auto-quit. No Unity Editor GUI was opened. The harness is
  `scripts/headless-player-frame-smoke.mjs`; evidence is
  `docs/evidence/phase-6/player-frame-smoke.json`.
- This is now productized for capture, not interaction: the Unity package ships
  `Runtime/ManoPlayerCapture.cs` (assembly `Mano.UnityMcp.Runtime`), activated
  by `-manoCapturePath`/`-manoCaptureFrames`; `manou player capture` and MCP
  `mano_preview_runtime` with `playerExe` launch a helper-built player in
  windowed D3D11 mode, wait for the composed PNG and verify exit. The MCP player
  path returns an image block labeled `kind:"player-frame-capture"`,
  `composedGameView:true`, `playerFrame:true`; the default editor Play Mode path
  remains `composedGameView:false`. Evidence:
  `docs/evidence/phase-8/player-capture-helper-smoke.json` (17 assertions,
  320x1080, magenta corner, blue uGUI center). Player builds made before the
  helper was added must be rebuilt.
- `mano_preview_runtime` must never claim a composed player frame from its
  editor `Camera.Render` path; only the explicit `playerExe` path is labeled
  composed. Requests for interactive mode still return a structured
  `mode_required`/`interactive_player` handoff instead of opening a window.
  Interactive input/long-running player control remains pending.

## D-015 — Build CLI normalizes catalog paths, queue budget and worker readiness
- Status: implemented and verified (2026-12-24).
- `manou build` maps `windows/macos/linux/android/ios/webgl` (or a raw Unity
  BuildTarget) to `unity_build`. It defaults to
  `<project parent>/ManoBuilds/<sanitized project>/<BuildTarget>/` for output so
  build artifacts never become imported project assets; explicit `--output`
  remains available. The default uses the Windows exe suffix for Windows, app
  for macOS, apk for Android, and a directory for WebGL/iOS.
- Catalog records use canonical Windows extended-length paths (`\\?\D:\...`).
  Unity's player BuildPipeline rejected that prefix in the output path with
  `WinPlayerBuildProgram` exit code 4 and a hung editor call. The CLI strips the
  verbatim prefix (including `\\?\UNC\`) before deriving/forwarding build paths.
- `--timeout-ms` (default 30 minutes) is applied to both the editor bridge
  request timeout and the queue-poll timeout, because the 120s queue default
  otherwise cuts off long synchronous builds. Exit 0 requires tool success plus
  `result:"Succeeded"`; invalid platform/variant are exit 2.
- Worker startup verification now retries the authenticated capability route
  for up to 15 seconds: the plugin registers its instance just before its HTTP
  listener is ready, and a single immediate probe could spuriously fail a
  healthy cold worker. A unit test covers the identity match.
- Verified: `manou build --project phase5-upm-fixture --platform windows
  --scene Assets/ManoMcpHeadlessScene.unity --json` auto-started a cold
  batch-gpu worker and produced a Release StandaloneWindows64 player with 0
  errors (14 assertions, 19.23s elapsed); extracted build output defaults to
  the sibling `ManoBuilds` directory. Evidence:
  `docs/evidence/phase-9/build-cli-smoke.json` and
  `docs/evidence/phase-9/rust-checks-build-cli.json`.
- Initially verified with 14 assertions (19.23s). The smoke was later extended to
  27 assertions with Development and Debug-managed-code variants (D-033) and to
  33 assertions with a missing-scene build failure (D-036). Other targets, the
  Instrumented managed-code variant, forced abort/timeout and build caching
  remain pending.

## D-016 — Initial benchmark harness exposes scope instead of claiming the full matrix
- Status: implemented and verified (2026-12-24).
- Native `manou bench` runs Rust `Runtime::call_tool` against the in-process
  protocol-faithful `MockBridge`: legacy synchronous mode and queue mode with a
  5 ms poll interval. With `--project` it additionally measures warm batch-gpu
  worker reads (`unity_editor_state`, `unity_scene_info`). It reports per-round
  and aggregate nearest-rank percentiles, sample variance, error counts and
  worker process-tree RSS before/after.
- The harness deliberately reports **actual** numbers and limitations; it has
  no Node-vs-Rust comparison, GUI/batch-cpu matrix, stopped-worker startup
  distribution, private/GPU memory, 1080p capture timing or 50-capture growth
  check yet. It does not evaluate or claim the Phase 10 targets, and the release
  gate remains open.
- Current verified run: 5 rounds × 10 samples, 1 warm-up round, 50 samples per
  operation (41 smoke assertions). Mock legacy P95 3.559 ms, mock queue P95
  5.375 ms, warm-worker `unity_editor_state` P95 5.251 ms and
  `unity_scene_info` P95 5.074 ms; acquire 220.708 ms on a prestarted worker;
  worker RSS delta +32,415,744 bytes across the run. `rust-checks-bench.json`
  records fmt/Clippy, **84/84 tests** and the release build.
- Evidence: `docs/evidence/phase-10/bench-smoke.json`,
  `docs/evidence/phase-10/rust-checks-bench.json`, `docs/BENCHMARK.md`.

## D-017 — VS Code companion stays a thin CLI workbench
- Status: source extension implemented, harness-tested, packaged as a VSIX and
  CLI-installed/uninstalled in isolated VS Code directories (2026-12-24); a
  live extension-host activation was later verified in D-032, while worker-backed
  extension command runs remain unverified.
- `editors/vscode/` is plain JavaScript with no npm runtime dependencies and
  contributes six commands: Select Project, Show Hierarchy, Inspect Object,
  Show Console, Preview Scene and Doctor. It uses a status bar item and the
  **Mano Unity MCP** output channel, not a webview.
- The extension calls the native `manou` executable via `execFile` (argv, no
  shell), configured by `manoUnityMCP.executablePath`. Project selection is
  stored in `workspaceState` (never as a global port/project); previews go under
  the extension's global storage directory and open only when the user chooses
  Open.
- Its Node test drives activation and all commands with a mocked VS Code API
  and deterministic fake CLI: 23 assertions cover command registration,
  pick/add project, tool routing/args, output formatting, preview opening,
  doctor and error handling. Live VS Code extension-host activation was later
  verified in D-032; an actual worker-backed extension command run remains
  unverified.
- The VSIX is built with `scripts/package-vscode-extension.ps1` (vsce 4.1.1,
  developer-only npm tooling) and validated by
  `scripts/headless-vscode-vsix-smoke.ps1` (21 assertions): manifest/content
  checks and isolated VS Code 1.151.1 CLI install/list/uninstall. No
  Marketplace publish was performed; live extension-host activation is covered
  by D-032.
- Evidence: `docs/evidence/phase-9/vscode-extension-smoke.json`,
  `docs/evidence/phase-9/vscode-vsix-smoke.json`,
  `editors/vscode/test/run-tests.js`, `editors/vscode/README.md`,
  `scripts/package-vscode-extension.ps1`,
  `scripts/headless-vscode-vsix-smoke.ps1`.

## D-018 — Worker readiness verification may use the startup budget
- Status: implemented and verified (2026-12-24).
- Root cause: after the plugin registers its instance entry, the supervisor
  previously retried the authenticated capability route for only 15 seconds
  total. A disposable fixture whose first launch had to resolve ProBuilder,
  Input System, Memory Profiler, Multiplayer Play Mode and Shader Graph
  dependencies spent longer than that in package import/domain reload after
  registration, so a healthy worker was killed with "managed worker registered
  but failed authenticated capability verification".
- Fix: verification now gets at least 15 seconds after registration and may use
  the remaining `MANO_WORKER_STARTUP_TIMEOUT_MS` startup budget. The loop still
  fails immediately if the child exits. Unit test
  `capability_verification_uses_startup_budget_with_minimum_window` covers the
  minimum-window/startup-budget rule.
- Validation: full Rust check passes with **85 tests** (fmt, Clippy
  `-D warnings`, release build 1m57s); the optional-package fixture worker
  started READY and the 37-assertion optional-packages smoke passed.
- Evidence: `docs/evidence/phase-7/rust-checks-worker-readiness.json`,
  `docs/evidence/phase-7/optional-packages-smoke.json`.

## D-019 — Terrain set-holes and detail tools now match the advertised contract
- Status: implemented and verified (2026-12-24).
- `terrain/set-holes` now supports the advertised `xBase`/`yBase`/2D `holes`
  region. The server validates/flattens the boolean rows to the same
  start/width/height convention used for terrain heights; the plugin applies the
  region in one `TerrainData.SetHoles` call, enforces bounds against
  `holesResolution`, keeps the legacy `x`/`z`/`radius`/`fill` circle fallback,
  and rejects malformed rows. The plugin commit is `b17714b`.
- Script-created TerrainData (single terrain and grid tiles) now initializes
  detail resolution 1024/patch 16; `terrain/add-detail-prototype` also
  initializes zero resolution defensively. Previously paint/scatter returned
  success with `detailResolution:0` and stored no cells.
- Verified by 22-assertion terrain smoke with detail-layer/GetHoles/Terrain
  neighbor readback; Rust fmt/Clippy, **85/85 tests** and release build 2m19s.
  Plugin changes compiled inside the Unity batch worker.
- Evidence: `docs/evidence/phase-7/terrain-details-holes-grid-smoke.json`,
  `docs/evidence/phase-7/rust-checks-terrain-holes.json`,
  `scripts/headless-terrain-details-holes-grid-smoke.mjs`.

## D-020 — Package operations return busy during post-operation domain reloads
- Status: verified behavior on 2026-12-24; no server code change.
- `unity_packages_add`/`unity_packages_remove` use the Unity package manager's
  native add/remove requests. After success, Unity recompiles/reloads its
  domain, and subsequent calls can return `code:"busy"` with CLI exit 3 until
  the bridge is ready. The smoke waits by polling `unity_packages_info`; the
  server does not automatically wait through that window.
- `unity_packages_search` returned results for fully-qualified package ids in
  this Unity build; short display-name queries returned `Package [...] cannot
  be found`. Search also depends on registry/network availability.
- Evidence: `docs/evidence/phase-8/package-operations-smoke.json`
  (`com.unity.memoryprofiler` add: 15.8s call + 37.6s poll through four busy
  responses; remove: 8.5s + 22.6s through two busy responses; package count
  50→51→50).

## D-021 — Play Mode control and latest-frame profiler data verified; headless debugger limits recorded
- Status: implemented and verified (2026-12-24); plugin fix `5c3dd8b`.
- `unity_play_mode` verified via editor-state readback: play enters
  playing/unpaused, pause toggles paused/unpaused while staying in Play Mode,
  stop returns to edit mode.
- `unity_profiler_frame_data` previously rejected the documented
  `frameIndex:-1` default ("Frame -1 out of range"). The plugin now maps
  negative or omitted indexes to `ProfilerDriver.lastFrameIndex`; the 25-assertion
  smoke read latest main-thread timing/hierarchy data via both forms.
- Frame Debugger enable/disable works, but a batch-gpu worker produced no
  Game-view frame events while playing; `debugger/events` and
  `debugger/event-details` remain headless limitations. The smoke records the
  structured no-events response and does not promote those tools.
- Matrix: verified 287, implemented_unverified 72, unverified 2, blocked 1.
  Evidence: `docs/evidence/phase-8/playmode-profiler-smoke.json`,
  `scripts/headless-playmode-profiler-smoke.mjs`.

## D-022 — Lighting verification uses a disposable URP golden-hour rig and records unresolved audit findings
- Status: verified (2026-12-24); no product code changes in this round.
- A disposable URP 17.6.0 fixture (`scripts/new-urp-lighting-fixture.ps1`) was
  used for a golden-hour exterior verification rig. The exposure plan came from
  `lighting_exposure` (key 8,000 lux, key:fill 4:1, EV100 11.84, ACES). The rig
  was authored with the lighting tools plus `unity_execute_code` for fields the
  tools do not expose (physical light unit, lighting settings, volume profile,
  URP shadow settings, probe positions).
- `lighting_audit` baseline: score 81, errors `no-lights` and `no-tonemapping`.
  After: score 94, 0 errors, 2 warnings, 1 suggestion, 1 accepted exception.
  Resolved: no-lights, no-tonemapping, shadow-cascades-low, no-lighting-settings.
  Unresolved: `gi-no-static-geometry`, `ssao-missing`, `gi-not-baked` suggestion
  and `no-exposure-control` accepted exception (URP 17 install has no Exposure
  override; postExposure is 0 and not artistically calibrated).
- 6 tools promoted. Matrix: verified 293, implemented_unverified 66, unverified
  2, blocked 1. Evidence: `docs/evidence/phase-7/lighting-smoke.json` and the
  before/after snapshots, tool reads and audit summary in the same directory;
  validator `scripts/check-lighting-evidence.mjs`.
- Not a committed production lighting look and not a clean lighting gate: the
  audit warnings remain reported above, and no preview render/bake was run.

## D-023 — Remaining core utilities verified; headless GUI/Hub/queue limits stay explicit
- Status: verified 2026-12-24.
- 20-assertion smoke verified shader listing/properties, the advanced-tool
  gateway (`unity_profiler_analyze`), plugin menu invocation (existing plus a
  missing-menu negative), object-reference assignment with property readback,
  PlayerPrefs delete-all on the disposable fixture, and a decoded 128x128 game
  capture image. Tools promoted: `unity_shader_list`,
  `unity_shader_get_properties`, `unity_advanced_tool`,
  `unity_playerprefs_delete_all`, `unity_execute_menu_item`,
  `unity_set_object_reference`, `unity_graphics_game_capture`.
- Matrix: verified 300, implemented_unverified 59, unverified 2, blocked 1.
- Not promoted, with probes recorded: scene-view/window screenshots and
  graphics scene capture have no active Scene View/EditorWindow in the
  batch-gpu worker; `unity_screenshot_game` scheduled but wrote no PNG in the
  batch worker; `unity_queue_ticket_status(0)` returned HTTP 404 not found; all
  Unity Hub probes failed because no Hub executable is installed/configured
  (`UNITY_HUB_PATH` unset). These limitations are recorded on the matrix entries
  rather than counted as verified.
- Evidence: `docs/evidence/phase-7/remaining-core-utilities-smoke.json`,
  `scripts/headless-remaining-core-utilities-smoke.mjs`.

## D-024 — Server CLI installer is versioned, hash-checked and reversible; UPM/VSIX stay explicit payload steps
- Status: implemented and verified (2026-12-24).
- `scripts/install-manou.ps1` consumes a `RELEASE-MANIFEST.json` release
  directory, verifies server/plugin archive SHA-256 and safe entry paths,
  extracts the server to `<InstallRoot>/versions/<version>/`, writes
  `bin/manou.cmd` + `current.txt`/`previous.txt`, records ownership in
  `install.json`, and stages the UPM plugin zip plus an optional VSIX under
  `payloads/<version>/`. It does not edit PATH. Later optional VS Code extension
  and embedded Unity plugin installation are recorded in D-028 and D-030.
- Upgrade keeps the previous version and updates the wrapper target; `-Rollback`
  swaps pointers; `-Uninstall` removes only installer-owned paths and preserves
  unrelated files. Unowned layouts without the marker and manifest-hash
  mismatches are refused. A wrapper run with PATH reduced to
  System32/Windows + NODE_PATH cleared reported native runtime,
  nodeRequired:false and 349 tools.
- 58-assertion installer smoke passed; upgrade/rollback used a synthetic
  manifest version reusing the real archives (installer-mechanics fixture, not a
  product release). The package remains releaseEligible:false.
- Evidence: `docs/evidence/phase-9/installer-smoke.json`,
  `scripts/headless-installer-smoke.ps1`, `scripts/install-manou.ps1`.

## D-025 — Installer and optional VSIX are folded into the release manifest and SHA256SUMS
- Status: implemented and verified (2026-12-24).
- `package-release.ps1` now copies `install-manou.ps1` into the release root and
  lists it as `installer-powershell`; `-IncludeVsCodeExtension` builds the VSIX
  (or `-VsCodeVsixPath` supplies an existing one), lists it as
  `vscode-extension-vsix`, and records a `vscodeExtension` manifest section.
  `SHA256SUMS` is generated for every artifact plus the manifest (four lines by
  default, five with VSIX). The package remains
  `releaseStage=development-package`, `releaseEligible=false`.
- `install-manou.ps1` now auto-stages a manifest-listed VSIX, while still
  accepting an explicit `-VsCodeVsix` path; its marker records the VSIX SHA-256.
- Packaging smoke with `-IncludeVsCodeExtension`: **77 assertions**; installer
  smoke against the same clean release directory: **58 assertions**. Clean
  build commit `1a17193`. Evidence:
  `docs/evidence/phase-9/packaging-smoke.json`,
  `docs/evidence/phase-9/installer-smoke.json`; usage in
  `docs/PACKAGING.md`. Embedded Unity plugin installation is recorded in D-030.
- Remaining limits: VS Code extension installation is optional (D-028); live
  extension-host activation is covered by D-032; no clean-machine/Phase 10
  release gate, no official tags; both packages are development artifacts.

## D-026 — Real-worker benchmark matrix: daemon/worker memory, cold starts, CLI reads, 1080p capture and 50-capture growth
- Status: partial Phase 10 measurements (2026-12-24); not a release gate.
- `scripts/headless-bench-matrix-smoke.ps1` uses the existing CLI/runtime
  (no target changes) to measure idle daemon private memory, cold batch-gpu and
  batch-cpu worker starts, end-to-end CLI read latency, 50 measured 1080p scene
  previews (2 warm-up captures) and process/RSS/private memory at 0/10/25/50
  captures. 19 assertions passed; evidence
  `docs/evidence/phase-10/bench-matrix-smoke.json`.
- Measurements: daemon cold start 196.6 ms; idle private 2.68 MiB (working set
  9.55 MiB), 3.20 MiB private after workers stopped; maxWorkers=1. Cold worker
  starts 14,430.8 ms (GPU) / 12,703.2 ms (CPU); READY sums: GPU 17 processes,
  RSS 3,394.89 MiB / private 4,154.87 MiB; CPU 16 processes, RSS 2,413.91 MiB /
  private 2,714.19 MiB. CLI n=50, 0 errors: GPU editor_state P95 364.949 ms,
  GPU scene_info P95 338.260 ms, 1080p preview P95 452.379 ms, CPU
  editor_state P95 269.435 ms. Fifty warmed captures produced 52 valid
  1920x1080 PNGs; process count and sum RSS stayed flat; private memory grew
  +160.53 MiB from before captures to after 50, nearly all in the first 10
  (+160.15 MiB; last 40 +0.38 MiB).
- Deliberate limits: single simple fixture/scene, single runs, no Node oracle,
  no GUI mode, no batch-vs-GUI RAM comparison, CLI timings include process
  spawn/IPC, no GPU memory/CPU-idle/queue-separated metrics, batch-cpu preview
  is gpu_required and not treated as equivalent. The 50-capture plateau is
  observed for this scene only and needs profiling; no target pass/fail or
  bounded-memory claim for all workloads.

## D-027 — MCP stdio protocol benchmark starts the Node-oracle comparison (protocol only)
- Status: partial Phase 10 Node/Rust benchmark (2026-12-24); not a release gate.
- `scripts/bench-mcp-protocol.mjs` (17 assertions) drives the pinned Node oracle
  `oracle/node` (upstream v2.36.0) and native `manou mcp serve` through the same
  raw newline-delimited JSON-RPC client. Isolation: Rust children had PATH
  reduced to System32/Windows and `NODE_PATH` cleared; Node v26.13.0 was used
  only as the development oracle.
- Measured: new-process initialize P95 Node 496.443 ms / Rust 44.468 ms; warm
  ping P95 Node 0.466 ms / Rust 0.152 ms; warm tools/list P95 Node 1.417 ms /
  Rust 1.575 ms. Rust's response has 89 tools / 49,515 bytes vs Node's 80 tools
  / 48,015 bytes, so tools/list is not an identical-payload comparison. Server
  private/working set after initialize: Node 51.348/87.527 MiB vs Rust
  4.723/12.680 MiB; after warm loops 57.961/93.570 MiB vs 5.574/13.680 MiB.
  All measured operations had 0 errors.
- Limits: protocol-only (no Unity tools, mock/HTTP bridge, queue, workers,
  tool-call argument behavior); raw client excludes MCP SDK client overhead;
  Node startup/module load is included in cold starts; OS file cache is warm;
  one machine/Node version; no full mock-bridge Node baseline yet. Evidence:
  `docs/evidence/phase-10/bench-node-rust-mcp.json`.

## D-028 — Installer can optionally install the VS Code extension into a profile
- Status: implemented and verified (2026-12-24).
- New installer flags: `-InstallVsCodeExtension`, `-CodeCli`, and optional
  `-VsCodeExtensionsDir`/`-VsCodeUserDataDir`. The installer validates the VSIX
  extension identity against the manifest, resolves the VS Code CLI, installs
  the staged VSIX (`--install-extension --force`), verifies it with
  `--list-extensions --show-versions`, and records the extension id/version,
  CLI and profile dirs in `install.json`. Uninstall removes the tracked
  extension before deleting installer-owned files. Server rollback does not
  switch the installed extension version.
- Verified by the 58-assertion installer smoke (initially at `95a6790`; latest
  clean packaging at `1a17193`): clean install into isolated extensions/user-data dirs with
  VS Code CLI 1.151.1 showed `mano-studio.mano-unity-mcp@0.1.0` and the
  extension directory; a subsequent upgrade without the flag preserved it;
  uninstall removed it from the isolated profile. Installer+package evidence:
  `docs/evidence/phase-9/installer-smoke.json`,
  `docs/evidence/phase-9/packaging-smoke.json`.
- Limits: this is VS Code CLI installation; live extension-host activation is
  covered separately by D-032. The VS Code CLI requires Node.js (the core server
  still does not). Embedded Unity plugin installation was added in D-030; the
  package remains `releaseEligible:false`.

## D-029 — Memory Profiler snapshot uses the Unity 6 UnityEngine.CoreModule API
- Status: implemented and verified (2026-12-24).
- Unity 6000.6.0f1 exposes the memory snapshot API as
  `Unity.Profiling.Memory.MemoryProfiler` / `CaptureFlags` in
  `UnityEngine.CoreModule`; the plugin previously looked only for the legacy
  `UnityEditor.Profiling.Memory.Experimental.MemoryProfiler` type and returned
  "MemoryProfiler experimental API not found".
- `MCPMemoryProfilerCommands.TakeMemorySnapshot` now tries the modern type and
  flags in `UnityEngine.CoreModule`/`UnityEngine` first, then the legacy
  UnityEngine/UnityEditor namespaces. The 3-argument overload receives
  CaptureFlags 0x1F (ManagedObjects|NativeObjects|NativeAllocations|
  NativeAllocationSites|NativeStackTraces on this editor).
- Verified on optional-upm-fixture with Memory Profiler 1.2.2: the tool returned
  a snapshotPath and a 298,909,760-byte `.snap` file appeared within 60 seconds.
  The optional-packages smoke was updated from 37 to **38 assertions** (the old
  expected-gap assertion became a success/file check), and its evidence was
  regenerated. The smoke removes the 299 MB file after sizing; snapshot contents
  were not parsed. `unity_memory_snapshot` is promoted; matrix is verified 301,
  implemented_unverified 58, unverified 2, blocked 1.
- Evidence: `docs/evidence/phase-7/optional-packages-smoke.json`; plugin decision
  P-015 and `Editor/MCPMemoryProfilerCommands.cs`.

## D-030 — Installer embeds the UPM plugin into a Unity project as an owned package
- Status: implemented and verified (2026-12-24).
- New installer flags `-InstallUnityPlugin -UnityProjectPath <project>` (plus the
  same flag on a later install/upgrade to preserve pairing). The installer
  verifies the project has `Packages/manifest.json` and
  `ProjectSettings/ProjectVersion.txt`, refuses while `Temp/UnityLockfile`
  exists, refuses a manifest dependency on `com.manostudio.unity-mcp` or legacy
  `com.anklebreaker.unity-mcp`, refuses legacy/unowned embedded folders, extracts
  the verified UPM zip to `<project>/Packages/<pluginName>/`, validates
  `package.json` name/version, preserves `.meta` files and cleans
  staging/backup directories. It leaves the project manifest unchanged and
  records project/embedded path plus plugin version/hash in `install.json`.
- Rollback re-extracts the target version's plugin payload from
  `payloads/<version>/` before swapping pointers (so the server/plugin pair stays
  together); an install/rollback without `-InstallUnityPlugin` is refused once
  an integration is recorded. Uninstall removes the embedded package if its
  package.json still matches the installer record, then removes server state.
- Verification: new `headless-installer-unity-plugin-smoke.ps1`, **39 assertions
  passed**, evidence
  `docs/evidence/phase-9/installer-unity-plugin-smoke.json`. It used a disposable
  phase5 fixture copy with the existing manifest/lock plugin entry and eight
  stale compiled plugin assemblies removed. The installer embedded the plugin;
  Unity 6000.6.0f1 started a batch-gpu worker in 87.2 s at READY with
  pluginVersion 2.42.0 and served `unity_editor_state`; the manifest-conflict
  guard, upgrade-without-flag refusal, synthetic upgrade with flag plus rollback
  plugin re-sync, and uninstall/cleanup assertions passed.
- Limits: only plugin 2.42.0 / Unity 6000.6.0f1 on a warmed Library copy; both
  releases in the synthetic upgrade use plugin 2.42.0, so rollback across
  differing plugin versions is untested; project manifest is not modified; live
  extension-host activation is covered by D-032, but the Phase 10 release gate
  is not passed. Evidence:
  `docs/evidence/phase-9/installer-unity-plugin-smoke.json`,
  `docs/evidence/phase-9/installer-smoke.json`,
  `docs/evidence/phase-9/packaging-smoke.json`.

## D-031 — GUI-only screenshot/SceneView routes return structured headless mode_required
- Status: implemented and verified for the structured headless response; GUI
  success remains unverified (2026-12-24).
- Per the user's headless workflow, the six GUI-only scene-view/screenshot
  routes now return structured `mode_required` (`requiredMode: gui`, reason and
  safe alternative) instead of bare "No active Scene View"/window strings.
  `unity_screenshot_game` now explicitly refuses in batch mode rather than
  claiming a scheduled screenshot that no Game View ever writes. The CLI maps
  these failures to exit code 4.
- Changed plugin routes: sceneview/info, sceneview/set-camera, screenshot/game,
  screenshot/scene, screenshot/editor-window and graphics/scene-capture. The
  graphics scene-capture response is only reached after the existing
  `gpu_required` batch-cpu guard, so batch-cpu retains that first check.
- `scripts/headless-gui-mode-required-smoke.mjs` — **10 assertions passed**,
  evidence `docs/evidence/phase-7/gui-mode-required-smoke.json`: all six routes
  had mode_required/gui/safeAlternative fields, zero image payloads, and no
  screenshot files were created. The tools moved to matrix **blocked** (GUI
  success unverified; headless alternative `unity_graphics_game_capture`
  remains verified). Matrix: verified 301, implemented_unverified 52,
  unverified 2, blocked 7.
- Not done: GUI Editor-mode success tests (not authorized/required for this
  headless workflow); `unity_selection_focus_scene_view` already had the same
  structured mode_required behavior from the earlier Phase 5 headless routing work.

## D-032 — Live VS Code extension-host activation and doctor invocation verified
- Status: implemented and verified (2026-12-24); no extension product code
  changes.
- `scripts/headless-vscode-extension-host-smoke.ps1` launches the local VS Code
  CLI with `--extensionDevelopmentPath=editors/vscode` and
  `--extensionTestsPath=editors/vscode/test/extensionHostSmoke.js` against
  isolated `--user-data-dir`/`--extensions-dir` directories and an empty window.
  The smoke builds a small argv-observing fake manou executable with the local
  csc and points `manoUnityMCP.executablePath` at it via isolated user settings.
- VS Code 1.151.1 extension host results: extension
  `mano-studio.mano-unity-mcp@0.1.0` found and active; all six commands
  registered; `manoUnityMCP.doctor` invoked the configured CLI with
  `doctor --json`; 10 smoke assertions passed. Evidence:
  `docs/evidence/phase-9/vscode-extension-host-smoke.json`.
- Limits: empty window only; no project-picker quick-pick UI, hierarchy/
  inspector/console/preview worker-backed commands, real Unity tools or
  Marketplace/user-profile installation. Native CLI doctor is verified
  separately; this test uses a deterministic fake CLI for argv observation. One
  Windows 11 x64 machine and VS Code 1.151.1. The smoke did not open the Unity
  Editor GUI.

## D-033 — Build variants verified: Development (Checked) and Debug managed code to explicit outputs
- Status: implemented and verified (2026-12-24).
- Extended `scripts/headless-build-cli-smoke.ps1` from 14 to **27 assertions**
  and reran on Unity 6000.6.0f1, `phase5-upm-fixture`, scene
  `Assets/ManoMcpHeadlessScene.unity`, with a cold isolated supervisor state.
  Release StandaloneWindows64 still built to the default sibling output (25.97s,
  0 errors, exe + Data folder). Two additional builds used explicit `--output`
  paths under the isolated state:
  - `--development`: JSON `developmentBuild:true`, `managedCodeVariant:"Checked"`,
    0 errors, 11.33s, explicit exe and `ManoDevPlayer_Data` present.
  - `--managed-code-variant Debug` (without `--development`): JSON
    `developmentBuild:false`, `managedCodeVariant:"Debug"`, 0 errors, 11.14s,
    explicit exe and `ManoDebugPlayer_Data` present.
- Existing invalid-platform and invalid-variant exit-2 checks still pass. The
  evidence file is sanitized and contains no absolute build paths. Evidence:
  `docs/evidence/phase-9/build-cli-smoke.json`; decision D-015; Phase 8 row.
- Remaining: macOS/Linux/Android/iOS/WebGL targets, the Instrumented managed-code
  variant, Release managed variant with development, forced abort/timeout,
  build caching, and launching these newly built players (they were built but
  not executed). A missing-scene failure path was later verified in D-036. The
  Phase 10 release gate is still blocked by missing optional
  packages/Hub/benchmark/regression items and is not claimed complete.

## D-034 — Queue ticket status verified with a real completed ticket
- Status: implemented and verified (2026-12-24); no product code changes.
- The public CLI/MCP surface does not return queue ticket IDs, so the smoke reads
  a real ID from `UnityMCP.Editor.MCPRequestQueue._completedTickets` through the
  supported `unity_execute_code` tool and then calls
  `unity_queue_ticket_status` normally.
- On a batch-gpu worker: `unity_queue_info` reported 7 completed tickets (max
  4096). The selected completed ticket returned status `Completed`, actionName
  `ping`, agentId `anonymous`, processingTimeMs 0.2408, queueWaitMs 0.0319, an
  empty errorMessage and result data. Ticket ID 0 returned structured HTTP 404
  not found. `scripts/headless-queue-ticket-smoke.mjs` passed **12 assertions**;
  evidence `docs/evidence/phase-7/queue-ticket-smoke.json`. The tool is
  promoted; matrix is verified 302, implemented_unverified 51, unverified 2,
  blocked 7.
- Limits: only a completed ping/health ticket on one worker/Unity 6000.6.0f1
  batch-gpu run was exercised; queue admission, poll cadence, cancellation,
  timeout/expiry and multi-agent fairness remain covered elsewhere or pending.
  Reflection is test setup only; the actual status tool ran through normal CLI
  routing.

## D-035 — Frame Debugger event routes return structured mode_required in headless workers
- Status: implemented and verified for the structured headless response; GUI
  success unverified (2026-12-24).
- Unity 6000.6.0f1 batch-gpu workers produce no rendered Game-view frame events
  even in Play Mode. `debugger/events` and `debugger/event-details` previously
  returned "No frame debugger events" / "Event index out of range" strings in
  this mode.
- `MCPProfilerCommands` now returns `success:false`, `code:mode_required`,
  `requiredMode:gui`, a reason and a safe alternative when a batch/headless
  worker has no rendered frame events (`count<=0`); enable/disable and non-empty
  event behavior remain unchanged, and profiler frame-data remains the verified
  headless alternative.
- The extended gui-mode-required smoke (`scripts/headless-gui-mode-required-smoke.mjs`)
  now covers **eight routes** and **12 assertions** (all mode_required/gui, no
  image payloads); CLI maps them to exit code 4. `unity_debugger_events` and
  `unity_debugger_event_details` moved to matrix **blocked** (GUI-mode success
  unverified). Final matrix: verified 302, implemented_unverified 49,
  unverified 2, blocked 9.
- Evidence: `docs/evidence/phase-7/gui-mode-required-smoke.json`; plugin
  decision P-017.

## D-036 — Build failure path returns a failed result and leaves the worker healthy
- Status: implemented and verified (2026-12-24); no product code changes.
- Extended `scripts/headless-build-cli-smoke.ps1` from 27 to **33 assertions**.
  After Release/Development/Debug builds, an explicit missing scene
  (`Assets/DoesNotExist_ManoFailedBuild.unity`) with an explicit output path was
  built on the same managed batch-gpu worker.
- Result: CLI exit 1 with structured `isError:true` envelope; inner build result
  `success:false`, `result:"Failed"`, `totalErrors:1`, `totalSize:0`, no
  output executable (3.68s). A following `unity_editor_state` succeeded
  (`isPlaying:false`, Unity 6000.6.0f1) and `worker.status` remained `READY`.
- Evidence: `docs/evidence/phase-9/build-cli-smoke.json` (sanitized);
  decisions D-015/D-033; Phase 8 row.
- Limits: only a missing explicit scene was exercised. Forced cancellation,
  timeout/abort in the middle of a build, invalid/unwritable outputs,
  compile/domain-reload failures, build caching and built-player execution
  remain unverified. The overall Phase 10 release gate is still blocked.

## D-037 — Package failure paths leave manifest, lockfile and package list unchanged
- Status: implemented and verified (2026-12-24); no product code changes.
- Extended `scripts/headless-package-operations-smoke.mjs` from 11 to
  **16 assertions** on the disposable fixture. Before the successful add, two
  failed mutations were exercised:
  - `unity_packages_remove({name:"com.mano.not-installed.package"})` → CLI exit
    1 with structured error containing "cannot be found in the project
    manifest" (452ms).
  - `unity_packages_add({identifier:"com.mano.nonexistent.package.xyz@1.0.0"})`
    → CLI exit 1 with structured error containing "cannot be found" (3.1s).
- `unity_packages_list` still returned count 50, and
  `Packages/manifest.json` plus `Packages/packages-lock.json` were byte-identical
  to the pre-test baseline after both failures. The existing successful
  add/remove, busy-polling and return-to-baseline checks still pass.
- Evidence: `docs/evidence/phase-8/package-operations-smoke.json`; Phase 8.
- Limits: one missing package, one nonexistent package and one successful
  add/remove pair. Version conflicts, downgrades, duplicate installs, transitive
  dependency changes, offline/cache-only resolution and post-failure reload
  timing remain unverified.

## D-038 — Unity test-job result pagination verified with a two-result job
- Status: implemented and verified (2026-12-24); no product code changes.
- Extended `scripts/headless-test-cli-smoke.mjs` from 22 to **30 assertions**.
  A combined EditMode run (`--filter HeadlessAuthoringTests,HeadlessFailureTests`)
  produced a failed job with 2 results (one pass, one deliberate failure).
  `unity_testing_get_job` via the generic CLI tool route returned:
  - offset 0 / limit 1 → `resultPage {offset:0, limit:1, returned:1, total:2,
    hasMore:true, nextOffset:1, stable:true}`, one test;
  - offset 1 / limit 1 → distinct second test, `hasMore:false`,
    `nextOffset:null`;
  - offset 2 / limit 1 → zero tests, total still 2, `hasMore:false`;
  - `resultLimit:0` rejected with "resultLimit must be an integer from 1 to
    10000"; `resultOffset:-1` rejected with "resultOffset must be an integer
    from 0 to 2147483647";
  - `historyRetention` reported maxJobs 128, expiryMinutes 30, retainedJobs 2.
- Existing EditMode pass/fail, PlayMode pass across reload polling, job
  inspection and latest-job wait checks still pass. Evidence:
  `docs/evidence/phase-8/test-cli-smoke.json`; Phase 8.
- Limits: only result pagination and metadata were exercised. Cancellation/
  clearStuck, retention eviction/expiry, includeFailedOnly pagination,
  category/assembly/test-name filters and long-running jobs remain unverified.
  The CLI `test job` command does not expose pagination flags; pagination was
  called through the generic `unity_testing_get_job` route.

## D-039 — Reserved additive tools implemented: mano_doctor and mano_benchmark
- Status: implemented and verified (2026-12-24). Exposed MCP tools: 80
  upstream + 11 additive = **91**; matrix has **verified 304,
  implemented_unverified 49, unverified 0, blocked 9**.
- `crates/mano-mcp/src/mano_tools.rs` adds both names to `IMPLEMENTED`.
  - `mano_doctor` calls the native `manou doctor --json` helper (same binary,
    no shell) and returns its JSON report; core product/version/runtime/
    registry/capability fields match a direct CLI doctor run.
  - `mano_benchmark` validates `suite` (`all`/`mock`), optional `project`, and
    `rounds`/`samples`/`warmup` bounds (1-1000, 1-1000, 0-100); `suite:mock`
    with a project is rejected. It wraps the native `manou bench --json`
    helper. `manifests/mano-tools.json` documents the new optional fields.
  - `mano_capabilities.toolCounts` now reports `manoDeclared:11`,
    `manoImplemented:11`, `manoReserved:0` (plus existing upstream counts).
- `scripts/headless-mcp-additive-tools-smoke.mjs`: **25 assertions passed** on
  a real MCP stdio session. tools/list = 91; mock suite = legacy+queue, 2
  samples, 0 errors per mode; native suite on `phase5-upm-fixture` = worker
  `unity_editor_state`/`unity_scene_info` 1 sample each, 0 errors, 17 processes
  before/after, both mock modes; invalid inputs rejected; tools/list still 91.
  Evidence: `docs/evidence/phase-10/mcp-additive-tools-smoke.json`.
- Rust checks (`scripts/check.ps1`): fmt, clippy `-D warnings`, 85/85 tests and
  workspace release build (2m22s) passed; evidence
  `docs/evidence/phase-10/rust-checks-additive-tools.json`.
- Limits: both tools invoke the native CLI harness as a short-lived child
  process (same binary/env; no shell). Benchmark coverage is 1 round and 1-2
  samples on Windows 11 x64/Unity 6000.6.0f1/batch-gpu; full Phase 10
  benchmark/regression matrix remains pending. Count-dependent smoke scripts
  were updated for 91 tools and rerun in D-040.

## D-040 — Post-additive protocol baseline and count-dependent smokes refreshed for 91 tools
- Status: verified (2026-12-24); no product code changes.
- Protocol benchmark (`scripts/bench-mcp-protocol.mjs`, 17 assertions) rerun
  after `mano_doctor`/`mano_benchmark`; evidence
  `docs/evidence/phase-10/bench-node-rust-mcp.json`:
  - new-process initialize P95 Node 531.238 ms vs Rust 47.192 ms (ratio 0.089);
  - warm ping P95 Node 0.372 ms vs Rust 0.215 ms; warm tools/list P95 Node
    1.614 ms vs Rust 1.618 ms (91 Rust tools / 49,838 bytes vs 80 / 48,015);
  - process private/working set after initialize Node 50.238/87.410 MiB vs
    Rust 4.641/12.590 MiB; after warm loops Node 56.824/93.215 MiB vs Rust
    5.426/13.504 MiB; 0 errors each.
- Count-dependent native smokes rerun with the 91-tool surface:
  - `headless-mcp-smoke.mjs`: 63 assertions pass, 42 steps, worker test job
    succeeded; evidence `docs/evidence/headless/mcp-project-routing-smoke.json`;
  - `headless-ui-preview-smoke.mjs`: 61 assertions partial-pass, 2 previews
    with decoded pixels; evidence
    `docs/evidence/phase-6/ui-prefab-preview-smoke.json`;
  - `headless-runtime-preview-smoke.mjs`: 34 assertions partial-pass, 1 runtime
    image; evidence `docs/evidence/phase-6/runtime-preview-smoke.json`.
  (`partial-pass` is the scripts' recorded status because the dedicated checks
  are partial by design; all 61/34 assertions passed.)
- Matrix unchanged: verified 304, implemented_unverified 49, unverified 0,
  blocked 9. `docs/BENCHMARK.md` and Phase 10 protocol notes updated. Limits
  remain as in D-027/D-039: protocol-level only, no full Node mock-bridge tool
  call baseline, no GUI baseline or release gate.

## D-041 — Deterministic malformed-input MCP stdio fuzz smoke
- Status: verified (2026-12-24); no product code changes.
- Added `scripts/headless-mcp-fuzz-smoke.mjs`: 17 malformed/edge frames were
  sent over real MCP stdio to the release binary, each followed by a ping
  liveness probe. Frames included invalid JSON, JSON array/batch, unknown
  method, wrong-type/missing method, notification ping, tools/call missing
  name / numeric name / array arguments / unknown tool, missing additive action,
  200-deep nesting, trailing garbage, 64KiB method name, duplicate method keys
  and Unicode method names. A rapid 200-ping burst returned all 200 replies;
  tools/list still returned 91 tools; `mano_capabilities` still succeeded; stdout
  contained only JSON-RPC frames and the server remained alive. **28 assertions**
  passed; evidence `docs/evidence/phase-10/mcp-fuzz-smoke.json`.
- Limits: deterministic malformed-input smoke, not coverage-guided fuzzing
  (`cargo-fuzz`/libFuzzer not installed); MCP stdio/local handler paths only, no
  Unity worker/bridge, queue, filesystem/HTTP/resource fuzzing, ASAN or soak.
  Existing Rust stdio tests already cover invalid JSON recovery, unknown tools
  and oversized responses.

## D-042 — Rust workspace dependency audit reports no advisories
- Status: verified (2026-12-24); no product code changes.
- Installed cargo-audit 0.23.0 only under disposable `.work/tools/cargo-audit`
  (not committed) and ran `cargo-audit audit --json` against the workspace
  `Cargo.lock`. Result: **212 dependencies**, **0 vulnerabilities**, **0
  warnings**, exit 0; RustSec snapshot 1,691 advisories, last commit
  `b935532369496f94343cd356147c9516516e0f42`.
- Added wrapper `scripts/run-dependency-audit.ps1` (explicit cargo-audit path;
  no auto-install) that regenerates sanitized evidence
  `docs/evidence/phase-10/dependency-audit.json`.
- Scope: all Rust workspace dependencies including dev/optional, no target
  filters, informational warnings (unmaintained/unsound/notice) enabled. Not
  covered: Node oracle npm deps, VS Code extension/vsce tooling, Unity package
  contents, OS/toolchain components; no SBOM/license scan or continuous
  monitoring. Only Windows 11 x64/current lockfile.

## D-043 — All remaining tool/route gaps classified; release gate blocked
- Status: classification and assessment complete (2026-12-24); no product code
  changes; gate NOT passed.
- Moved the 49 remaining `implemented_unverified` entries to **blocked** with
  category reasons/evidence: Amplify 23 (paid Asset Store package absent/
  unlicensed), UMA 16 (external package absent), VFX Graph 2 (package not
  installed), Unity Hub 6 (host executable absent), GUI/visual-only 9 (existing
  `mode_required` families), `unity_select_instance` 1 (headless probe: READY
  managed worker not in interactive registry; list totalCount 0; select refused
  by port/projectName), `_meta/routes` 1 (internal route not exposed as a
  callable tool; direct bridge calls prohibited). Optional/guard/contract
  evidence is not treated as native success.
- Added `scripts/headless-instance-selection-probe.mjs` and evidence
  `docs/evidence/phase-7/instance-selection-headless-probe.json` (status
  blocked, 8 probes matched).
- Final matrix: total 362, verified 304, implemented_unverified 0, unverified 0,
  blocked 58. Gate assessment in `docs/RELEASE_GATE.md` and
  `docs/evidence/phase-10/release-gate-blocked.json`: gate blocked,
  releaseEligible false, no full-parity claim, no release version/tag; current
  development package artifacts are stale relative to current binaries.
- Pending beyond the matrix: interactive input/control, test cancellation/
  retention/filter variants, forced build abort/timeout/targets/cache, package
  conflict/downgrade/offline paths, full Node mock-bridge/tool-call benchmark,
  GUI/comparable RAM benchmarks, complete final-artifact regression and
  packaging refresh.

## D-044 — Fresh development package validated; packaging bytes are not reproducible
- Status: development package rebuilt/validated (2026-12-24); gate remains
  blocked; no stable release/tag.
- Server `3f410b0` (clean) + plugin `c199d8e` (clean) packaged with
  `-IncludeVsCodeExtension`; `package-release-smoke.ps1` passed **77
  assertions**. Validated package is `.work/package-smoke-r69/dist`; evidence
  `docs/evidence/phase-9/packaging-smoke.json` and hashes in
  `docs/PACKAGING.md`. Manifest: `releaseStage:"development-package"`,
  `releaseEligible:false`, server/plugin/VSIX commits matching the repos.
- Hashes of the validated package: server zip 17,712,374 bytes
  `6c64a782a461a31437e9cf0f450e8dc0831ca06e912f657598be8118cab76d35`; plugin zip
  14,649,122 bytes `cc4b1c46564a7f1b2892be624843ddc334640860611898f42402060974176007`;
  installer 35,678 bytes `75724dc04df5c32dc3ce09629ed8a908d4de7edb6450f3b285ae5cd593c62626`;
  VSIX 10,789 bytes `d041081062ae2998c10f0049d0fd8c8290678b999d5c2acb261b7c770c96abbb`;
  manifest `6498216716c2a26c00dbd880f8879adb1b2bf662a7c46d48044fb17b666e4c38`.
- Reproducibility limit: an independent build of the same commits gave a
  different server zip (17,710,025 bytes,
  `a3a44e1ac04cb85d53e0519fd81370c67d54496de0bdcf3c541526ed7795d8d8`) and a
  different VSIX hash; zip/VSIX metadata or binary build variance makes package
  bytes non-reproducible. The manifest/hashes identify the one validated
  development package, not a stable release.
- Installer (58-assertion) and embedded-plugin (39-assertion) smokes were
  rerun against this fresh package in D-045 and passed; Phase 10 gate remains
  BLOCKED (matrix 304 verified / 58 blocked, plus non-matrix gaps).

## D-045 — Installer and embedded-plugin smokes rerun on the fresh package
- Status: verified (2026-12-24); no product code changes.
- Against `.work/package-smoke-r69/dist` (server `3f410b0`/plugin `c199d8e`):
  - `scripts/headless-installer-smoke.ps1` passed **58 assertions** (versioned
    install/upgrade/rollback/uninstall, manifest-listed VSIX auto-staging,
    optional VS Code extension install/removal in an isolated profile, clean
    Node-free run, guards). Evidence
    `docs/evidence/phase-9/installer-smoke.json`.
  - `scripts/headless-installer-unity-plugin-smoke.ps1` passed **39
    assertions** (manifest/lock guards, embedded plugin under Packages, worker
    READY/plugin 2.42.0/editor_state, upgrade pairing, rollback plugin sync,
    uninstall removal). Evidence
    `docs/evidence/phase-9/installer-unity-plugin-smoke.json`.
- Limits: both synthetic releases use plugin 2.42.0, so differing-version
  rollback remains untested; installer smoke's VS Code CLI install uses
  `code --install-extension` into isolated profile directories and does not
  publish to the Marketplace. Package bytes remain non-reproducible (D-044).
  Phase 10 gate remains BLOCKED (304 verified / 58 blocked plus gaps).

## D-046 — Test-runner active-job refusal, clearStuck and recovery verified
- Status: implemented and verified (2026-12-24); no product code changes.
- Added `scripts/headless-test-cancel-smoke.mjs` and evidence
  `docs/evidence/phase-8/test-cancel-smoke.json` (**10 assertions passed**).
  A temporary EditMode `[UnityTest]` yielding 12s was added to the disposable
  fixture, compiled on a fresh batch-gpu worker, and started via
  `unity_testing_run_tests`.
- Results: a second run while active was refused with "A test run is already in
  progress" and the active jobId; `clearStuck:true` returned success with
  matching `clearedJobId`, `cancellationRequested:true`, `cancellationError:null`
  and `nativeRunMayContinue:true`; `unity_testing_get_job` reported status
  `failed` with "Force-cleared by user"; a subsequent normal EditMode test
  (HeadlessAuthoringTests) was accepted and succeeded (1 passed), with worker
  READY after recovery.
- Temporary fixture file and `.meta` were removed in cleanup (verified absent).
  Limits: one slow job, one clearStuck, one recovery run on Windows 11 x64 /
  Unity 6000.6.0f1 / batch-gpu. `nativeRunMayContinue` remained true; native
  cancellation completion is inferred from recovery acceptance. Long-running
  timeout/multi-run semantics remain unverified. Gate remains BLOCKED
  (304 verified / 58 blocked plus remaining non-matrix gaps).

## D-047 — Interactive windowed-player keyboard input and triggered capture verified
- Status: implemented and verified (2026-12-24). Matrix entry
  `mano_preview_runtime` updated; tool count unchanged (91).
- Implementation:
  - `crates/mano-transport/src/player_input.rs` validates additive `inputs`
    scripts (max 64 key/wait steps; keys A-Z, 0-9, Space, Enter, Escape, Tab,
    Backspace, Shift, Control, Alt, F1-F12, arrows; `press`/`down`/`up` with
    hold 0-10000ms default 80; `wait` 0-10000ms) and `inputSettleMs` (0-10000,
    default 150).
  - On Windows the host waits for helper readiness plus a visible player
    window, focuses it (AttachThreadInput+SetForegroundWindow, with
    minimize/restore fallback for foreground-lock denial), sends real keyboard
    events via `SendInput` after verifying foreground, and writes a trigger
    file. It aborts before input if the window cannot be focused.
  - `manifests/mano-tools.json` adds `inputs`/`inputSettleMs` to
    `mano_preview_runtime`; MCP and `manou player capture` accept the same
    script (`--interactive --inputs <json>` or `--input-file`). MCP returns an
    image block with `manoPreview.interactive:true` and the normalized inputs.
  - Plugin Runtime helper (`Runtime/ManoPlayerCapture.cs`) consumes
    `-manoCaptureTrigger`/`-manoCaptureReady`, writes the ready file after
    initial frames, waits for the trigger, then captures and quits. Non-
    interactive helper behavior is unchanged.
- Verification: `scripts/headless-player-input-smoke.mjs` **24 assertions
  passed** on Windows 11 x64 / Unity 6000.6.0f1: baseline (no input) stayed
  magenta with no marker; CLI and MCP interactive runs produced a green camera
  background `(0,255,0)` after a real Space keydown, kept the blue uGUI center,
  wrote SPACE_KEYDOWN markers, and returned interactive metadata with two input
  steps. Missing-input requests were rejected (CLI exit 2; MCP invalid-input
  message). Evidence: `docs/evidence/phase-6/player-input-smoke.json`.
- Rust tests: `player_input` unit tests cover script parsing/limits and
  extended-key flags. `scripts/check.ps1` passed fmt, clippy (`-D warnings`,
  all features), **89/89 tests** and workspace release build; evidence
  `docs/evidence/phase-10/rust-checks-interactive-input.json`.
- Limits: keyboard + wait script only (no mouse, text entry, continuous manual
  sessions or multiple captures per launch); only a Space keydown was exercised
  end-to-end in the runtime smoke (remaining key mappings and extended-key flags
  are covered by unit tests); requires an unlocked interactive desktop, a
  focused window and a player rebuilt with the current helper; only Windows
  11 x64 verified. Project-only interactive Editor Play Mode (no `playerExe`)
  still returns mode_required/interactive_player because a batch worker has no
  Game view. This does not remove the GUI-only route blockers.

## D-048 — User scope decisions: optional packages excluded, GUI accepted blocked, Hub located but legacy-CLI incompatible
- Status: scope decisions applied (2026-12-24); gate remains BLOCKED for
  in-scope gaps. No matrix status was promoted without evidence.
- Per user decision (2026-12-24):
  - **Amplify (23), UMA (16), VFX Graph (2)** = 41 entries are excluded from
    the current release scope (`scopeExcluded:true` in the matrix). Their
    status remains blocked/unverified for native success; guards/contracts are
    not treated as verified features.
  - **GUI-only/nine visual routes** are user-accepted as blocked (selection
    focus, scene-view/capture routes, Frame Debugger events/details). They
    remain blocked in the matrix and outside the headless release claim.
  - **Interactive windowed-player keyboard input** was requested; implemented
    and verified in D-047 (24 assertions, CLI+MCP).
  - **Unity Hub investigation:** Hub 4.0.4 is installed as MSIX
    (`UnityTechnologies.UnityHub_4.0.4.65535_x64__2vrhnee42bhxm` at
    `C:\Program Files\WindowsApps\...\app\Unity Hub.exe`; alias `unityhub.exe`).
    `unityhub.exe --version` returns `Unity Hub 4.0.4 (fafa115)`. The server's
    legacy Hub tool path (`-- --headless editors --installed` etc.) exits 1:
    `'editors' is not supported by the native Unity Hub. Use the standalone
    Unity CLI instead: unity editors`. A standalone Unity CLI v1.0.1 is installed
    at `C:\Users\YY\AppData\Local\Unity\bin\unity.exe` and lists installed
    editors (6000.7.0f1, 6000.6.0f1, 6000.5.6f1), but its syntax/output differs
    from the legacy Hub contract. No adapter was silently substituted; the six
    Hub tools remain blocked for native upstream-contract verification.
    Evidence: `docs/evidence/phase-7/unity-hub-location.json`.
- Matrix now: verified 304, implemented_unverified 0, unverified 0, blocked 58,
  with **41 blocked excluded optional-package entries** and **17 in-scope
  blocked** (Hub 6, GUI 9 accepted, unity_select_instance 1, route:_meta/routes
  1). Gate remains BLOCKED because those in-scope gaps and non-matrix gaps
  (benchmarks, remaining Phase 8 items, final artifact regression/repackage)
  persist. `releaseEligible:false`.
- Package rebuilt in D-055 after D-052/D-054; counts below updated through D-052.
- Superseded in part by D-050: the three read-only Hub tools
  (`unity_hub_list_editors`, `unity_hub_available_releases`,
  `unity_hub_get_install_path`) are now verified via a labeled standalone
  Unity CLI fallback; matrix is verified 307, blocked 55 (41 excluded optional +
  14 in-scope). The three mutating Hub tools remain blocked.
- The earlier validated development package (server `3f410b0`/plugin `c199d8e`)
  predated D-047 and was rebuilt under D-049; D-049 itself predates D-050.

## D-049 — Fresh development package built after D-047 and installer validation
- Status: fresh development package validated (2026-12-24); gate remains
  BLOCKED and `releaseEligible:false`. No release tag.
- Built from clean server commit
  `17f73cf4f096a367810dd24c5bf58303d474a621` and clean plugin commit
  `feae0b3109cf6e20b074859ef56718d6c45e1c2b`; this package includes the D-047
  interactive-player server/CLI/MCP changes and the plugin runtime-helper
  trigger/readiness support. `releaseStage:"development-package"` in the
  manifest, not a stable release.
- Validation: `scripts/package-release-smoke.ps1 -SkipBuild
  -IncludeVsCodeExtension` passed **77 assertions** on
  `.work/package-smoke-r76/dist` (evidence
  `docs/evidence/phase-9/packaging-smoke.json`); installer smoke passed **58
  assertions** (`docs/evidence/phase-9/installer-smoke.json`); embedded-Unity-
  plugin installer smoke passed **39 assertions** on a clean-fixture retry
  (`docs/evidence/phase-9/installer-unity-plugin-smoke.json`).
- Artifact hashes (this build only; packaging is not byte-for-byte reproducible):
  - `mano-unity-mcp-server-0.1.0-win64.zip`: 17,771,657 B,
    `ddd9284a47c0397d7c4d0c2a8489a8d7531e49cdcf5916191c3012dfdaf33388`
  - `com.manostudio.unity-mcp-2.42.0.zip`: 14,650,209 B,
    `7fdfadbd9a17712d6e77e4cdcfbf25d99e7b46a50693400d15964d7246bb0b99`
  - `install-manou.ps1`: 35,678 B,
    `75724dc04df5c32dc3ce09629ed8a908d4de7edb6450f3b285ae5cd593c62626`
  - `mano-unity-mcp-0.1.0.vsix`: 10,789 B,
    `c79e8643247622ad9f52c2d419916c0a0bc04c3651b1cd2dd19d5e74ce8283a1`
  - `RELEASE-MANIFEST.json`: 1,939 B,
    `55201be15ff4435eaba8458270db97efa8b4cc4cc5e2eb732906a62b9a9ecd09`
- Observed installer-smoke flake (not hidden): the first embedded-plugin smoke
  run on this package passed the worker/plugin checks but its synthetic upgrade
  step failed because worker shutdown left `Temp/UnityLockfile` in the fixture;
  the installer correctly refused with "Unity project appears open". A rerun
  with a fresh fixture passed all 39 assertions. This points to an intermittent
  worker-shutdown lockfile cleanup risk in Unity 6000.6.0f1/worker teardown that
  should be investigated before a scoped release; it is not counted as a pass
  on the first attempt.

## D-050 — Read-only Unity Hub fallback to standalone Unity CLI verified
- Status: implemented and natively verified (2026-12-24). Matrix now
  **verified 307, blocked 55, unverified 0** (41 excluded optional entries +
  14 in-scope blocked: mutating Hub 3, GUI 9 accepted, select_instance 1,
  internal route 1). Gate remains **BLOCKED**; releaseEligible false.
- Problem: Hub 4.0.4 (MSIX installed; alias `unityhub.exe`) rejects the legacy
  upstream CLI commands used by the adapter; standalone Unity CLI v1.0.1 is
  installed at `%LOCALAPPDATA%\Unity\bin\unity.exe` (env override
  `UNITY_CLI_PATH`) and supports `editors --installed --json`,
  `editors --releases --json`, `install-path --get --json`.
- Implementation (D-050):
  - `Config` exposes `unity_cli_path` (`UNITY_CLI_PATH` or Windows default
    `%LOCALAPPDATA%\Unity\bin\unity.exe`); `manou doctor --json` reports
    `unityCli`/`unityCliPresent`.
  - `HubClient` (`crates/mano-transport/src/hub.rs`) uses the standalone CLI
    only as a fallback when the legacy Hub executable is missing
    (`ENOENT`) or its output says the legacy command is unsupported
    (`Use the standalone Unity CLI`). It is never used when the legacy command
    succeeds, and **never for mutating tools**. Fallback outputs are labeled
    `source:"standalone-unity-cli"`.
  - `unity_hub_list_editors` normalizes the CLI's JSON to
    `{version,path}` editor objects; `unity_hub_available_releases` returns the
    vendor JSON in `raw`; `unity_hub_get_install_path` normalizes `stdout` to
    the path and also exposes `installPath`/`raw`. The other three mutating
    Hub tools still go through the legacy Hub path and fail on Hub 4.0.4.
  - `scripts/headless-hub-cli-smoke.mjs`: **18 assertions passed** on Windows
    11 x64 / Hub 4.0.4 / standalone Unity CLI 1.0.1: doctor path detection,
    missing-Hub fallback, Hub 4.0.4 unsupported-command fallback, installed
    editors (6000.7.0f1, 6000.6.0f1, 6000.5.6f1), release JSON, normalized
    install path, and mutating-tool guard (set_install_path remains a legacy
    failure, `outcomeUnknown:true`, no CLI fallback). Evidence:
    `docs/evidence/phase-7/hub-standalone-cli-fallback.json`.
- Tests: added Unity CLI editors/install-path JSON parsing and fallback
  selection unit tests. `scripts/check.ps1` passed fmt/clippy (all features),
  **91/91 tests** and workspace release build; evidence
  `docs/evidence/phase-10/rust-checks-hub-cli-fallback.json`.
- Limits: only the three read-only Hub tools are adapted; mutation adapter
  remains unimplemented/unverified and no EULA flags are auto-accepted.
  Standalone CLI output is vendor JSON, labeled; only Windows 11 x64 tested.
- The D-049 development package predates this D-050 code change; it was rebuilt
  afterward under D-051. The gate remains blocked.

## D-051 — Development package rebuilt after D-050 Hub fallback
- Status: fresh development package validated on the first run (2026-12-24);
  gate still **BLOCKED**, `releaseEligible:false`, no release tag.
- Built from clean server commit `f5f0b9b776e2caf362382112c5bb5b01d90d8d43`
  (D-050) and plugin commit
  `feae0b3109cf6e20b074859ef56718d6c45e1c2b`; includes both D-047 interactive
  player input and D-050 read-only Hub fallback.
- Validation: packaging smoke **77 assertions**, installer smoke **58**,
  embedded-Unity-plugin installer smoke **39** on the first attempt. The
  stale-`Temp/UnityLockfile` flake seen in D-049 did not recur, but remains a
  documented residual risk until worker shutdown cleanup is investigated.
- Artifact hashes (this build only):
  - server zip 17,796,666 B —
    `9ae84c260fcd4ddc680aab916799661d547dde278f7d2b35e110b1b86e40bc9f`
  - plugin zip 14,650,209 B —
    `7fdfadbd9a17712d6e77e4cdcfbf25d99e7b46a50693400d15964d7246bb0b99`
  - installer 35,678 B —
    `75724dc04df5c32dc3ce09629ed8a908d4de7edb6450f3b285ae5cd593c62626`
  - VSIX 10,789 B —
    `ed007e20995665f29ccebdb0064da2af37cf33d5d8bfbaf352e61fe9acb4478c`
  - manifest 1,939 B —
    `26658b1f22fd38137a418a21557d40a11734a774939da7b540e2213034175926`
- Independent builds still produce different zip/VSIX bytes (VSIX hash changed
  from the previous 10,789 B build), so packaging is not byte-reproducible.
  Evidence updated under `docs/evidence/phase-9/`. This package predates D-052
  (`set_install_path` fallback); rebuilt later in D-055.

## D-052 — Hub set_install_path standalone-CLI fallback, isolated-APPDATA verified
- Status: implemented and natively verified (2026-12-24). Matrix advances to
  **verified 308, blocked 54** (41 excluded optional + 13 in-scope: Hub
  editor/module install 2, GUI 9 accepted, select 1, internal route 1). Gate
  remains **BLOCKED**; `releaseEligible:false`.
- `unity_hub_set_install_path` now falls back to standalone Unity CLI
  `install-path --set <path> --json --non-interactive` only when legacy Hub is
  missing or rejects legacy install-path; result is normalized
  (`stdout`/`installPath` = path, `raw` = vendor JSON, `source` labeled).
- Bug found and fixed during verification: the standalone CLI writes a
  first-run analytics notice to stderr when the APPDATA profile is new.
  Fallback JSON parsing now uses stdout only (`stdout_text`), with stderr
  preserved separately, so isolated-profile runs normalize correctly.
- Verification: `scripts/headless-hub-cli-smoke.mjs` now **27 assertions**:
  legacy-missing and Hub 4.0.4 unsupported fallback for list/releases/get-path;
  set_install_path to a disposable path with `APPDATA` isolated; isolated
  readback returns the new path; default user Hub install path is unchanged;
  `install_editor`/`install_modules` never use CLI fallback (missing Hub and
  Hub 4.0.4 guards). Evidence:
  `docs/evidence/phase-7/hub-standalone-cli-fallback.json`.
- Rust checks: `scripts/check.ps1` passed fmt/clippy, **91/91 tests** and
  workspace release build (`docs/evidence/phase-10/rust-checks-hub-set-install-path.json`).
- Limits: only installed-config set path was verified; installing editors/
  modules was intentionally not run (downloads, terms/licensing prompts;
  no auto-EULA). Real user config was preserved; isolated config is
  disposable under `.work`. Windows 11 x64 / Unity CLI 1.0.1 only.
- D-051 package predates this code; it was rebuilt in D-055 (includes D-052).

## D-053 — EditMode test filters by assembly, category and exact testNames verified
- Status: verification-only progress (2026-12-24), no matrix/tool changes.
  Gate remains BLOCKED.
- `scripts/headless-test-filters-smoke.mjs` created a temporary Editor test
  assembly (`Assets/ManoFilterSmoke/EditMode/ManoFilterSmoke.Editor.asmdef`,
  `optionalUnityReferences: ["TestAssemblies"]`, no duplicate explicit
  TestRunner references) with two tests, one `[Category("ManoFilterCategoryA")]`.
- **13 assertions passed** on a fresh managed batch-gpu worker:
  - worker READY after compiling the temporary assembly; test list discovers
    both tests;
  - `--assembly ManoFilterSmoke.Editor` selects exactly 2 tests (2 passed);
  - `--assembly ... --category ManoFilterCategoryA` selects exactly 1
    categorized test;
  - `--assembly ... --name ManoFilterSmokeTests.UnCategorizedTestPasses`
    selects exactly 1 exact test;
  - temporary test assembly removed and verified gone (cleanup after daemon
    stop in `finally`).
- Note: first attempt failed correctly at worker startup because explicitly
  listing `UnityEngine.TestRunner`/`UnityEditor.TestRunner` alongside
  `optionalUnityReferences: TestAssemblies` caused duplicate-reference
  compile errors; the fixture was corrected by using the TestAssemblies marker
  only, and the rerun passed all 13 assertions. The temporary files were
  cleaned after both runs.
- Remaining test gap: history retention eviction (128 jobs/32 MiB) and
  30-minute expiry are still unverified; only `historyRetention` metadata was
  previously observed in pagination evidence. Class/group alias filter was
  already covered by `docs/evidence/phase-8/test-cli-smoke.json`. PlayMode
  filter combinations were not repeated.
- Evidence: `docs/evidence/phase-8/test-filters-smoke.json`.

## D-054 — Test-retention cleanup verified with synthetic jobs (expiry/count/byte pressure)
- Status: verification-only progress (2026-12-24); matrix unchanged; gate
  remains BLOCKED.
- `scripts/headless-test-retention-smoke.mjs` starts a fresh managed batch-gpu
  worker and invokes the real private
  `MCPTestRunnerCommands.CleanupExpiredJobs` / `SerializeHistoryRetention`
  routine via reflection from `unity_execute_code`, with synthetic completed
  `TestJob` objects:
  - expired job (StartedAt −32 min, CompletedAt −31 min) evicted while fresh
    completed job retained; eviction delta 1.
  - 150 fresh jobs added: count pressure evicts oldest 22 jobs, leaving 128;
    newest (`batch-149`) retained; eviction delta 22.
  - oversized job (SnapshotBytes 33 MiB) plus fresh newest job: byte-budget
    pressure evicts the oversized non-newest job; eviction delta 1.
  - `SerializeHistoryRetention` reports maxJobs 128, expiryMinutes 30,
    snapshotBudgetBytes 33,554,432; synthetic jobs removed; eviction counter
    restored; starting/final job history 0.
- **12 assertions passed**. Evidence:
  `docs/evidence/phase-8/test-retention-smoke.json`.
- Limits: synthetic timestamps/bytes through a reflection probe in a native
  worker (no real 30-minute wait); real SessionState persistence across an
  editor process restart and concurrent real jobs were not exercised.
  Job-history filter and cancellation coverage are in D-046/D-053.

## D-055 — Development package refreshed after D-052 and D-054
- Status: fresh development package validated on the first attempt
  (2026-12-24); gate remains **BLOCKED**, `releaseEligible:false`, no tag.
- Built from clean server commit
  `4321b5a3f9c7c33d5f67056f3b71fbf904c71e0f` (D-054; includes D-052
  set_install_path fallback and earlier D-047/D-050) and plugin commit
  `feae0b3109cf6e20b074859ef56718d6c45e1c2b`.
- Validation under `.work/package-smoke-r78/dist`: packaging smoke **77
  assertions**, installer smoke **58**, embedded-Unity-plugin installer smoke
  **39**, all on the first run. The D-049 stale-`Temp/UnityLockfile` flake did
  not recur but remains a documented residual risk.
- Artifact hashes (this build only):
  - `mano-unity-mcp-server-0.1.0-win64.zip`: 17,806,335 B —
    `c2f0b87fcf1e3fee07feeb8dbfcb3d9bf057c99a28be1e2bce88b96543d277d8`
  - `com.manostudio.unity-mcp-2.42.0.zip`: 14,650,209 B —
    `7fdfadbd9a17712d6e77e4cdcfbf25d99e7b46a50693400d15964d7246bb0b99`
  - `install-manou.ps1`: 35,678 B —
    `75724dc04df5c32dc3ce09629ed8a908d4de7edb6450f3b285ae5cd593c62626`
  - `mano-unity-mcp-0.1.0.vsix`: 10,789 B —
    `316989a3722ca13867541ea33a2d967a6e6b6f468775c5ad88443e31bbd55f39`
  - `RELEASE-MANIFEST.json`: 1,939 B —
    `537458f48317b3afeae70f6ed25339e025cc868ffae85920e58a6c9072a02182`
- Independent builds still produce different server-zip/VSIX bytes; packaging
  is not byte-for-byte reproducible. Evidence updated under
  `docs/evidence/phase-9/`; D-051/D-049 package records remain historical.

## D-056 — Long-running PlayMode test job verified (sustained polling)
- Status: verification-only progress (2026-12-24); product code/matrix
  unchanged; gate remains BLOCKED.
- `scripts/headless-playmode-long-smoke.mjs` writes a temporary PlayMode
  `[UnityTest]` (`ManoSlowPlayModeTests.PlayMode_LongRunningJobSurvivesPolling`)
  yielding for ~15s, starts it via `unity_testing_run_tests`, polls
  `unity_testing_get_job` each second, then fetches final details.
- **10 assertions passed** on Windows 11 x64 / Unity 6000.6.0f1 / batch-gpu:
  - worker READY with temporary test compiled; PlayMode test discovered;
  - job accepted; observed Running 9 times spanning 13,538 ms (≥5 observations
    and ≥8s required);
  - final status succeeded, summary `{total:1, passed:1, failed:0, duration:15.11}`,
    detailed result includes the test;
  - worker remains READY after completion.
- First run failed only the final test-detail assertion because default
  `unity_testing_get_job` omitted details; fetching with `includeDetails:true`
  and rerunning passed all 10. The temporary test file was removed after both
  runs (finally after daemon stop); fixture tests untouched.
- Limits: one ~15s job in one worker; no stacked/multi-hour jobs and no manual
  Play Mode step/pause control (manual step remains an interactive editor/
  debugger action outside the headless batch workflow). D-055 package predates
  this verification-only script/evidence; no product code changed.
- Evidence: `docs/evidence/phase-8/playmode-long-smoke.json`.

## D-057 — Explicit live Unity Editor views (GameView / Device Simulator)
- Status: implemented and natively verified on Windows 11 x64 / Unity 6000.6.0f1
  (2026-12-25); overall release gate remains BLOCKED.
- User request: a command that opens Unity's GameView or Simulator view and
  launches the Unity Editor automatically. The earlier suggestion of a
  standalone "game-only" window was not selected; both implemented targets are
  Unity Editor views.
- Added `manou view open --project <name> --view game|simulator [--timeout-ms
  MS] [--no-focus] [--json]` and the additive MCP tool `mano_view`
  (`{"view":"game"|"simulator", "project": optional, "timeoutMs": 300000,
  "focus": true}`). This is the twelfth additive tool, so the MCP surface is
  now 92 tools (80 upstream + 12 additive). `project` falls back to
  `_meta.project` or `MANO_DEFAULT_PROJECT`.
- Behavior: reuse a live interactive Editor for the project (wait if a fresh
  registry entry is still starting; clone instances deprioritized); otherwise
  safely stop the idle managed batch worker through the supervisor
  (`worker.stop`; active leases/Play Mode/dirty/compiling refusals are never
  forced), then launch the Unity Editor GUI with `-projectPath` and `-logFile`.
  The Editor is spawned with a non-inheriting Windows `CreateProcessW`
  (`bInheritHandles=FALSE`) so the long-lived Editor does not keep the MCP
  stdio or captured CLI stdout pipe open. After the bridge answers, the
  command switches and reads back the PlayModeView via
  `UnityEditor.PlayModeWindow.SetViewType`/`GetViewType` through the existing
  `unity_execute_code` route (reflection preserves older-Editor compile
  compatibility); when the API is unavailable it falls back to the
  `Window/General/Game` or `Window/General/Device Simulator` menu and marks
  verification menu-only. It then brings the Editor window forward on Windows
  (focus refusal is a warning) and leaves the Editor open and the managed
  worker stopped.
- Fixed in the same change: `ManoToolSpec` read `input_schema` while the
  manifest uses `inputSchema`, so every additive tool previously advertised an
  empty MCP input schema. The manifest spelling is now mapped and asserted, so
  schema-aware agents see `mano_view` and the other additive tools' parameters.
- Verification: full `scripts/check.ps1` passed (fmt, Clippy -D warnings,
  **96 passed** tests, workspace release build). Native checks on a disposable
  registered fixture with plugin 2.42.0: release CLI auto-launched the Editor
  with no worker and verified SimulatorView (39.4s); after a READY batch-gpu
  worker (generation 26) `view open` stopped it (workerCount 0) and verified
  GameView after Editor launch (173.2s, debug build; the default wait budget
  was raised to 300s, max 900s, after this run); reuse game -> simulator -> game
  verified without relaunch; release MCP stdio listed 92 tools with the
  `mano_view` schema, verified both views on the live fixture Editor and
  rejected an invalid view. The installed 6000.7.0f1 editor's PlayModeWindow
  API and both menu strings were confirmed present but that editor version was
  not launched by these checks. The fixture project and temporary catalog entry
  were removed/closed after testing.
- Limits: Editor GUI only (no standalone player window); Simulator requires
  Unity's Device Simulator module; a modal Editor dialog blocks the bridge and
  results in a timeout with log path/tail (no dialog automation); focus is
  Windows-only; the Editor is not tracked/closed by the supervisor. Evidence:
  `docs/evidence/phase-11/view-window-smoke.json`, `docs/view-window.md`,
  `crates/mano-mcp/src/view.rs`, `crates/mano-transport/src/process.rs`.
- Capability matrix updated to 363 entries (309 verified, 54 blocked; new
  `mano_view` verified entry). Plugin package content and versions were not
  changed (route/menu use stays compatible with plugin 2.42.0); no release
  package was rebuilt for this check.

## D-058 — Plugin 2.43.0 native PlayModeView route; server prefers it with fallback
- Status: implemented and natively verified on Windows 11 x64 / Unity
  6000.6.0f1 (2026-12-25). Gate remains BLOCKED.
- Plugin package 2.42.0 -> 2.43.0 adds `editor/set-play-mode-view` (343
  registered routes; `tools~/generate-routes.mjs --check` passes). The route
  switches the selected PlayModeView using the public
  `UnityEditor.PlayModeWindow` API when available (reflection preserves Unity
  2021.3 API compilation compatibility) and falls back to the
  `Window/General/Game` or `Window/General/Device Simulator` menu, returning
  `success`, `target`, `apiAvailable`, `before`, `viewType`, `menuExecuted`
  and error details. Changelog and plugin decisions/progress updated
  (plugin P-019).
- Server `view.rs` now calls the internal synthetic tool `mano_view_set`
  (route `editor/set-play-mode-view`) before falling back to the existing
  `unity_execute_code` snippet used for plugin 2.42.0. Both paths run the same
  read-back validation and the output reports `switchMethod`
  (`editor/set-play-mode-view` or `unity_execute_code`).
- Native verification: the Unity 6000.6.0f1 fixture Editor with plugin 2.43.0
  auto-launched through the server and verified `GameView` with
  `switchMethod:"editor/set-play-mode-view"` (72.9 s), then switched
  simulator -> game -> simulator with verified views and
  `unity_editor_ping` reported `pluginVersion:"2.43.0"`; MCP stdio probes also
  reported the native `switchMethod`. Pointing a temporary fixture manifest at
  a detached worktree of plugin 2.42.0 (feae0b3) still auto-launched and
  verified `SimulatorView` and `GameView` with
  `switchMethod:"unity_execute_code"`, proving the old-plugin fallback. The
  old-plugin worktree and fixture catalog entry were removed after testing.
- Rust verification: `scripts/check.ps1` passes fmt, Clippy `-D warnings`, the
  full workspace tests and release build. Docs, evidence and the capability
  matrix `mano_view` entry were refreshed for the plugin upgrade. No release
  package was rebuilt for this check.

## Open blockers and unverified inputs
- GitHub destination/visibility for remote forks is not authorized; local
  derivatives are used. This blocks "actual remote fork" deliverables only.
- Unity reference version 6000.6.2f1 is not installed; 6000.6.0f1 is available
  and is the primary target. Cross-version claims require separate tests.
- Optional licensed/integration packages (Amplify, ProBuilder, UMA, Shader Graph,
  VFX Graph, MPPM, ParrelSync, memory profiler, etc.) are not yet confirmed for
  every native fixture. Package-present/package-absent evidence is required and
  will be tracked instead of assumed.
- Phase 0 baseline C# suite results are recorded in `docs/BASELINE.md`.
