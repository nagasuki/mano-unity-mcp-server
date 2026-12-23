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

## Planned methodology still required (from the master prompt)

1. Mock bridge: pinned Node server vs native Rust server with identical
   schemas, data, authentication and limits; warm and cold runs separated.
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

- Original Node oracle baseline and Node-vs-Rust comparison.
- Normal GUI editor mode, batch-cpu mode, and fully stopped-worker startup
  distributions (acquisition here was a single observation on a prestarted
  worker).
- Private/working-set memory for daemon + adapter, GPU memory, CPU idle/usage,
  queue wait separated from engine time, throughput, and error-rate stress.
- Simple 1080p capture latency, 50-capture memory-growth check, project switch,
  compile/import workloads, shutdown, multiplayer, build and test workloads.
- Target pass/fail evaluation for the complete suite. The mock legacy mode was
  below the 5 ms P95 hypothesis in this run, but queue mode was 5.375 ms and no
  Node baseline/comparable matrix exists yet; this is not a release-gate result.
