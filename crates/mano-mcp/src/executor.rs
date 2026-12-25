use std::sync::Arc;
use std::time::Instant;

use mano_contracts::ManoError;
use mano_registry::{Registry, ToolSpec};
use mano_transport::{BridgeClient, Config, HubClient};
use rmcp::model::ContentBlock;
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;
use tracing::debug;
use uuid::Uuid;

use crate::catalog::dispatch_list_advanced_tools;
use crate::editing::dispatch_editor_tool;
use crate::response::{ResponseLimits, ToolOutput, ToolResponse, limit_tool_response};
use crate::state::AgentStateStore;

/// Bridge-only additive Mano tools that are not part of the pinned upstream
/// registry but still go through the same agent/queue/port routing as normal
/// Runtime tool calls. Their user-facing schemas live in `mano-tools.json` and
/// are exposed by the MCP server; this is only the internal dispatch spec.
fn synthetic_tool_spec(name: &str) -> Option<ToolSpec> {
    let route = match name {
        "mano_preview_ui" => "preview/ui",
        "mano_preview_ui_toolkit" => "preview/uitk",
        // Internal only: consumed by the view command; not an exposed MCP tool.
        "mano_view_set" => "editor/set-play-mode-view",
        _ => return None,
    };
    serde_json::from_value(json!({
        "name": name,
        "tier": "mano",
        "operation": false,
        "source": "mano",
        "description": "Internal bridge-backed Mano native preview tool",
        "inputSchema": { "type": "object" },
        "route": route,
        "routeSource": "mano",
        "readOnlyPolicy": false,
        "gateway": "direct",
        "exposedDirectly": true,
        "handlerDirectRoutes": [ route ]
    }))
    .ok()
}

pub struct Runtime {
    pub(crate) config: Arc<Config>,
    pub(crate) bridge: Arc<BridgeClient>,
    pub(crate) hub: Arc<HubClient>,
    pub(crate) registry: Arc<Registry>,
    pub(crate) agents: Arc<AgentStateStore>,
    pub(crate) process_agent_id: String,
    pub started_at: Instant,
}

/// Per-call immutable routing context. Returned endpoints are pinned before a
/// handler runs, so another concurrent call cannot redirect this operation.
#[derive(Debug, Clone)]
pub(crate) struct BridgeCtx<'a> {
    pub agent_id: &'a str,
    pub bridge_url: &'a str,
    pub port_override: Option<u16>,
    pub selected: Option<Value>,
    pub cancel: Option<&'a CancellationToken>,
}

impl Runtime {
    pub fn new(config: Config, registry: Arc<Registry>) -> Result<Arc<Self>, ManoError> {
        let config = Arc::new(config);
        let bridge = Arc::new(
            BridgeClient::new(Arc::clone(&config))
                .map_err(|error| ManoError::Transport(error.message))?,
        );
        let hub = Arc::new(
            HubClient::new(config.unity_hub_path.clone())
                .with_unity_cli(config.unity_cli_path.clone()),
        );
        let suffix = Uuid::new_v4().simple().to_string();
        let process_agent_id = format!("agent-{}-{}", std::process::id(), &suffix[..6]);
        let agents = Arc::new(AgentStateStore::with_limits(
            config.agent_state_limit,
            config.agent_state_bytes,
        ));
        Ok(Arc::new(Self {
            config,
            bridge,
            hub,
            registry,
            agents,
            process_agent_id,
            started_at: Instant::now(),
        }))
    }

    pub fn from_env(registry: Arc<Registry>) -> Result<Arc<Self>, ManoError> {
        Self::new(Config::from_env(), registry)
    }

