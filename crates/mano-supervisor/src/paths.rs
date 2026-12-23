use std::path::PathBuf;

use sha2::{Digest, Sha256};

/// User-scoped state directory for the supervisor daemon. Tests can isolate the
/// daemon via `MANO_SUPERVISOR_DIR`; worker launch manifests still live in the
/// plugin-validated private worker root below LocalAppData.
pub fn supervisor_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("MANO_SUPERVISOR_DIR")
        && !dir.trim().is_empty()
    {
        return PathBuf::from(dir);
    }
    local_app_data().join("ManoStudio").join("ManoUnityMCP")
}

pub fn daemon_info_path() -> PathBuf {
    supervisor_dir().join("daemon.json")
}

pub fn daemon_log_path() -> PathBuf {
    supervisor_dir().join("daemon.log")
}

pub fn diagnostics_dir() -> PathBuf {
    supervisor_dir().join("diagnostics")
}

/// The plugin enforces this fixed user-scoped worker directory, so the
/// supervisor must write manifests there even when its own daemon state is
/// redirected for tests.
pub fn worker_dir() -> PathBuf {
    local_app_data()
        .join("ManoStudio")
        .join("ManoUnityMCP")
        .join("workers")
}

pub fn local_app_data() -> PathBuf {
    if cfg!(target_os = "windows")
        && let Ok(local) = std::env::var("LOCALAPPDATA")
        && !local.trim().is_empty()
    {
        return PathBuf::from(local);
    }
    if let Ok(home) = std::env::var("HOME")
        && !home.trim().is_empty()
    {
        return PathBuf::from(home).join(".local").join("share");
    }
    if let Ok(profile) = std::env::var("USERPROFILE")
        && !profile.trim().is_empty()
    {
        return PathBuf::from(profile).join("AppData").join("Local");
    }
    PathBuf::from(".")
}

/// Per-user pipe name; an optional instance suffix lets tests run an isolated
/// daemon without touching the user's normal supervisor.
pub fn pipe_name() -> String {
    let user = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "user".to_string());
    let digest = Sha256::digest(user.to_ascii_lowercase().as_bytes());
    let mut hex = String::new();
    for byte in digest.iter().take(8) {
        hex.push_str(&format!("{byte:02x}"));
    }
    let instance = std::env::var("MANO_SUPERVISOR_INSTANCE").unwrap_or_default();
    if cfg!(target_os = "windows") {
        if instance.is_empty() {
            format!(r"\\.\pipe\mano-unity-supervisor-v1-{hex}")
        } else {
            let safe: String = instance
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
                .take(32)
                .collect();
            format!(r"\\.\pipe\mano-unity-supervisor-v1-{hex}-{safe}")
        }
    } else if instance.is_empty() {
        format!("/tmp/mano-unity-supervisor-v1-{hex}.sock")
    } else {
        format!("/tmp/mano-unity-supervisor-v1-{hex}-{instance}.sock")
    }
}

pub fn editor_pattern() -> String {
    if let Ok(pattern) = std::env::var("MANO_UNITY_EDITOR_PATH")
        && !pattern.trim().is_empty()
    {
        return pattern;
    }
    if cfg!(target_os = "windows") {
        r"C:\Program Files\Unity\Hub\Editor\{version}\Editor\Unity.exe".to_string()
    } else if cfg!(target_os = "macos") {
        "/Applications/Unity/Hub/Editor/{version}/Unity.app/Contents/MacOS/Unity".to_string()
    } else {
        "{home}/Unity/Hub/Editor/{version}/Editor/Unity".to_string()
    }
}

pub fn resolve_editor_executable(pattern: &str, version: &str) -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
    let expanded = pattern
        .replace("{version}", version)
        .replace("{home}", &home);
    PathBuf::from(expanded)
}
