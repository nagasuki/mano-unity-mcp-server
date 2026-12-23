use std::time::{Duration, Instant};

use futures_util::future::join_all;
use mano_contracts::ManoError;
use mano_registry::ToolSpec;
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use crate::executor::{BridgeCtx, Runtime};
use crate::response::{
    ToolOutput, image_result_blocks, is_unknown_route_result, looks_like_error_object,
    shape_console_log_result,
};

pub(crate) async fn dispatch_editor_tool(
    runtime: &Runtime,
    spec: &ToolSpec,
    args: &Map<String, Value>,
    ctx: &BridgeCtx<'_>,
) -> Result<ToolOutput, ManoError> {
    let name = spec.name.as_str();
    match name {
        "unity_component_set_property" => {
            let mut params = args.clone();
            coerce_component_value(&mut params);
            let value = call(
                runtime,
                ctx,
                "component/set-property",
                Value::Object(params),
            )
            .await;
            return Ok(ToolOutput::Value(value));
        }
        "unity_component_batch_wire" => {
            return Ok(dispatch_batch_wire(runtime, ctx, args).await);
        }
        "unity_console_log" => {
            let mut params = args.clone();
            let include = params
                .remove("includeStackTrace")
                .and_then(|value| value.as_str().map(str::to_string));
            let max_frames = params
                .remove("maxStackFrames")
                .and_then(|value| positive_integer(&value));
            let result = call(runtime, ctx, "console/log", Value::Object(params)).await;
            let shaped = shape_console_log_result(&result, include.as_deref(), max_frames);
            return Ok(ToolOutput::Value(shaped));
        }
        "unity_play_mode" => {
            return Ok(dispatch_play_mode(runtime, ctx, args).await);
        }
        "unity_build" => {
            return dispatch_build(runtime, ctx, args).await;
        }
        "unity_graphics_asset_preview" => {
            let value = call(
                runtime,
                ctx,
                "graphics/asset-preview",
                Value::Object(args.clone()),
            )
            .await;
            return Ok(image_result_blocks(
                &value,
                "Asset preview returned no image data",
                runtime.config.pretty_json,
            ));
        }
        "unity_graphics_scene_capture" => {
            let value = call(
                runtime,
                ctx,
                "graphics/scene-capture",
                Value::Object(args.clone()),
            )
            .await;
            return Ok(image_result_blocks(
                &value,
                "Scene capture returned no image data",
                runtime.config.pretty_json,
            ));
        }
        "mano_preview_ui" => {
            let value = call(runtime, ctx, "preview/ui", Value::Object(args.clone())).await;
            return Ok(image_result_blocks(
                &value,
                "UI preview returned no image data",
                runtime.config.pretty_json,
            ));
        }
        "mano_preview_ui_toolkit" => {
            let value = call(runtime, ctx, "preview/uitk", Value::Object(args.clone())).await;
            return Ok(image_result_blocks(
                &value,
                "UI Toolkit preview returned no image data",
                runtime.config.pretty_json,
            ));
        }
        "unity_graphics_game_capture" => {
            let value = call(
                runtime,
                ctx,
                "graphics/game-capture",
                Value::Object(args.clone()),
            )
            .await;
            return Ok(image_result_blocks(
                &value,
                "Game capture returned no image data",
                runtime.config.pretty_json,
            ));
        }
        "unity_graphics_prefab_render" => {
            let value = call(
                runtime,
                ctx,
                "graphics/prefab-render",
                Value::Object(args.clone()),
            )
            .await;
            return Ok(image_result_blocks(
                &value,
                "Prefab render returned no image data",
                runtime.config.pretty_json,
            ));
        }
        "unity_graphics_material_info" => {
            let value = call(
                runtime,
                ctx,
                "graphics/material-info",
                Value::Object(args.clone()),
            )
            .await;
            let has_image = has_base64_image(&value);
            return Ok(if has_image {
                image_result_blocks(
                    &value,
                    "Material preview returned no image data",
                    runtime.config.pretty_json,
                )
            } else {
                ToolOutput::Value(value)
            });
        }
        "unity_graphics_texture_info" => {
            let value = call(
                runtime,
                ctx,
                "graphics/texture-info",
                Value::Object(args.clone()),
            )
            .await;
            let has_image = has_base64_image(&value);
            return Ok(if has_image {
                image_result_blocks(
                    &value,
                    "Texture preview returned no image data",
                    runtime.config.pretty_json,
                )
            } else {
                ToolOutput::Value(value)
            });
        }
        "unity_testing_run_tests" => {
            return dispatch_testing_run_tests(runtime, ctx, args).await;
        }
        "unity_testing_get_job" => {
            return dispatch_testing_get_job(runtime, ctx, args).await;
        }
        "unity_terrain_get_steepness" => {
            return dispatch_terrain_steepness(runtime, ctx, args).await;
        }
        "unity_queue_ticket_status" => {
            let ticket_id = args.get("ticketId").cloned().unwrap_or(Value::Null);
            let value = runtime
                .bridge
                .ticket_status(ctx.bridge_url, &ticket_id, ctx.agent_id, ctx.cancel)
                .await;
            return Ok(ToolOutput::Value(value));
        }
        _ => {}
    }

    let route = spec
        .route
        .as_deref()
        .ok_or_else(|| ManoError::Internal(format!("no route registered for {}", spec.name)))?;
    let request = match prepare_route_params(route, args) {
        Ok(request) => request,
        Err(refusal) => return Ok(ToolOutput::Value(refusal)),
    };
    let value = call(runtime, ctx, route, request).await;
    Ok(ToolOutput::Value(value))
}

