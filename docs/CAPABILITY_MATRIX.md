# Capability Matrix

Generated from `manifests/capability-matrix.json`. Do not hand-edit this summary; regenerate with `node scripts/render-capability-matrix.mjs`.

## Summary

| Surface | Entries | Status |
|---|---:|---|
| upstream-tool | 349 | verified: 297, blocked: 52 |
| upstream-route | 2 | blocked: 2 |
| mano-tool | 12 | verified: 12 |

Total: **363** entries — 0 unverified, 0 implemented-unverified, 309 verified, 54 blocked.
Blocked breakdown: 41 entries are excluded optional-package scope (user decision 2026-12-24); 13 entries remain in-scope blocked (2 Unity Hub editor/module install tools legacy-CLI incompatible, 9 GUI-only user-accepted blocked, 1 instance selection, 1 internal route).

## Verification rules

- Every entry starts unverified at Phase 0. Only actual tests may promote it.
- NativeModes and graphics/package requirements are populated from native evidence, not guessed.
- A skipped or mock-only test never counts as verified native parity.

## Status by phase

| Phase | Unverified | Implemented unverified | Verified | Blocked |
|---|---:|---:|---:|---:|
| 2-contract | 0 | 0 | 72 | 8 |
| 2-or-native | 0 | 0 | 225 | 44 |
| route-special | 0 | 0 | 0 | 2 |
| new-capability | 0 | 0 | 12 | 0 |

A route or tool may move from `unverified` only with recorded test evidence. Mock-only tests do not verify native Unity parity.

