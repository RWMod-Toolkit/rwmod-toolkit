//! 完整发行包通过 Node 宿主加载扩展和 MCP SDK，静态项目命令直接使用 Rust。
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

fn node() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("RWMOD_NODE").map(PathBuf::from) {
        return (path.is_absolute() && path.is_file()).then_some(path);
    }
    std::env::split_paths(&std::env::var_os("PATH")?)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(if cfg!(windows) { "node.exe" } else { "node" }))
        .find(|path| path.is_file())
}

pub fn dispatch(args: &[String]) -> Option<ExitCode> {
    let exe = std::env::current_exe().ok()?;
    let bin = exe.parent()?;
    if !bin.ends_with("bin") {
        return None;
    }
    let root = bin.parent()?;
    let mut entry = root.join("rwmod.mjs");
    if !entry.is_file() {
        return None;
    }
    let mut words = args.iter().map(String::as_str).filter(|s| *s != "--json");
    let cmd = words.next();
    let sub = words.next();
    let help = args.iter().any(|s| s == "--help" || s == "-h");
    let native = matches!(
        (cmd, sub),
        (Some("pack"), _) |
        (Some("project"), Some("diagnose" | "refs" | "assets" | "effective" | "impact" | "diff"))
    );
    if !help && native {
        return None;
    }
    let node = node()?;
    if root.join("Cargo.toml").is_file() && root.join(".local/dev-entry.mjs").is_file() {
        entry = root.join(".local/dev-entry.mjs");
    }
    Some(run(&node, &entry, args))
}

fn run(node: &Path, entry: &Path, args: &[String]) -> ExitCode {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
        // Command 会复制标准句柄。原始管道不能再传给常驻模拟器，否则调用者一直等不到 EOF。
        for handle in [std::io::stdin().as_raw_handle(), std::io::stdout().as_raw_handle(), std::io::stderr().as_raw_handle()] {
            if !handle.is_null() && handle as isize != -1 {
                // 安全性：只修改本进程标准句柄的继承标记，不取得所有权。
                if unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) } == 0 {
                    eprintln!("无法取消标准句柄继承：{}", std::io::Error::last_os_error());
                }
            }
        }
    }
    let mut command = Command::new(node);
    command.arg(entry).args(args);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        eprintln!("启动扩展宿主失败：{}", command.exec());
        ExitCode::FAILURE
    }
    #[cfg(not(unix))]
    match command.status() {
        Ok(status) => ExitCode::from(status.code().unwrap_or(1) as u8),
        Err(e) => {
            eprintln!("启动扩展宿主失败：{e}");
            ExitCode::FAILURE
        }
    }
}
