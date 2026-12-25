//! Native Mano-specific MCP tools that are implemented so far. These are
//! additive to the pinned upstream surface; each one is backed by the project
//! catalog, the shared supervisor daemon, or recorded native evidence. Tool
//! names that are reserved but not implemented are deliberately not exposed.

use std::path::PathBuf;
use std::sync::Arc;

use mano_contracts::ManoError;
use mano_registry::{Registry, first_sentence, strip_schema_descriptions};
use mano_supervisor::{ProjectCatalog, ensure_daemon, try_connect};
use rmcp::model::Tool;
use serde_json::{Map, Value, json};

/// Reserved names that this build actually implements. Keep this in sync with
/// `exposed_tools` and with the MCP tool-list tests.
pub const IMPLEMENTED: &[&str] = &[
    "mano_project",
    "mano_worker",
    "mano_resources",
    "mano_daemon",
    "mano_capabilities",
    "mano_compile",
    "mano_preview_ui",
    "mano_preview_scene",
    "mano_preview_runtime",
    "mano_doctor",
    "mano_benchmark",
    "mano_view",
];

pub fn exposed_tools(compact: bool) -> Vec<Tool> {
    let Ok(manifest) = mano_registry::mano_tools() else {
        return Vec::new();
    };
    manifest
        .tools
        .into_iter()
        .filter(|spec| IMPLEMENTED.contains(&spec.name.as_str()))
        .map(|spec| {
            let (description, schema) = if compact {
                (
                    first_sentence(&spec.purpose),
                    strip_schema_descriptions(&spec.input_schema),
                )
            } else {
                (spec.purpose, spec.input_schema)
            };
            Tool::new(
                spec.name,
                description,
                Arc::new(schema.as_object().cloned().unwrap_or_default()),
            )
        })
        .collect()
}

fn error_value(error: &ManoError) -> Value {
    json!({
        "success": false,
        "code": error.code(),
        "error": error.message(),
    })
}

fn required_str<'a>(args: &'a Map<String, Value>, key: &str) -> Result<&'a str, ManoError> {
    args.get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| ManoError::InvalidInput(format!("missing required parameter: {key}")))
}

fn optional_str<'a>(args: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
}

fn optional_bool(args: &Map<String, Value>, key: &str) -> Option<bool> {
    args.get(key).and_then(Value::as_bool)
}

fn add_worker_target(params: &mut Map<String, Value>, args: &Map<String, Value>) {
    if let Some(mode) = optional_str(args, "mode") {
        params.insert("mode".into(), Value::String(mode.to_string()));
    }
    if let Some(policy) = optional_str(args, "policy") {
        params.insert("policy".into(), Value::String(policy.to_string()));
    }
    if let Some(wait) = optional_bool(args, "wait") {
        params.insert("wait".into(), Value::Bool(wait));
    }
}

async fn call_project(args: &Map<String, Value>) -> Result<Value, ManoError> {
    let action = required_str(args, "action")?;
    let mut catalog = ProjectCatalog::load_default().map_err(ManoError::from)?;
    match action {
        "add" => {
            let path = required_str(args, "path")?;
            let record = catalog.add(&PathBuf::from(path)).map_err(ManoError::from)?;
            Ok(json!({
                "success": true,
                "project": serde_json::to_value(record).unwrap_or(Value::Null),
            }))
        }
        "list" => {
            let projects = catalog.list();
            Ok(json!({
                "success": true,
                "count": projects.len(),
                "projects": serde_json::to_value(projects).unwrap_or(Value::Null),
            }))
        }
        "remove" => {
            let id = required_str(args, "id")?;
            let record = catalog.remove(id).map_err(ManoError::from)?;
            Ok(json!({
                "success": true,
                "removed": true,
                "project": serde_json::to_value(record).unwrap_or(Value::Null),
            }))
        }
        "refresh" => {
            let id = required_str(args, "id")?;
            let record = catalog.refresh(id).map_err(ManoError::from)?;
            Ok(json!({
                "success": true,
                "project": serde_json::to_value(record).unwrap_or(Value::Null),
            }))
        }
        other => Err(ManoError::InvalidInput(format!(
            "unknown mano_project action: {other}; use add, list, remove or refresh"
        ))),
    }
}

