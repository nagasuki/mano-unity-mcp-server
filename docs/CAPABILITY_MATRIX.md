# Capability Matrix

Generated from `manifests/capability-matrix.json`. Do not hand-edit this summary; regenerate with `node scripts/render-capability-matrix.mjs`.

## Summary

| Surface | Entries | Status |
|---|---:|---|
| upstream-tool | 349 | verified: 206, implemented_unverified: 142, blocked: 1 |
| upstream-route | 2 | implemented_unverified: 2 |
| mano-tool | 11 | verified: 9, unverified: 2 |

Total: **362** entries — 2 unverified, 144 implemented-unverified, 215 verified, 1 blocked.

## Verification rules

- Every entry starts unverified at Phase 0. Only actual tests may promote it.
- NativeModes and graphics/package requirements are populated from native evidence, not guessed.
- A skipped or mock-only test never counts as verified native parity.

## Status by phase

| Phase | Unverified | Implemented unverified | Verified | Blocked |
|---|---:|---:|---:|---:|
| 2-contract | 0 | 22 | 57 | 1 |
| 2-or-native | 0 | 120 | 149 | 0 |
| route-special | 0 | 2 | 0 | 0 |
| new-capability | 2 | 0 | 9 | 0 |

A route or tool may move from `unverified` only with recorded test evidence. Mock-only tests do not verify native Unity parity.

