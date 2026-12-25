# Mano Unity MCP — Implementation Progress

Last updated: 2026-12-25 (Asia/Bangkok)

Product: **Mano Unity MCP** (server repository `mano-unity-mcp-server`, plugin
repository `mano-unity-mcp-plugin`).
Attribution: **Powered by AnkleBreaker MCP**.

## Pinned prerequisites

| Component | Upstream | Baseline | Local ref |
|---|---|---|---|
| Server | `AnkleBreaker-Studio/unity-mcp-server` | v2.36.0, `a669788cd367de7f0b7bfd657a66807a9156628a` | `mano/development` |
| Plugin | `AnkleBreaker-Studio/unity-mcp-plugin` | v2.41.5, `44f072f8f27042ce4f1d6642d8db7e5b11762247` | `mano/development` |

Repositories are local history-preserving derivatives so far. `upstream` remotes
are intact; no `origin` or public fork was created because no destination or
visibility was authorized. See `docs/DECISIONS.md` D-001.

## Phase status

| Phase | State | Summary |
|---|---|---|
| 0 — Baseline | PASS | 349 tools / 338 routes frozen; Node 293/293; 3 native suites pass on 6000.6.0f1 |
| 1 — Rust foundations | PASS | Native `manou` MCP stdio + CLI; 70/70 Rust tests; fmt/clippy/release pass |
| 2 — Parity server | IN_PROGRESS | Contract port complete: differential 349/349, focused 36/36; GUI-mode old-plugin smoke pending authorization |
| 3 — Batch bridge | PASS (batch scope) | Plugin managed worker: manifest/nonce/PID/start/project/Unity identity; 10 cold `batch-gpu` launches; Phase-6 addendum verified a `batch-cpu` (`-nographics`) worker and the graphics-null capture guard; GUI regression pending |
| 4 — Supervisor | PASS (CLI + additive MCP tools) | Native daemon + named pipe, leases, max-1 worker, idle exit, safe stop, crash restart, memory tree; `_meta.project` routing and eleven additive `mano_*` tools exposed via MCP (catalog/worker/daemon/resources/compile/capabilities/scene/ui previews, runtime capture, native doctor and benchmark); compile-error/reload recovery verified; full action-error matrix still partial |
| 5 — Authoring parity | PASS (headless scope) | 116/116 authoring tools exercised; matrix **115 verified** (batch-gpu) + **1 GUI-only visual route mode_required/blocked**; scene/prefab/UI/animation/Undo + headless EditMode/PlayMode tests verified; full upstream GUI parity remains a separate caveat |
| 6 — Preview | IN_PROGRESS | `mano_preview_scene`, `mano_preview_ui` and `mano_preview_runtime` (Play Mode offscreen camera, lifecycle/GPU guards) verified; the shipped Mano runtime helper + `manou player capture` and MCP `mano_preview_runtime` with `playerExe` produce a **real composed player frame** from a windowed D3D11 player; **interactive windowed-player keyboard input** (`--interactive`/`interactive:true` + `inputs`) is verified in CLI and MCP by the 24-assertion player-input smoke (Space keydown changes magenta camera to green and writes a marker; baseline stays magenta); project-only interactive Editor Play Mode remains mode_required; UI Toolkit runtime interaction, caching and URP/HDRP matrices pending |
| 7 — Advanced parity | IN_PROGRESS | Diagnostics/prefs/profiler frame data, physics/particles, audio/globals, URP lighting rig with before/after audit, terrain sculpting/tools/layers/trees, LOD/constraints, navigation, texture/material, sprite-atlas, core utilities, shader inventory/properties, advanced-tool gateway, execute-menu-item, object-reference assignment, PlayerPrefs delete-all, decoded game capture, queue ticket status, Memory Profiler package snapshot capture, memory/agent/preview metadata and ProBuilder (14/14), Shader Graph (14/14), Input System (8/8), MPPM (10/10), terrain details/holes/grid (7/7) and package-manager operations (5/5) verified (477 assertions across listed smokes); 172 advanced tools plus 8 additive Mano management tools promoted; current overall matrix `verified` 308, `implemented_unverified` 0, `unverified` 0, `blocked` 54: 41 optional-package entries excluded from current scope by user decision (Amplify 23, UMA 16, VFX Graph 2) and 13 in-scope blocked (Unity Hub editor/module install 2 — read-only 3 and set_install_path verified via standalone Unity CLI fallback D-050/D-052; nine GUI-only routes user-accepted blocked; instance selection 1; internal `_meta/routes` 1; D-047/D-048; see docs/RELEASE_GATE.md) |
| 8 — Execution parity | IN_PROGRESS | `unity_build` verified for Windows Release, Development and Debug managed-code variants plus a missing-scene failure keeping worker READY (build CLI smoke 33 assertions); built player composed capture via helper/CLI/MCP; `manou test list/run/job` verified edit/PlayMode discovery, pass/fail, reload polling, job inspection, result-page pagination (30 assertions) and cancellation/clearStuck with recovery (10 assertions); package search/add/remove verified with domain-reload polling plus missing-manifest remove and nonexistent-add failures with unchanged manifest/lockfile (16 assertions); Play Mode play/pause/stop and latest-frame profiler readback verified (25 assertions); other build targets, forced abort/cache, package conflicts/downgrades/offline paths, multiplayer pending; long-running PlayMode job (15s, sustained Running polling) verified in D-056 (10 assertions; manual PlayMode step control remains GUI/editor-only, not run headless); EditMode test filters by assembly/category/exact testNames verified in D-053 (13 assertions), class/group alias in CLI smoke; test retention cleanup (expiry/128-job/32-MiB eviction) verified with synthetic jobs in D-054 (12 assertions; real-time wait/editor-restart persistence not exercised) |
| 9 — Workbench | IN_PROGRESS | CLI preview/player/test/build/bench, release packaging and optional VS Code companion are implemented; companion passes 23 mocked-host assertions and a 21-assertion VSIX package/isolated-install/list/uninstall smoke; packaging+installer passes 77+58 assertions (installer/VSIX in manifest, clean versioned install without Node, manifest-listed VSIX auto-staging, optional VS Code extension profile install and uninstall removal, upgrade/rollback, uninstall preserving unrelated files, hash/unowned guards); an embedded-Unity-plugin installer smoke passes 39 assertions (manifest/lock conflict guard, embedded package under Packages, worker READY/plugin 2.42.0/editor-state, upgrade pairing guard, rollback plugin sync, uninstall removal); a live VS Code 1.151.1 extension-host smoke passes 10 assertions (extension activated, six commands registered, doctor invokes its CLI through isolated settings); interactive windowed-player keyboard input verified via CLI and MCP (24 assertions, D-047); final release gate pending |
| 10 — Release gate | IN_PROGRESS | Initial native `manou bench` harness (mock legacy + 5 ms-poll queue, optional warm batch-gpu worker reads) verified with 41 assertions; a 19-assertion real-worker matrix adds idle daemon private memory, batch-gpu/batch-cpu cold starts, 1080p preview latency, 50 warmed captures and process/private memory; a 17-assertion protocol baseline compares pinned Node oracle vs Rust MCP stdio after the additive tools (initialize P95 47.192 vs 531.238 ms, ping P95 0.215 vs 0.372 ms, tools/list P95 1.618 vs 1.614 ms for 91 vs 80 tools, private memory 4.641 vs 50.238 MiB after initialize); a 25-assertion additive-tool MCP smoke verifies the current 80+11=91 tool list, mano_doctor parity and mock+worker mano_benchmark (legacy/queue 2 samples/0 errors; worker editor_state/scene_info 0 errors); a 28-assertion malformed-input MCP stdio fuzz smoke passed (17 edge frames each with liveness probes, 200-ping burst, 91 tools still served); cargo-audit 0.23.0 found 0 vulnerabilities/0 warnings in 212 Rust workspace dependencies against 1,691 advisories (Rust workspace only); release gate **BLOCKED** (see docs/RELEASE_GATE.md); full Node mock-bridge/tool-call baseline, GUI/batch-vs-GUI RAM and fuller memory/queue matrix pending |

## Phase 0 — Fork, baseline, license and inventory

State: **PASS**

### Completed
- Cloned both upstreams with full history; checked out the pinned baselines on
  branches; renamed `origin` to `upstream`; created local baseline tags.
- Read and preserved both `LICENSE` files (identical SHA-256
  `0dda9649351bb118439f7b14874447224949b02a4d904f88ee7ed3a4fc42d807`,
  AnkleBreaker Open License v1.0).
- Added `NOTICE` in both repositories with attribution and modification notice.
- Generated deterministic manifests:
  - `manifests/upstream-tools.json` (349 tools, full schemas/descriptions/hashes)
  - `manifests/upstream-routes.json` (338 routes with dispatch/fingerprint/read-only data)
  - `manifests/mano-tools.json` (11 reserved Mano-specific capabilities)
  - `manifests/capability-matrix.json` (all entries start `unverified`)
  - `manifests/INDEX.json` (hashes and counts)
- Reconciliation recorded in `docs/DECISIONS.md` D-005 and `docs/BASELINE.md`.
- Captured sanitized environment and Node baseline test results under
  `docs/evidence/phase-0/`.
- Upstream Node suite: **293/293 pass**, 12 suites, 0 failures/skips/cancellations.
- Plugin route generator check: `Route registry up to date (338 routes)`.

### Evidence and commands
- Manifests: `oracle/node/scripts/generate-baseline-manifests.mjs` (run twice; hashes identical).
- Node baseline: `npm test` in `oracle/node`; output preserved in the ignored
  local `baseline-node-test.log` and summarized in
  `docs/evidence/phase-0/node-tests-summary.json`.
- Environment: `docs/evidence/phase-0/environment.json` (sanitized, no tokens).
- Plugin route check: `node tools~/generate-routes.mjs --check` in the pinned plugin.

### Native baseline evidence (untouched upstream plugin)
- Disposable Unity 6000.6.0f1 projects under ignored `.work/`, no game project touched.
- **Queue**: PASS. 10 checks including real HTTP dispatcher, reload session/retry
  safety, legacy sync callers, retention and 1000-poll timing. Evidence:
  `docs/evidence/phase-0/unity-queue.json`.
- **GraphicsCapture**: PASS, 17/17 checks, Direct3D11, Built-in pipeline,
  512-square and 64x40 PNGs decoded/verified, render-target restoration and
  20 repeated captures without retained capture textures. Evidence:
  `docs/evidence/phase-0/unity-graphics-capture.json`.
- **Execution**: PASS. Fresh snippet assembly per call, compilation/runtime
  diagnostics, metadata reference cache bounds, no leftover temporary DLLs.
  Evidence: `docs/evidence/phase-0/unity-execution.json`.
- Full native baseline: **26/26 suites PASS** on Unity 6000.6.0f1 — Queue,
  QueueAdmission, ResultRetention, SessionRetention, Health, Monitoring,
  RequestInput, RequestBody, HttpDiagnostics, Serialization, RequestShutdown,
  Undo, Testing, TestPagination, TestPersistence, TestResults, Packages,
  Dashboard, ParrelSync, HistoryNotifications, HistoryPersistence, GraphicsCapture,
  AssetPreview, MeshMetadata, EditorCapture, Execution. Queue/GraphicsCapture/
  Execution used the live pinned checkout; the other 23 used an immutable git
  archive of the pinned plugin. Each suite ran in its own disposable project.
  Evidence: `docs/evidence/phase-0/unity-extended-baseline.json` (includes canonical
  report paths; logs/fixtures remain ignored).
- Optional-package/licensed fixtures remain unconfirmed and are not assumed.
  The ParrelSync suite passing does not by itself prove an installed ParrelSync
  package was present; package-present fixtures are tracked in Phase 7.

Parity at Phase 0 close: contract verified 0/349, native verified 0/338 routes,
blocked 0, unverified 362 matrix entries (349 upstream tools + 2 route-level
entries + 11 reserved Mano tools). Only baseline test evidence exists; no parity
entry is promoted by it.

Server checkpoint: see git log for `chore(baseline): fork upstream and freeze parity contracts`.
Plugin checkpoint: matching Phase 0 commit in `mano-unity-mcp-plugin`.

Next phase/task: Phase 1 — Cargo workspace, rmcp stdio adapter, CLI, mock bridge
and protocol tests.

## Phase 1 — Rust foundations and protocol

State: **PASS**

### Changes
- Added a Cargo workspace (`resolver = "3"`, edition 2024, pinned Rust 1.95.0):
  `mano-contracts`, `mano-registry`, `mano-transport`, `mano-mcp`,
  `mano-observability`, `mano-supervisor`, `mano-cli`, plus the test-only
  `tests/mock-bridge` crate and `tests/fixtures/fake-unity-hub`.
- Isolated the pinned upstream Node server under `oracle/node/`. The production
  Rust crates contain no JavaScript execution or Node subprocess paths.
- Implemented `manou` with `mcp serve`, `tools list/describe`, `call`,
  `project add/list/remove/refresh`, `doctor`, `credits` and the documented
  JSON/exit-code contract. JSON stdout is closed over; logging goes to stderr.
- Implemented an rmcp 3.17 stdio adapter exposing the pinned 80 upstream tools
  (later extended additively with implemented Mano tools),
  the two-stage advanced catalog/gateway, tool calls, project context resources
  and resource routing.
- Implemented the exact local queue transport: protocol-2 capability
  negotiation, `submit-once`, scoped status polling, retry safety, legacy
  fallback, unknown-outcome recovery IDs, cancellation, byte limits and pooled
  HTTP. These are ports, not shims: per-request routing is pinned and writes are
  never replayed after acceptance.
- Implemented the full upstream tool registry mechanics and the 347 named
  operations' handler behavior (including generated tool schemas via
  `manifests/upstream-tools.json`); Phase 2 now verifies this against the Node
  oracle.
- Added user-scoped durable project catalog persistence (atomic JSON file,
  canonical paths, Unity version metadata read from `ProjectVersion.txt`).
- Added deterministic Rust mock bridge, MCP stdio framing/cancellation tests and
  developer scripts `scripts/check.ps1`, `scripts/rust-env.ps1`,
  `scripts/test-no-node.ps1` and `scripts/oracle-parity.ps1`.

### Tests (actual, this host)
- `cargo fmt --all -- --check`: pass.
- `cargo clippy --workspace --all-targets --all-features -- -D warnings`: pass.
- `cargo test --workspace --all-features`: **70/70 pass** (1 CLI unit, 14 MCP
  stdio integration, 4 contracts, 20 native executor/state, 1 mock bridge, 1
  observability, 10 registry, 3 supervisor, 16 transport).
- MCP stdio integration covers initialize/tools-list, tools/call queue transport,
  explicit port routing, legacy fallback, malformed/unknown requests, connection
  refusal recovery, response hard limits, HTTP response limits, concurrent calls,
  cancellation suppression, queue failure/unknown outcome, context injection,
  resource list/read, registry auto-select, and poll deadline without replay.
- `cargo build --workspace --release`: pass, 6m14s; `target/release/manou.exe`
  = 8,161,760 bytes (GNU ABI).
- `scripts/test-no-node.ps1`: pass — release `manou.exe` listed 349 declared tools
  with Node/npm absent from PATH.
- Evidence: `docs/evidence/phase-1/rust-checks.json`.

### Benchmark
- NOT RUN. No performance claims from this phase. Startup/memory/benchmark work
  remains for Phase 10 with the methodology in `docs/BENCHMARK.md`.

### Issues/limitations
- No real Unity Editor was contacted by the native server in Phase 1 tests;
  native batch-worker validation starts in Phase 3 and native route validation in
  Phase 5+.
- Project-pinned CLI calls (`--project` without `--port`) fail closed until the
  shared supervisor worker exists in Phase 4. `--port` remains the safe explicit
  route.
- The host has no MSVC linker; verified builds use the GNU Rust toolchain and
  WinLibs MinGW-w64 via `scripts/rust-env.ps1`. An MSVC build is unverified.
- Only exited-loop tool-result sizes > response limits were exercised through
  stdio; not all malformed-transport edge cases from the Node suite are duplicated.

### Phase 1 checkpoint
- Server: pending commit `feat(rust-core): implement native MCP and CLI foundations`.
- Plugin: unchanged, `1ad40dacc23ad8f53ebb79f93f16c092a252a3fa` (Phase 0).

### Next phase/task
Phase 2 — run the differential Node-oracle suite for all 347 named operations +
2 gateways, reconcile mismatches, record contract evidence, and update the
capability matrix (native parity remains separate).

## Phase 2 — Complete Rust server parity (contract scope)

State: **IN_PROGRESS** — contract gate PASS; the gate's GUI-mode old-plugin smoke
is not yet executed because the master prompt forbids launching the Unity GUI
without explicit user approval, and approval prompts are disabled in this session.
No full-parity release is claimed.

### Changes
- Completed native dispatch for every declared upstream tool, the two meta
  gateways, dynamic-only route `uma/rename-asset`, the 30 lazy-route mismatches
  (cached-handler routing), core read-only proxy gating, Hub CLI tools, instance
  selection, context injection/resources, image content blocks, console stack
  shaping, test-run polling, play-mode readback verification, build
  `managedCodeVariant` protocol gating, component value coercion, batch-wire
  legacy degradation, terrain argument aliases/flattening/refusals and lazy
  non-object parameter forwarding.
- Fixed rmcp `_meta` routing: rmcp extracts params-level `_meta` into
  `RequestContext.meta`; the adapter now merges it with typed params so
  `agentId`/`port` reach per-request routing, queue submissions and context
  markers. Regression test added.
- Added `tests/oracle/differential.mjs`: starts real Node and Rust stdio servers
  against independent protocol-2 mock bridges with identical context and route
  fixtures, then compares normalized MCP results and exact bridge request
  sequences for all 349 declared tools + 36 focused cases.
- Added `tests/fixtures/fake-unity-hub` (standalone test-only binary) and
  `scripts/update-capability-matrix.mjs` to promote only evidenced contract
  entries. Mock/contract evidence promotes to `implemented_unverified`; native
  verification remains separate.
- Added concurrent two-project/two-agent isolation test (distinct mock bridges,
  distinct context, queue agent IDs pinned per project).

### Differential evidence
- Command:
  `node tests/oracle/differential.mjs --rust-binary target/debug/manou.exe --fake-hub tests/fixtures/fake-unity-hub/target/debug/fake-unity-hub.exe --report docs/evidence/phase-2/differential-report.json`
- Result: **349/349 tools matched**, **36/36 focused cases matched**, **3/3
  checks passed** (80-tool list exact; Node stdout pure; Rust stdout pure).
- Focused coverage includes read-only core proxy, core-write refusal, capture
  escape hatch, dynamic-only route, unknown-tool suggestions, missing/invalid
  gateway params, advanced catalog search/category/schema/dynamic discovery,
  component value coercion, animation/prefab/profiler/debugger/terrain aliases,
  terrain heights flattening/refusals, heightmap depth/byte-order/format rules,
  terrain steepness world-position conversion, console stack shaping,
  batch-wire legacy degradation, build protocol gating and test filter aliases.
