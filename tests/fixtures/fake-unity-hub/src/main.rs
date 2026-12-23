//! Deterministic stand-in for the Unity Hub CLI used by host-side parity tests.
//! It accepts the same `-- --headless` prefix and common subcommands as the real
//! Hub CLI, without touching Unity installations or licenses.

use std::io::Write;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Ok(log) = std::env::var("FAKE_HUB_LOG") {
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(log) {
            let _ = writeln!(file, "{}", args.join("\u{1f}"));
        }
    }
    let mut index = 0;
    while index < args.len() && (args[index] == "--" || args[index] == "--headless") {
        index += 1;
    }
    let rest = &args[index..];
    if rest.is_empty() {
        eprintln!("fake hub: missing command");
        std::process::exit(2);
    }
    match rest[0].as_str() {
        "editors" => {
            if rest.iter().any(|arg| arg == "--installed") {
                println!("2022.3.0f1 , installed at C:\\Unity\\2022.3.0f1");
                println!("6000.6.0f1 , installed at C:\\Unity\\6000.6.0f1");
            } else {
                println!("6000.6.0f1");
                println!("6000.6.2f1");
            }
        }
        "install" => {
            println!("install ok");
        }
        "install-modules" => {
            println!("install-modules ok");
        }
        "install-path" => {
            if rest.iter().any(|arg| arg == "--set") {
                println!("install-path set");
            } else {
                println!("C:\\Unity\\Hub");
            }
        }
        other => {
            eprintln!("fake hub: unsupported command {other}");
            std::process::exit(2);
        }
    }
}
