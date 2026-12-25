# Headless operation — no interactive Unity Editor

Goal: use Mano Unity MCP to edit scenes/prefabs and run test cases without
opening the Unity Editor GUI.

## What actually runs

```text
MCP stdio client / manou CLI
        │  (tools + optional _meta.project for MCP stdio)
        ▼
manou MCP/CLI executor ──► per-user supervisor daemon (named pipe, token auth)
                                │  per-project lease
                                ▼
                  managed Unity batch worker
                  (Unity.exe -batchmode, no Editor window)
                                │  authenticated localhost queue
                                ▼
                  native Unity Editor APIs
```

- **No interactive Unity Editor window is opened or required.** The supervisor
  starts a Unity process with `-batchmode` (plus `-nographics` only for
  `batch-cpu`). The worker uses native Unity APIs through the same C# bridge.
- A Unity process is still required for native scene/prefab/test operations.
  This is intentional: the project forbids raw Unity YAML/FileID/GUID mutation
  outside native `AssetDatabase`, `PrefabUtility`, `EditorSceneManager` and the
  Test Runner APIs.
- Project-pinned tool calls acquire a supervisor lease, acquire a managed
  worker if needed, route the call to that worker, and release the lease.

## Verified headless workflows

| Workflow | Frontend | Evidence |
|---|---|---|
| 115/116 authoring tools (scene, GameObject, prefab/variants, component, asset, script, asmdef, ScriptableObject, search, settings, undo, animation, UI) | Rust CLI + supervisor + Unity 6000.6.0f1 batch-gpu worker | `docs/evidence/phase-5/` and the capability matrix |
| EditMode test pass (native EditMode test itself creates/edits a scene object, saves a prefab, instantiates it and checks its transform) | CLI/MCP tools through supervisor | `docs/evidence/headless/testrunner-smoke.json` |
| Deliberate EditMode failure reported with assertion message | CLI through supervisor | same |
| PlayMode `[UnityTest]` coroutine test pass | CLI through supervisor | same |
| MCP stdio scene edit, prefab creation/instantiation, native scene previews at five sizes and EditMode test pass using `_meta.project` + additive tools | real `manou mcp serve` process | `docs/evidence/headless/mcp-project-routing-smoke.json`, `docs/evidence/phase-6/scene-preview-smoke.json` |
| MCP stdio uGUI prefab preview at 320x180 and 1280x720 with decoded swatch/legacy Text pixels and unchanged prefab/scene hashes | MCP `mano_preview_ui` on batch-gpu worker | `docs/evidence/phase-6/ui-prefab-preview-smoke.json` |
| MCP `resources/list` + `resources/read` routed by `_meta.project` to a managed batch worker, no GUI editor | real `manou mcp serve` stdio process | `docs/evidence/headless/mcp-resource-routing-smoke.json` |
| MCP stdio UI Toolkit prefab+scene preview via `PanelSettings.targetTexture`, blue background and yellow Label pixels at two sizes | MCP `mano_preview_ui` auto-detect + deferred route on batch-gpu worker | `docs/evidence/phase-6/ui-toolkit-preview.json` |
| MCP stdio runtime preview: edit-time black frame, Play Mode Start() changes camera to magenta, runtime capture at 320x180, Play Mode stopped and scene hash unchanged | MCP `mano_preview_runtime` on batch-gpu worker | `docs/evidence/phase-6/runtime-preview-smoke.json` |
| Composed player frame: built player with shipped Mano runtime helper, explicit windowed D3D11 launch, magenta camera + blue uGUI overlay, clean exit, via CLI and MCP playerExe mode | `manou player capture` and MCP `mano_preview_runtime` + Unity package `Mano.UnityMcp.Runtime` helper | `docs/evidence/phase-8/player-capture-helper-smoke.json` |
| Native StandaloneWindows64 Release build through `unity_build`: 0 errors, player exe + Data produced (191 files, ~100 MB); empty scene list returns an error and writes no executable | `manou call unity_build --project ...` on batch-gpu worker | `docs/evidence/phase-8/windows-build-smoke.json` |
| Test CLI: test discovery, EditMode pass/fail, PlayMode coroutine pass across reload polling, job inspection, pass/fail exit codes and two-test result pagination (offset/limit, past-end, invalid args) with retention metadata; 30 assertions | `manou test list/run/job` and `unity_testing_get_job` on batch-gpu worker | `docs/evidence/phase-8/test-cli-smoke.json` |
| Test cancellation: active slow job refuses a second run with its jobId; `clearStuck` force-clears (`cancellationRequested:true`, `nativeRunMayContinue:true`), job `failed`/`Force-cleared by user`; normal recovery test succeeds and worker READY; 10 assertions | `node scripts/headless-test-cancel-smoke.mjs --exe target/release/manou.exe --project .work/phase5-upm-fixture --report .work/test-cancel-smoke.json` | `docs/evidence/phase-8/test-cancel-smoke.json` |
| Advanced diagnostics: profiler stats/memory/analyze and PlayerPrefs string/int/float set-get-delete via the advanced-tool gateway | `manou call unity_profiler_*` / `unity_playerprefs_*` on batch-gpu worker | `docs/evidence/phase-7/advanced-diagnostics-smoke.json` |
| Advanced physics/particles: raycast on a real cube collider, sphere/box overlaps, collision matrix, particle create/info/main/emission/shape/playback | `manou call unity_physics_*` / `unity_particle_*` on batch-gpu worker | `docs/evidence/phase-7/physics-particles-smoke.json` |
| Advanced audio/gravity/layers: AudioSource create + info, global volume/pause set-and-restore, gravity set-and-restore, Default/UI collision ignore-and-restore | `manou call unity_audio_*` / `unity_physics_set_*` on batch-gpu worker | `docs/evidence/phase-7/audio-settings-smoke.json` |
| Advanced terrain: create/info/list, flatten, world height lookup, set-height, raise/lower, 2x2 height region set/get and steepness world-coordinate normalization | `manou call unity_terrain_*` on batch-gpu worker | `docs/evidence/phase-7/terrain-smoke.json` |
| Advanced renderer/LOD + constraints: 3-level cube LODGroup create/info, position/rotation/source-less scale constraint add and multi-constraint info | `manou call unity_lod_*` / `unity_constraint_*` on batch-gpu worker | `docs/evidence/phase-7/lod-constraints-smoke.json` |
| Advanced navigation: static floor/wall NavMesh bake, info, agent + carving Box obstacle add, destination set and clear with readbacks | `manou call unity_navmesh_*` on batch-gpu worker | `docs/evidence/phase-7/navigation-smoke.json` |
| Advanced terrain tools: Perlin noise, smoothing, raw16 heightmap export/import round-trip, resize (resolution-before-size fix), settings baseMapDist/draw flags with restore | `manou call unity_terrain_*` on batch-gpu worker | `docs/evidence/phase-7/terrain-tools-smoke.json` |
| Advanced terrain assets: imported texture → TerrainLayer add/info/paint(opacity)/fill/remove, tree prototype add, manual tree placement/inspection/clear/remove | `manou call unity_terrain_*` / `unity_asset_import` on batch-gpu worker | `docs/evidence/phase-7/terrain-assets-smoke.json` |
| Advanced texture/material: import → texture_info/set_import/reimport/set_sprite/set_normalmap, graphics_texture_info, Standard material_create, material_info, renderer_set_material and renderer_info | `manou call unity_texture_*` / `unity_graphics_*` / `unity_material_*` on batch-gpu worker | `docs/evidence/phase-7/graphics-texture-smoke.json` |
| Advanced sprite atlas: create/info/list, add/remove a Sprite texture, full packing/texture settings update with readback, delete with empty list | `manou call unity_spriteatlas_*` on batch-gpu worker | `docs/evidence/phase-7/spriteatlas-smoke.json` |
| Release packaging: clean paired server/UPM zips plus installer and optional VSIX in manifest/hashes, archive/VSIX contents, extracted plugin route check and extracted CLI with Node absent from PATH (77 assertions with VSIX) | `scripts/package-release.ps1 -IncludeVsCodeExtension` + `scripts/package-release-smoke.ps1 -IncludeVsCodeExtension` | `docs/evidence/phase-9/packaging-smoke.json` |
| CLI build alias: cold auto-start worker, default sibling `ManoBuilds` output, invalid-platform/variant exit codes, Release StandaloneWindows64 player plus Development (Checked) and Debug-managed-code variants to explicit paths, and a missing-scene failure that writes no exe and leaves the worker READY, 33 assertions | `manou build --project ... --platform windows --scene ... [--development] [--managed-code-variant Debug] [--output ...] --json` | `docs/evidence/phase-9/build-cli-smoke.json` |
| Benchmark harness: in-process mock bridge (legacy and 5 ms-poll queue) and warm batch-gpu worker read latency, round medians and aggregate P50/P95/P99/variance/error rate, worker process-tree RSS | `manou bench [--project ...] --json` | `docs/evidence/phase-10/bench-smoke.json` |
| Real-worker benchmark matrix: idle daemon private memory, batch-gpu/batch-cpu cold worker starts, end-to-end CLI reads, 50× valid 1080p preview capture latency, 50 warmed-capture process/private memory growth, expected batch-cpu gpu_required refusal (19 assertions) | `pwsh -File scripts/headless-bench-matrix-smoke.ps1 -ProjectPath <fixture> -ReportPath <report>` | `docs/evidence/phase-10/bench-matrix-smoke.json` |
| MCP stdio protocol baseline: pinned Node oracle vs Rust initialize/ping/tools-list latency and server private/working-set memory; Rust child PATH has no Node; 17 assertions | `node scripts/bench-mcp-protocol.mjs --exe target/release/manou.exe --report <report>` | `docs/evidence/phase-10/bench-node-rust-mcp.json` |
| GUI-only routes in headless mode: scene-view info/camera, Scene View/EditorWindow/Game screenshots, graphics scene capture and Frame Debugger events/details return structured mode_required/gui with safe alternatives; no screenshot files or image payloads; 12 assertions | `node scripts/headless-gui-mode-required-smoke.mjs --exe target/release/manou.exe --project .work/phase5-upm-fixture --report .work/gui-mode-required-smoke.json` | `docs/evidence/phase-7/gui-mode-required-smoke.json` |
| Queue ticket status: real completed ticket queried via unity_queue_ticket_status after reading a ticket ID from the plugin completed-ticket cache through unity_execute_code; Completed response, timings, result; unknown ticket 404 (12 assertions) | `node scripts/headless-queue-ticket-smoke.mjs --exe target/release/manou.exe --project .work/phase5-upm-fixture --report .work/headless-queue-ticket-smoke.json` | `docs/evidence/phase-7/queue-ticket-smoke.json` |
| Additive MCP tools: `mano_doctor` matches native CLI doctor core fields; `mano_benchmark` runs legacy/queue mock and managed-worker suites; tools/list = 80 upstream + 11 additive; invalid benchmark args rejected (25 assertions) | `node scripts/headless-mcp-additive-tools-smoke.mjs --exe target/release/manou.exe --project .work/phase5-upm-fixture --report .work/mcp-additive-tools-smoke.json` | `docs/evidence/phase-10/mcp-additive-tools-smoke.json` |
| MCP stdio malformed-input/fuzz smoke: 17 edge/malformed frames each followed by ping liveness, 200-ping rapid burst, 91-tool list + capabilities after fuzz, no stdout noise (28 assertions) | `node scripts/headless-mcp-fuzz-smoke.mjs --exe target/release/manou.exe --report .work/mcp-fuzz-smoke.json` | `docs/evidence/phase-10/mcp-fuzz-smoke.json` |
| Rust dependency audit: cargo-audit 0.23.0, 212 dependencies, 1,691 RustSec advisories, 0 vulnerabilities/0 warnings | `pwsh -File scripts/run-dependency-audit.ps1 -CargoAuditExe <cargo-audit.exe>` (cargo/rustc on PATH) | `docs/evidence/phase-10/dependency-audit.json` |
| Instance-selection headless limitation: READY managed batch-gpu worker; unity_list_instances returns totalCount 0; unity_select_instance refuses by port/projectName (8 probes, status blocked) | `node scripts/headless-instance-selection-probe.mjs --exe target/release/manou.exe --project .work/phase5-upm-fixture --report .work/instance-selection-headless-probe.json` | `docs/evidence/phase-7/instance-selection-headless-probe.json` |
| Release-gate assessment: blocked (308 verified, 0 implemented_unverified, 0 unverified, 54 blocked: 41 excluded optional Amplify/UMA/VFX + 13 in-scope = Hub install tools 2, GUI-only 9, instance selection 1, internal route 1; read-only + set_install_path Hub fallback verified D-050/D-052) | `docs/RELEASE_GATE.md` + matrix | `docs/evidence/phase-10/release-gate-blocked.json` |
| Installer embedded Unity plugin: project conflict guards, plugin copied to Packages/com.manostudio.unity-mcp, Unity 6000.6.0f1 batch-gpu worker loads it and serves unity_editor_state, upgrade pairing guard, rollback plugin sync, uninstall cleanup (39 assertions) | `pwsh -File scripts/headless-installer-unity-plugin-smoke.ps1 -ReleaseDir <release-dir> -BaseFixture <fixture> -ReportPath <report>` | `docs/evidence/phase-9/installer-unity-plugin-smoke.json` |
| VS Code companion source: project picker/add, hierarchy/inspector/console, scene preview open action, doctor; mocked-host activation and command test | `node editors/vscode/test/run-tests.js` | `docs/evidence/phase-9/vscode-extension-smoke.json` |
| VS Code VSIX: vsce packaging, manifest/content checks, isolated `code --install-extension`/list/uninstall with isolated extensions and user-data dirs | `scripts/package-vscode-extension.ps1` + `scripts/headless-vscode-vsix-smoke.ps1` | `docs/evidence/phase-9/vscode-vsix-smoke.json` |
| Live VS Code extension host: activation, six command registrations, and doctor→CLI invocation (argv-observing fake CLI via isolated settings) in VS Code 1.151.1 with isolated user-data/extensions dirs (10 assertions) | `pwsh -File scripts/headless-vscode-extension-host-smoke.ps1` | `docs/evidence/phase-9/vscode-extension-host-smoke.json` |
| Core routing utilities: editor ping/state, project/queue info, compilation errors, execute-code marker, console log/clear, advanced-tool catalog, project context, agents/instances listing, undo/redo hierarchy readback | `manou call unity_editor_*` / `unity_console_*` / `unity_project_info` etc. on warm batch-gpu worker | `docs/evidence/phase-7/core-routing-smoke.json` |
| Additive Mano tools reconciled from existing evidence: project list/refresh, worker status/switch, resources, daemon status, capabilities matrix summary, compile wait, UI preview and runtime preview/player capture | `docs/evidence/headless/mcp-project-routing-smoke.json`, `mcp-resource-routing-smoke.json`, `phase-6/ui-*`, `phase-6/runtime-preview-smoke.json`, `phase-8/player-capture-helper-smoke.json` | cited evidence files |
| Core extras: EditorPrefs CRUD, built-in memory summary/breakdown/top assets, package-absent memory-snapshot guard, agent log, profiler/debugger enable toggles, mesh metadata, and decoded 128x128 asset/prefab preview PNGs | `manou call unity_editorprefs_*`, `unity_memory_*`, `unity_agent_log`, `unity_profiler_enable`, `unity_debugger_enable`, `unity_graphics_*` on warm batch-gpu worker | `docs/evidence/phase-7/core-extras-smoke.json` |
| Optional packages: package list/info; ProBuilder create/info; Shader Graph status/list/create/info/node types; Input System asset/map/action/binding CRUD basics; MPPM status/info/scenario list; Memory Profiler 1.2.2 snapshot capture to a non-empty .snap file (38 assertions) | `node scripts/headless-optional-packages-smoke.mjs --exe target/release/manou.exe --project .work/optional-upm-fixture --report .work/headless-optional-packages-smoke.json` | `docs/evidence/phase-7/optional-packages-smoke.json` |
| Optional-package fixture preparation (copy imported fixture, add four registry/built-in packages, extended startup budget note) | `scripts/new-optional-packages-fixture.ps1 -BaseFixturePath <fixture> -DestinationPath <dest>` | `scripts/new-optional-packages-fixture.ps1` |
| Slow first-import worker readiness: verification waiting within the startup budget (85 Rust tests, optional fixture worker READY) | `scripts/check.ps1`; worker start with `MANO_WORKER_STARTUP_TIMEOUT_MS=1200000` | `docs/evidence/phase-7/rust-checks-worker-readiness.json` |
| ProBuilder editing: extrude, bevel, subdivide, delete/translate/flip faces, face material, boolean union, combine, probuilderize, center pivot and mesh export with hierarchy/topology/asset checks | `node scripts/headless-probuilder-editing-smoke.mjs --exe target/release/manou.exe --project .work/optional-upm-fixture --report .work/headless-probuilder-editing-smoke.json` | `docs/evidence/phase-7/probuilder-editing-smoke.json` |
| Shader Graph editing + Input composite: blank graph open, subgraph catalog, get/add/remove nodes, connect/disconnect slot tuple, set node property; Input 2DVector WASD composite binding info | `node scripts/headless-shadergraph-editing-smoke.mjs --exe target/release/manou.exe --project .work/optional-upm-fixture --report .work/headless-shadergraph-editing-smoke.json` | `docs/evidence/phase-7/shadergraph-editing-smoke.json` |
| MPPM: info/status, create/activate scenario, player slot listing and activate/deactivate, start/stop with Play Mode entry skipped, virtual-editor instance graph checks | `node scripts/headless-mppm-smoke.mjs --exe target/release/manou.exe --project .work/optional-upm-fixture --report .work/headless-mppm-smoke.json` | `docs/evidence/phase-7/mppm-smoke.json` |
| Terrain details/holes/grid: detail resolution init, prefab prototype add, paint/scatter/clear with detail-layer readback, xBase/yBase/holes region and circle fallback with GetHoles readback, 2x2 grid + neighbor readback | `node scripts/headless-terrain-details-holes-grid-smoke.mjs --exe target/release/manou.exe --project .work/phase5-upm-fixture --report .work/headless-terrain-details-holes-grid-smoke.json` | `docs/evidence/phase-7/terrain-details-holes-grid-smoke.json` |
| Package operations: registry search by qualified id, add Memory Profiler 1.2.2, poll busy/domain reload, package info/list, remove and return to baseline count; missing-manifest remove and nonexistent-package add error paths leave manifest/lockfile byte-identical (16 assertions) | `node scripts/headless-package-operations-smoke.mjs --exe target/release/manou.exe --project .work/package-ops-fixture --report .work/headless-package-operations-smoke.json` | `docs/evidence/phase-8/package-operations-smoke.json` |
| Play Mode/profiler: play/pause-toggle/stop with editor-state transitions, latest-frame profiler data via explicit -1 and omitted frameIndex; Frame Debugger enable + headless no-events observation | `node scripts/headless-playmode-profiler-smoke.mjs --exe target/release/manou.exe --project .work/phase5-upm-fixture --report .work/headless-playmode-profiler-smoke.json` | `docs/evidence/phase-8/playmode-profiler-smoke.json` |
| URP lighting rig: golden-hour directional key and point practical with physical units, environment, probes, volume/tonemapping, lighting settings, URP shadow settings; before/after snapshot + audit with unresolved findings recorded | `scripts/new-urp-lighting-fixture.ps1`; `node scripts/check-lighting-evidence.mjs --evidence-dir docs/evidence/phase-7` | `docs/evidence/phase-7/lighting-smoke.json` + snapshots |
| Remaining core utilities: shader list/properties, advanced-tool gateway, plugin menu execution, PlayerPrefs delete-all, object-reference assignment with readback, decoded 128x128 game capture; headless GUI/Hub/queue limitations recorded | `node scripts/headless-remaining-core-utilities-smoke.mjs --exe target/release/manou.exe --project .work/phase5-upm-fixture --report .work/headless-remaining-core-utilities-smoke.json` | `docs/evidence/phase-7/remaining-core-utilities-smoke.json` |
| Server CLI installer: manifest/hash checks, versioned layout and wrapper, install root with spaces, no-Node wrapper run (version/doctor), synthetic upgrade/rollback, uninstall preserving unrelated files, unowned/tamper guards, manifest-listed/explicit VSIX auto-staging, optional VS Code extension install in an isolated profile and removal on uninstall (58 assertions) | `pwsh -File scripts/headless-installer-smoke.ps1 -ReleaseDir <release-dir> -WorkRoot <work> -ReportPath <report>` | `docs/evidence/phase-9/installer-smoke.json` |
| Built player launched and captured its own composed frame (magenta camera + blue uGUI overlay) via ScreenCapture; required explicit windowed D3D11 run, batchmode wrote black | fixture player harness (`scripts/headless-player-frame-smoke.mjs`; brief player window, no Editor GUI) | `docs/evidence/phase-6/player-frame-smoke.json` |
| Normal CI batch (`-batchmode -nographics -quit`) remains excluded from the managed bridge | direct Unity run | Phase-3 evidence |

