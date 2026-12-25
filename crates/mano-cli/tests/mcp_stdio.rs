//! Black-box MCP stdio tests for the native `manou mcp serve` adapter.
//! These spawn the compiled executable and speak newline-delimited JSON-RPC over
//! its real stdin/stdout, so framing, no-stdout-diagnostics and queue behavior are
//! exercised end to end without Node.js.

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use mano_mock_bridge::{MockBridge, MockMode, MockReply};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "manou-mcp-test-{}-{}",
            std::process::id(),
            TEST_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("create test dir");
        Self { path }
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

struct McpProcess {
    child: Child,
    stdin: ChildStdin,
    stdout: Lines<BufReader<ChildStdout>>,
    stderr: Arc<Mutex<String>>,
    next_id: u64,
}

impl McpProcess {
    async fn start(bridge_port: u16, extra_env: &[(&str, &str)]) -> Self {
        let dir = TestDir::new();
        let registry_path = dir.path.join("instances.json");
        let mut command = Command::new(env!("CARGO_BIN_EXE_manou"));
        command.arg("mcp").arg("serve");
        command.env("UNITY_BRIDGE_HOST", "127.0.0.1");
        command.env("UNITY_BRIDGE_PORT", bridge_port.to_string());
        command.env("UNITY_PORT_RANGE_START", bridge_port.to_string());
        command.env("UNITY_PORT_RANGE_END", bridge_port.to_string());
        command.env("UNITY_INSTANCE_REGISTRY", &registry_path);
        command.env("UNITY_QUEUE_POLL_INTERVAL", "10");
        command.env("UNITY_QUEUE_POLL_MAX", "30");
        command.env("UNITY_QUEUE_POLL_TIMEOUT", "15000");
        command.env("UNITY_BRIDGE_TIMEOUT", "15000");
        command.env("UNITY_MCP_AGENT_STATE_LIMIT", "1024");
        command.env("LOCALAPPDATA", &dir.path);
        command.env("HOME", &dir.path);
        for (key, value) in extra_env {
            command.env(key, value);
        }
        command.stdin(Stdio::piped());
        command.stdout(Stdio::piped());
        command.stderr(Stdio::piped());
        command.kill_on_drop(true);
        let mut child = command.spawn().expect("spawn manou");
        let stdin = child.stdin.take().expect("stdin");
        let stdout = BufReader::new(child.stdout.take().expect("stdout")).lines();
        let stderr_pipe = child.stderr.take().expect("stderr");
        let stderr = Arc::new(Mutex::new(String::new()));
        let stderr_clone = Arc::clone(&stderr);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr_pipe).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let mut guard = stderr_clone.lock().await;
                guard.push_str(&line);
                guard.push('\n');
                if guard.len() > 64 * 1024 {
                    let truncate_to = guard.len() - 32 * 1024;
                    let _ = guard.drain(..truncate_to);
                }
            }
        });
        Self {
            child,
            stdin,
            stdout,
            stderr,
            next_id: 1,
        }
    }

    async fn send(&mut self, message: &Value) {
        let line = format!("{message}\n");
        self.stdin
            .write_all(line.as_bytes())
            .await
            .expect("write JSON-RPC");
        self.stdin.flush().await.expect("flush JSON-RPC");
    }

    async fn read_json(&mut self, timeout: Duration) -> Option<Value> {
        let next = self.stdout.next_line();
        match tokio::time::timeout(timeout, next).await {
            Ok(Ok(Some(line))) => serde_json::from_str(&line).ok(),
            _ => None,
        }
    }

    async fn send_request(&mut self, method: &str, params: Value) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        self.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))
        .await;
        id
    }

    async fn wait_for_id(&mut self, id: u64, timeout: Duration) -> Value {
        loop {
            let Some(message) = self.read_json(timeout).await else {
                let stderr = self.stderr.lock().await.clone();
                panic!("timed out waiting for JSON-RPC id {id}; stderr:\n{stderr}");
            };
            if message.get("id").and_then(Value::as_u64) == Some(id) {
                return message;
            }
        }
    }

    async fn request(&mut self, method: &str, params: Value) -> Value {
        let id = self.send_request(method, params).await;
        self.wait_for_id(id, Duration::from_secs(15)).await
    }

    async fn initialize(&mut self) -> Value {
        let response = self
            .request(
                "initialize",
                json!({
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": { "name": "mano-stdio-test", "version": "0.1.0" }
                }),
            )
            .await;
        self.send(&json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }))
        .await;
        response
    }

    async fn list_tools(&mut self) -> Value {
        self.request("tools/list", json!({})).await
    }

    async fn call_tool(&mut self, name: &str, arguments: Value) -> Value {
        self.request(
            "tools/call",
            json!({ "name": name, "arguments": arguments }),
        )
        .await
    }

    async fn call_tool_with_meta(&mut self, name: &str, arguments: Value, meta: Value) -> Value {
        self.request(
            "tools/call",
            json!({ "name": name, "arguments": arguments, "_meta": meta }),
        )
        .await
    }

    async fn stderr(&self) -> String {
        self.stderr.lock().await.clone()
    }
}