    /// Build a runtime view that shares agent state, registry and Hub client but
    /// pins all bridge traffic to one supervisor-acquired managed worker
    /// endpoint and its short-lived launch token. Used by MCP project routing so
    /// stdio clients can work without an interactive Unity Editor.
    pub(crate) fn with_worker_endpoint(
        &self,
        port: u16,
        token: String,
    ) -> Result<Arc<Self>, ManoError> {
        let mut config = (*self.config).clone();
        config.editor_bridge_port = port;
        config.worker_token = Some(token);
        let config = Arc::new(config);
        let bridge = Arc::new(
            BridgeClient::new(Arc::clone(&config))
                .map_err(|error| ManoError::Transport(error.message))?,
        );
        Ok(Arc::new(Self {
            config,
            bridge,
            hub: Arc::clone(&self.hub),
            registry: Arc::clone(&self.registry),
            agents: Arc::clone(&self.agents),
            process_agent_id: self.process_agent_id.clone(),
            started_at: self.started_at,
        }))
    }

    pub fn config(&self) -> &Config {
        &self.config
    }

    pub fn registry(&self) -> &Arc<Registry> {
        &self.registry
    }

    pub fn agent_state_snapshot(&self) -> Value {
        self.agents.snapshot()
    }

    /// Non-mutating diagnostics used by `manou doctor`.
    pub async fn ping_default_bridge(&self) -> Value {
        self.bridge
            .ping(&self.config.default_bridge_url(), None)
            .await
    }

    /// Discover live editor bridges without selecting one (read-only).
    pub async fn discover_live_instances(&self) -> Vec<Value> {
        mano_transport::discover_instances(&self.bridge, None).await
    }

    fn limits(&self) -> ResponseLimits {
        ResponseLimits {
            soft: self.config.response_soft_limit_bytes,
            hard: self.config.response_hard_limit_bytes,
        }
    }

    pub(crate) fn active_bridge_url(
        &self,
        port_override: Option<u16>,
        selected: Option<&Value>,
    ) -> String {
        if let Some(port) = port_override {
            return self.config.bridge_url(port);
        }
        if let Some(port) = selected.and_then(Self::instance_port) {
            return self.config.bridge_url(port);
        }
        self.config.default_bridge_url()
    }

    pub async fn call_tool(
        &self,
        name: &str,
        arguments: Option<Map<String, Value>>,
        meta: Option<Map<String, Value>>,
        cancel: Option<&CancellationToken>,
    ) -> ToolResponse {
        let limits = self.limits();
        match self.call_tool_inner(name, arguments, meta, cancel).await {
            Ok(response) => limit_tool_response(response, name, limits),
            Err(error) => limit_tool_response(
                ToolResponse::error_text(format!("Error executing {name}: {error}")),
                name,
                limits,
            ),
        }
    }

