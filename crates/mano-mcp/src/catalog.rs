use std::collections::{BTreeMap, HashMap};

use mano_registry::first_sentence;
use serde_json::{Map, Value, json};

use crate::executor::{BridgeCtx, Runtime};
use crate::response::{ToolOutput, format_result, is_error_text};

#[derive(Debug, Clone)]
struct DynamicRouteInfo {
    names_by_category: HashMap<String, Vec<String>>,
}

pub(crate) async fn dispatch_list_advanced_tools(
    runtime: &Runtime,
    args: &Map<String, Value>,
    ctx: &BridgeCtx<'_>,
) -> ToolOutput {
    for (key, value) in [
        ("search", args.get("search")),
        ("category", args.get("category")),
        ("tool", args.get("tool")),
    ] {
        if let Some(value) = value
            && !value.is_string()
        {
            return ToolOutput::Value(json!({
                "error": format!("'{key}' must be a string (got {}).", js_typeof(value))
            }));
        }
    }
    let search = args.get("search").and_then(Value::as_str);
    let category = args.get("category").and_then(Value::as_str);
    let tool = args.get("tool").and_then(Value::as_str);
    let include_schemas = args.get("includeSchemas").and_then(Value::as_bool) == Some(true);

    let advanced: Vec<_> = runtime.registry.advanced_tools().collect();
    let core: Vec<_> = runtime
        .registry
        .tools()
        .iter()
        .filter(|tool| tool.tier == "core")
        .collect();
    let category_of = |name: &str| -> String {
        name.strip_prefix("unity_")
            .unwrap_or(name)
            .split('_')
            .next()
            .unwrap_or("")
            .to_string()
    };

    // ── Level 3, cached or core: answered without querying the plugin ──
    if let Some(tool) = tool {
        if let Some(cached) = advanced.iter().find(|spec| spec.name == tool) {
            return ToolOutput::Value(json!({
                "name": cached.name,
                "category": category_of(&cached.name),
                "description": cached.description,
                "inputSchema": cached.input_schema,
            }));
        }
        if let Some(core_tool) = core.iter().find(|spec| spec.name == tool) {
            return ToolOutput::Value(json!({
                "name": core_tool.name,
                "core": true,
                "description": core_tool.description,
                "inputSchema": core_tool.input_schema,
                "note": "Core tool — call it directly, not via unity_advanced_tool.",
            }));
        }
    }

    // ── dynamic plugin routes (only when targeting a verified editor/port) ──
    let dynamic = fetch_dynamic_routes(runtime, ctx).await;

    // Build catalog: advanced category map + dynamic additions.
    let mut merged_categories: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for spec in &advanced {
        let cat = category_of(&spec.name);
        merged_categories
            .entry(cat)
            .or_default()
            .push(spec.name.clone());
    }
    let mut dynamic_names: Vec<String> = Vec::new();
    if let Some(dynamic) = &dynamic {
        for (cat, names) in &dynamic.names_by_category {
            for name in names {
                if dynamic_names.contains(name) {
                    continue;
                }
                if advanced.iter().any(|spec| spec.name == *name)
                    || core.iter().any(|spec| spec.name == *name)
                {
                    continue;
                }
                if merged_categories
                    .get(cat)
                    .is_some_and(|existing| existing.contains(name))
                {
                    continue;
                }
                merged_categories
                    .entry(cat.clone())
                    .or_default()
                    .push(name.clone());
                dynamic_names.push(name.clone());
            }
        }
    }

    if let Some(tool) = tool {
        if dynamic_names.iter().any(|name| name == tool) {
            return ToolOutput::Value(json!({
                "name": tool,
                "dynamic": true,
                "route": runtime.registry.lazy_route_for_tool_name(tool),
                "note": "Lazy tool from the Unity plugin — no cached schema on this server; call it via unity_advanced_tool and the plugin validates parameters.",
            }));
        }
        let mut candidates: Vec<String> = advanced.iter().map(|spec| spec.name.clone()).collect();
        candidates.extend(core.iter().map(|spec| spec.name.clone()));
        candidates.extend(dynamic_names.clone());
        let suggestions = suggest_similar_tools(tool, &candidates);
        let hint = if suggestions.is_empty() {
            String::new()
        } else {
            format!(" Did you mean: {}?", suggestions.join(", "))
        };
        return ToolOutput::Value(json!({ "error": format!("Unknown tool \"{tool}\".{hint}") }));
    }

    // ── Level 2a: keyword search across everything ──
    if let Some(search) = search {
        let tokens: Vec<String> = search
            .to_lowercase()
            .split_whitespace()
            .map(str::to_string)
            .collect();
        struct Candidate {
            name: String,
            category: String,
            description: String,
            core: bool,
            dynamic: bool,
        }
        let mut candidates = Vec::new();
        for spec in &advanced {
            candidates.push(Candidate {
                name: spec.name.clone(),
                category: category_of(&spec.name),
                description: spec.description.clone(),
                core: false,
                dynamic: false,
            });
        }
        for spec in &core {
            candidates.push(Candidate {
                name: spec.name.clone(),
                category: "core".into(),
                description: spec.description.clone(),
                core: true,
                dynamic: false,
            });
        }
        for name in &dynamic_names {
            candidates.push(Candidate {
                name: name.clone(),
                category: category_of(name),
                description: String::new(),
                core: false,
                dynamic: true,
            });
        }
        let mut matches: Vec<(u8, bool, &Candidate)> = Vec::new();
        for candidate in &candidates {
            if let Some(category) = category
                && candidate.category != category.to_lowercase()
            {
                continue;
            }
            let name_text = candidate.name.to_lowercase();
            let blob = format!(
                "{} {} {}",
                name_text,
                candidate.category.to_lowercase(),
                candidate.description.to_lowercase()
            );
            if !tokens.iter().all(|token| blob.contains(token)) {
                continue;
            }
            let rank = if tokens.iter().all(|token| name_text.contains(token)) {
                0
            } else {
                1
            };
            matches.push((rank, candidate.dynamic, candidate));
        }
        matches.sort_by(|a, b| {
            a.0.cmp(&b.0)
                .then(a.1.cmp(&b.1))
                .then(a.2.name.cmp(&b.2.name))
        });
        let total_matches = matches.len();
        let results: Vec<Value> = matches
            .iter()
            .take(20)
            .map(|(_, _, candidate)| {
                let mut entry = Map::new();
                entry.insert("name".into(), Value::String(candidate.name.clone()));
                entry.insert("category".into(), Value::String(candidate.category.clone()));
                let brief = first_sentence(&candidate.description);
                if !brief.is_empty() {
                    entry.insert("brief".into(), Value::String(brief));
                }
                if candidate.core {
                    entry.insert("core".into(), Value::Bool(true));
                }
                if candidate.dynamic {
                    entry.insert("dynamic".into(), Value::Bool(true));
                }
                Value::Object(entry)
            })
            .collect();
        let hint = if matches.is_empty() {
            "No tools matched. Try fewer or shorter keywords, or call with no arguments for category counts."
        } else {
            "tool=<name> returns a tool's full parameter schema."
        };
        return ToolOutput::Value(json!({
            "totalMatches": total_matches,
            "results": results,
            "hint": hint,
        }));
    }

    // ── Level 2b: category listing ──
    if let Some(category) = category {
        let cat = category.to_lowercase();
        let matching: Vec<_> = advanced
            .iter()
            .filter(|spec| category_of(&spec.name) == cat)
            .collect();
        let dynamic_only: Vec<String> = merged_categories
            .get(&cat)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|name| dynamic_names.contains(name))
            .collect();
        if matching.is_empty() && dynamic_only.is_empty() {
            let available = merged_categories
                .keys()
                .cloned()
                .collect::<Vec<_>>()
                .join(", ");
            return ToolOutput::Plain(format!(
                "No advanced tools found for category \"{category}\". Available categories: {available}"
            ));
        }
        if include_schemas {
            let mut all = Vec::new();
            for spec in &matching {
                all.push(json!({
                    "name": spec.name,
                    "description": spec.description,
                    "inputSchema": spec.input_schema,
                }));
            }
            for name in &dynamic_only {
                all.push(json!({
                    "name": name,
                    "description": "(lazy-loaded from Unity plugin)",
                }));
            }
            return ToolOutput::Value(Value::Array(all));
        }
        let mut all = Vec::new();
        for spec in &matching {
            let mut entry = Map::new();
            entry.insert("name".into(), Value::String(spec.name.clone()));
            entry.insert(
                "brief".into(),
                Value::String(first_sentence(&spec.description)),
            );
            let params: Vec<String> = spec
                .input_schema
                .get("properties")
                .and_then(Value::as_object)
                .map(|properties| properties.keys().cloned().collect())
                .unwrap_or_default();
            if !params.is_empty() {
                entry.insert("params".into(), json!(params));
            }
            if let Some(required) = spec
                .input_schema
                .get("required")
                .and_then(Value::as_array)
                .filter(|required| !required.is_empty())
            {
                entry.insert("required".into(), Value::Array(required.clone()));
            }
            all.push(Value::Object(entry));
        }
        for name in &dynamic_only {
            all.push(json!({ "name": name, "dynamic": true }));
        }
        let count = all.len();
        return ToolOutput::Value(json!({
            "category": cat,
            "count": count,
            "tools": all,
            "hint": "tool=<name> returns a tool's full parameter schema; includeSchemas=true returns all of them.",
        }));
    }

    // ── Level 1: category counts only ──
    let mut counts = Map::new();
    for (cat, names) in &merged_categories {
        counts.insert(cat.clone(), json!(names.len()));
    }
    let total = advanced.len() + dynamic_names.len();
    ToolOutput::Value(json!({
        "totalAdvancedTools": total,
        "dynamicTools": dynamic_names.len(),
        "categories": Value::Object(counts),
        "hint": "Drill down: search=<keywords>, category=<name> (tools + param names), tool=<name> (full schema).",
    }))
}

