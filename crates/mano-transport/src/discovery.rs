use std::collections::{HashMap, HashSet};
use std::time::Duration;

use futures_util::future::join_all;
use mano_contracts::MAX_CACHED_BRIDGE_ENDPOINTS;
use serde_json::{Map, Value, json};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use tokio_util::sync::CancellationToken;

use crate::bridge::BridgeClient;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeStatus {
    Bridge,
    Unrecognized,
    Unavailable,
}

#[derive(Debug, Clone)]
pub struct ProbeOutcome {
    pub status: ProbeStatus,
    pub info: Option<Value>,
}

impl ProbeOutcome {
    fn unavailable() -> Self {
        Self {
            status: ProbeStatus::Unavailable,
            info: None,
        }
    }
}

/// Normalize a `/api/ping` payload exactly like the pinned server's
/// `bridgeIdentity`. Returns None for unrelated services and malformed data.
pub fn bridge_identity(data: &Value) -> Option<Value> {
    let object = data.as_object()?;
    if object
        .get("status")
        .is_some_and(|status| status.as_str() != Some("ok"))
    {
        return None;
    }
    if object.get("success").and_then(Value::as_bool) == Some(false)
        || object.get("error").is_some_and(truthy)
    {
        return None;
    }
    let project_name =
        identity_text(object.get("projectName")).or_else(|| identity_text(object.get("project")));
    let project_path = identity_text(object.get("projectPath"));
    let unity_version = identity_text(object.get("unityVersion"))
        .or_else(|| identity_text(object.get("version")))?;
    if project_name.is_none() && project_path.is_none() {
        return None;
    }

    let mut normalized = Map::new();
    if let Some(name) = project_name {
        normalized.insert("projectName".into(), Value::String(name));
    }
    if let Some(path) = project_path {
        normalized.insert("projectPath".into(), Value::String(path));
    }
    normalized.insert("unityVersion".into(), Value::String(unity_version));
    normalized.insert(
        "isClone".into(),
        Value::Bool(object.get("isClone").and_then(Value::as_bool) == Some(true)),
    );
    normalized.insert(
        "cloneIndex".into(),
        json!(
            object
                .get("cloneIndex")
                .and_then(Value::as_i64)
                .unwrap_or(-1)
        ),
    );
    if let Some(value) = object.get("isVirtualPlayer").and_then(Value::as_bool) {
        normalized.insert("isVirtualPlayer".into(), Value::Bool(value));
    }
    if let Some(value) = identity_text(object.get("mainProjectPath")) {
        normalized.insert("mainProjectPath".into(), Value::String(value));
    }
    if let Some(value) = identity_text(object.get("virtualPlayerId")) {
        normalized.insert("virtualPlayerId".into(), Value::String(value));
    }
    if let Some(value) = object.get("protocolVersion").and_then(Value::as_i64) {
        normalized.insert("protocolVersion".into(), json!(value));
    }
    if let Some(value) = identity_text(object.get("pluginVersion")) {
        normalized.insert("pluginVersion".into(), Value::String(value));
    }
    Some(Value::Object(normalized))
}

fn identity_text(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(object) => !object.is_empty(),
    }
}

pub fn same_project(info: &Value, selected: &Value) -> bool {
    let info_path = info
        .get("projectPath")
        .and_then(Value::as_str)
        .unwrap_or("");
    let selected_path = selected
        .get("projectPath")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !info_path.is_empty() && !selected_path.is_empty() {
        return info_path == selected_path;
    }
    let info_name = info
        .get("projectName")
        .and_then(Value::as_str)
        .unwrap_or("");
    let selected_name = selected
        .get("projectName")
        .and_then(Value::as_str)
        .unwrap_or("");
    !info_name.is_empty() && info_name == selected_name
}

/// Normalizes a Unity project path for identity comparisons across the plugin
/// (forward slashes, `D:/Game`) and the catalog (`\\?\D:\Game`).
pub fn normalize_project_path(path: &str) -> String {
    let mut text = path.trim().replace('/', "\\");
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        text = rest.to_string();
    }
    while text.len() > 3 && text.ends_with('\\') {
        text.pop();
    }
    text.to_lowercase()
}

fn project_slug(name: &str) -> String {
    let mut slug = String::new();
    let mut pending_separator = false;
    for ch in name.trim().chars() {
        if ch.is_alphanumeric() {
            if pending_separator && !slug.is_empty() {
                slug.push('-');
            }
            pending_separator = false;
            slug.extend(ch.to_lowercase());
        } else {
            pending_separator = true;
        }
    }
    slug
}