    async fn call_tool_inner(
        &self,
        name: &str,
        arguments: Option<Map<String, Value>>,
        meta: Option<Map<String, Value>>,
        cancel: Option<&CancellationToken>,
    ) -> Result<ToolResponse, ManoError> {
        let synthetic_spec = synthetic_tool_spec(name);
        let Some(spec) = synthetic_spec.as_ref().or_else(|| {
            self.registry
                .tool(name)
                .filter(|spec| spec.exposed_directly)
        }) else {
            return Ok(ToolResponse::error_text(format!("Unknown tool: {name}")));
        };
        let meta = meta.unwrap_or_default();
        let agent_id = resolve_agent_id(&meta, &self.process_agent_id)?;
        let port_override = resolve_port(arguments.as_ref(), &meta)?;
        let args = arguments.unwrap_or_default();

        let without_editor = name.starts_with("unity_hub_") || name == "unity_list_instances";
        let skip_port = matches!(name, "unity_select_instance" | "unity_list_instances");
        let _lease = self.agents.acquire(&agent_id, !without_editor)?;

        // Auto-discovery (unless the caller pinned a port or this is a discovery tool).
        let mut instance_prompt = None;
        if port_override.is_none() && !without_editor && !skip_port {
            instance_prompt = self.ensure_instance_discovery(&agent_id, cancel).await?;
        }

        let selected_after_discovery = self.agents.selected_instance(&agent_id);
        if port_override.is_none()
            && self.agents.selection_required(&agent_id)
            && !name.starts_with("unity_hub_")
            && !matches!(
                name,
                "unity_list_instances" | "unity_list_advanced_tools" | "unity_select_instance"
            )
        {
            return Ok(ToolResponse::error_text(
                instance_prompt.unwrap_or_else(|| {
                    "Select a Unity instance with unity_select_instance before using other Unity tools. Use unity_list_instances to see available projects.".to_string()
                }),
            ));
        }

        let diagnostic_without_editor =
            matches!(name, "unity_list_advanced_tools" | "unity_editor_ping");
        if port_override.is_none()
            && !name.starts_with("unity_hub_")
            && !skip_port
            && !diagnostic_without_editor
            && selected_after_discovery.is_none()
        {
            return Ok(ToolResponse::error_text(
                "No verified Unity Editor is selected. Start the plugin, then use unity_list_instances and unity_select_instance.",
            ));
        }

        let mut handler_args = args;
        if name != "unity_select_instance" {
            handler_args.remove("port");
        }

        let selected_for_dispatch = self.agents.selected_instance(&agent_id);
        let bridge_url = self.active_bridge_url(port_override, selected_for_dispatch.as_ref());
        let ctx = BridgeCtx {
            agent_id: &agent_id,
            bridge_url: &bridge_url,
            port_override,
            selected: selected_for_dispatch,
            cancel,
        };
        let output = self.dispatch_exposed(spec, &handler_args, &ctx).await?;
        let (mut response, is_error) = output.into_response(self.config.pretty_json);

        if !is_error
            && (port_override.is_some() || self.agents.selected_instance(&agent_id).is_some())
            && !without_editor
            && !skip_port
        {
            let selected = self.agents.selected_instance(&agent_id);
            let context_url = self.active_bridge_url(port_override, selected.as_ref());
            if let Some(summary) = self
                .context_summary_once(&agent_id, &context_url, selected.as_ref(), cancel)
                .await
            {
                response.content.insert(0, ContentBlock::text(summary));
            }
        }
        if let Some(prompt) = instance_prompt {
            response.content.insert(0, ContentBlock::text(prompt));
        }
        Ok(response)
    }

    async fn context_summary_once(
        &self,
        agent_id: &str,
        bridge_url: &str,
        selected: Option<&Value>,
        cancel: Option<&CancellationToken>,
    ) -> Option<String> {
        let project_path = selected
            .and_then(|instance| instance.get("projectPath"))
            .and_then(Value::as_str);
        let marker = self
            .agents
            .begin_context(agent_id, bridge_url, project_path)?;
        let context = match self
            .bridge
            .fetch_context(bridge_url, None, agent_id, cancel)
            .await
        {
            Ok(context) => context,
            Err(_) => {
                self.agents.forget_context(agent_id, &marker);
                return None;
            }
        };
        if context.get("enabled").and_then(Value::as_bool) != Some(true) {
            return None;
        }
        let categories = context.get("categories").and_then(Value::as_array)?;
        if categories.is_empty() {
            return None;
        }
        let mut summary = "=== PROJECT CONTEXT (auto-provided by AB Unity MCP) ===\n\n".to_string();
        for entry in categories {
            let category = entry.get("category").and_then(Value::as_str).unwrap_or("");
            summary.push_str(&format!("--- {category} ---\n"));
            let content = entry.get("content").and_then(Value::as_str).unwrap_or("");
            if content.chars().count() > 2000 {
                let truncated: String = content.chars().take(2000).collect();
                summary.push_str(&truncated);
                summary
                    .push_str("\n... [truncated — use unity_get_project_context for full content]");
            } else {
                summary.push_str(content);
            }
            summary.push_str("\n\n");
        }
        summary.push_str("=== END PROJECT CONTEXT ===");
        Some(summary)
    }

