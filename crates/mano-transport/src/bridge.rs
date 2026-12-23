use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use mano_contracts::{MAX_AGENT_ID_BYTES, RequestId};
use reqwest::redirect::Policy;
use serde_json::{Map, Value, json};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use tracing::warn;

use crate::config::Config;

const MAX_RETRIES: usize = 4;
const BACKOFF_BASE_MS: u64 = 800;
const MAX_CACHED_QUEUE_MODES: usize = 64;

#[derive(Debug, Clone, thiserror::Error)]
#[error("{message}")]
pub struct BridgeError {
    pub message: String,
    pub status: Option<u16>,
    pub bridge_code: Option<String>,
    pub request_accepted: Option<bool>,
    pub too_large: bool,
    pub connect: bool,
    pub timed_out: bool,
    pub cancelled: bool,
}

impl BridgeError {
    fn message(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            status: None,
            bridge_code: None,
            request_accepted: None,
            too_large: false,
            connect: false,
            timed_out: false,
            cancelled: false,
        }
    }

    fn cancelled() -> Self {
        Self {
            cancelled: true,
            message: "MCP request cancelled".into(),
            ..Self::message("MCP request cancelled")
        }
    }

    fn timeout(detail: impl Into<String>) -> Self {
        Self {
            timed_out: true,
            message: detail.into(),
            ..Self::message("Request timed out")
        }
    }

    fn too_large(received: usize, limit: usize) -> Self {
        Self {
            too_large: true,
            message: format!(
                "http_response_too_large: received at least {received} decoded HTTP body bytes; limit is {limit} bytes (UNITY_HTTP_RESPONSE_LIMIT)"
            ),
            ..Self::message("response too large")
        }
    }

    fn is_not_sent(&self) -> bool {
        self.connect && !self.timed_out && !self.cancelled
    }

    fn is_transient(&self) -> bool {
        !self.too_large
            && (self.status.is_none() || matches!(self.status, Some(500 | 502 | 503 | 504)))
    }
}

#[derive(Debug, Clone)]
struct QueueCapability {
    queue_session_id: String,
    queue_session_time_ms: u64,
    queue_retry_window_ms: u64,
    max_request_body_bytes: Option<usize>,
}

#[derive(Debug, Clone)]
struct Guard {
    request_id: String,
    queue_session_id: String,
    expires_at_ms: u64,
}

#[derive(Debug, Clone)]
struct HttpResponse {
    ok: bool,
    status: u16,
    text: String,
}

/// Pooled local HTTP bridge client with the pinned queue/retry semantics.
pub struct BridgeClient {
    http: reqwest::Client,
    config: Arc<Config>,
    queue_modes: Mutex<HashMap<String, bool>>,
}

impl BridgeClient {
    pub fn new(config: Arc<Config>) -> Result<Self, BridgeError> {
        let mut default_headers = reqwest::header::HeaderMap::new();
        if let Some(token) = &config.worker_token {
            let value = reqwest::header::HeaderValue::from_str(token).map_err(|_| {
                BridgeError::message(
                    "MANO_WORKER_TOKEN is not a valid HTTP header value; refusing to start",
                )
            })?;
            default_headers.insert(
                reqwest::header::HeaderName::from_static("x-mano-worker-token"),
                value,
            );
        }
        let http = reqwest::Client::builder()
            .default_headers(default_headers)
            .no_proxy()
            .redirect(Policy::none())
            .pool_max_idle_per_host(8)
            .pool_idle_timeout(Duration::from_secs(90))
            .build()
            .map_err(|error| {
                BridgeError::message(format!("failed to create HTTP client: {error}"))
            })?;
        Ok(Self {
            http,
            config,
            queue_modes: Mutex::new(HashMap::new()),
        })
    }

    pub fn config(&self) -> &Arc<Config> {
        &self.config
    }

    pub fn http_client(&self) -> &reqwest::Client {
        &self.http
    }

    // ── direct endpoints ────────────────────────────────────────────────

