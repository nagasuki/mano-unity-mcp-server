use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;

use mano_contracts::ManoError;
use mano_registry::{first_sentence, strip_schema_descriptions};
use mano_supervisor::{IpcClient, ProjectCatalog, ensure_daemon};
use mano_transport::{
    PlayerInputStep, inject_player_input, instance_matches_project, parse_input_steps,
    parse_settle_ms, summarize_steps,
};
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation,
    ListResourcesResult, ListToolsResult, PaginatedRequestParams, ReadResourceRequestParams,
    ReadResourceResponse, ReadResourceResult, Resource, ResourceContents, ServerCapabilities,
    ServerConfig, Tool,
};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ErrorData as McpError, ServerHandler, ServiceExt};
use serde_json::{Map, Value, json};
use tracing::warn;

use crate::executor::Runtime;
use crate::response::{ToolResponse, check_resource_response_bytes};

const SERVER_INSTRUCTIONS: &str = "IMPORTANT: Always use the MCP tools provided by this server (unity_* / mano_*) to interact with Unity. NEVER call the Unity HTTP bridge directly (e.g. http://127.0.0.1:7890/api/...). The bridge is an internal communication layer between this MCP server and the Unity Editor plugin. Direct HTTP calls bypass the multi-agent queue, agent tracking, and safety mechanisms. Use the unity_* MCP tools for all Unity operations — they handle queuing, retries, and agent identity automatically. MULTI-INSTANCE: This MCP server supports multiple Unity Editor instances running simultaneously. On your first tool call, instances are auto-discovered. If multiple instances are found, you MUST ask the user which instance to work with and call unity_select_instance before proceeding. Use unity_list_instances to see all available instances at any time. HEADLESS PROJECT ROUTING: For a project registered with `manou project add --path ...`, pass `_meta.project` with the project name to any Unity tool call. The server then acquires a lease from the shared user-scoped supervisor, starts a managed Unity batch worker headlessly if needed, routes the call to that worker, and releases the lease. This requires no interactive Unity Editor window. Do not combine `_meta.project` with `_meta.port` or a top-level `port` argument, and do not call unity_select_instance for project-routed calls. Without `_meta.project`, the original instance-selection behavior remains. DEFAULT PROJECT: When the server is started with MANO_DEFAULT_PROJECT=<registered project>, tool and resource calls without `_meta.project` and without an explicit port automatically use that project's running interactive Unity Editor when one is open, and otherwise acquire or start a managed headless worker for that project. Treat that automatic route as already selected; do not call unity_select_instance for it. The same `_meta.project` lease routing also applies to MCP resources/list and resources/read, so project context documents can be read without a GUI editor.";

/// rmcp adapter around the native tool executor. All tool/route behavior lives
/// in `Runtime`; this type only translates MCP request/response models and
/// preserves upstream stdio framing and resource semantics.
#[derive(Clone)]
pub struct ManoMcpServer {
    runtime: Arc<Runtime>,
}

impl ManoMcpServer {
    pub fn new(runtime: Arc<Runtime>) -> Self {
        Self { runtime }
    }

    pub fn runtime(&self) -> &Arc<Runtime> {
        &self.runtime
    }

    /// Port of a live interactive Unity Editor running the named project, or
    /// `None` when only a managed headless worker (or nothing) is available.
    async fn interactive_editor_port(&self, project: &str) -> Option<u16> {
        let project_path = ProjectCatalog::load_default()
            .ok()
            .and_then(|catalog| catalog.get(project).map(|record| record.path.clone()));
        let instances = self.runtime.discover_live_instances().await;
        let matching: Vec<&Value> = instances
            .iter()
            .filter(|instance| instance.get("managed").and_then(Value::as_bool) != Some(true))
            .filter(|instance| instance_matches_project(instance, project, project_path.as_deref()))
            .collect();
        let chosen = matching
            .iter()
            .find(|instance| instance.get("isClone").and_then(Value::as_bool) != Some(true))
            .or_else(|| matching.first())?;
        chosen
            .get("port")
            .and_then(Value::as_u64)
            .and_then(|port| u16::try_from(port).ok())
    }

    fn tools(&self) -> Vec<Tool> {
        let runtime = &self.runtime;
        let compact = runtime.config.compact_tools;
        let mut tools: Vec<Tool> = runtime
            .registry
            .exposed_tools()
            .map(|spec| {
                let schema = runtime.registry.exposed_schema(spec);
                let (description, schema) = if compact {
                    (
                        first_sentence(&spec.description),
                        strip_schema_descriptions(&schema),
                    )
                } else {
                    (spec.description.clone(), schema)
                };
                let schema = schema.as_object().cloned().unwrap_or_default();
                Tool::new(spec.name.clone(), description, Arc::new(schema))
            })
            .collect();
        tools.extend(crate::mano_tools::exposed_tools(compact));
        tools
    }
}

fn merge_meta(
    own: Option<&rmcp::model::RequestMetaObject>,
    context_meta: &rmcp::model::RequestMetaObject,
) -> Option<Map<String, Value>> {
    // rmcp extracts params-level `_meta` into the request extensions and exposes
    // it as RequestContext.meta. Some request types may also keep it in the typed
    // params, so merge both with the typed params taking precedence.
    let mut merged = context_meta.0.0.clone();
    if let Some(own) = own {
        for (key, value) in &own.0.0 {
            merged.insert(key.clone(), value.clone());
        }
    }
    if merged.is_empty() {
        None
    } else {
        Some(merged)
    }
}

fn project_routing_applies(tool: &str) -> bool {
    tool != "unity_select_instance"
        && tool != "unity_list_instances"
        && !tool.starts_with("unity_hub_")
}

fn tool_response_into_mcp(response: ToolResponse) -> CallToolResponse {
    let result = if response.is_error {
        CallToolResult::error(response.content)
    } else {
        CallToolResult::success(response.content)
    };
    result.into()
}

fn parse_preview_size(value: Option<&str>) -> Result<(u16, u16), ManoError> {
    let text = value.unwrap_or("1280x720").trim().to_ascii_lowercase();
    let parsed = match text.as_str() {
        "720p" => Some((1280u32, 720u32)),
        "1080p" => Some((1920, 1080)),
        "1440p" => Some((2560, 1440)),
        "2160p" | "4k" => Some((3840, 2160)),
        "ultrawide" => Some((3440, 1440)),
        _ => {
            let parts: Vec<&str> = text
                .split(['x', '×'])
                .map(str::trim)
                .filter(|part| !part.is_empty())
                .collect();
            if parts.len() == 2 {
                parts[0]
                    .parse::<u32>()
                    .ok()
                    .zip(parts[1].parse::<u32>().ok())
            } else {
                None
            }
        }
    }
    .ok_or_else(|| {
        ManoError::InvalidInput(format!(
            "invalid preview size '{text}'; use WIDTHxHEIGHT (for example 1280x720), 720p, 1080p, 1440p, 4k or ultrawide"
        ))
    })?;
    let (width, height) = parsed;
    if width == 0
        || height == 0
        || width > 8192
        || height > 8192
        || u64::from(width) * u64::from(height) > 33_554_432
    {
        return Err(ManoError::InvalidInput(format!(
            "preview size {width}x{height} is outside the native capture limit (1..8192 per axis, at most 33554432 pixels)"
        )));
    }
    Ok((width as u16, height as u16))
}

fn find_nested_key<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    match value {
        Value::Object(object) => {
            if let Some(found) = object.get(key) {
                return Some(found);
            }
            object
                .values()
                .find_map(|child| find_nested_key(child, key))
        }
        Value::Array(items) => items.iter().find_map(|child| find_nested_key(child, key)),
        _ => None,
    }
}

