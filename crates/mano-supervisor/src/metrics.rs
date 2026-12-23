use std::collections::HashMap;

use serde_json::{Value, json};
use sysinfo::{Pid, ProcessesToUpdate, System};

/// Snapshot of an owned process tree. Memory values are RSS/virtual bytes for
/// the tree; shared pages may be counted once per process in the sum, so the
/// JSON labels them as RSS/virtual rather than private bytes.
pub fn process_tree_snapshot(root_pid: u32) -> Value {
    let Ok(mut system) = System::new() else {
        return json!({
            "rootPid": root_pid,
            "rootAlive": false,
            "processCount": 0,
            "processes": [],
            "totalRssBytes": 0,
            "totalVirtualBytes": 0,
            "error": "process table unavailable",
        });
    };
    system.refresh_processes(ProcessesToUpdate::All, true);
    let root = Pid::from_u32(root_pid);
    let Some(root_process) = system.process(root) else {
        return json!({
            "rootPid": root_pid,
            "rootAlive": false,
            "processCount": 0,
            "processes": [],
            "totalRssBytes": 0,
            "totalVirtualBytes": 0,
        });
    };

    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for (pid, process) in system.processes() {
        if let Some(parent) = process.parent() {
            children
                .entry(parent.as_u32())
                .or_default()
                .push(pid.as_u32());
        }
    }
    let mut stack = vec![root_pid];
    let mut seen = std::collections::HashSet::new();
    let mut processes = Vec::new();
    let mut total_rss = 0u64;
    let mut total_virtual = 0u64;
    while let Some(pid) = stack.pop() {
        if !seen.insert(pid) {
            continue;
        }
        let Some(process) = system.process(Pid::from_u32(pid)) else {
            continue;
        };
        total_rss = total_rss.saturating_add(process.memory());
        total_virtual = total_virtual.saturating_add(process.virtual_memory());
        processes.push(json!({
            "pid": pid,
            "parentPid": process.parent().map(|parent| parent.as_u32()),
            "name": process.name().to_string_lossy(),
            "rssBytes": process.memory(),
            "virtualBytes": process.virtual_memory(),
            "cpuPercent": process.cpu_usage(),
            "startTimeUnix": process.start_time(),
            "exe": process.exe().map(|path| path.display().to_string()),
        }));
        if let Some(kids) = children.get(&pid) {
            stack.extend(kids.iter().copied());
        }
    }
    processes.sort_by_key(|process| process["pid"].as_u64().unwrap_or(0));
    json!({
        "rootPid": root_pid,
        "rootAlive": true,
        "rootStatus": format!("{:?}", root_process.status()),
        "processCount": processes.len(),
        "processes": processes,
        "totalRssBytes": total_rss,
        "totalVirtualBytes": total_virtual,
    })
}

pub fn process_start_time_unix(pid: u32) -> Option<u64> {
    // A freshly spawned process may take a moment to appear in the process table.
    for _ in 0..20 {
        let Ok(mut system) = System::new() else {
            return None;
        };
        system.refresh_processes(ProcessesToUpdate::Some(&[Pid::from_u32(pid)]), true);
        if let Some(process) = system.process(Pid::from_u32(pid)) {
            return Some(process.start_time());
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    None
}

pub fn process_alive(pid: u32) -> bool {
    let Ok(mut system) = System::new() else {
        return false;
    };
    system.refresh_processes(ProcessesToUpdate::Some(&[Pid::from_u32(pid)]), true);
    system.process(Pid::from_u32(pid)).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn current_process_tree_includes_self() {
        let pid = std::process::id();
        let snapshot = process_tree_snapshot(pid);
        assert_eq!(snapshot["rootAlive"], true);
        assert!(snapshot["processCount"].as_u64().unwrap() >= 1);
        assert!(snapshot["totalRssBytes"].as_u64().unwrap() > 0);
        assert!(process_start_time_unix(pid).is_some());
        assert!(process_alive(pid));
    }

    #[test]
    fn missing_process_is_reported_dead() {
        let snapshot = process_tree_snapshot(4_000_000_000);
        assert_eq!(snapshot["rootAlive"], false);
        assert_eq!(snapshot["processCount"], 0);
    }
}
