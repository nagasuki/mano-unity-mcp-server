use std::path::PathBuf;
use std::time::Duration;

use mano_contracts::{
    DEFAULT_AGENT_STATE_BYTES, DEFAULT_AGENT_STATE_LIMIT, DEFAULT_EDITOR_BRIDGE_TIMEOUT_MS,
    DEFAULT_HTTP_RESPONSE_LIMIT, DEFAULT_QUEUE_POLL_TIMEOUT_MS, DEFAULT_RESPONSE_HARD_LIMIT,
    DEFAULT_RESPONSE_SOFT_LIMIT,
};

/// Runtime configuration read from the same environment variables as the
/// pinned server, with safe bounded fallbacks. No setting writes to stdout.
#[derive(Clone)]
pub struct Config {
    pub editor_bridge_host: String,
    pub editor_bridge_port: u16,
    pub port_range_start: u16,
    pub port_range_end: u16,
    pub editor_bridge_timeout: Duration,
    pub http_response_limit_bytes: usize,
    pub queue_poll_interval: Duration,
    pub queue_poll_max: Duration,
    pub queue_poll_timeout: Duration,
    pub instance_registry_path: PathBuf,
    pub registry_staleness_timeout: Duration,
    pub unity_hub_path: PathBuf,
    /// New-style standalone Unity CLI (v1.x). Used only as a documented
    /// read-only fallback when the legacy Unity Hub CLI is unavailable or no
    /// longer supports the legacy commands.
    pub unity_cli_path: Option<PathBuf>,
    pub agent_state_limit: usize,
    pub agent_state_bytes: usize,
    pub response_soft_limit_bytes: usize,
    pub response_hard_limit_bytes: usize,
    pub compact_tools: bool,
    pub pretty_json: bool,
    /// Optional launch token for a managed worker bridge. Supplied from
    /// `MANO_WORKER_TOKEN` by the supervisor (never logged or printed).
    pub worker_token: Option<String>,
    /// Registered project used automatically by MCP calls that do not pass
    /// `_meta.project` or a port. An open interactive Editor for the project is
    /// preferred; otherwise the supervisor starts a managed headless worker.
    pub default_project: Option<String>,
}

impl std::fmt::Debug for Config {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Config")
            .field("editor_bridge_host", &self.editor_bridge_host)
            .field("editor_bridge_port", &self.editor_bridge_port)
            .field("port_range", &(self.port_range_start, self.port_range_end))
            .field("editor_bridge_timeout", &self.editor_bridge_timeout)
            .field("http_response_limit_bytes", &self.http_response_limit_bytes)
            .field("agent_state_limit", &self.agent_state_limit)
            .field("agent_state_bytes", &self.agent_state_bytes)
            .field(
                "worker_token",
                &self.worker_token.as_ref().map(|_| "<redacted>"),
            )
            .finish_non_exhaustive()
    }
}

