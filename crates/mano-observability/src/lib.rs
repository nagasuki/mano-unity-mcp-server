//! Diagnostics that never touch MCP stdout.
//!
//! MCP stdio reserves stdout for JSON-RPC framing. Every log sink here writes to
//! stderr and is initialized idempotently so multiple entry points/tests can call
//! it safely.

use std::io;

use tracing_subscriber::EnvFilter;
use tracing_subscriber::fmt;

/// Initialize stderr logging from `MANO_LOG` (preferred) or `LOG_LEVEL`.
/// `MANO_LOG_FORMAT=json` switches to line-delimited JSON diagnostics.
pub fn init_logging() -> bool {
    let filter = std::env::var("MANO_LOG")
        .or_else(|_| std::env::var("LOG_LEVEL"))
        .ok()
        .and_then(|value| EnvFilter::try_new(value).ok())
        .unwrap_or_else(|| EnvFilter::new("info"));

    let json = std::env::var("MANO_LOG_FORMAT")
        .map(|value| value.eq_ignore_ascii_case("json"))
        .unwrap_or(false);

    if json {
        fmt()
            .with_env_filter(filter)
            .with_writer(io::stderr)
            .with_ansi(false)
            .json()
            .try_init()
            .is_ok()
    } else {
        fmt()
            .with_env_filter(filter)
            .with_writer(io::stderr)
            .with_ansi(false)
            .with_target(true)
            .try_init()
            .is_ok()
    }
}

/// Initialize logging into an append-only file. Used by the detached supervisor
/// daemon so its inherited handles never keep a caller's stdout pipeline open.
pub fn init_logging_to_file(path: &std::path::Path) -> bool {
    let filter = std::env::var("MANO_LOG")
        .or_else(|_| std::env::var("LOG_LEVEL"))
        .ok()
        .and_then(|value| EnvFilter::try_new(value).ok())
        .unwrap_or_else(|| EnvFilter::new("info"));
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let Ok(file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    else {
        return init_logging();
    };
    fmt()
        .with_env_filter(filter)
        .with_writer(file)
        .with_ansi(false)
        .with_target(true)
        .try_init()
        .is_ok()
}

/// A tiny helper for structured, greppable stderr diagnostics outside the tracing
/// pipeline (used at startup before a subscriber exists).
pub fn stderr_line(message: &str) {
    eprintln!("[mano] {message}");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stderr_line_does_not_panic_and_is_idempotent() {
        stderr_line("test diagnostic");
        // Calling twice must be safe even if another test initialized logging first.
        let _ = init_logging();
        let _ = init_logging();
    }
}