The MCP stdio smoke exposed the pinned **80 upstream tools plus eleven additive
Mano tools** (`mano_project`, `mano_worker`, `mano_resources`, `mano_daemon`,
`mano_capabilities`, `mano_compile`, `mano_preview_scene`, `mano_preview_ui`,
`mano_preview_runtime`, `mano_doctor`, `mano_benchmark`) and used `_meta.project`; tools outside the direct
surface were called through
`unity_advanced_tool` exactly as an MCP client would. The server auto-started
the isolated supervisor daemon and managed worker. No GUI process or window was
launched.

## Register a project and use it

Register the project once (project catalog is user-scoped and durable):

```powershell
manou project add --path D:/Projects/MyGame --json
```

### CLI

```powershell
manou worker start --project MyGame --mode batch-gpu --policy warm --json
manou call unity_scene_new --project MyGame --args '{"discardUnsavedChanges":true}' --json
manou call unity_asset_create_prefab --project MyGame --args '{"gameObjectPath":"Cube","savePath":"Assets/Cube.prefab"}' --json
manou compile --project MyGame --json

# EditMode / PlayMode test cases
manou call unity_testing_run_tests --project MyGame --args '{"mode":"EditMode","filter":"MyTests"}' --json
manou call unity_testing_get_job --project MyGame --args '{"jobId":"<jobId>","waitTimeout":60,"includeDetails":true}' --json
```