impl Config {
    pub fn from_env() -> Self {
        let editor_bridge_host =
            env_string("UNITY_BRIDGE_HOST").unwrap_or_else(|| "127.0.0.1".to_string());
        let editor_bridge_port = env_u16("UNITY_BRIDGE_PORT", 7890);
        let port_range_start = env_u16("UNITY_PORT_RANGE_START", 7890);
        let port_range_end = env_u16("UNITY_PORT_RANGE_END", 7899);

        let http_response_limit_bytes = bounded_usize(
            "UNITY_HTTP_RESPONSE_LIMIT",
            DEFAULT_HTTP_RESPONSE_LIMIT,
            1024,
        );
        let hard = bounded_usize(
            "UNITY_RESPONSE_HARD_LIMIT",
            DEFAULT_RESPONSE_HARD_LIMIT,
            1024,
        );
        let soft =
            bounded_usize("UNITY_RESPONSE_SOFT_LIMIT", DEFAULT_RESPONSE_SOFT_LIMIT, 1).min(hard);

        let default_registry = default_registry_path();
        let instance_registry_path = env_string("UNITY_INSTANCE_REGISTRY")
            .map(PathBuf::from)
            .unwrap_or(default_registry);

        let default_hub = default_hub_path();
        let unity_hub_path = env_string("UNITY_HUB_PATH")
            .map(PathBuf::from)
            .unwrap_or(default_hub);
        let unity_cli_path = env_string("UNITY_CLI_PATH")
            .map(PathBuf::from)
            .or_else(default_unity_cli_path);

        Self {
            editor_bridge_host,
            editor_bridge_port,
            port_range_start,
            port_range_end,
            editor_bridge_timeout: Duration::from_millis(env_u64(
                "UNITY_BRIDGE_TIMEOUT",
                DEFAULT_EDITOR_BRIDGE_TIMEOUT_MS,
            )),
            http_response_limit_bytes,
            queue_poll_interval: Duration::from_millis(env_u64("UNITY_QUEUE_POLL_INTERVAL", 150)),
            queue_poll_max: Duration::from_millis(env_u64("UNITY_QUEUE_POLL_MAX", 500)),
            queue_poll_timeout: Duration::from_millis(env_u64(
                "UNITY_QUEUE_POLL_TIMEOUT",
                DEFAULT_QUEUE_POLL_TIMEOUT_MS,
            )),
            instance_registry_path,
            registry_staleness_timeout: Duration::from_millis(env_u64(
                "UNITY_REGISTRY_STALENESS_TIMEOUT",
                300_000,
            )),
            unity_hub_path,
            unity_cli_path,
            agent_state_limit: bounded_usize(
                "UNITY_MCP_AGENT_STATE_LIMIT",
                DEFAULT_AGENT_STATE_LIMIT,
                1,
            )
            .min(65_536),
            agent_state_bytes: bounded_usize(
                "UNITY_MCP_AGENT_STATE_BYTES",
                DEFAULT_AGENT_STATE_BYTES,
                1024,
            ),
            response_soft_limit_bytes: soft,
            response_hard_limit_bytes: hard,
            compact_tools: env_string("UNITY_MCP_COMPACT_TOOLS").as_deref() == Some("1"),
            pretty_json: env_string("UNITY_MCP_PRETTY_JSON").as_deref() == Some("1"),
            worker_token: env_string("MANO_WORKER_TOKEN"),
            default_project: env_string("MANO_DEFAULT_PROJECT")
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
        }
    }

    pub fn bridge_url(&self, port: u16) -> String {
        format!("http://{}:{}", self.editor_bridge_host, port)
    }

    pub fn default_bridge_url(&self) -> String {
        self.bridge_url(self.editor_bridge_port)
    }

    pub fn default_port_range(&self) -> impl Iterator<Item = u16> {
        self.port_range_start..=self.port_range_end
    }
}

impl Default for Config {
    fn default() -> Self {
        Self::from_env()
    }
}

