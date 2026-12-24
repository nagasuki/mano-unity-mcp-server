# Mano Unity MCP — Final status report

**Status: BLOCKED — full-parity release gate is NOT passed.**
No stable full-parity release claim or release version/tag is made.

Report date: 2026-12-24 (Asia/Bangkok). This is a current-state report, not a
claim that every requirement in `Mano_Unity_MCP_Master_Prompt.md` is met.

> **Update after user decisions (2026-12-24, D-047/D-048):**
> - Optional **Amplify (23), UMA (16) and VFX Graph (2)** = 41 entries are
>   excluded from the current release scope by the user; status stays
>   blocked/unverified for native success, and they are not promoted.
> - **GUI-only routes (9)** are user-accepted as blocked.
> - **Interactive windowed-player keyboard input** is now implemented and
>   verified (D-047, 24 assertions CLI+MCP).
> - **Unity Hub was found and tested:** Hub 4.0.4 is installed as MSIX at
>   `C:\Program Files\WindowsApps\UnityTechnologies.UnityHub_4.0.4.65535_x64__2vrhnee42bhxm\app\Unity Hub.exe`
>   (alias `unityhub.exe`); its native CLI rejects the legacy
>   `editors`/`install-path` contract and points to the standalone Unity CLI
>   v1.0.1 installed at `C:\Users\YY\AppData\Local\Unity\bin\unity.exe` (different
>   syntax/output). Three read-only Hub tools and set_install_path now use this
>   vendor CLI as a labeled fallback (D-050/D-052, 27 native assertions; set path
>   verified in isolated APPDATA with real user config unchanged); the two
>   editor/module install tools remain blocked. Evidence:
>   `docs/evidence/phase-7/unity-hub-location.json` and
>   `docs/evidence/phase-7/hub-standalone-cli-fallback.json`.
> - Matrix: **41 blocked optional entries out-of-scope + 13 in-scope blocked**
>   (Hub install tools 2, GUI 9 accepted, instance selection 1, internal route 1).
>   Verified 308. Gate is still **BLOCKED**; release eligibility false. Where
>   this update differs from older paragraphs below, this update and
>   `docs/RELEASE_GATE.md` govern.
> - A fresh development package was rebuilt after D-052/D-054 at server
>   `4321b5a` / plugin `feae0b3` and validated on the first run (D-055:
>   packaging 77, installer 58, embedded-plugin installer 39). Still
>   `releaseEligible:false`.

## 1. Repositories and pinned baselines

| Repository | Local branch / HEAD | Upstream baseline | Local state |
|---|---|---|---|
| `D:\ManoUnityMCP\mano-unity-mcp-server` | `mano/development` @ `4321b5a` (D-054 commit; report/package follow-up on top) | server v2.36.0 @ `a669788cd367de7f0b7bfd657a66807a9156628a` | clean |
| `D:\ManoUnityMCP\mano-unity-mcp-plugin` | `mano/development` @ `feae0b3` | plugin v2.41.5 @ `44f072f8f27042ce4f1d6642d8db7e5b11762247` | clean |

Both repositories retain an `upstream` remote only; no public fork/`origin` was
created. Upstream license/copyright and attribution are preserved
(“Powered by AnkleBreaker MCP”, AnkleBreaker Open License v1.0). No new Mano
release tags were created; tags in the repos are inherited upstream tags plus
the pinned baseline tags.

## 2. Release gate

See `docs/RELEASE_GATE.md` and
`docs/evidence/phase-10/release-gate-blocked.json`.

- `gateStatus: blocked`, `releaseEligible: false`, `fullParityClaim: false`.
- Matrix: **362 entries — verified 308, implemented_unverified 0, unverified 0,
  blocked 54** — with 41 blocked optional-package entries excluded from the
  current scope by user decision and 13 remaining in-scope blocked (Hub install
  tools 2, GUI 9 accepted, instance selection 1, internal `_meta/routes` 1).
