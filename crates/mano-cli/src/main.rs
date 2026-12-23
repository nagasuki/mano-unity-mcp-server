use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use clap::{Args, Parser, Subcommand};
use mano_contracts::{ExitCode, ManoError};
use mano_mcp::{Runtime, ToolResponse, run_stdio};
use mano_registry::Registry;
use mano_supervisor::{IpcClient, ProjectCatalog, ensure_daemon, serve_daemon, try_connect};
use mano_transport::{Config, same_project};
use rmcp::model::ContentBlock;
use serde_json::{Map, Value, json};

#[derive(Debug, Parser)]
#[command(
    name = "manou",
    version,
    about = "Mano Unity MCP native CLI, MCP stdio adapter and shared supervisor",
    long_about = "Mano Unity MCP native executable. No Node.js is required at runtime. MCP stdio is served by `manou mcp serve`; stdout in --json mode is JSON only."
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Serve MCP over stdio (stdout is reserved for JSON-RPC)
    Mcp {
        #[command(subcommand)]
        command: McpCommand,
    },
    /// Manage the durable project catalog
    Project {
        #[command(subcommand)]
        command: ProjectCommand,
    },
    /// Inspect the embedded upstream tool registry
    Tools {
        #[command(subcommand)]
        command: ToolsCommand,
    },
    /// Invoke any upstream Unity tool through the same native routing contract
    Call(CallArgs),
    /// Save native scene or UI previews from a managed project worker as PNG files
    Preview {
        #[command(subcommand)]
        command: PreviewCommand,
    },
    /// Check native runtime, registry, bridge and environment readiness
    Doctor(DoctorArgs),
    /// Start/stop/status for the shared per-user supervisor daemon
    Daemon {
        #[command(subcommand)]
        command: DaemonCommand,
    },
    /// Start/stop/status/switch managed Unity batch workers
    Worker {
        #[command(subcommand)]
        command: WorkerCommand,
    },
    /// Wait for current Unity compilation state and return durable diagnostics
    Compile(CompileArgs),
    /// Show upstream attribution and license information
    Credits,
}

#[derive(Debug, Subcommand)]
enum DaemonCommand {
    /// Run the supervisor daemon in the foreground (usually spawned hidden)
    #[command(hide = true)]
    Serve,
    /// Ensure the daemon is running and show its status
    Start(DaemonJsonArgs),
    /// Show daemon status without auto-starting it
    Status(DaemonJsonArgs),
    /// Stop idle managed workers and shut the daemon down
    Stop(DaemonStopArgs),
}

#[derive(Debug, Subcommand)]
enum WorkerCommand {
    /// Start (or ensure) a managed worker for a project
    Start(WorkerStartArgs),
    /// Show one project worker or all workers with memory metrics
    Status(WorkerStatusArgs),
    /// Safely stop an idle managed worker
    Stop(WorkerStopArgs),
    /// Switch graphics mode by safely restarting an idle worker
    Switch(WorkerStartArgs),
}

