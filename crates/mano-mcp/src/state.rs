use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use mano_contracts::{
    AgentId, CONTEXT_MARKERS_PER_AGENT, DEFAULT_AGENT_STATE_BYTES, DEFAULT_AGENT_STATE_LIMIT,
    MAX_SELECTION_BYTES, ManoError,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex as AsyncMutex;

struct AgentRecord {
    agent_id: String,
    identity_bytes: usize,
    active_leases: usize,
    selected_instance: Option<Value>,
    selection_required: bool,
    discovery_done: bool,
    pending_selection: Option<u64>,
    context_markers: VecDeque<String>,
    /// Serializes selection/discovery transitions for this agent without holding
    /// a blocking mutex across awaits.
    operation_lock: Arc<AsyncMutex<()>>,
    next_attempt: u64,
}

#[derive(Default)]
struct Inner {
    records: HashMap<String, AgentRecord>,
    order: VecDeque<String>,
    identity_bytes: usize,
    evictions: u64,
    capacity_refusals: u64,
    context_evictions: u64,
    requires_explicit_selection_for_unknown_agents: bool,
}

/// Bounded per-agent routing state. Mirrors the pinned server's store contract:
/// agent ID byte limit, selection metadata limit, inactive-record eviction and
/// context-injection markers (16 per agent).
pub struct AgentStateStore {
    inner: Mutex<Inner>,
    limit: usize,
    byte_limit: usize,
}

/// Active-call lease. While held, the record cannot be evicted.
pub struct AgentLease {
    store: Arc<AgentStateStore>,
    agent_id: String,
}

impl Drop for AgentLease {
    fn drop(&mut self) {
        if let Ok(mut inner) = self.store.inner.lock()
            && let Some(record) = inner.records.get_mut(&self.agent_id)
        {
            record.active_leases = record.active_leases.saturating_sub(1);
        }
    }
}

impl AgentLease {
    pub fn agent_id(&self) -> &str {
        &self.agent_id
    }
}

impl AgentStateStore {
    pub fn new() -> Self {
        Self::with_limits(DEFAULT_AGENT_STATE_LIMIT, DEFAULT_AGENT_STATE_BYTES)
    }

    pub fn with_limits(limit: usize, byte_limit: usize) -> Self {
        Self {
            inner: Mutex::new(Inner::default()),
            limit,
            byte_limit,
        }
    }

    pub fn limit(&self) -> usize {
        self.limit
    }

    pub fn acquire(
        self: &Arc<Self>,
        agent_id: &str,
        create: bool,
    ) -> Result<Option<AgentLease>, ManoError> {
        AgentId::parse(agent_id).map_err(|error| ManoError::InvalidInput(error.to_string()))?;
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| ManoError::Internal("agent state lock poisoned".into()))?;
        if !inner.records.contains_key(agent_id) && !create {
            return Ok(None);
        }
        let bytes = agent_id.len();
        if !inner.records.contains_key(agent_id) {
            self.reserve(&mut inner, 1, bytes as i64, None)?;
            let selection_required = inner.requires_explicit_selection_for_unknown_agents;
            inner.records.insert(
                agent_id.to_string(),
                AgentRecord {
                    agent_id: agent_id.to_string(),
                    identity_bytes: bytes,
                    active_leases: 0,
                    selected_instance: None,
                    selection_required,
                    discovery_done: false,
                    pending_selection: None,
                    context_markers: VecDeque::new(),
                    operation_lock: Arc::new(AsyncMutex::new(())),
                    next_attempt: 0,
                },
            );
            inner.identity_bytes += bytes;
        }
        // Move to most-recent position (matches Map delete/set recency).
        if let Some(position) = inner.order.iter().position(|id| id == agent_id) {
            inner.order.remove(position);
        }
        inner.order.push_back(agent_id.to_string());
        inner
            .records
            .get_mut(agent_id)
            .expect("record exists")
            .active_leases += 1;
        Ok(Some(AgentLease {
            store: Arc::clone(self),
            agent_id: agent_id.to_string(),
        }))
    }

    fn reserve(
        &self,
        inner: &mut Inner,
        count: usize,
        bytes_delta: i64,
        protected: Option<&str>,
    ) -> Result<(), ManoError> {
        let mut remaining_count = inner.records.len() as i64 + count as i64;
        let mut remaining_bytes = inner.identity_bytes as i64 + bytes_delta;
        let mut victims: Vec<String> = Vec::new();
        for id in &inner.order {
            if remaining_count <= self.limit as i64 && remaining_bytes <= self.byte_limit as i64 {
                break;
            }
            let Some(record) = inner.records.get(id) else {
                continue;
            };
            if record.active_leases > 0 || Some(id.as_str()) == protected {
                continue;
            }
            victims.push(id.clone());
            remaining_count -= 1;
            remaining_bytes -= record.identity_bytes as i64;
        }
        if remaining_count > self.limit as i64 || remaining_bytes > self.byte_limit as i64 {
            inner.capacity_refusals += 1;
            return Err(ManoError::Busy(
                "agent_state_capacity: Agent state capacity is busy or this identity exceeds the byte budget. Retry after active requests finish or increase UNITY_MCP_AGENT_STATE_LIMIT / UNITY_MCP_AGENT_STATE_BYTES.".into(),
            ));
        }
        for victim in victims {
            if let Some(record) = inner.records.remove(&victim) {
                inner.identity_bytes = inner.identity_bytes.saturating_sub(record.identity_bytes);
                inner.order.retain(|id| id != &victim);
                inner.evictions += 1;
                inner.requires_explicit_selection_for_unknown_agents = true;
            }
        }
        Ok(())
    }

    pub fn selected_instance(&self, agent_id: &str) -> Option<Value> {
        self.inner
            .lock()
            .ok()
            .and_then(|inner| inner.records.get(agent_id)?.selected_instance.clone())
    }

    pub fn selection_required(&self, agent_id: &str) -> bool {
        self.inner
            .lock()
            .ok()
            .map(|inner| {
                inner
                    .records
                    .get(agent_id)
                    .map(|record| record.selection_required)
                    .unwrap_or(inner.requires_explicit_selection_for_unknown_agents)
            })
            .unwrap_or(false)
    }

    pub fn discovery_done(&self, agent_id: &str) -> bool {
        self.inner
            .lock()
            .ok()
            .and_then(|inner| {
                inner
                    .records
                    .get(agent_id)
                    .map(|record| record.discovery_done)
            })
            .unwrap_or(false)
    }

    pub fn set_discovery_done(&self, agent_id: &str, done: bool) {
        if let Ok(mut inner) = self.inner.lock()
            && let Some(record) = inner.records.get_mut(agent_id)
        {
            record.discovery_done = done;
        }
    }

    pub fn set_selection_required(&self, agent_id: &str, required: bool) {
        if let Ok(mut inner) = self.inner.lock()
            && let Some(record) = inner.records.get_mut(agent_id)
        {
            record.selection_required = required;
        }
    }

    pub fn select(&self, agent_id: &str, instance: Option<Value>) -> Result<(), ManoError> {
        let selection_bytes = match &instance {
            Some(instance) => serde_json::to_string(instance)
                .map_err(|error| ManoError::Internal(error.to_string()))?
                .len(),
            None => 0,
        };
        if selection_bytes > MAX_SELECTION_BYTES {
            return Err(ManoError::Busy(format!(
                "agent_state_metadata_too_large: Selected instance metadata exceeds {MAX_SELECTION_BYTES} UTF-8 bytes; the previous selection is unchanged."
            )));
        }
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| ManoError::Internal("agent state lock poisoned".into()))?;
        let (identity_bytes, agent_len) = {
            let record = inner
                .records
                .get(agent_id)
                .ok_or_else(|| ManoError::Internal(format!("unknown agent record: {agent_id}")))?;
            (record.identity_bytes, record.agent_id.len())
        };
        let new_bytes = agent_len + selection_bytes;
        let delta = new_bytes as i64 - identity_bytes as i64;
        if delta > 0 {
            self.reserve(&mut inner, 0, delta, Some(agent_id))?;
        }
        if let Some(record) = inner.records.get_mut(agent_id) {
            record.identity_bytes = new_bytes;
            record.selected_instance = instance;
            inner.identity_bytes = (inner.identity_bytes as i64 + delta).max(0) as usize;
        }
        Ok(())
    }

    pub fn begin_pending_selection(&self, agent_id: &str) -> Option<u64> {
        let mut inner = self.inner.lock().ok()?;
        let record = inner.records.get_mut(agent_id)?;
        record.next_attempt = record.next_attempt.wrapping_add(1);
        let attempt = record.next_attempt;
        record.pending_selection = Some(attempt);
        Some(attempt)
    }

    pub fn clear_pending_selection(&self, agent_id: &str, attempt: u64) {
        if let Ok(mut inner) = self.inner.lock()
            && let Some(record) = inner.records.get_mut(agent_id)
            && record.pending_selection == Some(attempt)
        {
            record.pending_selection = None;
        }
    }

    pub fn pending_selection(&self, agent_id: &str) -> Option<u64> {
        self.inner
            .lock()
            .ok()
            .and_then(|inner| inner.records.get(agent_id)?.pending_selection)
    }

    pub fn operation_lock(&self, agent_id: &str) -> Option<Arc<AsyncMutex<()>>> {
        self.inner.lock().ok().and_then(|inner| {
            inner
                .records
                .get(agent_id)
                .map(|record| Arc::clone(&record.operation_lock))
        })
    }

    /// Returns None if this target identity already received context injection.
    pub fn begin_context(
        &self,
        agent_id: &str,
        bridge_url: &str,
        project_path: Option<&str>,
    ) -> Option<String> {
        let identity = json!([bridge_url, project_path]);
        let key = hex_sha256(&serde_json::to_string(&identity).unwrap_or_else(|_| "[]".into()));
        let mut inner = self.inner.lock().ok()?;
        let evicted = {
            let record = inner.records.get_mut(agent_id)?;
            if let Some(position) = record
                .context_markers
                .iter()
                .position(|marker| marker == &key)
            {
                let marker = record
                    .context_markers
                    .remove(position)
                    .expect("position valid");
                record.context_markers.push_back(marker);
                return None;
            }
            let evicted = record.context_markers.len() >= CONTEXT_MARKERS_PER_AGENT;
            if evicted {
                record.context_markers.pop_front();
            }
            record.context_markers.push_back(key.clone());
            evicted
        };
        if evicted {
            inner.context_evictions += 1;
        }
        Some(key)
    }

    pub fn forget_context(&self, agent_id: &str, key: &str) {
        if let Ok(mut inner) = self.inner.lock()
            && let Some(record) = inner.records.get_mut(agent_id)
            && let Some(position) = record
                .context_markers
                .iter()
                .position(|marker| marker == key)
        {
            record.context_markers.remove(position);
        }
    }

    pub fn snapshot(&self) -> Value {
        let Ok(inner) = self.inner.lock() else {
            return json!({});
        };
        let mut active_agents = 0usize;
        let mut active_leases = 0usize;
        let mut selections = 0usize;
        let mut pending_selections = 0usize;
        let mut context_markers = 0usize;
        for record in inner.records.values() {
            if record.active_leases > 0 {
                active_agents += 1;
            }
            active_leases += record.active_leases;
            if record.selected_instance.is_some() {
                selections += 1;
            }
            if record.pending_selection.is_some() {
                pending_selections += 1;
            }
            context_markers += record.context_markers.len();
        }
        json!({
            "agents": inner.records.len(),
            "limit": self.limit,
            "identityBytes": inner.identity_bytes,
            "identityByteLimit": self.byte_limit,
            "activeAgents": active_agents,
            "activeLeases": active_leases,
            "selections": selections,
            "pendingSelections": pending_selections,
            "contextMarkers": context_markers,
            "contextMarkersPerAgentLimit": CONTEXT_MARKERS_PER_AGENT,
            "evictions": inner.evictions,
            "capacityRefusals": inner.capacity_refusals,
            "contextEvictions": inner.context_evictions,
            "requiresExplicitSelectionForUnknownAgents": inner.requires_explicit_selection_for_unknown_agents,
        })
    }
}

