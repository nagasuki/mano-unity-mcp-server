# Mano Unity MCP — Release gate assessment

**Gate status: BLOCKED (not passed).** No stable full-parity release claim is
made. No final release version/tag has been created. Fresh development packages
were rebuilt and validated at server `3f410b0` / plugin `c199d8e`
(packaging-smoke 77 assertions; D-044), but they remain
`releaseStage:"development-package"` / `releaseEligible:false` and their bytes
are not byte-for-byte reproducible across builds. Installer smoke (58
assertions) and embedded-Unity-plugin installer smoke (39 assertions) were
rerun against this fresh package and passed (D-045).

Assessment date: 2026-12-24 (Asia/Bangkok) · Repositories on `mano/development`.

## Matrix reconciliation

`manifests/capability-matrix.json` accounts for all **362** entries:

| Status | Count |
|---|---:|
| verified | 304 |
| implemented_unverified | 0 |
| unverified | 0 |
| blocked | 58 |

All 80 pinned upstream MCP tools plus 11 additive Mano tools are exposed
(91 total; `tools/list` verified). The two former reserved additive tools
`mano_doctor` and `mano_benchmark` are implemented and verified (D-039); no
matrix entry remains merely unimplemented/unverified.

## Blocking families (58 entries)

| Family | Count | Blocker | Evidence |
|---|---:|---|---|
| GUI/visual-only capture and Frame Debugger event routes | 9 | Require an active interactive Unity Editor view/window; headless workers return structured `mode_required` instead of faking artifacts. Includes selection focus (1), scene-view/capture routes (6) and `debugger_events`/`debugger_event_details` (2). | `docs/evidence/phase-7/gui-mode-required-smoke.json`; Phase 5/7 evidence; D-035 |
| Amplify Shader Editor | 23 | Commercial Asset Store package not installed or licensed in this environment; only contract/package guards exist. | `docs/evidence/phase-7/optional-packages-smoke.json`; matrix |
| UMA (15 tools + `route:uma/rename-asset`) | 16 | External UMA package/asset setup not installed in any disposable fixture; native success paths untested. | `docs/evidence/phase-7/optional-packages-smoke.json`; matrix |
| VFX Graph | 2 | `com.unity.visualeffectgraph` is not installed (`vfxGraphInstalled:false`); `unity_vfx_open` also requires a GUI editor window. | `docs/evidence/phase-7/optional-packages-smoke.json`; matrix |
| Unity Hub tools | 6 | Unity Hub executable is absent (`UNITY_HUB_PATH` unset; doctor `unityHubPresent:false`); only missing-host handling has evidence. | `docs/evidence/phase-7/remaining-core-utilities-smoke.json`; matrix |
| `unity_select_instance` | 1 | Headless managed workers are addressed via daemon `_meta.project` leases, not the interactive instance registry: with a READY worker `unity_list_instances` returned 0 instances and selection was refused. | `docs/evidence/phase-7/instance-selection-headless-probe.json` |
| `route:_meta/routes` | 1 | Internal-tier route with no callable MCP/CLI tool; direct Unity HTTP bridge calls are prohibited. Contract/catalog tests only. | `docs/evidence/phase-2/differential-report.json`; matrix |

Missing licensed/installed packages and host tooling are real blockers, not
successes. Package guards and differential contract tests do not substitute for
native success-path verification.

## Other release-gate gaps (not matrix blockers)

These remain open even after the matrix is fully accounted for:

- **Phase 8 execution:** interactive player input/control; Play Mode
  step/long-running jobs; real multiplayer/MPPM workflows; test retention
  eviction/expiry and remaining filter types; forced build abort/timeout,
  additional build targets, build caching; package
  version-conflict/downgrade/duplicate/offline paths. (Test cancellation/
  `clearStuck` and recovery are verified in D-046.)
- **Phase 9 workbench:** interactive player input/control. Packaging smoke
  (77), installer smoke (58) and embedded-plugin installer smoke (39) were
  rerun at server `3f410b0`/plugin `c199d8e` (D-044/D-045).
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
authoring and assets, native previews and player capture, URP lighting audit,
optional packages present in fixtures (ProBuilder, Shader Graph, Input System,
MPPM, Memory Profiler), build/test/benchmark CLI paths, Windows build variants
and a missing-scene failure path, package add/remove and failure paths, queue
ticket status with a real ticket, MCP stdio routing and additive tools, VS Code
VSIX packaging/installation and live extension-host activation (D-032), and the
archived evidence under `docs/evidence/`.

Security/dependency evidence: `docs/evidence/phase-10/dependency-audit.json`
(Rust workspace: 212 dependencies, 0 vulnerabilities, 0 warnings) and
`docs/evidence/phase-10/mcp-fuzz-smoke.json` (28 assertions).

Machine-readable summary: `docs/evidence/phase-10/release-gate-blocked.json`.