/// True when a live bridge instance belongs to the named project. Paths win
/// when both sides provide one; otherwise normalized display names and folder
/// names ("Monster Delicious" vs "monster-delicious") are compared.
pub fn instance_matches_project(
    instance: &Value,
    project_name: &str,
    project_path: Option<&str>,
) -> bool {
    let instance_path = instance
        .get("projectPath")
        .and_then(Value::as_str)
        .unwrap_or("");
    if let Some(expected_path) = project_path.filter(|path| !path.trim().is_empty())
        && !instance_path.trim().is_empty()
        && normalize_project_path(instance_path) == normalize_project_path(expected_path)
    {
        return true;
    }
    let instance_name = instance
        .get("projectName")
        .and_then(Value::as_str)
        .unwrap_or("");
    let instance_slug = project_slug(instance_name);
    if !instance_slug.is_empty() && instance_slug == project_slug(project_name) {
        return true;
    }
    project_path.is_some_and(|path| {
        let folder = path
            .trim_end_matches(['/', '\\'])
            .rsplit(['/', '\\'])
            .find(|part| !part.is_empty());
        folder.is_some_and(|folder| {
            !instance_slug.is_empty() && project_slug(folder) == instance_slug
        })
    })
}

pub async fn probe_instance(
    client: &BridgeClient,
    host: &str,
    port: u16,
    cancel: Option<&CancellationToken>,
) -> ProbeOutcome {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return ProbeOutcome {
            status: ProbeStatus::Unavailable,
            info: None,
        };
    }
    let url = format!("http://{host}:{port}/api/ping");
    let request = client.http_client().get(url).send();
    let response = match tokio::time::timeout(Duration::from_secs(2), request).await {
        Ok(Ok(response)) => response,
        _ => return ProbeOutcome::unavailable(),
    };
    if !response.status().is_success() {
        return ProbeOutcome::unavailable();
    }
    let body_limit = client.config().http_response_limit_bytes;
    let body = match tokio::time::timeout(Duration::from_secs(2), response.bytes()).await {
        Ok(Ok(bytes)) if bytes.len() <= body_limit => bytes,
        _ => return ProbeOutcome::unavailable(),
    };
    let info = serde_json::from_slice::<Value>(&body)
        .ok()
        .and_then(|value| bridge_identity(&value));
    ProbeOutcome {
        status: if info.is_some() {
            ProbeStatus::Bridge
        } else {
            ProbeStatus::Unrecognized
        },
        info,
    }
}

pub fn read_registry_file(path: &std::path::Path) -> Vec<Value> {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(_) => return Vec::new(),
    };
    let raw = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    match serde_json::from_str::<Value>(raw) {
        Ok(Value::Array(items)) => items,
        _ => Vec::new(),
    }
}

pub fn is_registry_entry_stale(entry: &Value, now: OffsetDateTime, timeout: Duration) -> bool {
    let timestamp = entry
        .get("lastSeen")
        .or_else(|| entry.get("registeredAt"))
        .and_then(Value::as_str);
    let Some(timestamp) = timestamp else {
        return true;
    };
    let Ok(parsed) = OffsetDateTime::parse(timestamp, &Rfc3339) else {
        return true;
    };
    now - parsed > timeout
}

fn entry_port(entry: &Value) -> Option<u16> {
    entry
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|port| u16::try_from(port).ok())
        .filter(|port| *port > 0)
}

fn live_registry_instance(entry: &Value, info: &Value) -> Value {
    let Some(info_object) = info.as_object() else {
        return entry.clone();
    };
    let mut object = entry.as_object().cloned().unwrap_or_default();
    let port = entry_port(entry);
    if let Some(port) = port {
        object.insert("port".into(), json!(port));
    }
    let project_name = info_object
        .get("projectName")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| port.map(|port| format!("Unknown (port {port})")));
    if let Some(name) = project_name {
        object.insert("projectName".into(), Value::String(name));
    }
    for key in [
        "projectPath",
        "unityVersion",
        "isClone",
        "cloneIndex",
        "isVirtualPlayer",
        "mainProjectPath",
        "virtualPlayerId",
        "protocolVersion",
        "pluginVersion",
    ] {
        if let Some(value) = info_object.get(key) {
            object.insert(key.into(), value.clone());
        } else {
            object.remove(key);
        }
    }
    // The plugin registry entry carries the editor process id; the ping payload
    // repeats it. Keep the entry's value when a busy/older plugin omits it.
    if let Some(process_id) = info_object.get("processId") {
        object.insert("processId".into(), process_id.clone());
    }
    object.insert("alive".into(), Value::Bool(true));
    object.insert("source".into(), Value::String("registry".into()));
    Value::Object(object)
}

