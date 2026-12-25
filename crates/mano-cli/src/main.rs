use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use clap::{Args, Parser, Subcommand};
use mano_contracts::{ExitCode, ManoError};
use mano_mcp::{Runtime, ToolResponse, run_stdio};
use mano_mock_bridge::{MockBridge, MockMode, MockReply};
use mano_registry::Registry;
use mano_supervisor::{IpcClient, ProjectCatalog, ensure_daemon, serve_daemon, try_connect};
use mano_transport::{
    Config, inject_player_input, instance_matches_project, parse_input_steps, parse_settle_ms,
    summarize_steps,
};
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
    /// Launch a player built with the Mano runtime capture helper and save a frame
    Player {
        #[command(subcommand)]
        command: PlayerCommand,
    },
    /// Open or focus a live Unity Editor view (GameView or Device Simulator)
    View {
        #[command(subcommand)]
        command: ViewCommand,
    },
    /// Discover, run and inspect Unity Test Runner tests through a managed worker
    Test {
        #[command(subcommand)]
        command: TestCommand,
    },
    /// Build a Unity player for a target platform through a managed worker
    Build(BuildArgs),
    /// Run native mock-bridge and optional real-worker latency benchmarks
    Bench(BenchArgs),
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
    /// Enter Play Mode, capture an offscreen camera frame and restore stopped Play Mode
    Runtime(PreviewRuntimeArgs),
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

#[derive(Debug, Subcommand)]
enum PlayerCommand {
    /// Launch a windowed D3D11 player and capture its composed frame via the Mano runtime helper
    Capture(PreviewPlayerCaptureArgs),
}

#[derive(Debug, Subcommand)]
enum ViewCommand {
    /// Launch or reuse the Unity Editor GUI and switch to GameView or Simulator view
    Open(ViewOpenArgs),
}

#[derive(Debug, Args)]
struct ViewOpenArgs {
    /// Registered project name (see `manou project list`)
    #[arg(long)]
    project: String,
    /// Unity Editor view: game (GameView) or simulator (Device Simulator view)
    #[arg(long, value_name = "game|simulator")]
    view: String,
    /// Maximum milliseconds to wait for a launched or compiling Editor to answer
    #[arg(long, default_value_t = 300000)]
    timeout_ms: u64,
    /// Do not bring the Unity Editor main window to the foreground
    #[arg(long)]
    no_focus: bool,
    /// Print a JSON summary
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Subcommand)]
enum TestCommand {
    /// List discoverable tests in the project
    List(TestListArgs),
    /// Start an EditMode or PlayMode test run, optionally waiting for completion
    Run(TestRunArgs),
    /// Inspect a test job (or the latest job)
    Job(TestJobArgs),
}

