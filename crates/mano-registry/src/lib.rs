//! Embedded, deterministic registry of the pinned upstream tool contracts.
//!
//! The generated `manifests/upstream-tools.json` is the single source of truth
//! for names, descriptions, schemas and routes. The native server is compiled
//! with it, so no JavaScript or Node process is needed at runtime.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use thiserror::Error;

pub const UPSTREAM_TOOLS_JSON: &str = include_str!("../../../manifests/upstream-tools.json");
pub const UPSTREAM_ROUTES_JSON: &str = include_str!("../../../manifests/upstream-routes.json");
pub const MANO_TOOLS_JSON: &str = include_str!("../../../manifests/mano-tools.json");
pub const CAPABILITY_MATRIX_JSON: &str = include_str!("../../../manifests/capability-matrix.json");

/// Explicit name → route overrides from the pinned server's tool-tiers module.
/// Advanced overrides are also present in the manifest's `lazyRoute` field; this
/// table additionally covers core tools whose name alone would not derive.
pub const ROUTE_OVERRIDES: &[(&str, &str)] = &[
    ("unity_mppm_list_scenarios", "scenario/list"),
    ("unity_mppm_status", "scenario/status"),
    ("unity_mppm_activate_scenario", "scenario/activate"),
    ("unity_mppm_start", "scenario/start"),
    ("unity_mppm_stop", "scenario/stop"),
    ("unity_mppm_info", "scenario/info"),
    ("unity_mppm_list_players", "mppm/list-players"),
    ("unity_mppm_activate_player", "mppm/activate-player"),
    ("unity_mppm_deactivate_player", "mppm/deactivate-player"),
    ("unity_editor_ping", "ping"),
    ("unity_build", "build/start"),
    ("unity_undo", "undo/perform"),
    ("unity_redo", "undo/redo"),
    ("unity_scene_stats", "search/scene-stats"),
    ("unity_gameobject_duplicate", "prefab/duplicate"),
    ("unity_gameobject_set_active", "prefab/set-active"),
    ("unity_gameobject_reparent", "prefab/reparent"),
    ("unity_execute_code", "editor/execute-code"),
    ("unity_execute_menu_item", "editor/execute-menu-item"),
    ("unity_material_create", "asset/create-material"),
    ("unity_play_mode", "editor/play-mode"),
    ("unity_get_compilation_errors", "compilation/errors"),
    ("unity_set_object_reference", "prefab/set-object-reference"),
    ("unity_agent_log", "agents/log"),
];

