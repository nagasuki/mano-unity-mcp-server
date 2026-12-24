# Mano Unity MCP — Final status report

**Status: BLOCKED — full-parity release gate is NOT passed.**
No stable full-parity release claim or release version/tag is made.

Report date: 2026-12-24 (Asia/Bangkok). This is a current-state report, not a
claim that every requirement in `Mano_Unity_MCP_Master_Prompt.md` is met.

## 1. Repositories and pinned baselines

| Repository | Local branch / HEAD | Upstream baseline | Local state |
|---|---|---|---|
| `D:\ManoUnityMCP\mano-unity-mcp-server` | `mano/development` @ `c8fd793` | server v2.36.0 @ `a669788cd367de7f0b7bfd657a66807a9156628a` | clean |
| `D:\ManoUnityMCP\mano-unity-mcp-plugin` | `mano/development` @ `c199d8e` | plugin v2.41.5 @ `44f072f8f27042ce4f1d6642d8db7e5b11762247` | clean |

Both repositories retain an `upstream` remote only; no public fork/`origin` was
created. Upstream license/copyright and attribution are preserved
(“Powered by AnkleBreaker MCP”, AnkleBreaker Open License v1.0). No new Mano
release tags were created; tags in the repos are inherited upstream tags plus
the pinned baseline tags.

## 2. Release gate

See `docs/RELEASE_GATE.md` and
`docs/evidence/phase-10/release-gate-blocked.json`.

- `gateStatus: blocked`, `releaseEligible: false`, `fullParityClaim: false`.
- Matrix: **362 entries — verified 304, implemented_unverified 0, unverified 0,
  blocked 58**.
- MCP surface: **91 tools = 80 pinned upstream tools + 11 additive Mano tools**.
- No stable package version/tag exists. Development packages are validated at
  server `3f410b0` / plugin `c199d8e`; later commits are documentation/scripts/
  evidence only.

## 3. Blocking conditions (58 matrix entries)

| Family | Count | Condition | Evidence |
|---|---:|---|---|
| Amplify Shader Editor | 23 | Commercial Asset Store package absent and unlicensed; guards/contracts only | `docs/evidence/phase-7/optional-packages-smoke.json` |
| UMA (15 tools + `route:uma/rename-asset`) | 16 | External UMA package/asset setup absent | `docs/evidence/phase-7/optional-packages-smoke.json` |
| Unity Hub | 6 | Hub executable absent; `UNITY_HUB_PATH` unset; doctor `unityHubPresent:false` | `docs/evidence/phase-7/remaining-core-utilities-smoke.json` |
| VFX Graph | 2 | `com.unity.visualeffectgraph` not installed; `unity_vfx_open` also needs GUI | `docs/evidence/phase-7/optional-packages-smoke.json` |
| GUI/visual-only routes | 9 | Require interactive Editor views; headless returns structured `mode_required` for six capture routes, `unity_selection_focus_scene_view`, `unity_debugger_events` and `unity_debugger_event_details` | `docs/evidence/phase-7/gui-mode-required-smoke.json`, Phase 5 evidence |
| `unity_select_instance` | 1 | Managed workers are not in the interactive instance registry (READY worker: list totalCount 0; selection refused) | `docs/evidence/phase-7/instance-selection-headless-probe.json` |
| `route:_meta/routes` | 1 | Internal route not exposed as a callable tool; direct bridge calls prohibited | matrix / dynamic catalog differential evidence |

These are real environment/fixture blockers, not successes. Package guards and
contract tests are not counted as native success.

## 4. Verified implementation highlights

- Rust-native MCP stdio server + CLI (`manou.exe`), no Node runtime needed.
- Headless safe supervisor: named-pipe daemon, managed per-project Unity batch
  workers, leases, max-one default worker, idle exit, crash recovery, safe
  stop, project-scoped `_meta.project` routing.
- Native authoring parity (116/116 headless authoring tools exercised), native
  scene/prefab/asset/UI animation/Undo/EditMode/PlayMode tests, 349/349
  differential contract matches against the pinned Node oracle.
- Native previews (scene/UI/runtime), windowed-player composed-frame capture,
  build CLI (Release, Development, Debug managed-code variants, missing-scene
  failure), test CLI (list/run/job/pagination), package operations (success
  and failure paths), queue ticket status.
- Advanced families verified where packages were available: ProBuilder, Shader
  Graph, Input System, Memory Profiler, MPPM; URP lighting/physics/audio/
  navigation/terrain/etc. evidence under `docs/evidence/phase-7/`.
- Additive tools completed: `mano_doctor` and `mano_benchmark` implemented and
  verified; all 11 additive tools verified.
