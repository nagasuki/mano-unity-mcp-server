//! Protocol-faithful mock of the Unity Editor HTTP/queue bridge.
//!
//! Mirrors the fixtures used by the pinned Node suite: `/api/ping`, queue
//! info/submit/submit-once/status/status-scoped, `/api/context[/category]` and
//! legacy synchronous `POST /api/{route}`. Tests can register deterministic route
//! responders, queue delays and failure/unknown-outcome outcomes.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;

pub type Responder = Arc<dyn Fn(&Value) -> MockReply + Send + Sync>;
pub type ContextProvider = Arc<dyn Fn(Option<&str>) -> Option<Value> + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MockMode {
    Queue,
    Legacy,
}

#[derive(Debug, Clone)]
pub enum MockReply {
    Ok(Value),
    Fail(String),
    Timeout(String),
    Evict,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct SeenRequest {
    pub route: String,
    pub params: Value,
    pub agent_id: Option<String>,
    pub via: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct Ticket {
    #[serde(rename = "ticketId")]
    pub ticket_id: String,
    pub status: String,
    #[serde(rename = "agentId")]
    pub agent_id: String,
    pub result: Value,
    #[serde(rename = "errorMessage")]
    pub error_message: String,
}

#[derive(Debug, Clone)]
struct Pending {
    route: String,
    params: Value,
}

struct State {
    mode: MockMode,
    instance: Value,
    routes: HashMap<String, Responder>,
    context: Option<ContextProvider>,
    seen: Vec<SeenRequest>,
    submissions: Vec<Value>,
    polls: Vec<Value>,
    tickets: HashMap<String, Ticket>,
    pending: HashMap<String, Pending>,
    ticket_counter: u64,
    replays: HashMap<String, (String, String)>,
    queue_session_id: String,
    queue_started: Instant,
    processing_delay: Duration,
    response_delay: Duration,
}

impl State {
    fn queue_time_ms(&self) -> u64 {
        self.queue_started.elapsed().as_millis() as u64
    }

    fn complete_ticket(&mut self, ticket_id: &str) {
        let Some(pending) = self.pending.get(ticket_id).cloned() else {
            return;
        };
        let reply = match self.routes.get(&pending.route) {
            Some(responder) => responder(&pending.params),
            None => MockReply::Ok(json!({
                "mock": true,
                "route": pending.route,
                "echo": pending.params,
            })),
        };
        match reply {
            MockReply::Ok(value) => {
                if let Some(ticket) = self.tickets.get_mut(ticket_id) {
                    ticket.status = "Completed".into();
                    ticket.result = value;
                }
            }
            MockReply::Fail(message) => {
                if let Some(ticket) = self.tickets.get_mut(ticket_id) {
                    ticket.status = "Failed".into();
                    ticket.error_message = message;
                }
            }
            MockReply::Timeout(message) => {
                if let Some(ticket) = self.tickets.get_mut(ticket_id) {
                    ticket.status = "TimedOut".into();
                    ticket.error_message = message;
                }
            }
            MockReply::Evict => {
                self.tickets.remove(ticket_id);
                self.pending.remove(ticket_id);
            }
        }
    }
}

pub struct MockBridge {
    state: Arc<Mutex<State>>,
    addr: std::net::SocketAddr,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for MockBridge {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl MockBridge {
    pub async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock bridge");
        let addr = listener.local_addr().expect("mock bridge address");
        let session_id = "0123456789abcdef0123456789abcdef".to_string();
        let instance = json!({
            "status": "ok",
            "projectName": "MockProject",
            "projectPath": "C:/Mock/Project",
            "unityVersion": "6000.6.0f1",
            "isClone": false,
            "cloneIndex": -1,
            "protocolVersion": 2,
            "pluginVersion": "9.9.9-mock"
        });
        let state = Arc::new(Mutex::new(State {
            mode: MockMode::Queue,
            instance,
            routes: HashMap::new(),
            context: None,
            seen: Vec::new(),
            submissions: Vec::new(),
            polls: Vec::new(),
            tickets: HashMap::new(),
            pending: HashMap::new(),
            ticket_counter: 0,
            replays: HashMap::new(),
            queue_session_id: session_id,
            queue_started: Instant::now(),
            processing_delay: Duration::ZERO,
            response_delay: Duration::ZERO,
        }));
        let accept_state = Arc::clone(&state);
        let task = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let state = Arc::clone(&accept_state);
                tokio::spawn(async move {
                    let _ = handle_connection(stream, state).await;
                });
            }
        });
        Self { state, addr, task }
    }

    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    pub fn base_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.addr.port())
    }

    pub async fn on<F>(&self, route: &str, responder: F) -> &Self
    where
        F: Fn(&Value) -> MockReply + Send + Sync + 'static,
    {
        self.state
            .lock()
            .await
            .routes
            .insert(route.to_string(), Arc::new(responder));
        self
    }

    pub async fn set_mode(&self, mode: MockMode) {
        self.state.lock().await.mode = mode;
    }

    pub async fn set_queue_protocol(&self, enabled: bool) {
        let mut state = self.state.lock().await;
        if enabled {
            state.instance["protocolVersion"] = json!(2);
        } else {
            state.instance["protocolVersion"] = json!(1);
        }
    }

    pub async fn set_processing_delay(&self, delay: Duration) {
        self.state.lock().await.processing_delay = delay;
    }

    pub async fn set_response_delay(&self, delay: Duration) {
        self.state.lock().await.response_delay = delay;
    }

    pub async fn set_instance(&self, patch: Value) {
        let mut state = self.state.lock().await;
        if let (Some(instance), Some(patch)) = (state.instance.as_object_mut(), patch.as_object()) {
            for (key, value) in patch {
                instance.insert(key.clone(), value.clone());
            }
        }
    }

    pub async fn set_context<F>(&self, provider: F)
    where
        F: Fn(Option<&str>) -> Option<Value> + Send + Sync + 'static,
    {
        self.state.lock().await.context = Some(Arc::new(provider));
    }

    pub async fn clear_context(&self) {
        self.state.lock().await.context = None;
    }

    pub async fn seen(&self) -> Vec<SeenRequest> {
        self.state.lock().await.seen.clone()
    }

    pub async fn submissions(&self) -> Vec<Value> {
        self.state.lock().await.submissions.clone()
    }

    pub async fn polls(&self) -> Vec<Value> {
        self.state.lock().await.polls.clone()
    }

    pub async fn queue_session_id(&self) -> String {
        self.state.lock().await.queue_session_id.clone()
    }
}

