//! Interactive Unity Editor view handoff.
//!
//! The product baseline is a headless managed batch worker, which has no Game
//! or Simulator view. This module implements the explicit GUI opt-in used by
//! the `manou view open` command and the `mano_view` MCP tool: reuse a live
//! interactive Unity Editor for the project, or safely stop the idle batch
//! worker and launch the Editor GUI, then switch its PlayModeView between
//! `GameView` and `SimulatorView` through the Unity 2022.2+
//! `UnityEditor.PlayModeWindow` API (reflection, with a menu-item fallback for
//! older editors). It never force-stops a busy worker and never modifies scene
//! or asset data.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use mano_contracts::ManoError;
use mano_registry::Registry;
use mano_supervisor::catalog::read_unity_version;
use mano_supervisor::metrics::process_alive;
use mano_supervisor::paths::{editor_pattern, resolve_editor_executable, supervisor_dir};
use mano_supervisor::{ProjectCatalog, ProjectRecord, try_connect};
use mano_transport::{
    Config, focus_process_window, instance_matches_project, is_registry_entry_stale,
    read_registry_file, spawn_detached_process,
};
use rmcp::model::ContentBlock;
use serde_json::{Value, json};
use time::OffsetDateTime;
use tokio::time::sleep;
use uuid::Uuid;

use crate::executor::Runtime;
use crate::response::ToolResponse;

/// The two interactive Unity Editor views this command can select.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewTarget {
    Game,
    Simulator,
}

impl ViewTarget {
    pub fn parse(value: &str) -> Option<Self> {
        match value
            .trim()
            .to_ascii_lowercase()
            .replace([' ', '-', '_'], "")
            .as_str()
        {
            "game" | "gameview" => Some(Self::Game),
            "simulator" | "simulatorview" | "devicesimulator" | "devicesimulatorview" => {
                Some(Self::Simulator)
            }
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Game => "game",
            Self::Simulator => "simulator",
        }
    }

    /// Name used by `UnityEditor.PlayModeWindow.PlayModeViewTypes`.
    const fn play_mode_view_type(self) -> &'static str {
        match self {
            Self::Game => "GameView",
            Self::Simulator => "SimulatorView",
        }
    }

    /// Menu fallback for editors without the public `PlayModeWindow` API.
    const fn menu_path(self) -> &'static str {
        match self {
            Self::Game => "Window/General/Game",
            Self::Simulator => "Window/General/Device Simulator",
        }
    }
}

pub const DEFAULT_VIEW_TIMEOUT_MS: u64 = 300_000;
pub const MAX_VIEW_TIMEOUT_MS: u64 = 900_000;