    async fn dispatch_exposed(
        &self,
        spec: &ToolSpec,
        args: &Map<String, Value>,
        ctx: &BridgeCtx<'_>,
    ) -> Result<ToolOutput, ManoError> {
        let name = spec.name.as_str();
        if name.starts_with("unity_hub_") {
            return Ok(self.dispatch_hub(name, args).await);
        }
        match name {
            "unity_list_instances" => Ok(self.dispatch_list_instances(args, ctx).await),
            "unity_select_instance" => self.dispatch_select_instance(args, ctx).await,
            "unity_list_advanced_tools" => Ok(dispatch_list_advanced_tools(self, args, ctx).await),
            "unity_advanced_tool" => self.dispatch_advanced_tool(args, ctx).await,
            "unity_get_project_context" => self.dispatch_context_tool(args, ctx).await,
            "unity_queue_info" => {
                let mut value = self
                    .bridge
                    .queue_info(ctx.bridge_url, ctx.agent_id, ctx.cancel)
                    .await;
                if let Some(object) = value.as_object_mut() {
                    object.insert("serverAgentState".into(), self.agents.snapshot());
                }
                Ok(ToolOutput::Value(value))
            }
            "unity_queue_ticket_status" => {
                let ticket_id = args.get("ticketId").cloned().unwrap_or(Value::Null);
                let value = self
                    .bridge
                    .ticket_status(ctx.bridge_url, &ticket_id, ctx.agent_id, ctx.cancel)
                    .await;
                Ok(ToolOutput::Value(value))
            }
            "unity_editor_ping" => Ok(ToolOutput::Value(
                self.bridge.ping(ctx.bridge_url, ctx.cancel).await,
            )),
            _ => dispatch_editor_tool(self, spec, args, ctx).await,
        }
    }

    async fn dispatch_hub(&self, name: &str, args: &Map<String, Value>) -> ToolOutput {
        let value = match name {
            "unity_hub_list_editors" => self.hub.list_installed_editors().await,
            "unity_hub_available_releases" => self.hub.list_available_releases().await,
            "unity_hub_install_editor" => {
                let version = args.get("version").and_then(Value::as_str).unwrap_or("");
                let modules = string_array(args.get("modules"));
                self.hub.install_editor(version, &modules).await
            }
            "unity_hub_install_modules" => {
                let version = args.get("version").and_then(Value::as_str).unwrap_or("");
                let modules = string_array(args.get("modules"));
                self.hub.install_modules(version, &modules).await
            }
            "unity_hub_get_install_path" => self.hub.get_install_path().await,
            "unity_hub_set_install_path" => {
                let path = args.get("path").and_then(Value::as_str).unwrap_or("");
                self.hub.set_install_path(path).await
            }
            _ => json!({ "success": false, "error": format!("Unknown Hub tool: {name}") }),
        };
        ToolOutput::Value(value)
    }

    async fn dispatch_list_instances(
        &self,
        _args: &Map<String, Value>,
        ctx: &BridgeCtx<'_>,
    ) -> ToolOutput {
        let instances = mano_transport::discover_instances(&self.bridge, ctx.cancel).await;
        let selected = self.agents.selected_instance(ctx.agent_id);
        let selected_port = selected.as_ref().and_then(Self::instance_port);
        let mut list = Vec::with_capacity(instances.len());
        for instance in &instances {
            let mut entry = Map::new();
            for key in [
                "port",
                "projectName",
                "projectPath",
                "unityVersion",
                "isClone",
                "cloneIndex",
                "isVirtualPlayer",
                "mainProjectPath",
                "virtualPlayerId",
                "pluginVersion",
                "source",
            ] {
                if let Some(value) = instance.get(key) {
                    entry.insert(key.into(), value.clone());
                }
            }
            entry.insert(
                "isSelected".into(),
                Value::Bool(
                    selected.as_ref().and_then(|instance| instance.get("port"))
                        == instance.get("port"),
                ),
            );
            list.push(Value::Object(entry));
        }
        let total = list.len();
        let mut result = Map::new();
        result.insert("instances".into(), Value::Array(list));
        result.insert("totalCount".into(), json!(total));
        result.insert(
            "selectedPort".into(),
            selected_port.map(|port| json!(port)).unwrap_or(Value::Null),
        );
        result.insert(
            "selectedProject".into(),
            selected
                .as_ref()
                .and_then(|instance| instance.get("projectName"))
                .cloned()
                .unwrap_or(Value::Null),
        );
        let message = if total == 0 {
            "No Unity Editor instances found. Make sure Unity is running with the MCP plugin enabled.".to_string()
        } else if let Some(selected) = &selected {
            format!(
                "Found {total} Unity instance(s). Currently targeting: {} (port {})",
                selected
                    .get("projectName")
                    .and_then(Value::as_str)
                    .unwrap_or("Unknown"),
                Self::instance_port(selected).unwrap_or(0)
            )
        } else {
            format!(
                "Found {total} Unity instance(s). Use unity_select_instance to choose which project to work with."
            )
        };
        result.insert("message".into(), Value::String(message));
        ToolOutput::Value(Value::Object(result))
    }

