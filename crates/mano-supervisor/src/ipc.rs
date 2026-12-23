use std::path::PathBuf;
use std::time::Duration;

use mano_contracts::ManoError;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::windows::named_pipe::ClientOptions;

use crate::paths;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonInfo {
    pub pid: u32,
    pub pipe: String,
    pub token: String,
    pub version: String,
    pub started_at_utc: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IpcRequest {
    pub token: String,
    pub id: u64,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IpcResponse {
    pub id: u64,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<IpcErrorBody>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IpcErrorBody {
    pub code: String,
    pub message: String,
    pub exit_code: i32,
}

impl IpcResponse {
    pub fn ok(id: u64, result: Value) -> Self {
        Self {
            id,
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn error(id: u64, error: &ManoError) -> Self {
        Self {
            id,
            ok: false,
            result: None,
            error: Some(IpcErrorBody {
                code: error.code().to_string(),
                message: error.message(),
                exit_code: error.exit_code().as_i32(),
            }),
        }
    }
}

pub fn read_daemon_info() -> Option<DaemonInfo> {
    let text = std::fs::read_to_string(paths::daemon_info_path()).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn write_daemon_info(info: &DaemonInfo) -> std::io::Result<()> {
    let path = paths::daemon_info_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let temp = path.with_extension(format!("json.tmp-{}", std::process::id()));
    std::fs::write(&temp, serde_json::to_vec_pretty(info).unwrap_or_default())?;
    if path.exists() {
        let _ = std::fs::remove_file(&path);
    }
    std::fs::rename(temp, path)
}

pub fn remove_daemon_info_if_pid(pid: u32) {
    if read_daemon_info().is_some_and(|info| info.pid == pid) {
        let _ = std::fs::remove_file(paths::daemon_info_path());
    }
}

pub struct IpcClient {
    reader: BufReader<tokio::io::ReadHalf<tokio::net::windows::named_pipe::NamedPipeClient>>,
    writer: tokio::io::WriteHalf<tokio::net::windows::named_pipe::NamedPipeClient>,
    token: String,
    next_id: u64,
}

impl IpcClient {
    pub async fn connect(info: &DaemonInfo) -> Result<Self, ManoError> {
        let client = ClientOptions::new().open(&info.pipe).map_err(|error| {
            ManoError::Busy(format!(
                "cannot connect to supervisor pipe {}: {error}",
                info.pipe
            ))
        })?;
        let (read_half, write_half) = tokio::io::split(client);
        Ok(Self {
            reader: BufReader::new(read_half),
            writer: write_half,
            token: info.token.clone(),
            next_id: 0,
        })
    }

    pub async fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, ManoError> {
        self.next_id = self.next_id.wrapping_add(1);
        let id = self.next_id;
        let line = serde_json::to_string(&json!({
            "token": self.token,
            "id": id,
            "method": method,
            "params": params,
        }))
        .map_err(|error| ManoError::Protocol(error.to_string()))?;
        let write = async {
            self.writer
                .write_all(line.as_bytes())
                .await
                .map_err(|error| {
                    ManoError::Busy(format!("supervisor IPC write failed: {error}"))
                })?;
            self.writer.write_all(b"\n").await.map_err(|error| {
                ManoError::Busy(format!("supervisor IPC write failed: {error}"))
            })?;
            self.writer.flush().await.map_err(|error| {
                ManoError::Busy(format!("supervisor IPC flush failed: {error}"))
            })?;
            Ok::<(), ManoError>(())
        };
        tokio::time::timeout(timeout, write)
            .await
            .map_err(|_| ManoError::Busy("timed out writing to supervisor".into()))??;

        let mut line = String::new();
        let read = tokio::time::timeout(timeout, self.reader.read_line(&mut line))
            .await
            .map_err(|_| ManoError::Busy("timed out waiting for supervisor response".into()))?;
        let bytes =
            read.map_err(|error| ManoError::Busy(format!("supervisor IPC read failed: {error}")))?;
        if bytes == 0 {
            return Err(ManoError::Busy(
                "supervisor closed the IPC connection".into(),
            ));
        }
        let response: IpcResponse = serde_json::from_str(&line).map_err(|error| {
            ManoError::Protocol(format!("invalid supervisor response: {error}"))
        })?;
        if response.id != id {
            return Err(ManoError::Protocol(format!(
                "supervisor response id {} does not match request id {id}",
                response.id
            )));
        }
        if response.ok {
            return Ok(response.result.unwrap_or(Value::Null));
        }
        let error = response.error.unwrap_or(IpcErrorBody {
            code: "operation_failed".into(),
            message: "supervisor returned an error".into(),
            exit_code: 1,
        });
        Err(match error.code.as_str() {
            "invalid_input" | "configuration_error" => ManoError::InvalidInput(error.message),
            "busy" | "timeout" => ManoError::Busy(error.message),
            "mode_or_package_required" => ManoError::ModeOrPackageRequired(error.message),
            "outcome_unknown" => ManoError::OutcomeUnknown(error.message),
            "protocol_error" => ManoError::Protocol(error.message),
            _ => ManoError::OperationFailed(error.message),
        })
    }

    pub async fn request_default(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<Value, ManoError> {
        self.request(method, params, Duration::from_secs(300)).await
    }
}

fn spawn_daemon() -> Result<(), ManoError> {
    let exe = std::env::current_exe().map_err(|error| {
        ManoError::Config(format!("cannot resolve current executable: {error}"))
    })?;
    std::fs::create_dir_all(paths::supervisor_dir())
        .map_err(|error| ManoError::Config(format!("cannot create supervisor dir: {error}")))?;
    // The daemon opens its own append-only log file in `daemon serve`.
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Foundation::{CloseHandle, FALSE};
        use windows_sys::Win32::System::Threading::{
            CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW, CreateProcessW, DETACHED_PROCESS,
            PROCESS_INFORMATION, STARTUPINFOW,
        };
        let application: Vec<u16> = exe
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let command_line_text = format!("\"{}\" daemon serve", exe.display());
        let mut command_line: Vec<u16> = command_line_text
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let startup = STARTUPINFOW {
            cb: std::mem::size_of::<STARTUPINFOW>() as u32,
            ..unsafe { std::mem::zeroed() }
        };
        let mut process_info: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        // bInheritHandles=FALSE is essential: the long-lived daemon must not keep
        // the caller's stdout pipeline handles open.
        let created = unsafe {
            CreateProcessW(
                application.as_ptr(),
                command_line.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                FALSE,
                DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW,
                std::ptr::null(),
                std::ptr::null(),
                &startup,
                &mut process_info,
            )
        };
        if created == 0 {
            return Err(ManoError::Config(format!(
                "cannot start supervisor daemon: {}",
                std::io::Error::last_os_error()
            )));
        }
        unsafe {
            CloseHandle(process_info.hThread);
            CloseHandle(process_info.hProcess);
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let mut command = std::process::Command::new(exe);
        command.arg("daemon").arg("serve");
        command.stdin(std::process::Stdio::null());
        command.stdout(std::process::Stdio::null());
        command.stderr(std::process::Stdio::null());
        command.spawn().map_err(|error| {
            ManoError::Config(format!("cannot start supervisor daemon: {error}"))
        })?;
        Ok(())
    }
}

async fn connect_and_ping(info: &DaemonInfo) -> Option<IpcClient> {
    let mut client = IpcClient::connect(info).await.ok()?;
    match client
        .request("ping", json!({}), Duration::from_secs(5))
        .await
    {
        Ok(_) => Some(client),
        Err(_) => None,
    }
}

/// Connect to the already-running daemon if its info file is valid.
pub async fn try_connect() -> Option<IpcClient> {
    let info = read_daemon_info()?;
    connect_and_ping(&info).await
}

/// Ensure the per-user daemon is running and return an authenticated client.
/// Auto-starts a hidden `manou daemon serve` process if needed.
pub async fn ensure_daemon() -> Result<IpcClient, ManoError> {
    let info_path = paths::daemon_info_path();
    if let Some(info) = read_daemon_info() {
        if let Some(client) = connect_and_ping(&info).await {
            return Ok(client);
        }
        // Stale info file: only remove it if it still points at the same dead daemon.
        let _ = std::fs::remove_file(&info_path);
    }
    spawn_daemon()?;
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(info) = read_daemon_info()
            && let Some(client) = connect_and_ping(&info).await
        {
            return Ok(client);
        }
        if std::time::Instant::now() >= deadline {
            let log = std::fs::read_to_string(paths::daemon_log_path()).unwrap_or_default();
            return Err(ManoError::Busy(format!(
                "supervisor daemon did not become ready within 20s. Log tail: {}",
                log.lines()
                    .rev()
                    .take(8)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<Vec<_>>()
                    .join(" | ")
            )));
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

pub fn daemon_info_path_display() -> PathBuf {
    paths::daemon_info_path()
}