- Security/robustness: deterministic malformed-input MCP stdio fuzz smoke;
  Rust workspace dependency audit clean.
- Packaging/workbench: VSIX packaging and CLI install/uninstall, live VS Code
  1.151.1 extension-host activation, server installer, embedded plugin
  installer; 77/58/39 assertions on the fresh development package.

## 5. Verification evidence (key reports)

| Report | Assertions / result | Evidence |
|---|---:|---|
| Rust checks (`scripts/check.ps1`) | fmt/clippy clean, **85/85 tests**, release build | `docs/evidence/phase-10/rust-checks-additive-tools.json` |
| Differential oracle contract | 349/349 matched | `docs/evidence/phase-2/differential-report.json` |
| Headless MCP stdio smoke | **63** | `docs/evidence/headless/mcp-project-routing-smoke.json` |
| MCP additive tools (91-tool surface) | **25** | `docs/evidence/phase-10/mcp-additive-tools-smoke.json` |
| MCP stdio protocol benchmark | **17** | `docs/evidence/phase-10/bench-node-rust-mcp.json` |
| MCP malformed-input fuzz | **28** | `docs/evidence/phase-10/mcp-fuzz-smoke.json` |
| Rust dependency audit | 212 deps, 0 vulnerabilities, 0 warnings | `docs/evidence/phase-10/dependency-audit.json` |
| GUI route headless `mode_required` | **12** | `docs/evidence/phase-7/gui-mode-required-smoke.json` |
| Instance selection headless probe | 8 probes matched, status blocked | `docs/evidence/phase-7/instance-selection-headless-probe.json` |
| Optional packages fixture | **38** | `docs/evidence/phase-7/optional-packages-smoke.json` |
| UPM package operations | **16** | `docs/evidence/phase-8/package-operations-smoke.json` |
| Test CLI (list/run/job/pagination) | **30** | `docs/evidence/phase-8/test-cli-smoke.json` |
| Test cancellation / clearStuck / recovery | **10** | `docs/evidence/phase-8/test-cancel-smoke.json` |
| Build CLI (variants + failure path) | **33** | `docs/evidence/phase-9/build-cli-smoke.json` |
| Packaging smoke (fresh package) | **77** | `docs/evidence/phase-9/packaging-smoke.json` |
| Server installer smoke (fresh package) | **58** | `docs/evidence/phase-9/installer-smoke.json` |
| Embedded-plugin installer smoke (fresh package) | **39** | `docs/evidence/phase-9/installer-unity-plugin-smoke.json` |
| Live VS Code extension host | **10** | `docs/evidence/phase-9/vscode-extension-host-smoke.json` |
| VS Code VSIX install/list/uninstall | **21** | `docs/evidence/phase-9/vscode-vsix-smoke.json` |
| Player composed-frame capture | **10** | `docs/evidence/phase-6/player-frame-smoke.json` |
| UI prefab preview smoke | **61** (partial-pass) | `docs/evidence/phase-6/ui-prefab-preview-smoke.json` |
| Runtime preview smoke | **34** (partial-pass) | `docs/evidence/phase-6/runtime-preview-smoke.json` |

`partial-pass` is the recorded script status for the preview smokes; all
listed assertions passed. The complete per-phase record, including older
rounds, is in `docs/PROGRESS.md`; the generated matrix is
`docs/CAPABILITY_MATRIX.md`.

## 6. Measured benchmarks (actual numbers, Windows 11 x64, Node v26.13.0, Rust 1.95.0)

Protocol baseline (raw MCP stdio, OS cache warm, 91 Rust vs 80 Node tools):

| Metric | Node oracle | Rust native |
|---|---:|---:|
| New-process initialize P95 (n=5) | 531.238 ms | 47.192 ms |
| Warm ping P95 (n=50) | 0.372 ms | 0.215 ms |
| Warm tools/list P95 (n=50) | 1.614 ms | 1.618 ms |
| tools/list size | 80 tools / 48,015 B | 91 tools / 49,838 B |
| Private / working set after initialize | 50.238 / 87.410 MiB | 4.641 / 12.590 MiB |
| Private / working set after warm loops | 56.824 / 93.215 MiB | 5.426 / 13.504 MiB |

Real-worker and capture matrix (batch-gpu Unity 6000.6.0f1):

- Idle daemon private/working set ~2.68 / 9.55 MiB; no worker while stopped.
- Managed batch-gpu READY process tree: 17 processes, ~3,394.89 MiB RSS /
  ~4,154.87 MiB private; batch-cpu: 16 processes, ~2,413.91 / 2,714.19 MiB.
