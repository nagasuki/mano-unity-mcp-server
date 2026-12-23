use rmcp::model::ContentBlock;
use serde_json::{Map, Value, json};
use tracing::warn;

/// A tool result before conversion to rmcp's `CallToolResult`.
#[derive(Debug, Clone)]
pub struct ToolResponse {
    pub content: Vec<ContentBlock>,
    pub is_error: bool,
}

impl ToolResponse {
    pub fn text(text: impl Into<String>) -> Self {
        Self {
            content: vec![ContentBlock::text(text)],
            is_error: false,
        }
    }

    pub fn error_text(text: impl Into<String>) -> Self {
        Self {
            content: vec![ContentBlock::text(text)],
            is_error: true,
        }
    }

    pub fn blocks(content: Vec<ContentBlock>) -> Self {
        Self {
            content,
            is_error: false,
        }
    }

    pub fn with_error(mut self, is_error: bool) -> Self {
        self.is_error = is_error;
        self
    }
}

#[derive(Debug, Clone)]
pub enum ToolOutput {
    Value(Value),
    Blocks(Vec<ContentBlock>),
    /// A raw text result that is not JSON-encoded (used by a few pinned
    /// advanced-catalog and lazy-dispatch branches).
    Plain(String),
}

impl ToolOutput {
    pub fn into_response(self, pretty: bool) -> (ToolResponse, bool) {
        match self {
            Self::Value(value) => {
                let text = format_result(&value, pretty);
                let is_error = is_error_text(&text);
                (
                    ToolResponse {
                        content: vec![ContentBlock::text(text)],
                        is_error,
                    },
                    is_error,
                )
            }
            Self::Blocks(blocks) => {
                let is_error = blocks.iter().any(|block| match block {
                    ContentBlock::Text(text) => is_error_text(&text.text),
                    _ => false,
                });
                (
                    ToolResponse {
                        content: blocks,
                        is_error,
                    },
                    is_error,
                )
            }
            Self::Plain(text) => {
                let is_error = is_error_text(&text);
                (
                    ToolResponse {
                        content: vec![ContentBlock::text(text)],
                        is_error,
                    },
                    is_error,
                )
            }
        }
    }
}

pub fn format_result(value: &Value, pretty: bool) -> String {
    if pretty {
        serde_json::to_string_pretty(value).unwrap_or_else(|_| "null".to_string())
    } else {
        serde_json::to_string(value).unwrap_or_else(|_| "null".to_string())
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|value| value != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(object) => !object.is_empty(),
    }
}

/// Conservative logical-failure detection from the pinned Node response-format.
pub fn looks_like_error_object(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    if object.get("success").and_then(Value::as_bool) == Some(true)
        || object.get("ok").and_then(Value::as_bool) == Some(true)
    {
        return false;
    }
    if object.get("success").and_then(Value::as_bool) == Some(false)
        || object.get("ok").and_then(Value::as_bool) == Some(false)
    {
        return true;
    }
    match object.get("error") {
        Some(Value::String(text)) if !text.is_empty() => true,
        Some(Value::Object(error)) if error.get("message").and_then(Value::as_str).is_some() => {
            true
        }
        _ => false,
    }
}

pub fn is_error_text(text: &str) -> bool {
    if text.is_empty() {
        return false;
    }
    let bytes = text.as_bytes();
    if (bytes[0] == b'{' || bytes[0] == b'[')
        && let Ok(parsed) = serde_json::from_str::<Value>(text)
    {
        if looks_like_error_object(&parsed) {
            return true;
        }
        if let Some(data) = parsed.get("data")
            && looks_like_error_object(data)
        {
            return true;
        }
        return false;
    }
    text.starts_with("Error:") || text.starts_with("Error ")
}