fn response_contains_text(response: &ToolResponse, needle: &str) -> bool {
    response.content.iter().any(|block| match block {
        ContentBlock::Text(text) => text.text.contains(needle),
        _ => false,
    })
}

fn response_text(response: &ToolResponse) -> String {
    response
        .content
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text(text) => Some(text.text.clone()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn response_json_value(response: &ToolResponse) -> Option<Value> {
    for block in &response.content {
        if let ContentBlock::Text(text) = block
            && let Ok(parsed) = serde_json::from_str::<Value>(&text.text)
            && (parsed.is_object() || parsed.is_array())
        {
            return Some(parsed);
        }
    }
    None
}

fn error_value_response(value: Value) -> ToolResponse {
    ToolResponse::blocks(vec![ContentBlock::text(value.to_string())]).with_error(true)
}

fn runtime_error_response(
    code: &str,
    message: impl Into<String>,
    safe_alternative: Option<&str>,
) -> ToolResponse {
    let mut value = json!({
        "success": false,
        "code": code,
        "error": message.into(),
    });
    if let Some(safe_alternative) = safe_alternative
        && let Some(object) = value.as_object_mut()
    {
        object.insert(
            "safeAlternative".into(),
            Value::String(safe_alternative.to_string()),
        );
    }
    error_value_response(value)
}

fn response_converted_overlay_count(response: &ToolResponse) -> Option<u64> {
    for block in &response.content {
        if let ContentBlock::Text(text) = block
            && let Ok(parsed) = serde_json::from_str::<Value>(&text.text)
            && let Some(Value::Number(number)) =
                find_nested_key(&parsed, "convertedOverlayCanvases")
            && let Some(count) = number.as_u64()
        {
            return Some(count);
        }
    }
    None
}

fn annotate_preview_metadata(response: &mut ToolResponse, info: Value) {
    for block in response.content.iter_mut().rev() {
        if let ContentBlock::Text(text) = block
            && let Ok(mut parsed) = serde_json::from_str::<Value>(&text.text)
            && let Some(object) = parsed.as_object_mut()
        {
            object.insert("manoPreview".into(), info);
            if let Ok(serialized) = serde_json::to_string(&parsed) {
                text.text = serialized;
            }
            return;
        }
    }
    if let Ok(serialized) = serde_json::to_string(&json!({ "manoPreview": info })) {
        response.content.push(ContentBlock::text(serialized));
    }
}

fn annotate_scene_preview(
    response: &mut ToolResponse,
    project: &str,
    requested: &str,
    camera: &str,
) {
    annotate_preview_metadata(
        response,
        json!({
            "kind": "scene-camera-capture",
            "source": "native Unity Camera.Render to RenderTexture",
            "runtimeFrame": false,
            "approximateOverlay": false,
            "project": project,
            "camera": if camera.is_empty() { "Camera.main" } else { camera },
            "requestedSize": requested,
            "emitsPngImageBlock": true,
        }),
    );
}

fn player_tail_chars(text: &str, limit: usize) -> String {
    let count = text.chars().count();
    if count <= limit {
        return text.to_string();
    }
    text.chars().skip(count - limit).collect()
}

fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 24 || !bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        return None;
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
    let height = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
    if width == 0 || height == 0 {
        return None;
    }
    Some((width, height))
}

struct PlayerFrameCapture {
    base64: String,
    width: u32,
    height: u32,
    bytes: usize,
    exit_code: Option<i32>,
}

async fn capture_player_frame(
    player_exe: &Path,
    width: u16,
    height: u16,
    frames: u32,
    timeout_ms: u64,
    interaction: Option<(&[PlayerInputStep], u64)>,
) -> Result<PlayerFrameCapture, (&'static str, String, Option<&'static str>)> {
    if !player_exe.is_file() {
        return Err((
            "invalid_input",
            format!("playerExe does not exist: {}", player_exe.display()),
            None,
        ));
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let temp = std::env::temp_dir();
    let capture_path = temp.join(format!(
        "mano-mcp-player-{stamp}-{}.png",
        std::process::id()
    ));
    let log_path = temp.join(format!(
        "mano-mcp-player-{stamp}-{}.log",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&capture_path);
    let _ = std::fs::remove_file(&log_path);
    let trigger_path = interaction.map(|_| {
        temp.join(format!(
            "mano-mcp-player-{stamp}-{}-trigger.txt",
            std::process::id()
        ))
    });
    let ready_path = interaction.map(|_| {
        temp.join(format!(
            "mano-mcp-player-{stamp}-{}-ready.txt",
            std::process::id()
        ))
    });
    for path in [&trigger_path, &ready_path].into_iter().flatten() {
        let _ = std::fs::remove_file(path);
    }

    let mut command = tokio::process::Command::new(player_exe);
    command
        .arg("-force-d3d11")
        .arg("-screen-fullscreen")
        .arg("0")
        .arg("-screen-width")
        .arg(width.to_string())
        .arg("-screen-height")
        .arg(height.to_string())
        .arg("-manoCapturePath")
        .arg(&capture_path)
        .arg("-manoCaptureFrames")
        .arg(frames.to_string())
        .arg("-logFile")
        .arg(&log_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if let Some(trigger) = &trigger_path {
        command.arg("-manoCaptureTrigger").arg(trigger);
    }
    if let Some(ready) = &ready_path {
        command.arg("-manoCaptureReady").arg(ready);
    }
    let mut child = command.spawn().map_err(|error| {
        (
            "player_capture_failed",
            format!("could not launch player {}: {error}", player_exe.display()),
            Some("Check the playerExe path and that the player was built with the Mano Unity package runtime helper."),
        )
    })?;

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    if let Some((steps, settle_ms)) = interaction {
        let trigger = trigger_path
            .clone()
            .expect("trigger path exists when interaction is requested");
        let ready = ready_path
            .clone()
            .expect("ready path exists when interaction is requested");
        let Some(pid) = child.id() else {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = std::fs::remove_file(&log_path);
            return Err((
                "player_input_failed",
                "the launched player process has no process id for window matching".into(),
                Some("Restart the player capture attempt; no input was sent."),
            ));
        };
        let steps_owned = steps.to_vec();
        let window_timeout_ms = timeout_ms.min(30_000);
        let injection = tokio::task::spawn_blocking(move || {
            inject_player_input(
                pid,
                &steps_owned,
                settle_ms,
                &trigger,
                &ready,
                window_timeout_ms,
            )
        })
        .await;
        let injection_error = match injection {
            Ok(Ok(())) => None,
            Ok(Err(message)) => Some(message),
            Err(error) => Some(format!("input injection task failed: {error}")),
        };
        if let Some(message) = injection_error {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let log_text = std::fs::read_to_string(&log_path)
                .map(|text| player_tail_chars(&text, 800))
                .unwrap_or_default();
            if let Some(path) = &trigger_path {
                let _ = std::fs::remove_file(path);
            }
            let _ = std::fs::remove_file(&log_path);
            return Err((
                "player_input_failed",
                format!("interactive player input failed: {message}. Player log tail: {log_text}"),
                Some(
                    "Use a player built with the current Mano Unity package runtime helper and run on an unlocked interactive desktop so its window can be focused.",
                ),
            ));
        }
    }

    let wait = if interaction.is_some() {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            let _ = child.kill().await;
            let _ = child.wait().await;
            if let Some(path) = &trigger_path {
                let _ = std::fs::remove_file(path);
            }
            return Err((
                "player_capture_timeout",
                format!("player did not exit within {timeout_ms} ms after interactive input."),
                Some(
                    "Increase playerTimeoutMs or check that the player uses the current Mano runtime helper.",
                ),
            ));
        }
        tokio::time::timeout(remaining, child.wait()).await
    } else {
        tokio::time::timeout(Duration::from_millis(timeout_ms), child.wait()).await
    };
    let (status, timed_out) = match wait {
        Ok(Ok(status)) => (Some(status), false),
        Ok(Err(error)) => {
            return Err((
                "player_capture_failed",
                format!(
                    "waiting for player {} failed: {error}",
                    player_exe.display()
                ),
                None,
            ));
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            (None, true)
        }
    };
    let log_text = std::fs::read_to_string(&log_path)
        .map(|text| player_tail_chars(&text, 800))
        .unwrap_or_default();
    if timed_out {
        for path in [&trigger_path, &ready_path].into_iter().flatten() {
            let _ = std::fs::remove_file(path);
        }
        let _ = std::fs::remove_file(&log_path);
        return Err((
            "player_capture_timeout",
            format!(
                "player did not exit within {timeout_ms} ms and was stopped. Is it built with the Mano Unity package runtime helper (Mano.UnityMcp.Runtime)? Log tail: {log_text}"
            ),
            Some(
                "Rebuild the player with the Mano Unity package runtime helper and retry; an explicit windowed D3D11 player is required.",
            ),
        ));
    }
    if !capture_path.is_file() {
        for path in [&trigger_path, &ready_path].into_iter().flatten() {
            let _ = std::fs::remove_file(path);
        }
        let _ = std::fs::remove_file(&log_path);
        return Err((
            "player_capture_failed",
            format!(
                "player exited but wrote no capture. Is it built with the Mano Unity package runtime helper? Log tail: {log_text}"
            ),
            Some(
                "Rebuild the player with the Mano Unity package runtime helper and retry; the helper waits for -manoCapturePath to be supplied by this tool.",
            ),
        ));
    }
    let bytes = std::fs::read(&capture_path).map_err(|error| {
        (
            "player_capture_failed",
            format!("could not read player capture: {error}"),
            None,
        )
    })?;
    let Some((png_width, png_height)) = png_dimensions(&bytes) else {
        for path in [&trigger_path, &ready_path].into_iter().flatten() {
            let _ = std::fs::remove_file(path);
        }
        let _ = std::fs::remove_file(&log_path);
        return Err((
            "player_capture_failed",
            "player capture is not a valid PNG".into(),
            Some("Rebuild the player with the Mano Unity package runtime helper and retry."),
        ));
    };
    if let Some(path) = &trigger_path {
        let _ = std::fs::remove_file(path);
    }
    let _ = std::fs::remove_file(&log_path);
    let _ = std::fs::remove_file(&capture_path);
    Ok(PlayerFrameCapture {
        base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
        width: png_width,
        height: png_height,
        bytes: bytes.len(),
        exit_code: status.and_then(|status| status.code()),
    })
}

impl ManoMcpServer {
    async fn runtime_preview_call(
        &self,
        name: &str,
        arguments: Map<String, Value>,
        meta: &Map<String, Value>,
        project: &str,
        context: &RequestContext<RoleServer>,
    ) -> ToolResponse {
        match self
            .call_project_pinned(name, Some(arguments), meta.clone(), project, context)
            .await
        {
            Ok(response) => response,
            Err(error) => ToolResponse::error_text(error.to_string()),
        }
    }

    async fn poll_runtime_play_state(
        &self,
        expected: bool,
        project: &str,
        meta: &Map<String, Value>,
        context: &RequestContext<RoleServer>,
        timeout: Duration,
    ) -> Result<Value, String> {
        let started = Instant::now();
        loop {
            let response = self
                .runtime_preview_call("unity_editor_state", Map::new(), meta, project, context)
                .await;
            let observation = if response.is_error {
                format!("editor state error: {}", response_text(&response))
            } else if let Some(payload) = response_json_value(&response) {
                let playing = find_nested_key(&payload, "isPlaying").and_then(Value::as_bool);
                let compiling = find_nested_key(&payload, "isCompiling")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                match playing {
                    Some(playing) if playing == expected && !compiling => return Ok(payload),
                    Some(playing) => {
                        format!("isPlaying={playing}, isCompiling={compiling}")
                    }
                    None => "editor state response has no isPlaying field".to_string(),
                }
            } else {
                "editor state response was not JSON".to_string()
            };
            if started.elapsed() >= timeout {
                return Err(format!(
                    "timed out after {} ms waiting for Play Mode state isPlaying={expected}; last observation: {observation}",
                    timeout.as_millis()
                ));
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    async fn call_mano_view(
        &self,
        arguments: Option<Map<String, Value>>,
        request_meta: Option<&rmcp::model::RequestMetaObject>,
        context: &RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let args = arguments.unwrap_or_default();
        let action = args
            .get("action")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("open");
        if !action.eq_ignore_ascii_case("open") {
            return Ok(tool_response_into_mcp(runtime_error_response(
                "invalid_input",
                format!("mano_view action '{action}' is not supported; use 'open'."),
                Some("Call mano_view with action \"open\" and view \"game\" or \"simulator\"."),
            )));
        }
        let view_name = args
            .get("view")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let Some(target) = crate::view::ViewTarget::parse(view_name) else {
            return Ok(tool_response_into_mcp(runtime_error_response(
                "invalid_input",
                "view is required and must be 'game' (GameView) or 'simulator' (Device Simulator view).",
                None,
            )));
        };
        let meta = merge_meta(request_meta, &context.meta);
        let project = args
            .get("project")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                meta.as_ref()
                    .and_then(|map| map.get("project"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned)
            })
            .or_else(|| {
                self.runtime
                    .config
                    .default_project
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned)
            });
        let Some(project) = project else {
            return Ok(tool_response_into_mcp(runtime_error_response(
                "invalid_input",
                "project is required: pass project, _meta.project, or configure MANO_DEFAULT_PROJECT.",
                None,
            )));
        };
        let timeout_ms = match args.get("timeoutMs") {
            None | Some(Value::Null) => crate::view::DEFAULT_VIEW_TIMEOUT_MS,
            Some(value) => match value.as_u64() {
                Some(ms) if (1_000..=crate::view::MAX_VIEW_TIMEOUT_MS).contains(&ms) => ms,
                _ => {
                    return Ok(tool_response_into_mcp(runtime_error_response(
                        "invalid_input",
                        format!(
                            "timeoutMs must be an integer between 1000 and {}.",
                            crate::view::MAX_VIEW_TIMEOUT_MS
                        ),
                        None,
                    )));
                }
            },
        };
        let focus = match args.get("focus") {
            None | Some(Value::Null) => true,
            Some(Value::Bool(value)) => *value,
            Some(_) => {
                return Ok(tool_response_into_mcp(runtime_error_response(
                    "invalid_input",
                    "focus must be a boolean.",
                    None,
                )));
            }
        };
        match crate::view::open_view(&project, target, timeout_ms, focus).await {
            Ok(value) => {
                let (response, _) = crate::response::ToolOutput::Value(value)
                    .into_response(self.runtime.config.pretty_json);
                Ok(tool_response_into_mcp(response))
            }
            Err(error) => Ok(tool_response_into_mcp(error_value_response(
                error.to_json(),
            ))),
        }
    }

    async fn call_mano_preview_runtime(
        &self,
        arguments: Option<Map<String, Value>>,
        context: &RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let args = arguments.unwrap_or_default();
        let explicit_interactive = args
            .get("interactive")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let input_value = args.get("inputs").cloned();
        let action = args
            .get("action")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if !action.is_empty() && !action.eq_ignore_ascii_case("capture") {
            return Ok(tool_response_into_mcp(runtime_error_response(
                "invalid_input",
                format!(
                    "mano_preview_runtime action '{}' is not implemented; omit action or pass 'capture'.",
                    action
                ),
                None,
            )));
        }
        let requested_size = args
            .get("size")
            .and_then(Value::as_str)
            .unwrap_or("1280x720")
            .trim();
        let (width, height) = match parse_preview_size(Some(requested_size)) {
            Ok(size) => size,
            Err(error) => {
                return Ok(tool_response_into_mcp(runtime_error_response(
                    "invalid_capture_dimensions",
                    error.to_string(),
                    None,
                )));
            }
        };
        let player_exe = args
            .get("playerExe")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        if let Some(player_exe) = player_exe {
            let frames = args
                .get("playerFrames")
                .and_then(Value::as_u64)
                .unwrap_or(2);
            if frames > 600 {
                return Ok(tool_response_into_mcp(runtime_error_response(
                    "invalid_input",
                    "playerFrames must be between 0 and 600.",
                    None,
                )));
            }
            let timeout_ms = args
                .get("playerTimeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(60_000);
            if timeout_ms == 0 || timeout_ms > 600_000 {
                return Ok(tool_response_into_mcp(runtime_error_response(
                    "invalid_input",
                    "playerTimeoutMs must be between 1 and 600000.",
                    None,
                )));
            }
            let player_path = PathBuf::from(&player_exe);
            let input_steps = match parse_input_steps(input_value.as_ref()) {
                Ok(steps) => steps,
                Err(error) => {
                    return Ok(tool_response_into_mcp(runtime_error_response(
                        "invalid_input",
                        &error,
                        None,
                    )));
                }
            };
            let interactive = explicit_interactive || !input_steps.is_empty();
            if interactive && input_steps.is_empty() {
                return Ok(tool_response_into_mcp(runtime_error_response(
                    "invalid_input",
                    "interactive player capture requires at least one step in inputs (key or wait).",
                    Some(
                        "Provide inputs such as [{\"type\":\"key\",\"key\":\"Space\",\"action\":\"press\"}] and retry; no player was launched.",
                    ),
                )));
            }
            let input_settle_ms = match parse_settle_ms(args.get("inputSettleMs")) {
                Ok(ms) => ms,
                Err(error) => {
                    return Ok(tool_response_into_mcp(runtime_error_response(
                        "invalid_input",
                        &error,
                        None,
                    )));
                }
            };
            let project = args
                .get("project")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_owned);
            match capture_player_frame(
                &player_path,
                width,
                height,
                frames as u32,
                timeout_ms,
                if interactive {
                    Some((input_steps.as_slice(), input_settle_ms))
                } else {
                    None
                },
            )
            .await
            {
                Ok(captured) => {
                    let player_name = player_path
                        .file_name()
                        .and_then(|name| name.to_str())
                        .unwrap_or("player");
                    let metadata = json!({
                        "success": true,
                        "data": {
                            "success": true,
                            "player": player_name,
                            "width": captured.width,
                            "height": captured.height,
                            "bytes": captured.bytes,
                            "playerExitCode": captured.exit_code,
                            "helper": "mano-runtime-capture",
                        },
                        "manoPreview": {
                            "kind": "player-frame-capture",
                            "source": "ScreenCapture from an explicit windowed D3D11 standalone player via the Mano runtime helper",
                            "runtimeFrame": true,
                            "playerFrame": true,
                            "composedGameView": true,
                            "interactive": interactive,
                            "project": project,
                            "player": player_name,
                            "requestedSize": format!("{width}x{height}"),
                            "capturedSize": format!("{}x{}", captured.width, captured.height),
                            "playerFrames": frames,
                            "playerTimeoutMs": timeout_ms,
                            "inputs": if interactive { summarize_steps(&input_steps) } else { Vec::new() },
                            "inputSettleMs": if interactive { Some(input_settle_ms) } else { None },
                            "playerExitCode": captured.exit_code,
                            "helper": "mano-runtime-capture",
                            "emitsPngImageBlock": true,
                        }
                    });
                    return Ok(tool_response_into_mcp(ToolResponse::blocks(vec![
                        ContentBlock::image(captured.base64, "image/png"),
                        ContentBlock::text(metadata.to_string()),
                    ])));
                }
                Err((code, message, safe_alternative)) => {
                    return Ok(tool_response_into_mcp(runtime_error_response(
                        code,
                        message,
                        safe_alternative,
                    )));
                }
            }
        }
        let inputs_without_player = input_value
            .as_ref()
            .and_then(Value::as_array)
            .is_some_and(|items| !items.is_empty());
        if explicit_interactive || inputs_without_player {
            return Ok(tool_response_into_mcp(error_value_response(json!({
                "success": false,
                "code": "mode_required",
                "requiredMode": "interactive_player",
                "error": "Interactive input for managed Editor Play Mode is not available without an interactive Unity Editor Game view. Use playerExe with interactive:true and an inputs script to drive a helper-built windowed player instead.",
                "safeAlternative": "Use mano_preview_runtime with playerExe, interactive:true, and inputs (key/wait steps) for interactive player capture; omit interactive for managed non-interactive Play Mode camera capture. No Unity Editor GUI was launched by this request.",
            }))));
        }
        let Some(project) = args
            .get("project")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            return Ok(tool_response_into_mcp(ToolResponse::error_text(
                "mano_preview_runtime requires project for editor Play Mode capture, or playerExe for helper-built player capture.",
            )));
        };
        let settle_ms = args
            .get("settleMs")
            .and_then(Value::as_u64)
            .unwrap_or(1000)
            .min(10_000);
        let camera = args
            .get("camera")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let mut meta = merge_meta(None, &context.meta).unwrap_or_default();
        meta.remove("project");
        meta.remove("port");

        let initial_state = self
            .runtime_preview_call("unity_editor_state", Map::new(), &meta, project, context)
            .await;
        let initial_payload = if initial_state.is_error {
            None
        } else {
            response_json_value(&initial_state)
        };
        let Some(initial_payload) = initial_payload else {
            return Ok(tool_response_into_mcp(runtime_error_response(
                "runtime_state_unavailable",
                format!(
                    "Could not read the worker editor state before starting runtime preview: {}",
                    response_text(&initial_state)
                ),
                Some(
                    "Resolve the worker/bridge state or compile error, then retry; the preview did not enter Play Mode.",
                ),
            )));
        };
        let was_playing = find_nested_key(&initial_payload, "isPlaying")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let play_requested = !was_playing;
        let mut entered_play_mode = false;
        let mut stopped_play_mode = false;
        let mut failure: Option<(&'static str, String, Option<&'static str>)> = None;

        if play_requested {
            let mut play_args = Map::new();
            play_args.insert("action".into(), Value::String("play".into()));
            let play_response = self
                .runtime_preview_call("unity_play_mode", play_args, &meta, project, context)
                .await;
            let play_detail = if play_response.is_error {
                response_text(&play_response)
            } else {
                String::new()
            };
            match self
                .poll_runtime_play_state(true, project, &meta, context, Duration::from_secs(90))
                .await
            {
                Ok(_) => {
                    entered_play_mode = true;
                }
                Err(error) => {
                    let mut message = error;
                    if !play_detail.is_empty() {
                        message.push_str("; play request result: ");
                        message.push_str(&play_detail);
                    }
                    failure = Some(("runtime_play_mode_failed", message, None));
                }
            }
        }

        let mut capture_response: Option<ToolResponse> = None;
        let mut gpu_guard_response: Option<ToolResponse> = None;
        if failure.is_none() {
            if settle_ms > 0 {
                tokio::time::sleep(Duration::from_millis(settle_ms)).await;
            }
            let mut capture_args = Map::new();
            capture_args.insert("width".into(), Value::from(width));
            capture_args.insert("height".into(), Value::from(height));
            if !camera.is_empty() {
                capture_args.insert("cameraName".into(), Value::String(camera.clone()));
            }
            let mut response = self
                .runtime_preview_call(
                    "unity_graphics_game_capture",
                    capture_args.clone(),
                    &meta,
                    project,
                    context,
                )
                .await;
            if response.is_error {
                tokio::time::sleep(Duration::from_millis(500)).await;
                response = self
                    .runtime_preview_call(
                        "unity_graphics_game_capture",
                        capture_args,
                        &meta,
                        project,
                        context,
                    )
                    .await;
            }
            let has_image = response
                .content
                .iter()
                .any(|block| matches!(block, ContentBlock::Image(_)));
            if response.is_error {
                if response_contains_text(&response, "gpu_required") {
                    // Preserve the structured graphics guard instead of
                    // flattening it into a generic runtime failure.
                    gpu_guard_response = Some(response);
                } else {
                    failure = Some((
                        "runtime_capture_failed",
                        format!(
                            "Camera capture during Play Mode failed: {}",
                            response_text(&response)
                        ),
                        Some(
                            "Ensure the scene has an enabled camera and a graphics device (batch-gpu), then retry. Play Mode state will be restored if this tool entered it.",
                        ),
                    ));
                }
            } else if !has_image {
                failure = Some((
                    "runtime_capture_failed",
                    "Camera capture during Play Mode returned no image data.".into(),
                    None,
                ));
            } else {
                capture_response = Some(response);
            }
        }

        if play_requested {
            let mut stop_args = Map::new();
            stop_args.insert("action".into(), Value::String("stop".into()));
            let _ = self
                .runtime_preview_call("unity_play_mode", stop_args, &meta, project, context)
                .await;
            match self
                .poll_runtime_play_state(false, project, &meta, context, Duration::from_secs(90))
                .await
            {
                Ok(_) => stopped_play_mode = true,
                Err(error) => {
                    failure = Some((
                        "runtime_stop_failed",
                        format!(
                            "Runtime capture finished, but Play Mode could not be confirmed stopped: {error}"
                        ),
                        Some(
                            "Call unity_play_mode with action 'stop' on this project and verify unity_editor_state isPlaying=false before running more edits.",
                        ),
                    ));
                }
            }
        }

        if let Some((code, message, safe_alternative)) = failure {
            return Ok(tool_response_into_mcp(runtime_error_response(
                code,
                message,
                safe_alternative,
            )));
        }
        if let Some(error_response) = gpu_guard_response {
            let payload = response_json_value(&error_response);
            let safe_alternative = payload
                .as_ref()
                .and_then(|value| find_nested_key(value, "safeAlternative"))
                .and_then(Value::as_str)
                .unwrap_or("Switch the project worker to batch-gpu, then retry the preview.")
                .to_string();
            let required_mode = payload
                .as_ref()
                .and_then(|value| find_nested_key(value, "requiredMode"))
                .and_then(Value::as_str)
                .unwrap_or("batch-gpu")
                .to_string();
            return Ok(tool_response_into_mcp(error_value_response(json!({
                "success": false,
                "code": "gpu_required",
                "requiredMode": required_mode,
                "error": "Native offscreen runtime capture requires a graphics device; this managed worker is running without one (batch-cpu/-nographics).",
                "safeAlternative": safe_alternative,
                "playModeRequested": play_requested,
                "playModeRestored": if play_requested { stopped_play_mode } else { true },
                "project": project,
                "requestedSize": format!("{width}x{height}"),
                "details": payload.unwrap_or(Value::Null),
            }))));
        }
        let Some(mut response) = capture_response else {
            return Ok(tool_response_into_mcp(runtime_error_response(
                "runtime_capture_failed",
                "Runtime preview produced no capture response.".to_string(),
                None,
            )));
        };
        annotate_preview_metadata(
            &mut response,
            json!({
                "kind": "runtime-camera-capture",
                "source": "native Unity Camera.Render to RenderTexture while in Play Mode via managed worker",
                "runtimeFrame": true,
                "playMode": true,
                "captureMethod": "Camera.Render offscreen",
                "composedGameView": false,
                "interactive": false,
                "project": project,
                "camera": if camera.is_empty() { "Camera.main" } else { camera.as_str() },
                "requestedSize": format!("{width}x{height}"),
                "preExistingPlayMode": was_playing,
                "enteredPlayMode": entered_play_mode,
                "stoppedPlayModeByTool": stopped_play_mode,
                "stateRestored": if play_requested { stopped_play_mode } else { true },
                "settleMs": settle_ms,
                "emitsPngImageBlock": true,
            }),
        );
        Ok(tool_response_into_mcp(response))
    }

    async fn call_mano_preview_scene(
        &self,
        arguments: Option<Map<String, Value>>,
        context: &RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let args = arguments.unwrap_or_default();
        let Some(project) = args
            .get("project")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            return Ok(tool_response_into_mcp(ToolResponse::error_text(
                "mano_preview_scene requires project: a registered project name.",
            )));
        };
        if args
            .get("approximateOverlay")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            return Ok(tool_response_into_mcp(ToolResponse::error_text(
                "approximateOverlay previews are not implemented; use the native scene camera capture (omit approximateOverlay) for a real offscreen frame.",
            )));
        }
        let requested_size = args
            .get("size")
            .and_then(Value::as_str)
            .unwrap_or("1280x720")
            .trim();
        let (width, height) = match parse_preview_size(Some(requested_size)) {
            Ok(size) => size,
            Err(error) => {
                return Ok(tool_response_into_mcp(ToolResponse::error_text(
                    error.to_string(),
                )));
            }
        };
        let camera = args
            .get("camera")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let mut capture_args = Map::new();
        capture_args.insert("width".into(), Value::from(width));
        capture_args.insert("height".into(), Value::from(height));
        if !camera.is_empty() {
            capture_args.insert("cameraName".into(), Value::String(camera.clone()));
        }
        let mut meta = merge_meta(None, &context.meta).unwrap_or_default();
        meta.remove("project");
        meta.remove("port");
        let mut response = match self
            .call_project_pinned(
                "unity_graphics_game_capture",
                Some(capture_args),
                meta,
                project,
                context,
            )
            .await
        {
            Ok(response) => response,
            Err(error) => ToolResponse::error_text(error.to_string()),
        };
        if !response.is_error {
            annotate_scene_preview(
                &mut response,
                project,
                &format!("{width}x{height}"),
                &camera,
            );
        }
        Ok(tool_response_into_mcp(response))
    }

    async fn call_mano_preview_ui(
        &self,
        arguments: Option<Map<String, Value>>,
        context: &RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let args = arguments.unwrap_or_default();
        let Some(project) = args
            .get("project")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            return Ok(tool_response_into_mcp(ToolResponse::error_text(
                "mano_preview_ui requires project: a registered project name.",
            )));
        };
        let prefab = args
            .get("prefab")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        let scene = args
            .get("scene")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        let (source_kind, source_path) = match (prefab, scene) {
            (Some(prefab), None) => ("prefab", prefab),
            (None, Some(scene)) => ("scene", scene),
            (None, None) => {
                return Ok(tool_response_into_mcp(ToolResponse::error_text(
                    "mano_preview_ui requires exactly one of prefab (uGUI prefab asset path) or scene (scene asset path).",
                )));
            }
            (Some(_), Some(_)) => {
                return Ok(tool_response_into_mcp(ToolResponse::error_text(
                    "mano_preview_ui accepts either prefab or scene, not both.",
                )));
            }
        };
        let state = args
            .get("state")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if !state.is_empty() && state != "default" {
            return Ok(tool_response_into_mcp(ToolResponse::error_text(
                "mano_preview_ui state variants are not implemented yet; omit state or pass \"default\".",
            )));
        }
        let sizes_value = args.get("sizes");
        let requested_labels: Vec<String> = match sizes_value {
            None | Some(Value::Null) => vec!["1280x720".to_string()],
            Some(Value::Array(items)) if !items.is_empty() && items.len() <= 8 => items
                .iter()
                .map(|item| {
                    item.as_str()
                        .map(|value| value.trim().to_string())
                        .unwrap_or_default()
                })
                .collect(),
            Some(Value::Array(_)) => {
                return Ok(tool_response_into_mcp(ToolResponse::error_text(
                    "mano_preview_ui sizes must contain between 1 and 8 entries.",
                )));
            }
            Some(_) => {
                return Ok(tool_response_into_mcp(ToolResponse::error_text(
                    "mano_preview_ui sizes must be an array of size strings.",
                )));
            }
        };
        let mut sizes = Vec::with_capacity(requested_labels.len());
        let mut total_pixels = 0u64;
        for label in requested_labels {
            let (width, height) = match parse_preview_size(Some(&label)) {
                Ok(size) => size,
                Err(error) => {
                    return Ok(tool_response_into_mcp(ToolResponse::error_text(
                        error.to_string(),
                    )));
                }
            };
            total_pixels += u64::from(width) * u64::from(height);
            sizes.push((label, width, height));
        }
        if total_pixels > 67_108_864 {
            return Ok(tool_response_into_mcp(ToolResponse::error_text(
                "mano_preview_ui total requested pixels exceed 67,108,864; request fewer or smaller sizes.",
            )));
        }
        let mut meta = merge_meta(None, &context.meta).unwrap_or_default();
        meta.remove("project");
        meta.remove("port");
        let mut combined_content = Vec::new();
        let mut renderer = "ugui";
        for (label, width, height) in sizes {
            let mut route_args = Map::new();
            route_args.insert(source_kind.into(), Value::String(source_path.clone()));
            route_args.insert("width".into(), Value::from(width));
            route_args.insert("height".into(), Value::from(height));
            let tool_name = if renderer == "ui-toolkit" {
                "mano_preview_ui_toolkit"
            } else {
                "mano_preview_ui"
            };
            let mut response = match self
                .call_project_pinned(
                    tool_name,
                    Some(route_args.clone()),
                    meta.clone(),
                    project,
                    context,
                )
                .await
            {
                Ok(response) => response,
                Err(error) => {
                    return Ok(tool_response_into_mcp(ToolResponse::error_text(
                        error.to_string(),
                    )));
                }
            };
            if renderer == "ugui"
                && response.is_error
                && response_contains_text(&response, "ui_toolkit_required")
            {
                // The uGUI route detected UIDocument content and closed its
                // isolated copy; retry through the deferred native UI Toolkit
                // PanelSettings.targetTexture route.
                renderer = "ui-toolkit";
                response = match self
                    .call_project_pinned(
                        "mano_preview_ui_toolkit",
                        Some(route_args),
                        meta.clone(),
                        project,
                        context,
                    )
                    .await
                {
                    Ok(response) => response,
                    Err(error) => {
                        return Ok(tool_response_into_mcp(ToolResponse::error_text(
                            error.to_string(),
                        )));
                    }
                };
            }
            if response.is_error {
                return Ok(tool_response_into_mcp(response));
            }
            let overlay_count = response_converted_overlay_count(&response);
            let approximate = overlay_count.map(|count| count > 0).unwrap_or(true);
            let approximation_reason = match overlay_count {
                Some(count) if count > 0 => {
                    "ScreenSpaceOverlay canvases were converted to ScreenSpaceCamera on the isolated copy for camera capture; this is not a composed Game View overlay capture."
                }
                Some(_) => "",
                None => {
                    "Overlay conversion status could not be read from the native preview result; the snapshot is treated as approximate."
                }
            };
            let capture_kind = if renderer == "ui-toolkit" {
                if source_kind == "scene" {
                    "ui-toolkit-scene-capture"
                } else {
                    "ui-toolkit-prefab-capture"
                }
            } else if source_kind == "scene" {
                "ui-scene-capture"
            } else {
                "ui-prefab-capture"
            };
            let preview_source = if renderer == "ui-toolkit" {
                "native UI Toolkit PanelSettings.targetTexture (isolated copy)"
            } else {
                "native uGUI isolated additive scene / ScreenSpaceCamera RenderTexture"
            };
            let mut preview_info = json!({
                "kind": capture_kind,
                "source": preview_source,
                "renderer": renderer,
                "runtimeFrame": false,
                "approximate": approximate,
                "convertedOverlayCanvases": overlay_count,
                "approximationReason": approximation_reason,
                "project": project,
                "requestedSize": label,
                "state": if state.is_empty() { "default" } else { state },
                "emitsPngImageBlock": true,
            });
            if let Some(object) = preview_info.as_object_mut() {
                object.insert(source_kind.into(), Value::String(source_path.clone()));
            }
            annotate_preview_metadata(&mut response, preview_info);
            combined_content.extend(response.content);
        }
        Ok(tool_response_into_mcp(ToolResponse::blocks(
            combined_content,
        )))
    }

    async fn acquire_project_worker_runtime(
        &self,
        project: &str,
        base_meta: Option<&Map<String, Value>>,
    ) -> Result<(IpcClient, String, Arc<Runtime>, Map<String, Value>), ManoError> {
        if base_meta
            .and_then(|map| map.get("port"))
            .is_some_and(|value| !value.is_null())
        {
            return Err(ManoError::InvalidInput(
                "MCP _meta.project cannot be combined with an explicit port override for resource requests."
                    .into(),
            ));
        }
        let mut client = ensure_daemon().await?;
        let acquired = client
            .request_default("worker.acquire", json!({ "project": project }))
            .await?;
        let Some(lease_id) = acquired
            .get("leaseId")
            .and_then(Value::as_str)
            .map(str::to_owned)
        else {
            return Err(ManoError::Protocol(
                "supervisor worker.acquire returned no lease id".into(),
            ));
        };
        let endpoint = acquired.get("endpoint").cloned().unwrap_or(Value::Null);
        let port = endpoint
            .get("port")
            .and_then(Value::as_u64)
            .and_then(|value| u16::try_from(value).ok());
        let token = endpoint
            .get("token")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let (Some(port), Some(token)) = (port, token) else {
            Self::release_project_worker(&mut client, &lease_id).await;
            return Err(ManoError::Protocol(
                "supervisor worker.acquire returned no usable endpoint".into(),
            ));
        };
        let runtime = match self.runtime.with_worker_endpoint(port, token) {
            Ok(runtime) => runtime,
            Err(error) => {
                Self::release_project_worker(&mut client, &lease_id).await;
                return Err(error);
            }
        };
        let mut runtime_meta = base_meta.cloned().unwrap_or_default();
        runtime_meta.remove("project");
        runtime_meta.remove("port");
        runtime_meta.insert("port".into(), Value::from(port));
        Ok((client, lease_id, runtime, runtime_meta))
    }

    async fn release_project_worker(client: &mut IpcClient, lease_id: &str) {
        if let Err(error) = client
            .request_default("worker.release", json!({ "leaseId": lease_id }))
            .await
        {
            warn!(error = %error, "failed to release MCP project worker lease");
        }
    }

    async fn call_project_pinned(
        &self,
        name: &str,
        arguments: Option<Map<String, Value>>,
        mut meta: Map<String, Value>,
        project: &str,
        context: &RequestContext<RoleServer>,
    ) -> Result<ToolResponse, ManoError> {
        let mut client = ensure_daemon().await?;
        let acquired = client
            .request_default("worker.acquire", json!({ "project": project }))
            .await?;
        let Some(lease_id) = acquired
            .get("leaseId")
            .and_then(Value::as_str)
            .map(str::to_owned)
        else {
            return Err(ManoError::Protocol(
                "supervisor worker.acquire returned no lease id".into(),
            ));
        };
        let endpoint = acquired.get("endpoint").cloned().unwrap_or(Value::Null);
        let port = endpoint
            .get("port")
            .and_then(Value::as_u64)
            .and_then(|value| u16::try_from(value).ok());
        let token = endpoint
            .get("token")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let (Some(port), Some(token)) = (port, token) else {
            if let Err(error) = client
                .request_default("worker.release", json!({ "leaseId": lease_id }))
                .await
            {
                warn!(error = %error, "failed to release invalid worker lease");
            }
            return Err(ManoError::Protocol(
                "supervisor worker.acquire returned no usable endpoint".into(),
            ));
        };
        let runtime = match self.runtime.with_worker_endpoint(port, token) {
            Ok(runtime) => runtime,
            Err(error) => {
                if let Err(release_error) = client
                    .request_default("worker.release", json!({ "leaseId": lease_id }))
                    .await
                {
                    warn!(error = %release_error, "failed to release worker lease after runtime setup failure");
                }
                return Err(error);
            }
        };
        meta.insert("port".into(), Value::from(port));
        let response = runtime
            .call_tool(
                name,
                arguments,
                if meta.is_empty() { None } else { Some(meta) },
                Some(&context.ct),
            )
            .await;
        if let Err(error) = client
            .request_default("worker.release", json!({ "leaseId": lease_id }))
            .await
        {
            warn!(error = %error, "failed to release MCP project worker lease");
        }
        Ok(response)
    }
}

