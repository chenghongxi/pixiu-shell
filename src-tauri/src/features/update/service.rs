use super::{
    model::{AppInfo, Download, Outcome},
    release::{self, Platform, Release},
    version::Version,
};
use anyhow::{Context, Result, anyhow, ensure};
use std::time::Duration;

/// 官方发布页。没有可匹配的安装包时把用户送到这里，由他自己挑产物。
pub(crate) const RELEASE_PAGE: &str = "https://github.com/chenghongxi/pixiu-shell/releases";
const LATEST_RELEASE: &str = "https://api.github.com/repos/chenghongxi/pixiu-shell/releases/latest";
const TRUSTED_PREFIX: &str = "https://github.com/chenghongxi/pixiu-shell/";
const TIMEOUT: Duration = Duration::from_secs(10);

pub(crate) fn app_info(name: &str, version: &str) -> AppInfo {
    AppInfo {
        name: name.to_string(),
        version: version.to_string(),
        platform: Platform::host().map_or("未知平台".to_string(), |it| it.label().to_string()),
        arch: release::Arch::host().map_or("未知架构".to_string(), |it| it.label().to_string()),
    }
}

/// 查询官方最新正式版本并与本地版本比较。
///
/// 只请求 `releases/latest`：GitHub 这个端点本身就会跳过草稿和预发布，首期按 issue 的
/// 约定只提示正式版。请求只带 UA（GitHub 强制要求），不附带任何主机、会话或凭据信息，
/// 也不使用任何 Token。
pub(crate) async fn check(current: &str) -> Result<Outcome> {
    match fetch_latest(current).await? {
        Some(release) => classify(current, &release),
        None => Ok(Outcome::Empty {
            current: current.to_string(),
            release_page: RELEASE_PAGE.to_string(),
        }),
    }
}

/// 把远端发布与本地版本对比成用户能看懂的状态。抽成纯函数，方便覆盖“高于 / 等于 / 低于”
/// 三种结果而不依赖网络。
fn classify(current: &str, release: &Release) -> Result<Outcome> {
    let current_version =
        Version::parse(current).with_context(|| format!("无法识别当前版本号 `{current}`"))?;
    if release.draft {
        // 草稿不该出现在 `/latest` 里；真出现了就当还没有正式发布。
        return Ok(Outcome::Empty {
            current: current.to_string(),
            release_page: RELEASE_PAGE.to_string(),
        });
    }
    let latest_version = Version::parse(&release.tag_name).map_err(|_| {
        anyhow!(
            "更新源返回的版本标签 `{}` 无法识别，暂时无法判断是否为新版本",
            release.tag_name
        )
    })?;
    let latest = latest_version.to_string();
    // 发布者勾了“预发布”，或者标签本身带 `-rc.1` 这类后缀：都不按正式版提示更新。
    if release.prerelease || latest_version.is_prerelease() {
        return Ok(Outcome::Unstable {
            current: current.to_string(),
            latest,
            release_page: RELEASE_PAGE.to_string(),
        });
    }
    if latest_version < current_version {
        return Ok(Outcome::Ahead {
            current: current.to_string(),
            latest,
        });
    }
    if latest_version == current_version {
        return Ok(Outcome::Current {
            current: current.to_string(),
            latest,
        });
    }
    let download = Platform::host().and_then(|platform| {
        let asset = release::pick_installer(&release.assets, platform, release::Arch::host())?;
        // 下载地址必须仍指向本项目仓库，否则宁可不给入口。
        is_trusted(&asset.browser_download_url).then(|| Download {
            name: asset.name.clone(),
            url: asset.browser_download_url.clone(),
            size: asset.size,
        })
    });
    Ok(Outcome::Available {
        current: current.to_string(),
        latest,
        published_at: release.published_at.clone(),
        notes: release
            .body
            .as_deref()
            .map(str::trim)
            .filter(|notes| !notes.is_empty())
            .map(str::to_string),
        release_page: release
            .html_url
            .as_deref()
            .filter(|url| is_trusted(url))
            .unwrap_or(RELEASE_PAGE)
            .to_string(),
        download,
    })
}