/// Port of the pinned console stack-trace shaping. The plugin data is untouched;
/// only the MCP-facing copy is trimmed.
pub fn shape_console_log_result(
    result: &Value,
    include_stack_trace: Option<&str>,
    max_stack_frames: Option<i64>,
) -> Value {
    let mode = match include_stack_trace {
        Some("all") => "all",
        Some("none") => "none",
        _ => "errors",
    };
    let frame_cap = max_stack_frames
        .filter(|value| *value > 0)
        .map(|value| value as usize)
        .unwrap_or(6);
    let Some(entries) = result
        .get("data")
        .and_then(|data| data.get("entries"))
        .and_then(Value::as_array)
    else {
        return result.clone();
    };
    let mut shaped = Vec::with_capacity(entries.len());
    for entry in entries {
        let Some(stack_trace) = entry
            .get("stackTrace")
            .and_then(Value::as_str)
            .filter(|trace| !trace.is_empty())
        else {
            shaped.push(entry.clone());
            continue;
        };
        let entry_type = entry
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        let keep = mode == "all"
            || (mode == "errors"
                && matches!(entry_type.as_str(), "error" | "exception" | "assert"));
        if !keep {
            let mut rest = entry.as_object().cloned().unwrap_or_default();
            rest.remove("stackTrace");
            shaped.push(Value::Object(rest));
            continue;
        }
        let frames: Vec<&str> = stack_trace
            .split('\n')
            .filter(|line| !line.trim().is_empty())
            .collect();
        if frames.len() <= frame_cap {
            shaped.push(entry.clone());
        } else {
            let mut object = entry.as_object().cloned().unwrap_or_default();
            object.insert(
                "stackTrace".into(),
                Value::String(format!(
                    "{}\n... (+{} more frames; use includeStackTrace:\"all\" + maxStackFrames for the full trace)",
                    frames[..frame_cap].join("\n"),
                    frames.len() - frame_cap
                )),
            );
            shaped.push(Value::Object(object));
        }
    }
    let mut result = result.clone();
    if let Some(data) = result.get_mut("data").and_then(Value::as_object_mut) {
        data.insert("entries".into(), Value::Array(shaped));
    }
    result
}

/// Port of the pinned server's imageResultBlocks. Base64 never remains in the
/// metadata text block (it would be a token bomb).
pub fn image_result_blocks(result: &Value, no_image_error: &str, pretty: bool) -> ToolOutput {
    if result.get("error").is_some_and(truthy) {
        return ToolOutput::Value(result.clone());
    }
    let image_data = result
        .get("data")
        .and_then(|data| data.get("base64"))
        .and_then(Value::as_str)
        .filter(|data| !data.is_empty())
        .or_else(|| {
            result
                .get("base64")
                .and_then(Value::as_str)
                .filter(|data| !data.is_empty())
        });
    let Some(image_data) = image_data else {
        let mut failure = result.as_object().cloned().unwrap_or_default();
        failure.insert("success".into(), Value::Bool(false));
        failure.insert("error".into(), Value::String(no_image_error.to_string()));
        return ToolOutput::Value(Value::Object(failure));
    };
    let mut metadata = result.as_object().cloned().unwrap_or_default();
    metadata.remove("base64");
    if let Some(Value::Object(data)) = metadata.get_mut("data") {
        data.remove("base64");
    }
    let encoded = strip_data_url_prefix(image_data);
    let blocks = vec![
        ContentBlock::image(encoded, "image/png"),
        ContentBlock::text(format_result(&Value::Object(metadata), pretty)),
    ];
    ToolOutput::Blocks(blocks)
}

fn strip_data_url_prefix(value: &str) -> String {
    if let Some(rest) = value.strip_prefix("data:image/")
        && let Some(position) = rest.find(";base64,")
    {
        let mime_part = &rest[..position];
        if !mime_part.is_empty()
            && mime_part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.')
        {
            return rest[position + ";base64,".len()..].to_string();
        }
    }
    value.to_string()
}

/// Port of capabilities.isUnknownRouteResult.
pub fn is_unknown_route_result(result: &Value) -> bool {
    let Some(object) = result.as_object() else {
        return false;
    };
    if object.get("outcomeUnknown").and_then(Value::as_bool) == Some(true)
        || object.get("queueTransportError").and_then(Value::as_bool) == Some(true)
    {
        return false;
    }
    let mut texts = Vec::new();
    if let Some(error) = object.get("error").and_then(Value::as_str) {
        texts.push(error);
    }
    if let Some(error) = object
        .get("data")
        .and_then(|data| data.get("error"))
        .and_then(Value::as_str)
    {
        texts.push(error);
    }
    texts.iter().any(|text| {
        let lower = text.to_ascii_lowercase();
        lower.contains("http 404")
            || lower.contains("unknown route")
            || lower.contains("unknown api endpoint")
    })
}

#[derive(Debug, Clone, Copy)]
pub struct ResponseLimits {
    pub soft: usize,
    pub hard: usize,
}

/// Port of the pinned response-limits module. Content bytes are the compact
/// JSON of the MCP-visible response (not the JSON-RPC envelope).
pub fn limit_tool_response(
    response: ToolResponse,
    tool_name: &str,
    limits: ResponseLimits,
) -> ToolResponse {
    let size = response_bytes(&response);
    if size > limits.hard {
        warn!(
            tool = tool_name,
            response_bytes = size,
            hard_limit = limits.hard,
            "tool response omitted by hard limit"
        );
        return oversized_response(response, tool_name, size, limits.hard);
    }
    if size > limits.soft {
        let warning = warning_block(size);
        let added = block_bytes(&warning) + usize::from(!response.content.is_empty());
        if size + added <= limits.hard {
            let mut content = Vec::with_capacity(response.content.len() + 1);
            content.push(warning);
            content.extend(response.content);
            return ToolResponse {
                content,
                is_error: response.is_error,
            };
        }
    }
    response
}