    pub async fn ping(&self, base_url: &str, cancel: Option<&CancellationToken>) -> Value {
        let builder = self.http.get(format!("{base_url}/api/ping"));
        let response = match self
            .request_limited(builder, Duration::from_secs(3), cancel)
            .await
        {
            Ok(response) => response,
            Err(_) => {
                return json!({
                    "connected": false,
                    "error": "Unity Editor bridge not reachable"
                });
            }
        };
        if !response.ok {
            return json!({ "connected": false, "error": format!("HTTP {}", response.status) });
        }
        let data: Value = match serde_json::from_str(&response.text) {
            Ok(value) => value,
            Err(_) => {
                return json!({
                    "connected": false,
                    "error": "Unity Editor bridge not reachable"
                });
            }
        };
        if crate::discovery::bridge_identity(&data).is_none() {
            return json!({
                "connected": false,
                "error": "The endpoint did not identify a Unity Editor bridge"
            });
        }
        let mut result = Map::new();
        result.insert("connected".into(), Value::Bool(true));
        if let Some(object) = data.as_object() {
            for (key, value) in object {
                result.insert(key.clone(), value.clone());
            }
        }
        Value::Object(result)
    }

    pub async fn queue_info(
        &self,
        base_url: &str,
        agent_id: &str,
        cancel: Option<&CancellationToken>,
    ) -> Value {
        let builder = self
            .http
            .get(format!("{base_url}/api/queue/info"))
            .header("X-Agent-Id", agent_id);
        let response = match self
            .request_limited(builder, self.config.editor_bridge_timeout, cancel)
            .await
        {
            Ok(response) => response,
            Err(error) => {
                if error.cancelled {
                    return cancelled_envelope();
                }
                return json!({
                    "success": false,
                    "error": format!("Failed to get queue info: {}", error.message)
                });
            }
        };
        if !response.ok {
            return json!({
                "success": false,
                "error": format!("HTTP {}: {}", response.status, response.text)
            });
        }
        match serde_json::from_str::<Value>(&response.text) {
            Ok(data) => json!({ "success": true, "data": data }),
            Err(error) => json!({
                "success": false,
                "error": format!("Failed to get queue info: {error}")
            }),
        }
    }

    pub async fn ticket_status(
        &self,
        base_url: &str,
        ticket_id: &Value,
        agent_id: &str,
        cancel: Option<&CancellationToken>,
    ) -> Value {
        let ticket = ticket_id_to_string(ticket_id);
        let builder = self
            .http
            .get(format!("{base_url}/api/queue/status"))
            .query(&[("ticketId", ticket)])
            .header("X-Agent-Id", agent_id);
        let response = match self
            .request_limited(builder, self.config.editor_bridge_timeout, cancel)
            .await
        {
            Ok(response) => response,
            Err(error) => {
                if error.cancelled {
                    return cancelled_envelope();
                }
                return json!({
                    "success": false,
                    "error": format!("Failed to get ticket status: {}", error.message)
                });
            }
        };
        if !response.ok {
            return json!({
                "success": false,
                "error": format!("HTTP {}: {}", response.status, response.text)
            });
        }
        match serde_json::from_str::<Value>(&response.text) {
            Ok(data) => json!({ "success": true, "data": data }),
            Err(error) => json!({
                "success": false,
                "error": format!("Failed to get ticket status: {error}")
            }),
        }
    }

    /// GET /api/context[/category]. Error text matches the pinned server.
    pub async fn fetch_context(
        &self,
        base_url: &str,
        category: Option<&str>,
        agent_id: &str,
        cancel: Option<&CancellationToken>,
    ) -> Result<Value, BridgeError> {
        let url = match category {
            Some(category) => format!("{base_url}/api/context/{}", encode_uri_component(category)),
            None => format!("{base_url}/api/context"),
        };
        let builder = self.http.get(url).header("X-Agent-Id", agent_id);
        let response = self
            .request_limited(builder, Duration::from_secs(5), cancel)
            .await?;
        if !response.ok {
            return Err(BridgeError::message(format!(
                "Context request failed: HTTP {}",
                response.status
            )));
        }
        serde_json::from_str::<Value>(&response.text).map_err(|error| {
            BridgeError::message(format!("Context request returned invalid JSON: {error}"))
        })
    }