`manou call --project` acquires a lease, starts the worker if it is not
running, and routes the call to that project. It never guesses a port.

### CLI preview commands

```powershell
manou preview scene --project MyGame --camera MainCamera --size 1920x1080 --json
manou preview ui --project MyGame --prefab Assets/UI/Inventory.prefab --size 1920x1080 --out C:/Previews --json
manou preview ui --project MyGame --scene Assets/Scenes/Menu.unity --size 1280x720 --json
manou preview runtime --project MyGame --size 1280x720 --settle-ms 1000 --json
```

- `preview scene` captures the active worker scene through the native camera
  route; `preview ui` renders prefab or scene UI (uGUI/TMP or UI Toolkit) at one
  or more `--size` viewports and saves one PNG per size; `preview runtime`
  enters Play Mode, captures an offscreen camera frame after `--settle-ms`,
  restores the stopped Play Mode state and saves one PNG.
- Outputs go to `--out <directory>` or the OS temp directory
  `/manou-previews` by default, never into `Assets`. Paths and per-image
  metadata are printed; `--json` returns a single JSON summary.
- UI Toolkit detection and retry behavior match the MCP tool; prefab previews
  require a named active scene (use `unity_scene_open` or save the active scene
  first if it is untitled).
- `manou preview runtime` uses the same Play Mode orchestration and metadata as
  the MCP tool. Project-only `--interactive` is an explicit mode handoff: it
  exits 4 with a structured `mode_required` error and does not enter Play Mode,
  because a headless Editor worker has no Game view for interactive input.
  Interactive input for an explicit windowed player is implemented separately
  through `manou player capture --interactive --inputs ...` (or `--input-file`)
  and MCP `mano_preview_runtime` with `playerExe`, `interactive:true` and
  `inputs`; see the player capture section and
  `docs/evidence/phase-6/player-input-smoke.json`.