/// Open (or reuse) the interactive Unity Editor for `project_name` and switch
/// its selected PlayModeView to `target`.
pub async fn open_view(
    project_name: &str,
    target: ViewTarget,
    timeout_ms: u64,
    focus: bool,
) -> Result<Value, ManoError> {
    if !(1_000..=MAX_VIEW_TIMEOUT_MS).contains(&timeout_ms) {
        return Err(ManoError::InvalidInput(format!(
            "timeoutMs must be between 1000 and {MAX_VIEW_TIMEOUT_MS}"
        )));
    }
    let project = ProjectCatalog::load_default()
        .map_err(ManoError::from)?
        .get(project_name)
        .cloned()
        .ok_or_else(|| {
            ManoError::InvalidInput(format!(
                "project \"{project_name}\" is not registered. Run `manou project add --path ...` first."
            ))
        })?;

    let registry =
        Arc::new(Registry::load_builtin().map_err(|error| ManoError::Protocol(error.to_string()))?);
    let runtime = Runtime::from_env(registry)?;
    let launch_path = clean_launch_path(&project.path);

    let live = runtime.discover_live_instances().await;
    let mut editor = pick_interactive_editor(&live, &project, &launch_path);
    let mut launched = false;
    let mut log_path: Option<PathBuf> = None;

    if editor.is_none() {
        let config = runtime.config();
        let starting = find_registry_editor(config, &project, &launch_path);
        if starting.is_some() {
            // An interactive editor already registered for this project (for
            // example it was opened by the user and is still compiling). Wait
            // for it instead of stopping the worker and opening a second one.
            let deadline = Instant::now() + Duration::from_millis(timeout_ms);
            editor = Some(
                wait_for_editor(&runtime, &project, &launch_path, deadline, None, None).await?,
            );
        } else {
            // Only a managed batch worker may currently own the project. Stop
            // it safely before opening the GUI; never force a busy worker.
            if let Some(mut client) = try_connect().await
                && let Err(error) = client
                    .request_default("worker.stop", json!({ "project": project.name }))
                    .await
            {
                return Err(match error {
                    ManoError::Busy(message) => ManoError::Busy(format!(
                        "cannot open the Unity Editor for \"{}\": the managed batch worker is busy and was not stopped safely: {message}",
                        project.name
                    )),
                    other => other,
                });
            }

            // The stop may have taken time; another editor could have appeared.
            let live = runtime.discover_live_instances().await;
            editor = pick_interactive_editor(&live, &project, &launch_path);

            if editor.is_none() {
                let version = project
                    .unity_version
                    .clone()
                    .or_else(|| read_unity_version(Path::new(&launch_path)).0)
                    .ok_or_else(|| {
                        ManoError::ModeOrPackageRequired(format!(
                            "project \"{}\" has no Unity version metadata (ProjectSettings/ProjectVersion.txt)",
                            project.name
                        ))
                    })?;
                let executable = resolve_editor_executable(&editor_pattern(), &version);
                if !executable.is_file() {
                    return Err(ManoError::ModeOrPackageRequired(format!(
                        "Unity {version} editor not found at {}. Install that editor or set MANO_UNITY_EDITOR_PATH (use {{version}} in the path).",
                        executable.display()
                    )));
                }

                let logs_dir = supervisor_dir().join("logs");
                std::fs::create_dir_all(&logs_dir).map_err(|error| {
                    ManoError::OperationFailed(format!(
                        "cannot create the editor log directory {}: {error}",
                        logs_dir.display()
                    ))
                })?;
                let log_file = logs_dir.join(format!(
                    "editor-{}-{}.log",
                    slug(&project.name),
                    &Uuid::new_v4().simple().to_string()[..12]
                ));

                let args: Vec<OsString> = vec![
                    OsString::from("-projectPath"),
                    OsString::from(&launch_path),
                    OsString::from("-logFile"),
                    log_file.as_os_str().to_os_string(),
                ];
                let started_pid = spawn_detached_process(&executable, &args).map_err(|error| {
                    ManoError::OperationFailed(format!(
                        "failed to start Unity Editor {}: {error}",
                        executable.display()
                    ))
                })?;
                let deadline = Instant::now() + Duration::from_millis(timeout_ms);
                let handle = wait_for_editor(
                    &runtime,
                    &project,
                    &launch_path,
                    deadline,
                    Some(started_pid),
                    Some(&log_file),
                )
                .await?;
                editor = Some(EditorHandle {
                    pid: handle.pid.or(Some(started_pid)),
                    ..handle
                });
                launched = true;
                log_path = Some(log_file);
            }
        }
    }

    let editor = editor.ok_or_else(|| {
        ManoError::Internal(format!(
            "no interactive Unity Editor was found or launched for \"{}\"",
            project.name
        ))
    })?;

    let result = switch_view(&runtime, editor.port, target)
        .await
        .map_err(|error| match error {
        ManoError::OperationFailed(message) => ManoError::OperationFailed(format!(
            "Unity Editor is running (pid {}, port {}) but switching to the {} view failed: {message}",
            editor.pid.map_or_else(|| "unknown".to_string(), |pid| pid.to_string()),
            editor.port,
            target.as_str()
        )),
        other => other,
    })?;

    let api_available = result
        .get("apiAvailable")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let view_type = result
        .get("viewType")
        .and_then(Value::as_str)
        .map(str::to_string);
    let verified = view_type.as_deref() == Some(target.play_mode_view_type());

    let mut focus_info = json!({
        "requested": focus,
        "focused": Value::Null,
    });
    if focus {
        match editor.pid {
            Some(pid) => match focus_process_window(pid) {
                Ok(()) => {
                    focus_info["focused"] = Value::Bool(true);
                }
                Err(error) => {
                    focus_info["focused"] = Value::Bool(false);
                    focus_info["warning"] = Value::String(error);
                }
            },
            None => {
                focus_info["focused"] = Value::Bool(false);
                focus_info["warning"] =
                    Value::String("the Unity Editor process id was not reported".into());
            }
        }
    }

    Ok(json!({
        "success": true,
        "project": project.name,
        "view": target.as_str(),
        "viewType": view_type,
        "verified": verified,
        "editor": {
            "port": editor.port,
            "pid": editor.pid,
            "launched": launched,
            "reused": !launched,
            "logPath": log_path.map(|path| path.display().to_string()),
            "processId": editor.pid,
        },
        "focus": focus_info,
        "playModeWindowApi": api_available,
        "menuFallback": result.get("menuExecuted").cloned().unwrap_or(Value::Null),
        "switchMethod": result.get("switchMethod").cloned().unwrap_or(Value::Null),
        "note": "Unity Editor GUI remains open after this command. The managed batch worker was left stopped; close the Editor normally when finished.",
    }))
}

