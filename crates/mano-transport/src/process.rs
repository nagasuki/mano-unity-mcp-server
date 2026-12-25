//! Long-lived child process launch that does not leak the caller's stdio pipe
//! handles. Windows' `CreateProcessW` defaults to inheriting every inheritable
//! handle, so a GUI Editor launched through `std::process::Command` can keep a
//! caller's stdout pipe open until the Editor exits. MCP servers and captured
//! CLI output must return immediately, so this helper uses an explicit
//! non-inheriting launch.

use std::ffi::OsString;
use std::io;
use std::path::Path;

/// Launch `program` with `args` detached from the caller's stdio pipeline and
/// return the new process id. The child is not waited for or killed when this
/// function's caller exits.
pub fn spawn_detached_process(program: &Path, args: &[OsString]) -> io::Result<u32> {
    #[cfg(windows)]
    {
        windows::spawn(program, args)
    }
    #[cfg(not(windows))]
    {
        use std::process::{Command, Stdio};
        let mut command = Command::new(program);
        command.args(args);
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let child = command.spawn()?;
        Ok(child.id())
    }
}

/// Quote one Windows command-line argument using the rules `CommandLineToArgvW`
/// and the C runtime use. Public to the crate for focused tests.
pub(crate) fn windows_quote_argument(value: &std::ffi::OsStr) -> String {
    let text = value.to_string_lossy().into_owned();
    if !text.is_empty() && !text.contains([' ', '\t', '"']) {
        return text;
    }
    let mut quoted = String::with_capacity(text.len() + 2);
    quoted.push('"');
    let mut backslashes = 0usize;
    for character in text.chars() {
        match character {
            '\\' => backslashes += 1,
            '"' => {
                for _ in 0..(backslashes * 2 + 1) {
                    quoted.push('\\');
                }
                quoted.push('"');
                backslashes = 0;
            }
            other => {
                for _ in 0..backslashes {
                    quoted.push('\\');
                }
                backslashes = 0;
                quoted.push(other);
            }
        }
    }
    for _ in 0..(backslashes * 2) {
        quoted.push('\\');
    }
    quoted.push('"');
    quoted
}

#[cfg(windows)]
mod windows {
    use std::ffi::OsString;
    use std::io;
    use std::mem::size_of;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr::null;

    use windows_sys::Win32::Foundation::{CloseHandle, FALSE};
    use windows_sys::Win32::System::Threading::{
        CREATE_NEW_PROCESS_GROUP, CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW,
    };

    pub(super) fn spawn(program: &Path, args: &[OsString]) -> io::Result<u32> {
        let application: Vec<u16> = program
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut command_line: Vec<u16> = Vec::new();
        push_quoted(
            &mut command_line,
            &super::windows_quote_argument(program.as_os_str()),
        );
        for argument in args {
            command_line.push(b' ' as u16);
            push_quoted(
                &mut command_line,
                &super::windows_quote_argument(argument.as_os_str()),
            );
        }
        command_line.push(0);

        let startup = STARTUPINFOW {
            cb: size_of::<STARTUPINFOW>() as u32,
            ..unsafe { std::mem::zeroed() }
        };
        let mut process_info: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        // bInheritHandles=FALSE is the important part: the Editor must not keep
        // the caller's stdout/stderr pipes open after the CLI or MCP server
        // finishes its response.
        let created = unsafe {
            CreateProcessW(
                application.as_ptr(),
                command_line.as_mut_ptr(),
                null(),
                null(),
                FALSE,
                CREATE_NEW_PROCESS_GROUP,
                null(),
                null(),
                &startup,
                &mut process_info,
            )
        };
        if created == 0 {
            return Err(io::Error::last_os_error());
        }
        let pid = process_info.dwProcessId;
        unsafe {
            CloseHandle(process_info.hThread);
            CloseHandle(process_info.hProcess);
        }
        Ok(pid)
    }

    fn push_quoted(out: &mut Vec<u16>, quoted: &str) {
        out.extend(quoted.encode_utf16());
    }
}

#[cfg(test)]
mod tests {
    use super::windows_quote_argument;
    use std::ffi::OsStr;

    #[test]
    fn quotes_paths_with_spaces_and_trailing_backslashes() {
        assert_eq!(
            windows_quote_argument(OsStr::new(r"D:\My Game\Library")),
            r#""D:\My Game\Library""#
        );
        assert_eq!(
            windows_quote_argument(OsStr::new(r"D:\My Game\")),
            r#""D:\My Game\\""#
        );
        assert_eq!(windows_quote_argument(OsStr::new("")), r#""""#);
        assert_eq!(
            windows_quote_argument(OsStr::new(r#"-logFile=a"b"#)),
            r#""-logFile=a\"b""#
        );
        assert_eq!(
            windows_quote_argument(OsStr::new("-projectPath")),
            "-projectPath"
        );
    }
}
