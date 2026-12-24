# Mano Unity MCP — Release gate assessment

**Gate status: BLOCKED (not passed).** No stable full-parity release claim is
made. No final release version/tag has been created. Fresh development packages
were rebuilt after D-047 at server `17f73cf` / plugin `feae0b3` (D-049) and
validated: packaging-smoke 77 assertions; installer smoke 58; embedded-Unity-
plugin installer smoke 39 on a clean-fixture retry after an intermittent
post-worker-shutdown `Temp/UnityLockfile` caused the installer to refuse the
first upgrade (correctly; see D-049). Those artifacts predate D-050 (read-only
Hub fallback) and must be rebuilt. They remain
`releaseStage:"development-package"` / `releaseEligible:false`, bytes are not
byte-for-byte reproducible across builds, and no release tag exists.

Assessment date: 2026-12-24 (Asia/Bangkok) · Repositories on `mano/development`.

## User scope decisions (2026-12-24)

The user changed the current release scope and requested one new feature:

1. **Optional third-party packages are cut out of the current release scope**
   for now: Amplify Shader Editor (23 entries), UMA (16, including
   `route:uma/rename-asset`) and VFX Graph (2). These remain **blocked/
   unverified for native success** in the matrix; they are not promoted and not
   counted as satisfied. Forty-one entries are flagged `scopeExcluded`.
2. **Unity Hub location was requested and investigated.** Hub 4.0.4 is installed
   as MSIX at `C:\Program Files\WindowsApps\UnityTechnologies.UnityHub_4.0.4.65535_x64__2vrhnee42bhxm`
   (`app\Unity Hub.exe`; alias `unityhub.exe`), and a standalone Unity CLI
   v1.0.1 is installed at `C:\Users\YY\AppData\Local\Unity\bin\unity.exe`.
   Hub 4.0.4's native CLI rejects the legacy upstream commands
   (`editors`/`install-path`) and points to the standalone CLI. The three
   read-only Hub tools were adapted to this vendor CLI and natively verified
   (D-050, 18 assertions: list-editors, releases, get-install-path, with
   `source=standalone-unity-cli`); the **three mutating Hub tools** still target
   the legacy contract and remain **blocked**. Evidence:
   `docs/evidence/phase-7/unity-hub-location.json` and
   `docs/evidence/phase-7/hub-standalone-cli-fallback.json`.
3. **GUI-only routes remain blocked** as confirmed by the user: 9 entries.
4. **Interactive player input was requested and implemented**: real Windows
   keyboard input to a helper-built windowed player with triggered composed
   frame capture is verified from both CLI and MCP (D-047, 24 assertions).

Resulting scope: of the 55 remaining blocked entries, 41 are excluded optional
packages; **14 remain in-scope blocked** (mutating Hub 3, GUI-only 9 accepted-
blocked, `unity_select_instance` 1, `route:_meta/routes` 1). The gate is still
not passed because those in-scope gaps and the non-matrix gaps below remain.

## Matrix reconciliation

`manifests/capability-matrix.json` accounts for all **362** entries:

| Status | Count |
|---|---:|
| verified | 307 |
| implemented_unverified | 0 |
| unverified | 0 |
| blocked | 55 |
| — blocked, excluded optional packages (out of current scope) | 41 |
| — blocked, in-scope | 14 |

All 80 pinned upstream MCP tools plus 11 additive Mano tools are exposed
(91 total; `tools/list` verified). The two former reserved additive tools
`mano_doctor` and `mano_benchmark` are implemented and verified (D-039); no
matrix entry remains merely unimplemented/unverified. Out-of-scope optional
entries are flagged in the matrix, not promoted.

## Blocking families (55 entries)

| Family | Count | Blocker | Evidence |
|---|---:|---|---|
| GUI/visual-only capture and Frame Debugger event routes | 9 | Require an active interactive Unity Editor view/window; headless workers return structured `mode_required` instead of faking artifacts. Includes selection focus (1), scene-view/capture routes (6) and `debugger_events`/`debugger_event_details` (2). | `docs/evidence/phase-7/gui-mode-required-smoke.json`; Phase 5/7 evidence; D-035 |
| Amplify Shader Editor | 23 | **Excluded from current scope** by user decision; package absent/unlicensed, native success unverified (contracts/guards only). | `docs/evidence/phase-7/optional-packages-smoke.json`; matrix |
| UMA (15 tools + `route:uma/rename-asset`) | 16 | **Excluded from current scope** by user decision; external package/asset setup absent, native success unverified. | `docs/evidence/phase-7/optional-packages-smoke.json`; matrix |
| VFX Graph | 2 | **Excluded from current scope** by user decision; `com.unity.visualeffectgraph` not installed; `unity_vfx_open` also requires a GUI window. | `docs/evidence/phase-7/optional-packages-smoke.json`; matrix |
| Unity Hub mutating tools (`install_editor`, `install_modules`, `set_install_path`) | 3 | Hub 4.0.4 rejects the legacy mutating commands; standalone Unity CLI v1.0.1 mutating adapter is not implemented/tested (different positional version, `--editor-version`, module naming and explicit global-config mutation semantics; no auto-EULA). Read-only Hub fallback is verified for the other three tools (D-050). | `docs/evidence/phase-7/unity-hub-location.json`; `docs/evidence/phase-7/hub-standalone-cli-fallback.json`; matrix |
| `unity_select_instance` | 1 | Headless managed workers are addressed via daemon `_meta.project` leases, not the interactive instance registry: with a READY worker `unity_list_instances` returned 0 instances and selection was refused. | `docs/evidence/phase-7/instance-selection-headless-probe.json` |
| `route:_meta/routes` | 1 | Internal-tier route with no callable MCP/CLI tool; direct Unity HTTP bridge calls are prohibited. Contract/catalog tests only. | `docs/evidence/phase-2/differential-report.json`; matrix |

