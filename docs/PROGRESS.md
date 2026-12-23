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
| 1 — Rust foundations | pending | — |
| 2 — Parity server | pending | — |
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
- Manifests: `node scripts/generate-baseline-manifests.mjs` (run twice; hashes identical).
- Node baseline: `npm test` in the pinned server; output preserved in the ignored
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
- Extended baseline suites (Health, Undo, Serialization, RequestInput,
  QueueAdmission, HttpDiagnostics, retention/dashboard/packages/testing) were
  started in the background against an immutable `git archive` snapshot of the
  pinned plugin. Results are recorded separately when finished; they are not
  counted as passed until evidence exists.
- Optional-package/licensed fixtures remain unconfirmed and are not assumed.

Parity at Phase 0 close: contract verified 0/349, native verified 0/338 routes,
blocked 0, unverified 362 matrix entries (349 upstream tools + 2 route-level
entries + 11 reserved Mano tools). Only baseline test evidence exists; no parity
entry is promoted by it.

Server checkpoint: see git log for `chore(baseline): fork upstream and freeze parity contracts`.
Plugin checkpoint: matching Phase 0 commit in `mano-unity-mcp-plugin`.

Next phase/task: Phase 1 — Cargo workspace, rmcp stdio adapter, CLI, mock bridge
and protocol tests.
