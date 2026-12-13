use serde::Serialize;

/// 版本信息由安装包本身提供（Tauri 的 `package_info`，来源是 `tauri.conf.json`
/// 的 `version`），不在前端或后端另存一份常量，避免与实际安装的包不一致。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppInfo {
    pub name: String,
    pub version: String,
    pub platform: String,
    pub arch: String,
}

/// 一次检查更新的结果。失败不走这里——失败由命令返回 Err，前端据此显示“检查失败并可重试”，
/// 绝不会被误当成“已是最新”。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub(crate) enum Outcome {
    /// 远端正式版比本地新。
    #[serde(rename_all = "camelCase")]
    Available {
        current: String,
        latest: String,
        published_at: Option<String>,
        notes: Option<String>,
        release_page: String,
        download: Option<Download>,
    },
    /// 与远端正式版一致。
    #[serde(rename_all = "camelCase")]
    Current { current: String, latest: String },
    /// 本地版本高于远端正式版（开发版、预发布或远端回滚过），不提示降级。
    #[serde(rename_all = "camelCase")]
    Ahead { current: String, latest: String },
    /// 远端最新发布是预发布（标签带 `-rc`/`-beta`，或发布者勾了“预发布”）。
    /// 不当作稳定版推送，但如实说明远端有什么，免得用户以为检查没生效。
    #[serde(rename_all = "camelCase")]
    Unstable {
        current: String,
        latest: String,
        release_page: String,
    },
    /// 官方还没有任何正式发布。
    #[serde(rename_all = "camelCase")]
    Empty {
        current: String,
        release_page: String,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Download {
    pub name: String,
    pub url: String,
    pub size: u64,
}