#[derive(Debug, Args)]
struct DaemonJsonArgs {
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct DaemonStopArgs {
    #[arg(long)]
    save_named: bool,
    #[arg(long)]
    discard_unsaved: bool,
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct WorkerStartArgs {
    #[arg(long)]
    project: String,
    #[arg(long)]
    mode: Option<String>,
    #[arg(long)]
    policy: Option<String>,
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct WorkerStatusArgs {
    #[arg(long)]
    project: Option<String>,
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct WorkerStopArgs {
    #[arg(long)]
    project: String,
    #[arg(long)]
    save_named: bool,
    #[arg(long)]
    discard_unsaved: bool,
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct CompileArgs {
    #[arg(long)]
    project: String,
    #[arg(long)]
    wait_ms: Option<u64>,
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Subcommand)]
enum McpCommand {
    Serve,
}

#[derive(Debug, Subcommand)]
enum ProjectCommand {
    /// Add a Unity project directory to the user-scoped catalog
    Add(ProjectAddArgs),
    /// List registered projects
    List(ProjectListArgs),
    /// Remove a project from the catalog (does not touch project files)
    Remove(ProjectNameArgs),
    /// Refresh Unity version metadata for a registered project
    Refresh(ProjectNameArgs),
}

#[derive(Debug, Args)]
struct ProjectAddArgs {
    #[arg(long)]
    path: PathBuf,
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct ProjectListArgs {
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct ProjectNameArgs {
    name: String,
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Subcommand)]
enum ToolsCommand {
    /// List exposed tools (or every declared tool with --all)
    List(ToolsListArgs),
    /// Show one tool's schema, route and gateway contract
    Describe(ToolsDescribeArgs),
}

#[derive(Debug, Args)]
struct ToolsListArgs {
    /// Include advanced tools and the two meta gateways
    #[arg(long)]
    all: bool,
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct ToolsDescribeArgs {
    name: String,
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct CallArgs {
    tool: String,
    /// Project name from the catalog. Requires a running managed worker lease.
    #[arg(long)]
    project: Option<String>,
    /// Explicit Unity Editor bridge port (safe stateless routing)
    #[arg(long)]
    port: Option<u16>,
    /// JSON object file containing tool arguments
    #[arg(long)]
    args_file: Option<PathBuf>,
    /// Inline JSON object containing tool arguments
    #[arg(long)]
    args: Option<String>,
    /// Use a stable per-call agent identity
    #[arg(long)]
    agent_id: Option<String>,
    /// Print the full content-block result as JSON
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct DoctorArgs {
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Subcommand)]
enum PreviewCommand {
    /// Render one camera from the active project worker's scene
    Scene(PreviewSceneArgs),
    /// Render isolated uGUI, TMP or UI Toolkit content at one or more viewports
    Ui(PreviewUiArgs),
}

#[derive(Debug, Args)]
struct PreviewSceneArgs {
    /// Project name from the catalog. Requires a managed worker lease.
    #[arg(long)]
    project: String,
    /// Camera scene object name/path; omitted = Camera.main
    #[arg(long)]
    camera: Option<String>,
    /// WIDTHxHEIGHT or 720p/1080p/1440p/4k/ultrawide
    #[arg(long, default_value = "1280x720")]
    size: String,
    /// Directory for saved PNG files (default: OS temp/manou-previews)
    #[arg(long)]
    out: Option<PathBuf>,
    /// Stable per-call agent identity
    #[arg(long)]
    agent_id: Option<String>,
    /// Print a JSON summary (paths, dimensions, metadata)
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct PreviewUiArgs {
    /// Project name from the catalog. Requires a managed worker lease.
    #[arg(long)]
    project: String,
    /// uGUI or UI Toolkit prefab asset path (exactly one of prefab/scene)
    #[arg(long)]
    prefab: Option<String>,
    /// Scene asset path (exactly one of prefab/scene)
    #[arg(long)]
    scene: Option<String>,
    /// Viewport size; repeat for multiple outputs (default 1280x720)
    #[arg(long = "size")]
    sizes: Vec<String>,
    /// Directory for saved PNG files (default: OS temp/manou-previews)
    #[arg(long)]
    out: Option<PathBuf>,
    /// Stable per-call agent identity
    #[arg(long)]
    agent_id: Option<String>,
    /// Print a JSON summary (paths, dimensions, metadata)
    #[arg(long)]
    json: bool,
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    let daemon_serve = matches!(
        &cli.command,
        Commands::Daemon {
            command: DaemonCommand::Serve
        }
    );
    if daemon_serve {
        let log_path = std::env::var("MANO_DAEMON_LOG_FILE")
            .map(PathBuf::from)
            .unwrap_or_else(|_| mano_supervisor::paths::daemon_log_path());
        mano_observability::init_logging_to_file(&log_path);
    } else {
        mano_observability::init_logging();
    }
    let wants_json = command_wants_json(&cli);
    match run(cli).await {
        Ok(code) => std::process::exit(code),
        Err(error) => {
            if wants_json {
                println!(
                    "{}",
                    serde_json::to_string(&error.to_json()).unwrap_or_else(|_| "{}".into())
                );
            } else {
                eprintln!("manou: {error}");
            }
            std::process::exit(error.exit_code().as_i32());
        }
    }
}

fn command_wants_json(cli: &Cli) -> bool {
    match &cli.command {
        Commands::Mcp { .. } | Commands::Credits => false,
        Commands::Project { command } => match command {
            ProjectCommand::Add(args) => args.json,
            ProjectCommand::List(args) => args.json,
            ProjectCommand::Remove(args) | ProjectCommand::Refresh(args) => args.json,
        },
        Commands::Tools { command } => match command {
            ToolsCommand::List(args) => args.json,
            ToolsCommand::Describe(args) => args.json,
        },
        Commands::Call(args) => args.json,
        Commands::Preview { command } => match command {
            PreviewCommand::Scene(args) => args.json,
            PreviewCommand::Ui(args) => args.json,
        },
        Commands::Doctor(args) => args.json,
        Commands::Compile(args) => args.json,
        Commands::Daemon { command } => match command {
            DaemonCommand::Serve => false,
            DaemonCommand::Start(args) | DaemonCommand::Status(args) => args.json,
            DaemonCommand::Stop(args) => args.json,
        },
        Commands::Worker { command } => match command {
            WorkerCommand::Start(args) | WorkerCommand::Switch(args) => args.json,
            WorkerCommand::Status(args) => args.json,
            WorkerCommand::Stop(args) => args.json,
        },
    }
}

async fn registry_runtime() -> Result<(Arc<Registry>, Arc<Runtime>), ManoError> {
    let registry =
        Arc::new(Registry::load_builtin().map_err(|error| ManoError::Protocol(error.to_string()))?);
    let runtime = Runtime::from_env(Arc::clone(&registry))?;
    Ok((registry, runtime))
}

async fn run(cli: Cli) -> Result<i32, ManoError> {
    match cli.command {
        Commands::Mcp { command } => match command {
            McpCommand::Serve => {
                let (_, runtime) = registry_runtime().await?;
                run_stdio(runtime).await?;
                Ok(ExitCode::Success.as_i32())
            }
        },
        Commands::Project { command } => run_project(command),
        Commands::Tools { command } => run_tools(command),
        Commands::Call(args) => run_call(args).await,
        Commands::Preview { command } => run_preview(command).await,
        Commands::Doctor(args) => run_doctor(args).await,
        Commands::Daemon { command } => run_daemon(command).await,
        Commands::Worker { command } => run_worker(command).await,
        Commands::Compile(args) => run_compile(args).await,
        Commands::Credits => {
            print_credits();
            Ok(ExitCode::Success.as_i32())
        }
    }
}

fn run_project(command: ProjectCommand) -> Result<i32, ManoError> {
    let mut catalog = ProjectCatalog::load_default().map_err(ManoError::from)?;
    match command {
        ProjectCommand::Add(args) => {
            let record = catalog.add(&args.path).map_err(ManoError::from)?;
            if args.json {
                println!(
                    "{}",
                    serde_json::to_string(&record)
                        .map_err(|error| ManoError::Protocol(error.to_string()))?
                );
            } else {
                println!(
                    "Added {} at {}{}",
                    record.name,
                    record.path,
                    record
                        .unity_version
                        .as_ref()
                        .map(|version| format!(" (Unity {version})"))
                        .unwrap_or_default()
                );
            }
        }
        ProjectCommand::List(args) => {
            let projects = catalog.list();
            if args.json {
                println!(
                    "{}",
                    serde_json::to_string(&json!({
                        "count": projects.len(),
                        "projects": projects,
                    }))
                    .map_err(|error| ManoError::Protocol(error.to_string()))?
                );
            } else if projects.is_empty() {
                println!("No projects registered.");
            } else {
                for project in projects {
                    println!(
                        "{}\t{}\t{}",
                        project.name,
                        project.path,
                        project.unity_version.as_deref().unwrap_or("unknown")
                    );
                }
            }
        }
        ProjectCommand::Remove(args) => {
            let record = catalog.remove(&args.name).map_err(ManoError::from)?;
            if args.json {
                println!(
                    "{}",
                    serde_json::to_string(&json!({
                        "removed": true,
                        "project": record,
                    }))
                    .map_err(|error| ManoError::Protocol(error.to_string()))?
                );
            } else {
                println!(
                    "Removed {} from the catalog (project files untouched).",
                    record.name
                );
            }
        }
        ProjectCommand::Refresh(args) => {
            let record = catalog.refresh(&args.name).map_err(ManoError::from)?;
            if args.json {
                println!(
                    "{}",
                    serde_json::to_string(&record)
                        .map_err(|error| ManoError::Protocol(error.to_string()))?
                );
            } else {
                println!(
                    "Refreshed {}: Unity {}",
                    record.name,
                    record.unity_version.as_deref().unwrap_or("unknown")
                );
            }
        }
    }
    Ok(ExitCode::Success.as_i32())
}

fn run_tools(command: ToolsCommand) -> Result<i32, ManoError> {
    let registry =
        Registry::load_builtin().map_err(|error| ManoError::Protocol(error.to_string()))?;
    match command {
        ToolsCommand::List(args) => {
            let specs: Vec<_> = if args.all {
                registry.tools().iter().collect()
            } else {
                registry.exposed_tools().collect()
            };
            if args.json {
                let tools: Vec<Value> = specs
                    .iter()
                    .map(|spec| {
                        json!({
                            "name": spec.name,
                            "tier": spec.tier,
                            "operation": spec.operation,
                            "description": spec.description,
                            "route": spec.route,
                            "exposedDirectly": spec.exposed_directly,
                        })
                    })
                    .collect();
                println!(
                    "{}",
                    serde_json::to_string(&json!({
                        "count": tools.len(),
                        "tools": tools,
                    }))
                    .map_err(|error| ManoError::Protocol(error.to_string()))?
                );
            } else {
                for spec in &specs {
                    let route = spec.route.as_deref().unwrap_or("-");
                    println!("{}\t{}\t{}", spec.name, spec.tier, route);
                }
                println!("{} tool(s)", specs.len());
            }
        }
        ToolsCommand::Describe(args) => {
            let Some(spec) = registry.tool(&args.name) else {
                return Err(ManoError::InvalidInput(format!(
                    "unknown tool: {}. Use `manou tools list --all` to inspect tool names.",
                    args.name
                )));
            };
            if args.json {
                let value = json!({
                    "name": spec.name,
                    "tier": spec.tier,
                    "operation": spec.operation,
                    "description": spec.description,
                    "inputSchema": spec.input_schema,
                    "required": spec.required,
                    "route": spec.route,
                    "routeSource": spec.route_source,
                    "lazyRoute": spec.lazy_route,
                    "lazyDispatchMatchesHandler": spec.lazy_dispatch_matches_handler,
                    "readOnlyPolicy": spec.read_only_policy,
                    "gateway": spec.gateway,
                    "exposedDirectly": spec.exposed_directly,
                    "specialEndpoint": spec.special_endpoint,
                    "source": spec.source,
                });
                println!(
                    "{}",
                    serde_json::to_string_pretty(&value)
                        .map_err(|error| ManoError::Protocol(error.to_string()))?
                );
            } else {
                println!("{} [{}]", spec.name, spec.tier);
                println!("{}", spec.description);
                println!(
                    "route: {}",
                    spec.route
                        .as_deref()
                        .unwrap_or("(none; see gateway/special endpoint)")
                );
                if let Some(lazy) = &spec.lazy_route {
                    println!("lazy route: {lazy}");
                }
                if spec.exposed_directly {
                    println!(
                        "exposure: directly exposed MCP tool (with injected port where applicable)"
                    );
                } else {
                    println!("exposure: via unity_advanced_tool");
                }
                println!(
                    "schema:\n{}",
                    serde_json::to_string_pretty(&spec.input_schema)
                        .map_err(|error| ManoError::Protocol(error.to_string()))?
                );
            }
        }
    }
    Ok(ExitCode::Success.as_i32())
}

async fn run_call(args: CallArgs) -> Result<i32, ManoError> {
    if args.args_file.is_some() && args.args.is_some() {
        return Err(ManoError::InvalidInput(
            "use either --args-file or --args, not both".into(),
        ));
    }
    let raw = if let Some(path) = &args.args_file {
        std::fs::read_to_string(path).map_err(|error| {
            ManoError::InvalidInput(format!("could not read {}: {error}", path.display()))
        })?
    } else if let Some(raw) = &args.args {
        raw.clone()
    } else {
        "{}".to_string()
    };
    let parsed: Value = serde_json::from_str(&raw).map_err(|error| {
        ManoError::InvalidInput(format!("tool arguments must be valid JSON: {error}"))
    })?;
    let Value::Object(mut tool_args) = parsed else {
        return Err(ManoError::InvalidInput(
            "tool arguments must be a JSON object".into(),
        ));
    };

    let registry =
        Arc::new(Registry::load_builtin().map_err(|error| ManoError::Protocol(error.to_string()))?);
    let mut port = args.port;
    let mut worker_lease: Option<(mano_supervisor::IpcClient, String)> = None;
    let mut runtime_override: Option<Arc<Runtime>> = None;

    if let Some(project_name) = &args.project {
        if port.is_none() {
            // Project-pinned invocation goes through the single shared supervisor:
            // acquire a lease, receive the verified worker endpoint/token, then call.
            let mut client = ensure_daemon().await?;
            let acquired = client
                .request_default("worker.acquire", json!({ "project": project_name }))
                .await?;
            let lease_id = acquired
                .get("leaseId")
                .and_then(Value::as_str)
                .map(str::to_string);
            let endpoint = acquired.get("endpoint").cloned().unwrap_or(Value::Null);
            let endpoint_port = endpoint
                .get("port")
                .and_then(Value::as_u64)
                .and_then(|port| u16::try_from(port).ok());
            let token = endpoint
                .get("token")
                .and_then(Value::as_str)
                .map(str::to_string);
            let (Some(lease_id), Some(endpoint_port), Some(token)) =
                (lease_id.clone(), endpoint_port, token)
            else {
                if let Some(lease_id) = lease_id {
                    let _ = client
                        .request_default("worker.release", json!({ "leaseId": lease_id }))
                        .await;
                }
                return Err(ManoError::Protocol(
                    "supervisor worker.acquire returned an invalid endpoint payload".into(),
                ));
            };
            let mut config = Config::from_env();
            config.editor_bridge_port = endpoint_port;
            config.worker_token = Some(token);
            match Runtime::new(config, Arc::clone(&registry)) {
                Ok(runtime) => {
                    port = Some(endpoint_port);
                    runtime_override = Some(runtime);
                    worker_lease = Some((client, lease_id));
                }
                Err(error) => {
                    let _ = client
                        .request_default("worker.release", json!({ "leaseId": lease_id }))
                        .await;
                    return Err(error);
                }
            }
        } else {
            let runtime = Runtime::from_env(Arc::clone(&registry))?;
            let catalog = ProjectCatalog::load_default().map_err(ManoError::from)?;
            let Some(project) = catalog.get(project_name).cloned() else {
                return Err(ManoError::InvalidInput(format!(
                    "project \"{project_name}\" is not registered. Run `manou project add --path ...` first."
                )));
            };
            let selected_port = port.unwrap_or(0);
            let live = runtime.discover_live_instances().await;
            let Some(instance) = live.iter().find(|instance| {
                instance.get("port").and_then(Value::as_u64) == Some(u64::from(selected_port))
            }) else {
                return Err(ManoError::Busy(format!(
                    "no live Unity bridge was verified on port {selected_port}; refusing to route project-pinned work"
                )));
            };
            let project_identity = json!({
                "projectPath": project.path,
                "projectName": project.name,
            });
            if !same_project(instance, &project_identity) {
                return Err(ManoError::Busy(format!(
                    "port {selected_port} belongs to a different Unity project ({}) than catalog project \"{}\"; refusing cross-project routing",
                    instance
                        .get("projectName")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown"),
                    project.name
                )));
            }
            runtime_override = Some(runtime);
        }
    }
    let runtime = match runtime_override {
        Some(runtime) => runtime,
        None => Runtime::from_env(Arc::clone(&registry))?,
    };

    let exposed = registry
        .tool(&args.tool)
        .is_some_and(|spec| spec.exposed_directly);
    let (invoked_name, invoked_args) = if exposed {
        if let Some(port) = port {
            tool_args.insert("port".into(), json!(port));
        }
        (args.tool.clone(), tool_args)
    } else {
        let mut gateway_args = Map::new();
        gateway_args.insert("tool".into(), Value::String(args.tool.clone()));
        gateway_args.insert("params".into(), Value::Object(tool_args));
        if let Some(port) = port {
            gateway_args.insert("port".into(), json!(port));
        }
        ("unity_advanced_tool".to_string(), gateway_args)
    };
    let mut meta = Map::new();
    if let Some(agent_id) = &args.agent_id {
        meta.insert("agentId".into(), Value::String(agent_id.clone()));
    }
    let meta = if meta.is_empty() { None } else { Some(meta) };
    let response = runtime
        .call_tool(&invoked_name, Some(invoked_args), meta, None)
        .await;
    if let Some((mut client, lease_id)) = worker_lease
        && let Err(error) = client
            .request_default("worker.release", json!({ "leaseId": lease_id }))
            .await
    {
        eprintln!("manou: warning: failed to release worker lease: {error}");
    }

    if args.json {
        let content = serde_json::to_value(&response.content)
            .map_err(|error| ManoError::Protocol(error.to_string()))?;
        println!(
            "{}",
            serde_json::to_string(&json!({
                "success": !response.is_error,
                "isError": response.is_error,
                "tool": args.tool,
                "outcomeCertainty": "known",
                "content": content,
            }))
            .map_err(|error| ManoError::Protocol(error.to_string()))?
        );
    } else {
        for block in serde_json::to_value(&response.content)
            .ok()
            .and_then(|value| value.as_array().cloned())
            .unwrap_or_default()
        {
            if block.get("type").and_then(Value::as_str) == Some("text") {
                if let Some(text) = block.get("text").and_then(Value::as_str) {
                    println!("{text}");
                }
            } else if block.get("type").and_then(Value::as_str) == Some("image") {
                let data_len = block
                    .get("data")
                    .and_then(Value::as_str)
                    .map(str::len)
                    .unwrap_or(0);
                let mime = block
                    .get("mimeType")
                    .and_then(Value::as_str)
                    .unwrap_or("image/png");
                println!(
                    "[image output: {mime}, {data_len} base64 chars; use --json for the full payload]"
                );
            }
        }
    }
    let content_value = serde_json::to_value(&response.content).ok();
    Ok(tool_error_exit_code(
        response.is_error,
        content_value.as_ref(),
    ))
}

async fn run_preview(command: PreviewCommand) -> Result<i32, ManoError> {
    match command {
        PreviewCommand::Scene(args) => run_preview_scene(args).await,
        PreviewCommand::Ui(args) => run_preview_ui(args).await,
    }
}

fn parse_preview_size_input(value: &str) -> Result<(u32, u32), ManoError> {
    let text = value.trim().to_ascii_lowercase();
    let parsed = match text.as_str() {
        "720p" => Some((1280u32, 720u32)),
        "1080p" => Some((1920, 1080)),
        "1440p" => Some((2560, 1440)),
        "2160p" | "4k" => Some((3840, 2160)),
        "ultrawide" => Some((3440, 1440)),
        _ => {
            let parts: Vec<&str> = text
                .split(['x', '×'])
                .map(str::trim)
                .filter(|part| !part.is_empty())
                .collect();
            if parts.len() == 2 {
                parts[0]
                    .parse::<u32>()
                    .ok()
                    .zip(parts[1].parse::<u32>().ok())
            } else {
                None
            }
        }
    }
    .ok_or_else(|| {
        ManoError::InvalidInput(format!(
            "invalid preview size '{value}'; use WIDTHxHEIGHT, 720p, 1080p, 1440p, 4k or ultrawide"
        ))
    })?;
    let (width, height) = parsed;
    if width == 0
        || height == 0
        || width > 8192
        || height > 8192
        || u64::from(width) * u64::from(height) > 33_554_432
    {
        return Err(ManoError::InvalidInput(format!(
            "preview size {width}x{height} is outside the native capture limit (1..8192 per axis, at most 33554432 pixels)"
        )));
    }
    Ok((width, height))
}

fn preview_output_directory(out: Option<PathBuf>) -> Result<PathBuf, ManoError> {
    let dir = out.unwrap_or_else(|| std::env::temp_dir().join("manou-previews"));
    std::fs::create_dir_all(&dir).map_err(|error| {
        ManoError::InvalidInput(format!(
            "cannot create preview output directory {}: {error}",
            dir.display()
        ))
    })?;
    Ok(dir)
}

fn preview_stamp() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0)
}

fn preview_safe_component(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '-' | '_') {
                character
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('-');
    if trimmed.is_empty() {
        "preview".to_string()
    } else {
        trimmed.chars().take(48).collect()
    }
}

fn preview_source_component(source: &str) -> String {
    Path::new(source)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .map(preview_safe_component)
        .unwrap_or_else(|| "ui".to_string())
}

fn preview_extension(mime: &str) -> &'static str {
    if mime.contains("jpeg") || mime.contains("jpg") {
        "jpg"
    } else {
        "png"
    }
}

fn preview_response_text(response: &ToolResponse) -> String {
    response
        .content
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text(text) => Some(text.text.clone()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn preview_response_contains(response: &ToolResponse, needle: &str) -> bool {
    preview_response_text(response).contains(needle)
}

fn preview_response_images(response: &ToolResponse) -> Vec<(String, String)> {
    response
        .content
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Image(image) => Some((image.mime_type.clone(), image.data.clone())),
            _ => None,
        })
        .collect()
}

fn save_preview_image(
    directory: &Path,
    filename: &str,
    data: &str,
) -> Result<(PathBuf, usize), ManoError> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.trim())
        .map_err(|error| {
            ManoError::OperationFailed(format!("preview image base64 is invalid: {error}"))
        })?;
    let path = directory.join(filename);
    std::fs::write(&path, &bytes).map_err(|error| {
        ManoError::OperationFailed(format!(
            "could not write preview image {}: {error}",
            path.display()
        ))
    })?;
    Ok((path, bytes.len()))
}

fn report_preview_failure(response: &ToolResponse, json_output: bool) -> i32 {
    let content = serde_json::to_value(&response.content).ok();
    let code = tool_error_exit_code(response.is_error, content.as_ref());
    let text = preview_response_text(response);
    if json_output {
        println!(
            "{}",
            json!({
                "success": false,
                "isError": response.is_error,
                "exitCode": code,
                "content": content,
            })
        );
    } else if text.is_empty() {
        eprintln!("manou: preview failed without a message");
    } else {
        eprintln!("manou: {text}");
    }
    code
}

async fn acquire_preview_worker(
    registry: Arc<Registry>,
    project: &str,
) -> Result<(Arc<Runtime>, Option<(IpcClient, String)>, u16), ManoError> {
    let mut client = ensure_daemon().await?;
    let acquired = client
        .request_default("worker.acquire", json!({ "project": project }))
        .await?;
    let lease_id = acquired
        .get("leaseId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let endpoint = acquired.get("endpoint").cloned().unwrap_or(Value::Null);
    let endpoint_port = endpoint
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|port| u16::try_from(port).ok());
    let token = endpoint
        .get("token")
        .and_then(Value::as_str)
        .map(str::to_string);
    let (Some(lease_id), Some(endpoint_port), Some(token)) =
        (lease_id.clone(), endpoint_port, token)
    else {
        if let Some(lease_id) = lease_id
            && let Err(error) = client
                .request_default("worker.release", json!({ "leaseId": lease_id }))
                .await
        {
            eprintln!("manou: warning: failed to release worker lease: {error}");
        }
        return Err(ManoError::Protocol(
            "supervisor worker.acquire returned an invalid endpoint payload".into(),
        ));
    };
    let mut config = Config::from_env();
    config.editor_bridge_port = endpoint_port;
    config.worker_token = Some(token);
    match Runtime::new(config, registry) {
        Ok(runtime) => Ok((runtime, Some((client, lease_id)), endpoint_port)),
        Err(error) => {
            let _ = client
                .request_default("worker.release", json!({ "leaseId": lease_id }))
                .await;
            Err(error)
        }
    }
}

async fn release_preview_worker(lease: Option<(IpcClient, String)>) {
    if let Some((mut client, lease_id)) = lease
        && let Err(error) = client
            .request_default("worker.release", json!({ "leaseId": lease_id }))
            .await
    {
        eprintln!("manou: warning: failed to release worker lease: {error}");
    }
}

fn preview_meta(port: u16, agent_id: Option<&str>) -> Option<Map<String, Value>> {
    let mut meta = Map::new();
    meta.insert("port".into(), json!(port));
    if let Some(agent_id) = agent_id {
        meta.insert("agentId".into(), Value::String(agent_id.to_string()));
    }
    Some(meta)
}

async fn run_preview_scene(args: PreviewSceneArgs) -> Result<i32, ManoError> {
    let (width, height) = parse_preview_size_input(&args.size)?;
    let registry =
        Arc::new(Registry::load_builtin().map_err(|error| ManoError::Protocol(error.to_string()))?);
    let (runtime, lease, port) =
        acquire_preview_worker(Arc::clone(&registry), &args.project).await?;
    let mut call_args = Map::new();
    call_args.insert("width".into(), json!(width));
    call_args.insert("height".into(), json!(height));
    if let Some(camera) = &args.camera
        && !camera.trim().is_empty()
    {
        call_args.insert(
            "cameraName".into(),
            Value::String(camera.trim().to_string()),
        );
    }
    let response = runtime
        .call_tool(
            "unity_graphics_game_capture",
            Some(call_args),
            preview_meta(port, args.agent_id.as_deref()),
            None,
        )
        .await;
    release_preview_worker(lease).await;

    if response.is_error {
        return Ok(report_preview_failure(&response, args.json));
    }
    let images = preview_response_images(&response);
    if images.is_empty() {
        return Err(ManoError::OperationFailed(
            "scene preview returned no image data".into(),
        ));
    }
    let directory = preview_output_directory(args.out)?;
    let stamp = preview_stamp();
    let mut saved = Vec::new();
    for (index, (mime, data)) in images.into_iter().enumerate() {
        let extension = preview_extension(&mime);
        let filename = format!(
            "scene-{}-{}x{}-{}-{}.{}",
            preview_safe_component(&args.project),
            width,
            height,
            stamp,
            index + 1,
            extension
        );
        let (path, bytes) = save_preview_image(&directory, &filename, &data)?;
        saved.push(json!({
            "path": path.display().to_string(),
            "width": width,
            "height": height,
            "mimeType": mime,
            "bytes": bytes,
        }));
    }
    let metadata = preview_response_text(&response);
    if args.json {
        println!(
            "{}",
            serde_json::to_string(&json!({
                "success": true,
                "kind": "scene-preview",
                "project": args.project,
                "camera": args.camera,
                "requestedSize": format!("{width}x{height}"),
                "images": saved,
                "metadata": metadata,
            }))
            .map_err(|error| ManoError::Protocol(error.to_string()))?
        );
    } else {
        for image in &saved {
            if let Some(path) = image.get("path").and_then(Value::as_str) {
                println!("Saved {path} ({width}x{height})");
            }
        }
    }
    Ok(ExitCode::Success.as_i32())
}

async fn run_preview_ui(args: PreviewUiArgs) -> Result<i32, ManoError> {
    let (source_key, source_path) = match (args.prefab.as_deref(), args.scene.as_deref()) {
        (Some(prefab), None) => ("prefab", prefab),
        (None, Some(scene)) => ("scene", scene),
        (Some(_), Some(_)) => {
            return Err(ManoError::InvalidInput(
                "use either --prefab or --scene for preview ui, not both".into(),
            ));
        }
        (None, None) => {
            return Err(ManoError::InvalidInput(
                "preview ui requires --prefab or --scene".into(),
            ));
        }
    };
    let labels: Vec<String> = if args.sizes.is_empty() {
        vec!["1280x720".to_string()]
    } else {
        args.sizes.clone()
    };
    if labels.len() > 8 {
        return Err(ManoError::InvalidInput(
            "preview ui accepts at most 8 sizes".into(),
        ));
    }
    let mut sizes = Vec::with_capacity(labels.len());
    let mut total_pixels = 0u64;
    for label in &labels {
        let (width, height) = parse_preview_size_input(label)?;
        total_pixels += u64::from(width) * u64::from(height);
        sizes.push((label.clone(), width, height));
    }
    if total_pixels > 67_108_864 {
        return Err(ManoError::InvalidInput(
            "preview ui total requested pixels exceed 67,108,864; request fewer or smaller sizes"
                .into(),
        ));
    }

    let registry =
        Arc::new(Registry::load_builtin().map_err(|error| ManoError::Protocol(error.to_string()))?);
    let (runtime, lease, port) =
        acquire_preview_worker(Arc::clone(&registry), &args.project).await?;
    let meta = preview_meta(port, args.agent_id.as_deref());
    let directory = preview_output_directory(args.out)?;
    let stamp = preview_stamp();
    let source_component = preview_source_component(source_path);
    let mut renderer = "ugui";
    let mut saved = Vec::new();
    let mut metadata = Vec::new();
    let mut failure: Option<ToolResponse> = None;
    for (label, width, height) in sizes {
        let mut call_args = Map::new();
        call_args.insert(source_key.into(), Value::String(source_path.to_string()));
        call_args.insert("width".into(), json!(width));
        call_args.insert("height".into(), json!(height));
        let tool_name = if renderer == "ui-toolkit" {
            "mano_preview_ui_toolkit"
        } else {
            "mano_preview_ui"
        };
        let mut response = runtime
            .call_tool(tool_name, Some(call_args.clone()), meta.clone(), None)
            .await;
        if renderer == "ugui"
            && response.is_error
            && preview_response_contains(&response, "ui_toolkit_required")
        {
            renderer = "ui-toolkit";
            response = runtime
                .call_tool(
                    "mano_preview_ui_toolkit",
                    Some(call_args),
                    meta.clone(),
                    None,
                )
                .await;
        }
        if response.is_error {
            failure = Some(response);
            break;
        }
        let text = preview_response_text(&response);
        if !text.is_empty() {
            metadata.push(text);
        }
        let images = preview_response_images(&response);
        if images.len() != 1 {
            release_preview_worker(lease).await;
            return Err(ManoError::OperationFailed(format!(
                "UI preview for {label} returned {} image blocks (expected one)",
                images.len()
            )));
        }
        let (mime, data) = images.into_iter().next().expect("one image");
        let extension = preview_extension(&mime);
        let filename = format!(
            "ui-{}-{}-{}x{}-{}-{}.{}",
            preview_safe_component(&args.project),
            source_component,
            width,
            height,
            stamp,
            saved.len() + 1,
            extension
        );
        let (path, bytes) = save_preview_image(&directory, &filename, &data)?;
        saved.push(json!({
            "requestedSize": label,
            "path": path.display().to_string(),
            "width": width,
            "height": height,
            "mimeType": mime,
            "bytes": bytes,
        }));
    }
    release_preview_worker(lease).await;
    if let Some(response) = failure {
        for image in &saved {
            if let Some(path) = image.get("path").and_then(Value::as_str) {
                let _ = std::fs::remove_file(path);
            }
        }
        return Ok(report_preview_failure(&response, args.json));
    }
    if args.json {
        println!(
            "{}",
            serde_json::to_string(&json!({
                "success": true,
                "kind": "ui-preview",
                "project": args.project,
                "sourceKind": source_key,
                "source": source_path,
                "renderer": renderer,
                "images": saved,
                "metadata": metadata,
            }))
            .map_err(|error| ManoError::Protocol(error.to_string()))?
        );
    } else {
        for image in &saved {
            if let Some(path) = image.get("path").and_then(Value::as_str) {
                println!("Saved {path} ({}x{})", image["width"], image["height"]);
            }
        }
    }
    Ok(ExitCode::Success.as_i32())
}

/// Map structured native mode/package rejections and unknown outcomes to the
/// CLI's documented result codes. Ordinary tool errors remain 1.
fn tool_error_exit_code(is_error: bool, content: Option<&Value>) -> i32 {
    if !is_error {
        return ExitCode::Success.as_i32();
    }
    match content.and_then(find_tool_error_code).as_deref() {
        Some(
            "mode_required" | "gui_required" | "package_required" | "version_required"
            | "gpu_required",
        ) => ExitCode::ModeOrPackageRequired.as_i32(),
        Some("outcome_unknown") => ExitCode::OutcomeUnknown.as_i32(),
        _ => ExitCode::OperationFailed.as_i32(),
    }
}

fn find_tool_error_code(value: &Value) -> Option<String> {
    match value {
        Value::Object(object) => {
            if let Some(code) = object.get("code").and_then(Value::as_str)
                && matches!(
                    code,
                    "mode_required"
                        | "gui_required"
                        | "package_required"
                        | "version_required"
                        | "outcome_unknown"
                )
            {
                return Some(code.to_string());
            }
            for (key, child) in object {
                if key == "text" {
                    if let Some(text) = child.as_str()
                        && let Ok(parsed) = serde_json::from_str::<Value>(text)
                        && let Some(code) = find_tool_error_code(&parsed)
                    {
                        return Some(code);
                    }
                } else if let Some(code) = find_tool_error_code(child) {
                    return Some(code);
                }
            }
            None
        }
        Value::Array(items) => items.iter().find_map(find_tool_error_code),
        _ => None,
    }
}

fn format_bytes(bytes: u64) -> String {
    if bytes >= 1024 * 1024 * 1024 {
        format!("{:.2} GiB", bytes as f64 / (1024.0 * 1024.0 * 1024.0))
    } else {
        format!("{:.1} MiB", bytes as f64 / (1024.0 * 1024.0))
    }
}

fn print_human_workers(result: &Value) {
    let workers = result
        .get("workers")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if workers.is_empty() {
        println!("No managed workers running.");
        return;
    }
    for worker in workers {
        let rss = worker
            .pointer("/processTree/totalRssBytes")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let virtual_bytes = worker
            .pointer("/processTree/totalVirtualBytes")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        println!(
            "{} [{}] pid={} port={} mode={} policy={} generation={} leases={} rss={} virtual={}",
            worker["project"].as_str().unwrap_or("?"),
            worker["state"].as_str().unwrap_or("?"),
            worker["pid"].as_u64().unwrap_or(0),
            worker["port"].as_u64().unwrap_or(0),
            worker["mode"].as_str().unwrap_or("?"),
            worker["policy"].as_str().unwrap_or("?"),
            worker["generation"].as_u64().unwrap_or(0),
            worker["activeLeases"].as_u64().unwrap_or(0),
            format_bytes(rss),
            format_bytes(virtual_bytes),
        );
    }
}

fn print_daemon_status(result: &Value, json_mode: bool) -> Result<(), ManoError> {
    if json_mode {
        println!(
            "{}",
            serde_json::to_string(result)
                .map_err(|error| ManoError::Protocol(error.to_string()))?
        );
    } else {
        println!(
            "Supervisor pid={} uptime={}ms workers={} maxWorkers={} idleTimeout={}ms dataDir={}",
            result["pid"].as_u64().unwrap_or(0),
            result["uptimeMs"].as_u64().unwrap_or(0),
            result["workerCount"].as_u64().unwrap_or(0),
            result["maxWorkers"].as_u64().unwrap_or(0),
            result["idleTimeoutMs"].as_u64().unwrap_or(0),
            result["dataDir"].as_str().unwrap_or("?"),
        );
        print_human_workers(result);
    }
    Ok(())
}

async fn run_daemon(command: DaemonCommand) -> Result<i32, ManoError> {
    match command {
        DaemonCommand::Serve => {
            serve_daemon().await?;
        }
        DaemonCommand::Start(args) => {
            let mut client = ensure_daemon().await?;
            let status = client.request_default("daemon.status", json!({})).await?;
            print_daemon_status(&status, args.json)?;
        }
        DaemonCommand::Status(args) => match try_connect().await {
            Some(mut client) => {
                let status = client.request_default("daemon.status", json!({})).await?;
                print_daemon_status(&status, args.json)?;
            }
            None => {
                if args.json {
                    println!("{}", json!({ "running": false }));
                } else {
                    println!("Supervisor daemon is not running.");
                }
            }
        },
        DaemonCommand::Stop(args) => {
            let Some(mut client) = try_connect().await else {
                if args.json {
                    println!("{}", json!({ "running": false, "shutdown": true }));
                } else {
                    println!("Supervisor daemon is not running.");
                }
                return Ok(0);
            };
            let result = client
                .request_default(
                    "daemon.shutdown",
                    json!({
                        "saveNamedScenes": args.save_named,
                        "discardUnsaved": args.discard_unsaved,
                    }),
                )
                .await?;
            if args.json {
                println!(
                    "{}",
                    serde_json::to_string(&result)
                        .map_err(|error| ManoError::Protocol(error.to_string()))?
                );
            } else {
                println!("Supervisor stopped all managed workers and is shutting down.");
            }
        }
    }
    Ok(ExitCode::Success.as_i32())
}

async fn run_worker(command: WorkerCommand) -> Result<i32, ManoError> {
    match command {
        WorkerCommand::Start(args) | WorkerCommand::Switch(args) => {
            let mut client = ensure_daemon().await?;
            let mut params = serde_json::Map::new();
            params.insert("project".into(), Value::String(args.project.clone()));
            if let Some(mode) = &args.mode {
                params.insert("mode".into(), Value::String(mode.clone()));
            }
            if let Some(policy) = &args.policy {
                params.insert("policy".into(), Value::String(policy.clone()));
            }
            let result = client
                .request_default("worker.ensure", Value::Object(params))
                .await?;
            if args.json {
                println!(
                    "{}",
                    serde_json::to_string(&result)
                        .map_err(|error| ManoError::Protocol(error.to_string()))?
                );
            } else if let Some(worker) = result.get("worker") {
                let mut wrapper = serde_json::Map::new();
                wrapper.insert("workers".into(), json!([worker]));
                print_human_workers(&Value::Object(wrapper));
            } else {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&result).unwrap_or_default()
                );
            }
        }
        WorkerCommand::Status(args) => {
            let Some(mut client) = try_connect().await else {
                if args.json {
                    println!("{}", json!({ "running": false, "workers": [] }));
                } else {
                    println!("Supervisor daemon is not running.");
                }
                return Ok(0);
            };
            let params = match &args.project {
                Some(project) => json!({ "project": project }),
                None => json!({}),
            };
            let result = client.request_default("worker.status", params).await?;
            if args.json {
                println!(
                    "{}",
                    serde_json::to_string(&result)
                        .map_err(|error| ManoError::Protocol(error.to_string()))?
                );
            } else if let Some(worker) = result.get("worker") {
                let mut wrapper = serde_json::Map::new();
                wrapper.insert("workers".into(), json!([worker]));
                print_human_workers(&Value::Object(wrapper));
            } else {
                print_daemon_status(&result, false)?;
            }
        }
        WorkerCommand::Stop(args) => {
            let Some(mut client) = try_connect().await else {
                if args.json {
                    println!("{}", json!({ "stopped": true, "alreadyStopped": true }));
                } else {
                    println!("No worker is running (supervisor daemon is not running).");
                }
                return Ok(0);
            };
            let result = client
                .request_default(
                    "worker.stop",
                    json!({
                        "project": args.project,
                        "saveNamedScenes": args.save_named,
                        "discardUnsaved": args.discard_unsaved,
                    }),
                )
                .await?;
            if args.json {
                println!(
                    "{}",
                    serde_json::to_string(&result)
                        .map_err(|error| ManoError::Protocol(error.to_string()))?
                );
            } else {
                println!(
                    "Stopped managed worker for {}",
                    result["project"].as_str().unwrap_or(&args.project)
                );
            }
        }
    }
    Ok(ExitCode::Success.as_i32())
}

async fn run_compile(args: CompileArgs) -> Result<i32, ManoError> {
    let mut client = ensure_daemon().await?;
    let mut params = serde_json::Map::new();
    params.insert("project".into(), Value::String(args.project.clone()));
    if let Some(wait_ms) = args.wait_ms {
        params.insert("waitMs".into(), json!(wait_ms));
    }
    let result = client
        .request_default("compile.wait", Value::Object(params))
        .await?;
    let failed = result.get("success").and_then(Value::as_bool) != Some(true)
        || result
            .get("compileErrors")
            .and_then(Value::as_array)
            .is_some_and(|errors| !errors.is_empty());
    if args.json {
        println!(
            "{}",
            serde_json::to_string(&result)
                .map_err(|error| ManoError::Protocol(error.to_string()))?
        );
    } else {
        println!(
            "Compile phase: {} (compileFinished={} domainReady={})",
            result["phase"].as_str().unwrap_or("unknown"),
            result["compileFinished"].as_bool().unwrap_or(false),
            result["domainReady"].as_bool().unwrap_or(false)
        );
        if let Some(errors) = result.get("compileErrors").and_then(Value::as_array) {
            for error in errors {
                println!("{}", error.as_str().unwrap_or(""));
            }
        }
        if let Some(error) = result.get("error").and_then(Value::as_str) {
            println!("error: {error}");
        }
    }
    Ok(if failed {
        ExitCode::OperationFailed.as_i32()
    } else {
        ExitCode::Success.as_i32()
    })
}

async fn run_doctor(args: DoctorArgs) -> Result<i32, ManoError> {
    let registry =
        Registry::load_builtin().map_err(|error| ManoError::Protocol(error.to_string()))?;
    let runtime = Runtime::from_env(Arc::new(registry))?;
    let config = runtime.config();
    let ping = runtime.ping_default_bridge().await;
    let instances = runtime.discover_live_instances().await;
    let hub_present = config.unity_hub_path.exists();
    let registry_present = config.instance_registry_path.exists();
    let declared_tools = runtime.registry().len();
    let exposed = runtime.registry().exposed_tools().count();
    let routes = runtime.registry().route_manifest().routes.len();
    let bridge_connected = ping.get("connected").and_then(Value::as_bool) == Some(true);
    let report = json!({
        "product": "Mano Unity MCP",
        "version": env!("CARGO_PKG_VERSION"),
        "runtime": {
            "native": true,
            "nodeRequired": false,
            "executable": std::env::current_exe().ok().map(|path| path.display().to_string()),
        },
        "registry": {
            "declaredTools": declared_tools,
            "exposedTools": exposed,
            "declaredRoutes": routes,
        },
        "configuration": {
            "bridgeHost": config.editor_bridge_host,
            "bridgePort": config.editor_bridge_port,
            "bridgeUrl": config.default_bridge_url(),
            "httpResponseLimitBytes": config.http_response_limit_bytes,
            "responseSoftLimitBytes": config.response_soft_limit_bytes,
            "responseHardLimitBytes": config.response_hard_limit_bytes,
            "instanceRegistry": config.instance_registry_path.display().to_string(),
            "instanceRegistryPresent": registry_present,
            "unityHub": config.unity_hub_path.display().to_string(),
            "unityHubPresent": hub_present,
        },
        "bridge": {
            "defaultPortConnected": bridge_connected,
            "ping": ping,
            "discoveredInstances": instances,
        },
        "capabilities": {
            "mcpStdio": true,
            "cliToolInvocation": true,
            "projectCatalog": true,
            "managedBatchWorker": true,
            "sharedSupervisorDaemon": true,
            "cliSupervisorIntegration": true,
            "mcpSupervisorTools": true,
            "mcpProjectRouting": true,
            "nativePreview": true,
            "cliPreview": true,
            "note": "CLI preview scene/ui and MCP project-routed tools/resources/previews are implemented; runtime interactive preview, UI Toolkit runtime interaction, advanced parity and release gates remain in progress."
        },
        "upstream": {
            "attribution": "Powered by AnkleBreaker MCP",
            "license": "AnkleBreaker Open License v1.0",
        }
    });
    if args.json {
        println!(
            "{}",
            serde_json::to_string_pretty(&report)
                .map_err(|error| ManoError::Protocol(error.to_string()))?
        );
    } else {
        println!("Mano Unity MCP {}", env!("CARGO_PKG_VERSION"));
        println!("Native runtime: yes (Node.js not required)");
        println!(
            "Registry: {} declared tools, {} exposed, {} routes",
            declared_tools, exposed, routes
        );
        println!("Bridge default: {}", config.default_bridge_url());
        println!(
            "Bridge connected: {}; discovered instances: {}",
            bridge_connected,
            instances.len()
        );
        println!(
            "Instance registry: {} ({})",
            config.instance_registry_path.display(),
            if registry_present {
                "present"
            } else {
                "not present yet"
            }
        );
        println!(
            "Unity Hub: {} ({})",
            config.unity_hub_path.display(),
            if hub_present { "present" } else { "not found" }
        );
        println!(
            "Enhanced capabilities in this build: tool contracts/stdio, CLI supervisor + managed batch workers, project catalog, CLI preview scene/ui"
        );
        println!(
            "Pending capabilities: runtime interactive preview, UI Toolkit runtime interaction, remaining parity validation and release gates"
        );
        println!("Attribution: Powered by AnkleBreaker MCP — AnkleBreaker Open License v1.0");
    }
    Ok(ExitCode::Success.as_i32())
}

fn print_credits() {
    println!("Mano Unity MCP");
    println!("Powered by AnkleBreaker MCP");
    println!();
    println!("Upstream server: https://github.com/AnkleBreaker-Studio/unity-mcp-server");
    println!("  baseline v2.36.0 @ a669788cd367de7f0b7bfd657a66807a9156628a");
    println!("Upstream plugin: https://github.com/AnkleBreaker-Studio/unity-mcp-plugin");
    println!("  baseline v2.41.5 @ 44f072f8f27042ce4f1d6642d8db7e5b11762247");
    println!();
    println!("License: AnkleBreaker Open License v1.0 (see LICENSE and NOTICE).");
    println!("The upstream license, copyright and attribution requirements continue to apply.");
    println!(
        "Rust dependencies: https://github.com/AnkleBreaker-Studio/unity-mcp-server (Cargo.lock + LICENSES)"
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn cli_definition_is_valid() {
        Cli::command().debug_assert();
    }

    #[test]
    fn structured_mode_required_maps_to_exit_4() {
        let content = json!([
            {
                "type": "text",
                "text": "{\"success\":true,\"data\":{\"success\":false,\"code\":\"mode_required\",\"requiredMode\":\"gui\"}}"
            }
        ]);
        assert_eq!(
            tool_error_exit_code(true, Some(&content)),
            ExitCode::ModeOrPackageRequired.as_i32()
        );
        assert_eq!(
            tool_error_exit_code(false, Some(&content)),
            ExitCode::Success.as_i32()
        );
    }

    #[test]
    fn ordinary_tool_error_stays_exit_1() {
        let content = json!([
            {"type": "text", "text": "{\"success\":true,\"data\":{\"error\":\"plain failure\"}}"}
        ]);
        assert_eq!(
            tool_error_exit_code(true, Some(&content)),
            ExitCode::OperationFailed.as_i32()
        );
    }
}