#[derive(Debug, Clone)]
struct EditorHandle {
    port: u16,
    pid: Option<u32>,
}

fn pick_interactive_editor(
    instances: &[Value],
    project: &ProjectRecord,
    project_path: &str,
) -> Option<EditorHandle> {
    let mut matching: Vec<&Value> = instances
        .iter()
        .filter(|instance| instance.get("managed").and_then(Value::as_bool) != Some(true))
        .filter(|instance| instance_matches_project(instance, &project.name, Some(project_path)))
        .collect();
    if matching.is_empty() {
        return None;
    }
    matching.sort_by_key(|instance| instance.get("isClone").and_then(Value::as_bool) == Some(true));
    let instance = matching[0];
    let port = instance
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|port| u16::try_from(port).ok())?;
    let pid = instance
        .get("processId")
        .and_then(Value::as_u64)
        .and_then(|pid| u32::try_from(pid).ok());
    Some(EditorHandle { port, pid })
}

fn find_registry_editor(
    config: &Config,
    project: &ProjectRecord,
    project_path: &str,
) -> Option<Value> {
    let now = OffsetDateTime::now_utc();
    let entries = read_registry_file(&config.instance_registry_path);
    entries
        .into_iter()
        .filter(|entry| entry.get("managed").and_then(Value::as_bool) != Some(true))
        .filter(|entry| {
            entry
                .get("port")
                .and_then(Value::as_u64)
                .and_then(|port| u16::try_from(port).ok())
                .is_some()
        })
        .filter(|entry| instance_matches_project(entry, &project.name, Some(project_path)))
        .filter(|entry| {
            // A crashed editor can leave a fresh registry entry behind. Do
            // not wait for a process that is already gone.
            match entry
                .get("processId")
                .and_then(Value::as_u64)
                .and_then(|pid| u32::try_from(pid).ok())
            {
                Some(pid) => process_alive(pid),
                None => true,
            }
        })
        .filter(|entry| !is_registry_entry_stale(entry, now, config.registry_staleness_timeout))
        .min_by_key(|entry| entry.get("isClone").and_then(Value::as_bool) == Some(true))
}

async fn wait_for_editor(
    runtime: &Runtime,
    project: &ProjectRecord,
    launch_path: &str,
    deadline: Instant,
    process_id: Option<u32>,
    log_path: Option<&Path>,
) -> Result<EditorHandle, ManoError> {
    loop {
        if let Some(pid) = process_id
            && !process_alive(pid)
        {
            let tail = log_path
                .map(|path| read_log_tail(path, 24))
                .unwrap_or_default();
            let mut message = format!(
                "Unity Editor for \"{}\" exited during startup (process {pid} is no longer running).",
                project.name
            );
            if let Some(path) = log_path {
                message.push_str(&format!(" Log: {}", path.display()));
            }
            if !tail.is_empty() {
                message.push_str(&format!(". Log tail:\n{tail}"));
            }
            return Err(ManoError::OperationFailed(message));
        }

        let live = runtime.discover_live_instances().await;
        if let Some(editor) = pick_interactive_editor(&live, project, launch_path) {
            return Ok(editor);
        }

        if Instant::now() >= deadline {
            let mut message = format!(
                "Unity Editor for \"{}\" did not become ready for bridge requests within the wait budget. It may still be starting, importing, compiling or showing a dialog.",
                project.name
            );
            if let Some(path) = log_path {
                message.push_str(&format!(" Log: {}", path.display()));
                let tail = read_log_tail(path, 16);
                if !tail.is_empty() {
                    message.push_str(&format!(". Log tail:\n{tail}"));
                }
            }
            return Err(ManoError::Timeout(message));
        }
        sleep(Duration::from_secs(1)).await;
    }
}