Missing/excluded packages and host tooling are not successes. Package guards
and differential contract tests do not substitute for native success-path
verification. The user excluded the optional-package entries from the current
scope, so the gate turns on the 14 in-scope blocked entries plus the non-matrix
gaps below. The read-only Hub fallback (D-050) uses the standalone vendor CLI
only after a legacy Hub failure and labels its result; it is never used for
mutations.

## Other release-gate gaps (not matrix blockers)

These remain open even after the matrix is fully accounted for:

- **Phase 8 execution:** interactive windowed-player input is now verified
  (D-047); remaining: Play Mode step/long-running jobs, real multiplayer/MPPM
  workflows, test retention eviction/expiry and remaining filter types, forced
  build abort/timeout, additional build targets, build caching, package
  version-conflict/downgrade/duplicate/offline paths. (Test cancellation/
  `clearStuck` and recovery are verified in D-046.)
- **Phase 9 workbench:** interactive windowed-player input is verified (D-047)
  and read-only Hub fallback is verified (D-050). Packaging smoke (77),
  installer smoke (58) and embedded-plugin installer smoke (39, clean-fixture
  retry) passed on the post-D-047 development package at server
  `17f73cf`/plugin `feae0b3` (D-049), which predates D-050. First embedded-plugin
  run hit a stale `Temp/UnityLockfile` after worker shutdown; installer refusal
  worked and the flake is recorded, not hidden.
- **Phase 10 benchmark:** full Node mock-bridge/tool-call baseline (current
  Node-vs-Rust evidence is protocol-only), comparable GUI-mode/batch-vs-GUI RAM
  matrix, fuller queue-wait/adapter/GPU/CPU benchmark separation, repeated
  startup/capture distributions, project switch/compile/import/build/multiplayer
  benchmarks, target evaluation against the methodology hypotheses.
- **Regression/security:** complete cross-suite regression and plugin/Unity test
  reruns on the final artifacts; coverage-guided fuzzing/ASAN/soak; audits for
  npm dev tooling, Unity packages and OS/toolchain (Rust workspace audit is
  clean); immutable release pairing/tagging and notices only after the gate
  passes.

## Verified baseline retained

Verified counts include the headless batch worker lifecycle, core/advanced
authoring and assets, native previews and player capture (including interactive
windowed-player keyboard input, D-047), URP lighting audit,
optional packages present in fixtures (ProBuilder, Shader Graph, Input System,
MPPM, Memory Profiler), build/test/benchmark CLI paths, Windows build variants
and a missing-scene failure path, package add/remove and failure paths, queue
ticket status with a real ticket, MCP stdio routing and additive tools, VS Code
VSIX packaging/installation and live extension-host activation (D-032), and the
archived evidence under `docs/evidence/`.

Latest checks: `scripts/check.ps1` — fmt/clippy clean, **89/89 Rust tests**,
workspace release build (`docs/evidence/phase-10/rust-checks-interactive-input.json`);
runtime preview smoke 34 assertions refreshed (`docs/evidence/phase-6/runtime-preview-smoke.json`);
interactive player input smoke 24 assertions (`docs/evidence/phase-6/player-input-smoke.json`).
Fresh development package D-049 includes the D-047 changes and passed 77/58/39
packaging/installer assertions; it predates D-050 (read-only Hub fallback) and
must be rebuilt. It remains non-release-eligible.

Security/dependency evidence: `docs/evidence/phase-10/dependency-audit.json`
(Rust workspace: 212 dependencies, 0 vulnerabilities, 0 warnings) and
`docs/evidence/phase-10/mcp-fuzz-smoke.json` (28 assertions).

Machine-readable summary: `docs/evidence/phase-10/release-gate-blocked.json`.