- Capability matrix after promotion: **351 implemented_unverified** (349 tools +
  2 special routes), **11 unverified** reserved Mano tools, **0 native verified**.
- Evidence: `docs/evidence/phase-2/differential-report.json`,
  `manifests/capability-matrix.json`, `docs/CAPABILITY_MATRIX.md`.

### Additional native test
- Upstream C# baseline suite results extended to **26/26 PASS** (see Phase 0
  evidence); this includes the real queue/reload/retry/legacy HTTP dispatcher
  suite against the old C# plugin, but it is not a GUI-mode smoke.

### Tests / exact commands (this phase)
- `scripts/check.ps1 -SkipRelease`: fmt check, Clippy `-D warnings`, workspace
  tests **72/72 pass** (Phase-1 baseline 70 plus `_meta` routing regression and
  two-project concurrent isolation tests).
- `cargo build --workspace --release`: recorded in
  `docs/evidence/phase-2/rust-checks.json`.
- Differential oracle run (Node vs Rust): 349/349 tools, 36/36 extras, 3/3 checks
  — `docs/evidence/phase-2/differential-report.json`.

### Benchmark
- NOT RUN. No latency/memory claims.

### Issues/limitations
- **Gate item not executed:** actual old-plugin GUI smoke. The upstream plugin
  cannot start its bridge in normal `-batchmode` because of its intentional batch
  guards; exact GUI behavior requires launching Unity GUI. No GUI was launched
  automatically. The contract server, legacy fallback, and the upstream native
  Queue suite (including legacy-synchronous callers) pass, but that is not
  claimed as GUI-mode verification.
- Native Unity routes remain `implemented_unverified`; contract tests use a mock
  bridge and fake Unity Hub. Native packages and GUI-only operations need later
  phases.
- Optional integration packages remain unverified; no package-present native
  fixture was available/claimed in this phase.

### Phase 2 checkpoint
- Server: `d1a76ee78cb4883102a52eb67541fbedbc938cac` — `feat(parity-server): port complete AnkleBreaker server to Rust`.
- Plugin: unchanged, `1ad40dacc23ad8f53ebb79f93f16c092a252a3fa`.

### Next phase/task
Phase 3 — implement the safe managed batch Unity worker (opt-in launch
manifest/nonce, registry/identity, authenticated endpoint, GUI/news guards,
AssetImportWorker exclusion) and validate with native Unity fixtures. GUI smoke
remains an explicit pending gate requiring user authorization.

## Phase 3 — Managed batch Unity worker

State: **PASS (batch-worker scope)** — GUI regression and graphics-null-device
test are still pending.

### Completed
- Plugin commit `1379210e3f4c6f02255dad8be231bf883126f881`
  (`feat(batch-bridge): enable safe managed Unity batch workers`).
- Added `Editor/Mano/MCPManagedWorker.cs`: launch manifest v1 validation
  (schema, role, generation, PID, process start ±5 s, canonical project path,
  installed Unity executable/version, mode, nonce, expiry) and SessionState
  domain-reload claim. Requires `-manoWorkerManifest` under the user worker root;
  rejects `-quit`, `-executeMethod`, AssetImportWorker processes, and modes that
  disagree with `-nographics`/graphics-device null.
- Both original batch early-returns in `MCPBridgeServer` are preserved and only
  bypassed for a verified managed worker. Managed workers start regardless of
  interactive auto-start settings, do not mutate interactive port settings, and
  suppress MCP news/welcome behavior.
- Every managed HTTP endpoint requires `X-Mano-Worker-Token` (constant-time
  comparison); unauthenticated requests return 401. Registry entries gain
  `managed`, `workerGeneration`, `workerMode`, `workerId`,
  `processStartTimeUtc`.
- Added additive read-only route `mano/worker-info` (339 generated routes at
  Phase-3 close; baseline remains 338).
- Server transport now supports `MANO_WORKER_TOKEN` as a redacted Config field
  and default `X-Mano-Worker-Token` header. No token is printed in Debug output.
- Native evidence (plugin `Documentation~/validation/phase-3-managed-worker.json`):
  10/10 managed `batch-gpu` cold launches on Unity 6000.6.0f1, PID/generation
  registration, same port 7891 reclaimed each run, ping 401→200, worker-info
  verified, cross-origin 403, unauthenticated queue submit 401, and native scene
  create → create GameObject → move → save → new → reopen with the Cube present.
  Normal `-batchmode -nographics -quit` CI job neither started the bridge nor
  registered.
- Server transport tests pass; no full-suite numeric count recorded for this
  phase alone (see Phase 4 final test run).

### Limitations / not executed
- GUI-mode regression not run (no authorization to launch Unity GUI).
- Real graphics-null-device path not reproduced on an RTX 3060 host; code
  rejects null device for `batch-gpu`, but only D3D11/`batch-gpu` succeeded.
- Dedicated AssetImportWorker negative test not isolated; its guard is in code
  and no duplicate managed registry entry appeared during imports.
- Package identity still `com.anklebreaker.unity-mcp`.

### Phase-6 addendum
- `batch-cpu` managed worker (`-nographics`) now verified on Unity 6000.6.0f1:
  mode switch from batch-gpu started generation 2 on port 7890, the bridge
  responded, and MCP capture calls returned structured `gpu_required` instead of
  rendering or hanging. Offscreen capture entry points (game/scene/asset
  preview) gained the explicit graphics-device guard. Evidence:
  `docs/evidence/phase-6/no-gpu-capture.json`.

## Phase 4 — Shared supervisor, lifecycle and safe stop

State: **PASS (CLI supervisor scope)** — compiler-error startup and mid-reload
error paths are implemented but not exercised end to end.

### Completed
- New Rust modules in `mano-supervisor`: `ipc` (per-user Windows named pipe,
  random token, `daemon.json`, auto-start using Win32 `CreateProcessW` with
  handle inheritance disabled), `daemon` (lifecycle/state), `metrics`
  (owned process tree RSS/virtual snapshot), `paths`.
- Daemon features:
  - single-instance pipe; PID/token file; hidden auto-start from CLI; direct
    detached launch avoids blocking caller output pipelines;
  - project resolution from the durable catalog; canonical path cleaning for
    Unity launch args/manifest;
  - worker launch with manifest/nonce, authenticated verification, startup
    timeout, structured startup-failure diagnostics from Unity logs;
  - policy/state fields, default max **1** worker, warm/cold/persistent policy,
    idle monitor, lease TTL, global worker budget;
  - idle eviction only of idle non-persistent workers; active/persistent workers
    are never killed;
  - worker crash detection/reaping and replacement on next ensure;
  - authenticated `worker-info` validation and process-tree memory metrics in
    CLI/daemon status;
  - no forced daemon kill path: safe stop via new plugin route
    `mano/worker-exit`, exit-code verification and manifest cleanup.
- Plugin commit `c853d07575ef308352cd1e1e80a3e6df4f638d13`
  (`feat(worker): add authenticated safe worker-exit route`): 340 generated
  routes, compile-time checks for compilation/update/play, unnamed dirty scene
  refusal, explicit save/discard for named dirty scenes, 0.5 s delayed
  `EditorApplication.Exit(0)`.
- CLI commands: `daemon start|status|stop`, `worker start|status|stop|switch`,
  `compile`; `manou call --project` acquires a supervisor lease and calls with
  the returned worker token/port. `--port` remains the explicit stateless route.
- `doctor` flags updated (managed worker + shared daemon + CLI integration true;
  MCP supervisor tools and native preview remain false).
- Plugin worker-exit compile validation: zero errors in disposable Unity
  6000.6.0f1 fixtures.

### Evidence (actual run, sanitized)
File: `docs/evidence/phase-4/supervisor-integration.json`.
- Worker start through daemon: READY in 23.3 s, pid 25588, port 7891,
  generation 1, protocol 3, pluginVersion 2.41.5, own process tree snapshot 17
  processes / 2.984 GB RSS / 3.627 GB virtual.
- `manou call unity_editor_state --project ...` succeeded through a lease;
  leases returned to 0.
- `manou compile --project ...` returned phase `compiled`, compileFinished true,
  domainReady true, zero compile errors.
- Dirty guard: unnamed dirty scene refused with code `unnamed_dirty_scene` for
  both default and discard stop requests; worker survived. After explicit
  `scene/save` to a named path, modifying it and stopping with
  `--discard-unsaved` returned exitCode 0.
- Idle test (warm, 5000 ms, worker pid 39240/generation 2): worker count 0 after
  8 s.
- Max-one test (`MANO_MAX_WORKERS=1`): project 1 pid 7072/generation 3 was
  evicted when project 2 pid 48080/generation 4 started; project 1 process no
  longer alive.
- Concurrency: two separate CLI processes (`agent-a`, `agent-b`) both called
  `unity_editor_state` successfully against one worker; activeLeases returned
  to 0.
- Crash recovery: externally killing owned worker pid 48080; `worker start`
  returned pid 14156/generation 5 on port 7891.
- Daemon stop: safe worker exit code 0, worker and daemon both gone afterwards.
- Pipeline test: `daemon start --json | Out-Null` in a background job completed
  with exit 0 after switching detached launch to non-inheriting Win32
  CreateProcessW.

### Tests / commands
- `pwsh scripts/check.ps1 -SkipRelease` (fmt, clippy, tests) — see final test
  count below.
- All supervisor integration commands are enumerated in the Phase 4 evidence
  JSON.
- Compiler-error startup/recovery evidence: `docs/evidence/phase-4/compile-error-recovery.json`
  (recorded after the first Phase-4 evidence pass).

### Known limitations
- Compiler-error startup **was verified after this phase's first evidence run**
  (see `docs/evidence/phase-4/compile-error-recovery.json`): injecting a broken
  `Assets/BrokenProbe.cs` made `manou compile` return `phase=startup_failed`,
  `compileFinished=true`, `domainReady=false`, four extracted Unity CS errors,
  structured diagnostic log path and exit code 1. Removing the file then produced
  `phase=compiled`, zero errors and exit code 0. A compiler error injected while a
  worker is already READY and a genuine mid-reload timeout remain separate
  unverified cases.
- No adoption of already-running workers after a daemon crash; daemon startup
  currently starts from an empty worker table.
- Lease expiry is implemented but not time-tested.
- Plugin safe exit does not inspect Unity Test Runner job state yet.
- Process tree memory is RSS + virtual; not private-byte accounting.
- Supervisor IPC is Windows named-pipe code; other platforms are not verified.
- MCP-native Mano tools (`mano_*`) are not yet mapped onto the supervisor; CLI
  is the integrated client in this phase.
- GUI regression and real graphics-null-device test remain pending.

### Phase 4 checkpoint
- Server: this commit; plugin `c853d07575ef308352cd1e1e80a3e6df4f638d13`.
- Next phase/task: Phase 5 — native authoring parity and package identity
  migration, then previews/advanced/execution/workbench/release phases.

## Phase 5 — Native authoring parity (headless scope PASS)

State: **PASS (headless scope)** — all 116 authoring tools have been exercised
against a real Unity 6000.6.0f1 batch-gpu worker and the capability matrix now
records 115 native-verified tools. The only no-headless operation,
`unity_selection_focus_scene_view`, is a visual-only SceneView camera control:
in batch it returns structured `mode_required` with `requiredMode: gui`, a
reason and a safe alternative, and is marked blocked for full upstream GUI
parity. It does not affect scene/prefab editing or EditMode/PlayMode tests.

**User clarification (2026-12-23):** the product goal is to use the MCP without
opening the interactive Unity Editor, while still running test cases and editing
scenes/prefabs. A managed Unity batch worker process is used under the hood
(`Unity.exe -batchmode`, no GUI window); raw serialization is not used. See
`docs/HEADLESS.md` and `docs/DECISIONS.md` D-009.

### Completed
- Plugin commit `54633fd026a3929ff9407d3fb099199699192c9c`
  (`feat(upm): migrate package identity to com.manostudio.unity-mcp`).
- UPM identity moved to `com.manostudio.unity-mcp` version 2.42.0. Existing
  assembly names, namespaces and every existing `.meta` GUID were preserved.
  Updated name-based self-lookups in `MCPSelfTest`, Welcome package root/catalog,
  and test/validation fixture dependency keys. Added `docs/MIGRATION.md` and its
  generated meta.
- Native install/uninstall/reinstall validation on Unity 6000.6.0f1:
  - fresh install: compile exit 0 and managed worker smoke passed (token auth
    401→200, generation 1, scene create/move/save/reopen, normal batch exclusion);
  - uninstall: compile exit 0, `AnkleBreaker.UnityMCP.Editor.dll` removed and new
    package id gone from `packages-lock.json`;
  - reinstall: compile exit 0, assembly/lock restored and worker smoke passed.
  - Evidence in plugin `Documentation~/validation/phase-5-upm-identity.json`.
- Added `scripts/phase5-authoring-smoke.ps1` and ran it through the shared
  supervisor on the migrated fixture. It passed 21 native tool steps:
  scene new/hierarchy/save/open; GameObject create/info/set-transform/
  set-active/duplicate/reparent; tag; component add/get-properties/set-property;
  prefab create/instantiate; search-by-name; selection set/get. Assertions:
  prefab and scene files exist, and reopened hierarchy contains `AuthoringCube`,
  `ChildSphere`, `AuthoringCubeCopy` and `AuthoringCubeInstance`.
- Additional native Undo check in the same worker session: created `UndoProbe`
  as agent `undo-agent`, called `unity_undo_last`; it reverted one
  `gameobject/create` (`revertedCount: 1`, `revertedGroupCount: 1`), and a
  subsequent hierarchy query no longer contained `UndoProbe`.
- Worker metadata observed: pluginVersion `2.42.0`, protocolVersion 3,
  generation 1, mode `batch-gpu`.
- Evidence: `docs/evidence/phase-5/authoring-smoke.json`.
- Added and ran `scripts/phase5-authoring-details-smoke.ps1` through the shared
  supervisor: **94 tool calls, 60 unique tools, 4 explicit assertions, 0 failed
  steps, status pass**. It covers script create/read/update and overwrite/empty
  guards; ScriptableObject list/create/info/set-field; component add/remove/
  get/set-reference/batch-wire/get-referenceable; tag/layer/static;
  quality/physics/time/player/render-pipeline settings; search-by-component/
  tag/layer/name/assets/missing/shader and scene stats/info; selection
  set/get/find-by-type; `selection focus` correctly refused without a GUI
  SceneView; save/reopen serialized-reference persistence; asset import/list/
  delete and overwrite/folder guards; all eight asmdef routes; Undo
  history/last/clear. Evidence: `docs/evidence/phase-5/authoring-details-smoke.json`.
- Rerun after the guards: details suite **99 tool calls, 60 unique tools,
  6 explicit assertions, 0 failed steps**. Additional guard checks cover invalid
  includePlatforms+excludePlatforms, second `.asmdef` in a folder, `.asmref` in
  the same folder as its `.asmdef`, and successful `.asmref` creation in a
  separate folder.
- Added and ran `scripts/phase5-prefab-smoke.ps1`: **88 tool calls, 30 unique
  tools, 28 assertions, status pass**. It covers all 18 prefab asset/variant
  tools plus `unity_gameobject_delete` (subtree), including:
  - prefab hierarchy/properties/set-property/add-remove component/add-gameobject
    (documented `prefabPath`), remove-gameobject (root guard), set-reference
    (GameObject link + clear), info on asset and scene instance;
  - VariantA create/compare/apply/revert; VariantB creation and override
    transfer; compare-rejects-base, apply-rejects-base and transfer-rejects-base
    guards;
  - nested prefab (`Nested.prefab` containing a Base instance) and a nested
    variant override applied back to Nested while the outer Base stays
    unchanged;
  - scene instance `prefab_info`, component override, `prefab_revert_overrides`,
    `prefab_apply_overrides` writing base property, `prefab_unpack` removing
    instance identity, and GameObject subtree deletion.
  Evidence: `docs/evidence/phase-5/prefab-smoke.json`.
- Phase-5 coverage after three smokes: **86/116** authoring-prefixed tools had
  native batch smoke evidence at that checkpoint.
- Added and ran `scripts/phase5-animation-smoke.ps1`: **64 calls, 29 unique
  tools (all 25 animation tools), 24 assertions, pass**. Covers controller and
  layer/parameter/state lifecycle; transitions including AnyState and
  conditions; clip creation/settings; Transform curve add/remove/set/get;
  animation events with parameters; object-reference curve over the Animator
  controller; blend tree creation and readback with persisted thresholds;
  Animator assignment to a live scene object and `m_Controller` readback.
  Evidence: `docs/evidence/phase-5/animation-smoke.json`.
- Added and ran `scripts/phase5-ui-smoke.ps1`: **26 calls, 9 unique tools (all 5
  UI tools), 11 assertions, pass**. Covers Canvas creation in overlay/camera/
  world modes, all seven element factory types (text/image/button/panel/slider/
  toggle/inputfield), button label child, unknown-type guard, UI text font/
  alignment/color, Image type/color/raycast, `ui_info` counts, and save/reopen
  persistence of the Canvas tree and text.
  - Observed Unity/upstream quirk: `ui_create_canvas(renderMode=camera)` writes
    serialized `m_RenderMode=1` (Screen Space - Camera) but `Canvas.renderMode`
    returns `ScreenSpaceOverlay` until a `worldCamera` is assigned; the route
    summary/`ui_info` can therefore disagree with the actual component state.
    The smoke verifies the native Canvas component property.
  Evidence: `docs/evidence/phase-5/ui-authoring-smoke.json`.
- Final Phase-5 authoring batch coverage report:
  `docs/evidence/phase-5/authoring-coverage.json` — **116/116 authoring tools
  touched**, **115 native batch-gpu successes**, **1 GUI-mode-required**
  (`unity_selection_focus_scene_view`, requires an active SceneView), 0 untouched.
  Coverage means each tool was invoked and returned a native route result in a
  real Unity 6000.6.0f1 fixture through the Rust CLI + supervisor; see the
  individual reports for step-level assertions and guard cases.
- Safety bug found and fixed (plugin commit
  `04fb9bd9b422faa64a1709d820af319342633194`): creating a ScriptableObject asset
  for a type in a mismatched `.cs` file produced `m_Script: {fileID: 0}` and lost
  its type/references after reload. `scriptableobject/create` now refuses
  without a resolvable MonoScript (`script_asset_required`) and writes nothing;
  the native smoke proves the mismatched type fails closed while a correctly
  filed `ManoProbeSO.cs` persists through save/reopen. This adds an intentional
  Mano safety rejection to the upstream route.
