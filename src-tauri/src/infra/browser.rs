use anyhow::{Result, anyhow};

/// 用系统默认浏览器打开 `url`。
///
/// 调用方负责校验 URL（本项目只允许官方发布页与官方下载地址）；这里只保证
/// 把 URL 当作**单个参数**交给操作系统，不经过 shell，因此不存在命令拼接问题。
#[cfg(windows)]
pub(crate) fn open(url: &str) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;

    const SW_SHOWNORMAL: i32 = 1;

    // ShellExecuteW 是把它交给默认浏览器处理 URL 的官方入口，比 `cmd /c start`
    // 少一层命令行解析；shell32 由系统自带，不需要额外依赖。
    #[link(name = "shell32")]
    unsafe extern "system" {
        fn ShellExecuteW(
            window: isize,
            operation: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show: i32,
        ) -> isize;
    }

    fn wide(value: &str) -> Vec<u16> {
        std::ffi::OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let operation = wide("open");
    let target = wide(url);
    let status = unsafe {
        ShellExecuteW(
            0,
            operation.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    // 返回值 > 32 表示成功，其余是 ShellExecute 的错误码。
    if status as usize > 32 {
        Ok(())
    } else {
        Err(anyhow!("无法启动系统浏览器（错误码 {status}）"))
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn open(url: &str) -> Result<()> {
    launch("open", url)
}

#[cfg(all(unix, not(target_os = "macos")))]
pub(crate) fn open(url: &str) -> Result<()> {
    launch("xdg-open", url)
}

#[cfg(unix)]
fn launch(command: &str, url: &str) -> Result<()> {
    use anyhow::Context;
    let mut child = std::process::Command::new(command)
        .arg(url)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .with_context(|| format!("无法启动 {command}"))?;
    // 回收子进程，避免留下僵尸；不等待退出，打开浏览器不应该阻塞 UI 线程。
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}