async fn handle_connection(mut stream: TcpStream, state: Arc<Mutex<State>>) -> std::io::Result<()> {
    let mut buffer = Vec::new();
    let header_end;
    loop {
        if let Some(position) = find_bytes(&buffer, b"\r\n\r\n") {
            header_end = position;
            break;
        }
        let mut chunk = [0u8; 4096];
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            return Ok(());
        }
        buffer.extend_from_slice(&chunk[..read]);
        if buffer.len() > 2 * 1024 * 1024 {
            return Ok(());
        }
    }
    let header_text = String::from_utf8_lossy(&buffer[..header_end]).into_owned();
    let mut lines = header_text.split("\r\n");
    let Some(request_line) = lines.next() else {
        return Ok(());
    };
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("GET").to_string();
    let target = parts.next().unwrap_or("/").to_string();
    let headers: HashMap<String, String> = lines
        .filter_map(|line| {
            let (name, value) = line.split_once(':')?;
            Some((name.trim().to_ascii_lowercase(), value.trim().to_string()))
        })
        .collect();
    let content_length = headers
        .get("content-length")
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = buffer[header_end + 4..].to_vec();
    while body.len() < content_length {
        let mut chunk = [0u8; 8192];
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    body.truncate(content_length);
    let agent_id = headers.get("x-agent-id").cloned();

    let response_delay = state.lock().await.response_delay;
    if !response_delay.is_zero() {
        tokio::time::sleep(response_delay).await;
    }

    let (status, response) = route_request(&method, &target, &body, agent_id, &state).await;
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        404 => "Not Found",
        409 => "Conflict",
        410 => "Gone",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "Response",
    };
    let text = serde_json::to_vec(&response).unwrap_or_else(|_| b"{}".to_vec());
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        text.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(&text).await?;
    stream.shutdown().await?;
    Ok(())
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn parse_url(target: &str) -> (String, HashMap<String, String>) {
    let (path, query) = match target.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (target, None),
    };
    let mut params = HashMap::new();
    if let Some(query) = query {
        for pair in query.split('&') {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            params.insert(percent_decode(key), percent_decode(value));
        }
    }
    (path.to_string(), params)
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok();
            if let Some(byte) = hex.and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
                out.push(byte);
                index += 3;
                continue;
            }
        }
        out.push(if bytes[index] == b'+' {
            b' '
        } else {
            bytes[index]
        });
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