/// Ask the plugin's native `editor/set-play-mode-view` route first. Returns
/// `None` when the running plugin predates that route (or the response is not
/// a recognizable view result), so callers can use the execute-code fallback.
async fn switch_view_native(runtime: &Runtime, port: u16, target: ViewTarget) -> Option<Value> {
    let mut arguments = serde_json::Map::new();
    arguments.insert(
        "view".into(),
        Value::String(target.play_mode_view_type().to_string()),
    );
    let mut meta = serde_json::Map::new();
    meta.insert("port".into(), Value::from(port));
    let response = runtime
        .call_tool("mano_view_set", Some(arguments), Some(meta), None)
        .await;
    let payload = response_json(&response)?;
    if crate::response::is_unknown_route_result(&payload) {
        return None;
    }
    let data = payload.get("data").cloned().unwrap_or(payload);
    if crate::response::is_unknown_route_result(&data) || data.get("target").is_none() {
        return None;
    }
    Some(data)
}

fn validate_switch_result(result: Value, method: &str) -> Result<Value, ManoError> {
    if result.get("success").and_then(Value::as_bool) != Some(true) {
        let error = result
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Unity did not switch to the requested view");
        return Err(ManoError::OperationFailed(error.to_string()));
    }
    let mut result = result;
    if let Some(object) = result.as_object_mut() {
        object.insert("switchMethod".into(), Value::String(method.to_string()));
    }
    Ok(result)
}