    // ── queued / legacy command transport ───────────────────────────────

    pub async fn send_command(
        &self,
        base_url: &str,
        command: &str,
        params: &Value,
        agent_id: &str,
        cancel: Option<&CancellationToken>,
    ) -> Value {
        if agent_id.len() > MAX_AGENT_ID_BYTES {
            return json!({
                "success": false,
                "queueTransportError": true,
                "error": format!("agentId exceeds {MAX_AGENT_ID_BYTES} UTF-8 bytes; use a shorter stable identifier.")
            });
        }
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return cancelled_envelope();
        }

        if self.is_cached_legacy(base_url).await {
            return self
                .legacy(base_url, command, params, agent_id, cancel)
                .await;
        }

        let capability = match self.negotiate(base_url, agent_id, cancel).await {
            Ok(capability) => capability,
            Err(error) => {
                if error.cancelled {
                    return cancelled_envelope();
                }
                return json!({
                    "success": false,
                    "queueTransportError": true,
                    "error": format!(
                        "Queue capability check failed: {}. No command was submitted.",
                        error.message
                    )
                });
            }
        };

        let guard = capability.as_ref().map(|capability| Guard {
            request_id: RequestId::new().to_string(),
            queue_session_id: capability.queue_session_id.clone(),
            expires_at_ms: capability
                .queue_session_time_ms
                .saturating_add(capability.queue_retry_window_ms)
                .saturating_sub(1000),
        });

        let deadline = Instant::now()
            + match &capability {
                Some(capability) => Duration::from_millis(
                    capability.queue_retry_window_ms.saturating_sub(1000).max(1),
                ),
                None => self.config.editor_bridge_timeout * (MAX_RETRIES as u32 + 1),
            };