#[derive(Debug, Args)]
struct TestListArgs {
    /// Project name from the catalog. Requires a managed worker lease.
    #[arg(long)]
    project: String,
    /// EditMode or PlayMode
    #[arg(long, default_value = "EditMode")]
    mode: String,
    /// Case-insensitive test-name substring filter
    #[arg(long = "name-filter")]
    name_filter: Option<String>,
    /// Maximum tests to return (1-10000)
    #[arg(long = "max-results", default_value_t = 200)]
    max_results: u32,
    /// Stable per-call agent identity
    #[arg(long)]
    agent_id: Option<String>,
    /// Print compact JSON
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct TestRunArgs {
    /// Project name from the catalog. Requires a managed worker lease.
    #[arg(long)]
    project: String,
    /// EditMode or PlayMode
    #[arg(long, default_value = "EditMode")]
    mode: String,
    /// Unity Filter group-name alias (class name or regex)
    #[arg(long)]
    filter: Option<String>,
    /// NUnit category filter; repeatable
    #[arg(long = "category")]
    categories: Vec<String>,
    /// Test fixture group regex; repeatable
    #[arg(long = "group")]
    groups: Vec<String>,
    /// Test assembly name; repeatable
    #[arg(long = "assembly")]
    assemblies: Vec<String>,
    /// Full test name; repeatable
    #[arg(long = "name")]
    test_names: Vec<String>,
    /// Poll until the job reaches a terminal state
    #[arg(long)]
    wait: bool,
    /// Maximum wait for --wait (milliseconds)
    #[arg(long = "timeout-ms", default_value_t = 600000)]
    timeout_ms: u64,
    /// Stable per-call agent identity
    #[arg(long)]
    agent_id: Option<String>,
    /// Print compact JSON
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct TestJobArgs {
    /// Project name from the catalog. Requires a managed worker lease.
    #[arg(long)]
    project: String,
    /// Test job id; omitted = latest job
    #[arg(long = "job-id")]
    job_id: Option<String>,
    /// Poll until the job reaches a terminal state
    #[arg(long)]
    wait: bool,
    /// Maximum wait for --wait (milliseconds)
    #[arg(long = "timeout-ms", default_value_t = 600000)]
    timeout_ms: u64,
    /// Stable per-call agent identity
    #[arg(long)]
    agent_id: Option<String>,
    /// Print compact JSON
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct BuildArgs {
    /// Project name from the catalog. Starts/acquires a managed worker lease.
    #[arg(long)]
    project: String,
    /// windows, macos, linux, android, ios, webgl (or a raw Unity BuildTarget)
    #[arg(long, default_value = "windows")]
    platform: String,
    /// Output file/directory; default <project parent>/ManoBuilds/<project>/<BuildTarget>/
    #[arg(long)]
    output: Option<PathBuf>,
    /// Scene path; repeatable. Omit to use enabled Build Settings scenes.
    #[arg(long = "scene")]
    scenes: Vec<String>,
    /// Make a Development build
    #[arg(long)]
    development: bool,
    /// Release, Instrumented, Checked or Debug (Unity 6.6+, this build only)
    #[arg(long = "managed-code-variant")]
    managed_code_variant: Option<String>,
    /// Maximum native build time in milliseconds
    #[arg(long = "timeout-ms", default_value_t = 1_800_000)]
    timeout_ms: u64,
    /// Stable per-call agent identity
    #[arg(long)]
    agent_id: Option<String>,
    /// Print compact JSON
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct BenchArgs {
    /// Optional registered project; enables real managed-worker benchmarks
    #[arg(long)]
    project: Option<String>,
    /// Measured rounds per operation (round medians are reported)
    #[arg(long, default_value_t = 5)]
    rounds: u32,
    /// Sequential calls per round
    #[arg(long, default_value_t = 10)]
    samples: u32,
    /// Excluded warm-up rounds before each measured operation
    #[arg(long, default_value_t = 1)]
    warmup: u32,
    /// Stable per-call agent identity
    #[arg(long)]
    agent_id: Option<String>,
    /// Print compact JSON
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct PreviewPlayerCaptureArgs {
    /// Built standalone player executable (must include the Mano runtime capture helper)
    #[arg(long)]
    exe: PathBuf,
    /// Directory for the saved PNG (default: OS temp/manou-player-frames)
    #[arg(long)]
    out: Option<PathBuf>,
    /// Initial window width passed to the player
    #[arg(long, default_value_t = 1280)]
    width: u32,
    /// Initial window height passed to the player
    #[arg(long, default_value_t = 720)]
    height: u32,
    /// Runtime frames to wait before the helper captures
    #[arg(long, default_value_t = 2)]
    frames: u32,
    /// Maximum time to wait for the player to exit and write the PNG
    #[arg(long = "timeout-ms", default_value_t = 60000)]
    timeout_ms: u64,
    /// Enable interactive input-triggered capture (requires inputs or input-file)
    #[arg(long)]
    interactive: bool,
    /// JSON array of key/wait input steps, for example '[{"type":"key","key":"Space"}]'
    #[arg(long)]
    inputs: Option<String>,
    /// Read the inputs JSON array from a file instead of --inputs
    #[arg(long = "input-file")]
    input_file: Option<PathBuf>,
    /// Milliseconds between the final input and the capture trigger
    #[arg(long = "input-settle-ms", default_value_t = 150)]
    input_settle_ms: u64,
    /// Print a JSON summary (path, dimensions, launch metadata)
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct PreviewRuntimeArgs {
    /// Project name from the catalog. Requires a managed worker lease.
    #[arg(long)]
    project: String,
    /// Request interactive Editor Play Mode input (GUI-only; returns an explicit mode handoff; use `manou player capture --interactive` for windowed-player input)
    #[arg(long)]
    interactive: bool,
    /// WIDTHxHEIGHT or 720p/1080p/1440p/4k/ultrawide
    #[arg(long, default_value = "1280x720")]
    size: String,
    /// Camera scene object name/path; omitted = Camera.main
    #[arg(long)]
    camera: Option<String>,
    /// Milliseconds to wait after Play Mode starts before capture
    #[arg(long = "settle-ms", default_value_t = 1000)]
    settle_ms: u64,
    /// Directory for the saved PNG (default: OS temp/manou-previews)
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
            PreviewCommand::Runtime(args) => args.json,
        },
        Commands::Player { command } => match command {
            PlayerCommand::Capture(args) => args.json,
        },
        Commands::View { command } => match command {
            ViewCommand::Open(args) => args.json,
        },
        Commands::Test { command } => match command {
            TestCommand::List(args) => args.json,
            TestCommand::Run(args) => args.json,
            TestCommand::Job(args) => args.json,
        },
        Commands::Build(args) => args.json,
        Commands::Bench(args) => args.json,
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
        Commands::Player { command } => run_player(command).await,
        Commands::View { command } => run_view(command).await,
        Commands::Test { command } => run_test(command).await,
        Commands::Build(args) => run_build(args).await,
        Commands::Bench(args) => run_bench(args).await,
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
            // Prefer a live interactive Unity Editor for the project (normal mode).
            // Only when none is open, fall back to a managed headless worker through
            // the single shared supervisor (lease, verified endpoint/token, call, release).
            let live_runtime = Runtime::from_env(Arc::clone(&registry))?;
            let project_path = ProjectCatalog::load_default()
                .ok()
                .and_then(|catalog| catalog.get(project_name).map(|record| record.path.clone()));
            let live = live_runtime.discover_live_instances().await;
            let matching: Vec<&Value> = live
                .iter()
                .filter(|instance| instance.get("managed").and_then(Value::as_bool) != Some(true))
                .filter(|instance| {
                    instance_matches_project(instance, project_name, project_path.as_deref())
                })
                .collect();
            let editor_index = matching
                .iter()
                .position(|instance| instance.get("isClone").and_then(Value::as_bool) != Some(true))
                .or_else(|| (!matching.is_empty()).then_some(0));
            let editor_port = editor_index
                .and_then(|index| matching.get(index))
                .and_then(|instance| instance.get("port"))
                .and_then(Value::as_u64)
                .and_then(|value| u16::try_from(value).ok());
            if let Some(editor_port) = editor_port {
                port = Some(editor_port);
                runtime_override = Some(live_runtime);
            } else {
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
            if !instance_matches_project(instance, project_name, Some(project.path.as_str())) {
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

async fn run_view(command: ViewCommand) -> Result<i32, ManoError> {
    match command {
        ViewCommand::Open(args) => run_view_open(args).await,
    }
}

async fn run_view_open(args: ViewOpenArgs) -> Result<i32, ManoError> {
    let Some(target) = mano_mcp::ViewTarget::parse(&args.view) else {
        return Err(ManoError::InvalidInput(format!(
            "unknown view \"{}\"; use game (GameView) or simulator (Device Simulator view)",
            args.view
        )));
    };
    let value = mano_mcp::open_view(&args.project, target, args.timeout_ms, !args.no_focus).await?;
    if args.json {
        println!(
            "{}",
            serde_json::to_string_pretty(&value)
                .map_err(|error| ManoError::Protocol(error.to_string()))?
        );
    } else {
        let editor = value.get("editor").cloned().unwrap_or(Value::Null);
        let launched = editor.get("launched").and_then(Value::as_bool) == Some(true);
        let pid = editor
            .get("pid")
            .and_then(Value::as_u64)
            .map(|pid| pid.to_string())
            .unwrap_or_else(|| "unknown".into());
        let port = editor
            .get("port")
            .and_then(Value::as_u64)
            .map(|port| port.to_string())
            .unwrap_or_else(|| "unknown".into());
        let view_type = value
            .get("viewType")
            .and_then(Value::as_str)
            .unwrap_or_else(|| target.as_str());
        println!(
            "{} for \"{}\" (pid {pid}, port {port}); view: {view_type}",
            if launched {
                "Launched Unity Editor GUI"
            } else {
                "Reused open Unity Editor"
            },
            args.project
        );
        if let Some(warning) = value
            .get("focus")
            .and_then(|focus| focus.get("warning"))
            .and_then(Value::as_str)
        {
            println!("Focus note: {warning}");
        }
        println!("The Editor remains open; close it normally when finished.");
    }
    Ok(ExitCode::Success.as_i32())
}

async fn run_preview(command: PreviewCommand) -> Result<i32, ManoError> {
    match command {
        PreviewCommand::Scene(args) => run_preview_scene(args).await,
        PreviewCommand::Ui(args) => run_preview_ui(args).await,
        PreviewCommand::Runtime(args) => run_preview_runtime(args).await,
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

fn preview_response_json(response: &ToolResponse) -> Option<Value> {
    response.content.iter().find_map(|block| match block {
        ContentBlock::Text(text) => serde_json::from_str::<Value>(&text.text)
            .ok()
            .filter(|value| value.is_object() || value.is_array()),
        _ => None,
    })
}

fn preview_find_key<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    match value {
        Value::Object(object) => {
            if let Some(found) = object.get(key) {
                return Some(found);
            }
            object
                .values()
                .find_map(|child| preview_find_key(child, key))
        }
        Value::Array(items) => items.iter().find_map(|child| preview_find_key(child, key)),
        _ => None,
    }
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

fn report_tool_failure(response: &ToolResponse, json_output: bool, label: &str) -> i32 {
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
        eprintln!("manou: {label} failed without a message");
    } else {
        eprintln!("manou: {text}");
    }
    code
}

fn report_preview_failure(response: &ToolResponse, json_output: bool) -> i32 {
    report_tool_failure(response, json_output, "preview")
}

async fn acquire_preview_worker(
    registry: Arc<Registry>,
    project: &str,
) -> Result<(Arc<Runtime>, Option<(IpcClient, String)>, u16), ManoError> {
    acquire_worker_with_timeout(registry, project, None).await
}

async fn acquire_worker_with_timeout(
    registry: Arc<Registry>,
    project: &str,
    bridge_timeout_ms: Option<u64>,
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
    if let Some(timeout_ms) = bridge_timeout_ms {
        let timeout = Duration::from_millis(timeout_ms);
        config.editor_bridge_timeout = timeout;
        // Long synchronous operations (notably builds) can also wait for a
        // queue ticket; do not let the 120s default queue budget cut them off.
        config.queue_poll_timeout = timeout;
    }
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

async fn preview_runtime_call(
    runtime: &Runtime,
    name: &str,
    arguments: Map<String, Value>,
    meta: &Option<Map<String, Value>>,
) -> ToolResponse {
    runtime
        .call_tool(name, Some(arguments), meta.clone(), None)
        .await
}

async fn preview_runtime_poll_playing(
    runtime: &Runtime,
    meta: &Option<Map<String, Value>>,
    expected: bool,
    timeout: Duration,
) -> Result<Value, String> {
    let started = Instant::now();
    loop {
        let response = preview_runtime_call(runtime, "unity_editor_state", Map::new(), meta).await;
        let observation = if response.is_error {
            format!("editor state error: {}", preview_response_text(&response))
        } else if let Some(payload) = preview_response_json(&response) {
            let playing = preview_find_key(&payload, "isPlaying").and_then(Value::as_bool);
            let compiling = preview_find_key(&payload, "isCompiling")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            match playing {
                Some(playing) if playing == expected && !compiling => return Ok(payload),
                Some(playing) => format!("isPlaying={playing}, isCompiling={compiling}"),
                None => "editor state response has no isPlaying field".to_string(),
            }
        } else {
            "editor state response was not JSON".to_string()
        };
        if started.elapsed() >= timeout {
            return Err(format!(
                "timed out after {} ms waiting for Play Mode state isPlaying={expected}; last observation: {observation}",
                timeout.as_millis()
            ));
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

async fn run_preview_runtime(args: PreviewRuntimeArgs) -> Result<i32, ManoError> {
    if args.interactive {
        return Err(ManoError::ModeOrPackageRequired(
            "Interactive runtime player/input control is not implemented; omit --interactive for managed Play Mode camera capture, or use an explicit Unity player/editor for interactive control."
                .into(),
        ));
    }
    let (width, height) = parse_preview_size_input(&args.size)?;
    let settle_ms = args.settle_ms.min(10_000);
    let camera = args.camera.clone().unwrap_or_default().trim().to_string();
    let registry =
        Arc::new(Registry::load_builtin().map_err(|error| ManoError::Protocol(error.to_string()))?);
    let directory = preview_output_directory(args.out.clone())?;
    let (runtime, lease, port) =
        acquire_preview_worker(Arc::clone(&registry), &args.project).await?;
    let meta = preview_meta(port, args.agent_id.as_deref());
    let initial = preview_runtime_call(&runtime, "unity_editor_state", Map::new(), &meta).await;
    let initial_payload = if initial.is_error {
        None
    } else {
        preview_response_json(&initial)
    };
    let mut was_playing = false;
    let mut failure: Option<(String, String, i32)> = None;
    match initial_payload {
        Some(payload) => {
            was_playing = preview_find_key(&payload, "isPlaying")
                .and_then(Value::as_bool)
                .unwrap_or(false);
        }
        None => {
            failure = Some((
                "runtime_state_unavailable".into(),
                format!(
                    "Could not read the worker editor state before runtime preview: {}",
                    preview_response_text(&initial)
                ),
                ExitCode::OperationFailed.as_i32(),
            ));
        }
    }
    let play_requested = failure.is_none() && !was_playing;
    let mut entered_play_mode = false;
    let mut stopped_play_mode = false;
    if play_requested {
        let mut play_args = Map::new();
        play_args.insert("action".into(), Value::String("play".into()));
        let play_response =
            preview_runtime_call(&runtime, "unity_play_mode", play_args, &meta).await;
        let play_detail = if play_response.is_error {
            preview_response_text(&play_response)
        } else {
            String::new()
        };
        match preview_runtime_poll_playing(&runtime, &meta, true, Duration::from_secs(90)).await {
            Ok(_) => entered_play_mode = true,
            Err(error) => {
                let mut message = error;
                if !play_detail.is_empty() {
                    message.push_str("; play request result: ");
                    message.push_str(&play_detail);
                }
                failure = Some((
                    "runtime_play_mode_failed".into(),
                    message,
                    ExitCode::OperationFailed.as_i32(),
                ));
            }
        }
    }
    let mut capture_response: Option<ToolResponse> = None;
    let mut gpu_guard_response: Option<ToolResponse> = None;
    if failure.is_none() {
        if settle_ms > 0 {
            tokio::time::sleep(Duration::from_millis(settle_ms)).await;
        }
        let mut capture_args = Map::new();
        capture_args.insert("width".into(), json!(width));
        capture_args.insert("height".into(), json!(height));
        if !camera.is_empty() {
            capture_args.insert("cameraName".into(), Value::String(camera.clone()));
        }
        let mut response = preview_runtime_call(
            &runtime,
            "unity_graphics_game_capture",
            capture_args.clone(),
            &meta,
        )
        .await;
        if response.is_error {
            tokio::time::sleep(Duration::from_millis(500)).await;
            response =
                preview_runtime_call(&runtime, "unity_graphics_game_capture", capture_args, &meta)
                    .await;
        }
        if response.is_error {
            if preview_response_contains(&response, "gpu_required") {
                gpu_guard_response = Some(response);
            } else {
                let content = serde_json::to_value(&response.content).ok();
                failure = Some((
                    "runtime_capture_failed".into(),
                    format!(
                        "Camera capture during Play Mode failed: {}",
                        preview_response_text(&response)
                    ),
                    tool_error_exit_code(response.is_error, content.as_ref()),
                ));
            }
        } else if preview_response_images(&response).is_empty() {
            failure = Some((
                "runtime_capture_failed".into(),
                "Camera capture during Play Mode returned no image data.".into(),
                ExitCode::OperationFailed.as_i32(),
            ));
        } else {
            capture_response = Some(response);
        }
    }
    if play_requested {
        let mut stop_args = Map::new();
        stop_args.insert("action".into(), Value::String("stop".into()));
        let _ = preview_runtime_call(&runtime, "unity_play_mode", stop_args, &meta).await;
        match preview_runtime_poll_playing(&runtime, &meta, false, Duration::from_secs(90)).await {
            Ok(_) => stopped_play_mode = true,
            Err(error) => {
                failure = Some((
                    "runtime_stop_failed".into(),
                    format!(
                        "Runtime capture finished, but Play Mode could not be confirmed stopped: {error}"
                    ),
                    ExitCode::OperationFailed.as_i32(),
                ));
            }
        }
    }
    release_preview_worker(lease).await;
    if let Some((code, message, exit)) = failure {
        if args.json {
            println!(
                "{}",
                serde_json::to_string(&json!({
                    "success": false,
                    "isError": true,
                    "code": code,
                    "error": message,
                    "exitCode": exit,
                }))
                .map_err(|error| ManoError::Protocol(error.to_string()))?
            );
        } else {
            eprintln!("manou: {message}");
        }
        return Ok(exit);
    }
    if let Some(response) = gpu_guard_response {
        let payload = preview_response_json(&response);
        let safe_alternative = payload
            .as_ref()
            .and_then(|value| preview_find_key(value, "safeAlternative"))
            .and_then(Value::as_str)
            .unwrap_or("Switch the project worker to batch-gpu, then retry the preview.")
            .to_string();
        let required_mode = payload
            .as_ref()
            .and_then(|value| preview_find_key(value, "requiredMode"))
            .and_then(Value::as_str)
            .unwrap_or("batch-gpu")
            .to_string();
        let exit = ExitCode::ModeOrPackageRequired.as_i32();
        if args.json {
            println!(
                "{}",
                serde_json::to_string(&json!({
                    "success": false,
                    "isError": true,
                    "code": "gpu_required",
                    "requiredMode": required_mode,
                    "error": "Native offscreen runtime capture requires a graphics device; this managed worker is running without one (batch-cpu/-nographics).",
                    "safeAlternative": safe_alternative,
                    "playModeRequested": play_requested,
                    "playModeRestored": if play_requested { stopped_play_mode } else { true },
                    "project": args.project,
                    "requestedSize": format!("{width}x{height}"),
                    "exitCode": exit,
                    "details": payload.unwrap_or(Value::Null),
                }))
                .map_err(|error| ManoError::Protocol(error.to_string()))?
            );
        } else {
            eprintln!(
                "manou: native offscreen runtime capture requires a graphics device; use a batch-gpu worker"
            );
        }
        return Ok(exit);
    }
    let Some(response) = capture_response else {
        return Err(ManoError::OperationFailed(
            "runtime preview produced no capture response".into(),
        ));
    };
    let images = preview_response_images(&response);
    if images.len() != 1 {
        return Err(ManoError::OperationFailed(format!(
            "runtime preview returned {} image blocks (expected one)",
            images.len()
        )));
    }
    let (mime, data) = images.into_iter().next().expect("one image");
    let extension = preview_extension(&mime);
    let stamp = preview_stamp();
    let filename = format!(
        "runtime-{}-{}x{}-{}.{}",
        preview_safe_component(&args.project),
        width,
        height,
        stamp,
        extension
    );
    let (path, bytes) = save_preview_image(&directory, &filename, &data)?;
    let runtime_meta = json!({
        "kind": "runtime-camera-capture",
        "source": "native Unity Camera.Render to RenderTexture while in Play Mode via managed worker",
        "runtimeFrame": true,
        "playMode": true,
        "captureMethod": "Camera.Render offscreen",
        "composedGameView": false,
        "interactive": false,
        "project": args.project.clone(),
        "camera": if camera.is_empty() { "Camera.main".to_string() } else { camera.clone() },
        "requestedSize": format!("{width}x{height}"),
        "preExistingPlayMode": was_playing,
        "enteredPlayMode": entered_play_mode,
        "stoppedPlayModeByTool": stopped_play_mode,
        "stateRestored": if play_requested { stopped_play_mode } else { true },
        "settleMs": settle_ms,
        "emitsPngImageBlock": true,
    });
    if args.json {
        println!(
            "{}",
            serde_json::to_string(&json!({
                "success": true,
                "kind": "runtime-preview",
                "project": args.project,
                "interactive": false,
                "images": [{
                    "path": path.display().to_string(),
                    "width": width,
                    "height": height,
                    "mimeType": mime,
                    "bytes": bytes,
                }],
                "metadata": runtime_meta,
                "pluginMetadata": preview_response_text(&response),
            }))
            .map_err(|error| ManoError::Protocol(error.to_string()))?
        );
    } else {
        println!(
            "Saved {} ({width}x{height}, runtimeFrame=true, composedGameView=false)",
            path.display()
        );
    }
    Ok(ExitCode::Success.as_i32())
}

fn normalize_test_mode(value: &str) -> Result<&'static str, ManoError> {
    match value.trim().to_ascii_lowercase().as_str() {
        "editmode" => Ok("EditMode"),
        "playmode" => Ok("PlayMode"),
        _ => Err(ManoError::InvalidInput(
            "test mode must be EditMode or PlayMode".into(),
        )),
    }
}

fn unwrap_test_payload(response: &ToolResponse) -> Option<Value> {
    let value = preview_response_json(response)?;
    if let Some(data) = value.get("data")
        && (data.is_object() || data.is_array())
    {
        return Some(data.clone());
    }
    Some(value)
}

async fn call_test_tool(
    runtime: &Runtime,
    tool: &str,
    params: Map<String, Value>,
    meta: &Option<Map<String, Value>>,
) -> ToolResponse {
    let mut gateway = Map::new();
    gateway.insert("tool".into(), Value::String(tool.to_string()));
    gateway.insert("params".into(), Value::Object(params));
    runtime
        .call_tool("unity_advanced_tool", Some(gateway), meta.clone(), None)
        .await
}

fn terminal_test_status(status: &str) -> bool {
    matches!(
        status.to_ascii_lowercase().as_str(),
        "succeeded" | "failed" | "error" | "cancelled" | "canceled" | "timedout"
    )
}

async fn wait_for_test_job(
    runtime: &Runtime,
    meta: &Option<Map<String, Value>>,
    job_id: &str,
    timeout_ms: u64,
) -> Result<Value, String> {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut last_observation = String::from("no job response yet");
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(format!(
                "test job {job_id} did not finish within {timeout_ms} ms; last observation: {last_observation}"
            ));
        }
        let wait_secs = remaining.as_secs().clamp(1, 30);
        let mut params = Map::new();
        params.insert("jobId".into(), Value::String(job_id.to_string()));
        params.insert("includeDetails".into(), Value::Bool(true));
        params.insert("waitTimeout".into(), json!(wait_secs));
        let response = call_test_tool(runtime, "unity_testing_get_job", params, meta).await;
        if response.is_error {
            last_observation = format!(
                "job query error: {}",
                preview_response_text(&response)
                    .chars()
                    .take(400)
                    .collect::<String>()
            );
        } else if let Some(payload) = unwrap_test_payload(&response) {
            if let Some(status) = preview_find_key(&payload, "status").and_then(Value::as_str) {
                if terminal_test_status(status) {
                    return Ok(payload);
                }
                last_observation = format!("status={status}");
            } else {
                last_observation = "job response has no status field".into();
            }
        } else {
            last_observation = "job response was not JSON".into();
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "test job {job_id} did not finish within {timeout_ms} ms; last observation: {last_observation}"
            ));
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

fn print_test_payload(payload: &Value, json_output: bool) -> Result<(), ManoError> {
    if json_output {
        println!(
            "{}",
            serde_json::to_string(payload)
                .map_err(|error| ManoError::Protocol(error.to_string()))?
        );
    } else {
        println!(
            "{}",
            serde_json::to_string_pretty(payload)
                .map_err(|error| ManoError::Protocol(error.to_string()))?
        );
    }
    Ok(())
}

fn test_job_exit_code(payload: &Value) -> i32 {
    match preview_find_key(payload, "status").and_then(Value::as_str) {
        Some(status) if status.eq_ignore_ascii_case("succeeded") => ExitCode::Success.as_i32(),
        _ => ExitCode::OperationFailed.as_i32(),
    }
}

async fn run_test(command: TestCommand) -> Result<i32, ManoError> {
    match command {
        TestCommand::List(args) => run_test_list(args).await,
        TestCommand::Run(args) => run_test_run(args).await,
        TestCommand::Job(args) => run_test_job(args).await,
    }
}

async fn run_test_list(args: TestListArgs) -> Result<i32, ManoError> {
    let mode = normalize_test_mode(&args.mode)?;
    if args.max_results == 0 || args.max_results > 10_000 {
        return Err(ManoError::InvalidInput(
            "test max-results must be between 1 and 10000".into(),
        ));
    }
    let registry =
        Arc::new(Registry::load_builtin().map_err(|error| ManoError::Protocol(error.to_string()))?);
    let (runtime, lease, port) =
        acquire_preview_worker(Arc::clone(&registry), &args.project).await?;
    let meta = preview_meta(port, args.agent_id.as_deref());
    let outcome: Result<i32, ManoError> = async {
        let mut params = Map::new();
        params.insert("mode".into(), Value::String(mode.to_string()));
        params.insert("maxResults".into(), json!(args.max_results));
        if let Some(name_filter) = &args.name_filter
            && !name_filter.trim().is_empty()
        {
            params.insert(
                "nameFilter".into(),
                Value::String(name_filter.trim().to_string()),
            );
        }
        let response = call_test_tool(&runtime, "unity_testing_list_tests", params, &meta).await;
        if response.is_error {
            return Ok(report_preview_failure(&response, args.json));
        }
        let Some(payload) = unwrap_test_payload(&response) else {
            return Err(ManoError::Protocol(
                "unity_testing_list_tests returned no JSON payload".into(),
            ));
        };
        print_test_payload(&payload, args.json)?;
        Ok(0)
    }
    .await;
    release_preview_worker(lease).await;
    outcome
}

async fn run_test_run(args: TestRunArgs) -> Result<i32, ManoError> {
    let mode = normalize_test_mode(&args.mode)?;
    if args.timeout_ms == 0 || args.timeout_ms > 3_600_000 {
        return Err(ManoError::InvalidInput(
            "test timeout-ms must be between 1 and 3600000".into(),
        ));
    }
    let registry =
        Arc::new(Registry::load_builtin().map_err(|error| ManoError::Protocol(error.to_string()))?);
    let (runtime, lease, port) =
        acquire_preview_worker(Arc::clone(&registry), &args.project).await?;
    let meta = preview_meta(port, args.agent_id.as_deref());
    let outcome: Result<i32, ManoError> = async {
        let mut params = Map::new();
        params.insert("mode".into(), Value::String(mode.to_string()));
        if let Some(filter) = &args.filter
            && !filter.trim().is_empty()
        {
            params.insert("filter".into(), Value::String(filter.trim().to_string()));
        }
        for (name, values) in [
            ("categories", &args.categories),
            ("groupNames", &args.groups),
            ("assemblies", &args.assemblies),
            ("testNames", &args.test_names),
        ] {
            let cleaned: Vec<Value> = values
                .iter()
                .map(|value| value.trim())
                .filter(|value| !value.is_empty())
                .map(|value| Value::String(value.to_string()))
                .collect();
            if !cleaned.is_empty() {
                params.insert(name.into(), Value::Array(cleaned));
            }
        }
        let response = call_test_tool(&runtime, "unity_testing_run_tests", params, &meta).await;
        if response.is_error {
            return Ok(report_preview_failure(&response, args.json));
        }
        let Some(start_payload) = unwrap_test_payload(&response) else {
            return Err(ManoError::Protocol(
                "unity_testing_run_tests returned no JSON payload".into(),
            ));
        };
        let Some(job_id) = preview_find_key(&start_payload, "jobId")
            .and_then(Value::as_str)
            .map(str::to_owned)
        else {
            return Err(ManoError::OperationFailed(
                "unity_testing_run_tests returned no jobId".into(),
            ));
        };
        if !args.wait {
            print_test_payload(&start_payload, args.json)?;
            return Ok(0);
        }
        let job = match wait_for_test_job(&runtime, &meta, &job_id, args.timeout_ms).await {
            Ok(job) => job,
            Err(error) => return Err(ManoError::OperationFailed(error)),
        };
        print_test_payload(&job, args.json)?;
        Ok(test_job_exit_code(&job))
    }
    .await;
    release_preview_worker(lease).await;
    outcome
}

async fn run_test_job(args: TestJobArgs) -> Result<i32, ManoError> {
    if args.timeout_ms == 0 || args.timeout_ms > 3_600_000 {
        return Err(ManoError::InvalidInput(
            "test timeout-ms must be between 1 and 3600000".into(),
        ));
    }
    let registry =
        Arc::new(Registry::load_builtin().map_err(|error| ManoError::Protocol(error.to_string()))?);
    let (runtime, lease, port) =
        acquire_preview_worker(Arc::clone(&registry), &args.project).await?;
    let meta = preview_meta(port, args.agent_id.as_deref());
    let outcome: Result<i32, ManoError> = async {
        if !args.wait {
            let mut params = Map::new();
            params.insert("includeDetails".into(), Value::Bool(true));
            if let Some(job_id) = &args.job_id {
                params.insert("jobId".into(), Value::String(job_id.clone()));
            }
            let response = call_test_tool(&runtime, "unity_testing_get_job", params, &meta).await;
            if response.is_error {
                return Ok(report_preview_failure(&response, args.json));
            }
            let Some(payload) = unwrap_test_payload(&response) else {
                return Err(ManoError::Protocol(
                    "unity_testing_get_job returned no JSON payload".into(),
                ));
            };
            print_test_payload(&payload, args.json)?;
            return Ok(0);
        }

        let mut job_id = args.job_id.clone();
        if job_id.is_none() {
            let mut params = Map::new();
            params.insert("includeDetails".into(), Value::Bool(true));
            let response = call_test_tool(&runtime, "unity_testing_get_job", params, &meta).await;
            if response.is_error {
                return Ok(report_preview_failure(&response, args.json));
            }
            let Some(payload) = unwrap_test_payload(&response) else {
                return Err(ManoError::Protocol(
                    "unity_testing_get_job returned no JSON payload".into(),
                ));
            };
            if let Some(status) = preview_find_key(&payload, "status").and_then(Value::as_str)
                && terminal_test_status(status)
            {
                print_test_payload(&payload, args.json)?;
                return Ok(test_job_exit_code(&payload));
            }
            job_id = preview_find_key(&payload, "jobId")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if job_id.is_none() {
                return Err(ManoError::OperationFailed(
                    "latest test job response contained no jobId".into(),
                ));
            }
        }
        let Some(job_id) = job_id else {
            return Err(ManoError::OperationFailed(
                "no test job id available".into(),
            ));
        };
        let job = match wait_for_test_job(&runtime, &meta, &job_id, args.timeout_ms).await {
            Ok(job) => job,
            Err(error) => return Err(ManoError::OperationFailed(error)),
        };
        print_test_payload(&job, args.json)?;
        Ok(test_job_exit_code(&job))
    }
    .await;
    release_preview_worker(lease).await;
    outcome
}

fn normalize_build_target(value: &str) -> Result<&'static str, ManoError> {
    match value.trim().to_ascii_lowercase().as_str() {
        "windows" | "win" | "win64" | "standalonewindows64" => Ok("StandaloneWindows64"),
        "macos" | "mac" | "osx" | "standaloneosx" => Ok("StandaloneOSX"),
        "linux" | "linux64" | "standalonelinux64" => Ok("StandaloneLinux64"),
        "android" => Ok("Android"),
        "ios" => Ok("iOS"),
        "webgl" | "web" => Ok("WebGL"),
        _ => Err(ManoError::InvalidInput(
            "platform must be windows, macos, linux, android, ios, webgl, or a Unity BuildTarget name"
                .into(),
        )),
    }
}

fn normalize_managed_code_variant(value: &str) -> Result<String, ManoError> {
    match value.trim().to_ascii_lowercase().as_str() {
        "release" => Ok("Release".into()),
        "instrumented" => Ok("Instrumented".into()),
        "checked" => Ok("Checked".into()),
        "debug" => Ok("Debug".into()),
        _ => Err(ManoError::InvalidInput(
            "managed-code-variant must be Release, Instrumented, Checked or Debug".into(),
        )),
    }
}

fn sanitize_build_file_stem(name: &str) -> String {
    let sanitized: String = name
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.') {
                character
            } else {
                '_'
            }
        })
        .collect();
    if sanitized.is_empty() || matches!(sanitized.as_str(), "." | "..") {
        "ManoBuild".into()
    } else {
        sanitized
    }
}

fn strip_windows_verbatim_prefix(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = path.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        path.to_string()
    }
}

fn default_build_output_path(project_root: &Path, project_name: &str, target: &str) -> PathBuf {
    // Keep the default adjacent to the project, keyed by project and target,
    // so build output never becomes an imported project asset.
    let stem = sanitize_build_file_stem(project_name);
    let builds = project_root
        .parent()
        .unwrap_or(project_root)
        .join("ManoBuilds")
        .join(&stem)
        .join(target);
    match target {
        "StandaloneWindows64" => builds.join(format!("{stem}.exe")),
        "StandaloneOSX" => builds.join(format!("{stem}.app")),
        "Android" => builds.join(format!("{stem}.apk")),
        "StandaloneLinux64" => builds.join(stem),
        "iOS" | "WebGL" => builds,
        _ => builds.join(stem),
    }
}

fn resolve_build_output_path(
    project_root: &Path,
    project_name: &str,
    target: &str,
    requested: Option<&PathBuf>,
) -> PathBuf {
    match requested {
        Some(path) if path.is_absolute() => path.clone(),
        Some(path) => project_root.join(path),
        None => default_build_output_path(project_root, project_name, target),
    }
}

fn ensure_build_output_parent(target: &str, output_path: &Path) -> Result<(), ManoError> {
    let directory = if matches!(target, "iOS" | "WebGL") {
        Some(output_path)
    } else {
        output_path.parent()
    };
    if let Some(directory) = directory
        && !directory.as_os_str().is_empty()
    {
        std::fs::create_dir_all(directory).map_err(|error| {
            ManoError::OperationFailed(format!(
                "could not create build output directory {}: {error}",
                directory.display()
            ))
        })?;
    }
    Ok(())
}

async fn run_build(args: BuildArgs) -> Result<i32, ManoError> {
    let target = normalize_build_target(&args.platform)?;
    if args.timeout_ms < 1_000 || args.timeout_ms > 3_600_000 {
        return Err(ManoError::InvalidInput(
            "build timeout-ms must be between 1000 and 3600000".into(),
        ));
    }
    let managed_code_variant = args
        .managed_code_variant
        .as_deref()
        .map(normalize_managed_code_variant)
        .transpose()?;
    let catalog = ProjectCatalog::load_default().map_err(ManoError::from)?;
    let Some(project) = catalog.get(&args.project).cloned() else {
        return Err(ManoError::InvalidInput(format!(
            "project \"{}\" is not registered. Run `manou project add --path ...` first.",
            args.project
        )));
    };
    // The catalog stores canonical Windows paths with the extended-length
    // prefix (\\?\D:\...). Unity's BuildPipeline rejects that prefix in the
    // player output path, so strip it before deriving/forwarding paths.
    let project_root = PathBuf::from(strip_windows_verbatim_prefix(&project.path));
    let output_path =
        resolve_build_output_path(&project_root, &project.name, target, args.output.as_ref());
    ensure_build_output_parent(target, &output_path)?;
    let output_path_for_tool = output_path.to_string_lossy().replace('\\', "/");

    let registry =
        Arc::new(Registry::load_builtin().map_err(|error| ManoError::Protocol(error.to_string()))?);
    let (runtime, lease, port) =
        acquire_worker_with_timeout(Arc::clone(&registry), &args.project, Some(args.timeout_ms))
            .await?;
    let meta = preview_meta(port, args.agent_id.as_deref());
    let outcome: Result<i32, ManoError> = async {
        let mut params = Map::new();
        params.insert("target".into(), Value::String(target.to_string()));
        params.insert("outputPath".into(), Value::String(output_path_for_tool));
        if !args.scenes.is_empty() {
            params.insert(
                "scenes".into(),
                Value::Array(
                    args.scenes
                        .iter()
                        .map(|scene| Value::String(scene.clone()))
                        .collect(),
                ),
            );
        }
        if args.development {
            params.insert("developmentBuild".into(), Value::Bool(true));
        }
        if let Some(variant) = &managed_code_variant {
            params.insert("managedCodeVariant".into(), Value::String(variant.clone()));
        }
        let response = runtime
            .call_tool("unity_build", Some(params), meta.clone(), None)
            .await;
        if response.is_error {
            return Ok(report_tool_failure(&response, args.json, "build"));
        }
        let Some(payload) = unwrap_test_payload(&response) else {
            return Err(ManoError::Protocol(
                "unity_build returned no JSON payload".into(),
            ));
        };
        let build_succeeded = preview_find_key(&payload, "success").and_then(Value::as_bool)
            == Some(true)
            && preview_find_key(&payload, "result")
                .and_then(Value::as_str)
                .is_some_and(|result| result.eq_ignore_ascii_case("Succeeded"));
        print_test_payload(&payload, args.json)?;
        Ok(if build_succeeded {
            ExitCode::Success.as_i32()
        } else {
            ExitCode::OperationFailed.as_i32()
        })
    }
    .await;
    release_preview_worker(lease).await;
    outcome
}

fn bench_percentile(sorted: &[f64], percentile: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let rank =
        ((percentile.clamp(0.0, 1.0) * sorted.len() as f64).ceil() as usize).saturating_sub(1);
    sorted[rank.min(sorted.len() - 1)]
}

fn bench_round3(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

fn bench_summary(samples: &[f64], errors: u64) -> Value {
    if samples.is_empty() {
        return json!({
            "samples": 0,
            "errors": errors,
            "errorRate": 0.0,
            "minMs": 0.0,
            "medianMs": 0.0,
            "p95Ms": 0.0,
            "p99Ms": 0.0,
            "maxMs": 0.0,
            "meanMs": 0.0,
            "varianceMs2": 0.0,
            "stddevMs": 0.0,
        });
    }
    let mut sorted = samples.to_vec();
    sorted.sort_by(f64::total_cmp);
    let count = sorted.len() as f64;
    let mean = sorted.iter().sum::<f64>() / count;
    let variance = if sorted.len() > 1 {
        sorted
            .iter()
            .map(|sample| (sample - mean).powi(2))
            .sum::<f64>()
            / (count - 1.0)
    } else {
        0.0
    };
    json!({
        "samples": sorted.len(),
        "errors": errors,
        "errorRate": bench_round3(errors as f64 / count),
        "minMs": bench_round3(sorted[0]),
        "medianMs": bench_round3(bench_percentile(&sorted, 0.5)),
        "p95Ms": bench_round3(bench_percentile(&sorted, 0.95)),
        "p99Ms": bench_round3(bench_percentile(&sorted, 0.99)),
        "maxMs": bench_round3(sorted[sorted.len() - 1]),
        "meanMs": bench_round3(mean),
        "varianceMs2": bench_round3(variance),
        "stddevMs": bench_round3(variance.sqrt()),
    })
}

fn bench_response_failed(response: &ToolResponse) -> bool {
    response.is_error
        || preview_response_json(response)
            .and_then(|value| preview_find_key(&value, "success").and_then(Value::as_bool))
            == Some(false)
}

async fn bench_operation(
    runtime: &Runtime,
    tool: &str,
    meta: &Option<Map<String, Value>>,
    args: &BenchArgs,
) -> Value {
    let mut warmup_errors = 0u64;
    for _ in 0..args.warmup {
        for _ in 0..args.samples {
            let response = runtime
                .call_tool(tool, Some(Map::new()), meta.clone(), None)
                .await;
            if bench_response_failed(&response) {
                warmup_errors += 1;
            }
        }
    }
    let mut rounds: Vec<Value> = Vec::new();
    let mut all_samples: Vec<f64> = Vec::new();
    let mut all_errors = 0u64;
    for round in 1..=args.rounds {
        let mut samples = Vec::with_capacity(args.samples as usize);
        let mut errors = 0u64;
        for _ in 0..args.samples {
            let started = Instant::now();
            let response = runtime
                .call_tool(tool, Some(Map::new()), meta.clone(), None)
                .await;
            samples.push(started.elapsed().as_secs_f64() * 1000.0);
            if bench_response_failed(&response) {
                errors += 1;
            }
        }
        all_samples.extend(samples.iter().copied());
        all_errors += errors;
        let mut summary = bench_summary(&samples, errors);
        if let Value::Object(object) = &mut summary {
            object.insert("round".into(), json!(round));
        }
        rounds.push(summary);
    }
    json!({
        "tool": tool,
        "warmupRounds": args.warmup,
        "warmupCalls": u64::from(args.warmup) * u64::from(args.samples),
        "warmupErrors": warmup_errors,
        "samplesPerRound": args.samples,
        "rounds": rounds,
        "aggregate": bench_summary(&all_samples, all_errors),
    })
}

async fn run_mock_bench(
    args: &BenchArgs,
    registry: Arc<Registry>,
    legacy: bool,
    label: &str,
) -> Result<Value, ManoError> {
    let bridge = MockBridge::start().await;
    bridge
        .on("editor/state", |_| {
            MockReply::Ok(json!({
                "success": true,
                "data": {
                    "projectName": "ManoBenchMock",
                    "sceneName": "BenchMockScene",
                    "isPlaying": false
                }
            }))
        })
        .await;
    if legacy {
        bridge.set_mode(MockMode::Legacy).await;
        bridge.set_queue_protocol(false).await;
    }
    let mut config = Config::from_env();
    config.editor_bridge_host = "127.0.0.1".into();
    config.editor_bridge_port = bridge.port();
    config.worker_token = None;
    config.editor_bridge_timeout = Duration::from_secs(15);
    config.queue_poll_interval = Duration::from_millis(5);
    config.queue_poll_max = Duration::from_millis(10);
    config.queue_poll_timeout = Duration::from_secs(15);
    config.instance_registry_path = std::env::temp_dir().join(format!(
        "mano-bench-no-instances-{}.json",
        std::process::id()
    ));
    let runtime = Runtime::new(config, registry)?;
    let meta = preview_meta(bridge.port(), args.agent_id.as_deref());
    let operation = bench_operation(&runtime, "unity_editor_state", &meta, args).await;
    Ok(json!({
        "protocol": label,
        "queuePollIntervalMs": if legacy { Value::Null } else { json!(5) },
        "note": if legacy {
            "MockBridge legacy synchronous route (queue protocol disabled); Rust Runtime call_tool path."
        } else {
            "MockBridge queue protocol with a 5ms poll interval; Rust Runtime call_tool path."
        },
        "operation": operation,
    }))
}

async fn query_worker_status(
    lease: &mut Option<(IpcClient, String)>,
    project: &str,
) -> Option<Value> {
    let (client, _) = lease.as_mut()?;
    let response = client
        .request_default("worker.status", json!({ "project": project }))
        .await
        .ok()?;
    response.get("worker").cloned()
}

fn summarize_worker_status(status: Option<&Value>) -> Value {
    let Some(worker) = status else {
        return Value::Null;
    };
    let process_tree = worker.get("processTree");
    json!({
        "state": worker.get("state").cloned().unwrap_or(Value::Null),
        "mode": worker.get("mode").cloned().unwrap_or(Value::Null),
        "policy": worker.get("policy").cloned().unwrap_or(Value::Null),
        "pid": worker.get("pid").cloned().unwrap_or(Value::Null),
        "generation": worker.get("generation").cloned().unwrap_or(Value::Null),
        "processCount": process_tree.and_then(|tree| tree.get("processCount")).cloned().unwrap_or(Value::Null),
        "totalRssBytes": process_tree.and_then(|tree| tree.get("totalRssBytes")).cloned().unwrap_or(Value::Null),
        "totalVirtualBytes": process_tree.and_then(|tree| tree.get("totalVirtualBytes")).cloned().unwrap_or(Value::Null),
    })
}

async fn run_worker_bench(
    args: &BenchArgs,
    project: &str,
    registry: Arc<Registry>,
) -> Result<Value, ManoError> {
    let acquire_started = Instant::now();
    let (runtime, mut lease, port) =
        acquire_worker_with_timeout(registry, project, Some(120_000)).await?;
    let acquired_ms = bench_round3(acquire_started.elapsed().as_secs_f64() * 1000.0);
    let meta = preview_meta(port, args.agent_id.as_deref());
    let before = query_worker_status(&mut lease, project).await;
    let editor_state = bench_operation(&runtime, "unity_editor_state", &meta, args).await;
    let scene_info = bench_operation(&runtime, "unity_scene_info", &meta, args).await;
    let after = query_worker_status(&mut lease, project).await;
    let queue_poll_interval_ms = runtime.config().queue_poll_interval.as_millis();
    let bridge_timeout_ms = runtime.config().editor_bridge_timeout.as_millis();
    release_preview_worker(lease).await;

    let before_rss = before
        .as_ref()
        .and_then(|worker| worker.get("processTree"))
        .and_then(|tree| tree.get("totalRssBytes"))
        .and_then(Value::as_i64);
    let after_rss = after
        .as_ref()
        .and_then(|worker| worker.get("processTree"))
        .and_then(|tree| tree.get("totalRssBytes"))
        .and_then(Value::as_i64);
    let rss_delta_bytes = before_rss
        .zip(after_rss)
        .map(|(before, after)| after - before);

    Ok(json!({
        "project": project,
        "acquiredMs": acquired_ms,
        "acquireNote": "Includes managed worker startup when no ready worker existed; excludes measured calls.",
        "configuration": {
            "queuePollIntervalMs": queue_poll_interval_ms,
            "editorBridgeTimeoutMs": bridge_timeout_ms,
        },
        "operations": {
            "unity_editor_state": editor_state,
            "unity_scene_info": scene_info,
        },
        "worker": {
            "before": summarize_worker_status(before.as_ref()),
            "after": summarize_worker_status(after.as_ref()),
            "rssDeltaBytes": rss_delta_bytes,
        },
    }))
}

async fn run_bench(args: BenchArgs) -> Result<i32, ManoError> {
    if args.rounds == 0 || args.rounds > 1_000 {
        return Err(ManoError::InvalidInput(
            "bench rounds must be between 1 and 1000".into(),
        ));
    }
    if args.samples == 0 || args.samples > 1_000 {
        return Err(ManoError::InvalidInput(
            "bench samples must be between 1 and 1000".into(),
        ));
    }
    if args.warmup > 100 {
        return Err(ManoError::InvalidInput(
            "bench warmup must be between 0 and 100".into(),
        ));
    }
    let registry =
        Arc::new(Registry::load_builtin().map_err(|error| ManoError::Protocol(error.to_string()))?);
    let mock_legacy = run_mock_bench(
        &args,
        Arc::clone(&registry),
        true,
        "legacy (queue protocol disabled)",
    )
    .await?;
    let mock_queue = run_mock_bench(
        &args,
        Arc::clone(&registry),
        false,
        "queue (5ms poll interval)",
    )
    .await?;
    let worker = match &args.project {
        Some(project) => Some(run_worker_bench(&args, project, Arc::clone(&registry)).await?),
        None => None,
    };
    let report = json!({
        "schemaVersion": 1,
        "kind": "manou-bench",
        "product": "Mano Unity MCP",
        "version": env!("CARGO_PKG_VERSION"),
        "debugBuild": cfg!(debug_assertions),
        "environment": {
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "binary": "manou",
            "workerMode": "managed batch-gpu worker (when --project is supplied)",
        },
        "config": {
            "rounds": args.rounds,
            "samplesPerRound": args.samples,
            "warmupRounds": args.warmup,
            "project": args.project,
            "percentileMethod": "nearest-rank",
            "varianceMethod": "sample (n-1); 0 for a single sample",
            "mockPollIntervalMs": 5,
            "workerAcquireTimeoutMs": 120000,
        },
        "mockBridge": {
            "methodology": "Rust Runtime::call_tool against the in-process protocol-faithful MockBridge; original Node server comparison is not part of this command yet.",
            "modes": [mock_legacy, mock_queue],
        },
        "worker": match worker {
            Some(value) => value,
            None => json!({
                "status": "not-run",
                "reason": "--project was not supplied"
            }),
        },
        "limitations": [
            "This is an initial native benchmark harness: it measures Rust Runtime + mock bridge (legacy and fast-poll queue modes) and optionally read-only calls to a managed batch-gpu Unity worker.",
            "Not yet covered: original Node oracle comparison, normal GUI mode, batch-cpu mode, fully stopped vs warm worker startup distribution, GPU/CPU/private-memory metrics, repeated 1080p captures and 50-capture growth checks, multiplayer and build/test benchmarks.",
            "Mock modes use a fixed 5ms queue poll interval where applicable; the real-worker mode uses the current environment's queue poll interval (reported in worker.configuration).",
            "Worker memory figures come from supervisor worker.status process-tree RSS, not private bytes; no memory target is asserted by this command.",
        ],
    });
    if args.json {
        println!(
            "{}",
            serde_json::to_string(&report)
                .map_err(|error| ManoError::Protocol(error.to_string()))?
        );
    } else {
        println!(
            "{}",
            serde_json::to_string_pretty(&report)
                .map_err(|error| ManoError::Protocol(error.to_string()))?
        );
    }
    Ok(ExitCode::Success.as_i32())
}

async fn run_player(command: PlayerCommand) -> Result<i32, ManoError> {
    match command {
        PlayerCommand::Capture(args) => run_player_capture(args).await,
    }
}

fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 24 || !bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        return None;
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
    let height = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
    if width == 0 || height == 0 {
        return None;
    }
    Some((width, height))
}

fn tail_chars(text: &str, limit: usize) -> String {
    let count = text.chars().count();
    if count <= limit {
        return text.to_string();
    }
    text.chars().skip(count - limit).collect()
}

async fn run_player_capture(args: PreviewPlayerCaptureArgs) -> Result<i32, ManoError> {
    if args.width == 0
        || args.height == 0
        || args.width > 8192
        || args.height > 8192
        || u64::from(args.width) * u64::from(args.height) > 33_554_432
    {
        return Err(ManoError::InvalidInput(
            "player capture width/height must be 1..8192 each with at most 33554432 total pixels"
                .into(),
        ));
    }
    if args.frames > 600 {
        return Err(ManoError::InvalidInput(
            "player capture frames must be between 0 and 600".into(),
        ));
    }
    if args.timeout_ms == 0 || args.timeout_ms > 600_000 {
        return Err(ManoError::InvalidInput(
            "player capture timeout-ms must be between 1 and 600000".into(),
        ));
    }
    if !args.exe.is_file() {
        return Err(ManoError::InvalidInput(format!(
            "player executable does not exist: {}",
            args.exe.display()
        )));
    }
    if args.inputs.is_some() && args.input_file.is_some() {
        return Err(ManoError::InvalidInput(
            "use either --inputs or --input-file, not both".into(),
        ));
    }
    let input_value: Option<Value> = if let Some(path) = &args.input_file {
        let text = std::fs::read_to_string(path).map_err(|error| {
            ManoError::InvalidInput(format!(
                "could not read input file {}: {error}",
                path.display()
            ))
        })?;
        Some(serde_json::from_str(&text).map_err(|error| {
            ManoError::InvalidInput(format!("input file must contain a JSON array: {error}"))
        })?)
    } else if let Some(text) = &args.inputs {
        Some(serde_json::from_str(text).map_err(|error| {
            ManoError::InvalidInput(format!("--inputs must be a JSON array: {error}"))
        })?)
    } else {
        None
    };
    let input_steps = parse_input_steps(input_value.as_ref()).map_err(ManoError::InvalidInput)?;
    let interactive = args.interactive || !input_steps.is_empty();
    if args.interactive && input_steps.is_empty() {
        return Err(ManoError::InvalidInput(
            "interactive player capture requires at least one step in --inputs or --input-file"
                .into(),
        ));
    }
    let input_settle_ms =
        parse_settle_ms(Some(&json!(args.input_settle_ms))).map_err(ManoError::InvalidInput)?;
    let directory = preview_output_directory(args.out.clone())?;
    let stamp = preview_stamp();
    let player_stem = args
        .exe
        .file_stem()
        .and_then(|stem| stem.to_str())
        .map(preview_safe_component)
        .unwrap_or_else(|| "player".to_string());
    let capture_path = directory.join(format!(
        "player-{}-{}x{}-{}.png",
        player_stem, args.width, args.height, stamp
    ));
    let log_path = std::env::temp_dir().join(format!(
        "manou-player-capture-{}-{}.log",
        stamp,
        std::process::id()
    ));
    let _ = std::fs::remove_file(&capture_path);
    let _ = std::fs::remove_file(&log_path);
    let trigger_path = interactive.then(|| {
        std::env::temp_dir().join(format!(
            "manou-player-capture-{stamp}-{}-trigger.txt",
            std::process::id()
        ))
    });
    let ready_path = interactive.then(|| {
        std::env::temp_dir().join(format!(
            "manou-player-capture-{stamp}-{}-ready.txt",
            std::process::id()
        ))
    });
    for path in [&trigger_path, &ready_path].into_iter().flatten() {
        let _ = std::fs::remove_file(path);
    }
    if let Some(path) = &ready_path {
        let _ = std::fs::remove_file(path);
    }

    let mut launch_args = vec![
        "-force-d3d11".to_string(),
        "-screen-fullscreen".to_string(),
        "0".to_string(),
        "-screen-width".to_string(),
        args.width.to_string(),
        "-screen-height".to_string(),
        args.height.to_string(),
        "-manoCapturePath".to_string(),
        capture_path.to_string_lossy().into_owned(),
        "-manoCaptureFrames".to_string(),
        args.frames.to_string(),
        "-logFile".to_string(),
        log_path.to_string_lossy().into_owned(),
    ];
    if let Some(trigger) = &trigger_path {
        launch_args.push("-manoCaptureTrigger".to_string());
        launch_args.push(trigger.to_string_lossy().into_owned());
    }
    if let Some(ready) = &ready_path {
        launch_args.push("-manoCaptureReady".to_string());
        launch_args.push(ready.to_string_lossy().into_owned());
    }
    let child = tokio::process::Command::new(&args.exe)
        .args(&launch_args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| {
            ManoError::OperationFailed(format!(
                "could not launch player {}: {error}",
                args.exe.display()
            ))
        })?;
    let mut child = child;
    let deadline = Instant::now() + Duration::from_millis(args.timeout_ms);
    if interactive {
        let trigger = trigger_path
            .clone()
            .expect("trigger path exists when interactive capture is requested");
        let ready = ready_path
            .clone()
            .expect("ready path exists when interactive capture is requested");
        let Some(pid) = child.id() else {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = std::fs::remove_file(&log_path);
            return Err(ManoError::OperationFailed(
                "the launched player process has no process id for window matching".into(),
            ));
        };
        let steps_owned = input_steps.clone();
        let window_timeout_ms = args.timeout_ms.min(30_000);
        let injection = tokio::task::spawn_blocking(move || {
            inject_player_input(
                pid,
                &steps_owned,
                input_settle_ms,
                &trigger,
                &ready,
                window_timeout_ms,
            )
        })
        .await;
        let injection_error = match injection {
            Ok(Ok(())) => None,
            Ok(Err(message)) => Some(message),
            Err(error) => Some(format!("input injection task failed: {error}")),
        };
        if let Some(message) = injection_error {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let log_text = std::fs::read_to_string(&log_path)
                .map(|text| tail_chars(&text, 1200))
                .unwrap_or_default();
            if let Some(path) = &trigger_path {
                let _ = std::fs::remove_file(path);
            }
            let _ = std::fs::remove_file(&log_path);
            return Err(ManoError::OperationFailed(format!(
                "interactive player input failed: {message}. Ensure the player is built with the current Mano runtime capture helper and the desktop session can focus its window. Log tail: {log_text}"
            )));
        }
    }
    let wait_result = if interactive {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            let _ = child.kill().await;
            let _ = child.wait().await;
            if let Some(path) = &trigger_path {
                let _ = std::fs::remove_file(path);
            }
            return Err(ManoError::OperationFailed(format!(
                "player did not exit within {} ms after interactive input; it was stopped.",
                args.timeout_ms
            )));
        }
        tokio::time::timeout(remaining, child.wait()).await
    } else {
        tokio::time::timeout(Duration::from_millis(args.timeout_ms), child.wait()).await
    };
    let (status, timed_out) = match wait_result {
        Ok(Ok(status)) => (Some(status), false),
        Ok(Err(error)) => {
            return Err(ManoError::OperationFailed(format!(
                "waiting for player {} failed: {error}",
                args.exe.display()
            )));
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            (None, true)
        }
    };
    let log_text = std::fs::read_to_string(&log_path)
        .map(|text| tail_chars(&text, 1200))
        .unwrap_or_default();
    if timed_out {
        if let Some(path) = &trigger_path {
            let _ = std::fs::remove_file(path);
        }
        let _ = std::fs::remove_file(&log_path);
        return Err(ManoError::OperationFailed(format!(
            "player did not exit within {} ms; it was stopped. Is it built with the Mano runtime capture helper (com.manostudio.unity-mcp)? Log tail: {}",
            args.timeout_ms, log_text
        )));
    }
    if !capture_path.is_file() {
        if let Some(path) = &trigger_path {
            let _ = std::fs::remove_file(path);
        }
        let _ = std::fs::remove_file(&log_path);
        return Err(ManoError::OperationFailed(format!(
            "player exited ({:?}) but wrote no capture. Rebuild it with the Mano runtime capture helper (com.manostudio.unity-mcp) and retry. Log tail: {}",
            status.and_then(|status| status.code()),
            log_text
        )));
    }
    let bytes = std::fs::read(&capture_path).map_err(|error| {
        ManoError::OperationFailed(format!(
            "could not read player capture {}: {error}",
            capture_path.display()
        ))
    })?;
    let Some((png_width, png_height)) = png_dimensions(&bytes) else {
        return Err(ManoError::OperationFailed(format!(
            "player capture {} is not a valid PNG",
            capture_path.display()
        )));
    };
    for path in [&trigger_path, &ready_path].into_iter().flatten() {
        let _ = std::fs::remove_file(path);
    }
    let _ = std::fs::remove_file(&log_path);
    let exit_code = status.and_then(|status| status.code());
    if args.json {
        println!(
            "{}",
            serde_json::to_string(&json!({
                "success": true,
                "kind": "player-frame-capture",
                "interactive": interactive,
                "player": args.exe.file_name().and_then(|name| name.to_str()).unwrap_or("player"),
                "image": {
                    "path": capture_path.display().to_string(),
                    "width": png_width,
                    "height": png_height,
                    "bytes": bytes.len(),
                },
                "launch": {
                    "mode": "windowed",
                    "graphicsApi": "d3d11",
                    "requestedWidth": args.width,
                    "requestedHeight": args.height,
                    "waitFrames": args.frames,
                    "timeoutMs": args.timeout_ms,
                    "interactive": interactive,
                    "inputs": if interactive { summarize_steps(&input_steps) } else { Vec::new() },
                    "inputSettleMs": if interactive { Some(input_settle_ms) } else { None },
                    "exitCode": exit_code,
                    "timedOut": false,
                },
                "helper": "mano-runtime-capture",
            }))
            .map_err(|error| ManoError::Protocol(error.to_string()))?
        );
    } else {
        println!(
            "Captured {} ({png_width}x{png_height}, player exit {})",
            capture_path.display(),
            exit_code
                .map(|code| code.to_string())
                .unwrap_or_else(|| "unknown".to_string())
        );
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
    let unity_cli_present = config
        .unity_cli_path
        .as_ref()
        .is_some_and(|path| path.is_file());
    let unity_cli_display = config
        .unity_cli_path
        .as_ref()
        .map(|path| path.display().to_string());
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
            "unityCli": unity_cli_display,
            "unityCliPresent": unity_cli_present,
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
            "mcpRuntimePreview": true,
            "cliRuntimePreview": true,
            "cliPlayerCapture": true,
            "cliTestRunner": true,
            "cliBuild": true,
            "cliBench": true,
            "note": "CLI preview scene/ui/runtime, explicit windowed-player capture, test-runner list/run/job aliases, build alias, benchmark harness and MCP project-routed tools/resources/previews are implemented; interactive input driving, UI Toolkit runtime interaction, advanced parity and release gates remain in progress."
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
            "Enhanced capabilities in this build: tool contracts/stdio, CLI supervisor + managed batch workers, project catalog, CLI preview scene/ui/runtime, CLI player capture, test-runner CLI, build CLI, benchmark CLI"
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

    #[test]
    fn build_platform_aliases_map_to_unity_targets() {
        assert_eq!(
            normalize_build_target("windows").unwrap(),
            "StandaloneWindows64"
        );
        assert_eq!(
            normalize_build_target("WIN64").unwrap(),
            "StandaloneWindows64"
        );
        assert_eq!(
            normalize_build_target("StandaloneWindows64").unwrap(),
            "StandaloneWindows64"
        );
        assert_eq!(normalize_build_target("macos").unwrap(), "StandaloneOSX");
        assert_eq!(normalize_build_target("web").unwrap(), "WebGL");
        assert!(normalize_build_target("unknown").is_err());
    }

    #[test]
    fn bench_percentiles_use_nearest_rank() {
        let sorted = [1.0, 2.0, 3.0, 4.0];
        assert_eq!(bench_percentile(&sorted, 0.5), 2.0);
        assert_eq!(bench_percentile(&sorted, 0.95), 4.0);
        assert_eq!(bench_percentile(&sorted, 1.0), 4.0);
        assert_eq!(bench_percentile(&[], 0.5), 0.0);
    }

    #[test]
    fn bench_summary_counts_errors_and_variance() {
        let summary = bench_summary(&[2.0, 4.0, 4.0, 4.0, 5.0, 5.0, 7.0, 9.0], 2);
        assert_eq!(summary["samples"], 8);
        assert_eq!(summary["errors"], 2);
        assert_eq!(summary["errorRate"], 0.25);
        assert_eq!(summary["medianMs"], 4.0);
        assert_eq!(summary["p95Ms"], 9.0);
        assert_eq!(summary["minMs"], 2.0);
        assert_eq!(summary["maxMs"], 9.0);
        assert!(
            summary["varianceMs2"]
                .as_f64()
                .is_some_and(|value| value > 0.0)
        );
    }

    #[test]
    fn catalog_verbatim_prefix_is_stripped_for_build_paths() {
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\D:\Projects\Game"),
            r"D:\Projects\Game"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\UNC\server\share\Game"),
            r"\\server\share\Game"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(r"D:\Projects\Game"),
            r"D:\Projects\Game"
        );
    }

    #[test]
    fn default_build_output_is_sibling_and_sanitizes_the_name() {
        let root = Path::new("D:/Projects/Game");
        assert_eq!(
            default_build_output_path(root, "My Game", "StandaloneWindows64"),
            Path::new("D:/Projects/ManoBuilds/My_Game/StandaloneWindows64/My_Game.exe")
        );
        assert_eq!(
            default_build_output_path(root, "My Game", "StandaloneOSX"),
            Path::new("D:/Projects/ManoBuilds/My_Game/StandaloneOSX/My_Game.app")
        );
        assert_eq!(
            default_build_output_path(root, "My Game", "Android"),
            Path::new("D:/Projects/ManoBuilds/My_Game/Android/My_Game.apk")
        );
        assert_eq!(
            default_build_output_path(root, "My Game", "WebGL"),
            Path::new("D:/Projects/ManoBuilds/My_Game/WebGL")
        );
    }

    #[test]
    fn relative_build_output_resolves_under_project() {
        let root = Path::new("D:/Projects/Game");
        assert_eq!(
            resolve_build_output_path(
                root,
                "Game",
                "StandaloneWindows64",
                Some(&PathBuf::from("Out/My.exe"))
            ),
            root.join("Out/My.exe")
        );
        assert_eq!(
            resolve_build_output_path(
                root,
                "Game",
                "StandaloneWindows64",
                Some(&PathBuf::from("D:/Other/My.exe"))
            ),
            PathBuf::from("D:/Other/My.exe")
        );
    }
}
