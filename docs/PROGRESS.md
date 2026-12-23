# Mano Unity MCP — Implementation Progress

Last updated: 2026-12-23 (Asia/Bangkok)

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
| 2 — Parity server | in progress | Full tool contract/dispatch ported; differential verification and evidence in progress |
| 3 — Batch bridge | pending | — |
| 4 — Supervisor | pending | — |
| 5 — Authoring parity | pending | — |
| 6 — Preview | pending | — |
| 7 — Advanced parity | pending | — |
| 8 — Execution parity | pending | — |
| 9 — Workbench | pending | — |
| 10 — Release gate | pending | — |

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
- Extended baseline suites against an immutable `git archive` snapshot of the
  pinned plugin: **14/14 PASS** — Health, Undo, Serialization, RequestInput,
  QueueAdmission, HttpDiagnostics, ResultRetention, SessionRetention,
  RequestBody, RequestShutdown, TestPagination, Dashboard, Packages, Testing.
  Each ran in its own disposable Unity 6000.6.0f1 project. Evidence:
  `docs/evidence/phase-0/unity-extended-baseline.json` (suites currently 14;
  further optional-package suites are reported separately when they finish).
- Optional-package/licensed fixtures remain unconfirmed and are not assumed.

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
- Implemented an rmcp 3.17 stdio adapter exposing the pinned 80-tool surface,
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