fn env_string(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

fn env_u64(name: &str, fallback: u64) -> u64 {
    match std::env::var(name) {
        Ok(raw) => raw
            .trim()
            .parse::<u64>()
            .ok()
            .filter(|value| *value > 0)
            .unwrap_or(fallback),
        Err(_) => fallback,
    }
}

fn env_u16(name: &str, fallback: u16) -> u16 {
    let value = env_u64(name, u64::from(fallback));
    u16::try_from(value).unwrap_or(fallback)
}

fn bounded_usize(name: &str, fallback: usize, minimum: usize) -> usize {
    let raw = match std::env::var(name) {
        Ok(raw) => raw,
        Err(_) => return fallback,
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        eprintln!("[MCP] Invalid {name}; using {fallback} bytes (minimum {minimum}).");
        return fallback;
    }
    match trimmed.parse::<usize>() {
        Ok(value) if value >= minimum => value,
        _ => {
            eprintln!("[MCP] Invalid {name}; using {fallback} bytes (minimum {minimum}).");
            fallback
        }
    }
}

fn home_dir() -> PathBuf {
    env_string("HOME")
        .or_else(|| env_string("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn default_registry_path() -> PathBuf {
    if cfg!(target_os = "windows") {
        let local = env_string("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home_dir().join("AppData").join("Local"));
        local.join("UnityMCP").join("instances.json")
    } else {
        home_dir()
            .join(".local")
            .join("share")
            .join("UnityMCP")
            .join("instances.json")
    }
}

fn default_hub_path() -> PathBuf {
    if cfg!(target_os = "windows") {
        PathBuf::from(r"C:\Program Files\Unity Hub\Unity Hub.exe")
    } else if cfg!(target_os = "macos") {
        PathBuf::from("/Applications/Unity Hub.app/Contents/MacOS/Unity Hub")
    } else {
        PathBuf::from("unityhub")
    }
}

fn default_unity_cli_path() -> Option<PathBuf> {
    if cfg!(target_os = "windows") {
        let local = env_string("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home_dir().join("AppData").join("Local"));
        Some(local.join("Unity").join("bin").join("unity.exe"))
    } else {
        None
    }
}

/// Shared by tests in this crate that mutate process environment variables.
/// Windows tests run in one process; this keeps env edits from racing.
pub static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bridge_urls_are_loopback_without_trailing_slash() {
        let mut config = Config::from_env();
        config.editor_bridge_host = "127.0.0.1".into();
        config.editor_bridge_port = 7891;
        assert_eq!(config.bridge_url(7891), "http://127.0.0.1:7891");
        assert_eq!(config.default_bridge_url(), "http://127.0.0.1:7891");
        assert_eq!(config.bridge_url(7890), "http://127.0.0.1:7890");
    }

    #[test]
    fn soft_limit_never_exceeds_hard_limit() {
        // Hold the env lock through the whole test to avoid cross-test interference.
        let _guard = ENV_LOCK.lock().unwrap();
        let old_soft = std::env::var("UNITY_RESPONSE_SOFT_LIMIT").ok();
        let old_hard = std::env::var("UNITY_RESPONSE_HARD_LIMIT").ok();
        unsafe {
            std::env::set_var("UNITY_RESPONSE_SOFT_LIMIT", "9000000");
            std::env::set_var("UNITY_RESPONSE_HARD_LIMIT", "4096");
        }
        let config = Config::from_env();
        assert_eq!(config.response_hard_limit_bytes, 4096);
        assert_eq!(config.response_soft_limit_bytes, 4096);
        if let Some(value) = old_soft {
            unsafe { std::env::set_var("UNITY_RESPONSE_SOFT_LIMIT", value) };
        } else {
            unsafe { std::env::remove_var("UNITY_RESPONSE_SOFT_LIMIT") };
        }
        if let Some(value) = old_hard {
            unsafe { std::env::set_var("UNITY_RESPONSE_HARD_LIMIT", value) };
        } else {
            unsafe { std::env::remove_var("UNITY_RESPONSE_HARD_LIMIT") };
        }
    }

    #[test]
    fn bounded_usize_rejects_non_digits_and_below_minimum() {
        let _guard = ENV_LOCK.lock().unwrap();
        let old = std::env::var("UNITY_TEST_BOUND").ok();
        unsafe { std::env::set_var("UNITY_TEST_BOUND", "abc") };
        assert_eq!(bounded_usize("UNITY_TEST_BOUND", 10, 1), 10);
        unsafe { std::env::set_var("UNITY_TEST_BOUND", "0") };
        assert_eq!(bounded_usize("UNITY_TEST_BOUND", 10, 1), 10);
        unsafe { std::env::set_var("UNITY_TEST_BOUND", "1024") };
        assert_eq!(bounded_usize("UNITY_TEST_BOUND", 10, 1), 1024);
        if let Some(value) = old {
            unsafe { std::env::set_var("UNITY_TEST_BOUND", value) };
        } else {
            unsafe { std::env::remove_var("UNITY_TEST_BOUND") };
        }
    }
}
