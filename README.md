# Mano Unity MCP

**Native-first Unity development MCP server and CLI for Mano Studio.**
**Powered by AnkleBreaker MCP** · derivative of
[AnkleBreaker Unity MCP](https://github.com/AnkleBreaker-Studio/unity-mcp-server), pinned at
v2.36.0 (`a669788cd367de7f0b7bfd657a66807a9156628a`) with plugin baseline v2.41.5
(`44f072f8f27042ce4f1d6642d8db7e5b11762247`).

> Implementation status is tracked honestly in [`docs/PROGRESS.md`](docs/PROGRESS.md)
> and [`manifests/capability-matrix.json`](manifests/capability-matrix.json).
> Mock/contract tests are not counted as native Unity verification.
> **Current release gate: BLOCKED (not passed)** — see
> [`docs/RELEASE_GATE.md`](docs/RELEASE_GATE.md) and the complete
> [`docs/FINAL_REPORT.md`](docs/FINAL_REPORT.md). No stable full-parity release
> claim or release tag has been created.
> User scope decision (2026-12-24): Amplify/UMA/VFX optional packages are
> excluded from the current scope (41 entries, still unverified/not promoted);
> 13 entries remain in-scope blocked. Unity Hub 4.0.4 is installed but its
> legacy CLI contract is unsupported (the standalone Unity CLI v1.0.1 is
> installed at `C:\Users\YY\AppData\Local\Unity\bin\unity.exe`). Read-only Hub
> list/release/get-path and set_install_path now fall back to that vendor CLI
> (D-050/D-052, verified); Hub editor/module install tools remain blocked.
>
> **Headless goal:** no interactive Unity Editor window is required for scene or
> prefab editing, or for EditMode/PlayMode test cases. A managed Unity batch
> worker provides native Unity APIs under the hood. See
> [`docs/HEADLESS.md`](docs/HEADLESS.md).

## What this repository contains

- **`manou`** — one native Windows executable (Rust) that serves MCP over stdio and
  provides a JSON-friendly CLI. It does **not** spawn Node.js or require npm at runtime.
- **Native tool executor** — the upstream 349 tool contracts (347 operations + 2
  gateways), 80 individually exposed upstream MCP tools plus 12 additive Mano
  tools (92 total, including `mano_doctor`, `mano_benchmark` and the opt-in GUI
  `mano_view`), 343 plugin routes (338 upstream + 5 additive Mano routes) and the advanced-tool
  discovery/dispatch rules are embedded from deterministic manifests.
  Differential contract checks currently match the pinned Node server for **349/349
  tools and 36/36 focused cases**; see `docs/evidence/phase-2/differential-report.json`.
- **Exact queue transport** — local HTTP bridge with protocol-2 negotiation,
  `submit-once` retry safety, session-scoped polling, legacy fallback, unknown-outcome
  reporting, response budgets and cancellation.
- **Discovery & context** — registry + port-scan multi-instance discovery, fail-closed
  agent selection, project-context auto-injection and `unity-context://` resources.
- **`oracle/node/`** — the pinned upstream Node server, kept as a developer-only
  differential oracle. Production code never executes it, and the release binary has
  no Node dependency.
- **`manifests/`** — generated parity inventory: tool schemas/descriptions/hashes,
  route registry, dynamic-route reconciliation, Mano-specific reserved tools and the
  capability matrix. Regenerate with:
  `cd oracle/node && node scripts/generate-baseline-manifests.mjs`.

## Current phase status

| Phase | State | Notes |
|---|---|---|
| 0 — Fork/baseline/license | PASS | Pinned clones, manifests, NOTICE, Node + native baseline suites |
| 1 — Rust foundations/protocol | PASS | Workspace, rmcp stdio, CLI, mock bridge, budgets, cancellation |
| 2 — Full native parity server | contract pass; GUI smoke pending | 349/349 tools + 36/36 focused cases match pinned Node oracle; native parity is tracked per tool in the capability matrix (115 authoring tools in Phase 5 + scene preview in Phase 6 native-verified, remaining tools unverified) |
| 3 — Batch Unity worker | PASS (batch scope) | Manifest+nonce authenticated `batch-gpu` worker; 10 cold launches, 401/403 checks, scene create/save/reopen; `batch-cpu` worker and graphics-null capture guard verified in Phase 6; GUI regression pending |
| 4 — Shared supervisor | PASS (CLI + additive MCP tools) | Named-pipe daemon, leases, max-1 worker, idle exit, safe stop, crash restart, memory tree; `_meta.project` routing and twelve additive `mano_*` tools exposed through MCP (including `mano_doctor` and `mano_benchmark`); full action-error matrix partial |
| 5 — Authoring parity | PASS (headless scope) | 116/116 authoring tools exercised; matrix **115 verified** (batch-gpu) + **1 blocked** (GUI-only visual SceneView focus, returns structured `mode_required` + safe alternative); headless EditMode/PlayMode tests verified; full upstream GUI parity remains a separate caveat |
| 6 — Native preview | IN_PROGRESS | `mano_preview_scene` verified at five sizes with decoded pixels, color/RSS bounds and batch-cpu `gpu_required`; `mano_preview_ui` verified for isolated uGUI prefab **and scene input**, TMP LiberationSans SDF and **UI Toolkit prefab+scene UIDocument** (UXML + PanelSettings.targetTexture), with approximate labels, guards and unchanged source hashes; `mano_preview_runtime` and `manou preview runtime` capture an offscreen Play Mode camera frame and restore stopped Play Mode; the shipped Mano runtime capture helper + `manou player capture` / MCP `mano_preview_runtime` with `playerExe` produce a real composed player frame from a windowed D3D11 player (magenta camera plus blue uGUI overlay; `composedGameView:true`); the tool's default path remains an offscreen Play Mode camera capture; interactive windowed-player keyboard input is now verified (`playerExe` + `interactive:true` + `inputs`, real Windows keyboard events, 24 assertions across CLI+MCP; Editor Play Mode interactive remains mode_required); UI Toolkit runtime interaction, caching and URP/HDRP matrices pending |
| 7 — Advanced parity | IN_PROGRESS | Profiler/PlayerPrefs and latest-frame profiler data, physics/particles, audio/globals, URP lighting (golden-hour key/practical rig, physical units, environment, probes, volumes and before/after audit), terrain sculpting/tools/layers/trees, LOD/constraints, navigation, texture/material, sprite-atlas and core bridge/routing utilities, EditorPrefs CRUD, built-in memory summaries/top assets, Memory Profiler package snapshot capture, agent logs, profiler/Frame Debugger toggles, mesh metadata, decoded asset/prefab previews, ProBuilder (14/14), Shader Graph (14/14), Input System (8/8), MPPM (10/10), terrain details/holes/grid (7/7), package-manager operations (5/5), shader inventory/property inspection, advanced-tool gateway, execute-menu-item, object-reference assignment, PlayerPrefs delete-all, queue ticket status and decoded game capture verified; 172 advanced tools plus 8 additive Mano management tools promoted; current overall matrix `verified` 308, `implemented_unverified` 0, `unverified` 0, `blocked` 54. Scope breakdown: **41 optional-package entries excluded from current scope** by user decision (Amplify 23, UMA 16, VFX Graph 2) and **13 in-scope blocked** (Unity Hub editor/module install 2 — read-only list/release/get-path plus set_install_path verified via standalone Unity CLI fallback D-050/D-052; nine GUI-only routes user-accepted blocked; interactive instance selection 1; internal `_meta/routes` 1) — see [docs/RELEASE_GATE.md](docs/RELEASE_GATE.md) |
| 8 — Execution parity | IN_PROGRESS | `unity_build` StandaloneWindows64 Release, Development and Debug managed-code variants verified with 0 errors plus a missing-scene failure path that left the worker READY (build CLI smoke, 33 assertions); shipped runtime helper + `manou player capture` capture a built player's composed frame; `manou test list/run/job` drives EditMode/PlayMode discovery, runs, failure exit codes, job inspection, result-page pagination (30 assertions) and cancellation/clearStuck with recovery (10 assertions); package search/add/remove verified with domain-reload polling plus missing-package remove and nonexistent-add failure paths leaving manifest/lockfile unchanged (16 assertions); Play Mode play/pause/stop + latest-frame profiler readback verified (25 assertions); other build targets, forced build abort/cache, package conflicts/downgrades/offline paths, multiplayer pending; long-running PlayMode job (15s, sustained Running polling) verified in D-056 (10 assertions; manual Play Mode step control remains GUI/editor-only and was not run headless); test filters by assembly/category/full-test-name verified (D-053, 13 assertions), as is the group/class alias; test retention cleanup (expiry/128-job/32-MiB eviction) verified with synthetic jobs (D-054, 12 assertions; real-time wait/editor-restart persistence not exercised) |
| 9 — Workbench | IN_PROGRESS | `manou preview scene/ui/runtime`, `manou player capture`, `manou test list/run/job`, `manou build` and `manou bench` are implemented; release packaging creates server/CLI + UPM zips plus the installer and optional VSIX in the paired manifest/SHA256SUMS, with a Node-free extracted-CLI run (77 assertions when VSIX is included); the optional lightweight VS Code companion (project picker, hierarchy, inspector, console, preview, doctor) passes a 23-assertion mocked-host command smoke and packages as a VSIX; isolated VS Code CLI install/list/uninstall passes 21 assertions; a server CLI installer passes 58 assertions (versioned install/upgrade/rollback/uninstall, manifest hash and unowned-directory guards, install root with spaces, clean run with Node/npm removed from PATH, manifest-listed plugin/VSIX payload staging, optional VS Code extension install into an isolated profile and removal on uninstall); a separate embedded-Unity-plugin smoke passes 39 assertions (manifest/lock conflict guard, embedded plugin under Packages, Unity worker READY/plugin 2.42.0/editor-state, upgrade pairing guard, rollback plugin sync, uninstall removal); a live VS Code 1.151.1 extension-host smoke passes 10 assertions (extension activated, all six commands registered, doctor invokes its CLI via isolated user-data settings); interactive windowed-player keyboard input is verified through CLI and MCP (24 assertions: real Space keydown changes the camera to green and writes a marker, baseline stays magenta, invalid inputs rejected); final parity/release gates pending |
| 10 — Release gate | IN_PROGRESS | Initial native `manou bench` harness verified (41 assertions): mock bridge legacy/queue 5 ms-poll latency and warm batch-gpu worker read latency with P50/P95/P99, per-round variance, errors, worker process-tree RSS; a 19-assertion real-worker matrix adds idle daemon private memory (2.68 MiB), batch-gpu/batch-cpu cold worker starts (14.4 s/12.7 s), 50-sample CLI read and 1080p preview latencies, and 50 warmed 1080p capture memory (process count/RSS flat after warm-up; private +160.5 MiB mostly by capture 10); a 17-assertion MCP stdio protocol baseline compares the pinned Node oracle with Rust (new-process initialize P95 47.2 vs 531.2 ms, warm ping P95 0.215 vs 0.372 ms, warm tools/list P95 1.618 vs 1.614 ms with 91 vs 80 tools, server private memory after initialize 4.641 vs 50.238 MiB); a 25-assertion additive-tool MCP smoke verifies the current 80+11=91 tool list, `mano_doctor` parity with the native CLI doctor, and `mano_benchmark` mock + worker suites (legacy/queue 2 samples/0 errors; worker `unity_editor_state`/`unity_scene_info` 0 errors, 17 processes before/after); a 28-assertion malformed-input MCP stdio fuzz smoke passed (17 malformed/edge frames each followed by a liveness probe, a 200-request rapid ping burst, 91 tools and `mano_capabilities` still served, no non-JSON stdout); cargo-audit 0.23.0 reported 0 vulnerabilities and 0 warnings across 212 Rust workspace dependencies against the 1,691-advisory RustSec snapshot (Rust workspace only); release gate **BLOCKED** (54 blocked entries = 41 excluded optional + 13 in-scope, plus remaining benchmark/regression gaps; Hub fallback read-only + set_install_path verified in D-050/D-052; see [docs/RELEASE_GATE.md](docs/RELEASE_GATE.md)); full Node mock-bridge/tool-call baseline, GUI mode, batch-vs-GUI RAM comparison and fuller memory/queue separation pending |
| D-057 — Live Editor views (post-gate) | PASS (explicit GUI opt-in) | `manou view open --project <name> --view game\|simulator` and additive MCP `mano_view` (92-tool surface, 12 additive) reuse a live Editor or safely stop an idle batch worker and launch the Unity Editor GUI, switch and verify GameView/Simulator, and bring the window forward on Windows. Verified on Windows 11 x64 / Unity 6000.6.0f1; full `scripts/check.ps1` passes with 96 tests; no standalone player window and no release package rebuilt |

## Build (developer)

Requirements:

- Rust **1.95.0** (pinned in `rust-toolchain.toml`), Cargo.
- A working Windows linker. This workspace was developed on a host without the MSVC
  linker, so the verified local build uses the **GNU Rust toolchain
  `1.95.0-x86_64-pc-windows-gnu`** plus MinGW-w64 binutils/GCC. `scripts/rust-env.ps1`
  selects the toolchain and finds WinLibs (installed with
  `winget install BrechtSanders.WinLibs.POSIX.UCRT`) or another MinGW-w64 location.
  On a host with Visual Studio Build Tools you may use the standard MSVC toolchain
  once verified there.

One-command verification (fmt, Clippy `-D warnings`, all tests, release build):

```powershell
./scripts/check.ps1
```

Without the helper, select the GNU toolchain and put MinGW-w64's `bin` first on
`PATH`, then run:

```powershell
$env:RUSTUP_TOOLCHAIN = '1.95.0-x86_64-pc-windows-gnu'
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --all-features -- -D warnings
cargo test --workspace --all-features
cargo build --workspace --release
```

Artifacts: `target/release/manou.exe` (plus the workspace libraries).

The Node oracle is only needed for compatibility work:

```powershell
cd oracle/node
npm ci
npm test
```

## Connect an MCP client

```json
{
  "mcpServers": {
    "mano-unity": {
      "command": "D:/ManoUnityMCP/mano-unity-mcp-server/target/release/manou.exe",
      "args": ["mcp", "serve"]
    }
  }
}
```

Add `UNITY_MCP_COMPACT_TOOLS=1` to the server environment for the compact tool listing.
Set `UNITY_MCP_PRETTY_JSON=1` for human-readable tool JSON.
Set `MANO_DEFAULT_PROJECT=<registered project>` to route calls that omit `_meta.project` (and any port) automatically: the project's open interactive Unity Editor is used when one is live, otherwise a managed headless batch worker is started through the supervisor. Register the project once with `manou project add --path <path>`. Automatic context injection
is prefixed `PROJECT CONTEXT` and never counts as a tool error.

## CLI quick reference

```text
manou mcp serve
manou tools list --json
manou tools list --all --json
manou tools describe unity_scene_open --json
manou call unity_editor_state --port 7890 --json
manou call unity_scene_open --args-file open.json --json
manou project add --path D:/Projects/MyGame --json
manou project list --json
manou project remove MyGame
manou daemon start --json
manou daemon status --json
manou daemon stop --json
manou worker start --project MyGame --mode batch-gpu --policy warm --json
manou worker status --json
manou call unity_editor_state --project MyGame --json
manou compile --project MyGame --json
manou preview scene --project MyGame --camera MainCamera --size 1920x1080 --json
manou preview ui --project MyGame --prefab Assets/UI/Inventory.prefab --size 1920x1080 --json
manou preview ui --project MyGame --scene Assets/Scenes/Menu.unity --size 1280x720 --json
manou preview runtime --project MyGame --size 1280x720 --settle-ms 1000 --json
manou view open --project MyGame --view game --json
manou view open --project MyGame --view simulator --json
manou player capture --exe Build/MyGame.exe --out ./captures --json
manou player capture --exe Build/MyGame.exe --interactive --inputs '[{"type":"key","key":"Space","action":"press"},{"type":"wait","ms":250}]' --json
manou test list --project MyGame --mode EditMode --json
manou test run --project MyGame --mode EditMode --filter MyTests --wait --json
manou test job --project MyGame --job-id <jobId> --json
manou build --project MyGame --platform windows --json
manou bench --json
manou bench --project MyGame --json
$env:UNITY_BRIDGE_TIMEOUT='900000'; manou call unity_build --project MyGame --args-file build.json --json
manou worker stop --project MyGame --json
manou doctor --json
manou credits
```

- JSON-mode stdout is JSON only. Diagnostics and logs go to stderr (daemon logs go to
  its own file); stdout is reserved for JSON-RPC in `mcp serve`.
- `manou preview` saves PNGs (never into `Assets` by default) under
  `--out <directory>` or the OS temp directory `/manou-previews`, and prints the
  saved paths (plus metadata with `--json`). UI previews auto-detect uGUI/TMP
  vs UI Toolkit. Prefab previews require a named active scene; open or save a
  scene first with `unity_scene_open`/`unity_scene_save` if the worker is on an
  untitled scene. `manou preview runtime` and MCP `mano_preview_runtime` enter
Play Mode on the managed worker and save an offscreen camera frame; this is not
a composed Game View or interactive player. For that Editor Play Mode path,
`--interactive`/`interactive:true` without `playerExe` returns an explicit
mode handoff and never launches a GUI. Interactive input is supported for the
explicit windowed player through `manou player capture --interactive --inputs
'[{"type":"key","key":"Space","action":"press"}]'` (or `--input-file`) and MCP
`mano_preview_runtime` with `playerExe`, `interactive:true` and `inputs`.
- `manou view open --project <name> --view game|simulator` (MCP `mano_view`)
  is the explicit interactive-Editor visual handoff: it reuses a live Editor
  for the project, or safely stops an idle managed batch worker and launches
  the Unity Editor GUI, then switches and verifies GameView or the Device
  Simulator view and brings the Editor forward. The Editor remains open. It
  prefers the plugin 2.43.0 native `editor/set-play-mode-view` route and falls
  back to `unity_execute_code` on plugin 2.42.0; the result reports
  `switchMethod`. See
  [docs/view-window.md](docs/view-window.md) for behavior, limits and evidence.
- `manou player capture --exe <player.exe> [--out <dir>] [--width W --height H]
  [--frames N] [--timeout-ms MS] --json` launches a built player in an explicit
  windowed Direct3D 11 session, lets the Mano runtime capture helper take a
  composed frame, waits for the player to auto-exit, and saves the PNG. The
  player must have been built after adding the Mano Unity package (its runtime
  helper assembly is `Mano.UnityMcp.Runtime`). This opens a short-lived player
  window, never a Unity Editor window. Batchmode player capture wrote only black
  pixels in the verified environment; it is not used by this command. MCP
  clients can get the same helper-built player frame through
  `mano_preview_runtime` with `playerExe` (and optional `playerFrames` /
  `playerTimeoutMs`); the returned metadata is `kind:"player-frame-capture"`,
  `composedGameView:true`, `playerFrame:true`.
  With `--interactive` (or `--input-file`) the player must use the current
  runtime helper with `-manoCaptureTrigger`/`-manoCaptureReady`: after the helper
  signals readiness, the host focuses the player window, sends the requested
  key/wait steps as real Windows keyboard events (`A-Z`, `0-9`, Space, Enter,
  Escape, Tab, Backspace, Shift, Control, Alt, F1-F12, arrows), waits
  `--input-settle-ms` (default 150), then triggers one composed-frame capture.
  MCP `mano_preview_runtime` exposes the same `interactive:true` + `inputs`
  array. This is scripted keyboard input, not mouse/text/continuous manual
  control, and requires an unlocked interactive desktop that can focus the
  player window. Evidence: `docs/evidence/phase-6/player-input-smoke.json`
  (24 assertions: baseline magenta, Space changes camera to green and writes a
  marker in both CLI and MCP paths, invalid inputs rejected).
- `manou test list|run|job` wraps the advanced Unity Test Runner tools through
  the supervised worker. `list` supports `--mode` and `--name-filter`; `run`
  accepts `--filter`, repeatable `--category`/`--group`/`--assembly`/`--name`
  and `--wait`; `job` inspects a `--job-id` or the latest job. A `--wait` run
  exits 0 on `succeeded` and 1 on a failed/cancelled/timed-out job while still
  printing the job JSON.
- `manou build` is the ergonomic `unity_build` alias. It accepts `--platform`
  (`windows`, `macos`, `linux`, `android`, `ios`, `webgl` or a raw Unity
  BuildTarget), repeatable `--scene`, `--output`, `--development`,
  `--managed-code-variant` and `--timeout-ms` (default 30 minutes, applied to
  both the bridge and queue-poll budgets). With no `--output` it writes under
  the project's sibling `ManoBuilds/<project>/<BuildTarget>/` directory; a
  relative `--output` resolves against the project. It auto-starts/acquires a
  managed worker and exits 0 only when the tool reports `Succeeded`; invalid
  platform/variant values exit 2. Canonical Windows catalog paths have their
  `\\?\` prefix stripped before Unity sees the output path.
- `manou bench` runs the initial native benchmark harness. Without `--project`
  it benchmarks the legacy and 5 ms-poll mock-bridge paths; with `--project` it
  also benchmarks warm batch-gpu worker reads (`unity_editor_state`,
  `unity_scene_info`) and reports acquisition time plus worker process-tree
  RSS. `--rounds` (default 5), `--samples` (10/round) and `--warmup` (1 round)
  control sampling; `--json` emits a machine-readable report with per-round and
  aggregate median/P95/P99, variance, error counts and limitations. See
  `docs/BENCHMARK.md`; the full Phase 10 methodology (Node comparison, GUI and
  batch-cpu modes, private/GPU memory, capture growth) is not complete.
- `unity_build` is synchronous and can exceed the default bridge timeout; set
  `UNITY_BRIDGE_TIMEOUT=900000` (or higher) for cold builds. Verified for
  StandaloneWindows64 Release through `manou call unity_build`; built player
  artifacts are written outside `Assets` under the requested output path.
- `manou call` composes the same tool contract as MCP. Advanced tools are routed through
  `unity_advanced_tool` with the same lazy-route/core-gating rules. `--port` is the
  explicit stateless route. `--project` acquires a lease from the shared supervisor
  daemon (auto-started hidden on first use) and calls only the verified project worker;
  no port guessing.
- **Headless MCP routing:** call tools with MCP `_meta.project: "<registered project>"` to
  acquire a shared-supervisor lease, auto-start a managed Unity batch worker if
  needed, and run scene/prefab/test operations without opening the Unity Editor
  GUI. See [docs/HEADLESS.md](docs/HEADLESS.md). MCP also exposes twelve additive
  tools: `mano_project`, `mano_worker`, `mano_resources`, `mano_daemon`,
  `mano_capabilities`, `mano_compile`, native offscreen `mano_preview_scene`,
  isolated uGUI/TMP/UI Toolkit `mano_preview_ui`, `mano_preview_runtime`
  (editor Play Mode camera capture, or an explicit helper-built windowed player
  via `playerExe`), `mano_doctor` (native doctor JSON), `mano_benchmark`
  (native mock/worker benchmark harness) and the opt-in GUI `mano_view`
  (open/verify GameView or Device Simulator);
  92 tools total including the 80 pinned
  upstream tools. MCP `resources/list`/`resources/read` also accept
  `_meta.project` for headless project-context access. Interactive keyboard
  input for an explicit windowed player is available through `manou player
  capture --interactive --inputs ...` and MCP `mano_preview_runtime`
  (`playerExe` + `interactive:true` + `inputs`); interactive Editor Play Mode
  input still requires a GUI Game view and returns a mode handoff.
- Worker lifecycle: default max **one** managed worker, default policy `warm`,
  idle timeout 120 s. `--mode batch-gpu|batch-cpu`; `--policy cold|warm|persistent`.
  `worker stop` refuses active leases and dirty scenes unless explicitly saved or
  discarded; unnamed dirty scenes always require an explicit save path first.
- `manou compile --project <name>` waits for the current native compile and reports
  compile/domain state plus errors. A nonzero exit means compilation failed or was
  incomplete.
- Exit-code contract: 0 verified success, 1 operation failed, 2 invalid input,
  3 busy/not ready, 4 mode/package required, 5 unknown outcome.

## VS Code companion (source preview)

The optional lightweight extension lives at
[`editors/vscode/`](editors/vscode/README.md). It contributes six commands —
Mano: Select Project, Show Hierarchy, Inspect Object, Show Console, Preview
Scene and Doctor — and uses a status bar item plus the `Mano Unity MCP` output
channel instead of webviews. It calls the native `manou` executable via argv
(no shell) and stores the selected project per workspace. Configure
`manoUnityMCP.executablePath` if `manou` is not on `PATH`.

Current validation: **23 assertions** pass with a mocked VS Code API and a
deterministic fake CLI, covering command registration, project add/select,
tool arguments, output formatting, preview opening, doctor and error handling.
A live VS Code 1.151.1 extension-host smoke passes **10 assertions**:
the extension activates, all six commands are registered, and
`manoUnityMCP.doctor` invokes a deterministic fake CLI through isolated
user-data settings. The VSIX is reproducible with
`scripts/package-vscode-extension.ps1`; an isolated VS Code 1.151.1 CLI
install/list/uninstall smoke passes **21 assertions**. See
`editors/vscode/README.md`,
`docs/evidence/phase-9/vscode-extension-smoke.json`,
`docs/evidence/phase-9/vscode-vsix-smoke.json` and
`docs/evidence/phase-9/vscode-extension-host-smoke.json`.

### Environment variables (compatible with the pinned bridge)

`UNITY_BRIDGE_HOST`, `UNITY_BRIDGE_PORT`, `UNITY_BRIDGE_TIMEOUT`,
`UNITY_PORT_RANGE_START`, `UNITY_PORT_RANGE_END`, `UNITY_INSTANCE_REGISTRY`,
`UNITY_QUEUE_POLL_INTERVAL`, `UNITY_QUEUE_POLL_MAX`, `UNITY_QUEUE_POLL_TIMEOUT`,
`UNITY_HTTP_RESPONSE_LIMIT`, `UNITY_RESPONSE_SOFT_LIMIT`, `UNITY_RESPONSE_HARD_LIMIT`,
`UNITY_MCP_AGENT_STATE_LIMIT`, `UNITY_MCP_AGENT_STATE_BYTES`, `UNITY_HUB_PATH`,
`UNITY_REGISTRY_STALENESS_TIMEOUT`, `UNITY_MCP_COMPACT_TOOLS`, `UNITY_MCP_PRETTY_JSON`,
`MANO_LOG` / `LOG_LEVEL`, `MANO_LOG_FORMAT`, `MANO_WORKER_TOKEN` (managed worker HTTP
auth; normally injected by the supervisor), `MANO_UNITY_EDITOR_PATH` (path template
supporting `{version}`), `MANO_MAX_WORKERS`, `MANO_WORKER_MODE`, `MANO_WORKER_POLICY`,
`MANO_WORKER_IDLE_MS`, `MANO_WORKER_STARTUP_TIMEOUT_MS`, `MANO_LEASE_TTL_MS`,
`MANO_PROJECTS_FILE`, `MANO_SUPERVISOR_DIR`, `MANO_SUPERVISOR_INSTANCE` (test isolation).

## Architecture

```text
MCP client ──stdio JSON-RPC──► manou mcp serve (rmcp 3.17)
                                   │
CLI / MCP project calls ───────────┤ native contract registry (mano-registry)
                                   │
                    manou daemon (named pipe, user-scoped, auto-start)
                       │ manifest + nonce + PID/start/project identity
                       ▼
                managed Unity batch worker (C# bridge, token-authenticated)
                                   ▲
                                   │ /api/queue/info → submit-once → status-scoped
                         mano-transport (pooled loopback HTTP)
                                   │
                                   ▼
                       C# main-thread queue → native Unity APIs
```

Crates: `mano-contracts`, `mano-registry`, `mano-transport`, `mano-mcp`,
`mano-observability`, `mano-supervisor`, `mano-cli`. `tests/mock-bridge` is the shared
protocol-faithful test double. Node's developer-only source lives in `oracle/node/`.

## Verification and evidence

- `docs/BASELINE.md`, `docs/evidence/phase-0/`: pinned baseline inventory, environment,
  upstream Node 293/293 tests, Unity native Queue / GraphicsCapture / Execution suites.
- `docs/PROGRESS.md`: per-phase commands, results, checkpoints and limitations.
- `docs/CAPABILITY_MATRIX.md` + `manifests/capability-matrix.json`: per-tool/route status.
  Every entry starts `unverified`; only real test evidence promotes it.
- `docs/BENCHMARK.md`: measurements only (no results yet; not run).
- `docs/DECISIONS.md`: fork safety, license, Node isolation, worker-migration decisions.

## License and attribution

Upstream code is licensed under the **AnkleBreaker Open License v1.0**; see
[`LICENSE`](LICENSE), [`NOTICE`](NOTICE) and [`LICENSES/README.md`](LICENSES/README.md).
The derivative does not relicense upstream work. Required attribution:
**Powered by AnkleBreaker MCP**, with the upstream logo (`icon.png`) where feasible.
This repository is a local history-preserving derivative; no public fork/origin was
created without an authorized destination. No resale/commercial distribution is implied.