async fn fetch_dynamic_routes(runtime: &Runtime, ctx: &BridgeCtx<'_>) -> Option<DynamicRouteInfo> {
    if ctx.selected.is_none() && ctx.port_override.is_none() {
        return None;
    }
    let result = runtime
        .bridge
        .send_command(
            ctx.bridge_url,
            "_meta/routes",
            &json!({}),
            ctx.agent_id,
            ctx.cancel,
        )
        .await;
    let routes = result
        .get("data")
        .and_then(|data| data.get("routes"))
        .or_else(|| result.get("routes"))
        .and_then(Value::as_array)?;
    let mut names_by_category: HashMap<String, Vec<String>> = HashMap::new();
    for route in routes.iter().filter_map(Value::as_str) {
        if route == "ping" || route.starts_with("_meta/") {
            continue;
        }
        let tool_name = format!("unity_{}", route.replace(['/', '-'], "_"));
        let cat = route.split('/').next().unwrap_or("").to_string();
        if runtime.registry.tool(&tool_name).is_some() {
            // Cached advanced tools and core tools are already in the catalog.
            if runtime
                .registry
                .tool(&tool_name)
                .is_some_and(|spec| spec.tier == "advanced" || spec.tier == "core")
            {
                continue;
            }
        }
        if runtime
            .registry
            .lazy_route_for_tool_name(&tool_name)
            .as_deref()
            != Some(route)
        {
            continue;
        }
        if runtime.registry.core_route_to_tool(route).is_some() {
            continue;
        }
        let entry = names_by_category.entry(cat).or_default();
        if !entry.contains(&tool_name) {
            entry.push(tool_name);
        }
    }
    Some(DynamicRouteInfo { names_by_category })
}