- Three more native-test findings fixed in the plugin during this phase:
  - `asmdef/create` and `asmdef/set-platforms` could write both
    includePlatforms and excludePlatforms; Unity then failed compilation with
    "Both 'excludePlatforms' and 'includePlatforms' are set." Both now reject
    (`platform_lists_exclusive`) without writing.
  - `asmdef/create` and `asmdef/create-ref` could put two `.asmdef`/`.asmref`
    files in one folder; Unity then failed compilation. Both now refuse with
    `assembly_folder_conflict`; the smoke creates the `.asmref` in its own
    folder successfully.
  - `prefab/add-gameobject` read only the undocumented `parentPrefabPath`, so
    the schema's `prefabPath` was silently ignored and the child went to the
    prefab root. The handler now accepts `prefabPath` as the documented fallback
    (legacy `parentPrefabPath` still works); the prefab smoke adds a child under
    `Body` and removes it at `Body/AddedCube`.

### Remaining caveats (headless scope)
- Per-route error/guard/persistence matrices beyond the phase-5 smokes are not
  exhaustive; all 116 tools were exercised but edge cases are not enumerated
  per tool.
- Scripted rollback run against the pinned old package.
- **GUI-only route (outside headless scope):** `unity_selection_focus_scene_view`
  requires an active SceneView. The batch worker now returns a structured
  `mode_required` result with `requiredMode: "gui"`, a reason and a safe
  alternative. The route is matrix status **blocked** for full upstream GUI
  parity; it is not needed for headless scene/prefab editing or test runs, and
  no interactive GUI has been launched or required.
- Error/guard matrices and deeper persistence cases per route are not
  exhausted route-by-route; animation/UI package-present variants, TMP/UI
  Toolkit previews and Sprite assignment were not tested.
- ProBuilder's shared-runtime-mesh force-guard on GameObject delete was not
  reproduced (no ProBuilder package in this fixture); variant-of-variant
  override matrices were not exhausted.
- Matrix promotion was applied to the 115 upstream tools with native batch-gpu
  evidence in the coverage report, plus additive Mano tools recorded after
  implementation/exposure: six stay `implemented_unverified` and
  `mano_preview_scene` is verified in Phase 6. The remaining 233 upstream tools
  and 2 special route entries stay `implemented_unverified`; 3 reserved
  later-phase Mano tools stay `unverified` (see the additive Mano tools and
  Phase 6 sections).

### Phase 5 latest work (this goal round)

- Added `scripts/phase5-edge-cases-smoke.ps1` and ran it: **31 calls, 10 unique
  tools, 12 assertions, pass**. Covers same-name children under different
  parents by path, duplicate sibling names through returned instanceIds,
  inactive object lookup by path, includeInactive search behavior, save/reopen
  persistence for duplicate/inactive state, and in-session Undo. Evidence:
  `docs/evidence/phase-5/edge-cases-smoke.json`.
- Added the reproducible verification pipeline:
  - `scripts/build-native-authoring-report.mjs` builds
    `docs/evidence/phase-5/native-verification.json` from the six smoke reports.
  - `scripts/promote-native-capability.mjs` promotes only explicitly verified
    rows and marks the GUI-only operation blocked; it does not touch other
    entries.
  - `scripts/update-capability-matrix.mjs` now refuses to downgrade
    verified/blocked entries during contract-only refreshes (tested against the
    Phase-2 differential report).
- Capability matrix after promotion:
  - `verified: 115` (all in `batch-gpu`, Unity 6000.6.0f1 / plugin 2.42.0),
  - `blocked: 1` (`unity_selection_focus_scene_view`, GUI SceneView required),
  - after Phase-6 preview and UI-prefab verification: `verified: 116`,
    `implemented_unverified: 242`, `unverified: 3`, `blocked: 1`, total `362`.
  - `docs/CAPABILITY_MATRIX.md` regenerated. The six management additive Mano
    tools and `mano_preview_ui` remain `implemented_unverified` (partial action
    coverage) and are evidenced by the MCP stdio smokes; `mano_preview_scene`
    is verified with `docs/evidence/phase-6/scene-preview-smoke.json`.
- The GUI-only route now returns structured `mode_required` data
  (`requiredMode: gui`, reason, safe alternative), and the CLI maps structured
  `mode_required`/`gui_required`/`package_required`/`version_required` tool
  results to exit code 4. The rerun details smoke recorded **99 calls, 60
  unique tools, 6 assertions, exit code 4** for the mode_required route
  (`docs/evidence/phase-5/authoring-details-smoke.json`).
- Rust workspace at this round: fmt, Clippy `-D warnings`, **76/76 tests**
  (two new CLI exit-code mapping tests) and `cargo build --workspace --release`
  all pass. Evidence: `docs/evidence/phase-5/rust-checks-round2.json`.

### Headless test cases verified without an interactive Unity Editor

- Added `scripts/headless-testrunner-smoke.ps1` and ran it against the
  disposable fixture with a managed batch worker:
  - **EditMode pass:** `HeadlessAuthoringTests.EditMode_SceneAndPrefabAuthoringWorks`
    passed; that native test itself creates a cube, saves a prefab asset,
    instantiates it, checks the serialized transform and deletes the asset.
  - **EditMode failure reporting:** an intentional failing test was reported as
    `failed` with the assertion message `intentional failure for runner
    reporting`.
  - **PlayMode pass:** `HeadlessPlayModeTests.PlayMode_RunsFramesWithoutGui`
    passed a `[UnityTest]` coroutine test after two frames.
  - All three runs used the `unity_testing_list_tests`,
    `unity_testing_run_tests` and `unity_testing_get_job` MCP/CLI tools via the
    shared supervisor; no interactive Unity Editor window was launched.
- Evidence: `docs/evidence/headless/testrunner-smoke.json`.
- Operator guide: `docs/HEADLESS.md`.

### MCP stdio headless project routing (implemented and verified)
- MCP stdio clients can pass `_meta.project` on `tools/call`. The native MCP
  server now:
  1. acquires a worker lease from the shared supervisor (`worker.acquire`),
  2. builds a per-call runtime view pinned to that worker port with the worker
     launch token (sharing agent state with the main runtime),
  3. forwards the call with an explicit `port` meta pin,
  4. releases the lease after the call (warning, not silence, if release fails).
- `_meta.project` is rejected when combined with `_meta.port` or a top-level
  `port` argument; it is rejected for `unity_select_instance`; discovery and
  Hub tools keep their normal local behavior.
- Verified with a real `manou mcp serve` process:
  - MCP `initialize` identified `mano-unity` and `tools/list` exposed the pinned
    **80-tool surface**;
  - with `_meta.project=phase5-upm-fixture`, MCP calls created/edited a scene,
    saved a prefab, instantiated it, and read the hierarchy;
  - `unity_testing_run_tests` (via `unity_advanced_tool`, since it is outside
    the direct 80) followed by `unity_testing_get_job` completed an EditMode
    test job `0757fd0222f6` with 1 passed, 0 failed;
  - the server auto-started an isolated daemon and managed batch-gpu worker; no
    GUI was launched.
- Evidence: `docs/evidence/headless/mcp-project-routing-smoke.json`; script:
  `scripts/headless-mcp-smoke.mjs`; guide: `docs/HEADLESS.md`.
- Rust workspace after this change: fmt, Clippy `-D warnings`, **76/76 tests**
  and release build (`cargo build --workspace --release`, 1m33s) pass.
  Evidence: `docs/evidence/headless/rust-checks-mcp-routing.json`.
- The additive Mano tools were subsequently exposed in MCP `tools/list`; see the
  next section. `_meta.project` handles tool execution and test jobs headlessly,
  and MCP clients can also call `mano_project`, `mano_worker`, `mano_resources`,
  `mano_daemon`, `mano_capabilities`, `mano_compile`, `mano_preview_scene` and
  `mano_preview_ui` directly.

### MCP resources routed through `_meta.project`

- `resources/list` and `resources/read` now honor `_meta.project` using the same
  supervisor worker lease as tools: acquire lease → per-call runtime endpoint →
  read project context through the worker → release lease. The project name is
  stripped before bridge routing; combining project with an explicit port is
  rejected (list returns empty on errors like upstream; read returns an MCP
  error with the reason). 
- Verified with a real `manou mcp serve` process and an automatically started
  batch worker:
  - a unique `Assets/MCP/Context/<category>.md` file was created;
  - `resources/list` with `_meta.project` returned the category URI
    `unity-context://<category>`;
  - `resources/read` returned the Markdown marker (90 bytes of text);
  - no GUI editor or prior `unity_select_instance` was needed; the temporary
    context file was removed afterward.
- Evidence: `docs/evidence/headless/mcp-resource-routing-smoke.json` and
  `docs/evidence/headless/mcp-project-routing-smoke.json` (current main smoke
  run: 42 recorded steps / 63 assertions). Rust checks at that checkpoint:
  77/77 tests, release 1m48s:
  `docs/evidence/headless/rust-checks-mcp-resources.json`.

### Additive Mano tools exposed through MCP

- MCP `tools/list` now returns **89 tools**: the pinned 80 upstream tools remain
  byte-for-byte unchanged, followed by nine additive Mano tools present in
  `manifests/mano-tools.json`:
  - `mano_project`: catalog `add`, `list`, `remove`, `refresh`.
  - `mano_worker`: `start`, `stop`, `status`, `restart`, `switch`; `drain` returns
    an explicit not-implemented error (stop already refuses active leases).
  - `mano_resources`: daemon-wide or project worker process trees/memory.
  - `mano_daemon`: `status`, `start`, `stop`; `reload` returns an explicit
    not-implemented error.
  - `mano_capabilities`: embedded matrix summary, blocked entries, tool counts.
  - `mano_compile`: waits for compile and returns diagnostics; `baseline`
    comparison is rejected as not implemented rather than silently ignored.
  - `mano_preview_scene`: native offscreen camera preview returned as an MCP
    image block plus provenance metadata; `approximateOverlay` is explicitly
    rejected.
  - `mano_preview_ui` (Phase 6): native UI preview for uGUI prefab/scene input
    (Canvas modes) and UI Toolkit UIDocument prefab/scene input; for each
    requested size returns an MCP PNG image block + per-size metadata.
    Non-default state variants are rejected, and runtime-panel interaction
    beyond editor snapshots is not implemented.
  - `mano_preview_runtime` (Phase 6): enters Play Mode on the managed worker,
    captures an offscreen camera frame while playing, and restores the stopped
    state. Project-only interactive Editor Play Mode input remains rejected with
    structured `mode_required`/`interactive_player`; interactive windowed-player
    keyboard input was later implemented for `playerExe` (see D-047).
- The two later-phase reserved tools (`mano_doctor`, `mano_benchmark`) remain
  unexposed until implemented. The contract-only updater and tools-list tests
  explicitly allow only these nine additive names.
- MCP stdio smoke (real `manou mcp serve`, 2026-12-23) verified the eight
  additive tools exposed at that checkpoint (before `mano_preview_runtime`) over
  the same session that did scene/prefab edits, native previews at five sizes,
  50 warmed captures, color assertions, batch-cpu no-GPU guard and an EditMode
  test: `mano_project list/refresh`, `mano_worker status/switch`,
  `mano_resources` (process tree/RSS), `mano_daemon status`,
  `mano_capabilities`, `mano_compile` and `mano_preview_scene` all succeeded.
  The latest run also calls the ninth tool on batch-cpu and verifies structured
  `gpu_required`/`playModeRestored:true` with `isPlaying:false` afterward:
  **42 recorded steps, 63 assertions, EditMode job succeeded (1 passed,
  0 failed)**. The ninth tool's positive runtime capture and lifecycle coverage
  is in the runtime preview smoke below.
  Evidence: `docs/evidence/headless/mcp-project-routing-smoke.json` and
  `docs/evidence/phase-6/scene-preview-smoke.json`.
- Dedicated UI preview smoke: **61 assertions**, including approximate
  labeling, TMP pixel assertions, UI Toolkit prefab+scene support and the
  active-scene guard. Evidence:
  `docs/evidence/phase-6/ui-prefab-preview-smoke.json` and
  `docs/evidence/phase-6/ui-toolkit-preview.json`.
- Rust workspace checks after adding the tools/previews: fmt, Clippy
  `-D warnings`, **77/77 tests** and release build (1m29s) pass. Evidence:
  `docs/evidence/phase-6/rust-checks-ui-preview.json`.
- Node-vs-Rust differential oracle re-run with the additive tool filter:
  **349/349 tools, 36/36 focused cases, 3/3 checks pass**
  (`docs/evidence/phase-2/differential-report.json`). The differential's
  `tools-list` check compares only the 80 pinned upstream tools and separately
  requires exactly the nine implemented Mano names.

## Phase 6 — Native previews (in progress)

State: **IN_PROGRESS**. First verified slice is scene camera preview through
MCP stdio:

- `mano_preview_scene` (project, optional camera, size, approximateOverlay):
  acquires a project worker lease, invokes the native offscreen
  `Camera.Render` → `RenderTexture` path (`graphics/game-capture`), returns a
  real PNG image content block plus metadata marked
  `manoPreview.kind = "scene-camera-capture"` and
  `runtimeFrame = false` (not a runtime frame and not an approximate overlay).
- Verified at **1280x720 (720p), 1920x1080, 2560x1440, 3840x2160 (4k) and
  3440x1440 (ultrawide)**: PNG signature and IHDR dimensions decoded for each;
  exactly one image block; camera serialized state equal before/after; saved
  scene asset SHA-256 unchanged; `approximateOverlay:true` rejected.
- Pixel-color assertion: camera temporarily set to solid clear color pure green
  with `m_CullingMask=0`; a 160x90 capture decoded to RGB corner and center
  pixels **[0,255,0]** in both. Exact serialized camera state was restored and
  the saved scene hash stayed unchanged.
- Repeated-capture growth check: 5 warm-up + **50 warmed 320x180 captures**;
  worker process-tree RSS went from 4,305,432,576 to 4,356,100,096 bytes
  (**delta 50,667,520 bytes**, threshold 96 MiB) while every capture returned one
  image block.
- MCP smoke total after these checks: **35 recorded steps / 53 assertions**, with
  EditMode test job still 1 passed / 0 failed.
- Evidence: `docs/evidence/phase-6/scene-preview-smoke.json`; MCP smoke steps in
  `docs/evidence/headless/mcp-project-routing-smoke.json`. Capability matrix:
  `mano_preview_scene` moved to `verified` (`batch-gpu`).
- Environment: Unity 6000.6.0f1 batch-gpu managed worker, plugin 2.42.0,
  protocol 3, isolated supervisor instance, no interactive Editor window.
- `batch-cpu` no-GPU behavior verified: after `mano_worker` switched the
  project to batch-cpu (generation 2, `-nographics`), both `mano_preview_scene`
  and direct `unity_graphics_game_capture` returned structured
  `code:"gpu_required", requiredMode:"batch-gpu"` with a safe alternative and no
  image. Plugin guards all offscreen capture entry points. Evidence:
  `docs/evidence/phase-6/no-gpu-capture.json`.
- MCP smoke total after the no-GPU phase: **42 recorded steps / 63 assertions**
  after the UI tool, runtime GPU guard and MCP resource routing tests were added.

### Native UI preview (`mano_preview_ui`, uGUI + TMP + UI Toolkit prefab/scene)

- Additive bridge routes `preview/ui` and deferred `preview/uitk` (plugin
  `MCPPreviewCommands`, **342 total plugin routes** = 338 upstream + 4 Mano
  additive) and MCP tool `mano_preview_ui`. The tool accepts `project`, exactly
  one of `prefab` or `scene`, `sizes` (1..8 size strings, total <= 67,108,864
  pixels) and default `state`; it acquires project leases and returns one PNG
  image block + metadata per requested size.
- Native isolation: for prefab input the plugin creates a temporary additive
  scene, makes it active only for the capture and instantiates the prefab copy;
  for scene input it rejects an already-open source scene, opens the source
  scene additively as an isolated copy and makes it temporarily active. Active
  ScreenSpaceOverlay canvases on the copy are converted to ScreenSpaceCamera
  with a private preview camera; canvas/layout (+ optional TMP mesh rebuild by
  reflection) are forced; the capture goes through a real RenderTexture. Cleanup
  destroys preview-only objects, restores RenderTexture.active and the previous
  active scene, and closes the copy without saving. Source prefab and scene files
  are never saved or rewritten.
- Verified via real MCP stdio (`scripts/headless-ui-preview-smoke.mjs`,
  **61 assertions**):
  - prefab input with `sizes:["320x180","1280x720"]` returned exactly **2 PNG
    image blocks** with decoded IHDR 320x180/1280x720 and `manoPreview.kind =
    "ui-prefab-capture"`, `runtimeFrame:false`, prefab path and requestedSize;
  - 1280x720: corner pixel black `[0,0,0]`; 640x360 centered magenta Image
    interior `[255,0,255]`; centered legacy `UI Text` produced **220 sampled
    white pixels** in the label region; at 320x180 the swatch covers the
    viewport and the corner decoded `[255,0,255]`;
  - scene input (after switching to a different scene): 2 PNG blocks with
    `ui-scene-capture` metadata, same black/magenta/white pixel checks, the
    previous active scene restored, no PreviewCanvas/preview-only objects in the
    restored scene and source file hashes unchanged;
  - previewing the currently open scene returns structured
    `scene_already_open`; missing prefab/scene returns `asset_not_found`;
    non-default state is rejected, not silently ignored.
  - Overlay-canvas conversion is now labeled faithfully: each Mano metadata
    block for both inputs carries `approximate:true`,
    `convertedOverlayCanvases:1` and an approximationReason explaining that the
    ScreenSpaceOverlay canvas was converted to ScreenSpaceCamera on the
    isolated copy for camera capture; it is not an exact composed Game View
    overlay capture. (ScreenSpaceCamera/WorldSpace-native canvases would report
    approximate:false.)
- TMP verified (optional installed dependency): with TMP Essential Resources
  present, a TMP label created under the uGUI canvas using LiberationSans SDF
  rendered **189 sampled white pixels** in both the prefab and scene preview
  images. The smoke first ensures TMP resources exist by importing the official
  `TMP Essential Resources.unitypackage` through native
  `AssetDatabase.ImportPackage` (not hand-written TMP YAML); this fallback was
  exercised from a fixture with no TMP assets and passed. Initial probes without
  TMP resources failed inside `TMP_Settings` (CreateFontAsset returned
  null/NullReferenceException) and are not claimed. Custom TMP fonts, fallback
  fonts, sprite assets and rich-text states remain unverified.
  Evidence: `docs/evidence/phase-6/tmp-fixture-verification.json`.