    async fn dispatch_select_instance(
        &self,
        args: &Map<String, Value>,
        ctx: &BridgeCtx<'_>,
    ) -> Result<ToolOutput, ManoError> {
        let port_value = args.get("port");
        let valid_port = port_value
            .filter(|value| value.is_number())
            .and_then(|value| value.as_f64())
            .filter(|port| port.fract() == 0.0 && *port >= 1.0 && *port <= 65535.0)
            .map(|port| port as u16);
        let port_is_positive_number = port_value
            .filter(|value| value.is_number())
            .and_then(Value::as_f64)
            .is_some_and(|port| port > 0.0);
        let project_name = args
            .get("projectName")
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .map(str::to_string);
        if !port_is_positive_number && project_name.is_none() {
            return Ok(ToolOutput::Value(json!({
                "success": false,
                "error": "Provide port or projectName. Use unity_list_instances to see available instances."
            })));
        }
        let mut result = self
            .select_instance(
                ctx.agent_id,
                valid_port,
                project_name.as_deref(),
                ctx.cancel,
            )
            .await?;
        if result.get("success").and_then(Value::as_bool) == Some(true) {
            let port = result
                .get("instance")
                .and_then(|instance| instance.get("port"))
                .and_then(Value::as_u64)
                .map(|port| port as u16)
                .unwrap_or(0);
            let project_name = result
                .get("instance")
                .and_then(|instance| instance.get("projectName"))
                .and_then(Value::as_str)
                .unwrap_or("this instance")
                .to_string();
            let instruction = format!(
                "IMPORTANT — PARALLEL SAFETY: To guarantee your commands reach \"{project_name}\" (port {port}), you MUST include  port: {port}  as a parameter in ALL subsequent unity_* tool calls. This prevents cross-agent routing issues when multiple tasks run in parallel. Example: unity_execute_code({{ code: \"...\", port: {port} }})"
            );
            if let Some(object) = result.as_object_mut() {
                object.insert(
                    "routing".into(),
                    json!({ "port": port, "instruction": instruction }),
                );
            }
        }
        Ok(ToolOutput::Value(result))
    }

    async fn dispatch_context_tool(
        &self,
        args: &Map<String, Value>,
        ctx: &BridgeCtx<'_>,
    ) -> Result<ToolOutput, ManoError> {
        let category = args
            .get("category")
            .and_then(Value::as_str)
            .filter(|category| !category.is_empty());
        match self
            .bridge
            .fetch_context(ctx.bridge_url, category, ctx.agent_id, ctx.cancel)
            .await
        {
            Ok(value) => Ok(ToolOutput::Value(value)),
            Err(error) => Err(ManoError::OperationFailed(error.message)),
        }
    }