impl ServerHandler for ManoMcpServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(
            ServerCapabilities::builder()
                .enable_tools()
                .enable_resources()
                .build(),
        )
        .with_server_info(Implementation::new("mano-unity", env!("CARGO_PKG_VERSION")))
        .with_instructions(SERVER_INSTRUCTIONS)
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        Ok(ListToolsResult::with_all_items(self.tools()))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        if request.name == "mano_preview_scene" {
            return self
                .call_mano_preview_scene(request.arguments, &context)
                .await;
        }
        if request.name == "mano_preview_ui" {
            return self.call_mano_preview_ui(request.arguments, &context).await;
        }
        if request.name == "mano_preview_runtime" {
            return self
                .call_mano_preview_runtime(request.arguments, &context)
                .await;
        }
        if request.name == "mano_view" {
            return self
                .call_mano_view(request.arguments, request.meta.as_ref(), &context)
                .await;
        }
        if request.name.starts_with("mano_") {
            let value = crate::mano_tools::call(&request.name, request.arguments).await;
            let (response, _) = crate::response::ToolOutput::Value(value)
                .into_response(self.runtime.config.pretty_json);
            return Ok(tool_response_into_mcp(response));
        }
        let meta = merge_meta(request.meta.as_ref(), &context.meta);
        let project = meta
            .as_ref()
            .and_then(|map| map.get("project"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let explicit_port = request
            .arguments
            .as_ref()
            .and_then(|arguments| arguments.get("port"))
            .is_some_and(|value| !value.is_null())
            || meta
                .as_ref()
                .and_then(|map| map.get("port"))
                .is_some_and(|value| !value.is_null());
        let default_project = self.runtime.config.default_project.as_deref().filter(|_| {
            project.is_none() && !explicit_port && project_routing_applies(&request.name)
        });
        let response = if let Some(project) = project {
            if request.name == "unity_select_instance" {
                ToolResponse::error_text(
                    "MCP _meta.project uses automatic worker selection; do not call unity_select_instance for a project-routed request.",
                )
            } else if project.trim().is_empty() {
                ToolResponse::error_text(
                    "MCP _meta.project must be a non-empty registered project name.",
                )
            } else if !project_routing_applies(&request.name) {
                self.runtime
                    .call_tool(&request.name, request.arguments, meta, Some(&context.ct))
                    .await
            } else {
                let mut project_meta = meta.unwrap_or_default();
                project_meta.remove("project");
                let args_port = request
                    .arguments
                    .as_ref()
                    .and_then(|arguments| arguments.get("port"))
                    .is_some_and(|value| !value.is_null());
                let meta_port = project_meta
                    .get("port")
                    .is_some_and(|value| !value.is_null());
                if args_port || meta_port {
                    ToolResponse::error_text(
                        "MCP _meta.project cannot be combined with an explicit port override; keep one pinned route.",
                    )
                } else {
                    match self
                        .call_project_pinned(
                            &request.name,
                            request.arguments,
                            project_meta,
                            &project,
                            &context,
                        )
                        .await
                    {
                        Ok(response) => response,
                        Err(error) => ToolResponse::error_text(error.to_string()),
                    }
                }
            }
        } else if let Some(project) = default_project {
            match self.interactive_editor_port(project).await {
                Some(port) => {
                    let mut interactive_meta = meta.unwrap_or_default();
                    interactive_meta.remove("project");
                    interactive_meta.insert("port".into(), Value::from(port));
                    self.runtime
                        .call_tool(
                            &request.name,
                            request.arguments,
                            Some(interactive_meta),
                            Some(&context.ct),
                        )
                        .await
                }
                None => match self
                    .call_project_pinned(
                        &request.name,
                        request.arguments,
                        meta.unwrap_or_default(),
                        project,
                        &context,
                    )
                    .await
                {
                    Ok(response) => response,
                    Err(error) => ToolResponse::error_text(error.to_string()),
                },
            }
        } else {
            self.runtime
                .call_tool(&request.name, request.arguments, meta, Some(&context.ct))
                .await
        };
        let result = if response.is_error {
            CallToolResult::error(response.content)
        } else {
            CallToolResult::success(response.content)
        };
        Ok(result.into())
    }

    async fn list_resources(
        &self,
        request: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, McpError> {
        let meta = merge_meta(
            request.as_ref().and_then(|params| params.meta.as_ref()),
            &context.meta,
        );
        let project = meta
            .as_ref()
            .and_then(|map| map.get("project"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|project| !project.is_empty())
            .map(str::to_owned);
        let explicit_port = meta
            .as_ref()
            .and_then(|map| map.get("port"))
            .is_some_and(|value| !value.is_null());
        let default_project = self
            .runtime
            .config
            .default_project
            .as_deref()
            .filter(|_| project.is_none() && !explicit_port);
        let categories = if let Some(project) = project {
            if explicit_port {
                return Ok(ListResourcesResult::with_all_items(Vec::new()));
            }
            match self
                .acquire_project_worker_runtime(&project, meta.as_ref())
                .await
            {
                Ok((mut client, lease_id, runtime, runtime_meta)) => {
                    let result = runtime
                        .list_context_categories(Some(&runtime_meta), Some(&context.ct))
                        .await;
                    Self::release_project_worker(&mut client, &lease_id).await;
                    result
                }
                Err(error) => Err(error),
            }
        } else if let Some(project) = default_project {
            if let Some(port) = self.interactive_editor_port(project).await {
                let mut pinned = meta.clone().unwrap_or_default();
                pinned.insert("port".into(), Value::from(port));
                self.runtime
                    .list_context_categories(Some(&pinned), Some(&context.ct))
                    .await
            } else {
                match self
                    .acquire_project_worker_runtime(project, meta.as_ref())
                    .await
                {
                    Ok((mut client, lease_id, runtime, runtime_meta)) => {
                        let result = runtime
                            .list_context_categories(Some(&runtime_meta), Some(&context.ct))
                            .await;
                        Self::release_project_worker(&mut client, &lease_id).await;
                        result
                    }
                    Err(error) => Err(error),
                }
            }
        } else {
            self.runtime
                .list_context_categories(meta.as_ref(), Some(&context.ct))
                .await
        };
        let categories = match categories {
            Ok(categories) => categories,
            Err(_) => return Ok(ListResourcesResult::with_all_items(Vec::new())),
        };
        let resources = categories
            .into_iter()
            .map(|category| {
                Resource::new(
                    format!("unity-context://{}", encode_uri_component(&category)),
                    format!("Project Context: {category}"),
                )
                .with_description(format!("Project-specific documentation for {category}"))
                .with_mime_type("text/markdown")
            })
            .collect();
        Ok(ListResourcesResult::with_all_items(resources))
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResponse, McpError> {
        let uri = request.uri.clone();
        let Some(encoded) = uri.strip_prefix("unity-context://") else {
            return Err(McpError::internal_error(
                format!("Unknown resource URI: {uri}"),
                None,
            ));
        };
        if encoded.is_empty() {
            return Err(McpError::internal_error(
                format!("Unknown resource URI: {uri}"),
                None,
            ));
        }
        let category = decode_uri_component(encoded)
            .map_err(|message| McpError::internal_error(message, None))?;
        let meta = merge_meta(request.meta.as_ref(), &context.meta);
        let project = meta
            .as_ref()
            .and_then(|map| map.get("project"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|project| !project.is_empty())
            .map(str::to_owned);
        let explicit_port = meta
            .as_ref()
            .and_then(|map| map.get("port"))
            .is_some_and(|value| !value.is_null());
        let default_project = self
            .runtime
            .config
            .default_project
            .as_deref()
            .filter(|_| project.is_none() && !explicit_port);
        let text = if let Some(project) = project {
            if explicit_port {
                return Err(McpError::internal_error(
                    "MCP _meta.project cannot be combined with an explicit port override for resource requests."
                        .to_string(),
                    None,
                ));
            }
            let (mut client, lease_id, runtime, runtime_meta) = self
                .acquire_project_worker_runtime(&project, meta.as_ref())
                .await
                .map_err(|error| McpError::internal_error(error.to_string(), None))?;
            let result = runtime
                .read_context_category(Some(&runtime_meta), &category, Some(&context.ct))
                .await;
            Self::release_project_worker(&mut client, &lease_id).await;
            result.map_err(|error| McpError::internal_error(error.to_string(), None))?
        } else if let Some(project) = default_project {
            if let Some(port) = self.interactive_editor_port(project).await {
                let mut pinned = meta.clone().unwrap_or_default();
                pinned.insert("port".into(), Value::from(port));
                self.runtime
                    .read_context_category(Some(&pinned), &category, Some(&context.ct))
                    .await
                    .map_err(|error| McpError::internal_error(error.to_string(), None))?
            } else {
                let (mut client, lease_id, runtime, runtime_meta) = self
                    .acquire_project_worker_runtime(project, meta.as_ref())
                    .await
                    .map_err(|error| McpError::internal_error(error.to_string(), None))?;
                let result = runtime
                    .read_context_category(Some(&runtime_meta), &category, Some(&context.ct))
                    .await;
                Self::release_project_worker(&mut client, &lease_id).await;
                result.map_err(|error| McpError::internal_error(error.to_string(), None))?
            }
        } else {
            self.runtime
                .read_context_category(meta.as_ref(), &category, Some(&context.ct))
                .await
                .map_err(|error| McpError::internal_error(error.to_string(), None))?
        };
        let result = ReadResourceResult::new(vec![
            ResourceContents::text(text, uri.clone()).with_mime_type("text/markdown"),
        ]);
        let size = serde_json::to_vec(&result)
            .map(|bytes| bytes.len())
            .unwrap_or(usize::MAX);
        if let Err(message) =
            check_resource_response_bytes(size, self.runtime.config.response_hard_limit_bytes)
        {
            return Err(McpError::internal_error(message, None));
        }
        Ok(result.into())
    }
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

fn decode_uri_component(value: &str) -> Result<String, String> {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return Err("URI malformed".into());
            }
            let high = hex_value(bytes[index + 1]);
            let low = hex_value(bytes[index + 2]);
            let (Some(high), Some(low)) = (high, low) else {
                return Err("URI malformed".into());
            };
            decoded.push((high << 4) | low);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(decoded).map_err(|_| "URI malformed".to_string())
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Serve the native MCP adapter over stdio. Stdout is reserved for JSON-RPC;
/// all logging and diagnostics must go to stderr/files.
pub async fn run_stdio(runtime: Arc<Runtime>) -> Result<(), ManoError> {
    let server = ManoMcpServer::new(runtime);
    let service = server
        .serve(rmcp::transport::stdio())
        .await
        .map_err(|error| ManoError::Protocol(error.to_string()))?;
    service
        .waiting()
        .await
        .map_err(|error| ManoError::Protocol(error.to_string()))?;
    Ok(())
}

#[allow(dead_code)]
fn _content_block_text(block: ContentBlock) -> Option<String> {
    match block {
        ContentBlock::Text(text) => Some(text.text),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resource_uri_encoding_round_trips() {
        for category in ["Rules", "Game Design", "Thai ภาษา", "a/b?c=d"] {
            let encoded = encode_uri_component(category);
            assert!(!encoded.contains(' '));
            assert_eq!(decode_uri_component(&encoded).unwrap(), category);
        }
        assert!(decode_uri_component("%ZZ").is_err());
        assert!(decode_uri_component("%").is_err());
        assert!(decode_uri_component("%FF").is_err());
    }

    #[test]
    fn project_matching_handles_bridge_catalog_path_and_name_forms() {
        let instance = json!({
            "projectName": "Monster Delicious",
            "projectPath": "D:/ProjectUnity/monster-delicious"
        });
        assert!(instance_matches_project(
            &instance,
            "monster-delicious",
            Some(r"\\?\D:\ProjectUnity\monster-delicious")
        ));
        assert!(instance_matches_project(
            &instance,
            "Monster Delicious",
            None
        ));
        assert!(!instance_matches_project(
            &instance,
            "sundyz-focus",
            Some(r"\\?\D:\ProjectUnity\sundyz-focus")
        ));
        let other = json!({
            "projectName": "Focus with Sundyz!",
            "projectPath": "D:/ProjectUnity/sundyz-focus"
        });
        assert!(!instance_matches_project(
            &other,
            "monster-delicious",
            Some(r"\\?\D:\ProjectUnity\monster-delicious")
        ));
    }
}