### CLI test runner

```powershell
manou test list --project MyGame --mode EditMode --name-filter MyTests --json
manou test run --project MyGame --mode EditMode --filter MyTests --wait --json
manou test job --project MyGame --job-id <jobId> --json
```

- `test list` discovers tests (mode, optional `nameFilter`, `maxResults`);
  `test run` accepts the Unity Test Runner filters (`--filter`, repeatable
  `--category`, `--group`, `--assembly`, `--name`) and optionally waits for a
  terminal job; `test job` inspects a job id or the latest job. All go through
  the advanced-tool gateway with a managed worker lease. A waiting `run`/`job`
  exits 0 only when the job status is `succeeded`; failed jobs exit 1 while
  still printing the job JSON. The job wait loop retries bridge errors and polls
  across PlayMode domain reloads.
- Verified on Windows 11 x64, Unity 6000.6.0f1, test-framework 1.8.0, batch-gpu:
  **30 assertions** covering EditMode/PlayMode discovery, EditMode pass and
  deliberate failure (exit 0/1), PlayMode pass across reload polling, job
  inspection by id and latest-job wait, plus two-result pagination
  (offset 0/1, past-end, invalid limit/offset) and `historyRetention` metadata.
  Evidence: `docs/evidence/phase-8/test-cli-smoke.json`. The smoke requires the
  fixture test scripts/scene generated by the earlier PowerShell test-runner
  smoke.
