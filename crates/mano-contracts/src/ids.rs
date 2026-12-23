use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Maximum UTF-8 bytes allowed for an agent identity (matches the pinned server).
pub const MAX_AGENT_ID_BYTES: usize = 1024;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum AgentIdError {
    #[error("agentId must be a string")]
    WrongType,
    #[error("agentId exceeds {MAX_AGENT_ID_BYTES} UTF-8 bytes; use a shorter stable identifier")]
    TooLong,
    #[error("agentId must not be empty")]
    Empty,
}

/// Validated MCP agent identity used for fair queue routing and per-agent state.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct AgentId(String);

impl AgentId {
    pub fn parse(value: impl Into<String>) -> Result<Self, AgentIdError> {
        let value = value.into();
        if value.is_empty() {
            return Err(AgentIdError::Empty);
        }
        if value.len() > MAX_AGENT_ID_BYTES {
            return Err(AgentIdError::TooLong);
        }
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for AgentId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl FromStr for AgentId {
    type Err = AgentIdError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

/// Opaque request identity. Retries in transport reuse one RequestId; each new
/// user/MCP operation receives a fresh one.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct RequestId(String);

impl RequestId {
    pub fn new() -> Self {
        Self(uuid::Uuid::new_v4().simple().to_string())
    }

    pub fn from_string(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl Default for RequestId {
    fn default() -> Self {
        Self::new()
    }
}

impl fmt::Display for RequestId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_ids_are_bounded() {
        assert!(AgentId::parse("").is_err());
        assert!(AgentId::parse("a".repeat(MAX_AGENT_ID_BYTES - 1)).is_ok());
        assert!(AgentId::parse("a".repeat(MAX_AGENT_ID_BYTES + 1)).is_err());
        // multi-byte characters count by UTF-8 bytes
        assert!(AgentId::parse("ก".repeat(400)).is_err());
    }

    #[test]
    fn request_ids_are_unique_and_hex() {
        let a = RequestId::new();
        let b = RequestId::new();
        assert_ne!(a, b);
        assert_eq!(a.as_str().len(), 32);
    }
}