    async fn dispatch_advanced_tool(
        &self,
        args: &Map<String, Value>,
        ctx: &BridgeCtx<'_>,
    ) -> Result<ToolOutput, ManoError> {
        let Some(tool) = args
            .get("tool")
            .and_then(Value::as_str)
            .filter(|tool| !tool.is_empty())
        else {
            return Ok(ToolOutput::Plain(
                "Error: 'tool' parameter is required. Use unity_list_advanced_tools to see available tools."
                    .to_string(),
            ));
        };
        // Preserve the pinned handler's `params || {}` semantics. Cached handlers
        // receive an object; lazy route dispatch forwards truthy non-object values
        // verbatim (the bridge then serializes them as-is).
        let params_value = match args.get("params") {
            Some(value) if js_truthy(value) => value.clone(),
            _ => json!({}),
        };
        let params = params_value.as_object().cloned().unwrap_or_default();
        let core_capture = matches!(
            tool,
            "unity_graphics_scene_capture" | "unity_graphics_game_capture"
        );
        let target = self
            .registry
            .tool(tool)
            .filter(|spec| spec.tier == "advanced")
            .or_else(|| {
                if core_capture {
                    self.registry.tool(tool).filter(|spec| spec.tier == "core")
                } else {
                    None
                }
            });
        if let Some(target) = target {
            return dispatch_editor_tool(self, target, &params, ctx).await;
        }

        let route = self.registry.lazy_route_for_tool_name(tool);
        if let Some(route) = &route {
            if let Some(gated) = self.registry.core_route_to_tool(route)
                && !self.registry.core_read_only_proxy(gated)
            {
                return Ok(ToolOutput::Value(json!({
                    "error": format!(
                        "\"{tool}\" targets {route}, the route of core tool {gated}. Call {gated} directly: unity_advanced_tool only proxies read-only core tools."
                    ),
                    "coreTool": gated,
                })));
            }
            debug!(tool = tool, route = route, "lazy Unity tool dispatch");
            let mut result = self
                .bridge
                .send_command(
                    ctx.bridge_url,
                    route,
                    &params_value,
                    ctx.agent_id,
                    ctx.cancel,
                )
                .await;
            if crate::response::is_unknown_route_result(&result) {
                let candidates = advanced_and_core_names(self);
                let suggestions = crate::catalog::suggest_similar_tools(tool, &candidates);
                if !suggestions.is_empty()
                    && let Some(object) = result.as_object_mut()
                {
                    object.insert(
                        "hint".into(),
                        Value::String(format!("Did you mean: {}?", suggestions.join(", "))),
                    );
                }
            }
            return Ok(ToolOutput::Value(result));
        }

        let candidates = advanced_and_core_names(self);
        let suggestions = crate::catalog::suggest_similar_tools(tool, &candidates);
        let hint = if suggestions.is_empty() {
            String::new()
        } else {
            format!(" Did you mean: {}?", suggestions.join(", "))
        };
        Ok(ToolOutput::Plain(format!(
            "Error: Unknown tool \"{tool}\".{hint} Use unity_list_advanced_tools to see available tools."
        )))
    }

    // ── resource helpers (used by the MCP resources handlers) ───────────

    /// Resolve the agent/port override for a resources request. Failures are
    /// surfaced to the resources handler; it may map listing failures to an
    /// empty resource list as the pinned server does.
    pub(crate) fn resource_routing(
        &self,
        meta: Option<&Map<String, Value>>,
    ) -> Result<(String, Option<u16>), ManoError> {
        let empty = Map::new();
        let meta = meta.unwrap_or(&empty);
        let agent_id = resolve_agent_id(meta, &self.process_agent_id)?;
        let port = match meta.get("port") {
            None | Some(Value::Null) => None,
            Some(value) => Some(validate_port_value(value)?),
        };
        Ok((agent_id, port))
    }

    pub(crate) async fn prepare_resource_target(
        &self,
        agent_id: &str,
        port_override: Option<u16>,
        cancel: Option<&CancellationToken>,
    ) -> Result<String, ManoError> {
        if port_override.is_none() {
            let _ = self.ensure_instance_discovery(agent_id, cancel).await?;
            if self.agents.selection_required(agent_id)
                || self.agents.selected_instance(agent_id).is_none()
            {
                return Err(ManoError::OperationFailed(
                    "Select a Unity instance with unity_select_instance before reading project resources."
                        .to_string(),
                ));
            }
        }
        let selected = self.agents.selected_instance(agent_id);
        Ok(self.active_bridge_url(port_override, selected.as_ref()))
    }

