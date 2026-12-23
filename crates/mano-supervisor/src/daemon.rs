use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use mano_contracts::ManoError;
use mano_transport::{BridgeClient, Config};
use serde_json::{Value, json};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::windows::named_pipe::ServerOptions;
use tokio::sync::{Mutex, Notify};
use tokio::time::sleep;
use tracing::{info, warn};
use uuid::Uuid;

use crate::catalog::{ProjectCatalog, ProjectRecord};
use crate::ipc::{
    self, DaemonInfo, IpcErrorBody, IpcRequest, IpcResponse, remove_daemon_info_if_pid,
    write_daemon_info,
};
use crate::metrics;
use crate::paths;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Policy {
    Cold,
    Warm,
    Persistent,
}

impl Policy {
    pub fn parse(value: &str) -> Option<Self> {
        match value.to_ascii_lowercase().as_str() {
            "cold" => Some(Self::Cold),
            "warm" => Some(Self::Warm),
            "persistent" => Some(Self::Persistent),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Cold => "cold",
            Self::Warm => "warm",
            Self::Persistent => "persistent",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkerMode {
    BatchGpu,
    BatchCpu,
}

impl WorkerMode {
    pub fn parse(value: &str) -> Option<Self> {
        match value.to_ascii_lowercase().as_str() {
            "batch-gpu" => Some(Self::BatchGpu),
            "batch-cpu" => Some(Self::BatchCpu),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::BatchGpu => "batch-gpu",
            Self::BatchCpu => "batch-cpu",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkerState {
    Stopped,
    Starting,
    Importing,
    Compiling,
    Ready,
    Busy,
    Reloading,
    Draining,
    Failed,
}

impl WorkerState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Stopped => "STOPPED",
            Self::Starting => "STARTING",
            Self::Importing => "IMPORTING",
            Self::Compiling => "COMPILING",
            Self::Ready => "READY",
            Self::Busy => "BUSY",
            Self::Reloading => "RELOADING",
            Self::Draining => "DRAINING",
            Self::Failed => "FAILED",
        }
    }
}

#[derive(Debug, Clone)]
struct CompileDiagnosticRecord {
    errors: Vec<String>,
    log_path: PathBuf,
    captured_at_utc: String,
}

struct ManagedWorker {
    project_name: String,
    project_path: String,
    port: u16,
    token: String,
    generation: u64,
    mode: WorkerMode,
    policy: Policy,
    pid: u32,
    process_start_time_utc: String,
    manifest_path: PathBuf,
    log_path: PathBuf,
    child: Child,
    state: WorkerState,
    active_leases: usize,
    last_used: Instant,
    started_at_utc: String,
    plugin_version: Option<String>,
    protocol_version: Option<i64>,
    queue_session_id: Option<String>,
    worker_id: Option<String>,
}

struct Lease {
    project_key: String,
    expires_at: Instant,
}

pub struct Supervisor {
    base_config: Config,
    catalogs: PathBuf,
    data_dir: PathBuf,
    worker_dir: PathBuf,
    logs_dir: PathBuf,
    max_workers: usize,
    default_policy: Policy,
    default_mode: WorkerMode,
    idle_timeout: Duration,
    startup_timeout: Duration,
    lease_ttl: Duration,
    idle_check_interval: Duration,
    editor_pattern: String,
    workers: HashMap<String, ManagedWorker>,
    leases: HashMap<String, Lease>,
    diagnostics: HashMap<String, CompileDiagnosticRecord>,
    generation_counter: u64,
    generation_file: PathBuf,
    started_at_utc: String,
    started_at: Instant,
}

impl Supervisor {
    pub fn new() -> Result<Self, ManoError> {
        let base_config = Config::from_env();
        let data_dir = paths::supervisor_dir();
        std::fs::create_dir_all(&data_dir)
            .map_err(|error| ManoError::Config(format!("cannot create supervisor dir: {error}")))?;
        let logs_dir = data_dir.join("logs");
        std::fs::create_dir_all(&logs_dir).map_err(|error| {
            ManoError::Config(format!("cannot create supervisor log dir: {error}"))
        })?;
        std::fs::create_dir_all(paths::worker_dir())
            .map_err(|error| ManoError::Config(format!("cannot create worker dir: {error}")))?;
        let generation_file = data_dir.join("generation.txt");
        let generation_counter = std::fs::read_to_string(&generation_file)
            .ok()
            .and_then(|value| value.trim().parse::<u64>().ok())
            .unwrap_or(0);
        let max_workers = env_usize("MANO_MAX_WORKERS", 1).max(1);
        let default_policy = std::env::var("MANO_WORKER_POLICY")
            .ok()
            .and_then(|value| Policy::parse(&value))
            .unwrap_or(Policy::Warm);
        let default_mode = std::env::var("MANO_WORKER_MODE")
            .ok()
            .and_then(|value| WorkerMode::parse(&value))
            .unwrap_or(WorkerMode::BatchGpu);
        let idle_timeout = Duration::from_millis(env_u64("MANO_WORKER_IDLE_MS", 120_000));
        let startup_timeout =
            Duration::from_millis(env_u64("MANO_WORKER_STARTUP_TIMEOUT_MS", 180_000));
        let lease_ttl = Duration::from_millis(env_u64("MANO_LEASE_TTL_MS", 300_000));
        let idle_check_interval =
            Duration::from_millis(env_u64("MANO_IDLE_CHECK_MS", 2000).max(100));
        Ok(Self {
            base_config,
            catalogs: ProjectCatalog::default_path(),
            data_dir: data_dir.clone(),
            worker_dir: paths::worker_dir(),
            logs_dir,
            max_workers,
            default_policy,
            default_mode,
            idle_timeout,
            startup_timeout,
            lease_ttl,
            idle_check_interval,
            editor_pattern: paths::editor_pattern(),
            workers: HashMap::new(),
            leases: HashMap::new(),
            diagnostics: HashMap::new(),
            generation_counter,
            generation_file,
            started_at_utc: now_rfc3339(),
            started_at: Instant::now(),
        })
    }

    pub fn idle_check_interval(&self) -> Duration {
        self.idle_check_interval
    }

    fn config_for(&self, port: u16, token: &str, short_timeout: bool) -> Config {
        let mut config = self.base_config.clone();
        config.editor_bridge_port = port;
        config.worker_token = Some(token.to_string());
        if short_timeout {
            config.editor_bridge_timeout = Duration::from_secs(10);
            config.queue_poll_timeout = Duration::from_secs(20);
        }
        config
    }

    fn load_catalog(&self) -> Result<ProjectCatalog, ManoError> {
        // Instructions: MANO_PROJECTS_FILE is honored by ProjectCatalog::default_path.
        ProjectCatalog::load(self.catalogs.clone()).map_err(ManoError::from)
    }

    fn resolve_project(&self, name: &str) -> Result<ProjectRecord, ManoError> {
        let catalog = self.load_catalog()?;
        catalog
            .get(name)
            .cloned()
            .or_else(|| {
                catalog.list().into_iter().find(|record| {
                    normalize_path(&record.path) == normalize_path(name)
                        || record.name.eq_ignore_ascii_case(name)
                })
            })
            .ok_or_else(|| {
                ManoError::InvalidInput(format!(
                    "project \"{name}\" is not registered; run `manou project add --path ...` first"
                ))
            })
    }

    fn next_generation(&mut self) -> Result<u64, ManoError> {
        self.generation_counter = self
            .generation_counter
            .checked_add(1)
            .ok_or_else(|| ManoError::Internal("generation counter overflow".into()))?;
        let text = self.generation_counter.to_string();
        write_atomic(&self.generation_file, text.as_bytes()).map_err(|error| {
            ManoError::OperationFailed(format!("cannot persist generation: {error}"))
        })?;
        Ok(self.generation_counter)
    }

    fn endpoint_alive(&self, key: &str) -> bool {
        self.workers
            .get(key)
            .is_some_and(|worker| metrics::process_alive(worker.pid))
    }

    async fn ping_worker(&self, key: &str) -> Option<Value> {
        let (port, token, pid) = {
            let worker = self.workers.get(key)?;
            (worker.port, worker.token.clone(), worker.pid)
        };
        let config = self.config_for(port, &token, false);
        let client = BridgeClient::new(Arc::new(config)).ok()?;
        let base = format!("http://127.0.0.1:{port}");
        let ping = client.ping(&base, None).await;
        if ping.get("connected").and_then(Value::as_bool) == Some(true)
            && ping.get("processId").and_then(Value::as_u64) == Some(u64::from(pid))
        {
            Some(ping)
        } else {
            None
        }
    }

    async fn worker_info(&self, port: u16, token: &str) -> Option<Value> {
        let config = self.config_for(port, token, true);
        let client = BridgeClient::new(Arc::new(config)).ok()?;
        let url = format!("http://127.0.0.1:{port}/api/mano/worker-info");
        let response =
            tokio::time::timeout(Duration::from_secs(5), client.http_client().get(url).send())
                .await
                .ok()?
                .ok()?;
        if !response.status().is_success() {
            return None;
        }
        response.json::<Value>().await.ok()
    }

    async fn send_worker_command(
        &self,
        port: u16,
        token: &str,
        route: &str,
        params: Value,
        short_timeout: bool,
    ) -> Value {
        let config = self.config_for(port, token, short_timeout);
        match BridgeClient::new(Arc::new(config)) {
            Ok(client) => {
                let base = format!("http://127.0.0.1:{port}");
                client
                    .send_command(&base, route, &params, "mano-supervisor", None)
                    .await
            }
            Err(error) => json!({ "success": false, "error": error.message }),
        }
    }

    fn reap_worker(&mut self, key: &str) -> Option<std::process::ExitStatus> {
        let status = {
            let worker = self.workers.get_mut(key)?;
            worker.child.try_wait().ok().flatten()
        };
        if let Some(status) = status {
            let worker = self.workers.remove(key)?;
            let _ = std::fs::remove_file(&worker.manifest_path);
            let state = if status.success() {
                WorkerState::Stopped
            } else {
                WorkerState::Failed
            };
            info!(
                project = %worker.project_path,
                state = state.as_str(),
                "managed worker exited"
            );
            self.release_leases_for_project(key);
            self.diagnostics.insert(
                key.to_string(),
                CompileDiagnosticRecord {
                    errors: extract_compile_errors(&worker.log_path),
                    log_path: worker.log_path.clone(),
                    captured_at_utc: now_rfc3339(),
                },
            );
            return Some(status);
        }
        None
    }

    fn release_leases_for_project(&mut self, key: &str) {
        let expired: Vec<String> = self
            .leases
            .iter()
            .filter(|(_, lease)| lease.project_key == key)
            .map(|(id, _)| id.clone())
            .collect();
        for id in expired {
            self.leases.remove(&id);
        }
    }

    fn cleanup_expired_leases(&mut self) {
        let now = Instant::now();
        let expired: Vec<String> = self
            .leases
            .iter()
            .filter(|(_, lease)| lease.expires_at <= now)
            .map(|(id, _)| id.clone())
            .collect();
        for id in expired {
            if let Some(lease) = self.leases.remove(&id)
                && let Some(worker) = self.workers.get_mut(&lease.project_key)
            {
                worker.active_leases = worker.active_leases.saturating_sub(1);
                if worker.active_leases == 0 && worker.state == WorkerState::Busy {
                    worker.state = WorkerState::Ready;
                }
            }
        }
    }

    fn worker_public_json(&self, key: &str) -> Option<Value> {
        let worker = self.workers.get(key)?;
        let state = if worker.active_leases > 0 {
            WorkerState::Busy
        } else {
            worker.state
        };
        let memory = metrics::process_tree_snapshot(worker.pid);
        let now = now_rfc3339();
        let idle_ms = worker.last_used.elapsed().as_millis() as u64;
        Some(json!({
            "project": worker.project_name,
            "projectPath": worker.project_path,
            "state": state.as_str(),
            "pid": worker.pid,
            "port": worker.port,
            "generation": worker.generation,
            "mode": worker.mode.as_str(),
            "policy": worker.policy.as_str(),
            "activeLeases": worker.active_leases,
            "idleMs": idle_ms,
            "protocolVersion": worker.protocol_version,
            "pluginVersion": worker.plugin_version,
            "queueSessionId": worker.queue_session_id,
            "workerId": worker.worker_id,
            "startedAtUtc": worker.started_at_utc,
            "processStartTimeUtc": worker.process_start_time_utc,
            "capturedAtUtc": now,
            "logPath": worker.log_path,
            "processTree": memory,
        }))
    }

    fn daemon_status_json(&self) -> Value {
        let mut worker_list: Vec<Value> = self
            .workers
            .keys()
            .filter_map(|key| self.worker_public_json(key))
            .collect();
        worker_list.sort_by(|a, b| {
            a["project"]
                .as_str()
                .unwrap_or("")
                .cmp(b["project"].as_str().unwrap_or(""))
        });
        json!({
            "pid": std::process::id(),
            "startedAtUtc": self.started_at_utc,
            "uptimeMs": self.started_at.elapsed().as_millis() as u64,
            "dataDir": self.data_dir,
            "workerDir": self.worker_dir,
            "maxWorkers": self.max_workers,
            "defaultMode": self.default_mode.as_str(),
            "defaultPolicy": self.default_policy.as_str(),
            "idleTimeoutMs": self.idle_timeout.as_millis() as u64,
            "leaseTtlMs": self.lease_ttl.as_millis() as u64,
            "workerCount": worker_list.len(),
            "workers": worker_list,
        })
    }

    async fn wait_for_bridge_ready(
        &self,
        key: &str,
        allow_reload_wait: Duration,
    ) -> Result<(), ManoError> {
        let deadline = Instant::now() + allow_reload_wait;
        loop {
            if let Some(ping) = self.ping_worker(key).await {
                if let Some(worker) = self.workers.get(key) {
                    let _ = ping;
                    let _ = worker;
                }
                return Ok(());
            }
            if !self.endpoint_alive(key) {
                return Err(ManoError::OperationFailed(
                    "managed worker process is not alive".into(),
                ));
            }
            if Instant::now() >= deadline {
                return Err(ManoError::Busy(
                    "managed worker process is alive but its bridge is not ready (compiling, reloading or failed). Retry after compilation completes or inspect the worker log."
                        .into(),
                ));
            }
            sleep(Duration::from_millis(250)).await;
        }
    }

    async fn ensure_worker_internal(
        &mut self,
        project: ProjectRecord,
        requested_mode: Option<WorkerMode>,
        requested_policy: Option<Policy>,
    ) -> Result<String, ManoError> {
        self.cleanup_expired_leases();
        let key = normalize_path(&project.path);
        // Reap a dead process and let the normal startup path replace it.
        if self.workers.contains_key(&key) {
            self.reap_worker(&key);
        }
        if self.workers.contains_key(&key) {
            let existing_mode = self
                .workers
                .get(&key)
                .map(|worker| worker.mode)
                .unwrap_or(self.default_mode);
            let mode = requested_mode.unwrap_or(existing_mode);
            if existing_mode != mode {
                let leases = self
                    .workers
                    .get(&key)
                    .map(|worker| worker.active_leases)
                    .unwrap_or(0);
                if leases > 0 || self.leases.values().any(|lease| lease.project_key == key) {
                    return Err(ManoError::Busy(format!(
                        "cannot switch mode for \"{}\" while {} active lease(s) exist; release them first",
                        project.name, leases
                    )));
                }
                self.stop_internal(&key, false, false).await?;
            } else {
                if let Some(policy) = requested_policy
                    && let Some(worker) = self.workers.get_mut(&key)
                {
                    worker.policy = policy;
                }
                let wait = Duration::from_secs(5);
                if let Err(error) = self.wait_for_bridge_ready(&key, wait).await {
                    if let Some(worker) = self.workers.get_mut(&key) {
                        worker.state = WorkerState::Reloading;
                    }
                    return Err(error);
                }
                let ping = self.ping_worker(&key).await;
                if let Some(worker) = self.workers.get_mut(&key) {
                    worker.last_used = Instant::now();
                    worker.state = if worker.active_leases > 0 {
                        WorkerState::Busy
                    } else {
                        WorkerState::Ready
                    };
                    if let Some(ping) = ping {
                        worker.plugin_version = ping
                            .get("pluginVersion")
                            .and_then(Value::as_str)
                            .map(str::to_string);
                        worker.protocol_version =
                            ping.get("protocolVersion").and_then(Value::as_i64);
                        worker.queue_session_id = ping
                            .get("queueSessionId")
                            .and_then(Value::as_str)
                            .map(str::to_string);
                    }
                }
                return Ok(key);
            }
        }

        // Enforce the global worker budget. Only idle, non-persistent workers may
        // be evicted; active leases and persistent workers are never terminated.
        if self.workers.len() >= self.max_workers {
            let mut candidates: Vec<(String, Instant)> =
                self.workers
                    .iter()
                    .filter(|(_, worker)| {
                        worker.active_leases == 0
                            && worker.policy != Policy::Persistent
                            && self.leases.values().all(|lease| {
                                lease.project_key != normalize_path(&worker.project_path)
                            })
                    })
                    .map(|(key, worker)| (key.clone(), worker.last_used))
                    .collect();
            candidates.sort_by_key(|(_, last_used)| *last_used);
            let mut freed = false;
            for (candidate, _) in candidates {
                match self.stop_internal(&candidate, false, false).await {
                    Ok(_) => {
                        freed = true;
                        break;
                    }
                    Err(error) => {
                        warn!(project = %candidate, error = %error, "could not free managed worker slot");
                    }
                }
            }
            if !freed {
                return Err(ManoError::Busy(format!(
                    "maximum managed worker count ({}) reached and no idle non-persistent worker could be safely stopped. Stop a worker explicitly or raise MANO_MAX_WORKERS.",
                    self.max_workers
                )));
            }
        }

        let mode = requested_mode.unwrap_or(self.default_mode);
        let policy = requested_policy.unwrap_or(self.default_policy);
        self.start_worker(project, key, mode, policy).await
    }

    async fn start_worker(
        &mut self,
        project: ProjectRecord,
        key: String,
        mode: WorkerMode,
        policy: Policy,
    ) -> Result<String, ManoError> {
        let project_path = clean_windows_path(&project.path);
        let version = project
            .unity_version
            .clone()
            .or_else(|| {
                crate::catalog::read_unity_version(Path::new(&project_path))
                    .0
            })
            .ok_or_else(|| {
                ManoError::ModeOrPackageRequired(format!(
                    "project \"{}\" has no Unity version metadata (ProjectSettings/ProjectVersion.txt)",
                    project.name
                ))
            })?;
        let editor = paths::resolve_editor_executable(&self.editor_pattern, &version);
        if !editor.is_file() {
            return Err(ManoError::ModeOrPackageRequired(format!(
                "Unity {version} editor not found at {}. Install that editor or set MANO_UNITY_EDITOR_PATH (use {{version}} in the path).",
                editor.display()
            )));
        }
        let generation = self.next_generation()?;
        let token = generate_token();
        let project_slug = slug(&project.name);
        let log_path = self
            .logs_dir
            .join(format!("worker-{project_slug}-g{generation}.log"));
        let manifest_path = self.worker_dir.join(format!(
            "worker-{project_slug}-g{generation}-{}.json",
            Uuid::new_v4().simple()
        ));
        let nonce = token.clone();

        let mut command = Command::new(&editor);
        command
            .arg("-batchmode")
            .arg("-projectPath")
            .arg(&project_path)
            .arg("-manoWorkerManifest")
            .arg(&manifest_path)
            .arg("-logFile")
            .arg(&log_path);
        if mode == WorkerMode::BatchCpu {
            command.arg("-nographics");
        }
        command.stdin(Stdio::null());
        command.stdout(Stdio::null());
        command.stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = command.spawn().map_err(|error| {
            ManoError::OperationFailed(format!("failed to start Unity worker: {error}"))
        })?;
        let pid = child.id();
        let deadline = Instant::now() + self.startup_timeout;
        let start_time_unix = metrics::process_start_time_unix(pid)
            .unwrap_or_else(|| OffsetDateTime::now_utc().unix_timestamp() as u64);
        let start_time_utc = format_unix_rfc3339(start_time_unix);
        let now = OffsetDateTime::now_utc();
        let manifest = json!({
            "schemaVersion": 1,
            "role": "managed-worker",
            "generation": generation,
            "pid": pid,
            "processStartTimeUtc": start_time_utc,
            "projectPath": project_path,
            "projectName": project.name,
            "unityVersion": version,
            "unityExecutable": clean_windows_path(&editor.to_string_lossy()),
            "mode": mode.as_str(),
            "preferredPort": 0,
            "nonce": nonce,
            "createdAtUtc": now.format(&Rfc3339).unwrap_or_default(),
            "expiresAtUtc": (now + time::Duration::seconds(600)).format(&Rfc3339).unwrap_or_default(),
        });
        if let Err(error) = write_atomic(&manifest_path, manifest.to_string().as_bytes()) {
            let _ = child.kill();
            let _ = std::fs::remove_file(&manifest_path);
            return Err(ManoError::OperationFailed(format!(
                "failed to write managed worker launch manifest: {error}"
            )));
        }

        // Wait for the authenticated plugin to register this exact process.
        let mut registered: Option<Value> = None;
        while Instant::now() < deadline {
            if let Ok(Some(status)) = child.try_wait() {
                let errors = extract_compile_errors(&log_path);
                let tail = log_tail(&log_path, 8);
                let _ = std::fs::remove_file(&manifest_path);
                self.diagnostics.insert(
                    key.clone(),
                    CompileDiagnosticRecord {
                        errors: errors.clone(),
                        log_path: log_path.clone(),
                        captured_at_utc: now_rfc3339(),
                    },
                );
                let detail = if errors.is_empty() {
                    tail
                } else {
                    format!("compile errors: {}", errors.join(" | "))
                };
                return Err(ManoError::OperationFailed(format!(
                    "managed worker exited before becoming ready (exit {status}); {detail}. Log: {}",
                    log_path.display()
                )));
            }
            if let Some(entry) =
                find_registered_worker(&self.base_config.instance_registry_path, pid, &project_path)
            {
                registered = Some(entry);
                break;
            }
            sleep(Duration::from_millis(250)).await;
        }
        let Some(entry) = registered else {
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_file(&manifest_path);
            let tail = log_tail(&log_path, 8);
            return Err(ManoError::Busy(format!(
                "managed worker did not register within {}s. Log tail: {tail}",
                self.startup_timeout.as_secs()
            )));
        };
        let Some(port) = entry
            .get("port")
            .and_then(Value::as_u64)
            .and_then(|port| u16::try_from(port).ok())
        else {
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_file(&manifest_path);
            return Err(ManoError::OperationFailed(
                "managed worker registry entry had no valid port".into(),
            ));
        };

        // Verify the authenticated capability route before reporting READY.
        // The plugin writes its instance-registry entry just before its HTTP
        // listener is ready, so a single immediate probe can race startup.
        // Keep a minimum retry window, but allow a slow first import/domain
        // reload to use the remaining worker startup budget instead of being
        // killed 15s after registration.
        let verify_deadline = verification_deadline(deadline, Instant::now());
        let mut verified_info = None;
        loop {
            let candidate = self.worker_info(port, &token).await;
            if candidate
                .as_ref()
                .is_some_and(|info| worker_info_matches(info, generation, &project_path, pid))
            {
                verified_info = candidate;
                break;
            }
            if Instant::now() >= verify_deadline {
                break;
            }
            if let Ok(Some(status)) = child.try_wait() {
                let _ = std::fs::remove_file(&manifest_path);
                self.diagnostics.insert(
                    key.clone(),
                    CompileDiagnosticRecord {
                        errors: extract_compile_errors(&log_path),
                        log_path: log_path.clone(),
                        captured_at_utc: now_rfc3339(),
                    },
                );
                return Err(ManoError::OperationFailed(format!(
                    "managed worker exited during capability verification ({status})"
                )));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let Some(info) = verified_info else {
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_file(&manifest_path);
            return Err(ManoError::OperationFailed(
                "managed worker registered but failed authenticated capability verification".into(),
            ));
        };
        let ping = self.ping_worker_with(port, &token, pid).await;
        self.workers.insert(
            key.clone(),
            ManagedWorker {
                project_name: project.name.clone(),
                project_path,
                port,
                token,
                generation,
                mode,
                policy,
                pid,
                process_start_time_utc: start_time_utc,
                manifest_path,
                log_path,
                child,
                state: WorkerState::Ready,
                active_leases: 0,
                last_used: Instant::now(),
                started_at_utc: now_rfc3339(),
                plugin_version: ping
                    .as_ref()
                    .and_then(|ping| ping.get("pluginVersion"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
                protocol_version: ping
                    .as_ref()
                    .and_then(|ping| ping.get("protocolVersion"))
                    .and_then(Value::as_i64),
                queue_session_id: ping
                    .as_ref()
                    .and_then(|ping| ping.get("queueSessionId"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
                worker_id: info
                    .get("workerId")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            },
        );
        info!(
            project = %project.name,
            pid = pid,
            port = port,
            generation = generation,
            mode = mode.as_str(),
            "managed worker ready"
        );
        self.diagnostics.remove(&key);
        Ok(key)
    }

    async fn ping_worker_with(&self, port: u16, token: &str, pid: u32) -> Option<Value> {
        let config = self.config_for(port, token, false);
        let client = BridgeClient::new(Arc::new(config)).ok()?;
        let ping = client.ping(&format!("http://127.0.0.1:{port}"), None).await;
        if ping.get("connected").and_then(Value::as_bool) == Some(true)
            && ping.get("processId").and_then(Value::as_u64) == Some(u64::from(pid))
        {
            Some(ping)
        } else {
            None
        }
    }

    async fn stop_internal(
        &mut self,
        key: &str,
        save_named_scenes: bool,
        discard_unsaved: bool,
    ) -> Result<Value, ManoError> {
        let Some(worker) = self.workers.get(key) else {
            return Ok(json!({ "stopped": true, "alreadyStopped": true }));
        };
        if worker.active_leases > 0 {
            return Err(ManoError::Busy(format!(
                "worker for \"{}\" has {} active lease(s); release them before stopping",
                worker.project_name, worker.active_leases
            )));
        }
        let project = worker.project_name.clone();
        let pid = worker.pid;
        let port = worker.port;
        let token = worker.token.clone();
        let manifest_path = worker.manifest_path.clone();
        if self
            .workers
            .get_mut(key)
            .and_then(|worker| worker.child.try_wait().ok().flatten())
            .is_some()
        {
            let _ = self.workers.remove(key);
            let _ = std::fs::remove_file(&manifest_path);
            return Ok(json!({ "stopped": true, "project": project, "pid": pid }));
        }

        let args = json!({
            "saveNamedScenes": save_named_scenes,
            "discardUnsaved": discard_unsaved,
        });
        let result = self
            .send_worker_command(port, &token, "mano/worker-exit", args, true)
            .await;
        if let Some(inner) = result.get("data").or_else(|| {
            if result.get("success").is_none() {
                Some(&result)
            } else {
                None
            }
        }) && inner.get("success").and_then(Value::as_bool) == Some(false)
        {
            let code = inner
                .get("code")
                .and_then(Value::as_str)
                .unwrap_or("operation_failed");
            let message = inner
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("worker refused to stop");
            return match code {
                "dirty_scenes" | "unnamed_dirty_scene" | "compiling" | "playing" | "busy" => {
                    Err(ManoError::Busy(format!("{code}: {message}")))
                }
                _ => Err(ManoError::OperationFailed(format!("{code}: {message}"))),
            };
        }
        if result.get("success").and_then(Value::as_bool) == Some(false)
            && result.get("outcomeUnknown").and_then(Value::as_bool) != Some(true)
            && result.get("queueTransportError").and_then(Value::as_bool) != Some(true)
        {
            let message = result
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("worker did not accept the safe-exit request");
            return Err(ManoError::Busy(message.to_string()));
        }

        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            let status = self
                .workers
                .get_mut(key)
                .and_then(|worker| worker.child.try_wait().ok().flatten());
            if let Some(status) = status {
                let exit_code = status.code();
                let removed = self.workers.remove(key);
                if let Some(worker) = removed {
                    let _ = std::fs::remove_file(&worker.manifest_path);
                }
                self.release_leases_for_project(key);
                return Ok(json!({
                    "stopped": true,
                    "project": project,
                    "pid": pid,
                    "port": port,
                    "exitCode": exit_code,
                }));
            }
            sleep(Duration::from_millis(100)).await;
        }
        Err(ManoError::Busy(format!(
            "worker for \"{project}\" accepted safe exit but process {pid} did not exit within 20s; no forced kill performed"
        )))
    }

    async fn acquire_lease_internal(
        &mut self,
        project: ProjectRecord,
        requested_mode: Option<WorkerMode>,
        requested_policy: Option<Policy>,
    ) -> Result<(String, Value), ManoError> {
        let key = self
            .ensure_worker_internal(project, requested_mode, requested_policy)
            .await?;
        let lease_id = Uuid::new_v4().simple().to_string();
        let expires_at = Instant::now() + self.lease_ttl;
        self.leases.insert(
            lease_id.clone(),
            Lease {
                project_key: key.clone(),
                expires_at,
            },
        );
        if let Some(worker) = self.workers.get_mut(&key) {
            worker.active_leases += 1;
            worker.last_used = Instant::now();
            worker.state = WorkerState::Busy;
            let endpoint = json!({
                "port": worker.port,
                "token": worker.token,
                "generation": worker.generation,
                "protocolVersion": worker.protocol_version,
                "pluginVersion": worker.plugin_version,
                "queueSessionId": worker.queue_session_id,
                "workerId": worker.worker_id,
                "mode": worker.mode.as_str(),
            });
            let public = self.worker_public_json(&key).unwrap_or(Value::Null);
            return Ok((
                lease_id.clone(),
                json!({
                    "leaseId": lease_id,
                    "expiresAtMs": self.lease_ttl.as_millis() as u64,
                    "endpoint": endpoint,
                    "worker": public,
                }),
            ));
        }
        Err(ManoError::Internal(
            "worker disappeared after ensure".into(),
        ))
    }

    async fn release_lease_internal(&mut self, lease_id: &str) -> Value {
        let Some(lease) = self.leases.remove(lease_id) else {
            return json!({ "released": false, "reason": "unknown lease" });
        };
        if let Some(worker) = self.workers.get_mut(&lease.project_key) {
            worker.active_leases = worker.active_leases.saturating_sub(1);
            worker.last_used = Instant::now();
            if worker.active_leases == 0 && worker.state == WorkerState::Busy {
                worker.state = WorkerState::Ready;
            }
            return json!({
                "released": true,
                "project": worker.project_name,
                "activeLeases": worker.active_leases,
            });
        }
        json!({ "released": true })
    }

    pub async fn idle_tick(&mut self) {
        self.cleanup_expired_leases();
        // Reap dead workers first.
        let keys: Vec<String> = self.workers.keys().cloned().collect();
        for key in keys {
            self.reap_worker(&key);
        }
        let now = Instant::now();
        let candidates: Vec<String> = self
            .workers
            .iter()
            .filter(|(key, worker)| {
                worker.active_leases == 0
                    && self.leases.values().all(|lease| &lease.project_key != *key)
                    && match worker.policy {
                        Policy::Cold => true,
                        Policy::Warm => now.duration_since(worker.last_used) >= self.idle_timeout,
                        Policy::Persistent => false,
                    }
            })
            .map(|(key, _)| key.clone())
            .collect();
        for key in candidates {
            if let Err(error) = self.stop_internal(&key, false, false).await {
                debug_idle_stop(&key, &error);
            }
        }
    }

    async fn stop_all_for_shutdown(
        &mut self,
        save_named_scenes: bool,
        discard_unsaved: bool,
    ) -> Result<Value, ManoError> {
        self.cleanup_expired_leases();
        if self.leases.values().next().is_some() {
            return Err(ManoError::Busy(format!(
                "cannot stop the supervisor while {} lease(s) are active",
                self.leases.len()
            )));
        }
        let keys: Vec<String> = self.workers.keys().cloned().collect();
        let mut stopped = Vec::new();
        for key in keys {
            let result = self
                .stop_internal(&key, save_named_scenes, discard_unsaved)
                .await?;
            stopped.push(result);
        }
        Ok(json!({ "stopped": stopped }))
    }

    async fn compile_wait_internal(
        &mut self,
        project: ProjectRecord,
        wait_ms: Option<u64>,
    ) -> Result<Value, ManoError> {
        let key = normalize_path(&project.path);
        let policy = self.default_policy;
        // Hold a lease while waiting so the idle timer cannot stop the worker
        // between editor-state and compilation/errors requests.
        let acquired = self
            .acquire_lease_internal(project.clone(), None, Some(policy))
            .await;
        let (lease_id, acquired) = match acquired {
            Ok(value) => value,
            Err(error) => {
                let record = self.diagnostics.get(&key);
                let errors = record
                    .map(|record| record.errors.clone())
                    .filter(|errors| !errors.is_empty())
                    .unwrap_or_else(|| extract_compile_errors_from_error(&error.message()));
                let diagnostics = record.map(|record| {
                    json!({
                        "logPath": record.log_path,
                        "capturedAtUtc": record.captured_at_utc,
                    })
                });
                return Ok(json!({
                    "success": false,
                    "phase": "startup_failed",
                    "project": project.name,
                    "compileFinished": true,
                    "domainReady": false,
                    "compileErrors": errors,
                    "diagnostics": diagnostics,
                    "error": error.message(),
                }));
            }
        };
        let endpoint = acquired.get("endpoint").cloned().unwrap_or(Value::Null);
        let Some(port) = endpoint
            .get("port")
            .and_then(Value::as_u64)
            .and_then(|port| u16::try_from(port).ok())
        else {
            self.release_lease_internal(&lease_id).await;
            return Err(ManoError::Internal(
                "worker endpoint did not include a port".into(),
            ));
        };
        let Some(token) = endpoint
            .get("token")
            .and_then(Value::as_str)
            .map(str::to_string)
        else {
            self.release_lease_internal(&lease_id).await;
            return Err(ManoError::Internal(
                "worker endpoint did not include a token".into(),
            ));
        };

        let timeout = Duration::from_millis(wait_ms.unwrap_or(120_000).min(300_000));
        let deadline = Instant::now() + timeout;
        let outcome = loop {
            let state = self
                .send_worker_command(port, &token, "editor/state", json!({}), false)
                .await;
            let data = state.get("data").cloned().unwrap_or_else(|| state.clone());
            let compiling = data
                .get("isCompiling")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let updating = data
                .get("isUpdating")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if !compiling && !updating {
                let errors_result = self
                    .send_worker_command(port, &token, "compilation/errors", json!({}), false)
                    .await;
                let errors_payload = errors_result.get("data").unwrap_or(&errors_result);
                let mut errors: Vec<String> = errors_payload
                    .get("errors")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                if errors.is_empty()
                    && let Some(error) = errors_payload.get("error").and_then(Value::as_str)
                    && !error.is_empty()
                {
                    errors.push(error.to_string());
                }
                break json!({
                    "success": true,
                    "phase": if errors.is_empty() { "compiled" } else { "compiled_with_errors" },
                    "project": project.name,
                    "compileFinished": true,
                    "domainReady": true,
                    "isCompiling": false,
                    "compileErrors": errors,
                    "editorState": data,
                });
            }
            if Instant::now() >= deadline {
                break json!({
                    "success": false,
                    "phase": "compile_timeout",
                    "project": project.name,
                    "compileFinished": false,
                    "domainReady": false,
                    "compileErrors": [],
                    "editorState": data,
                    "error": "compilation did not finish within the wait budget",
                });
            }
            sleep(Duration::from_millis(500)).await;
        };
        self.release_lease_internal(&lease_id).await;
        Ok(outcome)
    }

    async fn handle_request(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<(Value, bool), ManoError> {
        match method {
            "ping" => Ok((
                json!({
                    "product": "Mano Unity MCP",
                    "pid": std::process::id(),
                    "version": env!("CARGO_PKG_VERSION"),
                    "workers": self.workers.len(),
                }),
                false,
            )),
            "daemon.status" => Ok((self.daemon_status_json(), false)),
            "daemon.shutdown" => {
                let save = params
                    .get("saveNamedScenes")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let discard = params
                    .get("discardUnsaved")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let stopped = self.stop_all_for_shutdown(save, discard).await?;
                let mut result = stopped;
                if let Some(object) = result.as_object_mut() {
                    object.insert("shutdown".into(), Value::Bool(true));
                }
                Ok((result, true))
            }
            "worker.ensure" | "worker.switch" => {
                let project_name = required_str(&params, "project")?;
                let project = self.resolve_project(&project_name)?;
                let mode = optional_mode(&params)?;
                let policy = optional_policy(&params)?;
                let key = self.ensure_worker_internal(project, mode, policy).await?;
                Ok((
                    json!({
                        "worker": self.worker_public_json(&key).unwrap_or(Value::Null),
                    }),
                    false,
                ))
            }
            "worker.acquire" => {
                let project_name = required_str(&params, "project")?;
                let project = self.resolve_project(&project_name)?;
                let mode = optional_mode(&params)?;
                let policy = optional_policy(&params)?;
                let (_, result) = self.acquire_lease_internal(project, mode, policy).await?;
                Ok((result, false))
            }
            "worker.release" => {
                let lease_id = required_str(&params, "leaseId")?;
                Ok((self.release_lease_internal(&lease_id).await, false))
            }
            "worker.status" | "resources" => {
                if let Some(project_name) = params.get("project").and_then(Value::as_str) {
                    let project = self.resolve_project(project_name)?;
                    let key = normalize_path(&project.path);
                    let worker = self.worker_public_json(&key).ok_or_else(|| {
                        ManoError::InvalidInput(format!(
                            "no managed worker is running for \"{project_name}\""
                        ))
                    })?;
                    Ok((json!({ "worker": worker }), false))
                } else {
                    let status = self.daemon_status_json();
                    Ok((status, false))
                }
            }
            "worker.stop" => {
                let project_name = required_str(&params, "project")?;
                let project = self.resolve_project(&project_name)?;
                let key = normalize_path(&project.path);
                let save = params
                    .get("saveNamedScenes")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let discard = params
                    .get("discardUnsaved")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let result = self.stop_internal(&key, save, discard).await?;
                Ok((result, false))
            }
            "compile.wait" => {
                let project_name = required_str(&params, "project")?;
                let project = self.resolve_project(&project_name)?;
                let wait_ms = params.get("waitMs").and_then(Value::as_u64);
                let result = self.compile_wait_internal(project, wait_ms).await?;
                Ok((result, false))
            }
            other => Err(ManoError::InvalidInput(format!(
                "unknown supervisor method: {other}"
            ))),
        }
    }
}

fn optional_mode(params: &Value) -> Result<Option<WorkerMode>, ManoError> {
    match params.get("mode").and_then(Value::as_str) {
        None | Some("") => Ok(None),
        Some(mode) => match WorkerMode::parse(mode) {
            Some(mode) => Ok(Some(mode)),
            None => Err(ManoError::ModeOrPackageRequired(format!(
                "mode \"{mode}\" is not available through the supervisor in this build; use batch-gpu or batch-cpu. runtime/gui/offline require explicit mode support."
            ))),
        },
    }
}

fn optional_policy(params: &Value) -> Result<Option<Policy>, ManoError> {
    match params.get("policy").and_then(Value::as_str) {
        None | Some("") => Ok(None),
        Some(policy) => Policy::parse(policy)
            .map(Some)
            .ok_or_else(|| ManoError::InvalidInput(format!("unknown worker policy: {policy}"))),
    }
}

fn required_str(params: &Value, key: &str) -> Result<String, ManoError> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_string)
        .ok_or_else(|| ManoError::InvalidInput(format!("missing required parameter: {key}")))
}

fn generate_token() -> String {
    let mut token = Uuid::new_v4().simple().to_string();
    token.push_str(&Uuid::new_v4().simple().to_string());
    token
}

fn env_u64(name: &str, fallback: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(fallback)
}

fn env_usize(name: &str, fallback: usize) -> usize {
    env_u64(name, fallback as u64) as usize
}

fn now_rfc3339() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".into())
}

fn format_unix_rfc3339(seconds: u64) -> String {
    i64::try_from(seconds)
        .ok()
        .and_then(|seconds| OffsetDateTime::from_unix_timestamp(seconds).ok())
        .and_then(|time| time.format(&Rfc3339).ok())
        .unwrap_or_else(now_rfc3339)
}

fn normalize_path(path: &str) -> String {
    let cleaned = clean_windows_path(path)
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_string();
    if cfg!(windows) {
        cleaned.to_lowercase()
    } else {
        cleaned
    }
}

pub fn clean_windows_path(path: &str) -> String {
    let trimmed = path.trim_matches('"');
    if let Some(rest) = trimmed.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = trimmed.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        trimmed.to_string()
    }
}

fn slug(value: &str) -> String {
    let slug: String = value
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let slug = slug.trim_matches('-').to_string();
    if slug.is_empty() {
        "project".into()
    } else {
        slug
    }
}

fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let temp = path.with_extension(format!("tmp-{}", Uuid::new_v4().simple()));
    std::fs::write(&temp, bytes)?;
    if path.exists() {
        let _ = std::fs::remove_file(path);
    }
    std::fs::rename(&temp, path)
}

fn read_registry_entries(path: &Path) -> Vec<Value> {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let raw = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    match serde_json::from_str::<Value>(raw) {
        Ok(Value::Array(items)) => items,
        _ => Vec::new(),
    }
}

fn find_registered_worker(registry_path: &Path, pid: u32, project_path: &str) -> Option<Value> {
    read_registry_entries(registry_path)
        .into_iter()
        .find(|entry| {
            entry.get("processId").and_then(Value::as_u64) == Some(u64::from(pid))
                && entry.get("managed").and_then(Value::as_bool) == Some(true)
                && entry
                    .get("projectPath")
                    .and_then(Value::as_str)
                    .is_some_and(|path| normalize_path(path) == normalize_path(project_path))
        })
}

fn extract_compile_errors(log_path: &Path) -> Vec<String> {
    let Ok(text) = std::fs::read_to_string(log_path) else {
        return Vec::new();
    };
    let mut errors = Vec::new();
    for line in text.lines() {
        if line.contains("error CS") && !errors.iter().any(|existing| existing == line.trim()) {
            errors.push(line.trim().to_string());
            if errors.len() >= 50 {
                break;
            }
        }
    }
    errors
}

fn extract_compile_errors_from_error(message: &str) -> Vec<String> {
    message
        .split(" | ")
        .filter(|part| part.contains("error CS"))
        .map(str::to_string)
        .collect()
}

fn log_tail(log_path: &Path, lines: usize) -> String {
    let Ok(text) = std::fs::read_to_string(log_path) else {
        return "log unavailable".into();
    };
    let collected: Vec<&str> = text.lines().rev().take(lines).collect();
    collected.into_iter().rev().collect::<Vec<_>>().join(" | ")
}

fn debug_idle_stop(key: &str, error: &ManoError) {
    warn!(worker = key, error = %error, "idle managed worker could not be stopped safely; left running");
}

pub async fn serve_daemon() -> Result<(), ManoError> {
    // If another daemon answers, do not start a second supervisor.
    if ipc::try_connect().await.is_some() {
        return Err(ManoError::Busy(
            "supervisor daemon is already running".into(),
        ));
    }
    let supervisor = Arc::new(Mutex::new(Supervisor::new()?));
    let token = generate_token();
    let pipe_name = paths::pipe_name();
    let first = ServerOptions::new()
        .first_pipe_instance(true)
        .create(&pipe_name)
        .map_err(|error| ManoError::Config(format!("cannot create supervisor pipe: {error}")))?;
    let info = DaemonInfo {
        pid: std::process::id(),
        pipe: pipe_name.clone(),
        token: token.clone(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        started_at_utc: now_rfc3339(),
    };
    write_daemon_info(&info)
        .map_err(|error| ManoError::Config(format!("cannot write daemon info: {error}")))?;
    let shutdown = Arc::new(Notify::new());

    // Idle monitor
    let idle_supervisor = Arc::clone(&supervisor);
    let idle_shutdown = Arc::clone(&shutdown);
    let idle_interval = supervisor.lock().await.idle_check_interval();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = idle_shutdown.notified() => break,
                _ = sleep(idle_interval) => {
                    let mut guard = idle_supervisor.lock().await;
                    guard.idle_tick().await;
                }
            }
        }
    });

    info!(pid = std::process::id(), pipe = %pipe_name, "supervisor daemon listening");
    let mut server = first;
    loop {
        tokio::select! {
            _ = shutdown.notified() => break,
            connected = server.connect() => {
                if let Err(error) = connected {
                    warn!(error = %error, "supervisor pipe connect failed");
                    continue;
                }
            }
        }
        let connected = server;
        match ServerOptions::new().create(&pipe_name) {
            Ok(next) => server = next,
            Err(error) => {
                warn!(error = %error, "failed to create next supervisor pipe instance");
                break;
            }
        }
        let connection_supervisor = Arc::clone(&supervisor);
        let connection_token = token.clone();
        let connection_shutdown = Arc::clone(&shutdown);
        tokio::spawn(async move {
            let _ = handle_connection(
                connected,
                connection_supervisor,
                connection_token,
                connection_shutdown,
            )
            .await;
        });
    }
    remove_daemon_info_if_pid(std::process::id());
    Ok(())
}

async fn handle_connection(
    stream: tokio::net::windows::named_pipe::NamedPipeServer,
    supervisor: Arc<Mutex<Supervisor>>,
    token: String,
    shutdown: Arc<Notify>,
) -> std::io::Result<()> {
    let (read_half, mut write_half) = tokio::io::split(stream);
    let mut reader = BufReader::new(read_half);
    loop {
        let mut line = String::new();
        let read = reader.read_line(&mut line).await?;
        if read == 0 {
            break;
        }
        if line.trim().is_empty() {
            continue;
        }
        let request: IpcRequest = match serde_json::from_str(&line) {
            Ok(request) => request,
            Err(_) => {
                let response = IpcResponse {
                    id: 0,
                    ok: false,
                    result: None,
                    error: Some(IpcErrorBody {
                        code: "protocol_error".into(),
                        message: "invalid JSON request".into(),
                        exit_code: 1,
                    }),
                };
                write_response(&mut write_half, &response).await?;
                break;
            }
        };
        if !constant_time_eq(request.token.as_bytes(), token.as_bytes()) {
            let response = IpcResponse {
                id: request.id,
                ok: false,
                result: None,
                error: Some(IpcErrorBody {
                    code: "invalid_input".into(),
                    message: "unauthorized supervisor IPC request".into(),
                    exit_code: 2,
                }),
            };
            write_response(&mut write_half, &response).await?;
            break;
        }
        let mut guard = supervisor.lock().await;
        let outcome = guard.handle_request(&request.method, request.params).await;
        drop(guard);
        let (response, should_shutdown) = match outcome {
            Ok((value, shutdown_flag)) => (IpcResponse::ok(request.id, value), shutdown_flag),
            Err(error) => (IpcResponse::error(request.id, &error), false),
        };
        write_response(&mut write_half, &response).await?;
        if should_shutdown {
            shutdown.notify_waiters();
            break;
        }
    }
    Ok(())
}

async fn write_response(
    write_half: &mut tokio::io::WriteHalf<tokio::net::windows::named_pipe::NamedPipeServer>,
    response: &IpcResponse,
) -> std::io::Result<()> {
    let text = serde_json::to_string(response).unwrap_or_else(|_| "{}".into());
    write_half.write_all(text.as_bytes()).await?;
    write_half.write_all(b"\n").await?;
    write_half.flush().await
}

/// Capability verification gets at least a short window after registration and
/// otherwise may use the remaining startup budget (first import/domain reloads
/// can take longer than a fixed 15 seconds).
fn verification_deadline(startup_deadline: Instant, now: Instant) -> Instant {
    startup_deadline.max(now + Duration::from_secs(15))
}

fn worker_info_matches(info: &Value, generation: u64, project_path: &str, pid: u32) -> bool {
    info.get("role").and_then(Value::as_str) == Some("managed-worker")
        && info.get("generation").and_then(Value::as_u64) == Some(generation)
        && info
            .get("projectPath")
            .and_then(Value::as_str)
            .is_some_and(|path| normalize_path(path) == normalize_path(project_path))
        && info.get("processId").and_then(Value::as_u64) == Some(u64::from(pid))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for index in 0..a.len() {
        diff |= a[index] ^ b[index];
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capability_verification_uses_startup_budget_with_minimum_window() {
        let now = Instant::now();
        let short_deadline = now + Duration::from_secs(5);
        assert_eq!(
            verification_deadline(short_deadline, now),
            now + Duration::from_secs(15)
        );
        let long_deadline = now + Duration::from_secs(120);
        assert_eq!(verification_deadline(long_deadline, now), long_deadline);
    }

    #[test]
    fn worker_info_requires_identity_fields() {
        let path = "C:/Work/Game";
        let info = json!({
            "role": "managed-worker",
            "generation": 2,
            "projectPath": path,
            "processId": 42
        });
        assert!(worker_info_matches(&info, 2, path, 42));
        assert!(!worker_info_matches(&info, 3, path, 42));
        assert!(!worker_info_matches(&info, 2, "C:/Work/Game2", 42));
        assert!(!worker_info_matches(&info, 2, path, 43));
    }
}
