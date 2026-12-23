//! Supervisor-side foundations: durable project catalog, worker lifecycle,
//! owned-process metrics, compile diagnostics and the per-user daemon IPC.

pub mod catalog;
pub mod daemon;
pub mod ipc;
pub mod metrics;
pub mod paths;

pub use catalog::{CatalogError, ProjectCatalog, ProjectRecord};
pub use daemon::{Policy, Supervisor, WorkerMode, WorkerState, serve_daemon};
pub use ipc::{DaemonInfo, IpcClient, ensure_daemon, try_connect};