- MCP surface: **91 tools = 80 pinned upstream tools + 11 additive Mano tools**.
- No stable package version/tag exists. Fresh development packages rebuilt
  after D-052/D-054 were validated at server `4321b5a` / plugin `feae0b3`
  (D-055): packaging smoke 77, installer smoke 58, embedded-plugin installer
  smoke 39 on the first run. It remains `releaseEligible:false` and is not
  byte-for-byte reproducible.

## 3. Blocking conditions (54 matrix entries)

| Family | Count | Condition | Evidence |
|---|---:|---|---|
| Amplify Shader Editor | 23 | **Excluded from current scope** (user, D-048); package absent/unlicensed, native success unverified | `docs/evidence/phase-7/optional-packages-smoke.json` |
| UMA (15 tools + `route:uma/rename-asset`) | 16 | **Excluded from current scope** (user, D-048); external package/asset setup absent | `docs/evidence/phase-7/optional-packages-smoke.json` |
| Unity Hub editor/module install tools | 2 | Hub 4.0.4 rejects legacy install/install-modules; standalone Unity CLI v1.0.1 install adapter is not implemented/tested (downloads, terms/licensing prompts). Read-only tools and set_install_path are verified via labeled vendor-CLI fallback (D-050/D-052) | `docs/evidence/phase-7/unity-hub-location.json`, `docs/evidence/phase-7/hub-standalone-cli-fallback.json` |
| VFX Graph | 2 | **Excluded from current scope** (user, D-048); `com.unity.visualeffectgraph` not installed; `unity_vfx_open` also needs GUI | `docs/evidence/phase-7/optional-packages-smoke.json` |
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
- Unity Hub tools `unity_hub_list_editors`, `unity_hub_available_releases`,
  `unity_hub_get_install_path` and `unity_hub_set_install_path` verified through
  an additive standalone-Unity-CLI fallback on Hub 4.0.4 (D-050/D-052, 27
  assertions: editor list, release JSON, normalized install path, isolated-
  APPDATA set/readback with real user config unchanged, unadapted install guard);
  `install_editor` and `install_modules` remain blocked.
- Native previews (scene/UI/runtime), windowed-player composed-frame capture,
  **interactive windowed-player keyboard input** (CLI and MCP `inputs` scripts
  delivered as real Windows key events after helper readiness/focus; 24-assertion
  smoke: Space changes the camera magenta→green and writes a marker, baseline
  stays magenta; missing inputs rejected; D-047),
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
| Rust checks (`scripts/check.ps1`, D-052) | fmt/clippy clean, **91/91 tests**, workspace release build | `docs/evidence/phase-10/rust-checks-hub-set-install-path.json` |
| Player-input smoke (CLI + MCP) | **24** (real Space keydown → green camera + marker; baseline magenta; invalid inputs rejected) | `docs/evidence/phase-6/player-input-smoke.json` |
| Unity Hub location probe | Hub 4.0.4 MSIX + standalone Unity CLI v1.0.1 found; legacy CLI unsupported | `docs/evidence/phase-7/unity-hub-location.json` |
| Hub standalone CLI fallback (read-only + set_install_path) | **27** (editors list, releases JSON, install path, isolated set/readback, unadapted install guards; Hub 4.0.4 + missing Hub) | `docs/evidence/phase-7/hub-standalone-cli-fallback.json` |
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
| EditMode test filters (assembly/category/testNames) | **13** | `docs/evidence/phase-8/test-filters-smoke.json` |
| Test retention cleanup (expiry/count/byte pressure; synthetic jobs) | **12** | `docs/evidence/phase-8/test-retention-smoke.json` |
| Long-running PlayMode test job (~15s, sustained Running polling) | **10** | `docs/evidence/phase-8/playmode-long-smoke.json` |
| Build CLI (variants + failure path) | **33** | `docs/evidence/phase-9/build-cli-smoke.json` |
| Packaging smoke (D-055 package, post-D-052/D-054) | **77** | `docs/evidence/phase-9/packaging-smoke.json` |
| Server installer smoke (D-055 package) | **58** | `docs/evidence/phase-9/installer-smoke.json` |
| Embedded-plugin installer smoke (D-055 package) | **39** | `docs/evidence/phase-9/installer-unity-plugin-smoke.json` |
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

