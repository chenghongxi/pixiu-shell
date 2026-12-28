use super::{CommandResult, error};
use std::path::PathBuf;

async fn pick(
    dialog: impl FnOnce() -> Option<PathBuf> + Send + 'static,
) -> CommandResult<Option<PathBuf>> {
    tokio::task::spawn_blocking(dialog).await.map_err(error)
}

pub(super) async fn upload() -> CommandResult<Option<PathBuf>> {
    pick(|| {
        rfd::FileDialog::new()
            .set_title("上传文件到远程主机")
            .pick_file()
    })
    .await
}

pub(super) async fn log_directory() -> CommandResult<Option<PathBuf>> {
    pick(|| {
        rfd::FileDialog::new()
            .set_title("选择会话日志保存目录")
            .pick_folder()
    })
    .await
}

pub(super) async fn log_export() -> CommandResult<Option<PathBuf>> {
    pick(|| {
        rfd::FileDialog::new()
            .set_title("导出终端日志")
            .set_file_name(format!(
                "terminal-{}.txt",
                chrono::Local::now().format("%Y%m%d-%H%M%S")
            ))
            .add_filter("文本文件", &["txt"])
            .save_file()
    })
    .await
}

pub(super) async fn transfer_sources(directory: bool) -> CommandResult<Vec<PathBuf>> {
    tokio::task::spawn_blocking(move || {
        let dialog = rfd::FileDialog::new().set_title("上传到远程主机");
        if directory {
            dialog.pick_folders().unwrap_or_default()
        } else {
            dialog.pick_files().unwrap_or_default()
        }
    })
    .await
    .map_err(error)
}

pub(super) async fn transfer_destination() -> CommandResult<Option<PathBuf>> {
    pick(|| {
        rfd::FileDialog::new()
            .set_title("选择下载目录")
            .pick_folder()
    })
    .await
}

pub(super) async fn download(name: String) -> CommandResult<Option<PathBuf>> {
    pick(move || {
        rfd::FileDialog::new()
            .set_title("保存下载文件")
            .set_file_name(name)
            .save_file()
    })
    .await
}

pub(super) async fn openssh() -> CommandResult<Option<PathBuf>> {
    pick(|| {
        rfd::FileDialog::new()
            .set_title("导入 OpenSSH 配置")
            .pick_file()
    })
    .await
}

pub(super) async fn batch_preview() -> CommandResult<Option<PathBuf>> {
    pick(|| {
        rfd::FileDialog::new()
            .set_title("导入主机")
            .add_filter("主机配置", &["xlsx", "xls", "yaml", "yml"])
            .pick_file()
    })
    .await
}

pub(super) async fn template(format: &str) -> CommandResult<Option<PathBuf>> {
    let (name, filter, extension) = match format {
        "excel" => ("hosts-template.xlsx", "Excel", "xlsx"),
        "yaml" => ("hosts-template.yaml", "YAML", "yaml"),
        _ => return Err("不支持的模板格式".into()),
    };
    pick(move || {
        rfd::FileDialog::new()
            .set_title("保存主机导入模板")
            .set_file_name(name)
            .add_filter(filter, &[extension])
            .save_file()
    })
    .await
}

fn capture_filename(suggested: Option<String>) -> String {
    let name: String = suggested
        .unwrap_or_else(|| "capture.pcap".into())
        .chars()
        .map(|ch| {
            if ch.is_control() || "<>:\"/\\|?*".contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let name = name.trim_matches([' ', '.']);
    if name.is_empty() {
        "capture.pcap".into()
    } else if name.ends_with(".pcap") {
        name.into()
    } else {
        format!("{name}.pcap")
    }
}

pub(super) async fn capture(suggested: Option<String>) -> CommandResult<Option<PathBuf>> {
    let name = capture_filename(suggested);
    pick(move || {
        rfd::FileDialog::new()
            .set_title("导出抓包文件")
            .set_file_name(name)
            .add_filter("PCAP 抓包文件", &["pcap"])
            .save_file()
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_names_are_safe() {
        assert_eq!(capture_filename(None), "capture.pcap");
        assert_eq!(capture_filename(Some(" .. ".into())), "capture.pcap");
        assert_eq!(capture_filename(Some("a/b:c".into())), "a_b_c.pcap");
    }
}