async fn fetch_latest(current: &str) -> Result<Option<Release>> {
    let client = reqwest::Client::builder()
        .timeout(TIMEOUT)
        // GitHub 要求每个请求带 UA；只写客户端名和版本，不带任何用户标识。
        .user_agent(format!("PixiuShell/{current}"))
        .build()
        .context("无法初始化更新检查客户端")?;
    let response = client
        .get(LATEST_RELEASE)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                anyhow!(
                    "检查更新超时（{timeout} 秒无响应），请确认网络后重试",
                    timeout = TIMEOUT.as_secs()
                )
            } else if error.is_connect() {
                anyhow!("无法连接更新服务器，请检查网络或代理设置后重试")
            } else {
                anyhow!("检查更新失败：{error}")
            }
        })?;
    let status = response.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        // 仓库还没有任何正式发布；这是正常的空状态，不是错误。
        return Ok(None);
    }
    if !status.is_success() {
        let limited = response
            .headers()
            .get("x-ratelimit-remaining")
            .and_then(|value| value.to_str().ok())
            == Some("0");
        return Err(status_failure(status, limited));
    }
    let body = response
        .bytes()
        .await
        .context("读取更新信息失败（网络中断）")?;
    let release = serde_json::from_slice::<Release>(&body)
        .map_err(|_| anyhow!("更新信息格式异常，无法判断是否有新版本"))?;
    ensure!(
        !release.tag_name.trim().is_empty(),
        "更新信息缺少版本标签，无法判断是否有新版本"
    );
    Ok(Some(release))
}

/// 把 HTTP 失败映射成能指导用户下一步的提示，避免“接口报错”这类无用文案。
fn status_failure(status: reqwest::StatusCode, rate_limited: bool) -> anyhow::Error {
    if rate_limited {
        anyhow!("更新服务访问次数已用尽（GitHub 限流），请稍后再试")
    } else if status == reqwest::StatusCode::FORBIDDEN
        || status == reqwest::StatusCode::TOO_MANY_REQUESTS
    {
        anyhow!(
            "更新服务拒绝了本次查询（HTTP {}），请稍后重试",
            status.as_u16()
        )
    } else {
        anyhow!(
            "更新服务返回异常状态（HTTP {}），请稍后重试",
            status.as_u16()
        )
    }
}

/// 只允许打开本项目在 GitHub 上的地址，避免把任意 URL 交给系统浏览器。
pub(crate) fn open_release(url: &str) -> Result<()> {
    ensure!(is_trusted(url), "只允许打开官方发布页或官方下载地址");
    crate::infra::browser::open(url)
}