- UI Toolkit preview verified for **prefab and additive scene** inputs: when the
  uGUI route finds UIDocument-only content on an isolated copy it returns
  `ui_toolkit_required`; the MCP server retries through the deferred
  `preview/uitk` route (plugin `CaptureUiToolkitDeferred`). The deferred route
  copies PanelSettings per source asset, redirects
  `PanelSettings.targetTexture` to a RenderTexture, reattaches UIDocuments,
  waits 10 editor update frames, reads PNG RGBA pixels and cleans up the
  additive copy. Verified with a UXML fixture, native PanelSettings/UIDocument
  prefab and a UIDocument scene at **320x180 and 640x360**:
  - background pixel decoded `[0,0,255]` (blue root);
  - yellow Label text produced **426 sampled pixels** at both sizes;
  - metadata `kind:"ui-toolkit-prefab-capture"` /
    `"ui-toolkit-scene-capture"`, `renderer:"ui-toolkit"`,
    `runtimeFrame:false`, `approximate:false`, `convertedOverlayCanvases:0`;
  - prefab, scene, UXML and PanelSettings SHA-256 values unchanged after
    capture; scene input restored the previous active scene with no leaked
    capture objects.
- Prefab preview requires a named active scene; from an untitled/unsaved active
  scene the routes return structured `active_scene_unsaved` with a
  safeAlternative instead of Unity's generic additive-scene failure. The smoke
  asserts this guard before saving a scratch scene for the UI Toolkit fixture.
- Evidence: `docs/evidence/phase-6/ui-prefab-preview-smoke.json` (61 assertions)
  and `docs/evidence/phase-6/ui-toolkit-preview.json`. Matrix:
  `mano_preview_ui` = `implemented_unverified` (uGUI and UI Toolkit
  prefab+scene plus TMP tested; non-default state variants and runtime-panel
  interaction not yet verified).
### Managed Play Mode runtime preview (`mano_preview_runtime`, capture slice)

- Exposed as the ninth additive MCP tool. The server orchestrates existing
  native routes: read `unity_editor_state`, enter Play Mode with
  `unity_play_mode`, poll state until `isPlaying:true` and `isCompiling:false`
  across the domain reload, wait `settleMs`, call `unity_graphics_game_capture`,
  then stop Play Mode and poll until `isPlaying:false`. Bridge calls retry
  around reload transient failures; an already-playing worker is left running.
- The returned capture carries `manoPreview` metadata:
  `kind:"runtime-camera-capture"`, `runtimeFrame:true`, `playMode:true`,
  `captureMethod:"Camera.Render offscreen"`, `composedGameView:false`,
  `interactive:false`, `enteredPlayMode`, `stoppedPlayModeByTool`,
  `preExistingPlayMode`, `stateRestored`, `requestedSize`, `camera`, `project`
  and `settleMs`.
- `interactive:true` returns structured
  `mode_required`/`requiredMode:"interactive_player"` with a safeAlternative
  and never enters Play Mode. Non-capture actions return structured
  `invalid_input`.
- Verified via real MCP stdio and CLI with a generated runtime script
  (`scripts/headless-runtime-preview-smoke.mjs`, **34 assertions**): an edit-time
  preview of a solid-black camera produced `[0,0,0]`; the running `Start()`
  ticker changed `Camera.main` background to magenta; the 320x180 runtime image
  decoded `[255,0,255]` with 14,400 sampled magenta pixels; metadata asserted
  the runtime/restore flags; saved scene SHA-256 was unchanged; a subsequent
  `unity_editor_state` call confirmed `isPlaying:false`. The smoke also asserted
  `tools/list` = 80 upstream + 9 additive (89 total), and that interactive
  rejection did not start Play Mode.
- The same smoke verifies `manou preview runtime --size 320x180 --settle-ms
  1500 --json`: a saved PNG with magenta corner `[255,0,255]`, metadata
  `runtimeFrame:true`/`composedGameView:false`/`enteredPlayMode:true`/
  `stoppedPlayModeByTool:true`/`stateRestored:true`, and worker state returning
  to `isPlaying:false`; `manou preview runtime --interactive --json` exits 4
  with an interactive-player error and does not start Play Mode (8 of the 34
  assertions are CLI runtime checks).
- Lifecycle hardening verified by the same smoke: calling the tool while Play
  Mode was already running captured a magenta frame and left Play Mode running
  (`preExistingPlayMode:true`, `enteredPlayMode:false`,
  `stoppedPlayModeByTool:false`, `stateRestored:true`); a missing-camera capture
  returned structured `runtime_capture_failed` without an image and the tool
  still stopped the Play Mode it had entered.
- Batch-cpu guard verified on both frontends: with a `-nographics` worker,
  `mano_preview_runtime` and `manou preview runtime` entered Play Mode, capture
  returned structured top-level `gpu_required`/`requiredMode:"batch-gpu"` with
  `playModeRequested:true` and `playModeRestored:true`, and
  `unity_editor_state` reported `isPlaying:false`. The CLI exited 4. Evidence:
  `docs/evidence/phase-6/runtime-nogpu-guard.json`; the main MCP smoke also
  asserts the MCP form (`docs/evidence/headless/mcp-project-routing-smoke.json`).
- Composed-frame probe: upstream `unity_screenshot_game` (ScreenCapture) in the
  batch-gpu Play Mode worker returned its scheduling message but wrote no file
  after 3 seconds. A standalone player built for the fixture captured its own
  screenshot successfully: with `-batchmode -force-d3d11` it wrote only black
  pixels, but a short-lived **explicit windowed player** with `-force-d3d11`
  produced a real composed 320x1080 frame (magenta camera background, blue
  runtime-created uGUI overlay; 64,800 sampled magenta and 21,600 sampled blue
  pixels). The player auto-quit; no Unity Editor GUI was opened. Evidence:
  `docs/evidence/phase-6/screencapture-batch-probe.json` and
  `docs/evidence/phase-6/player-frame-smoke.json`. That player path is now
  productized: the Unity package ships `Runtime/ManoPlayerCapture.cs`
  (`Mano.UnityMcp.Runtime`) and `manou player capture` launches a helper-built
  player, waits for the composed PNG, checks the player exit and prints JSON.
  The MCP `mano_preview_runtime` tool also exposes this path via `playerExe`
  (windowed D3D11 helper-built player); without `playerExe` it uses editor Play
  Mode camera capture. 
- Evidence: `docs/evidence/phase-6/runtime-preview-smoke.json` (34 assertions),
  `docs/evidence/phase-6/runtime-nogpu-guard.json`,
  `docs/evidence/phase-6/screencapture-batch-probe.json`,
  `docs/evidence/headless/mcp-project-routing-smoke.json` (42 steps / 63
  assertions), `docs/evidence/phase-8/player-capture-helper-smoke.json` (17
  assertions), `docs/evidence/phase-6/rust-checks-mcp-player-capture.json`
  (fmt/Clippy, **77/77 tests**, release 2m02s) and
  `docs/evidence/phase-6/rust-checks-runtime-hardening.json` (fmt/Clippy,
  **77/77 tests**, release 1m36s; earlier runtime evidence:
  `rust-checks-runtime-preview.json`). Matrix:
  `mano_preview_runtime` = `implemented_unverified` because interactive
  player/input driving and URP/HDRP runtime matrices remain unverified; the
  shipped helper plus CLI/MCP playerExe modes provide composed player frames and
  the MCP tool labels that path `composedGameView:true`.
- Player frame harness (`scripts/headless-player-frame-smoke.mjs`, **10
  assertions**): create the fixture scene/runtime capture script, build a
  StandaloneWindows64 Release player, launch it (batchmode + explicit windowed
  D3D11 attempts), decode the player's own ScreenCapture PNG and verify the
  composed camera+uGUI pixels. Evidence:
  `docs/evidence/phase-6/player-frame-smoke.json`. This also verifies a real
  player launch for Phase 8, with the caveat that the composed frame required
  the explicit windowed D3D11 run.
- Still required for Phase 6: non-default presenter states, productized
  player-frame/interactive path, preview caching/cleanup, and URP/HDRP
  verification matrices.
- Discovered and fixed while adding the color probe: a dirty scene before an
  EditMode run makes Unity Test Framework call
  `SaveCurrentModifiedScenesIfUserWantsTo`, which blocks the batch worker on a
  modal dialog. Plugin `MCPTestRunnerCommands.RunTests` now refuses early in
  batch mode with structured `scene_dirty` + `dirtyScenes` + `safeAlternative`
  instead of hanging. Verified through MCP: the refused call returned
  `isError=true` / `code=scene_dirty` in 60 s timeout; after `unity_scene_save`
  the same test job succeeded 1 passed / 0 failed. Evidence:
  `docs/evidence/headless/test-runner-dirty-scene-guard.json`.
- Additive preview work (through the runtime capture slice) increased MCP
  tools/list to **89**; the MCP stdio integration test for additive tools
  expects 9 implemented Mano tools, and the differential tools-list check allows
  exactly those nine additive names.


### Phase 5 checkpoint (headless scope PASS)
- Relevant earlier commits: server `739b145` (batch smoke), `093d1cb` (matrix
  promotion, edge cases, structured mode/CLI exit code); plugin `4e8ea2d`
  (`mode_required` for selection focus); plugin matrix/identity commits
  `db6469c`, `6480f16`, `04fb9bd`, `54633fd`.
- Full upstream **GUI** parity still has the single blocked visual route; do not
  claim full GUI parity. Headless scene/prefab/test workflows are verified.

### Phase 5 checkpoint (historical partial)
- The initial partial checkpoint was `da70ee0`/`54633fd`; superseded by the
  evidence and matrix results above.

## Rust test count at Phase 4 close

`scripts/check.ps1 -SkipRelease` PASS: fmt check, Clippy `-D warnings`, workspace
tests **74/74 pass** (72 previous + 2 supervisor metrics tests). No tests were
skipped or ignored. The `mano_supervisor` crate gained 5 tests total (3 catalog
from Phase 1, 2 new metrics tests). Evidence: `docs/evidence/phase-4/rust-checks.json`.

### Phase 4 checkpoint — server
- Server commit: `a9953888d82af281d1fcb44bad9de5aaeb28e58c` — `feat(worker-lifecycle): implement shared supervisor and compilation recovery`.
- Plugin: `c853d07575ef308352cd1e1e80a3e6df4f638d13`.
- Release build PASS: `cargo build --workspace --release` in 1m 53s on 1.95.0-x86_64-pc-windows-gnu.
- Next phase: Phase 5 — native authoring parity and package identity migration.

## Phase 7 — Advanced native parity (in progress: diagnostics, physics/particles, audio/globals, core utilities)

- Started the Phase 7 advanced-family audit with the CLI advanced-tool gateway
  on an isolated batch-gpu worker. Smoke:
  `scripts/headless-advanced-diagnostics-smoke.mjs` — **18 assertions passed**,
  evidence `docs/evidence/phase-7/advanced-diagnostics-smoke.json`.
  - `unity_profiler_stats`: returned drawCalls/triangles/frameTime/render,
    texture/VBO and screenResolution fields with the edit-mode note
    (`isPlaying:false`).
  - `unity_profiler_memory`: returned positive total allocated/reserved memory,
    Mono used/heap, graphics-driver and temp-allocator figures.
  - `unity_profiler_analyze`: returned memory/rendering/profiler/sceneComplexity
    sections, suggestions and suggestion count.
  - `unity_settings_player`: returned company/product/version, scripting backend
    and color space (already verified in Phase 5; used as context).
  - `unity_playerprefs_set/get/delete`: string (`alpha`), int (`42`) and float
    (`1.5`) values round-tripped; delete reported `existed:true`; subsequent get
    reported `exists:false`; all unique keys were removed.
- Physics and particles family smoke:
  `scripts/headless-physics-particles-smoke.mjs` — **16 assertions passed**,
  evidence `docs/evidence/phase-7/physics-particles-smoke.json`. A disposable
  named scene held a fresh Cube (BoxCollider) and a created particle system;
  the worker's unsaved state was discarded on stop.
  - `unity_physics_raycast`: ray from (0,5,0) toward (0,-1,0) hit the cube at
    point (0,0.5,0), normal (0,1,0), distance 4.5 and colliderType BoxCollider.
  - `unity_physics_overlap_sphere` (radius 1.1) and
    `unity_physics_overlap_box` (half extents 1) both returned the cube collider.
  - `unity_physics_collision_matrix` returned Default/UI layer rows.
  - `unity_particle_create` created `ManoAdvParticles`; `unity_particle_info`
    reported duration 2/lifetime 1/speed 2/size 0.2/maxParticles 50 and shape
    Cone; `unity_particle_set_main` (loop/startSpeed/maxParticles),
    `unity_particle_set_emission` (enabled/rateOverTime) and
    `unity_particle_set_shape` (Sphere/radius) reported updates and were
    confirmed by a second `unity_particle_info`; `unity_particle_playback`
    accepted play and stop.
- Audio and physics-global smoke:
  `scripts/headless-audio-settings-smoke.mjs` — **18 assertions passed**,
  evidence `docs/evidence/phase-7/audio-settings-smoke.json`.
  - `unity_audio_info` returned source/listener counts and global volume;
    `unity_audio_create_source` created `ManoAdvAudioSource` (volume 0.4,
    pitch 1.5, loop true, playOnAwake false, spatialBlend 0.5) and the next
    `unity_audio_info` listed it with those properties.
  - `unity_audio_set_global` volume 0.5 + pause true returned paused true and
    `audio_info` showed volume 0.5; volume 1 + pause false restored it.
  - `unity_physics_set_gravity` read baseline (0,-9.81,0), set (0,-5,0),
    confirmed readback and restored (0,-9.81,0).
  - `unity_physics_set_collision_layer` Default/UI ignore=true removed the pair
    from both collision-matrix rows; ignore=false restored the Default row to
    the exact baseline.
- Terrain family smoke: `scripts/headless-terrain-smoke.mjs` — **18 assertions
  passed**, evidence `docs/evidence/phase-7/terrain-smoke.json`.
  - `unity_terrain_create` built a 200x100x200 terrain with 65 heightmap
    resolution and a TerrainData asset at the requested Assets path;
    `unity_terrain_info` and `unity_terrain_list` returned the created active
    terrain (size/resolution/draw flags/material type).
  - `unity_terrain_flatten` 0.25 → `unity_terrain_get_height` at the world center
    reported about 25 units; `unity_terrain_set_height` 0.8 → about 80;
    `unity_terrain_raise_lower` +0.1 smooth → about 90.
  - `unity_terrain_set_heights_region` with a nested 2x2 array at xBase/yBase 10
    reported pointsSet 4; `unity_terrain_get_heights_region` returned a **flat**
    row-major [0.1,0.2,0.3,0.4] array (startX/startZ 10, 2x2), and
    `unity_terrain_get_height` reported about 10 units at the written sample.
  - `unity_terrain_get_steepness` at world (50,50) returned normalized
    x/z 0.25/0.25, a numeric steepness and normal.
  - The generated TerrainData asset was removed after the test; the disposable
    named scene asset remains fixture-only.
- Renderer/LOD and constraint smoke:
  `scripts/headless-lod-constraints-smoke.mjs` — **13 assertions passed**,
  evidence `docs/evidence/phase-7/lod-constraints-smoke.json`.
  - `unity_lod_create` added a 3-level LODGroup to the fixture cube;
    `unity_lod_info` returned lodCount 3, size 1, transition heights
    0.6667/0.3333/0 and renderer counts 1/0/0.
  - `unity_constraint_add` added a PositionConstraint (source, active=true), a
    RotationConstraint (source, active=false) and a source-less ScaleConstraint;
    responses reported constraintType/hasSource correctly.
  - `unity_constraint_info` reported count/type/active/weight/sourceCount for the
    single constraints and for one object holding two constraints.
- Navigation family smoke: `scripts/headless-navigation-smoke.mjs` —
  **13 assertions passed**, evidence
  `docs/evidence/phase-7/navigation-smoke.json`.
  - Created a 20x0.2x20 floor cube, a wall cube and an Empty agent object,
    marked the renderers static with `unity_taglayer_set_static`, then baked:
    `unity_navmesh_bake` produced 58 vertices/26 triangles.
  - `unity_navmesh_info` reported hasNavMesh true, the mesh counts, agentCount/
    obstacleCount transitions and a Humanoid agent type.
  - `unity_navmesh_add_agent` applied speed 2/radius 0.5/height 2 and info showed
    agentCount 1; `unity_navmesh_add_obstacle` added a carving Box obstacle and
    info showed obstacleCount 1 with triangulation 74/34.
  - `unity_navmesh_set_destination` accepted (5,0.1,5); `unity_navmesh_clear`
    left hasNavMesh false/0 vertices/0 triangles while agent/obstacle counts
    stayed 1.
  - Known precondition: without `isStatic` geometry the bake returns success
    with 0 vertices; the smoke marks renderers static explicitly.
- Terrain-tools smoke: `scripts/headless-terrain-tools-smoke.mjs` —
  **17 assertions passed**, evidence
  `docs/evidence/phase-7/terrain-tools-smoke.json`.
  - `unity_terrain_noise` (scale 0.1/amplitude 0.25/2 octaves, non-additive)
    produced an 8x8 region ranging 0.1189–0.2053; `unity_terrain_smooth` at
    radius 4/strength 1 changed the center 5x5 readback.
  - Heightmap raw16 round-trip: export from a 0.3-flattened terrain produced an
    8450-byte file (65×65×2); after flattening to 0.05 (center ≈5 units), import
    restored the center to ≈30 units. The raw file and generated TerrainData were
    removed afterward.
  - `unity_terrain_resize` now returns/read back 120x80x180 at resolution 33
    after the **plugin fix** applying heightmapResolution before width/length.
    Unity rescales TerrainData X/Z when resolution is applied after size; the old
    order produced 60x80x90. Plugin commit `48f0b81`; route registry check passed
    (342 routes). Plugin docs: P-010 and Phase 7 progress note.
  - `unity_terrain_set_settings` (baseMapDist 777, drawHeightmap=false,
    drawTreesAndFoliage=false) was confirmed through terrain_info and restored.
- Terrain asset-workflow smoke:
  `scripts/headless-terrain-assets-smoke.mjs` — **17 assertions passed**,
  evidence `docs/evidence/phase-7/terrain-assets-smoke.json`.
  - Imported a 1x1 PNG via `unity_asset_import`, then `unity_terrain_add_layer`
    created `Assets/TerrainLayers/ManoAdvTerrainAssetsLayer_Layer.terrainlayer`
    with tile size 4x6; terrain_info listed the diffuse texture/size.
  - `unity_terrain_paint_layer` now honors the schema `opacity` parameter
    (plugin fix); opacity 0.25 returned strength 0.25 and the center/radius
    brush; fill and remove-layer behaved and terrain_info returned zero layers.
  - `unity_terrain_add_tree_prototype` registered `Assets/AuthoringCube.prefab`
    (bend 0.5); `unity_terrain_place_trees` manual positions placed exactly three
    trees; `unity_terrain_get_tree_instances` returned them at
    (0.25,0.25)/(0.5,0.5)/(0.75,0.75); clear-trees removed 3 and
    remove-tree-prototype removed the prototype.
  - Generated layer/texture/TerrainData assets were deleted after the test;
    plugin commit `7221690`, route registry unaffected.