        let body = serde_json::to_string(params).unwrap_or_else(|_| "{}".to_string());
        let mut payload = json!({
            "apiPath": command,
            "method": "POST",
            "body": body,
            "agentId": agent_id,
        });
        if let Some(guard) = &guard
            && let Some(object) = payload.as_object_mut()
        {
            object.insert("requestId".into(), Value::String(guard.request_id.clone()));
            object.insert(
                "queueSessionId".into(),
                Value::String(guard.queue_session_id.clone()),
            );
            object.insert("expiresAtMs".into(), json!(guard.expires_at_ms));
        }
        let payload = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());

        if let Some(capability) = &capability
            && let Some(limit) = capability.max_request_body_bytes
        {
            let request_bytes = payload.len();
            if request_bytes > limit {
                return json!({
                    "success": false,
                    "queueTransportError": true,
                    "requestAccepted": false,
                    "code": "request_too_large",
                    "requestBytes": request_bytes,
                    "limitBytes": limit,
                    "error": format!(
                        "Request body too large ({request_bytes} bytes; plugin limit {limit}). No command was submitted."
                    )
                });
            }
        }

        let mut uncertain = false;
        let mut last_error: Option<BridgeError> = None;

        for attempt in 0..=MAX_RETRIES {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let remaining = deadline.saturating_duration_since(now);
            let endpoint = if guard.is_some() {
                "submit-once"
            } else {
                "submit"
            };
            let builder = self
                .http
                .post(format!("{base_url}/api/queue/{endpoint}"))
                .header("Content-Type", "application/json")
                .header("X-Agent-Id", agent_id)
                .body(payload.clone());
            let timeout = self.config.editor_bridge_timeout.min(remaining);
            match self.fetch_json(builder, timeout, cancel).await {
                Ok(ticket) => {
                    let valid_id = ticket.get("ticketId").is_some_and(valid_ticket_id);
                    if !valid_id {
                        let error = BridgeError::message("Missing or invalid queue ticket ID");
                        last_error = Some(error.clone());
                        if guard.is_some() {
                            uncertain = true;
                        }
                        if guard.is_some() && attempt < MAX_RETRIES {
                            if !sleep_or_cancel(backoff_ms(attempt, deadline), cancel).await {
                                return cancelled_envelope();
                            }
                            continue;
                        }
                        break;
                    }
                    if let Some(guard) = &guard {
                        let ack_session = ticket
                            .get("queueSessionId")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        if ack_session != guard.queue_session_id {
                            let error =
                                BridgeError::message("Queue acknowledgement session mismatch");
                            last_error = Some(error.clone());
                            uncertain = true;
                            if attempt < MAX_RETRIES {
                                if !sleep_or_cancel(backoff_ms(attempt, deadline), cancel).await {
                                    return cancelled_envelope();
                                }
                                continue;
                            }
                            break;
                        }
                    }
                    self.set_queue_mode(base_url, true).await;
                    let ticket_id = ticket.get("ticketId").cloned().unwrap_or(Value::Null);
                    return self
                        .poll(
                            base_url,
                            command,
                            ticket_id,
                            agent_id,
                            guard.as_ref(),
                            cancel,
                        )
                        .await;
                }
                Err(error) => {
                    if error.cancelled {
                        return cancelled_envelope();
                    }
                    if error.status == Some(404) && !uncertain && guard.is_none() {
                        self.set_queue_mode(base_url, false).await;
                        return self
                            .legacy(base_url, command, params, agent_id, cancel)
                            .await;
                    }
                    let can_mark_uncertain = !error.is_not_sent()
                        && error.request_accepted != Some(false)
                        && !(matches!(error.status, Some(status) if (400..500).contains(&status)));
                    if can_mark_uncertain {
                        uncertain = true;
                    }
                    let can_retry =
                        error.is_not_sent() || (guard.is_some() && error.is_transient());
                    last_error = Some(error);
                    if !can_retry || attempt >= MAX_RETRIES {
                        break;
                    }
                    warn!(
                        command,
                        attempt = attempt + 1,
                        "retrying Unity queue submission with original request identity"
                    );
                    if !sleep_or_cancel(backoff_ms(attempt, deadline), cancel).await {
                        return cancelled_envelope();
                    }
                }
            }
        }

        let last_error = last_error;
        if uncertain
            || last_error.as_ref().and_then(|e| e.status) == Some(410)
            || last_error.as_ref().and_then(|e| e.bridge_code.as_deref())
                == Some("request_conflict")
        {
            let detail = last_error
                .as_ref()
                .map(|e| e.message.clone())
                .unwrap_or_else(|| "Submission retry deadline expired".to_string());
            let ids = guard
                .as_ref()
                .map(|guard| {
                    vec![
                        (
                            "requestId".to_string(),
                            Value::String(guard.request_id.clone()),
                        ),
                        (
                            "queueSessionId".to_string(),
                            Value::String(guard.queue_session_id.clone()),
                        ),
                    ]
                })
                .unwrap_or_default();
            return unknown_outcome(command, &detail, &ids);
        }

        let mut result = Map::new();
        result.insert("success".into(), Value::Bool(false));
        result.insert("queueTransportError".into(), Value::Bool(true));
        if let Some(error) = &last_error {
            if error.request_accepted == Some(false) {
                result.insert("requestAccepted".into(), Value::Bool(false));
                if let Some(code) = &error.bridge_code {
                    result.insert("code".into(), Value::String(code.clone()));
                }
            }
            result.insert("error".into(), Value::String(error.message.clone()));
        } else {
            result.insert(
                "error".into(),
                Value::String("Submission retry deadline expired before acceptance".to_string()),
            );
        }
        Value::Object(result)
    }

    async fn legacy(
        &self,
        base_url: &str,
        command: &str,
        params: &Value,
        agent_id: &str,
        cancel: Option<&CancellationToken>,
    ) -> Value {
        let body = serde_json::to_string(params).unwrap_or_else(|_| "{}".to_string());
        for attempt in 0..=MAX_RETRIES {
            if cancel.is_some_and(CancellationToken::is_cancelled) {
                return cancelled_envelope();
            }
            let builder = self
                .http
                .post(format!("{base_url}/api/{command}"))
                .header("Content-Type", "application/json")
                .header("X-Agent-Id", agent_id)
                .body(body.clone());
            match self
                .fetch_json(builder, self.config.editor_bridge_timeout, cancel)
                .await
            {
                Ok(data) => return json!({ "success": true, "data": data }),
                Err(error) => {
                    if error.cancelled {
                        return cancelled_envelope();
                    }
                    if error.is_not_sent() && attempt < MAX_RETRIES {
                        if !sleep_or_cancel(
                            backoff_ms(attempt, Instant::now() + Duration::from_secs(3600)),
                            cancel,
                        )
                        .await
                        {
                            return cancelled_envelope();
                        }
                        continue;
                    }
                    if error.request_accepted == Some(false) {
                        let mut result = Map::new();
                        result.insert("success".into(), Value::Bool(false));
                        result.insert("requestAccepted".into(), Value::Bool(false));
                        if let Some(code) = &error.bridge_code {
                            result.insert("code".into(), Value::String(code.clone()));
                        }
                        result.insert("error".into(), Value::String(error.message.clone()));
                        return Value::Object(result);
                    }
                    if error.is_not_sent()
                        || (matches!(error.status, Some(status) if (400..500).contains(&status)))
                    {
                        return json!({ "success": false, "error": error.message });
                    }
                    return unknown_outcome(command, &error.message, &[]);
                }
            }
        }
        json!({
            "success": false,
            "error": "Legacy bridge retry deadline expired before acceptance"
        })
    }

    async fn negotiate(
        &self,
        base_url: &str,
        agent_id: &str,
        cancel: Option<&CancellationToken>,
    ) -> Result<Option<QueueCapability>, BridgeError> {
        for attempt in 0..=MAX_RETRIES {
            if cancel.is_some_and(CancellationToken::is_cancelled) {
                return Err(BridgeError::cancelled());
            }
            let builder = self
                .http
                .get(format!("{base_url}/api/queue/info"))
                .header("X-Agent-Id", agent_id);
            match self
                .fetch_json(builder, self.config.editor_bridge_timeout, cancel)
                .await
            {
                Ok(info) => {
                    let protocol_version = info
                        .get("protocolVersion")
                        .and_then(Value::as_i64)
                        .unwrap_or(0);
                    if protocol_version < 2 {
                        return Ok(None);
                    }
                    let queue_session_id = info
                        .get("queueSessionId")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let valid_session = queue_session_id.len() == 32
                        && queue_session_id.bytes().all(|b| b.is_ascii_hexdigit());
                    let queue_session_time_ms =
                        info.get("queueSessionTimeMs").and_then(Value::as_u64);
                    let queue_retry_window_ms =
                        info.get("queueRetryWindowMs").and_then(Value::as_u64);
                    if !valid_session
                        || queue_session_time_ms.is_none()
                        || !queue_retry_window_ms
                            .is_some_and(|window| (1001..=120_000).contains(&window))
                    {
                        let error = BridgeError::message("Invalid queue retry capability metadata");
                        if attempt >= MAX_RETRIES {
                            return Err(error);
                        }
                        if !sleep_or_cancel(
                            backoff_ms(attempt, Instant::now() + Duration::from_secs(3600)),
                            cancel,
                        )
                        .await
                        {
                            return Err(BridgeError::cancelled());
                        }
                        continue;
                    }
                    let max_request_body_bytes = info
                        .get("maxRequestBodyBytes")
                        .and_then(Value::as_u64)
                        .and_then(|value| usize::try_from(value).ok())
                        .filter(|value| *value > 0);
                    return Ok(Some(QueueCapability {
                        queue_session_id,
                        queue_session_time_ms: queue_session_time_ms.unwrap_or(0),
                        queue_retry_window_ms: queue_retry_window_ms.unwrap_or(0),
                        max_request_body_bytes,
                    }));
                }
                Err(error) => {
                    if error.status == Some(404) {
                        return Ok(None);
                    }
                    if !error.is_transient() || attempt >= MAX_RETRIES {
                        return Err(error);
                    }
                    if !sleep_or_cancel(
                        backoff_ms(attempt, Instant::now() + Duration::from_secs(3600)),
                        cancel,
                    )
                    .await
                    {
                        return Err(BridgeError::cancelled());
                    }
                }
            }
        }
        Err(BridgeError::message("Queue capability check failed"))
    }

    async fn poll(
        &self,
        base_url: &str,
        command: &str,
        ticket_id: Value,
        agent_id: &str,
        guard: Option<&Guard>,
        cancel: Option<&CancellationToken>,
    ) -> Value {
        let deadline = Instant::now() + self.config.queue_poll_timeout;
        let mut interval = self.config.queue_poll_interval;
        let mut missing = 0u8;
        let ticket = ticket_id_to_string(&ticket_id);

        let mut identifiers: Vec<(String, Value)> = vec![("ticketId".into(), ticket_id.clone())];
        if let Some(guard) = guard {
            identifiers.push(("requestId".into(), Value::String(guard.request_id.clone())));
            identifiers.push((
                "queueSessionId".into(),
                Value::String(guard.queue_session_id.clone()),
            ));
        }

        while Instant::now() < deadline {
            if cancel.is_some_and(CancellationToken::is_cancelled) {
                return cancelled_envelope();
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            let mut query = vec![("ticketId", ticket.clone())];
            if let Some(guard) = guard {
                query.push(("queueSessionId", guard.queue_session_id.clone()));
            }
            let endpoint = if guard.is_some() {
                "status-scoped"
            } else {
                "status"
            };
            let builder = self
                .http
                .get(format!("{base_url}/api/queue/{endpoint}"))
                .query(&query)
                .header("X-Agent-Id", agent_id);
            match self
                .fetch_json(builder, Duration::from_secs(10).min(remaining), cancel)
                .await
            {
                Ok(ticket) => {
                    missing = 0;
                    match ticket.get("status").and_then(Value::as_str) {
                        Some("Completed") => {
                            let data = ticket
                                .get("result")
                                .cloned()
                                .unwrap_or_else(|| json!({ "status": "Completed" }));
                            return json!({ "success": true, "data": data });
                        }
                        Some("Failed") => {
                            let error = ticket
                                .get("errorMessage")
                                .and_then(Value::as_str)
                                .filter(|text| !text.is_empty())
                                .or_else(|| {
                                    ticket
                                        .get("error")
                                        .and_then(Value::as_str)
                                        .filter(|text| !text.is_empty())
                                })
                                .unwrap_or("Queue processing failed");
                            return json!({ "success": false, "error": error });
                        }
                        Some("TimedOut") => {
                            let error = ticket
                                .get("errorMessage")
                                .and_then(Value::as_str)
                                .filter(|text| !text.is_empty())
                                .or_else(|| {
                                    ticket
                                        .get("error")
                                        .and_then(Value::as_str)
                                        .filter(|text| !text.is_empty())
                                })
                                .unwrap_or("Unity-side execution timed out");
                            return unknown_outcome(command, error, &identifiers);
                        }
                        Some("Queued" | "Executing") => {}
                        Some(_) => {
                            return unknown_outcome(
                                command,
                                "Invalid queue status response",
                                &identifiers,
                            );
                        }
                        None => {
                            return unknown_outcome(
                                command,
                                "Invalid queue status response",
                                &identifiers,
                            );
                        }
                    }
                }
                Err(error) => {
                    if error.cancelled {
                        return cancelled_envelope();
                    }
                    if error.status == Some(404) && missing < 5 {
                        missing += 1;
                    } else if !error.is_transient() {
                        return unknown_outcome(command, &error.message, &identifiers);
                    }
                }
            }
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let sleep = interval.min(deadline.saturating_duration_since(now));
            if !sleep_or_cancel(sleep, cancel).await {
                return cancelled_envelope();
            }
            interval = Duration::from_millis(
                ((interval.as_millis() as u64).saturating_mul(3).div_ceil(2))
                    .min(self.config.queue_poll_max.as_millis() as u64),
            );
        }

        unknown_outcome(command, "Queue polling timed out", &identifiers)
    }

    // ── HTTP plumbing ───────────────────────────────────────────────────

    async fn request_limited(
        &self,
        builder: reqwest::RequestBuilder,
        timeout: Duration,
        cancel: Option<&CancellationToken>,
    ) -> Result<HttpResponse, BridgeError> {
        let limit = self.config.http_response_limit_bytes;
        let transfer = async {
            if cancel.is_some_and(CancellationToken::is_cancelled) {
                return Err(BridgeError::cancelled());
            }
            let response = builder.send().await.map_err(map_reqwest_error)?;
            let status = response.status();
            let mut stream = response.bytes_stream();
            let mut buffer: Vec<u8> = Vec::new();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk.map_err(map_reqwest_error)?;
                let next_len = buffer.len().saturating_add(chunk.len());
                if next_len > limit {
                    return Err(BridgeError::too_large(next_len, limit));
                }
                buffer.extend_from_slice(&chunk);
            }
            let text = String::from_utf8_lossy(&buffer).into_owned();
            Ok(HttpResponse {
                ok: status.is_success(),
                status: status.as_u16(),
                text,
            })
        };

        let work = async {
            if let Some(cancel) = cancel {
                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => Err(BridgeError::cancelled()),
                    result = transfer => result,
                }
            } else {
                transfer.await
            }
        };

        match tokio::time::timeout(timeout.max(Duration::from_millis(1)), work).await {
            Ok(result) => result,
            Err(_) => Err(BridgeError::timeout("Request timed out")),
        }
    }

    async fn fetch_json(
        &self,
        builder: reqwest::RequestBuilder,
        timeout: Duration,
        cancel: Option<&CancellationToken>,
    ) -> Result<Value, BridgeError> {
        let response = self.request_limited(builder, timeout, cancel).await?;
        if !response.ok {
            let parsed: Option<Value> = serde_json::from_str(&response.text).ok();
            let body_error = parsed
                .as_ref()
                .and_then(|value| value.get("error"))
                .and_then(Value::as_str)
                .unwrap_or(response.text.as_str());
            let error = BridgeError {
                message: format!("HTTP {}: {}", response.status, body_error),
                status: Some(response.status),
                bridge_code: parsed
                    .as_ref()
                    .and_then(|value| value.get("code"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
                request_accepted: parsed
                    .as_ref()
                    .and_then(|value| value.get("requestAccepted"))
                    .and_then(Value::as_bool)
                    .filter(|accepted| !accepted),
                ..BridgeError::message("HTTP error")
            };
            return Err(error);
        }
        serde_json::from_str(&response.text)
            .map_err(|error| BridgeError::message(format!("Invalid JSON response: {error}")))
    }

    async fn is_cached_legacy(&self, base_url: &str) -> bool {
        self.queue_modes.lock().await.get(base_url) == Some(&false)
    }

    async fn set_queue_mode(&self, base_url: &str, queue: bool) {
        let mut modes = self.queue_modes.lock().await;
        if modes.len() >= MAX_CACHED_QUEUE_MODES
            && !modes.contains_key(base_url)
            && let Some(key) = modes.keys().next().cloned()
        {
            modes.remove(&key);
        }
        modes.insert(base_url.to_string(), queue);
    }
}

fn map_reqwest_error(error: reqwest::Error) -> BridgeError {
    let timed_out = error.is_timeout();
    let connect = error.is_connect() && !timed_out;
    let message = if timed_out {
        "Request timed out".to_string()
    } else {
        error.to_string()
    };
    BridgeError {
        message,
        status: None,
        bridge_code: None,
        request_accepted: None,
        too_large: false,
        connect,
        timed_out,
        cancelled: false,
    }
}

fn valid_ticket_id(value: &Value) -> bool {
    match value {
        Value::String(text) => !text.is_empty() && text.len() <= 128,
        Value::Number(number) => number.as_i64().is_some_and(|n| n > 0),
        _ => false,
    }
}

fn ticket_id_to_string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        other => other.to_string(),
    }
}