fn scanned_instance(port: u16, info: Option<&Value>) -> Value {
    let info_object = info.and_then(Value::as_object);
    let mut object = Map::new();
    object.insert("port".into(), json!(port));
    object.insert(
        "projectName".into(),
        Value::String(
            info_object
                .and_then(|info| info.get("projectName"))
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("Unknown (port {port})")),
        ),
    );
    object.insert(
        "projectPath".into(),
        Value::String(
            info_object
                .and_then(|info| info.get("projectPath"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        ),
    );
    object.insert(
        "unityVersion".into(),
        Value::String(
            info_object
                .and_then(|info| info.get("unityVersion"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        ),
    );
    object.insert(
        "isClone".into(),
        Value::Bool(
            info_object
                .and_then(|info| info.get("isClone"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
        ),
    );
    object.insert(
        "cloneIndex".into(),
        json!(
            info_object
                .and_then(|info| info.get("cloneIndex"))
                .and_then(Value::as_i64)
                .unwrap_or(-1)
        ),
    );
    if let Some(info) = info_object {
        for key in [
            "isVirtualPlayer",
            "mainProjectPath",
            "virtualPlayerId",
            "protocolVersion",
            "pluginVersion",
            "processId",
        ] {
            if let Some(value) = info.get(key) {
                object.insert(key.into(), value.clone());
            }
        }
    }
    object.insert("alive".into(), Value::Bool(true));
    object.insert("source".into(), Value::String("portscan".into()));
    Value::Object(object)
}

/// Result of one discovery attempt, including the per-port probe cache so
/// callers can reuse observations without issuing duplicate pings.
#[derive(Debug, Clone)]
pub struct DiscoverySnapshot {
    pub instances: Vec<Value>,
    pub busy_instances: Vec<Value>,
    pub probes: HashMap<u16, ProbeOutcome>,
    pub registry_entries: Vec<Value>,
}

pub async fn discover(
    client: &BridgeClient,
    cancel: Option<&CancellationToken>,
    include_busy: bool,
) -> DiscoverySnapshot {
    let config = client.config();
    let host = config.editor_bridge_host.clone();
    let registry_entries = read_registry_file(&config.instance_registry_path);
    let mut probes: HashMap<u16, ProbeOutcome> = HashMap::new();

    // Step 1: validate registry entries concurrently.
    let registry_ports: Vec<(u16, Value)> = registry_entries
        .iter()
        .filter_map(|entry| entry_port(entry).map(|port| (port, entry.clone())))
        .collect();
    let unique_ports: Vec<u16> = {
        let mut seen = HashSet::new();
        registry_ports
            .iter()
            .filter_map(|(port, _)| seen.insert(*port).then_some(*port))
            .collect()
    };
    let probe_futures = unique_ports
        .iter()
        .map(|port| async { probe_instance(client, &host, *port, cancel).await });
    let probe_results = join_all(probe_futures).await;
    for (port, outcome) in unique_ports.iter().zip(probe_results) {
        probes.insert(*port, outcome);
    }

    let mut instances: Vec<Value> = Vec::new();
    for (port, entry) in &registry_ports {
        if let Some(outcome) = probes.get(port)
            && let Some(info) = &outcome.info
        {
            instances.push(live_registry_instance(entry, info));
        }
    }

    // Step 2: scan unclaimed ports in the configured range.
    let live_ports: HashSet<u16> = instances
        .iter()
        .filter_map(|instance| instance.get("port").and_then(Value::as_u64))
        .filter_map(|port| u16::try_from(port).ok())
        .collect();
    let scan_ports: Vec<u16> = config
        .default_port_range()
        .filter(|port| !live_ports.contains(port))
        .collect();
    // Use the probe cache for ports already probed above, and ping the rest once.
    let uncached_ports: Vec<u16> = scan_ports
        .iter()
        .filter(|port| !probes.contains_key(port))
        .copied()
        .collect();
    let uncached_futures = uncached_ports
        .iter()
        .map(|port| async { probe_instance(client, &host, *port, cancel).await });
    let uncached_results = join_all(uncached_futures).await;
    for (port, outcome) in uncached_ports.iter().zip(uncached_results) {
        probes.insert(*port, outcome);
    }
    for port in scan_ports {
        if let Some(outcome) = probes.get(&port)
            && let Some(info) = &outcome.info
        {
            instances.push(scanned_instance(port, Some(info)));
        }
    }

    // Step 3: fresh registry entries that did not answer (likely compiling/busy),
    // distinct from responsive editors and unrelated services.
    let mut busy_instances = Vec::new();
    if include_busy {
        let now = OffsetDateTime::now_utc();
        let stale_timeout = config.registry_staleness_timeout;
        let candidates: Vec<Value> = registry_entries
            .iter()
            .filter(|entry| {
                let Some(port) = entry_port(entry) else {
                    return false;
                };
                if instances.iter().any(|instance| {
                    let same_port =
                        instance.get("port").and_then(Value::as_u64) == Some(u64::from(port));
                    let entry_path = entry
                        .get("projectPath")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let instance_path = instance
                        .get("projectPath")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    same_port || (!entry_path.is_empty() && instance_path == entry_path)
                }) {
                    return false;
                }
                !is_registry_entry_stale(entry, now, stale_timeout)
            })
            .cloned()
            .collect();
        for entry in candidates {
            let Some(port) = entry_port(&entry) else {
                continue;
            };
            let unavailable = match probes.get(&port) {
                Some(outcome) => outcome.status == ProbeStatus::Unavailable,
                None => {
                    let outcome = probe_instance(client, &host, port, cancel).await;
                    let is_unavailable = outcome.status == ProbeStatus::Unavailable;
                    probes.insert(port, outcome);
                    is_unavailable
                }
            };
            if unavailable {
                busy_instances.push(entry);
            }
        }
    }

    DiscoverySnapshot {
        instances,
        busy_instances,
        probes,
        registry_entries,
    }
}

pub async fn discover_instances(
    client: &BridgeClient,
    cancel: Option<&CancellationToken>,
) -> Vec<Value> {
    discover(client, cancel, false).await.instances
}

pub async fn find_busy_registry_entries(
    client: &BridgeClient,
    instances: &[Value],
    probes: &mut HashMap<u16, ProbeOutcome>,
    cancel: Option<&CancellationToken>,
) -> Vec<Value> {
    let config = client.config();
    let host = config.editor_bridge_host.clone();
    let registry = read_registry_file(&config.instance_registry_path);
    let now = OffsetDateTime::now_utc();
    let candidates: Vec<Value> = registry
        .iter()
        .filter(|entry| {
            let Some(port) = entry_port(entry) else {
                return false;
            };
            if instances.iter().any(|instance| {
                instance.get("port").and_then(Value::as_u64) == Some(u64::from(port))
            }) {
                return false;
            }
            !is_registry_entry_stale(entry, now, config.registry_staleness_timeout)
        })
        .cloned()
        .collect();
    let mut busy = Vec::new();
    for entry in candidates {
        let Some(port) = entry_port(&entry) else {
            continue;
        };
        let status = match probes.get(&port) {
            Some(outcome) => outcome.status,
            None => {
                let outcome = probe_instance(client, &host, port, cancel).await;
                let status = outcome.status;
                probes.insert(port, outcome);
                status
            }
        };
        if status == ProbeStatus::Unavailable {
            busy.push(entry);
        }
    }
    busy
}

pub async fn probe_default_port(
    client: &BridgeClient,
    cancel: Option<&CancellationToken>,
) -> Option<Value> {
    let port = client.config().editor_bridge_port;
    let host = client.config().editor_bridge_host.clone();
    let outcome = probe_instance(client, &host, port, cancel).await;
    outcome.info.map(|info| {
        let mut instance = scanned_instance(port, Some(&info));
        if let Some(object) = instance.as_object_mut() {
            object.insert("source".into(), Value::String("default".into()));
        }
        instance
    })
}

/// Keeps the endpoint cache bounded and available to supervisor code.
pub fn bounded_cache_insert<V>(map: &mut HashMap<String, V>, key: String, value: V) {
    if map.len() >= MAX_CACHED_BRIDGE_ENDPOINTS
        && !map.contains_key(&key)
        && let Some(oldest) = map.keys().next().cloned()
    {
        map.remove(&oldest);
    }
    map.insert(key, value);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn identity_requires_unity_fields() {
        let valid = json!({
            "status": "ok",
            "projectName": "Demo",
            "projectPath": "C:/Demo",
            "unityVersion": "6000.6.0f1",
            "protocolVersion": 2
        });
        let normalized = bridge_identity(&valid).unwrap();
        assert_eq!(normalized["projectName"], "Demo");
        assert_eq!(normalized["cloneIndex"], -1);
        assert_eq!(normalized["isClone"], false);
        assert_eq!(normalized["protocolVersion"], 2);

        assert!(bridge_identity(&json!({ "status": "ok", "projectName": "Demo" })).is_none());
        assert!(
            bridge_identity(
                &json!({ "error": "nope", "projectName": "Demo", "unityVersion": "6" })
            )
            .is_none()
        );
        assert!(
            bridge_identity(
                &json!({ "status": "down", "projectName": "Demo", "unityVersion": "6" })
            )
            .is_none()
        );
        assert!(
            bridge_identity(&json!({ "status": "ok", "project": "Demo", "version": "6000.0.0f1" }))
                .is_some()
        );
    }

    #[test]
    fn identity_handles_optional_virtual_player_fields() {
        let normalized = bridge_identity(&json!({
            "projectName": "Demo",
            "unityVersion": "6000.6.0f1",
            "isClone": true,
            "cloneIndex": 2,
            "isVirtualPlayer": true,
            "mainProjectPath": "C:/Demo",
            "virtualPlayerId": "vp-1",
            "pluginVersion": "2.41.5"
        }))
        .unwrap();
        assert_eq!(normalized["isClone"], true);
        assert_eq!(normalized["cloneIndex"], 2);
        assert_eq!(normalized["isVirtualPlayer"], true);
        assert_eq!(normalized["virtualPlayerId"], "vp-1");
        assert_eq!(normalized["pluginVersion"], "2.41.5");
    }

    #[test]
    fn same_project_prefers_paths_then_names() {
        let a = json!({"projectName": "A", "projectPath": "C:/A"});
        let b = json!({"projectName": "Renamed", "projectPath": "C:/A"});
        let c = json!({"projectName": "A"});
        let d = json!({"projectName": "B", "projectPath": "C:/Renamed"});
        assert!(same_project(&a, &b));
        assert!(!same_project(&c, &d));
        // A known name on one side and a different existing path on the other
        // still falls back to name comparison, matching the pinned implementation.
        assert!(same_project(
            &c,
            &json!({"projectName": "A", "projectPath": "C:/Renamed"})
        ));
        assert!(same_project(
            &json!({"projectName": "A"}),
            &json!({"projectName": "A"})
        ));
        assert!(!same_project(
            &json!({"projectName": "A"}),
            &json!({"projectName": "B"})
        ));
    }

    #[test]
    fn registry_staleness_uses_last_seen_or_registered_at() {
        let now = OffsetDateTime::parse("2026-12-23T12:00:00Z", &Rfc3339).unwrap();
        let fresh = json!({"lastSeen": "2026-12-23T11:58:00Z"});
        let stale = json!({"lastSeen": "2026-12-23T11:50:00Z"});
        let fallback = json!({"registeredAt": "2026-12-23T11:59:00Z"});
        let malformed = json!({"lastSeen": "not-a-date"});
        let none = json!({});
        assert!(!is_registry_entry_stale(
            &fresh,
            now,
            Duration::from_secs(300)
        ));
        assert!(is_registry_entry_stale(
            &stale,
            now,
            Duration::from_secs(300)
        ));
        assert!(!is_registry_entry_stale(
            &fallback,
            now,
            Duration::from_secs(300)
        ));
        assert!(is_registry_entry_stale(
            &malformed,
            now,
            Duration::from_secs(300)
        ));
        assert!(is_registry_entry_stale(
            &none,
            now,
            Duration::from_secs(300)
        ));
    }

    #[test]
    fn registry_reader_handles_bom_and_non_array() {
        let dir = std::env::temp_dir().join(format!("mano-registry-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("instances.json");
        std::fs::write(&path, "\u{feff}[{\"port\":7890}]").unwrap();
        assert_eq!(read_registry_file(&path).len(), 1);
        std::fs::write(&path, "{\"port\":7890}").unwrap();
        assert!(read_registry_file(&path).is_empty());
        std::fs::write(&path, "not json").unwrap();
        assert!(read_registry_file(&path).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
