use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;

/// Suggested process exit codes (master prompt section 9).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(i32)]
pub enum ExitCode {
    Success = 0,
    OperationFailed = 1,
    InvalidInput = 2,
    BusyOrNotReady = 3,
    ModeOrPackageRequired = 4,
    OutcomeUnknown = 5,
}

impl ExitCode {
    pub const fn as_i32(self) -> i32 {
        self as i32
    }
}

/// Structured error shared by CLI, MCP and supervisor boundaries.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum ManoError {
    #[error("{0}")]
    InvalidInput(String),
    #[error("{0}")]
    OperationFailed(String),
    #[error("{0}")]
    Busy(String),
    #[error("{0}")]
    ModeOrPackageRequired(String),
    #[error("{0}")]
    OutcomeUnknown(String),
    #[error("transport error: {0}")]
    Transport(String),
    #[error("protocol error: {0}")]
    Protocol(String),
    #[error("configuration error: {0}")]
    Config(String),
    #[error("timed out: {0}")]
    Timeout(String),
    #[error("request cancelled")]
    Cancelled,
    #[error("internal error: {0}")]
    Internal(String),
}

impl ManoError {
    pub const fn exit_code(&self) -> ExitCode {
        match self {
            Self::InvalidInput(_) | Self::Config(_) => ExitCode::InvalidInput,
            Self::OperationFailed(_)
            | Self::Transport(_)
            | Self::Protocol(_)
            | Self::Internal(_) => ExitCode::OperationFailed,
            Self::Busy(_) | Self::Timeout(_) => ExitCode::BusyOrNotReady,
            Self::ModeOrPackageRequired(_) => ExitCode::ModeOrPackageRequired,
            Self::OutcomeUnknown(_) => ExitCode::OutcomeUnknown,
            Self::Cancelled => ExitCode::OperationFailed,
        }
    }

    pub const fn code(&self) -> &'static str {
        match self {
            Self::InvalidInput(_) => "invalid_input",
            Self::OperationFailed(_) => "operation_failed",
            Self::Busy(_) => "busy",
            Self::ModeOrPackageRequired(_) => "mode_or_package_required",
            Self::OutcomeUnknown(_) => "outcome_unknown",
            Self::Transport(_) => "transport_error",
            Self::Protocol(_) => "protocol_error",
            Self::Config(_) => "configuration_error",
            Self::Timeout(_) => "timeout",
            Self::Cancelled => "cancelled",
            Self::Internal(_) => "internal_error",
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::InvalidInput(m)
            | Self::OperationFailed(m)
            | Self::Busy(m)
            | Self::ModeOrPackageRequired(m)
            | Self::OutcomeUnknown(m)
            | Self::Transport(m)
            | Self::Protocol(m)
            | Self::Config(m)
            | Self::Timeout(m)
            | Self::Internal(m) => m.clone(),
            Self::Cancelled => "Request cancelled".to_string(),
        }
    }

    /// Stable JSON body for CLI `--json` failures and structured MCP failures.
    pub fn to_json(&self) -> Value {
        json!({
            "success": false,
            "code": self.code(),
            "error": self.message(),
            "exitCode": self.exit_code().as_i32(),
            "outcomeCertainty": if matches!(self, Self::OutcomeUnknown(_)) { "unknown" } else { "known" },
        })
    }
}

impl From<std::io::Error> for ManoError {
    fn from(error: std::io::Error) -> Self {
        Self::Transport(error.to_string())
    }
}

impl From<serde_json::Error> for ManoError {
    fn from(error: serde_json::Error) -> Self {
        Self::Protocol(error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exit_codes_follow_contract() {
        assert_eq!(
            ManoError::InvalidInput("x".into()).exit_code(),
            ExitCode::InvalidInput
        );
        assert_eq!(
            ManoError::Busy("x".into()).exit_code(),
            ExitCode::BusyOrNotReady
        );
        assert_eq!(
            ManoError::ModeOrPackageRequired("x".into()).exit_code(),
            ExitCode::ModeOrPackageRequired
        );
        assert_eq!(
            ManoError::OutcomeUnknown("x".into()).exit_code(),
            ExitCode::OutcomeUnknown
        );
        assert_eq!(ExitCode::OutcomeUnknown.as_i32(), 5);
    }

    #[test]
    fn unknown_outcome_is_marked_in_json() {
        let value = ManoError::OutcomeUnknown("lost reply".into()).to_json();
        assert_eq!(value["outcomeCertainty"], "unknown");
        assert_eq!(value["code"], "outcome_unknown");
        assert_eq!(value["exitCode"], 5);
    }
}