fn backoff_ms(attempt: usize, deadline: Instant) -> Duration {
    let base = BACKOFF_BASE_MS.saturating_mul(1u64 << attempt.min(10));
    let remaining = deadline
        .saturating_duration_since(Instant::now())
        .as_millis() as u64;
    Duration::from_millis(base.min(remaining))
}

async fn sleep_or_cancel(duration: Duration, cancel: Option<&CancellationToken>) -> bool {
    if duration.is_zero() {
        return !cancel.is_some_and(CancellationToken::is_cancelled);
    }
    match cancel {
        Some(cancel) => tokio::select! {
            biased;
            _ = cancel.cancelled() => false,
            _ = tokio::time::sleep(duration) => true,
        },
        None => {
            tokio::time::sleep(duration).await;
            true
        }
    }
}

fn unknown_outcome(command: &str, detail: &str, identifiers: &[(String, Value)]) -> Value {
    let mut result = Map::new();
    result.insert("success".into(), Value::Bool(false));
    result.insert("outcomeUnknown".into(), Value::Bool(true));
    result.insert(
        "error".into(),
        Value::String(format!(
            "Outcome unknown for {command}: {detail}. The original request may have executed. Inspect Unity before retrying."
        )),
    );
    for (key, value) in identifiers {
        result.insert(key.clone(), value.clone());
    }
    Value::Object(result)
}

