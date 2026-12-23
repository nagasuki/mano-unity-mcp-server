//! Shared wire-level contracts for Mano Unity MCP.
//!
//! This crate intentionally contains no networking or Unity logic. It defines the
//! error/exit-code mapping, bounded identifiers, limits and outcome certainty
//! vocabulary shared by the CLI, MCP adapter and supervisor.

pub mod error;
pub mod ids;
pub mod limits;
pub mod outcome;

pub use error::{ExitCode, ManoError};
pub use ids::{AgentId, MAX_AGENT_ID_BYTES, RequestId};
pub use limits::*;
pub use outcome::{OutcomeCertainty, RecoveryIds};