- Texture/material/graphics smoke:
  `scripts/headless-graphics-texture-smoke.mjs` — **26 assertions passed**,
  evidence `docs/evidence/phase-7/graphics-texture-smoke.json`.
  - Imported a 1x1 PNG; `unity_texture_info` returned dimensions/importer fields;
    `unity_texture_set_import` reported updates for type/sRGB/readable/mipmap/
    filter/wrap/max-size/compression/aniso and the next info reflected them.
  - `unity_texture_reimport` succeeded; `unity_graphics_texture_info` (preview 0)
    returned RGBA32/dimensions/filter/wrap/aniso/readability and importer fields.
  - `unity_texture_set_sprite` produced Sprite/Single at 64 PPU (readback);
    `unity_texture_set_normalmap` produced NormalMap (readback).
  - `unity_material_create` made a red Standard material; `graphics_material_info`
    read name/shader/renderQueue 2000; `renderer_set_material` assigned slot 0 of
    a Cube; `graphics_renderer_info` listed the material and assetPath.
  - Generated texture and material assets were deleted afterward.
- Sprite-atlas smoke: `scripts/headless-spriteatlas-smoke.mjs` —
  **16 assertions passed**, evidence
  `docs/evidence/phase-7/spriteatlas-smoke.json`.
  - Imported and Sprite-typed a PNG, created
    `Assets/ManoAdvAtlasSmoke/ManoAdvSmoke.spriteatlas`; info reported empty
    packables, includeInBuild true, texture/packing settings and spriteCount.
  - Add returned the texture packable (totalPackables 1) and info/list reflected
    it; list found the atlas with one packable.
  - Settings updated includeInBuild=false, enableRotation/enableTightPacking,
    padding 8, readable/generateMipMaps/sRGB and Bilinear filter; info readback
    confirmed all values.
  - Remove returned totalPackables 0; delete removed the asset and list returned
    count 0. Generated texture and atlas folder were cleaned up.
- Core bridge/routing utilities smoke: `scripts/headless-core-routing-smoke.mjs` —
  **26 assertions passed**, evidence `docs/evidence/phase-7/core-routing-smoke.json`.
  - Verified on a warm batch-gpu worker with a disposable named scene:
    `unity_editor_ping` (connected/ok, Unity 6000.6.0f1, protocol 3, plugin
    2.42.0, project/session fields), `unity_editor_state` (idle edit mode,
    Unity version, code-execution metadata), `unity_project_info`
    (product/company/version, Unity, Built-in pipeline, Mono2x, asset count,
    build scenes), `unity_queue_info` (queue counts, protocol 3, session and
    result-cache fields) and `unity_get_compilation_errors` (clean state).
  - `unity_execute_code` logged and returned a unique marker;
    `unity_console_log` saw it and `unity_console_clear` removed it from the
    following log read. `unity_list_advanced_tools` returned 296 advanced tools
    across categories; `unity_get_project_context` returned enabled/metadata;
    `unity_agents_list` returned agent records; `unity_list_instances` found
    the live bridge.
  - `unity_undo` removed a newly created cube from a hierarchy readback;
    `unity_redo` restored it. Undo/redo messages were success responses.
  - Limitations: GUI-only operations, screenshot/sceneview capture, instance
    selection, agent-log detail and long-running Play Mode states were not
    exercised; large payload fields were checked structurally and for the
    specific markers above.
- Matrix promotions (native batch-gpu evidence): `unity_profiler_stats`,
  `unity_profiler_memory`, `unity_profiler_analyze`, `unity_playerprefs_get`,
  `unity_playerprefs_set`, `unity_playerprefs_delete`,
  `unity_physics_raycast`, `unity_physics_overlap_sphere`,
  `unity_physics_overlap_box`, `unity_physics_collision_matrix`,
  `unity_particle_create`, `unity_particle_info`, `unity_particle_set_main`,
  `unity_particle_set_emission`, `unity_particle_set_shape`,
  `unity_particle_playback`, `unity_audio_info`, `unity_audio_create_source`,
  `unity_audio_set_global`, `unity_physics_set_gravity`,
  `unity_physics_set_collision_layer`, `unity_terrain_create`,
  `unity_terrain_info`, `unity_terrain_list`, `unity_terrain_flatten`,
  `unity_terrain_get_height`, `unity_terrain_set_height`,
  `unity_terrain_raise_lower`, `unity_terrain_set_heights_region`,
  `unity_terrain_get_heights_region`, `unity_terrain_get_steepness`,
  `unity_lod_create`, `unity_lod_info`, `unity_constraint_add`,
  `unity_constraint_info`, `unity_navmesh_bake`, `unity_navmesh_info`,
  `unity_navmesh_add_agent`, `unity_navmesh_add_obstacle`,
  `unity_navmesh_set_destination`, `unity_navmesh_clear`,
  `unity_terrain_noise`, `unity_terrain_smooth`, `unity_terrain_resize`,
  `unity_terrain_set_settings`, `unity_terrain_export_heightmap`,
  `unity_terrain_import_heightmap`, `unity_terrain_add_layer`,
  `unity_terrain_paint_layer`, `unity_terrain_fill_layer`,
  `unity_terrain_remove_layer`, `unity_terrain_add_tree_prototype`,
  `unity_terrain_place_trees`, `unity_terrain_get_tree_instances`,
  `unity_terrain_clear_trees`, `unity_terrain_remove_tree_prototype`,
  `unity_texture_info`, `unity_texture_set_import`, `unity_texture_reimport`,
  `unity_texture_set_sprite`, `unity_texture_set_normalmap`,
  `unity_graphics_texture_info`, `unity_material_create`,
  `unity_graphics_material_info`, `unity_renderer_set_material`,
  `unity_graphics_renderer_info`, `unity_spriteatlas_create`,
  `unity_spriteatlas_info`, `unity_spriteatlas_list`, `unity_spriteatlas_add`,
  `unity_spriteatlas_remove`, `unity_spriteatlas_settings`,
  `unity_spriteatlas_delete`, `unity_editor_ping`, `unity_editor_state`,
  `unity_project_info`, `unity_queue_info`, `unity_get_compilation_errors`,
  `unity_execute_code`, `unity_console_log`, `unity_console_clear`,
  `unity_list_advanced_tools`, `unity_get_project_context`, `unity_agents_list`,
  `unity_list_instances`, `unity_undo` and `unity_redo` are now **verified**
  (`verified` 207, `implemented_unverified` 152, `unverified` 2, `blocked` 1).
- Reconciled the additive Mano MCP management tools against existing native/MCP
  evidence: `mano_project` (list/refresh), `mano_worker` (status/switch),
  `mano_resources` (project resource/process tree), `mano_daemon` (status),
  `mano_capabilities` (matrix summary), `mano_compile` (wait compiled),
  `mano_preview_ui` (uGUI/TMP and UI Toolkit previews) and
  `mano_preview_runtime` (editor Play Mode offscreen capture and explicit
  windowed-player composed frame). Evidence: 
  `docs/evidence/headless/mcp-project-routing-smoke.json`,
  `docs/evidence/headless/mcp-resource-routing-smoke.json`,
  `docs/evidence/phase-6/ui-prefab-preview-smoke.json`,
  `docs/evidence/phase-6/ui-toolkit-preview.json`,
  `docs/evidence/phase-6/runtime-preview-smoke.json`,
  `docs/evidence/phase-8/player-capture-helper-smoke.json` plus the
  `scripts/headless-*` MCP/UI/runtime smoke sources. Final matrix:
  **verified 215, implemented_unverified 144, unverified 2, blocked 1**.
- Core extras smoke: `scripts/headless-core-extras-smoke.mjs` — **37 assertions
  passed**, evidence `docs/evidence/phase-7/core-extras-smoke.json`.
  - EditorPrefs set/get/delete round-tripped string/int/float/bool under unique
    keys and cleaned them up.
  - Memory status/breakdown/top-assets read built-in Unity data (332.2 MB
    allocated summary, 348 scanned assets, 5 top assets); memory snapshot
    correctly returned the structured `com.unity.memoryprofiler` package-absent
    guard and was not promoted.
  - Anonymous agent log returned 48 action entries; profiler enable/disable and
    Frame Debugger enable/disable toggled cleanly and were restored.
  - Mesh info reported Cube 24 vertices/12 triangles/normals/bounds; graphics
    asset-preview and prefab-render for the same prefab returned image+text
    content whose PNGs decoded at 128x128 (1,874 bytes, 55 sampled unique
    colors, non-transparent) for one asset/size — not a golden-image check.
  - Promoted 12 tools: `unity_editorprefs_get`, `unity_editorprefs_set`,
    `unity_editorprefs_delete`, `unity_memory_status`,
    `unity_memory_breakdown`, `unity_memory_top_assets`, `unity_agent_log`,
    `unity_profiler_enable`, `unity_debugger_enable`,
    `unity_graphics_mesh_info`, `unity_graphics_asset_preview`,
    `unity_graphics_prefab_render`. Final matrix: **verified 227,
    implemented_unverified 132, unverified 2, blocked 1**.
  - Not exercised: profiler frame data/Frame Debugger events (need a rendered
    Play Mode frame), memory snapshot (package absent), deep profiling, other
    mesh forms/assets/sizes and pixel-accurate preview comparisons.
- Optional packages and worker readiness (phase-7):
  - `scripts/new-optional-packages-fixture.ps1` copies an imported fixture
    and adds ProBuilder 6.1.4, Input System 1.20.2, Memory Profiler 1.2.2 and
    MPPM 3.0.0; Shader Graph 17.6.0 arrives as a ProBuilder dependency.
  - The first worker launch exposes a supervisor readiness race fixed in
    `crates/mano-supervisor/src/daemon.rs`: authenticated capability
    verification now gets at least 15s and may use the remaining
    `MANO_WORKER_STARTUP_TIMEOUT_MS` startup budget. Full Rust checks pass
    **85/85 tests** (release 1m57s); evidence
    `docs/evidence/phase-7/rust-checks-worker-readiness.json`, decision D-018.
  - `scripts/headless-optional-packages-smoke.mjs` — **38 assertions passed**,
    evidence `docs/evidence/phase-7/optional-packages-smoke.json`. It verifies
    package list/info; ProBuilder cube create/info (6 faces/24 vertices);
    Shader Graph status/list/blank-create/info/200 node types; Input System
    create/info/add-map/add-action/add-binding/remove-action/remove-map;
    MPPM status/info/list-scenarios; and Memory Profiler 1.2.2 snapshot capture
    (returned snapshotPath plus a non-empty .snap file).
  - Promoted 19 tools: `unity_packages_list`, `unity_packages_info`,
    `unity_probuilder_create_shape`, `unity_probuilder_info`,
    `unity_shadergraph_status`, `unity_shadergraph_list`,
    `unity_shadergraph_create`, `unity_shadergraph_info`,
    `unity_shadergraph_get_node_types`, `unity_input_create`,
    `unity_input_info`, `unity_input_add_map`, `unity_input_add_action`,
    `unity_input_add_binding`, `unity_input_remove_action`,
    `unity_input_remove_map`, `unity_mppm_status`, `unity_mppm_info`,
    `unity_mppm_list_scenarios`. Final matrix: **verified 246,
    implemented_unverified 113, unverified 2, blocked 1**.
  - Limits: UMA and Amplify are Asset Store packages and remain unavailable;
    VFX Graph is absent; ProBuilder editing/booleans/export, Shader Graph node
    editing, Input composite bindings, MPPM scenarios/players, package
    add/remove/search and deep optional-package operations remain unverified.
    The snapshot file was sized but not parsed; older Unity namespace fallbacks
    were not run.
- Memory Profiler snapshot fix: `unity_memory_snapshot` now resolves the
  modern `Unity.Profiling.Memory.MemoryProfiler`/`CaptureFlags` API in
  `UnityEngine.CoreModule` before the legacy experimental namespaces. On Unity
  6000.6.0f1 with Memory Profiler 1.2.2 installed, the optional-packages smoke
  returned a `snapshotPath` and observed a non-empty `snapshot_*.snap` file
  (298,909,760 bytes) within 60 seconds, then removed it. The smoke is now
  **38 assertions**; `unity_memory_snapshot` is promoted. Final matrix:
  **verified 301, implemented_unverified 58, unverified 2, blocked 1**.
  Evidence: `docs/evidence/phase-7/optional-packages-smoke.json`; plugin
  decision P-015 and server decision D-029.
- ProBuilder editing smoke: `scripts/headless-probuilder-editing-smoke.mjs` —
  **27 assertions passed**, evidence
  `docs/evidence/phase-7/probuilder-editing-smoke.json`.
  - Extruded face 0 (0.5) → 10 faces/40 vertices with four new faces;
    beveled face boundaries (0.1) → four beveled edges/10 faces; subdivided a
    cube → 24 faces/96 vertices; deleted face 0 → 5 faces/20 vertices;
    translated face 0 by +0.5Y; flipped all six normals.
  - Assigned a Standard-shader material to one face → two submeshes; boolean
    union of two overlapping cubes → editable 20-face result (1.5-unit X bounds)
    with sources retained; combined two cubes → 12 faces/48 vertices;
    probuilderized a primitive cube; centered an offset cube's pivot; exported
    a 24-vertex mesh to an asset that existed on disk.
  - Promoted 12 tools: `unity_probuilder_extrude_faces`,
    `unity_probuilder_bevel_edges`, `unity_probuilder_subdivide`,
    `unity_probuilder_delete_faces`, `unity_probuilder_translate_faces`,
    `unity_probuilder_flip_normals`, `unity_probuilder_set_face_material`,
    `unity_probuilder_boolean`, `unity_probuilder_combine`,
    `unity_probuilder_probuilderize`, `unity_probuilder_center_pivot`,
    `unity_probuilder_export_mesh`. Final matrix: **verified 258,
    implemented_unverified 101, unverified 2, blocked 1**.
  - Not exercised: boolean subtract/intersect, source-deletion mode, polygon/
    UV/vertex-color/material-blend editing, collider options, mesh reimport,
    other shapes/pipelines and GUI workflows.
- Shader Graph editing / Input composite smoke:
  `scripts/headless-shadergraph-editing-smoke.mjs` — **28 assertions passed**,
  evidence `docs/evidence/phase-7/shadergraph-editing-smoke.json`.
  - Blank graph → empty nodes; open succeeded; subgraph catalog returned 43
    entries. Added Add and Multiply nodes, observed node+slot objects, connected
    Add output slot 2 to Multiply input slot 0, read the exact edge tuple,
    changed `m_Precision` to 1, disconnected (1 edge removed), removed Multiply
    (8→4 objects) and Add (4→0 objects); graph stayed loadable between edits.
  - Input System: created an asset, added Value action Move, added a 2DVector
    WASD composite with four keyboard parts; info returned bindingCount 5 and
    the composite/part data.
  - Promoted 10 tools: `unity_shadergraph_open`,
    `unity_shadergraph_list_subgraphs`, `unity_shadergraph_get_nodes`,
    `unity_shadergraph_get_edges`, `unity_shadergraph_add_node`,
    `unity_shadergraph_remove_node`, `unity_shadergraph_connect`,
    `unity_shadergraph_disconnect`, `unity_shadergraph_set_node_property`,
    `unity_input_add_composite_binding`. Final matrix: **verified 268,
    implemented_unverified 91, unverified 2, blocked 1**.
  - Limits: one blank targetless graph, Add/Multiply nodes and one edge;
    URP-target templates, Property-node binding, graph compile/rendering,
    incompatible/cyclic connections, wildcard disconnects, one 2DVector
    composite (no 1DAxis/runtime input) and GUI interaction were not tested.
- MPPM smoke: `scripts/headless-mppm-smoke.mjs` — **22 assertions passed**,
  evidence `docs/evidence/phase-7/mppm-smoke.json`.
  - Verified info/status and four player slots; created a uniquely named
    Host scenario with one Client virtual editor (listing revealed MainEditor +
    VirtualEditor0 instances); activated it; activated player 2
    (`NotLaunched→Launching`), observed listing, deactivated back to
    `NotLaunched`; started with `enterPlayMode:false` (status `Running`) and
    stopped with `exitPlayMode:false` (status not running, clones NotLaunched).
  - Promoted 7 tools: `unity_mppm_create_scenario`,
    `unity_mppm_activate_scenario`, `unity_mppm_start`, `unity_mppm_stop`,
    `unity_mppm_list_players`, `unity_mppm_activate_player`,
    `unity_mppm_deactivate_player`. MPPM is now 10/10 tools verified. Final
    matrix: **verified 275, implemented_unverified 84, unverified 2, blocked 1**.
  - Limits: batch-gpu mode with Play Mode entry skipped; no Multiplayer Roles,
    separate virtual-editor process/window inspection, interactive input,
    other roles/slots or restart persistence checks.
- Terrain details/holes/grid smoke:
  `scripts/headless-terrain-details-holes-grid-smoke.mjs` — **22 assertions
  passed**, evidence
  `docs/evidence/phase-7/terrain-details-holes-grid-smoke.json`; Rust checks
  85/85 (release 2m19s), evidence
  `docs/evidence/phase-7/rust-checks-terrain-holes.json`; decision D-019.
  - Fixed `terrain/set-holes` to apply the documented xBase/yBase/2D-holes
    region (server flattens/validates; plugin applies start/width/height and
    keeps the circle fallback). Readback after the mixed 2x2 region:
    True,False,False,True at holes resolution 128 with two holes cut; the circle
    fill path still succeeds.
  - Fixed script-created TerrainData detailResolution: create/grid now call
    `SetDetailResolution(1024, 16)` and add-detail-prototype defensively
    initializes zero resolution. Before this, paint/scatter returned success but
    stored no cells. After the fix: paint sum 832; seeded scatter 262,167
    painted pixels/sum 1,048,668; clear sum 0.
  - Verified prefab detail prototype add/info, paint-detail detailIndex mapping,
    scatter, clear, 2x2 terrain grid creation (four named tiles, detail
    resolution 1024), and set-neighbors with Terrain neighbor readback
    (left/top/right assigned, bottom none).
  - Promoted 7 tools: `unity_terrain_add_detail_prototype`,
    `unity_terrain_paint_detail`, `unity_terrain_scatter_detail`,
    `unity_terrain_clear_detail`, `unity_terrain_set_holes`,
    `unity_terrain_create_grid`, `unity_terrain_set_neighbors`. Final matrix:
    **verified 282, implemented_unverified 77, unverified 2, blocked 1**.
  - Not exercised: billboard texture details/colors, other brushes/seeds,
    clear-all, holes outside the origin/other resolutions, automatically wired
    grid neighbors, LOD seams/collision, malformed-region HTTP paths (server
    unit tests cover invalid rows).