fn cancelled_envelope() -> Value {
    json!({
        "success": false,
        "cancelled": true,
        "code": "cancelled",
        "error": "MCP request cancelled"
    })
}

fn encode_uri_component(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ticket_ids_validate_upstream_rules() {
        assert!(valid_ticket_id(&json!("ticket-1")));
        assert!(valid_ticket_id(&json!(12)));
        assert!(!valid_ticket_id(&json!("")));
        assert!(!valid_ticket_id(&json!(0)));
        assert!(!valid_ticket_id(&json!(1.5)));
        assert!(!valid_ticket_id(&json!("x".repeat(129))));
    }

    #[test]
    fn unknown_outcome_keeps_recovery_ids() {
        let value = unknown_outcome(
            "scene/save",
            "lost reply",
            &[
                ("ticketId".into(), json!("t1")),
                ("requestId".into(), json!("r1")),
            ],
        );
        assert_eq!(value["success"], false);
        assert_eq!(value["outcomeUnknown"], true);
        assert_eq!(value["ticketId"], "t1");
        assert_eq!(value["requestId"], "r1");
        assert!(
            value["error"]
                .as_str()
                .unwrap()
                .contains("may have executed")
        );
    }

    #[test]
    fn uri_component_encodes_category() {
        assert_eq!(
            encode_uri_component("Project Guidelines"),
            "Project%20Guidelines"
        );
        assert_eq!(encode_uri_component("a/b"), "a%2Fb");
    }

    #[test]
    fn backoff_is_bounded() {
        let deadline = Instant::now() + Duration::from_millis(500);
        assert!(backoff_ms(0, deadline) <= Duration::from_millis(500));
        assert!(backoff_ms(10, deadline) <= Duration::from_millis(500));
    }

    #[test]
    fn transient_matches_pinned_status_set() {
        let error = BridgeError {
            status: Some(503),
            ..BridgeError::message("HTTP 503")
        };
        assert!(error.is_transient());
        let error = BridgeError {
            status: Some(400),
            ..BridgeError::message("HTTP 400")
        };
        assert!(!error.is_transient());
        let error = BridgeError {
            too_large: true,
            ..BridgeError::message("too large")
        };
        assert!(!error.is_transient());
    }
}