- Cancellation/clearStuck (`scripts/headless-test-cancel-smoke.mjs`, **10
  assertions**): a temporary 12s yielding EditMode UnityTest was started; a
  second run was refused with "A test run is already in progress" and the
  active jobId; `clearStuck:true` returned success with matching
  `clearedJobId` and `cancellationRequested:true` (cancellationError null,
  `nativeRunMayContinue:true`); the job became `failed` with "Force-cleared by
  user"; a subsequent normal EditMode test succeeded and worker remained READY.
  Evidence: `docs/evidence/phase-8/test-cancel-smoke.json`; decision D-046.
- Pending CLI/test runner coverage: category/assembly/test-name filters,
  retention eviction/expiry, includeFailedOnly, long-running jobs and
  player-build test workflows.

### Native Windows build

```powershell
$env:UNITY_BRIDGE_TIMEOUT = '900000'
manou call unity_build --project MyGame --args-file build.json --json
```

`build.json` supplies `target`, `outputPath` and optionally `scenes`. The tool
is synchronous and cold builds can take a minute or more, so raise
`UNITY_BRIDGE_TIMEOUT`. Verified for StandaloneWindows64 Release: player
executable and `_Data` folder were produced on disk with 0 errors; the fixture's
empty-scene call returned an error and created no executable. The built player
was not launched. Evidence:
`docs/evidence/phase-8/windows-build-smoke.json`.

**Save scenes before tests in batch mode.** Unity Test Framework's scene-save
task calls a modal save dialog when any open scene is dirty; in a headless worker
that dialog can never be answered and would block the worker. The plugin now
detects this in batch mode and `unity_testing_run_tests` returns a structured
`scene_dirty` error with `dirtyScenes` and `safeAlternative` instead of hanging.
Call `unity_scene_save` (or explicitly discard an untitled scene) and re-run the
test job. Verified in
[`test-runner-dirty-scene-guard.json`](evidence/headless/test-runner-dirty-scene-guard.json).

### MCP stdio (`manou mcp serve` + `_meta.project`)

Send the project name in the MCP request's `_meta`:

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "tools/call",
  "params": {
    "name": "unity_gameobject_create",
    "arguments": { "name": "Cube", "primitiveType": "Cube" },
    "_meta": { "project": "MyGame", "agentId": "my-agent" }
  }
}
```

For tools outside the pinned 80-tool direct surface (including
`unity_testing_run_tests` and `unity_testing_get_job`), call
`unity_advanced_tool` with `{ "tool": "<name>", "params": { ... } }` and the
same `_meta.project`.

- `_meta.project` cannot be combined with `_meta.port` or a top-level `port`
  argument; use one routing mode.
- `unity_select_instance` is not used for project-routed calls; the project
  route selects the verified worker lease automatically.
- `unity_list_instances` and `unity_hub_*` remain normal local/host operations.

### Project context resources

`resources/list` and `resources/read` accept the same `_meta.project` routing as
tool calls. Project context Markdown files live in `Assets/MCP/Context/`; each
non-empty category is exposed as `unity-context://<category>`. The server
acquires a supervisor worker lease, reads context through that worker, and
releases the lease per request. Verified without a GUI editor or prior instance
selection using a temporary context file that was listed and read through MCP
and then removed:
[`mcp-resource-routing-smoke.json`](evidence/headless/mcp-resource-routing-smoke.json).

### Native scene preview

`mano_preview_scene` takes its own `project` argument and returns a real MCP
image block (PNG) captured through the native offscreen camera/render-texture
path:

```json
{
  "name": "mano_preview_scene",
  "arguments": { "project": "MyGame", "size": "1280x720", "camera": "" }
}
```

