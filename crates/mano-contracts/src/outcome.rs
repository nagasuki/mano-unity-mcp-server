use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Whether a caller can know if a write actually executed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutcomeCertainty {
    Known,
    Unknown,
}

impl OutcomeCertainty {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Known => "known",
            Self::Unknown => "unknown",
        }
    }
}

/// Recovery identifiers that stay stable across retries and domain reloads.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecoveryIds {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ticket_id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue_session_id: Option<String>,
}

impl RecoveryIds {
    pub fn extend_json(&self, object: &mut Map<String, Value>) {
        if let Some(v) = &self.request_id {
            object.insert("requestId".into(), Value::String(v.clone()));
        }
        if let Some(v) = &self.ticket_id {
            object.insert("ticketId".into(), v.clone());
        }
        if let Some(v) = &self.queue_session_id {
            object.insert("queueSessionId".into(), Value::String(v.clone()));
        }
    }
}