pub(crate) fn js_typeof(value: &Value) -> &'static str {
    match value {
        Value::Null => "object",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) | Value::Object(_) => "object",
    }
}

pub(crate) fn levenshtein(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut previous: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.iter().enumerate() {
        let mut current = vec![i + 1];
        for (j, cb) in b.iter().enumerate() {
            let insertion = current[j] + 1;
            let deletion = previous[j + 1] + 1;
            let substitution = previous[j] + usize::from(ca != cb);
            current.push(insertion.min(deletion).min(substitution));
        }
        previous = current;
    }
    previous[b.len()]
}

pub(crate) fn suggest_similar_tools(input: &str, candidates: &[String]) -> Vec<String> {
    let mut scored: Vec<(usize, String)> = candidates
        .iter()
        .filter_map(|name| {
            let distance = levenshtein(input, name);
            (distance <= 5).then(|| (distance, name.clone()))
        })
        .collect();
    scored.sort_by_key(|(distance, _)| *distance);
    scored.into_iter().take(3).map(|(_, name)| name).collect()
}

#[allow(dead_code)]
fn _is_error_output(output: &ToolOutput) -> bool {
    match output {
        ToolOutput::Value(value) => is_error_text(&format_result(value, false)),
        ToolOutput::Plain(text) => is_error_text(text),
        ToolOutput::Blocks(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn levenshtein_matches_classic_examples() {
        assert_eq!(levenshtein("kitten", "sitting"), 3);
        assert_eq!(levenshtein("", "abc"), 3);
        assert_eq!(levenshtein("same", "same"), 0);
    }

    #[test]
    fn suggestions_are_sorted_and_capped() {
        let candidates = vec![
            "unity_asset_list".to_string(),
            "unity_asset_delete".to_string(),
            "unity_scene_info".to_string(),
        ];
        let suggestions = suggest_similar_tools("unity_asset_lst", &candidates);
        assert_eq!(suggestions[0], "unity_asset_list");
        assert!(suggestions.len() <= 3);
        assert!(suggest_similar_tools("zzzzzzzzzz", &candidates).is_empty());
    }
}
