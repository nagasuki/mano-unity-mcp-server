//! Native MCP adapter and Native Unity tool executor.
//!
//! No JavaScript or Node process is started by this crate. Tool contracts come
//! from the generated, checked-in manifests embedded by `mano-registry`.

mod agent_flow;
mod catalog;
mod editing;
mod executor;
mod mano_tools;
mod response;
mod server;
mod state;
mod view;

pub use executor::Runtime;
pub use response::{
    ResponseLimits, ToolOutput, ToolResponse, check_resource_response_bytes, format_result,
    image_result_blocks, is_error_text, is_unknown_route_result, limit_tool_response,
    looks_like_error_object, shape_console_log_result,
};
pub use server::{ManoMcpServer, run_stdio};
pub use state::{AgentLease, AgentStateStore};
pub use view::{DEFAULT_VIEW_TIMEOUT_MS, MAX_VIEW_TIMEOUT_MS, ViewTarget, open_view};