fn response_bytes(response: &ToolResponse) -> usize {
    let mut object = Map::new();
    object.insert(
        "content".into(),
        serde_json::to_value(&response.content).unwrap_or(Value::Null),
    );
    if response.is_error {
        object.insert("isError".into(), Value::Bool(true));
    }
    serde_json::to_vec(&Value::Object(object))
        .map(|bytes| bytes.len())
        .unwrap_or(usize::MAX)
}

fn block_bytes(block: &ContentBlock) -> usize {
    serde_json::to_vec(block)
        .map(|bytes| bytes.len())
        .unwrap_or(usize::MAX)
}

fn warning_block(size: usize) -> ContentBlock {
    ContentBlock::text(format!(
        "Large response ({size} bytes). Consider smaller read results when possible."
    ))
}

fn oversized_response(
    response: ToolResponse,
    tool_name: &str,
    size: usize,
    hard_limit: usize,
) -> ToolResponse {
    let mut problem = Map::new();
    problem.insert("success".into(), Value::Bool(false));
    problem.insert("code".into(), Value::String("response_too_large".into()));
    problem.insert(
        "error".into(),
        Value::String(
            "Response too large to return. Inspect the operation's effects before repeating a write. Request smaller results for reads.".into(),
        ),
    );
    problem.insert(
        "tool".into(),
        Value::String(tool_name.chars().take(64).collect()),
    );
    problem.insert("responseBytes".into(), json!(size));
    problem.insert("limitBytes".into(), json!(hard_limit));
    problem.insert("originalIsError".into(), Value::Bool(response.is_error));

    if response.is_error {
        let original = original_failure(&response);
        for key in [
            "outcomeUnknown",
            "code",
            "ticketId",
            "requestId",
            "queueSessionId",
        ] {
            let Some(value) = original.get(key) else {
                continue;
            };
            if value.is_object() || value.is_array() || value.is_null() {
                continue;
            }
            if let Value::String(text) = value
                && text.chars().count() > 160
            {
                continue;
            }
            let mut original_error = problem
                .get("originalError")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            original_error.insert(key.into(), value.clone());
            let mut candidate = problem.clone();
            candidate.insert("originalError".into(), Value::Object(original_error));
            if error_response_bytes(&candidate) <= hard_limit {
                problem.insert(
                    "originalError".into(),
                    candidate.remove("originalError").expect("inserted"),
                );
            }
        }
        let message = original
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| {
                original
                    .get("error")
                    .and_then(|error| error.get("message"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
            });
        if let Some(message) = message {
            let compact: String = message.chars().take(160).collect();
            let mut original_error = problem
                .get("originalError")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            original_error.insert("message".into(), Value::String(compact));
            let mut candidate = problem.clone();
            candidate.insert("originalError".into(), Value::Object(original_error));
            if error_response_bytes(&candidate) <= hard_limit {
                problem.insert(
                    "originalError".into(),
                    candidate.remove("originalError").expect("inserted"),
                );
            }
        }
    }

    ToolResponse {
        content: vec![ContentBlock::text(
            serde_json::to_string(&Value::Object(problem)).unwrap_or_else(|_| "{}".into()),
        )],
        is_error: true,
    }
}

fn original_failure(response: &ToolResponse) -> Map<String, Value> {
    for block in &response.content {
        let ContentBlock::Text(text) = block else {
            continue;
        };
        if let Ok(parsed) = serde_json::from_str::<Value>(&text.text) {
            if let Some(data) = parsed.get("data")
                && looks_like_error_object(data)
            {
                let mut merged = parsed.as_object().cloned().unwrap_or_default();
                if let Some(data) = data.as_object() {
                    for (key, value) in data {
                        merged.insert(key.clone(), value.clone());
                    }
                }
                return merged;
            }
            if looks_like_error_object(&parsed) {
                return parsed.as_object().cloned().unwrap_or_default();
            }
        } else if text.text.starts_with("Error:") || text.text.starts_with("Error ") {
            let mut map = Map::new();
            map.insert("error".into(), Value::String(text.text.clone()));
            return map;
        }
    }
    Map::new()
}

fn error_response_bytes(problem: &Map<String, Value>) -> usize {
    let mut object = Map::new();
    let text =
        serde_json::to_string(&Value::Object(problem.clone())).unwrap_or_else(|_| "{}".into());
    object.insert("content".into(), json!([{ "type": "text", "text": text }]));
    object.insert("isError".into(), Value::Bool(true));
    serde_json::to_vec(&Value::Object(object))
        .map(|bytes| bytes.len())
        .unwrap_or(usize::MAX)
}

pub fn check_resource_response_bytes(size: usize, hard_limit: usize) -> Result<(), String> {
    if size > hard_limit {
        Err(format!(
            "Resource response too large ({size} bytes; limit {hard_limit} bytes). Use smaller project-context files or categories."
        ))
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn error_shape_detection_matches_pinned_seam() {
        assert!(looks_like_error_object(
            &json!({"success": false, "error": "x"})
        ));
        assert!(looks_like_error_object(&json!({"ok": false})));
        assert!(looks_like_error_object(&json!({"error": "x"})));
        assert!(looks_like_error_object(&json!({"error": {"message": "x"}})));
        assert!(!looks_like_error_object(
            &json!({"success": true, "error": "installed:false"})
        ));
        assert!(!looks_like_error_object(
            &json!({"ok": true, "status": "bad"})
        ));
        assert!(!looks_like_error_object(&json!({"errors": ["x"]})));
        assert!(!looks_like_error_object(&json!([])));
    }

    #[test]
    fn error_text_handles_envelopes_and_plain_text() {
        assert!(is_error_text("Error: boom"));
        assert!(is_error_text("Error boom"));
        assert!(!is_error_text("errors are fine"));
        assert!(is_error_text(r#"{"success":false,"error":"x"}"#));
        assert!(is_error_text(r#"{"success":true,"data":{"error":"x"}}"#));
        assert!(!is_error_text(r#"{"success":true,"data":{"value":1}}"#));
        assert!(!is_error_text("not json"));
    }

    #[test]
    fn console_shaping_respects_modes_and_cap() {
        let entries = json!([
            {"type": "Log", "message": "one", "stackTrace": "a\nb\nc\nd"},
            {"type": "Error", "message": "bad", "stackTrace": "e\nf\ng\nh\ni\nj\nk"},
            {"type": "Error", "message": "short", "stackTrace": "x"}
        ]);
        let result = json!({"success": true, "data": {"entries": entries}});

        let default = shape_console_log_result(&result, None, None);
        assert!(default["data"]["entries"][0].get("stackTrace").is_none());
        let kept = default["data"]["entries"][1]["stackTrace"]
            .as_str()
            .unwrap();
        assert!(kept.starts_with("e\nf\ng\nh\ni\nj"));
        assert!(kept.contains("(+1 more frames;"));
        assert_eq!(default["data"]["entries"][2]["stackTrace"], "x");

        let all = shape_console_log_result(&result, Some("all"), Some(2));
        assert_eq!(
            all["data"]["entries"][0]["stackTrace"],
            "a\nb\n... (+2 more frames; use includeStackTrace:\"all\" + maxStackFrames for the full trace)"
        );
        let none = shape_console_log_result(&result, Some("none"), None);
        assert!(none["data"]["entries"][1].get("stackTrace").is_none());
    }

    #[test]
    fn image_blocks_strip_base64_from_metadata() {
        let result = json!({"success": true, "data": {"base64": "QUJD", "width": 2}});
        let ToolOutput::Blocks(blocks) = image_result_blocks(&result, "no image", false) else {
            panic!("expected blocks");
        };
        assert!(matches!(blocks[0], ContentBlock::Image(_)));
        let text = match &blocks[1] {
            ContentBlock::Text(text) => text.text.clone(),
            _ => panic!("expected metadata"),
        };
        assert!(!text.contains("base64"));
        assert!(text.contains(r#""width":2"#));

        let with_url = json!({"base64": "data:image/png;base64,QUJD"});
        let ToolOutput::Blocks(blocks) = image_result_blocks(&with_url, "no image", false) else {
            panic!("expected blocks");
        };
        match &blocks[0] {
            ContentBlock::Image(image) => assert_eq!(image.data, "QUJD"),
            _ => panic!("expected image"),
        }
    }

    #[test]
    fn image_missing_data_becomes_structured_failure() {
        let result = json!({"success": true, "data": {"width": 2}});
        let ToolOutput::Value(value) =
            image_result_blocks(&result, "Asset preview returned no image data", false)
        else {
            panic!("expected value");
        };
        assert_eq!(value["success"], false);
        assert_eq!(value["error"], "Asset preview returned no image data");
    }

    #[test]
    fn unknown_route_detection_uses_bridge_era_messages() {
        assert!(is_unknown_route_result(
            &json!({"error": "HTTP 404: Unknown route"})
        ));
        assert!(is_unknown_route_result(
            &json!({"data": {"error": "Unknown API endpoint: foo"}})
        ));
        assert!(is_unknown_route_result(
            &json!({"error": "Unknown route: foo"})
        ));
        assert!(!is_unknown_route_result(&json!({"error": "HTTP 500"})));
        assert!(!is_unknown_route_result(
            &json!({"outcomeUnknown": true, "error": "HTTP 404"})
        ));
        assert!(!is_unknown_route_result(
            &json!({"queueTransportError": true, "error": "Unknown API endpoint"})
        ));
    }
}
