//! Local-only transport used by the native MCP server.
//!
//! The pinned upstream HTTP bridge remains the on-wire compatibility layer. This
//! crate ports its queue negotiation, retry-safety rules, response limits,
//! instance discovery and Unity Hub invocation without a Node runtime.

pub mod bridge;
pub mod config;
pub mod discovery;
pub mod hub;
pub mod player_input;
pub mod process;

pub use bridge::{BridgeClient, BridgeError};
pub use config::Config;
pub use discovery::{
    DiscoverySnapshot, ProbeOutcome, ProbeStatus, bridge_identity, discover, discover_instances,
    find_busy_registry_entries, instance_matches_project, is_registry_entry_stale,
    normalize_project_path, probe_default_port, probe_instance, read_registry_file, same_project,
};
pub use hub::HubClient;
pub use player_input::{
    KeyAction, PlayerInputStep, focus_process_window, inject_player_input, parse_input_steps,
    parse_settle_ms, summarize_steps,
};
pub use process::spawn_detached_process;
