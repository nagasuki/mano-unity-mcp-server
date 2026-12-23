use std::sync::Arc;

use mano_contracts::ManoError;
use mano_registry::{first_sentence, strip_schema_descriptions};
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation,
    ListResourcesResult, ListToolsResult, PaginatedRequestParams, ReadResourceRequestParams,
    ReadResourceResponse, ReadResourceResult, Resource, ResourceContents, ServerCapabilities,
    ServerConfig, Tool,
};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ErrorData as McpError, ServerHandler, ServiceExt};
use serde_json::{Map, Value};

use crate::executor::Runtime;
use crate::response::check_resource_response_bytes;

const SERVER_INSTRUCTIONS: &str = "IMPORTANT: Always use the MCP tools provided by this server (unity_* / mano_*) to interact with Unity. NEVER call the Unity HTTP bridge directly (e.g. http://127.0.0.1:7890/api/...). The bridge is an internal communication layer between this MCP server and the Unity Editor plugin. Direct HTTP calls bypass the multi-agent queue, agent tracking, and safety mechanisms. Use the unity_* MCP tools for all Unity operations — they handle queuing, retries, and agent identity automatically. MULTI-INSTANCE: This MCP server supports multiple Unity Editor instances running simultaneously. On your first tool call, instances are auto-discovered. If multiple instances are found, you MUST ask the user which instance to work with and call unity_select_instance before proceeding. Use unity_list_instances to see all available instances at any time.";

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

    fn tools(&self) -> Vec<Tool> {
        let runtime = &self.runtime;
        let compact = runtime.config.compact_tools;
        runtime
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
            .collect()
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
        let meta = merge_meta(request.meta.as_ref(), &context.meta);
        let response = self
            .runtime
            .call_tool(&request.name, request.arguments, meta, Some(&context.ct))
            .await;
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
        let categories = match self
            .runtime
            .list_context_categories(meta.as_ref(), Some(&context.ct))
            .await
        {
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
        let text = self
            .runtime
            .read_context_category(meta.as_ref(), &category, Some(&context.ct))
            .await
            .map_err(|error| McpError::internal_error(error.to_string(), None))?;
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
}