/// Switch the view with the native plugin route when the installed plugin
/// supports it, otherwise with the execute-code snippet used for plugin 2.42.0.
/// Returns the switch result containing `viewType`, `success` and method.
async fn switch_view(runtime: &Runtime, port: u16, target: ViewTarget) -> Result<Value, ManoError> {
    if let Some(result) = switch_view_native(runtime, port, target).await {
        return validate_switch_result(result, "editor/set-play-mode-view");
    }
    let code = view_switch_snippet(target);
    let mut arguments = serde_json::Map::new();
    arguments.insert("code".into(), Value::String(code));
    let mut meta = serde_json::Map::new();
    meta.insert("port".into(), Value::from(port));
    let response = runtime
        .call_tool("unity_execute_code", Some(arguments), Some(meta), None)
        .await;
    if response.is_error {
        return Err(ManoError::OperationFailed(format!(
            "unity_execute_code reported an error: {}",
            response_text(&response)
        )));
    }
    let payload = response_json(&response).ok_or_else(|| {
        ManoError::Protocol(format!(
            "unity_execute_code returned no JSON payload: {}",
            response_text(&response)
        ))
    })?;
    let data = payload.get("data").unwrap_or(&payload);
    if let Some(error) = data
        .get("error")
        .and_then(Value::as_str)
        .filter(|error| !error.is_empty())
    {
        let details = data
            .get("errors")
            .and_then(Value::as_array)
            .map(|errors| {
                errors
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(" | ")
            })
            .unwrap_or_default();
        let mut message = error.to_string();
        if !details.is_empty() {
            message.push_str(": ");
            message.push_str(&details);
        }
        return Err(ManoError::OperationFailed(message));
    }
    let result = data.get("result").cloned().ok_or_else(|| {
        ManoError::Protocol(format!(
            "unity_execute_code returned no result object: {}",
            payload
        ))
    })?;
    validate_switch_result(result, "unity_execute_code")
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

fn response_json(response: &ToolResponse) -> Option<Value> {
    for block in &response.content {
        if let ContentBlock::Text(text) = block
            && let Ok(parsed) = serde_json::from_str::<Value>(&text.text)
            && parsed.is_object()
        {
            return Some(parsed);
        }
    }
    None
}

fn clean_launch_path(path: &str) -> String {
    let trimmed = path.strip_prefix(r"\\?\").unwrap_or(path);
    trimmed.to_string()
}

fn slug(value: &str) -> String {
    let slug: String = value
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '-' | '_') {
                character.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .take(48)
        .collect();
    if slug.is_empty() {
        "project".into()
    } else {
        slug
    }
}

fn read_log_tail(path: &Path, lines: usize) -> String {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(_) => return String::new(),
    };
    let text = String::from_utf8_lossy(&bytes);
    let mut tail: Vec<&str> = text.lines().rev().take(lines).collect();
    tail.reverse();
    let mut joined = tail.join("\n");
    if joined.chars().count() > 2_000 {
        joined = joined
            .chars()
            .rev()
            .take(2_000)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
    }
    joined
}

fn view_switch_snippet(target: ViewTarget) -> String {
    const TEMPLATE: &str = r#"
var target = "__TARGET__";
var menuPath = "__MENU__";
var result = new Dictionary<string, object>();
result["success"] = false;
result["target"] = target;
var t = Type.GetType("UnityEditor.PlayModeWindow, UnityEditor");
System.Reflection.MethodInfo get = null;
System.Reflection.MethodInfo set = null;
Type enumType = null;
if (t != null) {
    var flags = System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Static;
    get = t.GetMethod("GetViewType", flags);
    set = t.GetMethod("SetViewType", flags);
    enumType = t.GetNestedType("PlayModeViewTypes");
}
var api = get != null && set != null && enumType != null;
result["apiAvailable"] = api;
if (api) {
    try { result["before"] = get.Invoke(null, null).ToString(); } catch (Exception error) { result["beforeError"] = error.Message; }
    try {
        var desired = Enum.Parse(enumType, target);
        set.Invoke(null, new object[] { desired });
        result["apiInvoked"] = true;
    } catch (Exception error) { result["apiError"] = error.Message; }
    try {
        var reached = get.Invoke(null, null).ToString();
        result["viewType"] = reached;
        if (reached == target) {
            result["success"] = true;
            return result;
        }
    } catch (Exception error) { result["afterApiError"] = error.Message; }
}
try {
    result["menuExecuted"] = EditorApplication.ExecuteMenuItem(menuPath);
} catch (Exception error) { result["menuError"] = error.Message; }
if (api) {
    try {
        var finalType = get.Invoke(null, null).ToString();
        result["viewType"] = finalType;
        if (finalType == target) result["success"] = true;
    } catch (Exception error) { result["viewTypeError"] = error.Message; }
    if (!(bool)result["success"]) {
        result["error"] = "Unity did not switch to " + target + "; API and menu fallback (" + menuPath + ") were tried.";
    }
} else {
    object menuValue;
    var menuOk = result.TryGetValue("menuExecuted", out menuValue) && menuValue is bool && (bool)menuValue;
    result["success"] = menuOk;
    result["unverified"] = true;
    if (!menuOk) {
        result["error"] = "PlayModeWindow API is unavailable in this Unity version and the menu fallback (" + menuPath + ") returned false.";
    }
}
return result;
"#;
    TEMPLATE
        .replace("__TARGET__", target.play_mode_view_type())
        .replace("__MENU__", target.menu_path())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_view_aliases() {
        assert_eq!(ViewTarget::parse("game"), Some(ViewTarget::Game));
        assert_eq!(ViewTarget::parse("GameView"), Some(ViewTarget::Game));
        assert_eq!(
            ViewTarget::parse(" simulator "),
            Some(ViewTarget::Simulator)
        );
        assert_eq!(
            ViewTarget::parse("SimulatorView"),
            Some(ViewTarget::Simulator)
        );
        assert_eq!(ViewTarget::parse("scene"), None);
        assert_eq!(ViewTarget::parse(""), None);
    }

    #[test]
    fn snippet_uses_public_api_with_menu_fallback() {
        let game = view_switch_snippet(ViewTarget::Game);
        assert!(game.contains("UnityEditor.PlayModeWindow, UnityEditor"));
        assert!(game.contains("\"GameView\""));
        assert!(game.contains("Window/General/Game"));
        assert!(game.contains("PlayModeViewTypes"));
        let simulator = view_switch_snippet(ViewTarget::Simulator);
        assert!(simulator.contains("\"SimulatorView\""));
        assert!(simulator.contains("Window/General/Device Simulator"));
    }

    #[test]
    fn slug_is_filesystem_safe() {
        assert_eq!(slug("Monster Delicious!"), "monster-delicious-");
        assert_eq!(slug(""), "project");
    }

    #[test]
    fn validates_switch_result_and_records_method() {
        let ok = validate_switch_result(
            json!({ "success": true, "viewType": "GameView" }),
            "editor/set-play-mode-view",
        )
        .expect("success result should validate");
        assert_eq!(ok["switchMethod"], "editor/set-play-mode-view");
        let error = validate_switch_result(
            json!({ "success": false, "error": "simulator unavailable" }),
            "unity_execute_code",
        )
        .expect_err("failed result should be an error");
        assert!(error.message().contains("simulator unavailable"));
    }
}