Fresh development package rebuilt after D-052/D-054 at server `4321b5a` (full
`4321b5a3f9c7c33d5f67056f3b71fbf904c71e0f`) and plugin `feae0b3`
(`feae0b3109cf6e20b074859ef56718d6c45e1c2b`), validated on the first run by
packaging smoke 77, installer smoke 58 and embedded-plugin installer smoke 39.
`releaseStage:"development-package"`, `releaseEligible:false`, no stable
release claim; D-055.

| Artifact | Bytes | SHA-256 |
|---|---:|---|
| `mano-unity-mcp-server-0.1.0-win64.zip` | 17,806,335 | `c2f0b87fcf1e3fee07feeb8dbfcb3d9bf057c99a28be1e2bce88b96543d277d8` |
| `com.manostudio.unity-mcp-2.42.0.zip` | 14,650,209 | `7fdfadbd9a17712d6e77e4cdcfbf25d99e7b46a50693400d15964d7246bb0b99` |
| `install-manou.ps1` | 35,678 | `75724dc04df5c32dc3ce09629ed8a908d4de7edb6450f3b285ae5cd593c62626` |
| `mano-unity-mcp-0.1.0.vsix` | 10,789 | `316989a3722ca13867541ea33a2d967a6e6b6f468775c5ad88443e31bbd55f39` |
| `RELEASE-MANIFEST.json` | 1,939 | `537458f48317b3afeae70f6ed25339e025cc868ffae85920e58a6c9072a02182` |

Validated copy: `.work/package-smoke-r78/dist` (disposable workspace).
Hashes identify that single validated development package; independent builds
of the same commits produced different server zip/VSIX bytes, so package bytes
are **not byte-for-byte reproducible**. See `docs/PACKAGING.md` and D-055.
The earlier D-049 embedded-plugin installer smoke run failed because worker
shutdown left `Temp/UnityLockfile`; the installer's safety refusal worked, and
a fresh-fixture retry passed all 39 assertions. That worker-shutdown lockfile
flake did not recur on D-051 or D-055 but remains a residual risk.

## 8. Remaining work before any final gate can pass

1. Optional Amplify/UMA/VFX packages are excluded from the current scope by
   user decision (41 entries); they remain unverified and are not promoted.
   If full parity is required later, provide/install them and native fixtures.
2. GUI-only parity was confirmed blocked by the user (nine routes outside the
   headless claim); an opt-in interactive Editor session would still be required
   to verify them.
3. Hub 4.0.4 legacy CLI contract is unsupported; read-only list/release/get-path
   and set_install_path now use the standalone Unity CLI v1.0.1 with explicit
   source labeling (D-050/D-052). The two editor/module install Hub tools still
   need an approved install adapter (or legacy Hub CLI) with native tests.
   Interactive player input/control is implemented and verified (D-047).
4. Implement remaining feasible Phase 8 items: real multiplayer/MPPM
   workflows, forced build abort/timeout, additional targets/cache, package
   version-conflict/downgrade/duplicate/offline paths. EditMode assembly,
   category and exact testNames filters are verified (D-053, 13 assertions;
   class/group alias already covered by test CLI smoke); retention cleanup for
   30-min expiry, 128-job and 32-MiB pressure is verified via the real cleanup
   routine with synthetic jobs (D-054, 12 assertions; real-time wait/editor-
   restart persistence not exercised); a ~15s long-running PlayMode job was
   observed Running for >8s and succeeded with the worker READY (D-056, 10
   assertions). Manual Play Mode step control remains GUI/editor-only and was
   not run headless.
5. Complete Phase 10: full Node mock-bridge/tool-call baseline, comparable
   GUI and batch-vs-GUI RAM measurements, fuller queue/memory separation,
   repeated startup/capture distributions, project-switch/compile/import/build/
   multiplayer benchmarks, target evaluation, full regression/plugin reruns on
   final artifacts, coverage-guided fuzz/ASAN/soak and broader dependency audits.
6. Make packaging byte-reproducible (if required), then regenerate and retest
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
