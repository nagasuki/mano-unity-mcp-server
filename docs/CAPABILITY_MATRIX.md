# Capability Matrix

Generated from `manifests/capability-matrix.json`. Do not hand-edit this summary; regenerate with `node scripts/render-capability-matrix.mjs`.

## Summary

| Surface | Entries | Status |
|---|---:|---|
| upstream-tool | 349 | verified: 296, blocked: 53 |
| upstream-route | 2 | blocked: 2 |
| mano-tool | 11 | verified: 11 |

Total: **362** entries — 0 unverified, 0 implemented-unverified, 307 verified, 55 blocked.
Blocked breakdown: 41 entries are excluded optional-package scope (user decision 2026-12-24); 14 entries remain in-scope blocked (3 Unity Hub mutating legacy-CLI incompatible, 9 GUI-only user-accepted blocked, 1 instance selection, 1 internal route).

## Verification rules

- Every entry starts unverified at Phase 0. Only actual tests may promote it.
- NativeModes and graphics/package requirements are populated from native evidence, not guessed.
- A skipped or mock-only test never counts as verified native parity.

## Status by phase

| Phase | Unverified | Implemented unverified | Verified | Blocked |
|---|---:|---:|---:|---:|
| 2-contract | 0 | 0 | 71 | 9 |
| 2-or-native | 0 | 0 | 225 | 44 |
| route-special | 0 | 0 | 0 | 2 |
| new-capability | 0 | 0 | 11 | 0 |

A route or tool may move from `unverified` only with recorded test evidence. Mock-only tests do not verify native Unity parity.

