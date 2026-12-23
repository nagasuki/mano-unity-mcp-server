# License tracking

## Upstream code
Both pinned upstream repositories use the **AnkleBreaker Open License v1.0**.
Their original `LICENSE` files are preserved in the repository roots and are not
relicensed. Required attribution: **Powered by AnkleBreaker MCP**, with the
upstream logo where technically feasible.

## Rust dependencies
Not selected yet. Phase 1 must record every direct and transitive dependency's
license (for example via `cargo metadata` / `cargo license` output) before a
release is claimed. Refer to the master prompt for the intended crate set
(rmcp, Tokio, Serde, Clap, Reqwest, tracing, tokio-util, windows-sys, sysinfo,
uuid, thiserror, TOML, Criterion, property-test libraries). Version pins and the
license inventory will be committed with `Cargo.lock`.

## Third-party Unity packages / assets
Optional Unity packages are not vendored here. Native validation must record the
package version and that it was legitimately installed; package-only features are
blocked when the fixture is unavailable.
