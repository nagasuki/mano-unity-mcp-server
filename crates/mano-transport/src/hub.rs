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
}

impl HubClient {
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }

    pub fn from_env() -> Self {
        Self::new(crate::config::Config::from_env().unity_hub_path)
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

    pub async fn list_installed_editors(&self) -> Value {
        let result = self
            .run_command(&["editors".into(), "--installed".into()], 30_000, false)
            .await;
        if result.get("success").and_then(Value::as_bool) != Some(true) {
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
        self.run_command(&["install-path".into()], 30_000, false)
            .await
    }

    pub async fn set_install_path(&self, path: &str) -> Value {
        self.run_command(
            &["install-path".into(), "--set".into(), path.to_string()],
            30_000,
            true,
        )
        .await
    }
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
