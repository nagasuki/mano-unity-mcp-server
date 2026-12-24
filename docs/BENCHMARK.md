# Benchmarks

State: **PARTIAL** — an initial native harness has been run (2026-12-24);
the full methodology below and the Phase 10 release gate are **not** complete.
No benchmark number in this document is a target disguised as a result.

## Implemented native harness

```powershell
manou bench --json
manou bench --project MyGame --json
manou bench --project MyGame --rounds 5 --samples 10 --warmup 1 --json
```

`manou bench` runs:

1. **Mock bridge (two modes):** Rust `Runtime::call_tool` against the
   in-process protocol-faithful `MockBridge` from `tests/mock-bridge`, using
   the legacy synchronous route and the queue protocol with a fixed 5 ms poll
   interval. Each measured tool call is `unity_editor_state`.
2. **Real managed worker (optional `--project`):** acquires a batch-gpu worker
   lease and measures `unity_editor_state` and `unity_scene_info` reads. It
   reports queue-poll/bridge timeout configuration, acquisition time, worker
   mode/policy/process-tree counts and RSS before/after, and round/aggregate
   latency.
3. Each operation runs `--warmup` excluded rounds, then `--rounds` rounds of
   `--samples` sequential calls. Latencies are wall-clock around
   `Runtime::call_tool` (excluding CLI process spawn, including queue wait).
   Percentiles use nearest-rank; variance is sample (`n-1`) variance.
4. Without `--project`, the worker section is explicitly `not-run`; the mock
   modes still run. No Node.js is needed to run the harness.

## Measured run (2026-12-24)

Environment: Windows 11 x64, release build `manou 0.1.0`, Unity 6000.6.0f1,
managed batch-gpu worker with `warm` policy, queue poll interval 150 ms for
the real-worker run. Parameters: 5 rounds, 10 samples/round, 1 warm-up round
(50 measured samples per operation); mock queue mode used a 5 ms poll interval.

### Mock bridge (Rust Runtime; no Node baseline in this run)

| Protocol | n | Median ms | P95 ms | P99 ms | Errors |
|---|---:|---:|---:|---:|---:|
| legacy (queue disabled) | 50 | 2.033 | 3.559 | 4.079 | 0 |
| queue (5 ms poll) | 50 | 3.777 | 5.375 | 19.095 | 0 |

### Real managed worker (warm, prestarted; acquisition 220.708 ms)

| Operation | n | Median ms | P95 ms | P99 ms | Errors |
|---|---:|---:|---:|---:|---:|
| `unity_editor_state` | 50 | 1.858 | 5.251 | 7.413 | 0 |
| `unity_scene_info` | 50 | 1.703 | 5.074 | 155.152 | 0 |

Worker process tree: 17 processes; RSS before 3,118,567,424 bytes (about
2.90 GiB), after 3,150,983,168 bytes (about 2.93 GiB); delta 32,415,744 bytes.
These are summed process-tree RSS values from supervisor `worker.status`, not
private bytes or shared-memory-safe working sets.

Evidence: `docs/evidence/phase-10/bench-smoke.json` (41 assertions) and
`docs/evidence/phase-10/rust-checks-bench.json` (fmt/Clippy, 84/84 tests, release
build). Smoke script: `scripts/headless-bench-smoke.ps1`.

## Real-worker matrix v2 (2026-12-24)

A new 19-assertion matrix smoke (`scripts/headless-bench-matrix-smoke.ps1`)
measures the idle supervisor daemon, cold worker starts in both graphics modes,
end-to-end CLI reads, 1080p scene previews and memory over 50 warmed captures.
Environment: Windows 11 x64, release `manou 0.1.0`, Unity 6000.6.0f1,
`phase5-upm-fixture` with a warmed Library, warm policy, a simple cube/plane/
directional-light/MainCamera scene, 50 read samples per operation, 2 warm-up
captures and 50 measured 1080p captures (all 52 PNGs decoded at 1920x1080,
zero errors). Evidence: `docs/evidence/phase-10/bench-matrix-smoke.json`.