async fn call_worker(args: &Map<String, Value>) -> Result<Value, ManoError> {
    let action = required_str(args, "action")?;
    let project = required_str(args, "project")?.to_string();
    let mut client = ensure_daemon().await?;
    let mut params = Map::new();
    params.insert("project".into(), Value::String(project.clone()));
    match action {
        "start" | "switch" => {
            add_worker_target(&mut params, args);
            client.request_default("worker.ensure", Value::Object(params)).await
        }
        "restart" => {
            // Stop first so a mode change or stale generation is handled by the
            // supervisord lifecycle rather than by killing the process directly.
            let _ = client
                .request_default("worker.stop", json!({ "project": project }))
                .await?;
            let mut restart_params = Map::new();
            restart_params.insert("project".into(), Value::String(project));
            add_worker_target(&mut restart_params, args);
            client
                .request_default("worker.ensure", Value::Object(restart_params))
                .await
        }
        "stop" => {
            client
                .request_default("worker.stop", Value::Object(params))
                .await
        }
        "status" => {
            client
                .request_default("worker.status", Value::Object(params))
                .await
        }
        "drain" => Err(ManoError::InvalidInput(
            "worker drain is not implemented yet; stop refuses active leases and dirty scenes instead"
                .into(),
        )),
        other => Err(ManoError::InvalidInput(format!(
            "unknown mano_worker action: {other}; use start, stop, status, restart or switch"
        ))),
    }
}

async fn call_resources(args: &Map<String, Value>) -> Result<Value, ManoError> {
    let mut client = ensure_daemon().await?;
    match optional_str(args, "project") {
        Some(project) => {
            client
                .request_default("worker.status", json!({ "project": project }))
                .await
        }
        None => client.request_default("daemon.status", json!({})).await,
    }
}

async fn call_daemon(args: &Map<String, Value>) -> Result<Value, ManoError> {
    let action = required_str(args, "action")?;
    match action {
        "status" => match try_connect().await {
            Some(mut client) => client.request_default("daemon.status", json!({})).await,
            None => Ok(json!({ "success": true, "running": false })),
        },
        "start" => {
            let mut client = ensure_daemon().await?;
            client.request_default("daemon.status", json!({})).await
        }
        "stop" => match try_connect().await {
            Some(mut client) => {
                client
                    .request_default(
                        "daemon.shutdown",
                        json!({ "saveNamedScenes": false, "discardUnsaved": false }),
                    )
                    .await
            }
            None => Ok(json!({ "success": true, "running": false, "shutdown": true })),
        },
        "reload" => Err(ManoError::InvalidInput(
            "daemon reload is not implemented; use stop followed by start".into(),
        )),
        other => Err(ManoError::InvalidInput(format!(
            "unknown mano_daemon action: {other}; use status, start or stop"
        ))),
    }
}

async fn call_compile(args: &Map<String, Value>) -> Result<Value, ManoError> {
    let project = required_str(args, "project")?.to_string();
    if optional_str(args, "baseline").is_some() {
        return Err(ManoError::InvalidInput(
            "mano_compile baseline comparison is not implemented yet; omit baseline".into(),
        ));
    }
    let wait = optional_bool(args, "wait").unwrap_or(true);
    let wait_ms = if wait { 120_000u64 } else { 1_000u64 };
    let mut client = ensure_daemon().await?;
    client
        .request_default(
            "compile.wait",
            json!({ "project": project, "waitMs": wait_ms }),
        )
        .await
}