- URP lighting verification (golden-hour exterior): `scripts/new-urp-lighting-fixture.ps1`
  prepared a disposable URP 17.6.0 fixture; the scene was authored with the
  lighting tools plus editor APIs needed for physical units, exposure/tonemap
  volume and URP shadow settings. Evidence:
  `docs/evidence/phase-7/lighting-smoke.json` (25 artifact assertions),
  `lighting-before-snapshot.json`, `lighting-after-snapshot.json`,
  `lighting-tool-reads.json`, `lighting-audit-summary.json`; validator
  `scripts/check-lighting-evidence.mjs`.
  - Exposure plan: golden-hour, key 8,000 lux, key:fill 4:1, recommended EV100
    11.84 / Unity exposure 2.273e-4, ACES tonemapping. Created Sun_Key_Golden
    (Directional, 8,000 Lux, Soft shadows, rotation 35/-30/0) and
    Fill_Practical_Golden (Point, 100,531 Lumen, range 25, no shadows), both
    Realtime; set Skybox ambient intensity 1 and warm exponential-squared fog;
    created a Realtime reflection probe and light-probe group (27 probes
    populated via execute-code); created a global volume with Tonemapping ACES /
    ColorAdjustments and enabled camera post-processing; assigned a
    LightingSettings asset; set URP shadow cascades 4, soft shadows, distance 80.
  - lighting_audit before edits: score 81, 2 errors (`no-lights`,
    `no-tonemapping`), 3 warnings (`shadow-cascades-low`,
    `no-lighting-settings`, `ssao-missing`). After edits: score **94, 0 errors,
    2 warnings, 1 suggestion, 1 accepted exception**. Resolved:
    no-lights, no-tonemapping, shadow-cascades-low, no-lighting-settings.
    **Unresolved (reported, not claimed fixed):** `gi-no-static-geometry`
    (Baked GI enabled, nothing marked Contribute GI), `ssao-missing` (no SSAO
    renderer feature), `gi-not-baked` suggestion (no lightmap exists), and
    `no-exposure-control` accepted exception (URP 17 install has no Exposure
    override; postExposure left at 0). No bake/GI markup/SSAO work was done.
  - Promoted 6 tools: `unity_lighting_info`, `unity_lighting_create`,
    `unity_lighting_set_environment`, `unity_lighting_create_reflection_probe`,
    `unity_lighting_create_light_probe_group`, `unity_graphics_lighting_summary`.
    Final matrix: **verified 293, implemented_unverified 66, unverified 2,
    blocked 1**.
  - Limits: the lighting tools do not expose light units/bake type, lighting
    settings, volumes, URP shadow fields or probe positions; those were set via
    `unity_execute_code`. This is a disposable verification scene, not a
    committed production look; no preview render was captured.
- Remaining core utilities smoke:
  `scripts/headless-remaining-core-utilities-smoke.mjs` — **20 assertions
  passed**, evidence
  `docs/evidence/phase-7/remaining-core-utilities-smoke.json`.
  - `unity_shader_list` returned five project shaders (and three filtered
    TextMeshPro results); `unity_shader_get_properties` returned 16 typed
    properties for the first listed shader (TMP Bitmap Custom Atlas).
  - `unity_advanced_tool` proxied `unity_profiler_analyze` (memory analysis,
    four game objects, one suggestion); `unity_execute_menu_item` invoked
    Window/AB Unity MCP/Action History and reported false for a missing menu
    item; `unity_set_object_reference` assigned a Mesh asset to a MeshFilter
    `m_Mesh` field and component-property readback matched the asset path.
  - `unity_playerprefs_delete_all` was intentionally exercised on the
    disposable fixture: a marker written/read before the call was absent after
    it (all fixture PlayerPrefs were wiped).
  - `unity_graphics_game_capture` returned a 128x128 PNG decoded from the image
    block (6,166 bytes, 1,146 sampled unique colors, non-transparent content).
  - Promoted 7 tools: `unity_shader_list`, `unity_shader_get_properties`,
    `unity_advanced_tool`, `unity_playerprefs_delete_all`,
    `unity_execute_menu_item`, `unity_set_object_reference`,
    `unity_graphics_game_capture`. Final matrix: **verified 300,
    implemented_unverified 59, unverified 2, blocked 1**.
  - Headless probes also recorded (not promoted): no active Scene View or
    EditorWindow for scene/window screenshots and graphics scene capture;
    `unity_screenshot_game` scheduled but wrote no PNG in the batch worker;
    `unity_queue_ticket_status(ticketId=0)` returned structured HTTP 404;
    Unity Hub read-only calls failed because no Hub executable was found.
- Queue ticket status smoke: `scripts/headless-queue-ticket-smoke.mjs` —
  **12 assertions passed**, evidence
  `docs/evidence/phase-7/queue-ticket-smoke.json`. On a batch-gpu worker,
  `unity_queue_info` reported `completedCacheSize:7` (max 4096). The smoke read
  a real completed ticket ID from the plugin completed-ticket cache via
  `unity_execute_code` reflection (no public ticket-ID return path) and called
  `unity_queue_ticket_status` normally. The response had the requested
  ticketId, `status:"Completed"`, `actionName:"ping"`, `agentId:"anonymous"`,
  processing/queue timings, empty error and result data. Ticket 0 returned the
  expected structured HTTP 404 not found. `unity_queue_ticket_status` is
  promoted; final matrix: **verified 302, implemented_unverified 51,
  unverified 2, blocked 7**. Remaining limits: the used ticket was a ping/health
  ticket; queue admission, poll cadence, cancellation, timeout/expiry and
  multi-agent fairness remain separate.
- GUI/headless mode-required smoke: `scripts/headless-gui-mode-required-smoke.mjs`
  — **12 assertions passed**, evidence
  `docs/evidence/phase-7/gui-mode-required-smoke.json`. On a batch-gpu worker,
  eight GUI-only routes returned structured `mode_required` / `requiredMode:
  gui` + safe alternative: `unity_sceneview_info`,
  `unity_sceneview_set_camera`, `unity_screenshot_game`,
  `unity_screenshot_scene`, `unity_screenshot_editor_window`,
  `unity_graphics_scene_capture`, `unity_debugger_events` and
  `unity_debugger_event_details`. No image payloads or screenshot files were
  produced; the CLI mapped the failures to exit code 4. The six
  screenshot/scene-view routes and the two Frame Debugger event routes are
  **blocked** in the matrix (GUI-mode success unverified; headless alternatives
  such as `unity_graphics_game_capture`, profiler frame data and debugger
  enable/disable remain verified separately). Frame Debugger event/details were
  added in Round 61 to the earlier six-route guard.
- Remaining headless-limited tools (recorded, not promoted): Unity Hub-backed
  tools (Hub executable absent; UNITY_HUB_PATH unset), instance selection and
  route-level checks.
- Remaining deeper behavior: layer-mask/trigger and
  non-box physics; particle/audio Play Mode rendering; spatial-listener/custom
  collision-layer behavior; raw8/texture heightmap variants; normal/mask
  terrain-layer maps; sprite-atlas packing/variants; ProBuilder boolean
  subtract/intersect and advanced editing; UMA/Amplify/VFX integrations; MPPM
  live Play Mode/virtual-editor behavior; deeper renderer/LOD/constraint and
  navigation behavior.
- Note: the disposable fixture required clearing a stale
  `Library/PackageManager/projectResolution.json`/`ProjectCache` cache (old
  upstream package identity) before Unity re-resolved the local package; no
  repository source was changed by that cache cleanup.

## Phase 8 — Execution parity (in progress: native Windows build and player launch verified)

- Native `unity_build` verified through the Rust CLI + shared supervisor on a
  Unity 6000.6.0f1 batch-gpu worker for the fixture project:
  - target `StandaloneWindows64`, output outside Assets under `.work/build`,
    `managedCodeVariant:"Release"`, `developmentBuild:false`;
  - result `Succeeded`, 0 errors, 1 warning, output size 100,485,670 bytes
    (191 artifact files on disk), executable + `_Data` folder present;
  - the build was warmed/incremental at 3.5 s in the recorded smoke; a cold
    probe took 58.3 s. Builds are synchronous, so the smoke sets
    `UNITY_BRIDGE_TIMEOUT=900000`;
  - calling `unity_build` with no scenes returned the registry error
    "No scenes to build. Add scenes to Build Settings or provide them." and
    created no executable.
- Smoke: `scripts/headless-build-smoke.ps1` — **13 assertions passed**.
  Evidence: `docs/evidence/phase-8/windows-build-smoke.json`. The fixture scene
  is produced by the main headless MCP smoke before this build test.
- Capability matrix: `unity_build` is now **verified** for the exercised
  StandaloneWindows64 batch-gpu path (`verified` 117, `implemented_unverified`
  242, `unverified` 2, `blocked` 1). Later runs extended this to Development
  (Checked) and Debug managed-code variant builds with explicit output paths
  plus a missing-scene failure path that left the worker READY (build CLI smoke
  now 33 assertions; D-033 and D-036); other targets and the Instrumented
  variant remain unverified.
- A real built player was launched by the player-frame harness
  (`scripts/headless-player-frame-smoke.mjs`, **10 assertions**): the player
  build succeeded, the process exited on its own, and its runtime script
  captured a composed 320x1080 frame (magenta camera + blue uGUI overlay). The
  batchmode launch with forced D3D11 wrote a black capture; the usable composed
  frame required the explicit windowed player with `-force-d3d11`. Evidence:
  `docs/evidence/phase-6/player-frame-smoke.json`. This is test-harness evidence,
  not yet a product runtime-player command.
- Productized player capture verified (`scripts/headless-player-capture-smoke.mjs`,
  **17 assertions**): the Unity package runtime helper assembly
  `Mano.UnityMcp.Runtime` is compiled into the player; the Editor-authored scene
  (magenta camera + blue uGUI overlay) is captured through
  `manou player capture --width 320 --height 180 --frames 2 --json`; the
  returned PNG (320x1080 in this environment) has corner `[255,0,255]`, center
  `[0,0,255]`, 64,800 magenta and 21,600 blue sampled pixels; the helper wrote
  its log, exited 0, and the player auto-quit. The same smoke then calls MCP
  `mano_preview_runtime` with `playerExe` and verifies the returned image block,
  `kind:"player-frame-capture"`, `playerFrame:true`, `composedGameView:true`,
  `interactive:false`, `helper:"mano-runtime-capture"`, exit 0, and the same
  magenta/blue pixels; `project` is retained for metadata but no worker lease is
  required. Evidence: `docs/evidence/phase-8/player-capture-helper-smoke.json`.
  The helper is dormant unless the capture args are passed; players built before
  adding it must be rebuilt.
- Test CLI verified (`scripts/headless-test-cli-smoke.mjs`, now **30 assertions**):
  `manou test list/run/job` through the supervised batch-gpu worker.
  - EditMode list found `HeadlessAuthoringTests.EditMode_SceneAndPrefabAuthoringWorks`;
    PlayMode list found `HeadlessPlayModeTests.PlayMode_RunsFramesWithoutGui`.
  - EditMode pass job succeeded (1 passed); deliberate failure job reported
    failed (1 failed) with exit code 1; PlayMode coroutine pass job succeeded
    across domain reload polling; inspection by jobId and latest-job wait matched.
  - Pagination later extended this to 30 assertions: a combined two-test job
    (`HeadlessAuthoringTests,HeadlessFailureTests`) exposed `resultPage` through
    `unity_testing_get_job`; offset 0/limit 1 returned the first test with
    total 2/hasMore true/nextOffset 1, offset 1/limit 1 returned the distinct
    second test with hasMore false, offset 2 returned 0 tests, and
    limit 0/offset -1 were rejected with the documented range messages.
    `historyRetention` metadata reported maxJobs 128/expiryMinutes 30.
  - Evidence: `docs/evidence/phase-8/test-cli-smoke.json`; Rust checks:
    `docs/evidence/phase-8/rust-checks-test-cli.json` (fmt/Clippy, **77/77
    tests**, release 1m32s). `manou doctor --json` now reports
    `cliTestRunner:true`. Prerequisite fixtures:
    `Assets/ManoHeadlessTests/*` and `Assets/ManoHeadlessTestsScene.unity` from
    the earlier test-runner smoke.
  - Matrix promotion: `unity_testing_list_tests`, `unity_testing_run_tests` and
    `unity_testing_get_job` moved to **verified** for the exercised basic native
    flows (`verified` 120, `implemented_unverified` 239, `unverified` 2,
    `blocked` 1); retention eviction and remaining filter varieties remain
    unverified (pagination verified later in D-038; cancellation/clearStuck
    verified in D-046).
- Package operations smoke on a disposable fixture:
  `scripts/headless-package-operations-smoke.mjs` — **16 assertions passed**,
  evidence `docs/evidence/phase-8/package-operations-smoke.json`.
  - `unity_packages_search` returned the fully-qualified registry package;
    partial/display-name queries (for example `cinemachine`) returned
    "cannot be found" in this Unity build and are recorded as a limitation.
  - `unity_packages_add` installed `com.unity.memoryprofiler@1.2.2` (call
    15.8s); the package list grew 50→51 after polling through four busy
    responses during compile/domain reload. `unity_packages_info` then reported
    Registry/1.2.2.
  - `unity_packages_remove` removed it (call 8.5s); after two busy polls the
    info call returned not found and the package list returned to 50.
  - Failure paths (5 assertions): removing
    `com.mano.not-installed.package` failed in 452ms with "cannot be found in
    the project manifest"; adding `com.mano.nonexistent.package.xyz@1.0.0`
    failed in 3.1s with "cannot be found". Both returned CLI exit 1/structured
    error, the package list stayed at 50, and
    `Packages/manifest.json`/`Packages/packages-lock.json` were byte-identical
    before/after.
  - Promoted 3 tools: `unity_packages_search`, `unity_packages_add`,
    `unity_packages_remove`. Final matrix at that checkpoint: **verified 285,
    implemented_unverified 74, unverified 2, blocked 1**.
  - Limitation: one package add/remove pair and two failure cases only. Clients
    must retry the busy (CLI exit 3) responses after package-triggered domain
    reloads; the server does not wait automatically. Version conflicts,
    downgrades, duplicate installs, transitive changes and offline/cache-only
    resolution remain unverified.
- Play Mode/profiler smoke: `scripts/headless-playmode-profiler-smoke.mjs` —
  **25 assertions passed**, evidence
  `docs/evidence/phase-8/playmode-profiler-smoke.json`.
  - Play Mode transitions were verified through editor state: play →
    `isPlaying:true,isPaused:false`; pause toggles `isPaused` true then false
    while playing; stop returns to `isPlaying:false`. A probe camera/cube scene
    was created for the run.
  - With the profiler enabled, both explicit `frameIndex:-1` and an omitted
    frameIndex resolved to the latest recorded frame. The latest read returned
    frame 3,666 (range 1,667–3,666), 0.563 ms total, 1,776.2 fps, 464 samples,
    and five hierarchy items (PlayerLoop → UpdateScene → BatchModeUpdate → …).
    The omitted-frameIndex read later resolved to frame 4,298. The plugin fix is
    P-014 (`profiler/frame-data` maps negative indexes to lastFrameIndex).
  - Frame Debugger enable/disable succeeded, but even while playing the
    batch-gpu worker produced no Game-view frame events (structured no-events
    error); `unity_debugger_events`/`unity_debugger_event_details` remain
    unverified in headless mode.
  - Promoted 2 tools: `unity_play_mode`, `unity_profiler_frame_data`. Final
    matrix: **verified 287, implemented_unverified 72, unverified 2, blocked 1**.
  - Not exercised: Play Mode step/long-running jobs, script-change reloads,
    interactive input, deep profiling, non-main threads, frame-index browsing.
- Test-runner cancellation/clearStuck smoke (`scripts/headless-test-cancel-smoke.mjs`)
  — **10 assertions passed**, evidence
  `docs/evidence/phase-8/test-cancel-smoke.json`. A temporary EditMode
  `[UnityTest]` yielding 12s was compiled into the disposable fixture, started
  through `unity_testing_run_tests`, and a second run was refused with "A test
  run is already in progress" plus the active jobId. `clearStuck:true` returned
  success, `clearedJobId` matching, `cancellationRequested:true`,
  `cancellationError:null`, `nativeRunMayContinue:true`; the job was reported
  `failed` with `Force-cleared by user`. A normal EditMode run was then accepted
  and succeeded (1 passed), and the worker remained READY. The temporary test
  file and `.meta` were removed in cleanup. Limit: `nativeRunMayContinue` was
  true while recovery succeeded within polling; long-running timeout/multi-run
  semantics remain unverified.
- Still pending for Phase 8: other targets and managed-code variants, Play Mode
  step/long-running jobs, package conflict/version/downgrade/duplicate/offline
  paths, multiplayer fixtures (MPPM/ParrelSync), forced build abort/oversize
  failure paths, test retention eviction and remaining filter types, and
  build-cache behavior (interactive windowed-player input verified in D-047;
  missing-scene
  build failure verified in D-036; missing-remove/nonexistent-add failures
  verified in D-037; pagination verified in D-038; cancellation/clearStuck
  verified in D-046).

## Phase 9 — Workbench (in progress: CLI previews/player/test/build + packaging)

- Added `manou preview scene|ui|runtime` CLI commands. All acquire a managed
  worker lease through the shared supervisor and use the same native capture
  routes as MCP. `preview scene` captures the active worker scene through
  `graphics/game-capture`; `preview ui` accepts exactly one of `--prefab` or
  `--scene`, repeats `--size` for multiple viewports, and auto-retries UI Toolkit
  content via `mano_preview_ui_toolkit` when the uGUI route reports
  `ui_toolkit_required`. `preview runtime` enters Play Mode, waits `--settle-ms`,
  captures an offscreen camera frame, restores stopped Play Mode and writes one
  PNG; `--interactive` exits 4 with an interactive-player error and does not
  enter Play Mode.
- PNGs are saved under `--out <directory>` or the OS temp directory
  `/manou-previews` by default (never into Assets); JSON mode prints output
  paths, dimensions and metadata. `gpu_required` is mapped to the CLI's
  mode/package-required exit code (4).
- Verified with the release CLI against Unity 6000.6.0f1 batch-gpu:
  - scene preview 640x360 (PNG IHDR 640x360, 57,204 bytes);
  - uGUI prefab 320x180 + 640x360 (PNG signatures/IHDRs verified; metadata
    `approximate:true`, `convertedOverlayCanvases:1`);
  - uGUI scene 320x180; UI Toolkit prefab 320x180/640x360; UI Toolkit scene
    320x180 (renderer `ui-toolkit`, metadata `approximate:false`,
    `framesWaited:10`);
  - passing both `--prefab` and `--scene` returns exit code 2 with
    `invalid_input`;
  - `preview runtime` 320x180 with a runtime ticker: saved PNG corner decoded
    `[255,0,255]`; metadata `runtimeFrame:true`, `composedGameView:false`,
    `enteredPlayMode:true`, `stoppedPlayModeByTool:true`, `stateRestored:true`;
    worker returned `isPlaying:false`; `--interactive --json` exited 4 without
    starting Play Mode.