- `size` accepts `WIDTHxHEIGHT`, `720p`, `1080p`, `1440p`, `4k` or `ultrawide`
  (default `1280x720`; native limits apply).
- `camera` is an optional scene object name; omit it or pass empty for
  `Camera.main`.
- The output is one PNG image block plus provenance metadata
  (`manoPreview.kind: "scene-camera-capture"`, `runtimeFrame: false`,
  `approximateOverlay: false`). It is an offscreen camera render, not a runtime
  frame and not an approximation of overlays.
- `approximateOverlay: true` is explicitly rejected in this build.
- Verified on a batch-gpu worker at 720p/1080p/1440p/4K/ultrawide with PNG
  signature/dimension decoding, a solid-green pixel assertion (corner and center
  decoded to RGB [0,255,0]), restored camera state, unchanged saved-scene bytes,
  and 50 warmed 320x180 captures whose worker RSS grew by 50,667,520 bytes
  (below the 96 MiB threshold).
- Batch-cpu (`-nographics`) is verified as a structured failure path: after a
  worker mode switch to batch-cpu, `mano_preview_scene`, raw
  `unity_graphics_game_capture` and both MCP/CLI runtime previews return
  top-level `code: "gpu_required"`, `requiredMode: "batch-gpu"` and a
  safeAlternative, with no image and no hang. Runtime preview additionally
  reports `playModeRequested:true`/`playModeRestored:true`, leaves
  `isPlaying:false`, and the CLI exits 4. Use batch-gpu for captures; the worker
  itself remains responsive in batch-cpu. Evidence:
  `docs/evidence/phase-6/runtime-nogpu-guard.json`.

### Native UI preview

`mano_preview_ui` renders uGUI prefab/scene content or an isolated UI Toolkit
prefab UIDocument and returns one PNG image block per requested viewport size:

```json
{
  "name": "mano_preview_ui",
  "arguments": {
    "project": "MyGame",
    "prefab": "Assets/UI/MyPanel.prefab",
    "sizes": ["320x180", "1280x720"]
  }
}
```

- Supported input: exactly one of a **prefab** asset path or a **scene** asset
  path. A scene that is already open is refused with structured
  `scene_already_open` (the preview opens its own additive copy); non-default
  `state` variants are rejected. Prefab previews require a named active scene:

  an untitled/unsaved active scene returns structured `active_scene_unsaved`
  (save the scene or open a saved scene first).
- Renderer detection is automatic: content with a uGUI Canvas/Graphic uses the
  native uGUI path; content whose only UI is UI Toolkit `UIDocument` content
  triggers the deferred UI Toolkit path. UI Toolkit input is verified for
  prefabs and additive scenes (UXML + native PanelSettings); runtime panel
  interaction beyond editor-time snapshots is not verified yet.
- `sizes` accepts 1..8 entries using `WIDTHxHEIGHT`, `720p`, `1080p`, `1440p`,
  `4k` or `ultrawide`, up to 67,108,864 requested pixels total per call.
- Each returned image has metadata `manoPreview.kind: "ui-prefab-capture"` or
  `"ui-scene-capture"`, `runtimeFrame:false`, `prefab`/`scene`, `requestedSize`
  and `state:"default"`. When ScreenSpaceOverlay canvases are converted for
  camera capture on the copy, the metadata is labeled `approximate:true` with
  `convertedOverlayCanvases` and an approximationReason; this is not an exact
  composed Game View overlay capture.
- The source copy is isolated: ScreenSpaceOverlay canvases on the copy are
  rendered as ScreenSpaceCamera through a preview camera/RenderTexture; the
  source prefab/scene files and current scene are not saved or rewritten, and
  the previous active scene is restored afterward. Legacy Text and TMP
  (LiberationSans SDF) pixels were verified at 1280x720 for prefab and scene
  input. If TMP Essential Resources are absent, the smoke imports the official
  TMP Essential Resources unitypackage through native
  `AssetDatabase.ImportPackage`; TMP is an optional dependency and no TMP
  features are claimed when resources are unavailable.
- UI Toolkit preview uses an isolated PanelSettings copy whose `targetTexture`
  points at a RenderTexture; the editor is driven for 10 update frames before
  reading RGBA pixels. The smoke verifies blue background and yellow Label
  pixels at 320x180 and 640x360 for prefab and additive-scene inputs,
  `ui-toolkit-prefab-capture`/`ui-toolkit-scene-capture` metadata, restored
  active scenes and unchanged prefab/scene/UXML/PanelSettings hashes. Runtime
  panel interaction is unverified; custom TMP configurations and non-default
  presenter states also remain Phase-6 work.
- Preview caching/cleanup beyond per-call destruction and interactive runtime
  player preview remain Phase-6 work.

### Runtime preview (`mano_preview_runtime`)

Call with `_meta.project` and arguments `project`, optional `size`,
`camera`, `settleMs` and `action` (only omitted/`capture` is implemented).
The tool reads `unity_editor_state`, enters Play Mode through
`unity_play_mode`, waits for the runtime script and `settleMs`, captures an
offscreen camera frame through `unity_graphics_game_capture`, then stops Play
Mode and verifies `isPlaying:false` before returning the image. It labels the
frame `runtimeFrame:true` and `composedGameView:false`; this is a camera render
during Play Mode, not a composed Game View or interactive player frame.
`interactive:true` returns structured `mode_required`/`interactive_player`
without entering Play Mode. The 34-assertion smoke uses a generated runtime
`Start()` ticker to change the camera from edit-time black to Play Mode magenta
and verifies the captured pixels, metadata, stopped worker state and unchanged
scene bytes for both MCP and `manou preview runtime`; it also verifies the CLI
`--interactive` exit-4 handoff. It additionally verifies (a) pre-existing Play
Mode is left running and labeled `preExistingPlayMode:true`, and (b) a
missing-camera capture error still stops Play Mode that the tool entered.
Batch-cpu returns structured `gpu_required` with `playModeRestored:true`
(`docs/evidence/phase-6/runtime-nogpu-guard.json`). Evidence:
`docs/evidence/phase-6/runtime-preview-smoke.json`.
- The same tool has an explicit **player mode** selected by `playerExe` (plus
  optional `playerFrames`/`playerTimeoutMs`). The MCP server launches the
  helper-built player host-side in windowed D3D11 mode, waits for its PNG and
  exit, and returns an image block with `manoPreview.kind:"player-frame-capture"`,
  `runtimeFrame:true`, `playerFrame:true`, `composedGameView:true`,
  `interactive:false`, `project`, `player`, `requestedSize`, `capturedSize`,
  `playerFrames`, `playerTimeoutMs`, `playerExitCode` and `helper`. A project is
  optional in this mode and no project worker lease is used. The player must be
  rebuilt with the Mano Unity package runtime helper; verify with
  `mano_preview_runtime` + `playerExe` and 320x180 requested size (captured size
  can differ if the window/driver changes resolution). This path is distinct from
  the offscreen editor camera mode and must not mix metadata. Evidence: the same
  shipped-helper smoke includes an MCP playerExe call with 320x1080 magenta/blue
  pixels (`docs/evidence/phase-8/player-capture-helper-smoke.json`).
