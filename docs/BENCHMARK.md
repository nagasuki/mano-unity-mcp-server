# Benchmarks

State: **NOT RUN** (Phase 0 baseline collection still finishing).

No benchmark number in this document is a target disguised as a result.

## Planned methodology (from the master prompt)
1. Mock bridge: pinned Node server vs native Rust server with identical schemas,
   data, authentication and limits; warm and cold runs separated.
2. Real Unity (6000.6.0f1 primary on the recorded Windows/RTX 3060 host): same
   project, scene and warmed Library, comparing normal GUI, managed batch GPU,
   batch CPU (where equivalent), warm supervisor and fully stopped states.
3. At least 5 repeated runs; report median/P95/P99 and variance.
4. Track complete owned process trees, private bytes, private working set,
   committed/available RAM, CPU idle, dedicated/shared GPU memory, latency, queue
   wait, throughput, error rate and capture time. Do not sum shared working sets.
5. Proposed hypotheses (not results): idle daemon+adapter ≤80 MiB private; mock
   warmed small-command p95 ≤5 ms; warmed simple read p95 ≤500 ms; simple 1080p
   preview p95 ≤2 s; aim for ≥25% batch-vs-GUI RAM reduction; no unbounded growth
   over 50 warmed captures; max one managed worker by default.

## Environment
See `docs/evidence/phase-0/environment.json`.

## Results
| Date | Workload | Build | n | Median | P95 | P99 | Memory | Notes |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| — | NOT RUN | — | — | — | — | — | — | — |