### Supervisor and worker startup/memory

| Metric | Measured |
|---|---:|
| Daemon cold start | 196.6 ms |
| Idle daemon private / working set | 2.68 / 9.55 MiB |
| Idle daemon private after all workers stopped | 3.20 MiB |
| Default max workers | 1 |
| Batch-gpu cold worker start | 14,430.8 ms |
| Batch-cpu cold worker start | 12,703.2 ms |
| Batch-gpu worker at READY (17 processes): sum RSS / private | 3,394.89 / 4,154.87 MiB |
| Batch-cpu worker at READY (16 processes): sum RSS / private | 2,413.91 / 2,714.19 MiB |
| Batch-gpu worker stop | 5,510.1 ms |
| Batch-cpu worker stop | 4,752.3 ms |

RSS is the supervisor-reported sum of process RSS; private memory is a live
sum over PIDs in the reported process tree. Neither is a shared-memory-safe
working-set figure. The batch-cpu worker was not compared with a GUI editor;
batch-vs-GUI RAM reduction remains unmeasured.

### End-to-end CLI latency (includes process spawn, IPC and lease)

| Operation | n | Median ms | P95 ms | P99 ms | Errors |
|---|---:|---:|---:|---:|---:|
| Batch-gpu `unity_editor_state` | 50 | 245.065 | 364.949 | 531.191 | 0 |
| Batch-gpu `unity_scene_info` | 50 | 215.965 | 338.260 | 363.305 | 0 |
| Batch-gpu 1080p `preview scene` | 50 | 371.526 | 452.379 | 516.140 | 0 |
| Batch-cpu `unity_editor_state` | 50 | 206.911 | 269.435 | 290.310 | 0 |

These are CLI-level latencies, not the in-process `Runtime::call_tool`
latencies reported above. The batch-cpu preview attempt returned the expected
structured `gpu_required` refusal; it is not treated as an equivalent capture
operation. Batch-gpu worker private memory at READY was 4,154.87 MiB and its
sum RSS was 3,394.89 MiB.

### Fifty warmed 1080p captures

| Point | Processes | Sum RSS MiB | Sum private MiB |
|---|---:|---:|---:|
| Before measured captures (after 2 warm-ups) | 23 | 4431.10 | 5651.94 |
| After 10 | 23 | 4430.38 | 5812.09 |
| After 25 | 23 | 4433.09 | 5815.61 |
| After 50 | 23 | 4430.94 | 5812.47 |

All 52 capture files were valid 1920x1080 PNGs. The batch-gpu process tree grew
from 17 processes at READY to 23 by the first capture memory sample (during
read/capture setup) and stayed at 23 through capture 50; the extra processes
were not individually profiled. Sum RSS and process count stayed flat across
the 50 measured captures. Private memory rose 160.53 MiB from the pre-measure
point to capture 50, almost all of it by capture 10 (+160.15 MiB); the last 40
captures changed it by +0.38 MiB. This simple-scene run showed a plateau after
that one-time jump, but is not proof of bounded memory for heavier scenes and
the jump deserves profiling. No pass/fail target is asserted here.

Hypothesis check for this partial matrix (hypotheses are not treated as
results from elsewhere): idle daemon private 2.68 MiB vs the ≤80 MiB
hypothesis; CLI simple-read P95 364.949 ms vs the ≤500 ms hypothesis; 1080p
preview P95 452.379 ms vs the ≤2 s hypothesis; max one managed worker default
confirmed. These do not satisfy the full Phase 10 methodology or release gate.

## MCP stdio protocol baseline: Node oracle vs Rust (2026-12-24)

`scripts/bench-mcp-protocol.mjs` passed **17 assertions**. It spawns the pinned
upstream Node oracle (`oracle/node`, upstream v2.36.0 source at
`a669788cd367de7f0b7bfd657a66807a9156628a`) and the native Rust
`manou mcp serve`; both are driven by the same raw newline-delimited JSON-RPC
client code. Node v26.13.0 was used as the development oracle. The Rust child
was launched with PATH restricted to System32/Windows and `NODE_PATH` cleared,
and still initialized, showing this path needs no Node runtime. Measurement:
one excluded warm-up process per server, then 5 new-process `initialize`
samples with alternating order (OS file cache warm), then one initialized
process per server with 2 excluded warm-ups and 50 measured requests each for
`ping` and `tools/list`. All 0 errors. Evidence:
`docs/evidence/phase-10/bench-node-rust-mcp.json`.