- Composed-frame probe: ScreenCapture via upstream `unity_screenshot_game`
  returned its scheduling message in the batch Play Mode worker but produced no
  file after 3 seconds. A built player confirmed the separate explicit-player
  path: `-batchmode -force-d3d11` wrote only black pixels, while the short-lived
  windowed player with `-force-d3d11` wrote a real composed 320x1080 frame
  (magenta camera background plus blue UI overlay) and auto-quit. No Unity
  Editor GUI was opened. The player path is now productized: the Unity package
  ships a runtime capture helper (`Runtime/ManoPlayerCapture.cs`, assembly
  `Mano.UnityMcp.Runtime`), and `manou player capture` launches a helper-built
  player, waits for the captured PNG, and verifies the player exit. Verified with
  a scene authored in the Editor and a built player: **17 assertions** across
  the CLI and MCP player modes, image 320x1080, corner `[255,0,255]`, center
  `[0,0,255]`. `mano_preview_runtime` without `playerExe` still returns an
  offscreen camera render and does not claim composed frames; with `playerExe`
  it returns the composed player frame and labels it `composedGameView:true`.
  Evidence: `docs/evidence/phase-6/screencapture-batch-probe.json`,
  `docs/evidence/phase-6/player-frame-smoke.json`, and
  `docs/evidence/phase-8/player-capture-helper-smoke.json`.

### Explicit player capture (`manou player capture`)

```powershell
manou player capture --exe Build/MyGame.exe --out ./captures --width 1280 --height 720 --frames 2 --json
```

- The Unity package now ships an optional runtime helper
  (`Runtime/ManoPlayerCapture.cs`, assembly `Mano.UnityMcp.Runtime`). It is
  dormant unless the player is launched with `-manoCapturePath`; it waits
  `-manoCaptureFrames`, captures the composed frame with `ScreenCapture`, writes
  PNG, logs `[mano-runtime-capture] ...`, and asks the player to quit (exit 0 on
  success, 1 on failure). Player builds must be rebuilt after the package
  update so the helper assembly is present.
- `manou player capture` launches the player explicitly in windowed Direct3D 11
  mode with a short-lived player window (never a Unity Editor window), waits
  for its exit and the captured PNG, decodes PNG dimensions, and prints the
  output path/metadata. It does not use the Unity worker/supervisor or the
  project lease. Reset/hidden/stale capture files are removed by the helper and
  the CLI. A player without the helper (or an incompatible build) times out and
  is stopped by the CLI; the error includes the player log tail.
- Interactive capture (`--interactive` with `--inputs` JSON or `--input-file`):
  the helper is launched with `-manoCaptureTrigger`/`-manoCaptureReady`, signals
  readiness after initial frames, and waits for the trigger. The host focuses
  the player window, sends the validated key/wait script as real Windows
  keyboard events (focus retry uses minimize/restore when SetForegroundWindow is
  denied), waits `--input-settle-ms` (default 150), then writes the trigger so
  the helper captures one composed frame and exits. Supported keys: A-Z, 0-9,
  Space, Enter, Escape, Tab, Backspace, Shift, Control, Alt, F1-F12, arrows;
  only Space keydown is verified end-to-end (other mappings and extended-key
  flags have unit tests). Steps are `press`, `down`, `up` (max 64; hold 0-10000
  ms default 80) and `wait` (0-10000 ms). MCP `mano_preview_runtime` takes the
  same `inputs` array
  plus `interactive:true` and `inputSettleMs`. Missing inputs are rejected in
  both CLI and MCP. Requires an unlocked interactive desktop and a player built
  with the current runtime helper. No mouse/text/continuous-session control and
  no multiple captures per launch.
- Verified on Windows 11 x64, Unity 6000.6.0f1: `scripts/headless-player-input-smoke.mjs`
  built a responder player where a real Space keydown changed the camera from
  magenta to green `(0,255,0)` and wrote `SPACE_KEYDOWN`; baseline stayed
  magenta. Both CLI and MCP paths returned the green composed PNG with
  interactive metadata, the uGUI center stayed blue, and missing-input requests
  were rejected. **24 assertions passed**; evidence
  `docs/evidence/phase-6/player-input-smoke.json`, decision D-047.
- The same helper-built player can be captured through MCP
  `mano_preview_runtime` with `playerExe` (optionally `playerFrames` and
  `playerTimeoutMs`); it returns a PNG image block and
  `composedGameView:true`/`playerFrame:true` metadata. The MCP smoke in
  `scripts/headless-player-capture-smoke.mjs` verifies both the CLI and MCP
  paths (17 assertions total).
- Verified on Windows 11 x64, Unity 6000.6.0f1, StandaloneWindows64 Release:
  17 assertions across CLI and MCP player capture, 320x1080 image, magenta
  camera corner and blue uGUI overlay center, exit code 0, no lingering player
  window. Evidence:
  `docs/evidence/phase-8/player-capture-helper-smoke.json`. Only D3D11/windowed
  mode is verified; batchmode player capture produced black pixels.