#[derive(Debug, Error)]
pub enum RegistryError {
    #[error("embedded upstream tool manifest is invalid: {0}")]
    Parse(#[from] serde_json::Error),
    #[error("duplicate tool name in manifest: {0}")]
    Duplicate(String),
    #[error("registry invariant failed: {0}")]
    Invariant(String),
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolSpec {
    pub name: String,
    pub tier: String,
    #[serde(default)]
    pub operation: bool,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub input_schema: Value,
    #[serde(default)]
    pub required: Vec<String>,
    #[serde(default)]
    pub route: Option<String>,
    #[serde(default)]
    pub route_source: String,
    #[serde(default)]
    pub special_endpoint: Option<String>,
    #[serde(default)]
    pub lazy_route: Option<String>,
    #[serde(default)]
    pub lazy_dispatch_matches_handler: Option<bool>,
    #[serde(default)]
    pub read_only_policy: Option<bool>,
    #[serde(default)]
    pub gateway: String,
    #[serde(default)]
    pub exposed_directly: bool,
    #[serde(default)]
    pub handler_bridge_methods: Vec<String>,
    #[serde(default)]
    pub handler_direct_routes: Vec<String>,
    #[serde(default)]
    pub handler_method_routes: Vec<String>,
    #[serde(default)]
    pub handler_special_endpoints: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ToolManifest {
    #[serde(default)]
    pub counts: Value,
    #[serde(default)]
    pub tools: Vec<ToolSpec>,
    #[serde(default)]
    pub reconciliation: Value,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteSpec {
    pub route: String,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub dispatch: String,
    #[serde(default)]
    pub tools: Vec<String>,
    #[serde(default)]
    pub handler_fingerprint: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RouteManifest {
    #[serde(default)]
    pub routes: Vec<RouteSpec>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ManoToolSpec {
    pub name: String,
    #[serde(default)]
    pub purpose: String,
    // The manifest uses the MCP spelling `inputSchema`; expose that schema to
    // clients so additive tools are callable from a schema-aware agent.
    #[serde(default, rename = "inputSchema")]
    pub input_schema: Value,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ManoToolManifest {
    #[serde(default)]
    pub tools: Vec<ManoToolSpec>,
}

#[derive(Debug, Clone)]
pub struct Registry {
    manifest: ToolManifest,
    routes: RouteManifest,
    by_name: HashMap<String, usize>,
    core_route_to_tool: HashMap<String, String>,
    overrides: HashMap<String, String>,
    read_only_core: HashSet<String>,
    zero_based_exposed: Vec<usize>,
    advanced_indices: Vec<usize>,
    upstream_operation_count: usize,
}

impl Registry {
    /// Parse and validate the embedded pinned manifests.
    pub fn load_builtin() -> Result<Self, RegistryError> {
        let manifest: ToolManifest = serde_json::from_str(UPSTREAM_TOOLS_JSON)?;
        let routes: RouteManifest = serde_json::from_str(UPSTREAM_ROUTES_JSON)?;
        Self::from_manifests(manifest, routes)
    }

    pub fn from_manifests(
        manifest: ToolManifest,
        routes: RouteManifest,
    ) -> Result<Self, RegistryError> {
        let mut by_name = HashMap::with_capacity(manifest.tools.len());
        for (index, tool) in manifest.tools.iter().enumerate() {
            if by_name.insert(tool.name.clone(), index).is_some() {
                return Err(RegistryError::Duplicate(tool.name.clone()));
            }
        }

        let overrides = ROUTE_OVERRIDES
            .iter()
            .map(|(name, route)| ((*name).to_string(), (*route).to_string()))
            .collect::<HashMap<_, _>>();

        let mut core_route_to_tool = HashMap::new();
        let mut read_only_core = HashSet::new();
        let mut zero_based_exposed = Vec::new();
        let mut advanced_indices = Vec::new();
        let mut upstream_operation_count = 0;
        for (index, tool) in manifest.tools.iter().enumerate() {
            if tool.operation {
                upstream_operation_count += 1;
            }
            if tool.exposed_directly {
                zero_based_exposed.push(index);
            }
            if tool.tier == "advanced" {
                advanced_indices.push(index);
            }
            if tool.tier == "core" {
                if let Some(route) = &tool.route {
                    core_route_to_tool.insert(route.clone(), tool.name.clone());
                }
                if tool.gateway == "core-read-only-proxy" {
                    read_only_core.insert(tool.name.clone());
                }
            }
        }

        let registry = Self {
            manifest,
            routes,
            by_name,
            core_route_to_tool,
            overrides,
            read_only_core,
            zero_based_exposed,
            advanced_indices,
            upstream_operation_count,
        };
        registry.validate()?;
        Ok(registry)
    }

    fn validate(&self) -> Result<(), RegistryError> {
        if self.manifest.tools.len() != 349 {
            return Err(RegistryError::Invariant(format!(
                "expected 349 declared tools, found {}",
                self.manifest.tools.len()
            )));
        }
        if self.upstream_operation_count != 347 {
            return Err(RegistryError::Invariant(format!(
                "expected 347 named operations, found {}",
                self.upstream_operation_count
            )));
        }
        if self.zero_based_exposed.len() != 80 {
            return Err(RegistryError::Invariant(format!(
                "expected 80 individually exposed tools, found {}",
                self.zero_based_exposed.len()
            )));
        }
        if self.routes.routes.len() != 338 {
            return Err(RegistryError::Invariant(format!(
                "expected 338 upstream routes, found {}",
                self.routes.routes.len()
            )));
        }
        if self.advanced_indices.len() != 269 {
            return Err(RegistryError::Invariant(format!(
                "expected 269 advanced tools, found {}",
                self.advanced_indices.len()
            )));
        }
        Ok(())
    }

    pub fn manifest(&self) -> &ToolManifest {
        &self.manifest
    }

    pub fn route_manifest(&self) -> &RouteManifest {
        &self.routes
    }

    pub fn tools(&self) -> &[ToolSpec] {
        &self.manifest.tools
    }

    pub fn len(&self) -> usize {
        self.manifest.tools.len()
    }

    pub fn is_empty(&self) -> bool {
        self.manifest.tools.is_empty()
    }

    pub fn tool(&self, name: &str) -> Option<&ToolSpec> {
        self.by_name
            .get(name)
            .map(|index| &self.manifest.tools[*index])
    }

    pub fn require(&self, name: &str) -> Result<&ToolSpec, RegistryError> {
        self.tool(name)
            .ok_or_else(|| RegistryError::Invariant(format!("unknown tool: {name}")))
    }

    /// Tools exposed in the pinned server's `tools/list`, in declaration order
    /// (instance, hub, core, meta, context).
    pub fn exposed_tools(&self) -> impl Iterator<Item = &ToolSpec> {
        self.zero_based_exposed
            .iter()
            .map(|index| &self.manifest.tools[*index])
    }

    pub fn advanced_tools(&self) -> impl Iterator<Item = &ToolSpec> {
        self.advanced_indices
            .iter()
            .map(|index| &self.manifest.tools[*index])
    }

    pub fn advanced_count(&self) -> usize {
        self.advanced_indices.len()
    }

    pub fn core_route_to_tool(&self, route: &str) -> Option<&str> {
        self.core_route_to_tool.get(route).map(String::as_str)
    }

    pub fn core_read_only_proxy(&self, name: &str) -> bool {
        self.read_only_core.contains(name)
    }

    pub fn explicit_route_override(&self, name: &str) -> Option<&str> {
        self.overrides.get(name).map(String::as_str)
    }

    /// Exact port of the pinned server's `toolNameToRoute`.
    pub fn lazy_route_for_tool_name(&self, tool_name: &str) -> Option<String> {
        if let Some(route) = self.overrides.get(tool_name) {
            return Some(route.clone());
        }
        derive_route(tool_name)
    }

    /// Tool name the pinned server would synthesize for a plugin route.
    pub fn dynamic_tool_name(route: &str) -> String {
        format!("unity_{}", route.replace(['/', '-'], "_"))
    }

    pub fn is_upstream_route(&self, route: &str) -> bool {
        self.routes.routes.iter().any(|r| r.route == route)
    }

    /// Pinned server list schema: inject optional `port` into every unity_*
    /// editor tool except hub tools, selection tools, and unity_list_instances.
    pub fn exposed_schema(&self, tool: &ToolSpec) -> Value {
        inject_port_property(&tool.name, tool.input_schema.clone())
    }

    /// The pinned tool description is not modified by `tools/list`.
    pub fn exposed_description(tool: &ToolSpec) -> &str {
        &tool.description
    }

    pub fn read_only_route(&self, route: &str) -> bool {
        self.routes
            .routes
            .iter()
            .find(|r| r.route == route)
            .map(|r| r.read_only)
            .unwrap_or(false)
    }
}

/// Derive a plugin route from a tool name following the pinned Node rules.
pub fn derive_route(tool_name: &str) -> Option<String> {
    let rest = tool_name.strip_prefix("unity_")?;
    if rest.is_empty() {
        return None;
    }
    let mut segments = rest.split('_');
    let category = segments.next()?;
    let action_parts: Vec<&str> = segments.collect();
    if action_parts.is_empty() {
        return None;
    }
    let valid_segment = |segment: &str| {
        !segment.is_empty()
            && segment
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    };
    if !valid_segment(category) || !action_parts.iter().all(|s| valid_segment(s)) {
        return None;
    }
    Some(format!("{}/{}", category, action_parts.join("-")))
}

fn inject_port_property(name: &str, mut schema: Value) -> Value {
    let inject = name.starts_with("unity_")
        && !name.starts_with("unity_hub_")
        && !matches!(name, "unity_select_instance" | "unity_list_instances");
    if !inject {
        return schema;
    }
    if !schema.is_object() {
        schema = json!({ "type": "object", "properties": {} });
    }
    if let Some(object) = schema.as_object_mut() {
        let properties = object
            .entry("properties".to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        if let Some(properties) = properties.as_object_mut() {
            properties.insert(
                "port".to_string(),
                json!({
                    "type": "number",
                    "description": "Unity instance port (from unity_select_instance). Always include it when multiple instances run."
                }),
            );
        }
    }
    schema
}

/// Port of the pinned server's abbreviation-aware first-sentence helper.
pub fn first_sentence(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let mut from = 0usize;
    let mut cut: Option<usize> = None;
    while let Some(found) = text[from..].find(". ") {
        let idx = from + found;
        let before = text[..idx].to_ascii_lowercase();
        if before.ends_with("e.g") || before.ends_with("i.e") {
            from = idx + 2;
            continue;
        }
        cut = Some(idx);
        break;
    }
    let sentence = match cut {
        Some(idx) => &text[..=idx],
        None => text,
    };
    if sentence.chars().count() > 160 {
        let truncated: String = sentence.chars().take(157).collect();
        format!("{truncated}...")
    } else {
        sentence.to_string()
    }
}

/// Remove human prose from a JSON Schema while preserving structure.
pub fn strip_schema_descriptions(value: &Value) -> Value {
    match value {
        Value::Object(object) => {
            let mut result = Map::new();
            for (key, child) in object {
                if key == "description" {
                    continue;
                }
                if key == "properties"
                    && let Some(properties) = child.as_object()
                {
                    let mut stripped = Map::new();
                    for (prop, schema) in properties {
                        stripped.insert(prop.clone(), strip_schema_descriptions(schema));
                    }
                    result.insert(key.clone(), Value::Object(stripped));
                    continue;
                }
                result.insert(key.clone(), strip_schema_descriptions(child));
            }
            Value::Object(result)
        }
        Value::Array(items) => Value::Array(items.iter().map(strip_schema_descriptions).collect()),
        other => other.clone(),
    }
}

/// Parse (and validate) the Mano-specific manifest during `doctor`/capability paths.
pub fn mano_tools() -> Result<ManoToolManifest, RegistryError> {
    Ok(serde_json::from_str(MANO_TOOLS_JSON)?)
}

pub fn upstream_manifests_embedded() -> (&'static str, &'static str) {
    (UPSTREAM_TOOLS_JSON, UPSTREAM_ROUTES_JSON)
}

pub fn builtin_shared() -> Result<Arc<Registry>, RegistryError> {
    Ok(Arc::new(Registry::load_builtin()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pinned_counts_are_embedded() {
        let registry = Registry::load_builtin().expect("embedded manifests");
        assert_eq!(registry.len(), 349);
        assert_eq!(registry.exposed_tools().count(), 80);
        assert_eq!(registry.advanced_tools().count(), 269);
        assert_eq!(registry.route_manifest().routes.len(), 338);
        assert_eq!(registry.tools().iter().filter(|t| t.operation).count(), 347);
    }

    #[test]
    fn tool_names_are_unique_and_all_exposed_names_start_with_unity() {
        let registry = Registry::load_builtin().unwrap();
        assert!(
            registry
                .tools()
                .iter()
                .all(|t| t.name.starts_with("unity_"))
        );
        assert!(
            registry
                .tools()
                .iter()
                .all(|t| t.operation || t.tier == "meta")
        );
    }

    #[test]
    fn route_derivation_matches_pinned_rules() {
        assert_eq!(
            derive_route("unity_terrain_raise_lower").as_deref(),
            Some("terrain/raise-lower")
        );
        assert_eq!(
            derive_route("unity_animation_create_clip").as_deref(),
            Some("animation/create-clip")
        );
        assert_eq!(derive_route("unity_../../admin/x"), None);
        assert_eq!(derive_route("unity_Editor_Execute_Code"), None);
        assert_eq!(derive_route("unity_admin_x#frag"), None);
        assert_eq!(derive_route("unity_single"), None);
        assert_eq!(
            Registry::load_builtin()
                .unwrap()
                .lazy_route_for_tool_name("unity_build")
                .as_deref(),
            Some("build/start")
        );
    }

    #[test]
    fn port_is_injected_where_upstream_injects_it() {
        let registry = Registry::load_builtin().unwrap();
        let advanced = registry
            .exposed_tools()
            .find(|t| t.name == "unity_advanced_tool")
            .unwrap();
        let schema = registry.exposed_schema(advanced);
        assert_eq!(schema["properties"]["port"]["type"], "number");
        let list = registry
            .exposed_tools()
            .find(|t| t.name == "unity_list_instances")
            .unwrap();
        assert!(
            registry.exposed_schema(list)["properties"]
                .get("port")
                .is_none()
        );
        let hub = registry
            .exposed_tools()
            .find(|t| t.name == "unity_hub_list_editors")
            .unwrap();
        assert!(
            registry.exposed_schema(hub)["properties"]
                .get("port")
                .is_none()
        );
        let scene = registry
            .exposed_tools()
            .find(|t| t.name == "unity_scene_info")
            .unwrap();
        assert_eq!(
            registry.exposed_schema(scene)["properties"]["port"]["type"],
            "number"
        );
        // Input schema is cloned, never mutated in place.
        assert!(scene.input_schema["properties"].get("port").is_none());
    }

    #[test]
    fn advanced_lazy_mismatches_are_guarded() {
        let registry = Registry::load_builtin().unwrap();
        let prefab = registry.tool("unity_prefab_get_hierarchy").unwrap();
        assert_eq!(prefab.route.as_deref(), Some("prefab-asset/hierarchy"));
        assert_eq!(prefab.lazy_route.as_deref(), Some("prefab/get-hierarchy"));
        assert_eq!(prefab.lazy_dispatch_matches_handler, Some(false));
        assert_eq!(
            registry
                .lazy_route_for_tool_name("unity_prefab_get_hierarchy")
                .as_deref(),
            Some("prefab/get-hierarchy")
        );
    }

    #[test]
    fn core_read_only_gate_lists_capture_escape_hatch() {
        let registry = Registry::load_builtin().unwrap();
        assert!(registry.core_read_only_proxy("unity_scene_info"));
        assert!(!registry.core_read_only_proxy("unity_execute_code"));
        let route = registry
            .lazy_route_for_tool_name("unity_scene_info")
            .unwrap();
        assert_eq!(
            registry.core_route_to_tool(&route),
            Some("unity_scene_info")
        );
    }

    #[test]
    fn dynamic_only_route_is_representable() {
        let registry = Registry::load_builtin().unwrap();
        let route = "uma/rename-asset";
        assert!(registry.is_upstream_route(route));
        assert_eq!(Registry::dynamic_tool_name(route), "unity_uma_rename_asset");
        assert!(registry.tool("unity_uma_rename_asset").is_none());
        assert_eq!(
            registry
                .lazy_route_for_tool_name("unity_uma_rename_asset")
                .as_deref(),
            Some(route)
        );
    }

    #[test]
    fn first_sentence_matches_upstream_examples() {
        assert_eq!(
            first_sentence("List shaders. Works without Shader Graph."),
            "List shaders."
        );
        assert_eq!(
            first_sentence("Use a mesh (e.g. a cube) for testing. Then continue."),
            "Use a mesh (e.g. a cube) for testing."
        );
        let long = format!("{}. second", "a".repeat(200));
        assert_eq!(first_sentence(&long).len(), 160);
        assert!(first_sentence(&long).ends_with("..."));
    }

    #[test]
    fn strip_descriptions_keeps_structure() {
        let schema = json!({
            "type": "object",
            "description": "root",
            "properties": {
                "name": { "type": "string", "description": "x" },
                "nested": { "type": "array", "items": { "type": "number", "description": "y" } }
            },
            "required": ["name"]
        });
        let stripped = strip_schema_descriptions(&schema);
        assert!(stripped.get("description").is_none());
        assert!(stripped["properties"]["name"].get("description").is_none());
        assert_eq!(stripped["properties"]["name"]["type"], "string");
        assert_eq!(stripped["properties"]["nested"]["items"]["type"], "number");
        assert_eq!(stripped["required"][0], "name");
    }

    #[test]
    fn compact_fixture_matches_pinned_tier_contract() {
        // Mirrors the TierCounts assertions in the pinned Node oracle.
        let registry = Registry::load_builtin().unwrap();
        let exposed = registry.exposed_tools().collect::<Vec<_>>();
        assert_eq!(exposed.iter().filter(|t| t.tier == "core").count(), 69);
        assert_eq!(exposed.iter().filter(|t| t.tier == "meta").count(), 2);
        assert_eq!(exposed.iter().filter(|t| t.tier == "instance").count(), 2);
        assert_eq!(exposed.iter().filter(|t| t.tier == "hub").count(), 6);
        assert_eq!(exposed.iter().filter(|t| t.tier == "context").count(), 1);
        assert_eq!(
            registry.exposed_tools().next().unwrap().name,
            "unity_list_instances"
        );
        let last = registry.exposed_tools().last().unwrap();
        assert_eq!(last.name, "unity_get_project_context");
    }
}