fn is_trusted(url: &str) -> bool {
    url.starts_with(TRUSTED_PREFIX) && !url[TRUSTED_PREFIX.len()..].starts_with('/')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_official_links_are_trusted() {
        assert!(is_trusted(RELEASE_PAGE));
        assert!(is_trusted(
            "https://github.com/chenghongxi/pixiu-shell/releases/download/v0.9.29/Pixiu.exe"
        ));
        for rejected in [
            "http://github.com/chenghongxi/pixiu-shell/releases",
            "https://github.com/chenghongxi/pixiu-shell-evil/releases",
            "https://github.com/other/pixiu-shell/releases",
            "https://evil.example.com/chenghongxi/pixiu-shell/releases",
            "javascript:alert(1)",
            "file:///etc/passwd",
        ] {
            assert!(!is_trusted(rejected), "{rejected} 不应被信任");
        }
        assert!(open_release("javascript:alert(1)").is_err());
    }

    #[test]
    fn app_info_reports_the_installed_version() {
        let info = app_info("Pixiu Shell", "0.9.28");
        assert_eq!(info.version, "0.9.28");
        assert_eq!(info.name, "Pixiu Shell");
    }

    fn release(tag: &str) -> Release {
        // 三平台各给一个产物，测试在哪个平台上跑都能命中。
        let asset = |name: &str| release::Asset {
            name: name.to_string(),
            browser_download_url: format!(
                "https://github.com/chenghongxi/pixiu-shell/releases/download/{tag}/{name}"
            ),
            size: 1024,
        };
        Release {
            tag_name: tag.to_string(),
            body: Some("## 更新内容\n- 修复若干问题\n".to_string()),
            published_at: Some("2026-12-13T11:16:11Z".to_string()),
            draft: false,
            prerelease: false,
            html_url: Some(format!(
                "https://github.com/chenghongxi/pixiu-shell/releases/tag/{tag}"
            )),
            assets: vec![
                asset("Pixiu Shell_x64-setup.exe"),
                asset("Pixiu Shell_aarch64.dmg"),
                asset("Pixiu Shell_amd64.AppImage"),
            ],
        }
    }

    #[test]
    fn reports_newer_equal_and_older_remote_versions() {
        let newer = classify("0.9.28", &release("v0.9.29")).unwrap();
        assert!(matches!(newer, Outcome::Available { .. }));
        if let Outcome::Available {
            latest,
            download,
            notes,
            published_at,
            release_page,
            ..
        } = newer
        {
            assert_eq!(latest, "0.9.29");
            assert!(download.is_some(), "当前平台应当能匹配到安装包");
            assert_eq!(published_at.as_deref(), Some("2026-12-13T11:16:11Z"));
            assert!(notes.unwrap().contains("更新内容"));
            assert!(is_trusted(&release_page));
        }
        assert!(matches!(
            classify("0.9.28", &release("v0.9.28")).unwrap(),
            Outcome::Current { .. }
        ));
        // 本地比远端新：不提示降级。
        assert!(matches!(
            classify("0.9.30", &release("v0.9.29")).unwrap(),
            Outcome::Ahead { .. }
        ));
        // 跨位数：0.9.10 比 0.9.9 新，不能被当成字符串比较。
        assert!(matches!(
            classify("0.9.9", &release("v0.9.10")).unwrap(),
            Outcome::Available { .. }
        ));
    }

    #[test]
    fn prerelease_and_draft_releases_are_not_offered() {
        let mut prerelease = release("v0.9.29-beta.1");
        prerelease.prerelease = true;
        assert!(matches!(
            classify("0.9.28", &prerelease).unwrap(),
            Outcome::Unstable { .. }
        ));
        // 发布者忘了勾“预发布”，但标签本身带后缀：同样不当正式版。
        let mislabelled = release("v0.9.29-rc.1");
        assert!(matches!(
            classify("0.9.28", &mislabelled).unwrap(),
            Outcome::Unstable { .. }
        ));
        let mut draft = release("v0.9.29");
        draft.draft = true;
        assert!(matches!(
            classify("0.9.28", &draft).unwrap(),
            Outcome::Empty { .. }
        ));
    }

    #[test]
    fn unrecognizable_tags_fail_instead_of_reporting_uptodate() {
        let error = classify("0.9.28", &release("release-2026-12-13")).unwrap_err();
        assert!(error.to_string().contains("无法识别"), "{error}");
    }

    #[test]
    fn unmatched_or_untrusted_assets_leave_no_download_link() {
        let mut unreleased = release("v0.9.29");
        unreleased.assets.clear();
        let outcome = classify("0.9.28", &unreleased).unwrap();
        assert!(matches!(outcome, Outcome::Available { download: None, .. }));

        // 产物地址不在本项目下时，即使能匹配平台也不给下载入口。
        let mut spoofed = release("v0.9.29");
        for asset in &mut spoofed.assets {
            asset.browser_download_url = asset
                .browser_download_url
                .replace("github.com/chenghongxi", "github.com/attacker");
        }
        assert!(matches!(
            classify("0.9.28", &spoofed).unwrap(),
            Outcome::Available { download: None, .. }
        ));
    }

    #[test]
    fn http_failures_explain_themselves() {
        let text = |error: anyhow::Error| error.to_string();
        assert!(
            text(status_failure(reqwest::StatusCode::FORBIDDEN, true)).contains("限流"),
            "限流要说清楚是访问次数用尽"
        );
        assert!(
            text(status_failure(reqwest::StatusCode::FORBIDDEN, false)).contains("403"),
            "普通 403 要带上状态码"
        );
        assert!(
            text(status_failure(
                reqwest::StatusCode::INTERNAL_SERVER_ERROR,
                false
            ))
            .contains("500"),
            "5xx 要带上状态码"
        );
    }
}