fn call_capabilities(args: &Map<String, Value>) -> Result<Value, ManoError> {
    let matrix: Value = serde_json::from_str(mano_registry::CAPABILITY_MATRIX_JSON)
        .map_err(|error| ManoError::Protocol(error.to_string()))?;
    let registry =
        Registry::load_builtin().map_err(|error| ManoError::Protocol(error.to_string()))?;
    let declared = mano_registry::mano_tools()
        .map(|manifest| manifest.tools.len())
        .unwrap_or(0);
    let blocked: Vec<Value> = matrix
        .get("entries")
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .filter(|entry| entry.get("status").and_then(Value::as_str) == Some("blocked"))
                .map(|entry| {
                    json!({
                        "id": entry.get("id").cloned().unwrap_or(Value::Null),
                        "surface": entry.get("surface").cloned().unwrap_or(Value::Null),
                        "blockedReason": entry.get("blockedReason").cloned().unwrap_or(Value::Null),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let mut result = json!({
        "success": true,
        "matrixSummary": matrix.get("summary").cloned().unwrap_or(Value::Null),
        "nativeEvidence": matrix.get("nativeEvidence").cloned().unwrap_or(Value::Null),
        "blocked": blocked,
        "toolCounts": {
            "upstreamDeclared": registry.len(),
            "upstreamExposedDirectly": registry.exposed_tools().count(),
            "manoDeclared": declared,
            "manoImplemented": IMPLEMENTED.len(),
            "manoReserved": declared.saturating_sub(IMPLEMENTED.len()),
        },
    });
    if let Some(project) = optional_str(args, "project") {
        result
            .as_object_mut()
            .map(|object| object.insert("project".into(), Value::String(project.to_string())));
    }
    Ok(result)
}

async fn run_self_json(args: Vec<String>) -> Result<Value, ManoError> {
    let executable = std::env::current_exe().map_err(|error| {
        ManoError::Internal(format!("cannot resolve current executable: {error}"))
    })?;
    let child_command = executable.clone();
    let child_args = args.clone();
    let output = tokio::task::spawn_blocking(move || {
        std::process::Command::new(&child_command)
            .args(&child_args)
            .output()
    })
    .await
    .map_err(|error| ManoError::Internal(format!("native helper task failed: {error}")))?
    .map_err(|error| ManoError::Internal(format!("cannot run native helper: {error}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let detail = if !stderr.trim().is_empty() {
            stderr.trim()
        } else {
            stdout.trim()
        };
        return Err(ManoError::Protocol(format!(
            "native helper `{}` failed ({}): {}",
            args.join(" "),
            output.status,
            detail.chars().take(800).collect::<String>()
        )));
    }
    if let Ok(value) = serde_json::from_slice::<Value>(&output.stdout) {
        return Ok(value);
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    for line in stdout.lines().rev() {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
            return Ok(value);
        }
    }
    Err(ManoError::Protocol(format!(
        "native helper `{}` returned no JSON payload",
        args.join(" ")
    )))
}

async fn call_doctor(_args: &Map<String, Value>) -> Result<Value, ManoError> {
    run_self_json(vec!["doctor".into(), "--json".into()]).await
}

fn optional_bench_u64(
    args: &Map<String, Value>,
    key: &str,
    minimum: u64,
    maximum: u64,
) -> Result<Option<u64>, ManoError> {
    let Some(value) = args.get(key) else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let Some(number) = value.as_u64() else {
        return Err(ManoError::InvalidInput(format!(
            "{key} must be an integer between {minimum} and {maximum}"
        )));
    };
    if number < minimum || number > maximum {
        return Err(ManoError::InvalidInput(format!(
            "{key} must be an integer between {minimum} and {maximum}"
        )));
    }
    Ok(Some(number))
}

async fn call_benchmark(args: &Map<String, Value>) -> Result<Value, ManoError> {
    let suite = optional_str(args, "suite").unwrap_or("all");
    if suite != "all" && suite != "mock" {
        return Err(ManoError::InvalidInput(
            "suite must be 'all' or 'mock'".into(),
        ));
    }
    let project = optional_str(args, "project");
    if suite == "mock" && project.is_some() {
        return Err(ManoError::InvalidInput(
            "suite 'mock' cannot be combined with project; omit project or use suite 'all'".into(),
        ));
    }
    let mut cli_args = vec!["bench".to_string(), "--json".to_string()];
    if let Some(project) = project {
        cli_args.push("--project".into());
        cli_args.push(project.to_string());
    }
    if let Some(rounds) = optional_bench_u64(args, "rounds", 1, 1_000)? {
        cli_args.push("--rounds".into());
        cli_args.push(rounds.to_string());
    }
    if let Some(samples) = optional_bench_u64(args, "samples", 1, 1_000)? {
        cli_args.push("--samples".into());
        cli_args.push(samples.to_string());
    }
    if let Some(warmup) = optional_bench_u64(args, "warmup", 0, 100)? {
        cli_args.push("--warmup".into());
        cli_args.push(warmup.to_string());
    }
    run_self_json(cli_args).await
}

async fn call_inner(name: &str, args: &Map<String, Value>) -> Result<Value, ManoError> {
    match name {
        "mano_project" => call_project(args).await,
        "mano_worker" => call_worker(args).await,
        "mano_resources" => call_resources(args).await,
        "mano_daemon" => call_daemon(args).await,
        "mano_capabilities" => call_capabilities(args),
        "mano_compile" => call_compile(args).await,
        "mano_doctor" => call_doctor(args).await,
        "mano_benchmark" => call_benchmark(args).await,
        other => Err(ManoError::InvalidInput(format!(
            "unknown or not-yet-implemented Mano tool: {other}"
        ))),
    }
}

/// Dispatch an implemented Mano tool and always return a JSON value suitable
/// for `ToolOutput::Value` (logical errors are marked by error fields).
pub async fn call(name: &str, args: Option<Map<String, Value>>) -> Value {
    let args = args.unwrap_or_default();
    match call_inner(name, &args).await {
        Ok(value) => {
            if value.is_object() && value.get("success").is_none() {
                let mut object = value.as_object().cloned().unwrap_or_default();
                object.insert("success".into(), Value::Bool(true));
                Value::Object(object)
            } else {
                value
            }
        }
        Err(error) => error_value(&error),
    }
}
