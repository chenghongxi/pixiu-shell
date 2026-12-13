use crate::app::AppState;
use crate::{app::migration as migrate, features::settings as preferences};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tauri::{Listener, Manager};

fn show_main_window(window: &tauri::WebviewWindow) {
    if let Err(error) = window.show() {
        eprintln!("[pixiu-shell] 显示主窗口失败：{error}");
        return;
    }
    let _ = window.set_focus();
}

fn attach_startup(window: tauri::WebviewWindow) {
    let shown = Arc::new(AtomicBool::new(false));
    let ready = Arc::clone(&shown);
    let main = window.clone();
    window.once("pixiu:startup-ready", move |_| {
        if !ready.swap(true, Ordering::SeqCst) {
            show_main_window(&main);
        }
    });
    // The static startup screen remains usable if frontend loading fails.
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(15));
        if !shown.swap(true, Ordering::SeqCst) {
            eprintln!("[pixiu-shell] 首屏启动超时");
            show_main_window(&window);
        }
    });
}

/// 把窗口尺寸和位置收进当前显示器的可用工作区。
#[cfg(target_os = "windows")]
fn clamp_to_work_area(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let Some(monitor) = window.current_monitor()? else {
        return Ok(());
    };
    let work = monitor.work_area();
    let size = window.outer_size()?;
    let width = size.width.min(work.size.width);
    let height = size.height.min(work.size.height);
    if width < size.width || height < size.height {
        window.set_size(tauri::PhysicalSize::new(width, height))?;
    }
    let position = window.outer_position()?;
    let right = work.position.x + work.size.width as i32;
    let bottom = work.position.y + work.size.height as i32;
    let x = position
        .x
        .clamp(work.position.x, (right - width as i32).max(work.position.x));
    let y = position.y.clamp(
        work.position.y,
        (bottom - height as i32).max(work.position.y),
    );
    if x != position.x || y != position.y {
        window.set_position(tauri::PhysicalPosition::new(x, y))?;
    }
    Ok(())
}

/// Start the desktop application.
///
/// # Errors
/// Returns an error if application initialization or the native runtime fails.
pub fn run() -> std::result::Result<(), Box<dyn std::error::Error>> {
    // 应用内更新：只注册插件，不在这里做任何检查。下载与安装一律由“关于”页的用户操作触发。
    let builder = tauri::Builder::default().plugin(tauri_plugin_updater::Builder::new().build());
    #[cfg(target_os = "macos")]
    let builder = builder.menu(|app| {
        use tauri::menu::{Menu, PredefinedMenuItem as Item, Submenu};
        // Keep native editing shortcuts, but leave Cmd+W to the configurable tab action.
        Menu::with_items(
            app,
            &[
                &Submenu::with_items(
                    app,
                    "Pixiu Shell",
                    true,
                    &[
                        &Item::about(app, None, None)?,
                        &Item::separator(app)?,
                        &Item::hide(app, None)?,
                        &Item::hide_others(app, None)?,
                        &Item::show_all(app, None)?,
                        &Item::separator(app)?,
                        &Item::quit(app, None)?,
                    ],
                )?,
                &Submenu::with_items(
                    app,
                    "编辑",
                    true,
                    &[
                        &Item::undo(app, None)?,
                        &Item::redo(app, None)?,
                        &Item::separator(app)?,
                        &Item::cut(app, None)?,
                        &Item::copy(app, None)?,
                        &Item::paste(app, None)?,
                        &Item::select_all(app, None)?,
                    ],
                )?,
                &Submenu::with_items(
                    app,
                    "窗口",
                    true,
                    &[&Item::minimize(app, None)?, &Item::maximize(app, None)?],
                )?,
            ],
        )
    });
    let app = builder
        .setup(|app| {
            #[cfg(target_os = "windows")]
            if let Some(window) = app.get_webview_window("main") {
                window.set_decorations(false)?;
                // 高 DPI 缩放下配置里的默认高度会超过显示器工作区，窗口底边藏到
                // 任务栏后面，底部的分页条和状态栏就看不见了。
                clamp_to_work_area(&window)?;
            }
            let directory = app.path().app_data_dir()?;
            std::fs::create_dir_all(&directory)?;
            let database = directory.join("pixiu-shell.sqlite3");
            let known_hosts = directory.join("known_hosts");
            // Must run before the screen lock is constructed: a configured lock
            // whose hash is still under the legacy service can never be opened.
            if let Err(error) = migrate::run(&directory, &database, &known_hosts) {
                eprintln!("[pixiu-shell] 旧版本数据迁移未完成：{error}");
            }
            // 启动时校验一次偏好设置，非法数据要在这里暴露而不是等到界面加载。
            preferences::load(&database)?;
            app.manage(AppState::new(database, known_hosts)?);
            crate::ipc::attach_hostkey(app.handle().clone());
            if let Some(window) = app.get_webview_window("main") {
                attach_startup(window);
            }
            Ok(())
        })
        .invoke_handler(crate::ipc::handle)
        .build(tauri::generate_context!())
        .inspect_err(|error| {
            rfd::MessageDialog::new()
                .set_title("Pixiu Shell 启动失败")
                .set_description(error.to_string())
                .set_level(rfd::MessageLevel::Error)
                .show();
        })?;
    app.run(|handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            let state = handle.state::<AppState>();
            tauri::async_runtime::block_on(state.shutdown());
        }
    });
    Ok(())
}
