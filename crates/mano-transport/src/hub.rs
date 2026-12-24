use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::process::Command;

/// Unity Hub CLI adapter, matching the pinned server's headless invocation and
/// structured failure results. No shell interpolation is used.
#[derive(Debug, Clone)]
pub struct HubClient {
    path: PathBuf,
    unity_cli_path: Option<PathBuf>,
}

impl HubClient {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            unity_cli_path: None,
        }
    }

    pub fn from_env() -> Self {
        let config = crate::config::Config::from_env();
        Self::new(config.unity_hub_path).with_unity_cli(config.unity_cli_path)
    }

    /// Configure the standalone Unity CLI used only as a read-only fallback
    /// when the legacy Hub CLI is absent or rejects its legacy commands.
    pub fn with_unity_cli(mut self, path: Option<PathBuf>) -> Self {
        self.unity_cli_path = path;
        self
    }

    async fn run_command(&self, args: &[String], timeout_ms: u64, mutates: bool) -> Value {
        let mut command = Command::new(&self.path);
        if cfg!(target_os = "linux") {
            command.arg("--headless");
        } else {
            command.arg("--").arg("--headless");
        }
        command.args(args);
        command.stdin(Stdio::null());
        command.stdout(Stdio::piped());
        command.stderr(Stdio::piped());
        command.kill_on_drop(true);
        #[cfg(windows)]
        {
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }

        let child = command.output();
        let result = tokio::time::timeout(Duration::from_millis(timeout_ms), child).await;
        match result {
            Ok(Ok(output)) => {
                let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                if output.status.success() {
                    return json!({
                        "success": true,
                        "stdout": stdout,
                        "stderr": stderr
                    });
                }
                let code = output.status.code();
                let message = match code {
                    Some(code) => format!("Unity Hub exited with code {code}."),
                    None => "Unity Hub command failed: process terminated without an exit code."
                        .to_string(),
                };
                let outcome_unknown = mutates;
                let message = if outcome_unknown {
                    format!(
                        "{message} The outcome is unknown; inspect Unity Hub before retrying because changes may already have occurred."
                    )
                } else {
                    message
                };
                json!({
                    "success": false,
                    "error": message,
                    "stdout": stdout,
                    "stderr": stderr,
                    "code": Value::Null,
                    "exitCode": code,
                    "signal": Value::Null,
                    "timedOut": false,
                    "outcomeUnknown": outcome_unknown
                })
            }
            Ok(Err(error)) => {
                let not_found = error.kind() == std::io::ErrorKind::NotFound;
                let code = if not_found { "ENOENT" } else { "" };
                let mut message = format!(
                    "Unity Hub command failed: {}",
                    error.to_string().lines().next().unwrap_or("spawn failed")
                );
                if not_found {
                    message.push_str(&format!(
                        " Unity Hub not found at \"{}\". Set UNITY_HUB_PATH to the executable path.",
                        self.path.display()
                    ));
                }
                json!({
                    "success": false,
                    "error": message,
                    "stdout": "",
                    "stderr": "",
                    "code": if code.is_empty() { Value::Null } else { Value::String(code.into()) },
                    "exitCode": Value::Null,
                    "signal": Value::Null,
                    "timedOut": false,
                    "outcomeUnknown": false
                })
            }
            Err(_) => {
                let outcome_unknown = mutates;
                let mut message =
                    format!("Unity Hub command exceeded its {timeout_ms} ms timeout.");
                if outcome_unknown {
                    message.push_str(
                        " The outcome is unknown; inspect Unity Hub before retrying because changes may already have occurred.",
                    );
                }
                json!({
                    "success": false,
                    "error": message,
                    "stdout": "",
                    "stderr": "",
                    "code": Value::Null,
                    "exitCode": Value::Null,
                    "signal": Value::Null,
                    "timedOut": true,
                    "outcomeUnknown": outcome_unknown
                })
            }
        }
    }

    async fn run_unity_cli(&self, args: &[String], timeout_ms: u64, mutates: bool) -> Value {
        let Some(cli_path) = self.unity_cli_path.as_ref() else {
            return json!({
                "success": false,
                "error": "Standalone Unity CLI is not configured.",
                "stdout": "",
                "stderr": "",
                "code": Value::Null,
                "exitCode": Value::Null,
                "signal": Value::Null,
                "timedOut": false,
                "outcomeUnknown": false,
                "source": "standalone-unity-cli"
            });
        };
        let mut command = Command::new(cli_path);
        command.args(args).arg("--json").arg("--non-interactive");
        command.stdin(Stdio::null());
        command.stdout(Stdio::piped());
        command.stderr(Stdio::piped());
        command.kill_on_drop(true);
        #[cfg(windows)]
        {
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }

        let child = command.output();
        let result = tokio::time::timeout(Duration::from_millis(timeout_ms), child).await;
        match result {
            Ok(Ok(output)) => {
                let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                if output.status.success() {
                    return json!({
                        "success": true,
                        "stdout": stdout,
                        "stderr": stderr,
                        "source": "standalone-unity-cli"
                    });
                }
                let code = output.status.code();
                let message = match code {
                    Some(code) => format!("Unity CLI exited with code {code}."),
                    None => "Unity CLI command failed: process terminated without an exit code."
                        .to_string(),
                };
                let outcome_unknown = mutates;
                let message = if outcome_unknown {
                    format!(
                        "{message} The outcome is unknown; inspect Unity before retrying because changes may already have occurred."
                    )
                } else {
                    message
                };
                json!({
                    "success": false,
                    "error": message,
                    "stdout": stdout,
                    "stderr": stderr,
                    "code": Value::Null,
                    "exitCode": code,
                    "signal": Value::Null,
                    "timedOut": false,
                    "outcomeUnknown": outcome_unknown,
                    "source": "standalone-unity-cli"
                })
            }
            Ok(Err(error)) => {
                let not_found = error.kind() == std::io::ErrorKind::NotFound;
                let message = if not_found {
                    format!(
                        "Unity CLI not found at \"{}\". Set UNITY_CLI_PATH to the standalone Unity CLI executable.",
                        cli_path.display()
                    )
                } else {
                    format!(
                        "Unity CLI command failed: {}",
                        error.to_string().lines().next().unwrap_or("spawn failed")
                    )
                };
                json!({
                    "success": false,
                    "error": message,
                    "stdout": "",
                    "stderr": "",
                    "code": if not_found { Value::String("ENOENT".into()) } else { Value::Null },
                    "exitCode": Value::Null,
                    "signal": Value::Null,
                    "timedOut": false,
                    "outcomeUnknown": false,
                    "source": "standalone-unity-cli"
                })
            }
            Err(_) => {
                let outcome_unknown = mutates;
                let mut message =
                    format!("Unity CLI command exceeded its {timeout_ms} ms timeout.");
                if outcome_unknown {
                    message.push_str(
                        " The outcome is unknown; inspect Unity before retrying because changes may already have occurred.",
                    );
                }
                json!({
                    "success": false,
                    "error": message,
                    "stdout": "",
                    "stderr": "",
                    "code": Value::Null,
                    "exitCode": Value::Null,
                    "signal": Value::Null,
                    "timedOut": true,
                    "outcomeUnknown": outcome_unknown,
                    "source": "standalone-unity-cli"
                })
            }
        }
    }

    fn unity_cli_fallback_available(&self, result: &Value) -> bool {
        if result.get("success").and_then(Value::as_bool) == Some(true) {
            return false;
        }
        let Some(cli_path) = self.unity_cli_path.as_ref() else {
            return false;
        };
        if !cli_path.is_file() {
            return false;
        }
        if result.get("code").and_then(Value::as_str) == Some("ENOENT") {
            return true;
        }
        let text = output_text(result).to_ascii_lowercase();
        text.contains("is not supported by the native unity hub")
            || text.contains("use the standalone unity cli")
    }

    pub async fn list_installed_editors(&self) -> Value {
        let result = self
            .run_command(&["editors".into(), "--installed".into()], 30_000, false)
            .await;
        if result.get("success").and_then(Value::as_bool) != Some(true) {
            if self.unity_cli_fallback_available(&result) {
                let cli = self
                    .run_unity_cli(&["editors".into(), "--installed".into()], 30_000, false)
                    .await;
                if cli.get("success").and_then(Value::as_bool) == Some(true) {
                    let raw = stdout_text(&cli);
                    let stderr = cli.get("stderr").cloned().unwrap_or(Value::Null);
                    return match parse_unity_cli_editors(&raw) {
                        Ok(editors) => json!({
                            "editors": editors,
                            "raw": raw,
                            "stderr": stderr,
                            "source": "standalone-unity-cli"
                        }),
                        Err(error) => json!({
                            "success": false,
                            "error": format!("Unity CLI returned an invalid editors response: {error}"),
                            "raw": raw,
                            "stderr": stderr,
                            "source": "standalone-unity-cli"
                        }),
                    };
                }
                let raw = output_text(&cli);
                return with_raw(cli, &raw);
            }
            let raw = output_text(&result);
            return with_raw(result, &raw);
        }
        let raw = output_text(&result);
        let mut editors = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for line in raw.lines().map(str::trim).filter(|line| !line.is_empty()) {
            if let Some(editor) = parse_editor_line(line)
                && seen.insert(format!("{}\u{0}{}", editor.0, editor.1))
            {
                editors.push(json!({ "version": editor.0, "path": editor.1 }));
            }
        }
        json!({ "editors": editors, "raw": raw })
    }

    pub async fn list_available_releases(&self) -> Value {
        let result = self
            .run_command(&["editors".into(), "--releases".into()], 30_000, false)
            .await;
        if result.get("success").and_then(Value::as_bool) != Some(true) {
            if self.unity_cli_fallback_available(&result) {
                let cli = self
                    .run_unity_cli(&["editors".into(), "--releases".into()], 30_000, false)
                    .await;
                if cli.get("success").and_then(Value::as_bool) == Some(true) {
                    return json!({
                        "raw": stdout_text(&cli),
                        "stderr": cli.get("stderr").cloned().unwrap_or(Value::Null),
                        "source": "standalone-unity-cli"
                    });
                }
                let raw = output_text(&cli);
                return with_raw(cli, &raw);
            }
            let raw = output_text(&result);
            return with_raw(result, &raw);
        }
        let raw = output_text(&result);
        json!({ "raw": raw })
    }

    pub async fn install_editor(&self, version: &str, modules: &[String]) -> Value {
        let mut args = vec![
            "install".to_string(),
            "--version".to_string(),
            version.to_string(),
        ];
        for module in modules {
            args.push("--module".to_string());
            args.push(module.clone());
        }
        self.run_command(&args, 600_000, true).await
    }

    pub async fn install_modules(&self, version: &str, modules: &[String]) -> Value {
        let mut args = vec![
            "install-modules".to_string(),
            "--version".to_string(),
            version.to_string(),
        ];
        for module in modules {
            args.push("--module".to_string());
            args.push(module.clone());
        }
        self.run_command(&args, 300_000, true).await
    }

    pub async fn get_install_path(&self) -> Value {
        let result = self
            .run_command(&["install-path".into()], 30_000, false)
            .await;
        if self.unity_cli_fallback_available(&result) {
            let cli = self
                .run_unity_cli(&["install-path".into(), "--get".into()], 30_000, false)
                .await;
            if cli.get("success").and_then(Value::as_bool) == Some(true) {
                return normalize_unity_cli_install_path_result(cli);
            }
            let raw = output_text(&cli);
            return with_raw(cli, &raw);
        }
        result
    }

    pub async fn set_install_path(&self, path: &str) -> Value {
        let result = self
            .run_command(
                &["install-path".into(), "--set".into(), path.to_string()],
                30_000,
                true,
            )
            .await;
        if self.unity_cli_fallback_available(&result) {
            let cli = self
                .run_unity_cli(
                    &["install-path".into(), "--set".into(), path.to_string()],
                    30_000,
                    true,
                )
                .await;
            if cli.get("success").and_then(Value::as_bool) == Some(true) {
                return normalize_unity_cli_install_path_result(cli);
            }
            let raw = output_text(&cli);
            return with_raw(cli, &raw);
        }
        result
    }
}

