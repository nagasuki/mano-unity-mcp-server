//! Keyboard input-script parsing and Windows player-window injection for
//! interactive standalone-player capture.
//!
//! Scripts are additive to the Mano player runtime helper: the host launches a
//! helper-built player with a capture-trigger file, waits for that player's
//! window, sends the requested key/wait steps to the focused window, then writes
//! the trigger file so the helper captures a composed frame. No Unity Editor
//! GUI is involved.

use std::path::Path;

use serde_json::{Value, json};

const MAX_INPUT_STEPS: usize = 64;
const DEFAULT_HOLD_MS: u64 = 80;
const MAX_HOLD_MS: u64 = 10_000;
const DEFAULT_SETTLE_MS: u64 = 150;
const MAX_SETTLE_MS: u64 = 10_000;

/// A validated input-script step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlayerInputStep {
    Key {
        key: String,
        virtual_key: u16,
        action: KeyAction,
        hold_ms: u64,
    },
    Wait {
        ms: u64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyAction {
    Press,
    Down,
    Up,
}

impl PlayerInputStep {
    pub fn as_json(&self) -> Value {
        match self {
            Self::Key {
                key,
                action,
                hold_ms,
                ..
            } => json!({
                "type": "key",
                "key": key,
                "action": match action {
                    KeyAction::Press => "press",
                    KeyAction::Down => "down",
                    KeyAction::Up => "up",
                },
                "holdMs": hold_ms,
            }),
            Self::Wait { ms } => json!({ "type": "wait", "ms": ms }),
        }
    }
}

/// Parse/validate the additive `inputs` array from MCP arguments.
pub fn parse_input_steps(value: Option<&Value>) -> Result<Vec<PlayerInputStep>, String> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = value.as_array() else {
        return Err("inputs must be an array of key/wait objects".into());
    };
    if items.len() > MAX_INPUT_STEPS {
        return Err(format!(
            "inputs may contain at most {MAX_INPUT_STEPS} steps (got {})",
            items.len()
        ));
    }
    let mut steps = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        let Some(object) = item.as_object() else {
            return Err(format!("inputs[{index}] must be an object"));
        };
        let Some(kind) = object.get("type").and_then(Value::as_str) else {
            return Err(format!(
                "inputs[{index}].type is required ('key' or 'wait')"
            ));
        };
        match kind {
            "key" => {
                let Some(key) = object
                    .get("key")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|key| !key.is_empty())
                else {
                    return Err(format!(
                        "inputs[{index}].key is required for a key step (for example 'Space' or 'D')"
                    ));
                };
                let Some(virtual_key) = virtual_key(key) else {
                    return Err(format!(
                        "inputs[{index}].key '{key}' is unsupported; use A-Z, 0-9, Space, Enter, Escape, Tab, Backspace, Shift, Control, Alt, F1-F12, or an arrow key"
                    ));
                };
                let action = match object
                    .get("action")
                    .and_then(Value::as_str)
                    .unwrap_or("press")
                    .to_ascii_lowercase()
                    .as_str()
                {
                    "press" => KeyAction::Press,
                    "down" => KeyAction::Down,
                    "up" => KeyAction::Up,
                    other => {
                        return Err(format!(
                            "inputs[{index}].action '{other}' is invalid; use press, down or up"
                        ));
                    }
                };
                let hold_ms = match object.get("holdMs") {
                    None => DEFAULT_HOLD_MS,
                    Some(Value::Null) => DEFAULT_HOLD_MS,
                    Some(value) => value
                        .as_u64()
                        .filter(|hold| *hold <= MAX_HOLD_MS)
                        .ok_or_else(|| {
                            format!(
                                "inputs[{index}].holdMs must be an integer from 0 to {MAX_HOLD_MS}"
                            )
                        })?,
                };
                steps.push(PlayerInputStep::Key {
                    key: canonical_key(key),
                    virtual_key,
                    action,
                    hold_ms,
                });
            }
            "wait" => {
                let ms = object
                    .get("ms")
                    .and_then(Value::as_u64)
                    .filter(|ms| *ms <= MAX_HOLD_MS)
                    .ok_or_else(|| {
                        format!(
                            "inputs[{index}].ms must be an integer from 0 to {MAX_HOLD_MS} for a wait step"
                        )
                    })?;
                steps.push(PlayerInputStep::Wait { ms });
            }
            other => {
                return Err(format!(
                    "inputs[{index}].type '{other}' is unsupported; use key or wait"
                ));
            }
        }
    }
    Ok(steps)
}