impl Default for AgentStateStore {
    fn default() -> Self {
        Self::new()
    }
}

fn hex_sha256(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    let mut output = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut output, "{byte:02x}");
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;
    use mano_contracts::MAX_AGENT_ID_BYTES;

    fn store() -> Arc<AgentStateStore> {
        Arc::new(AgentStateStore::with_limits(4, 64 * 1024))
    }

    #[test]
    fn validates_and_evicts_inactive_agents() {
        let store = store();
        let leases: Vec<_> = ["a", "b", "c", "d"]
            .iter()
            .map(|agent| store.acquire(agent, true).unwrap().unwrap())
            .collect();
        // capacity full, all active -> refusal
        assert!(store.acquire("e", true).is_err());
        drop(leases);
        // oldest inactive is evicted
        assert!(store.acquire("e", true).unwrap().is_some());
        assert!(store.selected_instance("a").is_none());
        assert!(store.require_explicit_for_unknown());
        assert!(store.acquire("a", true).unwrap().unwrap().agent_id() == "a");
        assert!(store.selection_required("a"));
    }

    #[test]
    fn selection_metadata_is_bounded_and_updates_bytes() {
        let store = store();
        let _lease = store.acquire("agent", true).unwrap().unwrap();
        store
            .select("agent", Some(json!({"port": 7890, "projectName": "Demo"})))
            .unwrap();
        assert_eq!(store.selected_instance("agent").unwrap()["port"], 7890);
        let huge = json!({"blob": "x".repeat(MAX_SELECTION_BYTES + 1)});
        assert!(store.select("agent", Some(huge)).is_err());
        // previous selection is preserved
        assert_eq!(store.selected_instance("agent").unwrap()["port"], 7890);
    }

    #[test]
    fn context_markers_dedupe_and_evict() {
        let store = store();
        let _lease = store.acquire("agent", true).unwrap().unwrap();
        let marker = store
            .begin_context("agent", "http://127.0.0.1:7890", Some("C:/A"))
            .unwrap();
        assert!(
            store
                .begin_context("agent", "http://127.0.0.1:7890", Some("C:/A"))
                .is_none()
        );
        for index in 0..20 {
            let _ = store.begin_context(
                "agent",
                "http://127.0.0.1:7890",
                Some(&format!("C:/P{index}")),
            );
        }
        let snapshot = store.snapshot();
        assert_eq!(snapshot["contextMarkers"], 16);
        assert_eq!(snapshot["contextEvictions"], 5);
        // forgetting a marker allows re-injection
        store.forget_context("agent", &marker);
        assert!(
            store
                .begin_context("agent", "http://127.0.0.1:7890", Some("C:/P15"))
                .is_none()
        );
        assert!(
            store
                .begin_context("agent", "http://127.0.0.1:7890", Some("C:/A"))
                .is_some()
        );
    }

    #[test]
    fn snapshot_matches_pinned_field_names() {
        let store = store();
        let lease = store.acquire("agent", true).unwrap().unwrap();
        store
            .select(
                "agent",
                Some(json!({"port": 7890, "projectPath": "C:/Demo"})),
            )
            .unwrap();
        let snapshot = store.snapshot();
        for key in [
            "agents",
            "limit",
            "identityBytes",
            "identityByteLimit",
            "activeAgents",
            "activeLeases",
            "selections",
            "pendingSelections",
            "contextMarkers",
            "contextMarkersPerAgentLimit",
            "evictions",
            "capacityRefusals",
            "contextEvictions",
            "requiresExplicitSelectionForUnknownAgents",
        ] {
            assert!(snapshot.get(key).is_some(), "missing {key}");
        }
        assert_eq!(snapshot["activeAgents"], 1);
        assert_eq!(snapshot["selections"], 1);
        drop(lease);
        assert_eq!(store.snapshot()["activeAgents"], 0);
    }

    #[test]
    fn oversized_agents_are_refused() {
        let store = store();
        assert!(
            store
                .acquire(&"a".repeat(MAX_AGENT_ID_BYTES + 1), true)
                .is_err()
        );
    }

    impl AgentStateStore {
        fn require_explicit_for_unknown(&self) -> bool {
            self.snapshot()["requiresExplicitSelectionForUnknownAgents"] == true
        }
    }
}