| Metric | Node oracle | Rust native | Rust/Node |
|---|---:|---:|---:|
| New-process `initialize` P95 (n=5) | 496.443 ms | 44.468 ms | 0.090 |
| Warm `ping` P95 (n=50) | 0.466 ms | 0.152 ms | 0.326 |
| Warm `tools/list` P95 (n=50) | 1.417 ms | 1.575 ms | 1.112 |
| `tools/list` tools / last response bytes | 80 / 48,015 | 89 / 49,515 | — |
| Server private / working set after initialize | 51.348 / 87.527 MiB | 4.723 / 12.680 MiB | — |
| Server private / working set after warm loops | 57.961 / 93.570 MiB | 5.574 / 13.680 MiB | — |

This is a protocol-level baseline only: `initialize`, `ping` and `tools/list`
with no Unity tools, mock/HTTP bridge, queue, workers or tool-call argument
behavior. At that checkpoint Rust exposed 89 tools (80 upstream + 9 additive
Mano tools) and Node 80, so `tools/list` is not an identical-payload
comparison; the recorded response sizes give context. After `mano_doctor` and
`mano_benchmark` were implemented (D-039), the current Rust list is 91 tools
(80 upstream + 11 additive), verified separately by
`docs/evidence/phase-10/mcp-additive-tools-smoke.json`; the protocol benchmark
above has not yet been rerun for 91. New-process times include Node.js startup/module
load and have warm OS file caches. The raw client excludes MCP SDK client
overhead on both sides. It starts a Node-vs-Rust comparison but is not the full
mock-bridge/tool-call Node baseline required by the methodology.

## Planned methodology still required (from the master prompt)

1. Full mock-bridge Node baseline vs native Rust server with identical
   schemas, data, authentication and limits; warm and cold runs separated. A
   protocol-only Node-vs-Rust stdio baseline is recorded above; tool-call and
   mock-bridge comparisons are still missing.
2. Real Unity: same project, scene and warmed Library, comparing normal GUI,
   managed batch GPU, batch CPU (where equivalent), warm supervisor, and fully
   stopped states. Include Node baseline where comparable.
3. At least 5 repeated runs; report median/P95/P99 and variance.
4. Track complete owned process trees, private bytes, private working set,
   committed/available RAM, CPU idle, dedicated/shared GPU memory, latency,
   queue wait, throughput, error rate and capture time. Do not sum shared
   working sets.
5. Hypotheses (not results): idle daemon+adapter ≤80 MiB private; mock warmed
   small-command p95 ≤5 ms; warmed simple read p95 ≤500 ms; simple 1080p
   preview p95 ≤2 s; aim for ≥25% batch-vs-GUI RAM reduction; no unbounded
   growth over 50 warmed captures; max one managed worker by default.

## Not yet measured

- Full Node-vs-Rust mock-bridge/tool-call comparison (the MCP stdio protocol
  baseline above is available).
- Normal GUI editor mode, repeated startup distributions, a fully stopped cold
  daemon-plus-worker workspace, and repeated runs with variance across the
  startup/capture measurements.
- Private/working-set memory for the CLI adapter and complete daemon + worker
  accounting, GPU memory, CPU idle/usage, queue wait separated from engine time,
  throughput, and error-rate stress.
- Batch-vs-GUI RAM reduction, project switch, compile/import workloads,
  multiplayer, and build/test workloads.
- Target pass/fail evaluation for the complete suite. The mock legacy mode was
  below the 5 ms P95 hypothesis in this run, but queue mode was 5.375 ms and no
  Node baseline/comparable GUI matrix exists yet; this is not a release-gate result.