impl Drop for McpProcess {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}

fn result_text(response: &Value) -> String {
    response["result"]["content"]
        .as_array()
        .map(|blocks| {
            blocks
                .iter()
                .filter_map(|block| block.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

fn last_json_payload(response: &Value) -> Value {
    let blocks = response["result"]["content"]
        .as_array()
        .expect("content blocks");
    for block in blocks.iter().rev() {
        if let Some(text) = block.get("text").and_then(Value::as_str)
            && let Ok(value) = serde_json::from_str::<Value>(text)
        {
            return value;
        }
    }
    panic!("no JSON text block in {}", response);
}

#[tokio::test]
async fn initialize_and_list_tools_match_pinned_surface() {
    let bridge = MockBridge::start().await;
    let mut mcp = McpProcess::start(bridge.port(), &[]).await;
    let init = mcp.initialize().await;
    assert!(init.get("error").is_none(), "initialize failed: {init}");
    assert_eq!(init["result"]["serverInfo"]["name"], "mano-unity");
    assert!(init["result"]["capabilities"].get("tools").is_some());
    assert!(init["result"]["capabilities"].get("resources").is_some());

    let tools = mcp.list_tools().await;
    let list = tools["result"]["tools"].as_array().expect("tools");
    assert_eq!(
        list.len(),
        92,
        "pinned 80 upstream tools plus 12 implemented additive Mano tools"
    );
    let names: Vec<&str> = list
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    let upstream_names: Vec<&str> = names
        .iter()
        .copied()
        .filter(|name| name.starts_with("unity_"))
        .collect();
    assert_eq!(
        upstream_names.len(),
        80,
        "pinned upstream surface preserved"
    );
    assert_eq!(names.first().copied(), Some("unity_list_instances"));
    assert_eq!(
        upstream_names.last().copied(),
        Some("unity_get_project_context")
    );
    for tool_name in [
        "mano_project",
        "mano_worker",
        "mano_resources",
        "mano_daemon",
        "mano_capabilities",
        "mano_compile",
        "mano_preview_scene",
        "mano_preview_ui",
        "mano_preview_runtime",
        "mano_doctor",
        "mano_benchmark",
        "mano_view",
    ] {
        assert!(
            names.contains(&tool_name),
            "missing additive tool {tool_name}"
        );
    }
    assert!(names.contains(&"unity_advanced_tool"));
    assert!(names.contains(&"unity_list_advanced_tools"));
    assert!(!names.contains(&"unity_terrain_create"));
    let view = list
        .iter()
        .find(|tool| tool["name"] == "mano_view")
        .unwrap();
    assert_eq!(
        view["inputSchema"]["properties"]["view"]["enum"],
        serde_json::json!(["game", "simulator"]),
        "mano_view exposes its input schema to MCP clients"
    );
    assert_eq!(
        view["inputSchema"]["required"],
        serde_json::json!(["view"]),
        "mano_view schema marks view as required"
    );
    let scene = list
        .iter()
        .find(|tool| tool["name"] == "unity_scene_info")
        .unwrap();
    assert_eq!(scene["inputSchema"]["properties"]["port"]["type"], "number");
    let list_instances = list
        .iter()
        .find(|tool| tool["name"] == "unity_list_instances")
        .unwrap();
    assert!(
        list_instances["inputSchema"]["properties"]
            .get("port")
            .is_none()
    );
    let hub = list
        .iter()
        .find(|tool| tool["name"] == "unity_hub_list_editors")
        .unwrap();
    assert!(hub["inputSchema"]["properties"].get("port").is_none());
}

#[tokio::test]
async fn mano_capabilities_tool_reports_embedded_matrix_honestly() {
    let bridge = MockBridge::start().await;
    let mut mcp = McpProcess::start(bridge.port(), &[]).await;
    mcp.initialize().await;
    let result = mcp
        .call_tool("mano_capabilities", json!({"project": "demo-project"}))
        .await;
    assert!(result.get("error").is_none(), "tool error: {result}");
    assert_eq!(result["result"]["isError"], false, "{result}");
    let payload = last_json_payload(&result);
    assert_eq!(payload["success"], true, "{payload}");
    assert_eq!(payload["project"], "demo-project");
    assert_eq!(payload["toolCounts"]["upstreamDeclared"], 349);
    assert_eq!(payload["toolCounts"]["upstreamExposedDirectly"], 80);
    assert_eq!(payload["toolCounts"]["manoDeclared"], 12);
    assert_eq!(payload["toolCounts"]["manoImplemented"], 12);
    assert_eq!(payload["toolCounts"]["manoReserved"], 0);
    assert!(payload["matrixSummary"]["verified"].as_u64().unwrap() >= 115);
    assert!(payload["matrixSummary"]["blocked"].as_u64().unwrap() >= 1);
}

#[tokio::test]
async fn call_tool_uses_queue_and_injects_instance_prompt_once() {
    let bridge = MockBridge::start().await;
    let mut mcp = McpProcess::start(bridge.port(), &[]).await;
    mcp.initialize().await;

    let ping = mcp.call_tool("unity_editor_ping", json!({})).await;
    assert!(ping.get("error").is_none(), "ping error: {ping}");
    let text = result_text(&ping);
    assert!(text.contains("UNITY INSTANCE (auto-connected)"), "{text}");
    let pong = last_json_payload(&ping);
    assert_eq!(pong["connected"], true, "{pong}");
    assert_eq!(pong["projectName"], "MockProject");

    let state = mcp.call_tool("unity_editor_state", json!({})).await;
    assert_eq!(
        state["result"].get("isError").and_then(Value::as_bool),
        Some(false),
        "{state}"
    );
    let payload = last_json_payload(&state);
    assert_eq!(payload["success"], true);
    assert_eq!(payload["data"]["route"], "editor/state");
    assert_eq!(payload["data"]["echo"], json!({}));
    let seen = bridge.seen().await;
    let last = seen.last().expect("seen request");
    assert_eq!(last.route, "editor/state");
    assert_eq!(last.via, "queue");
    let submissions = bridge.submissions().await;
    assert_eq!(submissions.len(), 1);
    assert!(
        submissions[0]["requestId"].as_str().is_some(),
        "protocol-2 submit-once must carry requestId: {}",
        submissions[0]
    );
    assert!(submissions[0]["queueSessionId"].as_str().is_some());
    assert!(
        submissions[0]["agentId"]
            .as_str()
            .unwrap()
            .starts_with("agent-")
    );
    let polls = bridge.polls().await;
    assert_eq!(polls.len(), 1);
    assert!(
        polls[0]
            .get("queueSessionId")
            .and_then(Value::as_str)
            .is_some()
    );
}

#[tokio::test]
async fn explicit_port_routes_without_global_selection() {
    let bridge = MockBridge::start().await;
    bridge
        .on("editor/state", |_| MockReply::Ok(json!({"ok": true})))
        .await;
    let mut mcp = McpProcess::start(bridge.port(), &[]).await;
    mcp.initialize().await;
    let state = mcp
        .call_tool("unity_editor_state", json!({ "port": bridge.port() }))
        .await;
    let payload = last_json_payload(&state);
    assert_eq!(payload["data"]["ok"], true);
    // No instance-prompt block when routing by explicit port.
    assert!(!result_text(&state).contains("UNITY INSTANCE"));
}

#[tokio::test]
async fn legacy_bridge_falls_back_and_keeps_envelope() {
    let bridge = MockBridge::start().await;
    bridge.set_mode(MockMode::Legacy).await;
    bridge.set_queue_protocol(false).await;
    let mut mcp = McpProcess::start(bridge.port(), &[]).await;
    mcp.initialize().await;
    let state = mcp
        .call_tool("unity_editor_state", json!({ "port": bridge.port() }))
        .await;
    let payload = last_json_payload(&state);
    assert_eq!(payload["success"], true);
    assert_eq!(payload["data"]["route"], "editor/state");
    let seen = bridge.seen().await;
    assert_eq!(seen.last().unwrap().via, "legacy");
    assert!(
        bridge.submissions().await.is_empty(),
        "legacy bridge must not retain submitted queue tickets"
    );
}

#[tokio::test]
async fn malformed_tool_and_unknown_tool_are_structured() {
    let bridge = MockBridge::start().await;
    let mut mcp = McpProcess::start(bridge.port(), &[]).await;
    mcp.initialize().await;
    let unknown = mcp.call_tool("unity_does_not_exist", json!({})).await;
    assert_eq!(unknown["result"]["isError"], true);
    assert!(result_text(&unknown).contains("Unknown tool: unity_does_not_exist"));

    let missing_name = mcp.request("tools/call", json!({ "arguments": {} })).await;
    assert!(missing_name.get("error").is_some(), "{missing_name}");

    // Invalid JSON on the wire must not corrupt later framing or leak stdout noise.
    mcp.stdin
        .write_all(b"{not-json}\n")
        .await
        .expect("write malformed json");
    mcp.stdin.flush().await.unwrap();
    let parse_error = mcp.read_json(Duration::from_secs(5)).await;
    if let Some(message) = parse_error {
        assert_eq!(message.get("jsonrpc").and_then(Value::as_str), Some("2.0"));
        assert!(message.get("error").is_some() || message.get("id").is_some());
    }
    let after = mcp
        .call_tool("unity_editor_state", json!({"port": bridge.port()}))
        .await;
    assert_eq!(after["result"]["isError"], false, "{after}");
    let stderr = mcp.stderr().await;
    assert!(stderr.contains("retrying") || stderr.is_empty() || !stderr.contains("Debug"));
}

#[tokio::test]
async fn connection_refused_returns_unavailable_and_recovers() {
    let bridge = MockBridge::start().await;
    // Find a port that was just released so connections are refused.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let dead_port = listener.local_addr().unwrap().port();
    drop(listener);
    let mut mcp = McpProcess::start(dead_port, &[]).await;
    mcp.initialize().await;
    let ping = mcp.call_tool("unity_editor_ping", json!({})).await;
    let pong = last_json_payload(&ping);
    assert_eq!(pong["connected"], false, "{pong}");
    assert!(pong["error"].as_str().unwrap().contains("bridge"));
    // The process must still answer after an unavailable endpoint.
    let tools = mcp.list_tools().await;
    assert_eq!(tools["result"]["tools"].as_array().unwrap().len(), 92);

    // Point the same server at a live bridge with explicit routing.
    drop(mcp);
    let mut mcp = McpProcess::start(bridge.port(), &[]).await;
    mcp.initialize().await;
    let state = mcp
        .call_tool("unity_editor_state", json!({"port": bridge.port()}))
        .await;
    assert_eq!(state["result"]["isError"], false);
}

#[tokio::test]
async fn oversized_tool_response_is_bounded() {
    let bridge = MockBridge::start().await;
    bridge
        .on("editor/state", |_| {
            MockReply::Ok(json!({"success": true, "data": {"blob": "x".repeat(16 * 1024)}}))
        })
        .await;
    let mut mcp = McpProcess::start(bridge.port(), &[("UNITY_RESPONSE_HARD_LIMIT", "2048")]).await;
    mcp.initialize().await;
    let response = mcp
        .call_tool("unity_editor_state", json!({"port": bridge.port()}))
        .await;
    assert_eq!(response["result"]["isError"], true, "{response}");
    let payload = last_json_payload(&response);
    assert_eq!(payload["code"], "response_too_large");
    assert_eq!(payload["success"], false);
    assert_eq!(payload["tool"], "unity_editor_state");
    assert!(payload["responseBytes"].as_u64().unwrap() > 2048);
    assert_eq!(payload["limitBytes"], 2048);
}

#[tokio::test]
async fn queue_poll_deadline_reports_unknown_outcome_without_replay() {
    let bridge = MockBridge::start().await;
    bridge.set_processing_delay(Duration::from_secs(10)).await;
    let mut mcp = McpProcess::start(bridge.port(), &[("UNITY_QUEUE_POLL_TIMEOUT", "120")]).await;
    mcp.initialize().await;
    let started = std::time::Instant::now();
    let response = mcp
        .call_tool("unity_editor_state", json!({"port": bridge.port()}))
        .await;
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "deadline was not enforced"
    );
    assert_eq!(response["result"]["isError"], true, "{response}");
    let payload = last_json_payload(&response);
    assert_eq!(payload["outcomeUnknown"], true, "{payload}");
    assert!(
        payload["error"]
            .as_str()
            .unwrap()
            .contains("Queue polling timed out"),
        "{payload}"
    );
    assert_eq!(
        bridge.submissions().await.len(),
        1,
        "an accepted write must never be resubmitted after polling expires"
    );
    assert!(bridge.polls().await.len() >= 2);
}

#[tokio::test]
async fn oversized_http_response_is_rejected_before_parsing() {
    let bridge = MockBridge::start().await;
    bridge
        .on("editor/state", |_| {
            MockReply::Ok(json!({"success": true, "data": {"blob": "x".repeat(16 * 1024)}}))
        })
        .await;
    let mut mcp = McpProcess::start(bridge.port(), &[("UNITY_HTTP_RESPONSE_LIMIT", "4096")]).await;
    mcp.initialize().await;
    let response = mcp
        .call_tool("unity_editor_state", json!({"port": bridge.port()}))
        .await;
    let payload = last_json_payload(&response);
    assert_eq!(payload["success"], false, "{payload}");
    let text = payload["error"].as_str().unwrap_or("");
    assert!(
        text.contains("http_response_too_large") || text.contains("too large"),
        "{payload}"
    );
    let _ = mcp.list_tools().await;
}

#[tokio::test]
async fn concurrent_calls_are_not_cross_wired() {
    let bridge = MockBridge::start().await;
    bridge
        .on("editor/state", |params| {
            MockReply::Ok(json!({
                "echo": params,
                "marker": params.get("marker").cloned().unwrap_or(Value::Null)
            }))
        })
        .await;
    let mut mcp = McpProcess::start(bridge.port(), &[]).await;
    mcp.initialize().await;
    let id_one = mcp
        .send_request(
            "tools/call",
            json!({
                "name": "unity_editor_state",
                "arguments": {"port": bridge.port(), "marker": "one"},
            }),
        )
        .await;
    let id_two = mcp
        .send_request(
            "tools/call",
            json!({
                "name": "unity_editor_state",
                "arguments": {"port": bridge.port(), "marker": "two"},
            }),
        )
        .await;
    let mut responses = Vec::new();
    for _ in 0..2 {
        let message = mcp
            .read_json(Duration::from_secs(10))
            .await
            .expect("concurrent response");
        responses.push(message);
    }
    let one = responses
        .iter()
        .find(|message| message["id"] == id_one)
        .expect("id one");
    let two = responses
        .iter()
        .find(|message| message["id"] == id_two)
        .expect("id two");
    assert_eq!(last_json_payload(one)["data"]["marker"], "one");
    assert_eq!(last_json_payload(two)["data"]["marker"], "two");
}

#[tokio::test]
async fn cancelled_request_is_dropped_and_server_stays_healthy() {
    let bridge = MockBridge::start().await;
    bridge.set_processing_delay(Duration::from_secs(10)).await;
    let mut mcp = McpProcess::start(bridge.port(), &[]).await;
    mcp.initialize().await;
    let request_id = mcp
        .send_request(
            "tools/call",
            json!({
                "name": "unity_editor_state",
                "arguments": {"port": bridge.port()},
            }),
        )
        .await;
    // Wait until the server submitted the ticket, then cancel the in-flight request.
    let mut submitted = false;
    for _ in 0..200 {
        if !bridge.submissions().await.is_empty() {
            submitted = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(submitted, "tool call did not reach the mock bridge");
    mcp.send(&json!({
        "jsonrpc": "2.0",
        "method": "notifications/cancelled",
        "params": {"requestId": request_id, "reason": "test cancellation"}
    }))
    .await;
    // A cancelled request must not produce a tool response.
    let late = mcp.read_json(Duration::from_millis(300)).await;
    assert!(
        late.is_none(),
        "server returned a response after cancellation: {late:?}"
    );
    // The stdio session remains healthy.
    let tools = mcp.list_tools().await;
    assert_eq!(tools["result"]["tools"].as_array().unwrap().len(), 92);
}

#[tokio::test]
async fn queue_failure_and_unknown_outcome_are_surfaced() {
    let bridge = MockBridge::start().await;
    bridge
        .on("editor/state", |_| {
            MockReply::Timeout("main thread timed out".into())
        })
        .await;
    let mut mcp = McpProcess::start(bridge.port(), &[]).await;
    mcp.initialize().await;
    let response = mcp
        .call_tool("unity_editor_state", json!({"port": bridge.port()}))
        .await;
    assert_eq!(response["result"]["isError"], true, "{response}");
    let payload = last_json_payload(&response);
    assert_eq!(payload["outcomeUnknown"], true, "{payload}");
    assert!(
        payload["error"]
            .as_str()
            .unwrap()
            .contains("Outcome unknown")
    );
    assert!(payload.get("ticketId").is_some());
    assert!(payload.get("requestId").is_some());
    assert!(payload.get("queueSessionId").is_some());
}

#[tokio::test]
async fn project_context_is_injected_once_and_exposed_as_resources() {
    let bridge = MockBridge::start().await;
    bridge
        .set_context(|category| match category {
            None => Some(json!({
                "enabled": true,
                "categories": [{"category": "Rules", "content": "Keep tests deterministic."}]
            })),
            Some("Rules") => Some(json!({"content": "Keep tests deterministic."})),
            Some("Game Design") => Some(json!({"content": "Design content"})),
            _ => None,
        })
        .await;
    let mut mcp = McpProcess::start(bridge.port(), &[]).await;
    mcp.initialize().await;

    let state = mcp
        .call_tool("unity_editor_state", json!({"port": bridge.port()}))
        .await;
    let combined = result_text(&state);
    assert!(combined.contains("PROJECT CONTEXT"), "{combined}");
    assert!(combined.contains("Keep tests deterministic."));
    let second = mcp
        .call_tool("unity_editor_state", json!({"port": bridge.port()}))
        .await;
    assert!(!result_text(&second).contains("PROJECT CONTEXT"));

    let resources = mcp
        .request("resources/list", json!({"_meta": {"port": bridge.port()}}))
        .await;
    let list = resources["result"]["resources"].as_array().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["uri"], "unity-context://Rules");
    assert_eq!(list[0]["mimeType"], "text/markdown");

    let read = mcp
        .request(
            "resources/read",
            json!({"uri": "unity-context://Rules", "_meta": {"port": bridge.port()}}),
        )
        .await;
    assert_eq!(
        read["result"]["contents"][0]["text"],
        "Keep tests deterministic."
    );
    assert_eq!(
        read["result"]["contents"][0]["uri"],
        "unity-context://Rules"
    );

    let bad = mcp
        .request(
            "resources/read",
            json!({"uri": "unity-context://Missing", "_meta": {"port": bridge.port()}}),
        )
        .await;
    assert!(bad.get("error").is_some(), "{bad}");
}

#[tokio::test]
async fn explicit_agent_meta_is_used_for_queue_and_context() {
    let bridge = MockBridge::start().await;
    bridge
        .set_context(|category| {
            if category.is_none() {
                Some(json!({
                    "enabled": true,
                    "categories": [{"category": "Rules", "content": "Meta-aware context."}]
                }))
            } else {
                None
            }
        })
        .await;
    let mut mcp = McpProcess::start(bridge.port(), &[]).await;
    mcp.initialize().await;
    let response = mcp
        .call_tool_with_meta(
            "unity_editor_state",
            json!({"port": bridge.port()}),
            json!({"agentId": "meta-agent"}),
        )
        .await;
    assert_eq!(response["result"]["isError"], false, "{response}");
    let submissions = bridge.submissions().await;
    assert_eq!(
        submissions[0]["agentId"], "meta-agent",
        "explicit _meta.agentId must reach the queue submission: {}",
        submissions[0]
    );
    assert!(result_text(&response).contains("Meta-aware context."));
}

#[tokio::test]
async fn two_projects_stay_isolated_across_concurrent_agents() {
    let alpha = MockBridge::start().await;
    let beta = MockBridge::start().await;
    alpha
        .set_instance(json!({"projectName": "Alpha", "projectPath": "C:/Projects/Alpha"}))
        .await;
    beta.set_instance(json!({"projectName": "Beta", "projectPath": "C:/Projects/Beta"}))
        .await;
    alpha
        .set_context(|category| {
            if category.is_none() {
                Some(json!({
                    "enabled": true,
                    "categories": [{"category": "Rules", "content": "Alpha project rules."}]
                }))
            } else {
                None
            }
        })
        .await;
    beta.set_context(|category| {
        if category.is_none() {
            Some(json!({
                "enabled": true,
                "categories": [{"category": "Rules", "content": "Beta project rules."}]
            }))
        } else {
            None
        }
    })
    .await;

    let directory = TestDir::new();
    let registry = directory.path.join("instances.json");
    std::fs::write(
        &registry,
        json!([{"port": alpha.port()}, {"port": beta.port()}]).to_string(),
    )
    .unwrap();
    let registry_path = registry.to_string_lossy().into_owned();
    let dir_path = directory.path.to_string_lossy().into_owned();
    let mut mcp = McpProcess::start(
        alpha.port(),
        &[
            ("UNITY_INSTANCE_REGISTRY", &registry_path),
            ("LOCALAPPDATA", &dir_path),
            ("HOME", &dir_path),
        ],
    )
    .await;
    mcp.initialize().await;

    let select_alpha = mcp
        .call_tool_with_meta(
            "unity_select_instance",
            json!({"projectName": "Alpha"}),
            json!({"agentId": "agent-alpha"}),
        )
        .await;
    assert_eq!(
        last_json_payload(&select_alpha)["success"],
        true,
        "{select_alpha}"
    );
    let select_beta = mcp
        .call_tool_with_meta(
            "unity_select_instance",
            json!({"projectName": "Beta"}),
            json!({"agentId": "agent-beta"}),
        )
        .await;
    assert_eq!(
        last_json_payload(&select_beta)["success"],
        true,
        "{select_beta}"
    );

    // Both agents call the same unpinned tool concurrently; each must hit its own
    // selected project and receive that project's context.
    let alpha_id = mcp
        .send_request(
            "tools/call",
            json!({
                "name": "unity_editor_state",
                "arguments": {},
                "_meta": {"agentId": "agent-alpha"}
            }),
        )
        .await;
    let beta_id = mcp
        .send_request(
            "tools/call",
            json!({
                "name": "unity_editor_state",
                "arguments": {},
                "_meta": {"agentId": "agent-beta"}
            }),
        )
        .await;
    let mut responses = Vec::new();
    for _ in 0..2 {
        responses.push(
            mcp.read_json(Duration::from_secs(10))
                .await
                .expect("concurrent project call"),
        );
    }
    let alpha_response = responses
        .iter()
        .find(|message| message["id"] == alpha_id)
        .expect("alpha response");
    let beta_response = responses
        .iter()
        .find(|message| message["id"] == beta_id)
        .expect("beta response");
    assert_eq!(
        alpha_response["result"]["isError"], false,
        "{alpha_response}"
    );
    assert_eq!(beta_response["result"]["isError"], false, "{beta_response}");
    let alpha_text = result_text(alpha_response);
    let beta_text = result_text(beta_response);
    assert!(alpha_text.contains("Alpha project rules."), "{alpha_text}");
    assert!(!alpha_text.contains("Beta project rules."), "{alpha_text}");
    assert!(beta_text.contains("Beta project rules."), "{beta_text}");
    assert!(!beta_text.contains("Alpha project rules."), "{beta_text}");

    let alpha_submissions = alpha.submissions().await;
    let beta_submissions = beta.submissions().await;
    assert_eq!(alpha_submissions.len(), 1);
    assert_eq!(beta_submissions.len(), 1);
    assert_eq!(alpha_submissions[0]["agentId"], "agent-alpha");
    assert_eq!(beta_submissions[0]["agentId"], "agent-beta");
    let alpha_seen = alpha.seen().await;
    let beta_seen = beta.seen().await;
    assert_eq!(alpha_seen[0].route, "editor/state");
    assert_eq!(beta_seen[0].route, "editor/state");
}

#[tokio::test]
async fn auto_discovery_selects_single_mock_through_registry_file() {
    let bridge = MockBridge::start().await;
    let dir = TestDir::new();
    let registry = dir.path.join("instances.json");
    std::fs::write(&registry, json!([{"port": bridge.port()}]).to_string()).unwrap();
    // Start the MCP process with this registry path (the helper otherwise isolates it).
    let registry_path = registry.to_string_lossy().into_owned();
    let dir_path = dir.path.to_string_lossy().into_owned();
    let mut mcp = McpProcess::start(
        bridge.port(),
        &[
            ("UNITY_INSTANCE_REGISTRY", &registry_path),
            ("LOCALAPPDATA", &dir_path),
            ("HOME", &dir_path),
        ],
    )
    .await;
    mcp.initialize().await;
    let state = mcp.call_tool("unity_editor_state", json!({})).await;
    let text = result_text(&state);
    assert!(text.contains("UNITY INSTANCE (auto-connected)"), "{text}");
}