- Evidence: `docs/evidence/phase-9/cli-preview-smoke.json`,
  `docs/evidence/phase-6/runtime-preview-smoke.json` (34 assertions, 8 CLI runtime
  checks), `docs/evidence/phase-9/rust-checks-cli-runtime-preview.json`
  (fmt/Clippy, 77/77 tests, release 1m37s) and
  `docs/evidence/phase-9/rust-checks-cli-preview.json` (fmt/Clippy, 77/77 tests,
  release 1m34s). `manou preview --help` lists `scene`, `ui` and `runtime`;
  `manou doctor --json` reports `mcpSupervisorTools:true`,
  `mcpProjectRouting:true`, `nativePreview:true`, `cliPreview:true`,
  `mcpRuntimePreview:true`, `cliRuntimePreview:true`.
- Added `manou player capture --exe <player.exe> [--out <dir>] [--width W
  --height H] [--frames N] [--timeout-ms MS] --json`: a host-side launcher that
  runs a player built with the shipped Mano runtime helper in explicit windowed
  D3D11 mode, waits for the composed PNG and the player exit, validates the PNG
  header, and reports image/launch metadata. It does not require a supervisor
  worker; windows that fail to exit are stopped and the error includes the log
  tail. MCP `mano_preview_runtime` with `playerExe` reuses the same helper player
  contract and labels the image `composedGameView:true`. Verified (17 assertions,
  CLI and MCP) with a built Windows player; evidence:
  `docs/evidence/phase-8/player-capture-helper-smoke.json`; Rust checks:
  `docs/evidence/phase-9/rust-checks-player-capture.json` (fmt/Clippy, 77/77
  tests, release 1m42s). `manou doctor --json` now reports
  `cliPlayerCapture:true`; `manou player --help` lists `capture`.
- Added `manou test list/run/job` CLI aliases (now 30 assertions): discovery
  with mode/filter, runs with wait and pass/fail exit codes, job inspection by
  id/latest, and result-page pagination (offset/limit, past-end, invalid page
  arguments) with history-retention metadata. Evidence:
  `docs/evidence/phase-8/test-cli-smoke.json`. The matrix promotes
  `unity_testing_list_tests`, `unity_testing_run_tests` and
  `unity_testing_get_job` to verified for the exercised native flows.
- Release packaging updated:
  `scripts/package-release.ps1` builds the native CLI and UPM plugin zips and
  copies `install-manou.ps1` into the release root. With
  `-IncludeVsCodeExtension` (or an explicit `-VsCodeVsixPath`) it also packages
  the VSIX and adds a `vscodeExtension` manifest section; installer and VSIX are
  listed as artifacts and covered by `SHA256SUMS`. The manifest still marks the
  package `releaseStage=development-package`, `releaseEligible=false` and
  records clean-worktree flags and upstream baselines.
  `scripts/package-release-smoke.ps1 -IncludeVsCodeExtension` passed **77
  assertions** on Windows 11 x64: manifest/artifact/SHA256SUMS consistency,
  installer artifact/script presence, VSIX artifact identity/content, archive
  entry contents/exclusions, extracted plugin route check (`342 routes`) and
  extracted server runs with Node absent from `PATH` — `manou 0.1.0`,
  `doctor --json` native runtime/capabilities, all 349 embedded tools, clean
  project catalog and AnkleBreaker credits. Clean-build commit `1a17193`:
  server zip 17,651,589 bytes sha256
  `99c8bd9242d78cb3cfa01428852c730757445d6e2ae71a7b8e0a9334d52c8ddb`; plugin
  zip 14,647,462 bytes sha256
  `895d2edbdf2aac1fd7afa031f09f65d612cdb290a707cfa6bb6ffb0355bd9580`; installer
  35,678 bytes sha256
  `75724dc04df5c32dc3ce09629ed8a908d4de7edb6450f3b285ae5cd593c62626`; VSIX
  10,789 bytes sha256
  `9ad7a4b2016671cdf3944d108d268afa921e636dbb95f81a4919f64192cfac81`.
  The installer smoke run against that same release directory passed **58
  assertions**, including manifest-listed VSIX auto-staging, optional VS Code
  extension install into an isolated profile, preservation across upgrade and
  removal on uninstall. Evidence:
  `docs/evidence/phase-9/packaging-smoke.json`,
  `docs/evidence/phase-9/installer-smoke.json`; notes in
  `docs/PACKAGING.md`.
- Added `manou build` CLI alias (now 33 assertions):
  - Auto-starts/acquires a managed worker and maps `--platform windows` (or
    macos/linux/android/ios/webgl/raw BuildTarget) to `unity_build`, with
    repeatable `--scene`, `--output`, `--development`,
    `--managed-code-variant`, `--timeout-ms` and `--json`.
  - Verified from a cold isolated supervisor state: a clean
    StandaloneWindows64 Release player built with 0 errors; the default output
    path was the sibling `ManoBuilds/<project>/StandaloneWindows64/`, exe
    667,136 bytes and Data folder present; elapsed 24.45s. Invalid platform and
    invalid managed-code variant exit 2. Later in the same smoke, Development
    (`developmentBuild:true`, managedCodeVariant Checked) and Debug
    (`developmentBuild:false`, managedCodeVariant Debug) builds to explicit
    output paths succeeded with 0 errors, executable files and Data folders
    (10.8s/11.86s); evidence:
    `docs/evidence/phase-9/build-cli-smoke.json`;
    `docs/evidence/phase-9/rust-checks-build-cli.json` (fmt/Clippy, **82/82
    tests**, release re-verified).
  - Failure path: a missing explicit scene failed the build in 3.68s with CLI
    exit 1, structured error envelope, `result:"Failed"`, `totalErrors:1`,
    `totalSize:0`, no output executable; the same worker then answered
    `unity_editor_state` and remained `READY` (6 additional assertions; D-036).
  - Fixes found while implementing: `--timeout-ms` now overrides both the
    bridge and queue-poll budgets (the 120s queue default cut long builds off);
    canonical catalog paths (`\\?\D:\...`) are stripped before Unity's player
    build sees an output path; worker capability verification retries for up to
    15s after plugin registration because the registry entry can precede the
    HTTP listener (daemon unit test added). `manou doctor --json` reports
    `cliBuild:true`.
  - Decisions: D-015, D-033 and D-036. Other build targets, forced
    abort/timeout, Instrumented managed-code variant and build-cache behavior
    remain pending for Phase 8.
- Added the optional VS Code companion source under `editors/vscode/`
  (plain JavaScript, no webviews): Select Project (QuickPick plus `project
  add` flow), Show Hierarchy, Inspect Object, Show Console, Preview Scene and
  Doctor. It calls `manou` with `execFile` argv (no shell), stores the chosen
  project in workspace state, and opens a preview PNG only on an explicit
  **Open** action. Its Node harness (mocked VS Code API + deterministic fake
  CLI) passes **23 assertions**: command registration, status bar, project
  pick/add, tool args/routing, pretty output, preview opening, doctor and
  error handling. Evidence: `docs/evidence/phase-9/vscode-extension-smoke.json`;
  decision D-017. A live VS Code host and worker-backed extension command
  execution remain unverified.
- VSIX packaging/install verified: `scripts/package-vscode-extension.ps1`
  builds `mano-unity-mcp-0.1.0.vsix` with vsce 4.1.1 (10,439 bytes at
  validation; sha256
  `d00430958d482adcb375e7a3e56069f09dd1e26f439a55c6924612aceb73af6b` for that
  build). `scripts/headless-vscode-vsix-smoke.ps1` passes **21 assertions**:
  VSIX manifest/identity and content checks (extension files plus
  LICENSE/NOTICE/README/CHANGELOG; test files excluded), isolated VS Code
  1.151.1 CLI install into an isolated extensions/user-data directory,
  `code --list-extensions` shows `mano-studio.mano-unity-mcp@0.1.0`, and
  uninstall removes it from the listing and isolated registry. The CLI leaves
  the on-disk extension folder behind after offline uninstall pending normal
  VS Code cleanup. No Marketplace publish was performed; live extension-host
  activation is covered by the smoke below. Evidence:
  `docs/evidence/phase-9/vscode-vsix-smoke.json`.
- Live VS Code extension-host activation: `scripts/headless-vscode-extension-host-smoke.ps1`
  with `editors/vscode/test/extensionHostSmoke.js` — **10 assertions passed**,
  evidence `docs/evidence/phase-9/vscode-extension-host-smoke.json`. VS Code
  1.151.1 was launched through the `code` CLI with
  `--extensionDevelopmentPath` / `--extensionTestsPath`, isolated user-data and
  extensions directories, and an empty window. The extension
  `mano-studio.mano-unity-mcp@0.1.0` was discoverable and active; all six
  commands (`selectProject`, `showHierarchy`, `inspectObject`, `showConsole`,
  `previewScene`, `doctor`) were registered; `manoUnityMCP.doctor` invoked the
  configured (fake, argv-observing) CLI with `doctor --json`. The smoke uses a
  locally built fake native executable via isolated settings so invocation is
  deterministic; it did not drive project-picker UI or worker-backed commands.
  Real native CLI doctor behavior is covered by the CLI/installer evidence.
- Server CLI installer (`scripts/install-manou.ps1`) — **58 assertions passed**,
  evidence `docs/evidence/phase-9/installer-smoke.json`, script
  `scripts/headless-installer-smoke.ps1`.
  - Installer reads `RELEASE-MANIFEST.json`, verifies server/plugin SHA-256 and
    archive safety, extracts versioned server payloads to
    `<InstallRoot>/versions/<version>/`, writes `bin/manou.cmd` and
    `current.txt`/`previous.txt`, and records ownership in `install.json`.
  - Clean install verified into a temporary path containing spaces; the wrapper
    ran `--version` and `doctor --json` with PATH reduced to System32/Windows and
    NODE_PATH cleared. Doctor reported native runtime, nodeRequired:false,
    executable path under the selected version directory, and 349 declared tools.
  - Upgrade/rollback was exercised with a synthetic second manifest version
    (`9.9.9-installer-test`) reusing the real archives: current/previous pointers
    switched both ways and `doctor.runtime.executable` followed the selected
    version. This is an installer-mechanics fixture, not a product release.
  - Uninstall removed installer-owned files and preserved an unrelated file in
    the root. The installer also refused an unowned Mano-shaped directory and a
    server archive whose SHA-256 did not match the manifest.
  - `payloads/<version>/` stages the UPM plugin zip (SHA-256 checked) and an
    optional VSIX (auto-staged from the manifest or explicit `-VsCodeVsix`;
    SHA-256 recorded). PATH is not modified.
  - Optional `-InstallVsCodeExtension` installs the staged VSIX through the
    VS Code CLI and verifies it via `--list-extensions`; the marker records the
    extension identity, CLI and optional isolated extensions/user-data dirs.
    Clean install into an isolated profile (VS Code CLI 1.151.1) showed
    `mano-studio.mano-unity-mcp@0.1.0`, the extension directory with
    `extension.js`, and the marker entry; the upgrade without the flag preserved
    the extension; uninstall removed it from the isolated profile. Server
    rollback does not switch the extension version.
  - Optional `-InstallUnityPlugin -UnityProjectPath <project>` embeds the
    verified plugin zip at `<project>/Packages/<pluginName>/`; it refuses
    projects with an existing manifest dependency, legacy embedded package or
    unowned embedded folder, and refuses installs/rollbacks while
    `Temp/UnityLockfile` exists. Marker state records project/embedded path.
    Uninstall removes the embedded package, and rollback re-extracts the target
    version's plugin payload to keep server/plugin paired.
  - Embedded-Unity-plugin smoke (`scripts/headless-installer-unity-plugin-smoke.ps1`)
    — **39 assertions passed**, evidence
    `docs/evidence/phase-9/installer-unity-plugin-smoke.json`. On a disposable
    fixture copy with manifest/lock plugin entries and stale compiled plugin
    assemblies removed, the installer embedded the plugin; Unity 6000.6.0f1
    started a batch-gpu worker in 87.2 s at READY with pluginVersion 2.42.0 and
    served `unity_editor_state`; upgrade without the plugin flag was refused;
    a synthetic upgrade with the flag and rollback (plugin re-sync) succeeded;
    uninstall removed the embedded folder and left no staging/backup dirs.
  - Limitations: development-package stage, synthetic upgrade fixture (both
    releases use plugin 2.42.0, so differing plugin-version rollback was not
    exercised), no MCP stdio session driven from the installed binary in this
    smoke (covered separately); live extension-host activation is covered by
    the 10-assertion smoke above. Windows 11 x64/PowerShell 7 only.
- Still pending for Phase 9: the release gate (interactive windowed-player
  keyboard input verified in D-047).
 

### Phase 4 checkpoint — server

## Phase 10 — Full regression, optimization and release (in progress: benchmark harness + real-worker matrix)

- Added native `manou bench` command (without Node):
  - `--rounds` default 5, `--samples` default 10 per round, `--warmup` default 1
    excluded round, `--json`; no project runs mock modes only, `--project`
    additionally benchmarks two warm batch-gpu worker reads.
  - Always measures Rust `Runtime::call_tool` against the in-process
    protocol-faithful `MockBridge` in legacy synchronous mode and queue mode
    with a 5 ms poll interval. Worker mode reports queue poll interval, worker
    acquisition time, mode/policy/process counts and RSS before/after.
  - Latency output: per-round summaries plus aggregate samples, median, P95,
    P99 (nearest-rank), min/max, mean, sample variance, standard deviation and
    error rate. No target pass/fail is claimed.
  - Benchmark smoke: **41 assertions passed**, evidence
    `docs/evidence/phase-10/bench-smoke.json`. Measured configuration: Windows
    11 x64, release `manou 0.1.0`, Unity 6000.6.0f1, prestarted warm batch-gpu
    worker, 150 ms queue poll interval. Actual aggregate results:
    mock legacy 2.033 ms median / 3.559 ms P95 / 4.079 ms P99 (n=50);
    mock queue 3.777 / 5.375 / 19.095 ms (n=50);
    worker `unity_editor_state` 1.858 / 5.251 / 7.413 ms (n=50);
    worker `unity_scene_info` 1.703 / 5.074 / 155.152 ms (n=50);
    all error counts 0; worker process tree 17 processes, RSS before/after
    3,118,567,424/3,150,983,168 bytes (delta +32,415,744); worker acquisition
    220.708 ms on the prestarted worker.
  - Rust checks: fmt/Clippy clean, **84/84 tests**, release build 1m58s;
    evidence `docs/evidence/phase-10/rust-checks-bench.json`.
  - `manou doctor --json` reports `cliBench:true`. Methodology/results:
    `docs/BENCHMARK.md`; decision D-016.
  - Limitations explicitly recorded: no Node oracle comparison, no GUI or
    batch-cpu modes, only one acquisition observation, RSS rather than private
    bytes, no GPU/daemon-private memory, no 1080p capture timing, no
    50-capture growth check, no multiplayer/build/test benchmarks. Phase 10
    gate remains open.
- Real-worker benchmark matrix (`scripts/headless-bench-matrix-smoke.ps1`) —
  **19 assertions passed**, evidence
  `docs/evidence/phase-10/bench-matrix-smoke.json`. Environment: Windows 11
  x64, release `manou 0.1.0`, Unity 6000.6.0f1, `phase5-upm-fixture` with warmed
  Library, simple cube/plane/directional-light/MainCamera scene, warm policy, 50
  read samples, 2 warm-up captures + 50 measured 1080p captures.
  - Idle daemon: cold start 196.6 ms; private 2.68 MiB / working set 9.55 MiB;
    private 3.20 MiB after all workers stopped; maxWorkers=1 default.
  - Cold worker starts: batch-gpu 14,430.8 ms, batch-cpu 12,703.2 ms; stops
    5,510.1 ms / 4,752.3 ms. At READY, batch-gpu was 17 processes with sum RSS
    3,394.89 MiB / private 4,154.87 MiB; batch-cpu was 16 processes with sum RSS
    2,413.91 MiB / private 2,714.19 MiB. The batch-cpu comparison is not a GUI
    comparison and does not measure the batch-vs-GUI RAM hypothesis.
  - End-to-end CLI latency (process spawn + IPC + lease; n=50, 0 errors):
    batch-gpu `unity_editor_state` median 245.065 / P95 364.949 / P99 531.191
    ms; `unity_scene_info` 215.965 / 338.260 / 363.305 ms; 1080p scene preview
    371.526 / 452.379 / 516.140 ms; batch-cpu `unity_editor_state` 206.911 /
    269.435 / 290.310 ms. These are not the in-process harness numbers above.
    A batch-cpu preview attempt returned the expected `gpu_required` refusal.
  - Fifty warmed captures: 52 PNGs (2 warm-up + 50 measured) all valid
    1920x1080. Process count stayed at 23 and sum RSS stayed about 4,431 MiB;
    sum private memory was 5,651.94 MiB before, 5,812.09 after 10, 5,815.61
    after 25 and 5,812.47 MiB after 50. The +160.53 MiB total from before to
    after 50 was almost all within the first 10 measured captures (+160.15 MiB);
    the final 40 changed +0.38 MiB. This simple-scene plateau needs profiling
    and is not a bounded-memory proof for heavier scenes.
  - Hypothesis check in this partial matrix: idle daemon private 2.68 MiB vs
    ≤80 MiB; CLI simple-read P95 364.949 ms vs ≤500 ms; 1080p preview P95
    452.379 ms vs ≤2 s; max one worker default confirmed. Not a full release
    gate. Details and remaining measurements: `docs/BENCHMARK.md`; decision
    D-026.
- Node-vs-Rust MCP stdio protocol baseline (`scripts/bench-mcp-protocol.mjs`) —
  **17 assertions passed**, evidence
  `docs/evidence/phase-10/bench-node-rust-mcp.json`. Pinned Node oracle
  `oracle/node` (upstream v2.36.0, Node v26.13.0) versus Rust
  `manou mcp serve`, same raw newline-delimited JSON-RPC client. Rust children
  ran with PATH reduced to System32/Windows and NODE_PATH cleared.
  - Rerun for the current 91-tool surface (D-040), same methodology. New-process
    `initialize`: Node P95 531.238 ms, Rust P95 47.192 ms (ratio 0.089); 0 errors
    each. Warm ping P95 Node 0.372 ms / Rust 0.215 ms; tools/list P95 Node
    1.614 ms / Rust 1.618 ms (ratio 1.002); 0 errors. Rust returns 91 tools
    (49,838 response bytes) vs Node 80 (48,015 bytes), so tools/list is not an
    identical-payload comparison.
  - Server process private / working set: after initialize Node 50.238 /
    87.410 MiB vs Rust 4.641 / 12.590 MiB; after warm loops Node 56.824 /
    93.215 MiB vs Rust 5.426 / 13.504 MiB.
  - Limits: protocol-only (no Unity tools, mock/HTTP bridge, queue, workers or
    tool-call behavior); raw client excludes MCP SDK client overhead; Node
    startup/module load is included; OS file cache warm; single machine. This is
    not the full Node mock-bridge/tool-call baseline. Details:
    `docs/BENCHMARK.md`; decision D-027.