async fn route_request(
    method: &str,
    target: &str,
    body: &[u8],
    agent_id: Option<String>,
    state_handle: &Arc<Mutex<State>>,
) -> (u16, Value) {
    let state = state_handle;
    let (full_path, query) = parse_url(target);
    if !full_path.starts_with("/api/") {
        return (404, json!({ "error": "Not found" }));
    }
    let path = full_path.strip_prefix("/api/").unwrap_or("").to_string();
    if path == "ping" {
        let state = state.lock().await;
        return (200, state.instance.clone());
    }
    if path == "queue/info" {
        let state = state.lock().await;
        let mut info = json!({
            "totalPending": state.tickets.values().filter(|ticket| matches!(ticket.status.as_str(), "Queued" | "Executing")).count(),
            "activeAgents": 0,
            "perAgent": {},
            "completedCacheSize": state.tickets.len(),
        });
        if state.instance["protocolVersion"].as_i64().unwrap_or(0) >= 2 {
            let time = state.queue_time_ms();
            if let Some(object) = info.as_object_mut() {
                object.insert(
                    "protocolVersion".into(),
                    state.instance["protocolVersion"].clone(),
                );
                object.insert(
                    "queueSessionId".into(),
                    Value::String(state.queue_session_id.clone()),
                );
                object.insert("queueSessionTimeMs".into(), json!(time));
                object.insert("queueRetryWindowMs".into(), json!(120000));
            }
        }
        return (200, info);
    }
    if (path == "queue/submit" || path == "queue/submit-once") && method == "POST" {
        let Ok(payload) = serde_json::from_slice::<Value>(body) else {
            return (400, json!({ "error": "invalid JSON" }));
        };
        let mut state = state.lock().await;
        if state.mode == MockMode::Legacy {
            return (404, json!({ "error": "Unknown route" }));
        }
        if path == "queue/submit-once"
            && state.instance["protocolVersion"].as_i64().unwrap_or(0) < 2
        {
            return (404, json!({ "error": "Unknown route" }));
        }
        state.submissions.push(payload.clone());
        let mut replay_key = None;
        if path == "queue/submit-once" {
            let session = payload
                .get("queueSessionId")
                .and_then(Value::as_str)
                .unwrap_or("");
            if session != state.queue_session_id {
                return (
                    409,
                    json!({ "error": "Queue session changed", "code": "queue_session_changed" }),
                );
            }
            let now = state.queue_time_ms() as i64;
            let expires = payload
                .get("expiresAtMs")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            if expires <= now {
                return (
                    410,
                    json!({ "error": "Submission expired", "code": "request_expired" }),
                );
            }
            let key = format!(
                "{}:{}",
                payload.get("agentId").and_then(Value::as_str).unwrap_or(""),
                payload
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
            );
            if let Some((previous_payload, previous_ticket)) = state.replays.get(&key).cloned() {
                let text = serde_json::to_string(&payload).unwrap_or_default();
                if previous_payload != text {
                    return (
                        409,
                        json!({ "error": "Request conflict", "code": "request_conflict" }),
                    );
                }
                if !state.tickets.contains_key(&previous_ticket) {
                    return (
                        410,
                        json!({ "error": "Result expired", "code": "result_expired" }),
                    );
                }
                return (
                    202,
                    json!({
                        "ticketId": previous_ticket,
                        "queueSessionId": state.queue_session_id,
                    }),
                );
            }
            replay_key = Some(key);
        }
        let raw_path = payload.get("apiPath").and_then(Value::as_str).unwrap_or("");
        let route = raw_path
            .trim_start_matches('/')
            .strip_prefix("api/")
            .unwrap_or(raw_path.trim_start_matches('/'))
            .to_string();
        let params = payload
            .get("body")
            .and_then(Value::as_str)
            .and_then(|body| serde_json::from_str::<Value>(body).ok())
            .unwrap_or(Value::Null);
        let request_agent = agent_id.clone().or_else(|| {
            payload
                .get("agentId")
                .and_then(Value::as_str)
                .map(str::to_string)
        });
        state.seen.push(SeenRequest {
            route: route.clone(),
            params: params.clone(),
            agent_id: request_agent.clone(),
            via: "queue".into(),
        });
        state.ticket_counter += 1;
        let ticket_id = format!("ticket-{}", state.ticket_counter);
        let ticket_agent = payload
            .get("agentId")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        state.tickets.insert(
            ticket_id.clone(),
            Ticket {
                ticket_id: ticket_id.clone(),
                status: "Queued".into(),
                agent_id: ticket_agent.clone(),
                result: Value::Null,
                error_message: String::new(),
            },
        );
        state
            .pending
            .insert(ticket_id.clone(), Pending { route, params });
        if let Some(key) = replay_key {
            state.replays.insert(
                key,
                (
                    serde_json::to_string(&payload).unwrap_or_default(),
                    ticket_id.clone(),
                ),
            );
        }
        let delay = state.processing_delay;
        let position = state.tickets.len();
        let session_id = state.queue_session_id.clone();
        if delay.is_zero() {
            state.complete_ticket(&ticket_id);
        } else {
            let state_clone = Arc::clone(state_handle);
            let ticket_id_clone = ticket_id.clone();
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                let mut state = state_clone.lock().await;
                state.complete_ticket(&ticket_id_clone);
            });
        }
        let mut response = json!({
            "ticketId": ticket_id,
            "status": "Queued",
            "position": position,
        });
        if path == "queue/submit-once"
            && let Some(object) = response.as_object_mut()
        {
            object.insert("queueSessionId".into(), Value::String(session_id));
        }
        return (202, response);
    }
    if path == "queue/status" || path == "queue/status-scoped" {
        let mut guard = state.lock().await;
        let ticket_id = query.get("ticketId").cloned().unwrap_or_default();
        let session = query.get("queueSessionId").cloned();
        let expected = guard.queue_session_id.clone();
        guard.polls.push(json!({
            "ticketId": ticket_id,
            "queueSessionId": session,
            "agentId": agent_id,
        }));
        if path == "queue/status-scoped" && session.as_deref() != Some(expected.as_str()) {
            return (
                409,
                json!({ "error": "Queue session changed", "code": "queue_session_changed" }),
            );
        }
        let Some(ticket) = guard.tickets.get(&ticket_id) else {
            return (404, json!({ "error": "Ticket not found" }));
        };
        return (200, ticket_wire(ticket));
    }
    if path == "context" || path.starts_with("context/") {
        let category = if path == "context" {
            None
        } else {
            Some(percent_decode(path.strip_prefix("context/").unwrap_or("")))
        };
        let state = state.lock().await;
        if let Some(provider) = &state.context
            && let Some(value) = provider(category.as_deref())
        {
            return (200, value);
        }
        return (404, json!({ "error": "No project context configured" }));
    }
    if method == "POST" {
        let params: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
        let mut state = state.lock().await;
        state.seen.push(SeenRequest {
            route: path.clone(),
            params: params.clone(),
            agent_id,
            via: "legacy".into(),
        });
        let reply = match state.routes.get(&path) {
            Some(responder) => responder(&params),
            None => MockReply::Ok(json!({
                "mock": true,
                "route": path,
                "echo": params,
            })),
        };
        return match reply {
            MockReply::Ok(value) => (200, value),
            MockReply::Fail(message) => (200, json!({ "success": false, "error": message })),
            MockReply::Timeout(message) => (200, json!({ "success": false, "error": message })),
            MockReply::Evict => (200, json!({ "success": true, "data": { "evicted": true } })),
        };
    }
    (404, json!({ "error": format!("Unknown route: {path}") }))
}

fn ticket_wire(ticket: &Ticket) -> Value {
    json!({
        "ticketId": ticket.ticket_id,
        "status": ticket.status,
        "agentId": ticket.agent_id,
        "result": if ticket.status == "Completed" { ticket.result.clone() } else { Value::Null },
        "errorMessage": ticket.error_message,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn mock_queue_round_trip() {
        let bridge = MockBridge::start().await;
        let client = reqwest::Client::new();
        let info: Value = client
            .get(format!("{}/api/queue/info", bridge.base_url()))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(info["protocolVersion"], 2);
        let payload = json!({
            "apiPath": "editor/state",
            "method": "POST",
            "body": "{}",
            "agentId": "agent-a",
        });
        let submit: Value = client
            .post(format!("{}/api/queue/submit", bridge.base_url()))
            .json(&payload)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let ticket_id = submit["ticketId"].as_str().unwrap();
        let ticket: Value = client
            .get(format!(
                "{}/api/queue/status?ticketId={ticket_id}",
                bridge.base_url()
            ))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(ticket["status"], "Completed");
        assert!(ticket["result"].get("mock").is_some());
        assert_eq!(bridge.seen().await[0].route, "editor/state");
    }
}