- GPU worker startup ~14.43 s; CPU ~12.70 s; CLI simple read / 1080p preview
  P95 ~364.949 / 452.379 ms on batch-gpu; batch-cpu read P95 ~269.435 ms.
- 50 warmed 1080p captures: process count flat; sum RSS ~4,430.94 MiB flat;
  private memory 5,651.94 → 5,812.47 MiB, almost all growth in the first 10
  captures (+160.15 MiB; +0.38 MiB over the final 40). This is a simple-scene
  plateau, not a bounded-memory proof for heavier scenes.
- Native mock benchmark harness: 41 assertions; 19-assertion real-worker matrix.
  Full Node mock-bridge/tool-call baseline and GUI/batch-vs-GUI RAM comparison
  are **not run**.

Details and limitations: `docs/BENCHMARK.md`. These are not claimed to satisfy
the benchmark hypotheses or release gate.

## 7. Packaging

Validated development package at server `3f410b0`, plugin `c199d8e` (later
commits are docs/scripts/evidence only). `releaseStage:"development-package"`,
`releaseEligible:false`, no stable release claim.

| Artifact | Bytes | SHA-256 |
|---|---:|---|
| `mano-unity-mcp-server-0.1.0-win64.zip` | 17,712,374 | `6c64a782a461a31437e9cf0f450e8dc0831ca06e912f657598be8118cab76d35` |
| `com.manostudio.unity-mcp-2.42.0.zip` | 14,649,122 | `cc4b1c46564a7f1b2892be624843ddc334640860611898f42402060974176007` |
| `install-manou.ps1` | 35,678 | `75724dc04df5c32dc3ce09629ed8a908d4de7edb6450f3b285ae5cd593c62626` |
| `mano-unity-mcp-0.1.0.vsix` | 10,789 | `d041081062ae2998c10f0049d0fd8c8290678b999d5c2acb261b7c770c96abbb` |
| `RELEASE-MANIFEST.json` | — | `6498216716c2a26c00dbd880f8879adb1b2bf662a7c46d48044fb17b666e4c38` |

Validated copy: `.work/package-smoke-r69/dist` (disposable workspace).
Hashes identify that single validated development package; independent builds
of the same commits produced different server zip/VSIX bytes, so package bytes
are **not byte-for-byte reproducible**. See `docs/PACKAGING.md`.

## 8. Remaining work before any final gate can pass

1. Provide/install licensed optional packages (Amplify, UMA, VFX Graph) and
   native fixtures; provide Unity Hub; or explicitly scope them out of the
   claimed parity surface and update the matrix accordingly.
2. Decide whether interactive GUI parity is in scope; if so test the nine
   GUI-only routes in an actual opt-in Editor session.
3. Implement remaining feasible Phase 8 items: interactive player input/control,
   Play Mode step/long-running jobs, real multiplayer/MPPM workflows, retention
   eviction/expiry and remaining filter types, forced build abort/timeout,
   additional targets/cache, package version-conflict/downgrade/duplicate/offline
   paths.
4. Complete Phase 10: full Node mock-bridge/tool-call baseline, comparable
   GUI and batch-vs-GUI RAM measurements, fuller queue/memory separation,
   repeated startup/capture distributions, project-switch/compile/import/build/
   multiplayer benchmarks, target evaluation, full regression/plugin reruns on
   final artifacts, coverage-guided fuzz/ASAN/soak and broader dependency audits.
5. Make packaging byte-reproducible (if required), then regenerate and retest
   the final artifacts; only after the gate passes create release version/tag
   and notices.

## 9. How to reproduce the core checks

```powershell
cd D:\ManoUnityMCP\mano-unity-mcp-server
pwsh -File scripts\check.ps1
node scripts\headless-mcp-additive-tools-smoke.mjs --exe target\release\manou.exe --project ..\.work\phase5-upm-fixture --report ..\.work\mcp-additive-tools-smoke.json
node scripts\headless-mcp-fuzz-smoke.mjs --exe target\release\manou.exe --report ..\.work\mcp-fuzz-smoke.json
node scripts\headless-gui-mode-required-smoke.mjs --exe target\release\manou.exe --project ..\.work\phase5-upm-fixture --report ..\.work\gui-mode-required-smoke.json
node scripts\bench-mcp-protocol.mjs --exe target\release\manou.exe --report ..\.work\bench-node-rust-mcp.json
pwsh -File scripts\package-release.ps1 -IncludeVsCodeExtension
pwsh -File scripts\package-release-smoke.ps1 -IncludeVsCodeExtension
```

The fixture paths under `.work` are disposable and not part of either Git repo.
See `docs/HEADLESS.md` for the full command/evidence index and
`docs/RELEASE_GATE.md` for the gate decision.