- Additive MCP tools `mano_doctor` and `mano_benchmark` —
  `scripts/headless-mcp-additive-tools-smoke.mjs`, **25 assertions passed**,
  evidence `docs/evidence/phase-10/mcp-additive-tools-smoke.json`. The MCP
  `tools/list` now returns **80 upstream + 11 additive = 91 tools**; both new
  tools are exposed and callable. `mano_doctor` matched core `manou doctor
  --json` fields (product/version/runtime/registry/capabilities) through MCP.
  `mano_benchmark` ran the mock suite (legacy + queue modes, 2 samples each,
  0 errors) and the native worker suite on `phase5-upm-fixture` (1 round/sample,
  `unity_editor_state` + `unity_scene_info`, 0 errors, 17 processes before and
  after, both mock modes included). Invalid suite, mock+project and `rounds:0`
  were rejected. `mano_capabilities` reports 11 declared / 11 implemented / 0
  reserved additive tools. Matrix now **verified 304, implemented_unverified
  49, unverified 0, blocked 9**. Rust checks (`scripts/check.ps1`): fmt,
  clippy `-D warnings`, **85/85 tests** and workspace release build passed
  (evidence `docs/evidence/phase-10/rust-checks-additive-tools.json`). Limits:
  both tools wrap the native `manou doctor --json` / `manou bench --json`
  harness as a child process; only 1 round and 1-2 samples/benchmark-suite on
  Windows 11 x64 / Unity 6000.6.0f1 / batch-gpu were exercised; full Phase 10
  benchmark and regression work remains; release packaging is not regenerated.
- Malformed-input MCP stdio fuzz smoke (`scripts/headless-mcp-fuzz-smoke.mjs`)
  — **28 assertions passed**, evidence
  `docs/evidence/phase-10/mcp-fuzz-smoke.json`. A deterministic set of 17
  malformed/edge frames (invalid JSON, JSON array/batch, unknown method,
  wrong-type/missing method, notification ping, tools/call missing name /
  numeric name / array arguments / unknown tool, missing additive action,
  200-deep nesting, trailing garbage, 64KiB method name, duplicate method keys,
  Unicode method) was sent over real MCP stdio; every case was followed by a
  successful ping liveness probe. A rapid 200-ping burst received all 200
  responses; `tools/list` still returned 91 tools and `mano_capabilities`
  succeeded; stdout contained no non-JSON noise and the server stayed alive.
  Limits: deterministic smoke, not coverage-guided fuzzing; MCP stdio/local
  handler paths only (no Unity worker/bridge, queue protocol, filesystem paths,
  HTTP bodies or resources); no ASAN/soak. Phase 10 complete
  regression/security suite still pending.
- Dependency audit (`scripts/run-dependency-audit.ps1` + cargo-audit 0.23.0) —
  **0 vulnerabilities / 0 warnings**, evidence
  `docs/evidence/phase-10/dependency-audit.json`. `cargo-audit audit --json`
  on the current `Cargo.lock` resolved **212 dependencies** and checked the
  RustSec advisory database snapshot (1,691 advisories, last commit
  `b935532369496f94343cd356147c9516516e0f42`, updated 2026-12-24). Exit code 0.
  Tool installed only under disposable `.work/tools/cargo-audit` (not
  committed); script accepts an explicit cargo-audit path and sanitizes output
  to phase/status/audit/database/limits. Scope: all Rust workspace dependencies
  (production/dev/optional) with no target filters and informational warnings
  enabled. Not audited: Node oracle npm deps, VS Code dev tooling, Unity
  packages, OS/toolchain; no SBOM/license scan or continuous monitoring.
- Remaining tool/route blockers classified and release gate assessed
  (`docs/RELEASE_GATE.md`,
  `docs/evidence/phase-10/release-gate-blocked.json`). All **49** previous
  `implemented_unverified` entries moved to **blocked** with specific reasons
  and evidence:
  - **Amplify 23** — commercial Asset Store package absent/unlicensed;
  - **UMA 16** (15 tools + `route:uma/rename-asset`) — external UMA package/
    asset setup absent;
  - **VFX Graph 2** — `com.unity.visualeffectgraph` not installed
    (`vfxGraphInstalled:false`);
  - **Unity Hub 6** — Hub executable absent (`UNITY_HUB_PATH` unset);
  - **GUI/visual-only 9** — existing headless `mode_required` route families;
  - **`unity_select_instance` 1** — probe with a READY managed worker showed
    `unity_list_instances` totalCount 0 and selection refused by port/projectName
    (evidence `docs/evidence/phase-7/instance-selection-headless-probe.json`);
  - **`route:_meta/routes` 1** — internal-tier route with no callable tool;
    direct bridge calls are prohibited.
  Final matrix: **total 362, verified 304, implemented_unverified 0,
  unverified 0, blocked 58**. Gate status is **BLOCKED (not passed)**:
  `releaseEligible:false`, no stable full-parity release claim, no release
  version/tag; development package artifacts predate current binaries.
- Fresh development package at server `3f410b0` / plugin `c199d8e` (D-044):
  `scripts/package-release.ps1 -IncludeVsCodeExtension` and
  `scripts/package-release-smoke.ps1` reran; **77 assertions passed** on the
  package at `.work/package-smoke-r69/dist` (evidence
  `docs/evidence/phase-9/packaging-smoke.json`). Validated hashes:
  server zip 17,712,374 bytes `6c64a782...6d35`; plugin zip 14,649,122 bytes
  `cc4b1c46...6007`; installer 35,678 bytes `75724dc0...2626`; VSIX 10,789 bytes
  `d0410810...bb`; manifest `64982167...c38`. Both worktrees were clean and the
  manifest still records `releaseStage:"development-package"`,
  `releaseEligible:false`. Two independent builds of the same commit produced
  different server-zip/VSIX hashes (other server zip: 17,710,025 bytes,
  `a3a44e1a...d8d8`), so package bytes are not reproducible; the validated
  `.work` package is identified by its manifest/hashes. Installer (58) and
  embedded-plugin (39) smokes were rerun against this same fresh package and
  passed (D-045; evidence `docs/evidence/phase-9/installer-smoke.json` and
  `docs/evidence/phase-9/installer-unity-plugin-smoke.json`).
- Interactive standalone-player input smoke
  (`scripts/headless-player-input-smoke.mjs`, **24 assertions passed**),
  evidence `docs/evidence/phase-6/player-input-smoke.json`; D-047. A built
  responder player changed its camera background from magenta to green
  `(0,255,0)` and wrote `SPACE_KEYDOWN` when the host delivered a real Windows
  Space keydown; baseline stayed magenta (no marker). Both
  `manou player capture --interactive --inputs ...` and MCP
  `mano_preview_runtime` with `playerExe` + `interactive:true` + `inputs`
  returned the green composed PNG with interactive metadata and blue uGUI
  center; missing inputs were rejected (CLI exit 2, MCP invalid-input response).
  The helper now supports `-manoCaptureTrigger`/`-manoCaptureReady`; input
  scripts are key/wait steps (A-Z, 0-9, Space, Enter, Escape, Tab, Backspace,
  Shift, Control, Alt, F1-F12, arrows), delivered after focus with a
  minimize/restore fallback for Windows foreground lock. Only Space keydown was
  exercised end-to-end; other mappings and extended-key flags have unit tests.
  Limits: scripted keyboard only (no mouse/text/continuous sessions/multiple
  captures), requires an unlocked interactive desktop and the current helper;
  player must be rebuilt. Project-only Editor Play Mode interactive input
  remains GUI-blocked. Rust checks: 89/89 tests pass
  (`docs/evidence/phase-10/rust-checks-interactive-input.json`).
- Fresh development package after D-047 (D-049): rebuilt from clean server
  `17f73cf` / plugin `feae0b3` under `.work/package-smoke-r76/dist` (development
  package, `releaseEligible:false`). `package-release-smoke.ps1 -SkipBuild
  -IncludeVsCodeExtension` passed **77 assertions**; installer smoke passed
  **58**; embedded-Unity-plugin installer smoke passed **39 on a clean-fixture
  retry**. Server zip 17,771,657 B sha256
  `ddd9284a47c0397d7c4d0c2a8489a8d7531e49cdcf5916191c3012dfdaf33388`;
  plugin zip 14,650,209 B
  `7fdfadbd9a17712d6e77e4cdcfbf25d99e7b46a50693400d15964d7246bb0b99`;
  VSIX 10,789 B
  `c79e8643247622ad9f52c2d419916c0a0bc04c3651b1cd2dd19d5e74ce8283a1`;
  manifest 1,939 B
  `55201be15ff4435eaba8458270db97efa8b4cc4cc5e2eb732906a62b9a9ecd09`.
  Evidence updated under `docs/evidence/phase-9/`. First embedded-plugin smoke
  run failed at its synthetic upgrade because worker shutdown left a stale
  `Temp/UnityLockfile`; the installer correctly refused. Retry passed, but the
  intermittent worker-shutdown lockfile cleanup risk is recorded (D-049).
- Read-only Unity Hub fallback (D-050, **18 assertions passed**;
  `docs/evidence/phase-7/hub-standalone-cli-fallback.json`): with Hub 4.0.4
  installed or legacy Hub missing, `unity_hub_list_editors`,
  `unity_hub_available_releases` and `unity_hub_get_install_path` fall back to
  the standalone Unity CLI v1.0.1 and label `source:"standalone-unity-cli"`.
  Doctor reports `unityCli`/`unityCliPresent`. `unity_hub_set_install_path` (and
  install/install-modules) never silently use the standalone CLI: they still
  target the legacy Hub path and fail on Hub 4.0.4; set_install_path guard was
  verified. Matrix now **verified 307, blocked 55** (41 excluded optional + 14
  in-scope: mutating Hub 3, GUI 9 accepted, select 1, internal route 1).
  Rust checks: fmt/clippy clean, **91/91 tests** and workspace release build
  (`docs/evidence/phase-10/rust-checks-hub-cli-fallback.json`). Limits:
  read-only only; standalone CLI JSON formatting; no EULA auto-acceptance;
  Windows 11 x64 / Unity CLI 1.0.1 tested. The D-049 package predated D-050.
- Fresh development package after D-050 (D-051): rebuilt from clean server
  `f5f0b9b` / plugin `feae0b3` under `.work/package-smoke-r77/dist` (development
  package, `releaseEligible:false`). Packaging smoke **77**, installer smoke
  **58** and embedded-Unity-plugin installer smoke **39** passed on the first
  run (the D-049 stale-lockfile flake did not recur). Server zip 17,796,666 B
  sha256 `9ae84c260fcd4ddc680aab916799661d547dde278f7d2b35e110b1b86e40bc9f`;
  VSIX 10,789 B sha256
  `ed007e20995665f29ccebdb0064da2af37cf33d5d8bfbaf352e61fe9acb4478c`;
  manifest 1,939 B sha256
  `26658b1f22fd38137a418a21557d40a11734a774939da7b540e2213034175926`; evidence updated under
  `docs/evidence/phase-9/`. Still not byte-reproducible.
- Unity Hub `set_install_path` standalone-CLI fallback (D-052): implemented
  and verified with an isolated APPDATA so the real user config stays
  unchanged. Native smoke grew to **27 assertions** (D-050/D-052) covering
  legacy-missing and Hub 4.0.4 unsupported-command set/get, isolated readback,
  user-config preservation, and guards proving `install_editor` /
  `install_modules` never fall back. Matrix now **verified 308, blocked 54**
  (41 excluded optional + 13 in-scope: Hub editor/module install 2, GUI 9
  accepted, select 1, internal route 1). The D-051 package predated D-052 and
  was rebuilt in D-055 (D-052 included). Evidence:
  `docs/evidence/phase-7/hub-standalone-cli-fallback.json`.
- EditMode test filter smoke (`scripts/headless-test-filters-smoke.mjs`,
  **13 assertions passed**; `docs/evidence/phase-8/test-filters-smoke.json`;
  D-053): temporary `ManoFilterSmoke.Editor` TestAssemblies assembly with two
  tests (one category). Verified test list discovery (2 tests), `--assembly`
  selects both, `--category ManoFilterCategoryA` selects only the categorized
  test, and `--name` selects one exact test; temporary assembly removed
  afterward. First attempt exposed duplicate TestRunner references when both
  explicit references and `optionalUnityReferences:TestAssemblies` were used;
  corrected and rerun clean. Filter alias (group/class) was already covered in
  `test-cli-smoke`. Still unverified: test history eviction (128 jobs / 32 MiB)
  and 30-minute expiry; PlayMode filter combinations not repeated.
- Test-retention cleanup smoke (`scripts/headless-test-retention-smoke.mjs`,
  **12 assertions passed**; `docs/evidence/phase-8/test-retention-smoke.json`;
  D-054): native worker reflection invoked the real
  `MCPTestRunnerCommands.CleanupExpiredJobs` with synthetic completed jobs.
  Verified 30-minute expiry eviction, 150-job count pressure down to 128
  retaining the newest, 33-MiB byte-budget eviction of the oversized
  non-newest job, eviction deltas (1/22/1), historyRetention metadata
  (128/30/33,554,432), and cleanup back to an empty history with the eviction
  counter restored. Limits: synthetic timestamps/bytes, no real-time 30-minute
  wait or editor-restart SessionState persistence test. Gate remains BLOCKED.
- Fresh development package after D-052/D-054 (D-055): rebuilt from clean
  server `4321b5a` / plugin `feae0b3` under `.work/package-smoke-r78/dist`
  (development package, `releaseEligible:false`). Packaging smoke **77**,
  installer smoke **58** and embedded-Unity-plugin installer smoke **39**
  passed on the first run. Server zip 17,806,335 B sha256
  `c2f0b87fcf1e3fee07feeb8dbfcb3d9bf057c99a28be1e2bce88b96543d277d8`; VSIX
  10,789 B sha256
  `316989a3722ca13867541ea33a2d967a6e6b6f468775c5ad88443e31bbd55f39`;
  manifest 1,939 B sha256
  `537458f48317b3afeae70f6ed25339e025cc868ffae85920e58a6c9072a02182`.
  This package includes D-052 set_install_path fallback and D-054 evidence
  docs; D-049 stale-lockfile flake did not recur. Not byte-reproducible.
- Long-running PlayMode job smoke (`scripts/headless-playmode-long-smoke.mjs`,
  **10 assertions passed**; `docs/evidence/phase-8/playmode-long-smoke.json`;
  D-056): temporary PlayMode UnityTest yielding ~15s. Observed job Running 9
  times over a 13,538 ms span, then succeeded with summary
  `{total:1, passed:1, failed:0, duration:15.11}` and detailed result present;
  worker stayed READY. First run failed only test-detail assertion until
  `includeDetails:true` was fetched; rerun passed. Temporary test removed in
  finally. Manual Play Mode step/pause control remains GUI/editor-only and was
  not run headless; stacked/multi-hour jobs untested. D-055 package predates
  this verification-only script (no product code changed).
- Still pending for Phase 10: complete regression/security suite, full Node
  mock-bridge/tool-call baseline, normal GUI matrix, repeated-run
  startup/capture distributions, cold daemon+worker timing, adapter/GPU/CPU
  memory and queue-wait separation, batch-vs-GUI RAM comparison, project
  switch/compile/import/build/multiplayer benchmarks, target evaluation,
  release gate, immutable paired version/tag (only after gate), notices.

## D-057 addendum — Explicit live Editor views (2026-12-25)

- Status: new feature implemented and natively verified; the release gate
  remains BLOCKED. Full `scripts/check.ps1` passed: fmt, Clippy `-D warnings`,
  **96 passing tests** and the workspace release build.
- User request: a command to open Unity's GameView or Device Simulator view,
  launching the Unity Editor automatically. The implemented surface is
  `manou view open --project <name> --view game|simulator` and the additive MCP
  tool `mano_view`; no standalone player view was added.
- Behavior: reuse a live interactive Editor for the project; otherwise safely
  stop the idle managed batch worker through the supervisor (refusing active
  leases/Play Mode/dirty/compiling workers), launch the Unity Editor GUI with a
  non-inheriting Windows `CreateProcessW` so stdio capture pipes stay closed,
  wait for the bridge, switch the PlayModeView via
  `UnityEditor.PlayModeWindow.SetViewType` (reflection through
  `unity_execute_code`) and verify with `GetViewType`; menu fallback for older
  Editors; bring the Editor forward on Windows. The Editor stays open.
- Additional fix: `ManoToolSpec` now maps the manifest's `inputSchema` so
  additive MCP tools advertise real input schemas; previously all additive
  tools exposed `{}`. Asserted in the MCP stdio suite.
- Native evidence (Windows 11 x64, Unity 6000.6.0f1, disposable fixture,
  plugin 2.42.0): release auto-launch with no worker verified SimulatorView in
  39.4 s from a captured stdout pipeline; with a READY batch-gpu worker
  (generation 26) the worker was stopped first (workerCount 0) and GameView
  verified after Editor launch (173.2 s, debug build); reuse game -> simulator
  -> game verified without relaunch; release MCP stdio exposed 92 tools with
  the mano_view schema, verified both views on the live Editor and rejected an
  invalid view. The 6000.7.0f1 API/menu presence was checked statically; that
  version was not launched. The fixture Editor and temporary catalog entry were
  cleaned up after tests.
- Limits: Unity Editor GUI only; Simulator requires the Device Simulator
  module; modal Editor dialogs block bridge responses and produce a timeout
  with log path/tail; focus is Windows-only; the Editor is user-owned and not
  closed by the supervisor. Evidence:
  `docs/evidence/phase-11/view-window-smoke.json`, `docs/view-window.md`.
  Matrix is now **363 entries, 309 verified, 54 blocked** (the twelfth
  additive tool, `mano_view`, is verified). No plugin/package version changed;
  no new release package was built for this feature.

## D-058 addendum — Plugin 2.43.0 native view route (2026-12-25)

- Plugin upgraded 2.42.0 -> 2.43.0 with `editor/set-play-mode-view` (route
  count 343; route registry regenerated and `--check` passes) and changelog /
  P-019 decision/progress updates. Server `manou view open`/`mano_view` now
  prefers the native route and falls back to the `unity_execute_code` snippet
  for plugin 2.42.0; output includes `switchMethod`.
- Native verification (Windows 11 x64, Unity 6000.6.0f1, fixture):
  - plugin 2.43.0: auto-launch and `GameView` verified with
    `switchMethod:"editor/set-play-mode-view"` (72.9 s), simulator -> game ->
    simulator transitions verified, ping reported `pluginVersion:"2.43.0"`;
  - plugin 2.42.0 (detached worktree at feae0b3): auto-launch and
    `SimulatorView`/`GameView` verified with
    `switchMethod:"unity_execute_code"` (76.7 s);
  - temporary worktree and fixture catalog entry removed afterward.
- Remaining: no release package was rebuilt and package bytes remain
  non-reproducible; 6000.7.0f1 is still only statically checked for the
  PlayModeWindow API/menu paths.