/// Parse the optional settle delay between the last input and capture trigger.
/// Windows keyboard scan-code flag selection: arrow keys and right Alt/Control
/// are extended keys; without KEYEVENTF_EXTENDEDKEY they can alias the numeric
/// keypad or left modifiers.
pub(crate) fn extended_key_flag(virtual_key: u16) -> bool {
    matches!(virtual_key, 0x25..=0x28 | 0xA3 | 0xA5)
}

pub fn parse_settle_ms(value: Option<&Value>) -> Result<u64, String> {
    match value {
        None | Some(Value::Null) => Ok(DEFAULT_SETTLE_MS),
        Some(value) => value
            .as_u64()
            .filter(|ms| *ms <= MAX_SETTLE_MS)
            .ok_or_else(|| format!("inputSettleMs must be an integer from 0 to {MAX_SETTLE_MS}")),
    }
}

/// Human-readable summaries for evidence metadata, not for re-execution.
pub fn summarize_steps(steps: &[PlayerInputStep]) -> Vec<Value> {
    steps.iter().map(PlayerInputStep::as_json).collect()
}

fn canonical_key(key: &str) -> String {
    let upper = key.trim().to_ascii_uppercase();
    match upper.as_str() {
        "RETURN" => "ENTER".into(),
        "ESC" => "ESCAPE".into(),
        "LEFTCTRL" | "LEFT-CONTROL" => "LEFTCONTROL".into(),
        "RIGHTCTRL" | "RIGHT-CONTROL" => "RIGHTCONTROL".into(),
        "LEFT-SHIFT" => "LEFTSHIFT".into(),
        "RIGHT-SHIFT" => "RIGHTSHIFT".into(),
        "LEFT-ALT" => "LEFTALT".into(),
        "RIGHT-ALT" => "RIGHTALT".into(),
        _ => upper,
    }
}

fn virtual_key(key: &str) -> Option<u16> {
    let upper = key.trim().to_ascii_uppercase();
    if upper.len() == 1 {
        let character = upper.as_bytes()[0];
        if character.is_ascii_uppercase() || character.is_ascii_digit() {
            return Some(u16::from(character));
        }
    }
    let value = match upper.as_str() {
        "SPACE" => 0x20,
        "ENTER" => 0x0D,
        "ESCAPE" => 0x1B,
        "TAB" => 0x09,
        "BACKSPACE" => 0x08,
        "SHIFT" => 0x10,
        "LEFTSHIFT" => 0xA0,
        "RIGHTSHIFT" => 0xA1,
        "CONTROL" | "CTRL" | "LEFTCONTROL" => 0xA2,
        "RIGHTCONTROL" => 0xA3,
        "ALT" | "LEFTALT" => 0x12,
        "RIGHTALT" => 0xA5,
        "UP" => 0x26,
        "DOWN" => 0x28,
        "LEFT" => 0x25,
        "RIGHT" => 0x27,
        "F1" => 0x70,
        "F2" => 0x71,
        "F3" => 0x72,
        "F4" => 0x73,
        "F5" => 0x74,
        "F6" => 0x75,
        "F7" => 0x76,
        "F8" => 0x77,
        "F9" => 0x78,
        "F10" => 0x79,
        "F11" => 0x7A,
        "F12" => 0x7B,
        _ => return None,
    };
    Some(value)
}

/// Bring the first visible top-level window owned by `pid` to the foreground.
/// Used after opening a Unity Editor view so the user actually sees it. This is
/// a best-effort helper: Windows can keep a background process from stealing
/// focus, in which case the error explains that the view was still switched.
pub fn focus_process_window(pid: u32) -> Result<(), String> {
    #[cfg(not(windows))]
    {
        let _ = pid;
        Err("bringing a Unity Editor window to the foreground is supported only on Windows".into())
    }
    #[cfg(windows)]
    {
        windows_impl::focus_process_window(pid)
    }
}