fn stdout_text(result: &Value) -> String {
    result
        .get("stdout")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

fn output_text(result: &Value) -> String {
    let stdout = result
        .get("stdout")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let stderr = result
        .get("stderr")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    [stdout, stderr]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn with_raw(mut result: Value, raw: &str) -> Value {
    if let Some(object) = result.as_object_mut() {
        object.insert("raw".into(), Value::String(raw.to_string()));
    }
    result
}

fn parse_unity_cli_editors(raw: &str) -> Result<Vec<Value>, String> {
    let value: Value =
        serde_json::from_str(raw).map_err(|error| format!("invalid JSON: {error}"))?;
    if value.get("success").and_then(Value::as_bool) == Some(false) {
        return Err("the CLI reported success=false".into());
    }
    let items = value
        .pointer("/data/items")
        .or_else(|| value.get("items"))
        .and_then(Value::as_array)
        .ok_or_else(|| "missing data.items array".to_string())?;
    let mut editors = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for item in items {
        let Some(version) = item.get("version").and_then(Value::as_str) else {
            continue;
        };
        let Some(path) = item
            .get("location")
            .and_then(Value::as_str)
            .or_else(|| item.get("path").and_then(Value::as_str))
        else {
            continue;
        };
        if seen.insert(format!("{version}\u{0}{path}")) {
            editors.push(json!({ "version": version, "path": path }));
        }
    }
    Ok(editors)
}

fn parse_unity_cli_install_path(raw: &str) -> Option<String> {
    let value: Value = serde_json::from_str(raw).ok()?;
    value
        .pointer("/data/path")
        .and_then(Value::as_str)
        .or_else(|| value.get("path").and_then(Value::as_str))
        .map(str::to_string)
}

fn normalize_unity_cli_install_path_result(cli: Value) -> Value {
    let raw = stdout_text(&cli);
    if let Some(path) = parse_unity_cli_install_path(&raw) {
        let mut normalized = cli;
        if let Some(fields) = normalized.as_object_mut() {
            fields.insert("stdout".into(), Value::String(path.clone()));
            fields.insert("raw".into(), Value::String(raw));
            fields.insert("installPath".into(), Value::String(path));
        }
        return normalized;
    }
    cli
}

/// Parse a line like `2022.3.0f1 , installed at C:\Program Files\Unity\...`.
fn parse_editor_line(line: &str) -> Option<(String, String)> {
    let lower = line.to_ascii_lowercase();
    let marker = "installed at";
    let position = lower.find(marker)?;
    let version = line[..position]
        .trim()
        .trim_end_matches(',')
        .trim()
        .to_string();
    if version.is_empty()
        || !version
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.')
    {
        return None;
    }
    let path = line[position + marker.len()..].trim().to_string();
    if path.is_empty() {
        return None;
    }
    Some((version, path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_installed_editor_lines() {
        let line = r"6000.6.0f1 , installed at C:\Program Files\Unity\Hub\Editor\6000.6.0f1";
        let (version, path) = parse_editor_line(line).unwrap();
        assert_eq!(version, "6000.6.0f1");
        assert!(path.starts_with(r"C:\Program Files\Unity\Hub\Editor"));
        assert!(parse_editor_line("garbage").is_none());
        assert!(parse_editor_line("installed at").is_none());
    }

    #[test]
    fn parses_unity_cli_editor_and_install_path_json() {
        let raw = r#"{
            "success": true,
            "command": "editors",
            "data": { "items": [
                {"version": "6000.6.0f1", "location": "C:\\Program Files\\Unity\\Hub\\Editor\\6000.6.0f1\\Editor\\Unity.exe"},
                {"version": "6000.7.0f1", "location": "C:\\Program Files\\Unity\\Hub\\Editor\\6000.7.0f1\\Editor\\Unity.exe"},
                {"version": "6000.7.0f1", "location": "C:\\Program Files\\Unity\\Hub\\Editor\\6000.7.0f1\\Editor\\Unity.exe"}
            ]}
        }"#;
        let editors = parse_unity_cli_editors(raw).unwrap();
        assert_eq!(editors.len(), 2);
        assert_eq!(editors[0]["version"], "6000.6.0f1");
        assert!(editors[0]["path"].as_str().unwrap().ends_with("Unity.exe"));
        assert!(parse_unity_cli_editors("{}").is_err());
        assert!(parse_unity_cli_editors("not json").is_err());

        let path = parse_unity_cli_install_path(
            r#"{"success":true,"data":{"path":"C:\\Program Files\\Unity\\Hub\\Editor"}}"#,
        );
        assert_eq!(path.as_deref(), Some(r"C:\Program Files\Unity\Hub\Editor"));
        assert!(parse_unity_cli_install_path("not json").is_none());

        let normalized = normalize_unity_cli_install_path_result(json!({
            "success": true,
            "stdout": r#"{"success":true,"data":{"path":"D:\\Mano\\InstallRoot"}}"#,
            "stderr": "Unity CLI sends usage analytics and crash reports...\n",
            "source": "standalone-unity-cli"
        }));
        assert_eq!(normalized["installPath"], r"D:\Mano\InstallRoot");
        assert_eq!(normalized["stdout"], r"D:\Mano\InstallRoot");
        assert_eq!(normalized["source"], "standalone-unity-cli");
        assert!(
            normalized["stderr"]
                .as_str()
                .unwrap()
                .contains("usage analytics")
        );
    }

    #[test]
    fn selects_standalone_cli_fallback_for_missing_or_legacy_unsupported_hub() {
        let sentinel =
            std::env::temp_dir().join(format!("mano-hub-cli-fallback-{}.exe", std::process::id()));
        std::fs::write(&sentinel, b"sentinel").unwrap();
        let hub = HubClient::new(PathBuf::from("Z:\\definitely-missing\\Unity Hub.exe"))
            .with_unity_cli(Some(sentinel.clone()));

        assert!(hub.unity_cli_fallback_available(&json!({
            "success": false,
            "code": "ENOENT",
            "error": "Unity Hub not found"
        })));
        assert!(hub.unity_cli_fallback_available(&json!({
            "success": false,
            "stdout": "'editors' is not supported by the native Unity Hub.\nUse the standalone Unity CLI instead: unity editors",
            "stderr": ""
        })));
        assert!(!hub.unity_cli_fallback_available(&json!({"success": true})));
        assert!(!hub.unity_cli_fallback_available(&json!({
            "success": false,
            "stdout": "some unrelated failure",
            "stderr": ""
        })));
        assert!(
            !HubClient::new(hub.path.clone()).unity_cli_fallback_available(&json!({
                "success": false,
                "code": "ENOENT"
            }))
        );

        std::fs::remove_file(&sentinel).unwrap();
    }

    #[test]
    fn combines_stdout_and_stderr_for_raw_output() {
        let result = json!({"stdout": "a", "stderr": "b"});
        assert_eq!(output_text(&result), "a\nb");
        let result = json!({"stdout": "a", "stderr": ""});
        assert_eq!(output_text(&result), "a");
    }

    #[tokio::test]
    async fn missing_hub_returns_structured_error() {
        let hub = HubClient::new(PathBuf::from(r"Z:\definitely-missing\Unity Hub.exe"));
        let result = hub.get_install_path().await;
        assert_eq!(result["success"], false);
        assert_eq!(result["outcomeUnknown"], false);
        assert!(result["error"].as_str().unwrap().contains("Unity Hub"));
    }
}