    pub(crate) async fn list_context_categories(
        &self,
        meta: Option<&Map<String, Value>>,
        cancel: Option<&CancellationToken>,
    ) -> Result<Vec<String>, ManoError> {
        let (agent_id, port_override) = self.resource_routing(meta)?;
        let _lease = self.agents.acquire(&agent_id, true)?;
        let bridge_url = self
            .prepare_resource_target(&agent_id, port_override, cancel)
            .await?;
        let context = self
            .bridge
            .fetch_context(&bridge_url, None, &agent_id, cancel)
            .await
            .map_err(|error| ManoError::OperationFailed(error.message))?;
        if context.get("enabled").and_then(Value::as_bool) != Some(true) {
            return Ok(Vec::new());
        }
        let Some(categories) = context.get("categories").and_then(Value::as_array) else {
            return Ok(Vec::new());
        };
        Ok(categories
            .iter()
            .filter_map(|entry| entry.get("category").and_then(Value::as_str))
            .map(str::to_string)
            .collect())
    }

    pub(crate) async fn read_context_category(
        &self,
        meta: Option<&Map<String, Value>>,
        category: &str,
        cancel: Option<&CancellationToken>,
    ) -> Result<String, ManoError> {
        let (agent_id, port_override) = self.resource_routing(meta)?;
        let _lease = self.agents.acquire(&agent_id, true)?;
        let bridge_url = self
            .prepare_resource_target(&agent_id, port_override, cancel)
            .await?;
        let context = self
            .bridge
            .fetch_context(&bridge_url, Some(category), &agent_id, cancel)
            .await
            .map_err(|error| ManoError::OperationFailed(error.message))?;
        if let Some(error) = context.get("error") {
            let message = error
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| error.to_string());
            if !message.is_empty() {
                return Err(ManoError::OperationFailed(message));
            }
        }
        Ok(context
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string())
    }
}

fn advanced_and_core_names(runtime: &Runtime) -> Vec<String> {
    let mut names: Vec<String> = runtime
        .registry
        .advanced_tools()
        .map(|spec| spec.name.clone())
        .collect();
    names.extend(
        runtime
            .registry
            .tools()
            .iter()
            .filter(|spec| spec.tier == "core")
            .map(|spec| spec.name.clone()),
    );
    names
}

fn string_array(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number
            .as_f64()
            .is_some_and(|value| value != 0.0 && !value.is_nan()),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn resolve_agent_id(
    meta: &Map<String, Value>,
    process_agent_id: &str,
) -> Result<String, ManoError> {
    for key in ["agentId", "agent_id"] {
        if let Some(value) = meta.get(key)
            && js_truthy(value)
        {
            let Value::String(agent_id) = value else {
                return Err(ManoError::InvalidInput("agentId must be a string".into()));
            };
            if agent_id.len() > mano_contracts::MAX_AGENT_ID_BYTES {
                return Err(ManoError::InvalidInput(format!(
                    "agent_id_too_large: agentId exceeds {} UTF-8 bytes; use a shorter stable identifier.",
                    mano_contracts::MAX_AGENT_ID_BYTES
                )));
            }
            if agent_id.is_empty() {
                return Err(ManoError::InvalidInput("agentId must not be empty".into()));
            }
            return Ok(agent_id.clone());
        }
    }
    Ok(process_agent_id.to_string())
}

fn validate_port_value(value: &Value) -> Result<u16, ManoError> {
    let number = value
        .as_f64()
        .filter(|port| port.fract() == 0.0 && *port >= 1.0 && *port <= 65535.0)
        .ok_or_else(|| {
            ManoError::InvalidInput("port must be an integer between 1 and 65535".into())
        })?;
    Ok(number as u16)
}

fn resolve_port(
    args: Option<&Map<String, Value>>,
    meta: &Map<String, Value>,
) -> Result<Option<u16>, ManoError> {
    let requested = match args.and_then(|args| args.get("port")) {
        Some(value) if !value.is_null() => Some(value.clone()),
        _ => meta.get("port").cloned(),
    };
    match requested {
        None => Ok(None),
        Some(Value::Null) => Ok(None),
        Some(value) => validate_port_value(&value).map(Some),
    }
}