/// Wait for a player window owned by `pid`, inject the key/wait steps into that
/// focused window, then write `trigger_path` so the runtime helper captures.
/// This is intentionally blocking; callers should invoke it from a blocking
/// task while a separate task waits for the player process to exit.
pub fn inject_player_input(
    pid: u32,
    steps: &[PlayerInputStep],
    settle_ms: u64,
    trigger_path: &Path,
    ready_path: &Path,
    window_timeout_ms: u64,
) -> Result<(), String> {
    #[cfg(not(windows))]
    {
        let _ = (
            pid,
            steps,
            settle_ms,
            trigger_path,
            ready_path,
            window_timeout_ms,
        );
        Err("interactive player input injection is supported only on Windows".into())
    }
    #[cfg(windows)]
    {
        inject_player_input_windows(
            pid,
            steps,
            settle_ms,
            trigger_path,
            ready_path,
            window_timeout_ms,
        )
    }
}

#[cfg(windows)]
mod windows_impl {
    use super::{KeyAction, PlayerInputStep};
    use std::path::Path;
    use std::thread;
    use std::time::{Duration, Instant};

    use super::extended_key_flag;
    use windows_sys::Win32::Foundation::{HWND, LPARAM};
    use windows_sys::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP,
        SendInput, SetFocus,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, EnumWindows, GetForegroundWindow, GetWindowTextLengthW,
        GetWindowThreadProcessId, IsWindowVisible, SW_MINIMIZE, SW_RESTORE, SetForegroundWindow,
        ShowWindow,
    };

    struct WindowSearch {
        pid: u32,
        titled: Option<HWND>,
        visible: Option<HWND>,
    }

    unsafe extern "system" fn enum_window(hwnd: HWND, lparam: LPARAM) -> windows_sys::core::BOOL {
        let search = unsafe { &mut *(lparam as *mut WindowSearch) };
        if unsafe { IsWindowVisible(hwnd) } == 0 {
            return 1;
        }
        let mut window_pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, &mut window_pid) };
        if window_pid != search.pid {
            return 1;
        }
        if search.visible.is_none() {
            search.visible = Some(hwnd);
        }
        if search.titled.is_none() && unsafe { GetWindowTextLengthW(hwnd) } > 0 {
            search.titled = Some(hwnd);
            return 0;
        }
        1
    }

    fn find_window(pid: u32) -> Option<HWND> {
        let mut search = WindowSearch {
            pid,
            titled: None,
            visible: None,
        };
        unsafe {
            EnumWindows(
                Some(enum_window),
                (&mut search as *mut WindowSearch) as LPARAM,
            );
        }
        search.titled.or(search.visible)
    }

    fn focus_window(hwnd: HWND) -> Result<(), String> {
        unsafe {
            let foreground = GetForegroundWindow();
            let foreground_thread = if foreground.is_null() {
                0
            } else {
                GetWindowThreadProcessId(foreground, std::ptr::null_mut())
            };
            let current_thread = GetCurrentThreadId();
            let attached = foreground_thread != 0
                && foreground_thread != current_thread
                && AttachThreadInput(current_thread, foreground_thread, 1) != 0;
            ShowWindow(hwnd, SW_RESTORE);
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
            if attached {
                SetFocus(hwnd);
            }
            let deadline = Instant::now() + Duration::from_millis(500);
            let mut focused = false;
            while Instant::now() < deadline {
                if GetForegroundWindow() == hwnd {
                    focused = true;
                    break;
                }
                thread::sleep(Duration::from_millis(25));
                BringWindowToTop(hwnd);
                SetForegroundWindow(hwnd);
            }
            if attached {
                AttachThreadInput(current_thread, foreground_thread, 0);
            }
            if focused {
                return Ok(());
            }

            // Windows can refuse SetForegroundWindow for a background process
            // (the foreground lock). Minimizing and restoring the target is the
            // reliable activation path; it worked even when attach+SetForeground
            // was denied. Verify foreground again before any input is sent.
            ShowWindow(hwnd, SW_MINIMIZE);
            thread::sleep(Duration::from_millis(150));
            ShowWindow(hwnd, SW_RESTORE);
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
            let deadline = Instant::now() + Duration::from_secs(2);
            while Instant::now() < deadline {
                if GetForegroundWindow() == hwnd {
                    SetFocus(hwnd);
                    return Ok(());
                }
                thread::sleep(Duration::from_millis(25));
                BringWindowToTop(hwnd);
                SetForegroundWindow(hwnd);
            }
        }
        Err(
            "could not bring the player window to the foreground; interactive input requires an unlocked interactive desktop"
                .into(),
        )
    }

    pub(super) fn focus_process_window(pid: u32) -> Result<(), String> {
        let hwnd = find_window(pid).ok_or_else(|| {
            format!("no visible top-level window was found for Unity Editor process {pid}")
        })?;
        focus_window(hwnd).map_err(|error| error.replace("player window", "Unity Editor window"))
    }

    fn ensure_focused(hwnd: HWND) -> Result<(), String> {
        if unsafe { GetForegroundWindow() } == hwnd {
            return Ok(());
        }
        // A newly launched window can occasionally lose focus to a console or
        // other process during startup. Re-activate and verify before sending.
        focus_window(hwnd)?;
        if unsafe { GetForegroundWindow() } == hwnd {
            Ok(())
        } else {
            Err(
                "player window lost foreground focus; input was not sent to avoid typing into another window"
                    .into(),
            )
        }
    }

    fn send_key(virtual_key: u16, key_up: bool) -> Result<(), String> {
        let scan = unsafe {
            windows_sys::Win32::UI::Input::KeyboardAndMouse::MapVirtualKeyW(
                u32::from(virtual_key),
                0,
            )
        } as u16;
        let mut flags = 0;
        if key_up {
            flags |= KEYEVENTF_KEYUP;
        }
        if extended_key_flag(virtual_key) {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        let input = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: virtual_key,
                    wScan: scan,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let sent = unsafe { SendInput(1, &input, std::mem::size_of::<INPUT>() as i32) };
        if sent != 1 {
            return Err(format!(
                "SendInput failed for virtual key 0x{virtual_key:02x}: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(())
    }

    fn send_step(hwnd: HWND, step: &PlayerInputStep) -> Result<(), String> {
        match step {
            PlayerInputStep::Wait { ms } => {
                if *ms > 0 {
                    thread::sleep(Duration::from_millis(*ms));
                }
                Ok(())
            }
            PlayerInputStep::Key {
                virtual_key,
                action,
                hold_ms,
                ..
            } => {
                ensure_focused(hwnd)?;
                match action {
                    KeyAction::Press => {
                        send_key(*virtual_key, false)?;
                        if *hold_ms > 0 {
                            thread::sleep(Duration::from_millis(*hold_ms));
                        }
                        ensure_focused(hwnd)?;
                        send_key(*virtual_key, true)
                    }
                    KeyAction::Down => send_key(*virtual_key, false),
                    KeyAction::Up => send_key(*virtual_key, true),
                }
            }
        }
    }

    pub fn inject(
        pid: u32,
        steps: &[PlayerInputStep],
        settle_ms: u64,
        trigger_path: &Path,
        ready_path: &Path,
        window_timeout_ms: u64,
    ) -> Result<(), String> {
        let deadline = Instant::now() + Duration::from_millis(window_timeout_ms.max(1));
        let hwnd = loop {
            let ready = ready_path.is_file();
            if ready && let Some(hwnd) = find_window(pid) {
                break hwnd;
            }
            if Instant::now() >= deadline {
                if !ready {
                    return Err(format!(
                        "the player runtime helper did not signal readiness at {} within {window_timeout_ms} ms (rebuild the player with the current Mano Unity runtime helper)",
                        ready_path.display()
                    ));
                }
                return Err(format!(
                    "no visible player window was found for process {pid} within {window_timeout_ms} ms"
                ));
            }
            thread::sleep(Duration::from_millis(50));
        };
        // Let the player finish its initial frame/input setup before injecting.
        thread::sleep(Duration::from_millis(100));
        focus_window(hwnd)?;
        thread::sleep(Duration::from_millis(50));
        ensure_focused(hwnd)?;
        for step in steps {
            send_step(hwnd, step)?;
        }
        if settle_ms > 0 {
            thread::sleep(Duration::from_millis(settle_ms));
        }
        if let Some(parent) = trigger_path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent).map_err(|error| {
                format!(
                    "could not create capture-trigger directory {}: {error}",
                    parent.display()
                )
            })?;
        }
        std::fs::write(trigger_path, b"capture\n").map_err(|error| {
            format!(
                "could not write capture trigger {}: {error}",
                trigger_path.display()
            )
        })
    }
}

#[cfg(windows)]
fn inject_player_input_windows(
    pid: u32,
    steps: &[PlayerInputStep],
    settle_ms: u64,
    trigger_path: &Path,
    ready_path: &Path,
    window_timeout_ms: u64,
) -> Result<(), String> {
    windows_impl::inject(
        pid,
        steps,
        settle_ms,
        trigger_path,
        ready_path,
        window_timeout_ms,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_key_and_wait_steps() {
        let steps = parse_input_steps(Some(&json!([
            {"type": "key", "key": "space", "action": "press", "holdMs": 25},
            {"type": "wait", "ms": 200},
            {"type": "key", "key": "d", "action": "down"},
            {"type": "key", "key": "d", "action": "up"}
        ])))
        .expect("valid script");
        assert_eq!(
            steps,
            vec![
                PlayerInputStep::Key {
                    key: "SPACE".into(),
                    virtual_key: 0x20,
                    action: KeyAction::Press,
                    hold_ms: 25,
                },
                PlayerInputStep::Wait { ms: 200 },
                PlayerInputStep::Key {
                    key: "D".into(),
                    virtual_key: u16::from(b'D'),
                    action: KeyAction::Down,
                    hold_ms: DEFAULT_HOLD_MS,
                },
                PlayerInputStep::Key {
                    key: "D".into(),
                    virtual_key: u16::from(b'D'),
                    action: KeyAction::Up,
                    hold_ms: DEFAULT_HOLD_MS,
                },
            ]
        );
    }

    #[test]
    fn rejects_invalid_input_scripts() {
        assert!(parse_input_steps(Some(&json!("not-an-array"))).is_err());
        assert!(parse_input_steps(Some(&json!([{"type": "key"} ]))).is_err());
        assert!(parse_input_steps(Some(&json!([{"type": "key", "key": "NotAKey"}]))).is_err());
        assert!(
            parse_input_steps(Some(&json!([{"type": "key", "key": "A", "action": "tap"}])))
                .is_err()
        );
        assert!(parse_input_steps(Some(&json!([{"type": "wait", "ms": 10001}]))).is_err());
        assert!(parse_input_steps(Some(&json!([{"type": "other"}]))).is_err());
        let too_many: Vec<Value> = (0..=MAX_INPUT_STEPS)
            .map(|_| json!({"type": "wait", "ms": 0}))
            .collect();
        assert!(parse_input_steps(Some(&json!(too_many))).is_err());
    }

    #[test]
    fn marks_extended_keys_for_sendinput() {
        for key in [0x25, 0x26, 0x27, 0x28, 0xA3, 0xA5] {
            assert!(extended_key_flag(key), "expected extended key 0x{key:02x}");
        }
        for key in [0x20, 0x41, 0x30, 0x10, 0x11, 0x12, 0xA0, 0xA2, 0x70] {
            assert!(
                !extended_key_flag(key),
                "unexpected extended key 0x{key:02x}"
            );
        }
    }

    #[test]
    fn parses_settle_bounds_and_default() {
        assert_eq!(parse_settle_ms(None).unwrap(), DEFAULT_SETTLE_MS);
        assert_eq!(parse_settle_ms(Some(&json!(0))).unwrap(), 0);
        assert_eq!(parse_settle_ms(Some(&json!(10_000))).unwrap(), 10_000);
        assert!(parse_settle_ms(Some(&json!(10_001))).is_err());
        assert!(parse_settle_ms(Some(&json!(-1))).is_err());
    }
}
