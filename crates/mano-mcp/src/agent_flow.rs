use mano_contracts::ManoError;
use mano_transport::{
    ProbeStatus, discover, discover_instances, is_registry_entry_stale, probe_instance,
    read_registry_file, same_project,
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use tracing::debug;

use crate::executor::Runtime;

#[derive(Debug, Clone)]
pub(crate) struct AutoSelect {
    pub auto_selected: bool,
    pub instance: Option<Value>,
    pub instances: Vec<Value>,
    pub busy_instances: Vec<Value>,
}

impl Runtime {
    pub(crate) fn instance_port(instance: &Value) -> Option<u16> {
        instance
            .get("port")
            .and_then(Value::as_u64)
            .and_then(|port| u16::try_from(port).ok())
            .filter(|port| *port > 0)
    }

    pub(crate) async fn ensure_instance_discovery(
        &self,
        agent_id: &str,
        cancel: Option<&CancellationToken>,
    ) -> Result<Option<String>, ManoError> {
        let Some(lock) = self.agents.operation_lock(agent_id) else {
            return Err(ManoError::Internal("missing agent operation lock".into()));
        };
        let _guard = lock.lock().await;
        self.discover_for_agent_locked(agent_id, cancel).await
    }

    async fn discover_for_agent_locked(
        &self,
        agent_id: &str,
        cancel: Option<&CancellationToken>,
    ) -> Result<Option<String>, ManoError> {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(ManoError::Cancelled);
        }
        let discovery_done = self.agents.discovery_done(agent_id);
        let selected = self.agents.selected_instance(agent_id);
        if !discovery_done && selected.is_some() {
            self.agents.set_discovery_done(agent_id, true);
            self.validate_selected_instance_locked(agent_id, cancel)
                .await?;
            return Ok(None);
        }
        if selected.is_none() && self.agents.selection_required(agent_id) {
            return Ok(None);
        }
        if discovery_done {
            let validated = self
                .validate_selected_instance_locked(agent_id, cancel)
                .await?;
            if validated.is_none() {
                self.agents.set_discovery_done(agent_id, false);
            }
            return Ok(None);
        }

        self.agents.set_discovery_done(agent_id, true);
        let result = self.auto_select_instance_locked(agent_id, cancel).await?;
        if result.auto_selected {
            let Some(instance) = result.instance else {
                return Ok(None);
            };
            return Ok(Some(format!(
                "=== UNITY INSTANCE (auto-connected) ===\nProject: {}{}\nPort: {}\nUnity: {}\nPath: {}\n=== END INSTANCE INFO ===",
                instance
                    .get("projectName")
                    .and_then(Value::as_str)
                    .unwrap_or("Unknown"),
                clone_note(&instance, true),
                Self::instance_port(&instance).unwrap_or(0),
                instance
                    .get("unityVersion")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown"),
                instance
                    .get("projectPath")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown"),
            )));
        }
        if result.instances.is_empty() {
            self.agents.set_discovery_done(agent_id, false);
            return Ok(Some(
                "=== UNITY MCP WARNING ===\nNo Unity Editor instances were detected.\nMake sure Unity is running with the MCP plugin enabled.\nYou can still use Unity Hub tools (unity_hub_*).\n=== END WARNING ==="
                    .to_string(),
            ));
        }
        if let Some(already_selected) = self.agents.selected_instance(agent_id) {
            return Ok(Some(format!(
                "=== UNITY INSTANCE (user-selected) ===\nProject: {}{}\nPort: {}\nUnity: {}\nPath: {}\n({} instances available — use unity_select_instance to switch)\n=== END INSTANCE INFO ===",
                already_selected
                    .get("projectName")
                    .and_then(Value::as_str)
                    .unwrap_or("Unknown"),
                clone_note(&already_selected, true),
                Self::instance_port(&already_selected).unwrap_or(0),
                already_selected
                    .get("unityVersion")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown"),
                already_selected
                    .get("projectPath")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown"),
                result.instances.len(),
            )));
        }

        let busy = &result.busy_instances;
        let busy_note = if busy.is_empty() {
            String::new()
        } else {
            format!(
                " and {} registered editor(s) that are busy or compiling",
                busy.len()
            )
        };
        let mut prompt = format!(
            "=== MULTIPLE UNITY INSTANCES DETECTED ===\nFound {} running Unity Editor instance(s){}.\nYou MUST ask the user which instance to work with before proceeding.\n\nAvailable instances:\n",
            result.instances.len(),
            busy_note
        );
        for instance in &result.instances {
            let clone_info = if instance.get("isClone").and_then(Value::as_bool) == Some(true) {
                format!(" [{}]", clone_label(instance))
            } else {
                String::new()
            };
            prompt.push_str(&format!(
                "  • Port {}: {}{} (Unity {})\n",
                Self::instance_port(instance).unwrap_or(0),
                instance
                    .get("projectName")
                    .and_then(Value::as_str)
                    .unwrap_or("Unknown"),
                clone_info,
                instance
                    .get("unityVersion")
                    .and_then(Value::as_str)
                    .unwrap_or("?"),
            ));
            if let Some(path) = instance.get("projectPath").and_then(Value::as_str)
                && !path.is_empty()
            {
                prompt.push_str(&format!("    Path: {path}\n"));
            }
        }
        if !busy.is_empty() {
            prompt.push_str("\nBusy or compiling (registered, not responding yet):\n");
            for entry in busy {
                prompt.push_str(&format!(
                    "  • Port {}: {} (busy or compiling)\n",
                    Self::instance_port(entry).unwrap_or(0),
                    entry
                        .get("projectName")
                        .and_then(Value::as_str)
                        .unwrap_or("Unknown project")
                ));
                if let Some(path) = entry.get("projectPath").and_then(Value::as_str)
                    && !path.is_empty()
                {
                    prompt.push_str(&format!("    Path: {path}\n"));
                }
            }
            prompt.push_str("If the user chooses a busy editor, retry unity_select_instance once it responds.\n");
        }
        prompt.push_str(
            "\nCall unity_select_instance with the port number once the user has chosen.\n=== END INSTANCE SELECTION REQUIRED ===",
        );
        Ok(Some(prompt))
    }

    async fn auto_select_instance_locked(
        &self,
        agent_id: &str,
        cancel: Option<&CancellationToken>,
    ) -> Result<AutoSelect, ManoError> {
        if self.agents.selected_instance(agent_id).is_none()
            && self.agents.selection_required(agent_id)
        {
            return Ok(AutoSelect {
                auto_selected: false,
                instance: None,
                instances: Vec::new(),
                busy_instances: Vec::new(),
            });
        }
        let snapshot = discover(&self.bridge, cancel, true).await;
        if snapshot.instances.is_empty() {
            let default_port = self.config.editor_bridge_port;
            let host = self.config.editor_bridge_host.clone();
            let outcome = probe_instance(&self.bridge, &host, default_port, cancel).await;
            if let Some(info) = outcome.info {
                let mut instance = json!({
                    "port": default_port,
                    "projectName": info.get("projectName").and_then(Value::as_str).unwrap_or("Unity Editor"),
                    "projectPath": info.get("projectPath").and_then(Value::as_str).unwrap_or(""),
                    "unityVersion": info.get("unityVersion").and_then(Value::as_str).unwrap_or(""),
                    "isClone": info.get("isClone").and_then(Value::as_bool).unwrap_or(false),
                    "cloneIndex": info.get("cloneIndex").and_then(Value::as_i64).unwrap_or(-1),
                    "alive": true,
                    "source": "default"
                });
                if let Some(object) = instance.as_object_mut() {
                    for key in [
                        "isVirtualPlayer",
                        "mainProjectPath",
                        "virtualPlayerId",
                        "protocolVersion",
                        "pluginVersion",
                    ] {
                        if let Some(value) = info.get(key) {
                            object.insert(key.into(), value.clone());
                        }
                    }
                }
                self.agents.select(agent_id, Some(instance.clone()))?;
                self.agents.set_selection_required(agent_id, false);
                return Ok(AutoSelect {
                    auto_selected: true,
                    instance: Some(instance.clone()),
                    instances: vec![instance],
                    busy_instances: Vec::new(),
                });
            }
            self.agents.set_selection_required(agent_id, false);
            return Ok(AutoSelect {
                auto_selected: false,
                instance: None,
                instances: Vec::new(),
                busy_instances: Vec::new(),
            });
        }
        if snapshot.instances.len() == 1 && snapshot.busy_instances.is_empty() {
            let instance = snapshot.instances[0].clone();
            self.agents.select(agent_id, Some(instance.clone()))?;
            self.agents.set_selection_required(agent_id, false);
            return Ok(AutoSelect {
                auto_selected: true,
                instance: Some(instance.clone()),
                instances: vec![instance],
                busy_instances: Vec::new(),
            });
        }
        if self.agents.selected_instance(agent_id).is_none() {
            self.agents.set_selection_required(agent_id, true);
        }
        Ok(AutoSelect {
            auto_selected: false,
            instance: None,
            instances: snapshot.instances,
            busy_instances: snapshot.busy_instances,
        })
    }

    async fn validate_selected_instance_locked(
        &self,
        agent_id: &str,
        cancel: Option<&CancellationToken>,
    ) -> Result<Option<Value>, ManoError> {
        let Some(saved) = self.agents.selected_instance(agent_id) else {
            return Ok(None);
        };
        let Some(saved_port) = Self::instance_port(&saved) else {
            self.agents.select(agent_id, None)?;
            self.agents.set_selection_required(agent_id, true);
            return Ok(None);
        };
        let saved_path = saved
            .get("projectPath")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let host = self.config.editor_bridge_host.clone();
        let probe = probe_instance(&self.bridge, &host, saved_port, cancel).await;
        if let Some(info) = &probe.info {
            if same_project(info, &saved) {
                return Ok(Some(saved));
            }
            if info.get("projectPath").and_then(Value::as_str).is_some() {
                debug!(
                    port = saved_port,
                    "port swap detected while validating selected Unity instance"
                );
            }
        } else if probe.status == ProbeStatus::Unavailable {
            let registry = read_registry_file(&self.config.instance_registry_path);
            let registry_match = registry.iter().find(|entry| {
                Self::instance_port(entry) == Some(saved_port)
                    && entry.get("projectPath").and_then(Value::as_str) == Some(saved_path.as_str())
                    && !saved_path.is_empty()
            });
            if let Some(entry) = registry_match
                && !is_registry_entry_stale(
                    entry,
                    time::OffsetDateTime::now_utc(),
                    self.config.registry_staleness_timeout,
                )
            {
                return Ok(Some(saved));
            }
        }

        let instances = discover_instances(&self.bridge, cancel).await;
        if let Some(found) = instances
            .iter()
            .find(|instance| same_project(instance, &saved))
        {
            self.agents.select(agent_id, Some(found.clone()))?;
            self.agents.set_selection_required(agent_id, false);
            return Ok(Some(found.clone()));
        }

        let registry = read_registry_file(&self.config.instance_registry_path);
        if let Some(fallback) = registry.iter().find(|entry| {
            entry.get("projectPath").and_then(Value::as_str) == Some(saved_path.as_str())
                && !saved_path.is_empty()
                && Self::instance_port(entry).is_some()
        }) {
            let fallback_port = Self::instance_port(fallback).unwrap_or(0);
            let fallback_probe = probe_instance(&self.bridge, &host, fallback_port, cancel).await;
            let known_conflict = fallback_probe.status == ProbeStatus::Unrecognized
                || fallback_probe
                    .info
                    .as_ref()
                    .is_some_and(|info| !same_project(info, &saved));
            if !known_conflict
                && !is_registry_entry_stale(
                    fallback,
                    time::OffsetDateTime::now_utc(),
                    self.config.registry_staleness_timeout,
                )
            {
                let mut updated = saved.clone();
                if let Some(object) = updated.as_object_mut() {
                    object.insert("port".into(), json!(fallback_port));
                }
                self.agents.select(agent_id, Some(updated.clone()))?;
                return Ok(Some(updated));
            }
        }

        self.agents.select(agent_id, None)?;
        self.agents.set_selection_required(agent_id, true);
        Ok(None)
    }

    /// Select a verified editor by port or unique case-insensitive project name.
    pub(crate) async fn select_instance(
        &self,
        agent_id: &str,
        port: Option<u16>,
        project_name: Option<&str>,
        cancel: Option<&CancellationToken>,
    ) -> Result<Value, ManoError> {
        let Some(lock) = self.agents.operation_lock(agent_id) else {
            return Err(ManoError::Internal("missing agent operation lock".into()));
        };
        let _guard = lock.lock().await;
        let attempt = self
            .agents
            .begin_pending_selection(agent_id)
            .ok_or_else(|| ManoError::Internal("missing agent record for selection".into()))?;
        let result = self
            .select_instance_locked(agent_id, port, project_name, cancel)
            .await;
        self.agents.clear_pending_selection(agent_id, attempt);
        result
    }

    async fn select_instance_locked(
        &self,
        agent_id: &str,
        port: Option<u16>,
        project_name: Option<&str>,
        cancel: Option<&CancellationToken>,
    ) -> Result<Value, ManoError> {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(ManoError::Cancelled);
        }
        let instances = discover_instances(&self.bridge, cancel).await;
        let matched = if let Some(port) = port {
            instances
                .iter()
                .find(|instance| Self::instance_port(instance) == Some(port))
                .cloned()
        } else {
            let Some(name) = project_name else {
                return Ok(json!({
                    "success": false,
                    "error": "Provide port or projectName. Use unity_list_instances to see available instances."
                }));
            };
            let needle = name.to_lowercase();
            let matches: Vec<&Value> = instances
                .iter()
                .filter(|instance| {
                    instance
                        .get("projectName")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_lowercase()
                        == needle
                })
                .collect();
            if matches.is_empty() {
                let available = instances
                    .iter()
                    .filter_map(|instance| instance.get("projectName").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join(", ");
                return Ok(json!({
                    "success": false,
                    "error": format!(
                        "No running instance named \"{name}\". Available: {}.",
                        if available.is_empty() { "none".to_string() } else { available }
                    )
                }));
            }
            if matches.len() > 1 {
                let ports = matches
                    .iter()
                    .filter_map(|instance| Self::instance_port(instance))
                    .map(|port| port.to_string())
                    .collect::<Vec<_>>()
                    .join(", ");
                return Ok(json!({
                    "success": false,
                    "error": format!(
                        "{} instances named \"{name}\" (ports {ports}). Select by port instead.",
                        matches.len()
                    )
                }));
            }
            Some(matches[0].clone())
        };
        let Some(matched) = matched else {
            return Ok(json!({
                "success": false,
                "error": format!(
                    "No Unity instance found on port {}. Use unity_list_instances to see available instances.",
                    port.unwrap_or(0)
                )
            }));
        };
        let selected_port = Self::instance_port(&matched).unwrap_or(0);
        let host = self.config.editor_bridge_host.clone();
        let verified = probe_instance(&self.bridge, &host, selected_port, cancel).await;
        let identity_ok = verified
            .info
            .as_ref()
            .is_some_and(|info| same_project(info, &matched));
        if !identity_ok {
            return Ok(json!({
                "success": false,
                "error": format!(
                    "Unity instance on port {selected_port} ({}) is unavailable or its identity changed. Discover instances again before selecting it.",
                    matched.get("projectName").and_then(Value::as_str).unwrap_or("Unknown")
                )
            }));
        }
        self.agents.select(agent_id, Some(matched.clone()))?;
        self.agents.set_selection_required(agent_id, false);
        Ok(json!({
            "success": true,
            "message": format!(
                "Selected Unity instance: {} (port {selected_port})",
                matched.get("projectName").and_then(Value::as_str).unwrap_or("Unknown")
            ),
            "instance": matched
        }))
    }
}

pub(crate) fn clone_label(instance: &Value) -> String {
    let suffix = instance
        .get("cloneIndex")
        .and_then(Value::as_i64)
        .filter(|index| *index >= 0)
        .map(|index| format!(" #{index}"))
        .unwrap_or_default();
    format!("ParrelSync clone{suffix}")
}

fn clone_note(instance: &Value, include_clone_suffix: bool) -> String {
    if instance.get("isClone").and_then(Value::as_bool) != Some(true) {
        return String::new();
    }
    if include_clone_suffix {
        format!(" ({})", clone_label(instance))
    } else {
        format!(" [{}]", clone_label(instance))
    }
}