## Live Editor views (explicit GUI handoff)

Headless remains the default. When a real Unity view is required, opt in
explicitly:

```powershell
manou view open --project MyGame --view game --json
manou view open --project MyGame --view simulator --json
```

MCP clients can call `mano_view` with `{"project":"MyGame","view":"game"}` (or
`"simulator"`). The `project` argument can also come from `_meta.project` or
`MANO_DEFAULT_PROJECT`.

- If an interactive Unity Editor is already live for the project, it is reused
  (clone instances are deprioritized). If its fresh registry entry shows it is
  still starting, the command waits instead of opening a second Editor.
- If only a managed batch worker exists, its `worker.stop` handoff must succeed
  safely first; active leases, Play Mode, compiler activity, dirty scenes and
  unresponsive workers are refused, never force-killed. After an idle worker
  stops, the Unity Editor GUI is launched with `-projectPath` and `-logFile`.
- The Editor's PlayModeView is switched and read back with
  `UnityEditor.PlayModeWindow.SetViewType`/`GetViewType` on Unity 2022.2+.
  Plugin 2.43.0 exposes this as the native `editor/set-play-mode-view` route;
  the server prefers it and falls back to the equivalent `unity_execute_code`
  snippet for plugin 2.42.0. Older Editors without the public API use the
  `Window/General/Game` and `Window/General/Device Simulator` menus and report
  that verification is menu-only. The result reports `switchMethod`.
- The Unity Editor GUI window is brought forward on Windows; a foreground-lock
  refusal is reported in `focus.warning` without undoing the view switch.
- The Editor stays open, and the batch worker stays stopped. This is a GUI
  handoff, not a headless operation, and uses more memory than a batch worker.

The Editor launch uses a non-inheriting Windows process creation so the
long-lived Editor does not keep a caller's stdout/MCP pipe open. A modal Unity
dialog (for example package errors) blocks bridge responses; the command then
times out with the Editor log path and tail instead of dismissing the dialog.

The two targets are the Editor GameView and Device Simulator view. A
standalone player window is not part of this command. See
[docs/view-window.md](view-window.md) and
[docs/evidence/phase-11/view-window-smoke.json](evidence/phase-11/view-window-smoke.json).

## Limitations and explicit mode gaps

- One upstream route is visual-only and cannot run headless:
  `unity_selection_focus_scene_view` (SceneView camera framing) returns a
  structured `mode_required` result with `requiredMode: "gui"`, a reason and a
  safe alternative. It is marked **blocked** in the capability matrix for full
  upstream GUI parity and is not needed for scene/prefab/test workflows.
- The additive Mano tools are exposed in MCP `tools/list`:
  `mano_project` (catalog add/list/remove/refresh), `mano_worker`
  (start/stop/status/restart/switch), `mano_resources` (worker/daemon process
  trees and memory), `mano_daemon` (status/start/stop), `mano_capabilities`
  (embedded matrix summary/blocked entries), `mano_compile` (compile wait +
  diagnostics), `mano_preview_scene` (native offscreen camera PNG),
  `mano_preview_ui` (isolated uGUI prefab/scene and UI Toolkit prefab/scene PNG
  per requested viewport size), `mano_preview_runtime` (managed Play Mode
  offscreen camera capture, explicit windowed-player composed-frame capture,
  and interactive windowed-player keyboard input via `playerExe`+`interactive`+`inputs`),
  `mano_doctor` (native doctor JSON) and `mano_benchmark` (native mock/worker
  benchmark harness). Project-only interactive Editor Play Mode remains
  mode_required. Worker `drain`, daemon `reload`, `mano_compile`
  baseline comparison, non-default UI states and non-capture runtime actions
  return explicit not-implemented errors rather than being silently inert.
- Scene preview covers only native camera capture (`mano_preview_scene`):
  verified at 720p, 1080p, 1440p, 4K and ultrawide in batch-gpu with PNG
  signature/dimension decoding, pixel-color assertion, camera state restoration,
  unchanged saved scene bytes and 50 warmed captures with bounded RSS growth;
  batch-cpu returns structured `gpu_required`.
- UI preview covers uGUI **prefab and additive scene input**
  (`mano_preview_ui`): verified at 320x180 and 1280x720 with decoded
  swatch/background/legacy Text pixels, per-size metadata, scene-already-open
  rejection and unchanged source hashes. TMP label rendering with imported TMP
  Essential Resources and UI Toolkit prefab+scene rendering via native
  `PanelSettings.targetTexture` are verified; runtime panel interaction, custom
  TMP configurations, non-default state variants and runtime interactive
  frames/caching remain Phase-6 work. `approximateOverlay:true` is rejected,
  never faked.
- Runtime preview (`mano_preview_runtime`) is verified for the non-interactive
  capture action: the smoke starts Play Mode on the managed worker, a runtime
  `Start()` ticker changes the camera background from edit-time black to
  magenta, the tool captures an offscreen `Camera.Render` frame at 320x180,
  stops Play Mode, verifies the worker returns to `isPlaying:false`, keeps the
  scene hash unchanged and reports `runtimeFrame:true`, `composedGameView:false`
  and `stateRestored:true`. `interactive:true` returns structured
  `mode_required`/`interactive_player` without entering Play Mode. This is not
  a composed Game View or engine-presented frame and is not an interactive
  player; input-driven runtime control remains pending. Actual composed player
  frames are demonstrated separately by the explicit windowed player harness,
  not by this MCP capture path.
- PlayMode coverage here is a coroutine smoke test plus the fake-script runtime
  capture above; a built player launch and composed-frame test harness are now
  verified (Phase 8), while long-running interaction, input-driven runtime and
  productized player workflows remain Phase-8 work.
- The worker runs on the configured Unity installation. No other editor
  instance or project is modified or killed.