async fn call(runtime: &Runtime, ctx: &BridgeCtx<'_>, route: &str, params: Value) -> Value {
    runtime
        .bridge
        .send_command(ctx.bridge_url, route, &params, ctx.agent_id, ctx.cancel)
        .await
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

fn has_base64_image(result: &Value) -> bool {
    result
        .get("data")
        .and_then(|data| data.get("base64"))
        .is_some_and(Value::is_string)
        || result.get("base64").is_some_and(Value::is_string)
}

fn positive_integer(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    if number.fract() == 0.0 && number > 0.0 && number <= i64::MAX as f64 {
        Some(number as i64)
    } else {
        None
    }
}

fn coerce_component_value(params: &mut Map<String, Value>) {
    let Some(Value::String(raw)) = params.get("value").cloned() else {
        return;
    };
    let trimmed = raw.trim();
    let numeric = is_numeric_string(trimmed);
    let replacement = if numeric {
        if let Ok(integer) = trimmed.parse::<i64>() {
            json!(integer)
        } else if let Ok(float) = trimmed.parse::<f64>() {
            if !float.is_finite() {
                Value::Null
            } else if float.fract() == 0.0 && float >= i64::MIN as f64 && float <= i64::MAX as f64 {
                json!(float as i64)
            } else {
                json!(float)
            }
        } else {
            Value::Null
        }
    } else if trimmed.eq_ignore_ascii_case("true") {
        Value::Bool(true)
    } else if trimmed.eq_ignore_ascii_case("false") {
        Value::Bool(false)
    } else {
        return;
    };
    params.insert("value".into(), replacement);
}

fn is_numeric_string(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut index = 0;
    if bytes.get(index) == Some(&b'-') {
        index += 1;
    }
    let digits_start = index;
    while bytes.get(index).is_some_and(u8::is_ascii_digit) {
        index += 1;
    }
    if index == digits_start {
        return false;
    }
    if bytes.get(index) == Some(&b'.') {
        index += 1;
        let fraction_start = index;
        while bytes.get(index).is_some_and(u8::is_ascii_digit) {
            index += 1;
        }
        if index == fraction_start {
            return false;
        }
    }
    index == bytes.len()
}

async fn dispatch_batch_wire(
    runtime: &Runtime,
    ctx: &BridgeCtx<'_>,
    args: &Map<String, Value>,
) -> ToolOutput {
    let result = call(
        runtime,
        ctx,
        "component/batch-wire",
        Value::Object(args.clone()),
    )
    .await;
    if !is_unknown_route_result(&result) {
        return ToolOutput::Value(result);
    }
    eprintln!("[MCP] Plugin lacks component/batch-wire - degrading to single set-reference calls");
    let entries = args
        .get("references")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let futures = entries.iter().map(|entry| {
        runtime.bridge.send_command(
            ctx.bridge_url,
            "component/set-reference",
            entry,
            ctx.agent_id,
            ctx.cancel,
        )
    });
    let results = join_all(futures).await;
    let is_ok = |result: &Value| {
        result.get("success").and_then(Value::as_bool) != Some(false)
            && !looks_like_error_object(result.get("data").unwrap_or(&Value::Null))
    };
    let failed = results.iter().filter(|result| !is_ok(result)).count();
    let all_ok = failed == 0;
    ToolOutput::Value(json!({
        "success": all_ok,
        "degraded": "batch-wire unavailable on this plugin version; executed as single set-reference calls",
        "failedCount": failed,
        "results": results,
    }))
}

async fn dispatch_play_mode(
    runtime: &Runtime,
    ctx: &BridgeCtx<'_>,
    args: &Map<String, Value>,
) -> ToolOutput {
    let action = args.get("action").cloned();
    let request = match &action {
        Some(action) => json!({ "action": action }),
        None => json!({}),
    };
    let result = call(runtime, ctx, "editor/play-mode", request).await;
    let action_text = action.as_ref().and_then(Value::as_str).unwrap_or("");
    let error_text = result.get("error").and_then(Value::as_str).unwrap_or("");
    let needs_verification = matches!(action_text, "play" | "stop")
        && result.get("success").and_then(Value::as_bool) == Some(false)
        && (result.get("outcomeUnknown").and_then(Value::as_bool) == Some(true)
            || error_text.to_lowercase().contains("http 404")
            || error_text.to_lowercase().contains("not found or expired"));
    if needs_verification {
        let state = call(runtime, ctx, "editor/state", json!({})).await;
        let state = state.get("data").cloned().unwrap_or(state);
        let is_playing = state.get("isPlaying").and_then(Value::as_bool);
        let is_paused = state.get("isPaused").and_then(Value::as_bool);
        let confirmed = (action_text == "play" && is_playing == Some(true))
            || (action_text == "stop" && is_playing == Some(false));
        if confirmed {
            let mut data = Map::new();
            data.insert("action".into(), Value::String(action_text.to_string()));
            if let Some(value) = is_playing {
                data.insert("isPlaying".into(), Value::Bool(value));
            }
            if let Some(value) = is_paused {
                data.insert("isPaused".into(), Value::Bool(value));
            }
            data.insert("verifiedViaEditorState".into(), Value::Bool(true));
            data.insert(
                "note".into(),
                Value::String(
                    "The command result was unavailable; the editor state confirms the requested Play Mode state."
                        .to_string(),
                ),
            );
            return ToolOutput::Value(json!({ "success": true, "data": Value::Object(data) }));
        }
    }
    ToolOutput::Value(result)
}

async fn dispatch_build(
    runtime: &Runtime,
    ctx: &BridgeCtx<'_>,
    args: &Map<String, Value>,
) -> Result<ToolOutput, ManoError> {
    if args.contains_key("managedCodeVariant") {
        let info = runtime
            .bridge
            .queue_info(ctx.bridge_url, ctx.agent_id, ctx.cancel)
            .await;
        if info.get("success").and_then(Value::as_bool) != Some(true) {
            return Ok(ToolOutput::Value(info));
        }
        let protocol = info
            .get("data")
            .and_then(|data| data.get("protocolVersion"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        if protocol < 3 {
            return Ok(ToolOutput::Value(json!({
                "success": false,
                "error": "managedCodeVariant requires a plugin supporting protocol 3 or newer. Update the plugin before building with this option."
            })));
        }
    }
    let value = call(runtime, ctx, "build/start", Value::Object(args.clone())).await;
    Ok(ToolOutput::Value(value))
}

async fn dispatch_testing_run_tests(
    runtime: &Runtime,
    ctx: &BridgeCtx<'_>,
    args: &Map<String, Value>,
) -> Result<ToolOutput, ManoError> {
    let filter = args.get("filter");
    if let Some(filter) = filter
        && !filter.is_null()
        && !filter.is_string()
    {
        return Ok(ToolOutput::Value(json!({
            "error": "filter must be a string of comma-separated groupNames patterns.",
            "code": "invalid_test_filter",
        })));
    }
    let mut request = args.clone();
    request.remove("filter");
    let patterns: Vec<String> = filter
        .and_then(Value::as_str)
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(str::to_string)
        .collect();
    if !patterns.is_empty() {
        let mut group_names: Vec<Value> = request
            .get("groupNames")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for pattern in patterns {
            let value = Value::String(pattern);
            if !group_names.contains(&value) {
                group_names.push(value);
            }
        }
        request.insert("groupNames".into(), Value::Array(group_names));
    }
    let result = call(runtime, ctx, "testing/run-tests", Value::Object(request)).await;
    let started = result
        .get("data")
        .cloned()
        .unwrap_or_else(|| result.clone());
    let running = started.get("jobId").is_some_and(js_truthy)
        && started.get("status").and_then(Value::as_str) == Some("running");
    if running {
        sleep_cancel(Duration::from_secs(2), ctx.cancel).await?;
        let job_id = started.get("jobId").cloned().unwrap_or(Value::Null);
        let job = call(runtime, ctx, "testing/get-job", json!({ "jobId": job_id })).await;
        let failure = job.get("queueTransportError").and_then(Value::as_bool) == Some(true)
            || job.get("outcomeUnknown").and_then(Value::as_bool) == Some(true)
            || looks_like_error_object(&job)
            || job.get("data").is_some_and(looks_like_error_object);
        if failure {
            let mut merged = result.as_object().cloned().unwrap_or_default();
            let follow_up = match job.get("error") {
                Some(value) if !value.is_null() => value.clone(),
                _ => match job.get("data").and_then(|data| data.get("error")) {
                    Some(value) if !value.is_null() => value.clone(),
                    _ => Value::String("Test-job read failed".into()),
                },
            };
            merged.insert("followUpError".into(), follow_up);
            return Ok(ToolOutput::Value(Value::Object(merged)));
        }
        return Ok(ToolOutput::Value(job));
    }
    Ok(ToolOutput::Value(result))
}

async fn dispatch_testing_get_job(
    runtime: &Runtime,
    ctx: &BridgeCtx<'_>,
    args: &Map<String, Value>,
) -> Result<ToolOutput, ManoError> {
    let paged = args.contains_key("resultOffset") || args.contains_key("resultLimit");
    let wait_timeout = args
        .get("waitTimeout")
        .and_then(Value::as_f64)
        .filter(|value| *value > 0.0);

    let format_job = |result: Value| -> Result<ToolOutput, ManoError> {
        let job = result
            .get("data")
            .cloned()
            .unwrap_or_else(|| result.clone());
        let job_id_truthy = job.get("jobId").is_some_and(js_truthy);
        let has_result_page = job.get("resultPage").is_some_and(js_truthy);
        if paged && job_id_truthy && !has_result_page {
            let mut error = Map::new();
            error.insert(
                "error".into(),
                Value::String(
                    "This Unity plugin does not support test-result pagination. Update the plugin, or omit resultOffset and resultLimit for the legacy response."
                        .into(),
                ),
            );
            error.insert(
                "code".into(),
                Value::String("test_result_pagination_unsupported".into()),
            );
            if let Some(job_id) = job.get("jobId") {
                error.insert("jobId".into(), job_id.clone());
            }
            if let Some(status) = job.get("status") {
                error.insert("status".into(), status.clone());
            }
            return Ok(ToolOutput::Value(Value::Object(error)));
        }
        Ok(ToolOutput::Value(result))
    };

    if let Some(wait_timeout) = wait_timeout {
        let terminal = |result: &Value| -> bool {
            let job = result.get("data").unwrap_or(result);
            let status = job
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_lowercase();
            matches!(
                status.as_str(),
                "succeeded"
                    | "failed"
                    | "error"
                    | "cancelled"
                    | "canceled"
                    | "completed"
                    | "timedout"
            )
        };
        let failure = |result: &Value| -> bool {
            looks_like_error_object(result)
                || looks_like_error_object(result.get("data").unwrap_or(result))
        };

        let first = call(runtime, ctx, "testing/get-job", Value::Object(args.clone())).await;
        let first_job = first.get("data").cloned().unwrap_or_else(|| first.clone());
        let first_pagination_unsupported = paged
            && first_job.get("jobId").is_some_and(js_truthy)
            && !first_job.get("resultPage").is_some_and(js_truthy);
        if terminal(&first) || failure(&first) || first_pagination_unsupported {
            return format_job(first);
        }
        let job_id = args
            .get("jobId")
            .filter(|value| !value.is_null())
            .or_else(|| first_job.get("jobId"))
            .cloned();

        let mut status_request = Map::new();
        if let Some(job_id) = &job_id {
            status_request.insert("jobId".into(), job_id.clone());
        }
        status_request.insert("includeDetails".into(), Value::Bool(false));
        status_request.insert("includeFailedOnly".into(), Value::Bool(false));

        sleep_cancel(Duration::from_secs(2), ctx.cancel).await?;
        let deadline = Instant::now() + Duration::from_secs_f64(wait_timeout);
        while Instant::now() < deadline {
            let status = call(
                runtime,
                ctx,
                "testing/get-job",
                Value::Object(status_request.clone()),
            )
            .await;
            let transient = status.get("queueTransportError").and_then(Value::as_bool)
                == Some(true)
                || status.get("outcomeUnknown").and_then(Value::as_bool) == Some(true);
            if !transient && failure(&status) {
                return Ok(ToolOutput::Value(status));
            }
            if !transient && terminal(&status) {
                break;
            }
            sleep_cancel(Duration::from_secs(2), ctx.cancel).await?;
        }
        let mut final_request = args.clone();
        if let Some(job_id) = job_id {
            final_request.insert("jobId".into(), job_id);
        }
        let final_result = call(
            runtime,
            ctx,
            "testing/get-job",
            Value::Object(final_request),
        )
        .await;
        return format_job(final_result);
    }

    let result = call(runtime, ctx, "testing/get-job", Value::Object(args.clone())).await;
    format_job(result)
}

async fn dispatch_terrain_steepness(
    runtime: &Runtime,
    ctx: &BridgeCtx<'_>,
    args: &Map<String, Value>,
) -> Result<ToolOutput, ManoError> {
    let request = args.clone();
    if request.contains_key("x")
        || request.contains_key("z")
        || (!request.contains_key("worldX") && !request.contains_key("worldZ"))
    {
        let value = call(
            runtime,
            ctx,
            "terrain/get-steepness",
            Value::Object(request),
        )
        .await;
        return Ok(ToolOutput::Value(value));
    }
    let mut selector = Map::new();
    for key in ["name", "instanceId"] {
        if let Some(value) = request.get(key) {
            selector.insert(key.into(), value.clone());
        }
    }
    let info = call(runtime, ctx, "terrain/info", Value::Object(selector)).await;
    if info.get("success").and_then(Value::as_bool) != Some(true)
        || looks_like_error_object(info.get("data").unwrap_or(&Value::Null))
    {
        return Ok(ToolOutput::Value(info));
    }
    let data = info.get("data").and_then(Value::as_object);
    let position = data
        .and_then(|data| data.get("position"))
        .and_then(Value::as_object);
    let size = data
        .and_then(|data| data.get("size"))
        .and_then(Value::as_object);
    let number = |value: Option<&Value>| -> Option<f64> {
        match value {
            Some(Value::Number(number)) => number.as_f64(),
            Some(Value::String(text)) => text.trim().parse::<f64>().ok(),
            Some(Value::Null) => Some(0.0),
            Some(Value::Bool(value)) => Some(if *value { 1.0 } else { 0.0 }),
            _ => None,
        }
    };
    let pos_x = number(position.and_then(|p| p.get("x")));
    let pos_z = number(position.and_then(|p| p.get("z")));
    let size_x = number(size.and_then(|s| s.get("x")));
    let size_z = number(size.and_then(|s| s.get("z")));
    let world_x = number(request.get("worldX"));
    let world_z = number(request.get("worldZ"));
    let computed = match (world_x, world_z, pos_x, pos_z, size_x, size_z) {
        (Some(world_x), Some(world_z), Some(pos_x), Some(pos_z), Some(size_x), Some(size_z)) => {
            Some(((world_x - pos_x) / size_x, (world_z - pos_z) / size_z))
        }
        _ => None,
    };
    let Some((x, z)) = computed.filter(|(x, z)| x.is_finite() && z.is_finite()) else {
        return Ok(ToolOutput::Value(json!({
            "success": false,
            "code": "invalid_terrain_position",
            "error": "worldX and worldZ must be numbers, and the terrain must report a position and a non-zero size."
        })));
    };
    if !(0.0..=1.0).contains(&x) || !(0.0..=1.0).contains(&z) {
        let name = data
            .and_then(|data| data.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let (pos_x, pos_z, size_x, size_z, world_x, world_z) = (
            pos_x.unwrap_or(0.0),
            pos_z.unwrap_or(0.0),
            size_x.unwrap_or(0.0),
            size_z.unwrap_or(0.0),
            world_x.unwrap_or(f64::NAN),
            world_z.unwrap_or(f64::NAN),
        );
        return Ok(ToolOutput::Value(json!({
            "success": false,
            "code": "position_outside_terrain",
            "error": format!(
                "World position ({}, {}) is outside terrain '{}', which covers x {} to {} and z {} to {}.",
                js_number(world_x), js_number(world_z), name,
                js_number(pos_x), js_number(pos_x + size_x),
                js_number(pos_z), js_number(pos_z + size_z)
            )
        })));
    }
    let mut request = request;
    request.insert("x".into(), json!(x));
    request.insert("z".into(), json!(z));
    let value = call(
        runtime,
        ctx,
        "terrain/get-steepness",
        Value::Object(request),
    )
    .await;
    Ok(ToolOutput::Value(value))
}

fn js_number(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() < 1e21 {
        format!("{}", value as i128)
    } else {
        value.to_string()
    }
}

fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(value) => value.to_string(),
        Value::Number(number) => number.to_string(),
        Value::String(text) => text.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

async fn sleep_cancel(
    duration: Duration,
    cancel: Option<&CancellationToken>,
) -> Result<(), ManoError> {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(ManoError::Cancelled);
    }
    match cancel {
        Some(cancel) => {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => Err(ManoError::Cancelled),
                _ = tokio::time::sleep(duration) => Ok(()),
            }
        }
        None => {
            tokio::time::sleep(duration).await;
            Ok(())
        }
    }
}

fn with_plugin_keys(params: &mut Map<String, Value>, aliases: &[(&str, &str)]) {
    for (schema_key, plugin_key) in aliases {
        if let Some(value) = params.get(*schema_key).cloned() {
            params.entry((*plugin_key).to_string()).or_insert(value);
        }
    }
}

fn with_plugin_keys_from(
    params: &mut Map<String, Value>,
    aliases: &[(&str, &str)],
    source: &Map<String, Value>,
) {
    for (schema_key, plugin_key) in aliases {
        if let Some(value) = source.get(*schema_key).cloned() {
            params.entry((*plugin_key).to_string()).or_insert(value);
        }
    }
}

fn prepare_route_params(route: &str, args: &Map<String, Value>) -> Result<Value, Value> {
    let mut params = args.clone();
    match route {
        "animation/get-curve-keyframes"
        | "animation/remove-curve"
        | "animation/add-keyframe"
        | "animation/remove-keyframe" => {
            with_plugin_keys(&mut params, &[("typeName", "type")]);
        }
        "animation/create-blend-tree" => {
            with_plugin_keys(&mut params, &[("blendTreeName", "stateName")]);
        }
        "prefab-asset/add-gameobject" => {
            with_plugin_keys(&mut params, &[("prefabPath", "parentPrefabPath")]);
        }
        "profiler/enable" => {
            with_plugin_keys(&mut params, &[("deepProfile", "deepProfiling")]);
        }
        "debugger/event-details" => {
            with_plugin_keys(&mut params, &[("eventIndex", "index")]);
        }
        "terrain/set-heights-region" | "terrain/get-heights-region" => {
            with_plugin_keys(&mut params, &[("xBase", "startX"), ("yBase", "startZ")]);
            if route == "terrain/set-heights-region" {
                let rows = params.get("heights").and_then(Value::as_array).cloned();
                if let Some(rows) = &rows
                    && rows.iter().any(Value::is_array)
                {
                    let width = rows
                        .first()
                        .and_then(Value::as_array)
                        .map(Vec::len)
                        .unwrap_or(0);
                    let valid = width > 0
                        && rows.iter().all(|row| {
                            row.as_array()
                                .is_some_and(|row| !row.is_empty() && row.len() == width)
                        });
                    if !valid {
                        return Err(json!({
                            "success": false,
                            "code": "invalid_heights_region",
                            "error": "heights must be a 2D array [row][col] whose rows are non-empty and of equal length."
                        }));
                    }
                    let mut flat = Vec::new();
                    for row in rows {
                        if let Some(row) = row.as_array() {
                            flat.extend(row.iter().cloned());
                        }
                    }
                    params.insert("heights".into(), Value::Array(flat));
                    params.insert("width".into(), json!(width));
                    params.insert("heightSize".into(), json!(rows.len()));
                }
            }
        }
        "terrain/paint-layer" => {
            with_plugin_keys(&mut params, &[("opacity", "strength")]);
        }
        "terrain/place-trees" => {
            with_plugin_keys(
                &mut params,
                &[
                    ("minHeight", "minHeightScale"),
                    ("maxHeight", "maxHeightScale"),
                    ("minWidth", "minWidthScale"),
                    ("maxWidth", "maxWidthScale"),
                ],
            );
            if let Some(area) = params.get("area").and_then(Value::as_object).cloned() {
                with_plugin_keys_from(
                    &mut params,
                    &[
                        ("xMin", "minX"),
                        ("xMax", "maxX"),
                        ("zMin", "minZ"),
                        ("zMax", "maxZ"),
                    ],
                    &area,
                );
            }
        }
        "terrain/paint-detail" | "terrain/scatter-detail" | "terrain/clear-detail" => {
            with_plugin_keys(&mut params, &[("detailIndex", "prototypeIndex")]);
        }
        "terrain/set-settings" => {
            with_plugin_keys(&mut params, &[("baseMapDist", "basemapDistance")]);
        }
        "terrain/create-grid" => {
            with_plugin_keys(
                &mut params,
                &[("cols", "columns"), ("startPosition", "position")],
            );
        }
        "terrain/set-neighbors" => {
            with_plugin_keys(&mut params, &[("terrain", "name")]);
        }
        "terrain/set-holes" => {
            // A x/z pair without `holes` is the legacy circle request and is
            // passed through unchanged. The documented xBase/yBase/holes
            // region is flattened into the same start/width/height shape used
            // for terrain heights; the plugin applies it atomically.
            if !params.contains_key("holes") && params.contains_key("x") && params.contains_key("z")
            {
                return Ok(Value::Object(params));
            }
            if params.contains_key("holes") {
                with_plugin_keys(&mut params, &[("xBase", "startX"), ("yBase", "startZ")]);
                let rows = params.get("holes").and_then(Value::as_array).cloned();
                let Some(rows) = rows else {
                    return Err(json!({
                        "success": false,
                        "code": "invalid_holes_region",
                        "error": "holes must be a non-empty 2D boolean array [row][col]."
                    }));
                };
                let width = rows
                    .first()
                    .and_then(Value::as_array)
                    .map(Vec::len)
                    .unwrap_or(0);
                let valid = width > 0
                    && rows.iter().all(|row| {
                        row.as_array().is_some_and(|row| {
                            row.len() == width && row.iter().all(Value::is_boolean)
                        })
                    });
                if !valid {
                    return Err(json!({
                        "success": false,
                        "code": "invalid_holes_region",
                        "error": "holes must be a 2D boolean array [row][col] whose rows are non-empty and of equal length."
                    }));
                }
                let height = rows.len();
                let mut flat = Vec::new();
                for row in rows {
                    if let Some(row) = row.as_array() {
                        flat.extend(row.iter().cloned());
                    }
                }
                params.insert("holes".into(), Value::Array(flat));
                params.insert("width".into(), json!(width));
                params.insert("heightSize".into(), json!(height));
                return Ok(Value::Object(params));
            }
            return Err(json!({
                "success": false,
                "code": "invalid_holes_request",
                "error": "Pass a xBase/yBase/holes region, or the circle form with x, z, optional radius and fill."
            }));
        }
        "terrain/import-heightmap" | "terrain/export-heightmap" => {
            let other_formats: &[&str] = if route == "terrain/import-heightmap" {
                &["texture"]
            } else {
                &[]
            };
            return heightmap_request(&params, other_formats);
        }
        _ => {}
    }
    Ok(Value::Object(params))
}

fn heightmap_request(params: &Map<String, Value>, other_formats: &[&str]) -> Result<Value, Value> {
    let mut request = params.clone();
    with_plugin_keys(&mut request, &[("filePath", "path")]);
    let format = match request.get("format") {
        None | Some(Value::Null) => "raw16".to_string(),
        Some(Value::String(text)) => text.clone(),
        Some(other) => js_string(other),
    };
    // The pinned bridge's `heightmapRequest` returns `{ refusal: { ... } }`,
    // but its callers destructure and return the inner refusal object directly.
    let refuse = |message: String| -> Value {
        json!({
            "success": false,
            "code": "heightmap_format_unsupported",
            "error": message
        })
    };
    if let Some(byte_order) = request.get("byteOrder")
        && byte_order != &Value::String("little".into())
    {
        return Err(refuse(format!(
            "byteOrder '{}' is not supported: the Unity plugin reads and writes little-endian RAW only.",
            js_string(byte_order)
        )));
    }
    if other_formats.contains(&format.as_str()) {
        return Ok(Value::Object(request));
    }
    let depth = match format.as_str() {
        "raw16" => Some("16"),
        "raw8" => Some("8"),
        _ => None,
    };
    let Some(depth) = depth else {
        let mut formats = vec!["raw16", "raw8"];
        formats.extend_from_slice(other_formats);
        let list = formats
            .iter()
            .map(|name| format!("'{name}'"))
            .collect::<Vec<_>>()
            .join(", ");
        return Err(refuse(format!(
            "format '{format}' is not supported by the Unity plugin. Use {list}."
        )));
    };
    if !request.contains_key("depth") {
        request.insert("depth".into(), Value::String(depth.into()));
    }
    Ok(Value::Object(request))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numeric_string_coercion_matches_upstream_regex() {
        let mut params = json!({"value": "5.0"}).as_object().cloned().unwrap();
        coerce_component_value(&mut params);
        assert_eq!(params["value"], 5);
        let mut params = json!({"value": " -2.5 "}).as_object().cloned().unwrap();
        coerce_component_value(&mut params);
        assert_eq!(params["value"], -2.5);
        let mut params = json!({"value": "TRUE"}).as_object().cloned().unwrap();
        coerce_component_value(&mut params);
        assert_eq!(params["value"], true);
        let mut params = json!({"value": "1e3"}).as_object().cloned().unwrap();
        coerce_component_value(&mut params);
        assert_eq!(params["value"], "1e3");
        let mut params = json!({"value": "hello"}).as_object().cloned().unwrap();
        coerce_component_value(&mut params);
        assert_eq!(params["value"], "hello");
    }

    #[test]
    fn aliases_copy_without_overwriting_plugin_key() {
        let mut params = json!({"typeName": "Renderer", "type": "Transform"})
            .as_object()
            .cloned()
            .unwrap();
        with_plugin_keys(&mut params, &[("typeName", "type")]);
        assert_eq!(params["type"], "Transform");
        let mut params = json!({"typeName": "Renderer"})
            .as_object()
            .cloned()
            .unwrap();
        with_plugin_keys(&mut params, &[("typeName", "type")]);
        assert_eq!(params["type"], "Renderer");
        assert_eq!(params["typeName"], "Renderer");
    }

    #[test]
    fn heights_region_flattens_rows_and_rejects_ragged_input() {
        let args = json!({"xBase": 1, "yBase": 2, "heights": [[1, 2], [3, 4]]})
            .as_object()
            .cloned()
            .unwrap();
        let prepared = prepare_route_params("terrain/set-heights-region", &args).unwrap();
        assert_eq!(prepared["startX"], 1);
        assert_eq!(prepared["startZ"], 2);
        assert_eq!(prepared["heights"], json!([1, 2, 3, 4]));
        assert_eq!(prepared["width"], 2);
        assert_eq!(prepared["heightSize"], 2);

        let ragged = json!({"heights": [[1, 2], [3]]})
            .as_object()
            .cloned()
            .unwrap();
        let error = prepare_route_params("terrain/set-heights-region", &ragged).unwrap_err();
        assert_eq!(error["code"], "invalid_heights_region");
    }

    #[test]
    fn heightmap_depth_defaults_only_for_supported_raw() {
        let args = json!({"filePath": "Assets/a.raw"})
            .as_object()
            .cloned()
            .unwrap();
        let prepared = heightmap_request(&args, &[]).unwrap();
        assert_eq!(prepared["path"], "Assets/a.raw");
        assert_eq!(prepared["depth"], "16");

        let args = json!({"filePath": "Assets/a.raw", "format": "raw8", "depth": "16"})
            .as_object()
            .cloned()
            .unwrap();
        let prepared = heightmap_request(&args, &[]).unwrap();
        assert_eq!(prepared["depth"], "16");

        let args = json!({"filePath": "Assets/a.png", "format": "texture"})
            .as_object()
            .cloned()
            .unwrap();
        assert!(heightmap_request(&args, &["texture"]).is_ok());
        let error = heightmap_request(&args, &[]).unwrap_err();
        assert_eq!(error["code"], "heightmap_format_unsupported");

        let args = json!({"filePath": "Assets/a.raw", "byteOrder": "big"})
            .as_object()
            .cloned()
            .unwrap();
        let error = heightmap_request(&args, &[]).unwrap_err();
        assert!(error["error"].as_str().unwrap().contains("little-endian"));
    }

    #[test]
    fn terrain_place_trees_reads_scale_and_area_aliases() {
        let args = json!({
            "minHeight": 1, "maxHeight": 2, "minWidth": 3, "maxWidth": 4,
            "area": {"xMin": 10, "xMax": 20, "zMin": 30, "zMax": 40}
        })
        .as_object()
        .cloned()
        .unwrap();
        let prepared = prepare_route_params("terrain/place-trees", &args).unwrap();
        assert_eq!(prepared["minHeightScale"], 1);
        assert_eq!(prepared["maxWidthScale"], 4);
        assert_eq!(prepared["minX"], 10);
        assert_eq!(prepared["maxZ"], 40);
        assert!(prepared["area"].is_object());
    }

    #[test]
    fn set_holes_flattens_region_and_allows_circle() {
        let region = json!({"xBase": 1, "yBase": 2, "holes": [[true, false], [false, true]]})
            .as_object()
            .cloned()
            .unwrap();
        let prepared = prepare_route_params("terrain/set-holes", &region).unwrap();
        assert_eq!(prepared["startX"], 1);
        assert_eq!(prepared["startZ"], 2);
        assert_eq!(prepared["holes"], json!([true, false, false, true]));
        assert_eq!(prepared["width"], 2);
        assert_eq!(prepared["heightSize"], 2);

        for bad in [
            json!({"holes": [1, 2]}),
            json!({"holes": [[true, false], [false]]}),
            json!({"holes": [[true, "x"]]}),
            json!({"holes": []}),
        ] {
            let error =
                prepare_route_params("terrain/set-holes", bad.as_object().unwrap()).unwrap_err();
            assert_eq!(error["code"], "invalid_holes_region");
        }

        let circle = json!({"x": 0.5, "z": 0.5, "radius": 10, "fill": false})
            .as_object()
            .cloned()
            .unwrap();
        assert!(prepare_route_params("terrain/set-holes", &circle).is_ok());
    }
}
