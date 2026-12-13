use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use tauri::Emitter;
use tauri_plugin_updater::UpdaterExt;

use crate::features::update;
use crate::ipc::{CommandResult, error};

/// 与前端 `src/lib/update.ts` 的 `onUpdateProgress` 约定的进度事件名。
const PROGRESS_EVENT: &str = "update-progress";

/// 安装闸门：下载一旦开始，重复点击直接被拒，不会并行下载两份包把带宽和临时文件打满。
static INSTALLING: AtomicBool = AtomicBool::new(false);

/// 当前安装包信息。版本号取自 Tauri 的 `package_info`（来源 `tauri.conf.json`），
/// 与实际安装的包一致，不另外维护常量。
#[tauri::command]
pub(crate) async fn app_info(app: tauri::AppHandle) -> CommandResult<update::AppInfo> {
    let package = app.package_info();
    Ok(update::app_info(
        &package.name,
        &package.version.to_string(),
    ))
}

#[tauri::command]
pub(crate) async fn update_check(app: tauri::AppHandle) -> CommandResult<update::Outcome> {
    let current = app.package_info().version.to_string();
    update::check(&current).await.map_err(error)
}

/// 用系统浏览器打开官方发布页或官方下载地址。
#[tauri::command]
pub(crate) fn update_open(url: String) -> CommandResult<()> {
    update::open_release(&url).map_err(error)
}

/// 下载并安装更新，装完由安装器重启应用。
///
/// `update_check` 用 GitHub 的 release 接口判断“有没有新版本”，这个命令用 `latest.json`
/// 取真正可安装的包：两者来源不同，前者只负责展示，后者才决定装什么、装到哪。
/// 官方还没为本平台发布带签名的更新包时返回可读的错误，前端引导用户去打开发布页。
#[tauri::command]
pub(crate) async fn update_install(app: tauri::AppHandle) -> CommandResult<()> {
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return Err("已经在下载并安装更新，请等待当前过程完成".to_string());
    }
    match install(&app).await {
        Ok(()) => Ok(()),
        Err(message) => {
            INSTALLING.store(false, Ordering::SeqCst);
            Err(message)
        }
    }
}

async fn install(app: &tauri::AppHandle) -> CommandResult<()> {
    let updater = app.updater().map_err(explain)?;
    let update = updater.check().await.map_err(explain)?;
    let Some(update) = update else {
        return Err("官方还没有发布比当前更新的正式版，建议重新点一次「检查更新」".to_string());
    };
    // 先发一帧 0%，进度条立刻出现，不用等第一块数据到达。
    emit_progress(app, "downloading", 0, None);
    let downloaded = AtomicU64::new(0);
    update
        .download_and_install(
            |chunk, total| {
                let done = downloaded.fetch_add(chunk as u64, Ordering::Relaxed) + chunk as u64;
                emit_progress(app, "downloading", done, total);
            },
            || emit_progress(app, "installing", 0, None),
        )
        .await
        .map_err(explain)?;
    // Windows 上安装器已经接管、装完自己重启，走不到这里；macOS / Linux 得显式重开。
    app.restart();
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProgress {
    phase: &'static str,
    downloaded: u64,
    total: Option<u64>,
}

fn emit_progress(
    app: &tauri::AppHandle,
    phase: &'static str,
    downloaded: u64,
    total: Option<u64>,
) {
    let _ = app.emit(
        PROGRESS_EVENT,
        UpdateProgress {
            phase,
            downloaded,
            total,
        },
    );
}

/// 插件的错误是英文的传输层描述。已知的几类换成“下一步该做什么”，其余保留原文。
fn explain(failure: tauri_plugin_updater::Error) -> String {
    use tauri_plugin_updater::Error;
    match failure {
        Error::ReleaseNotFound => {
            "官方还没有为当前平台发布可自动安装的更新包，请改用「打开发布页面」手动下载".to_string()
        }
        Error::TargetNotFound(target) => format!(
            "最新版本里没有 {target} 的安装包，请改用「打开发布页面」手动下载"
        ),
        Error::TargetsNotFound(targets) => format!(
            "最新版本里没有 {} 的安装包，请改用「打开发布页面」手动下载",
            targets.join("、")
        ),
        Error::Network(_) | Error::Reqwest(_) => {
            format!("下载更新包时网络中断，请稍后重试：{failure}")
        }
        Error::Minisign(_) | Error::Base64(_) | Error::SignatureUtf8(_) => {
            format!("更新包签名校验未通过，已中止安装：{failure}")
        }
        other => other.to_string(),
    }
}
