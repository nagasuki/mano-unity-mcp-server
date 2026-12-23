//! Shared bounded-resource defaults. These are initial policy values; native
//! Unity tests may tighten them, but code must never treat them as measurements.

/// Default maximum queued/bridge HTTP response size in bytes (decoded).
pub const DEFAULT_HTTP_RESPONSE_LIMIT: usize = 32 * 1024 * 1024;
/// Default MCP soft response warning threshold.
pub const DEFAULT_RESPONSE_SOFT_LIMIT: usize = 2 * 1024 * 1024;
/// Default MCP hard response limit.
pub const DEFAULT_RESPONSE_HARD_LIMIT: usize = 4 * 1024 * 1024;
/// Default queue/editor HTTP request timeout.
pub const DEFAULT_EDITOR_BRIDGE_TIMEOUT_MS: u64 = 60_000;
/// Default maximum total queue poll time.
pub const DEFAULT_QUEUE_POLL_TIMEOUT_MS: u64 = 120_000;
/// Maximum number of concurrently retained agent records.
pub const DEFAULT_AGENT_STATE_LIMIT: usize = 1024;
/// Maximum serialized identity metadata bytes retained across agents.
pub const DEFAULT_AGENT_STATE_BYTES: usize = 8 * 1024 * 1024;
/// Selection metadata cap per agent record.
pub const MAX_SELECTION_BYTES: usize = 64 * 1024;
/// Maximum context cache markers per agent.
pub const CONTEXT_MARKERS_PER_AGENT: usize = 16;
/// Largest request body accepted by this server for an MCP tool call payload
/// (before transport-specific bridge limits).
pub const MAX_REQUEST_BODY_BYTES: usize = 32 * 1024 * 1024;
/// Maximum retained queued results in the transport cache. Kept intentionally
/// small; traffic is request-scoped and not a durable queue.
pub const MAX_CACHED_BRIDGE_ENDPOINTS: usize = 64;
