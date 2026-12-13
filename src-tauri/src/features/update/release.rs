use serde::Deserialize;

/// `GET /repos/{owner}/{repo}/releases/latest` 返回的发布对象，只保留用得到的字段。
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct Release {
    #[serde(default)]
    pub tag_name: String,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    pub html_url: Option<String>,
    #[serde(default)]
    pub assets: Vec<Asset>,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct Asset {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub browser_download_url: String,
    #[serde(default)]
    pub size: u64,
}

/// 安装包所在的平台。`unknown` 时不给下载入口，只打开发布页。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Platform {
    Windows,
    Macos,
    Linux,
}

impl Platform {
    pub(crate) fn host() -> Option<Self> {
        match std::env::consts::OS {
            "windows" => Some(Self::Windows),
            "macos" => Some(Self::Macos),
            "linux" => Some(Self::Linux),
            _ => None,
        }
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Windows => "Windows",
            Self::Macos => "macOS",
            Self::Linux => "Linux",
        }
    }
}

/// CPU 架构。只区分发布产物里真实会出现的两种。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Arch {
    X64,
    Arm64,
}

impl Arch {
    pub(crate) fn host() -> Option<Self> {
        match std::env::consts::ARCH {
            "x86_64" => Some(Self::X64),
            "aarch64" => Some(Self::Arm64),
            _ => None,
        }
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::X64 => "x64",
            Self::Arm64 => "arm64",
        }
    }
}

/// 从发布产物里挑一个当前系统能直接安装的包。
///
/// 只认各平台真正可手动安装的扩展名；`.sig`、`.zip`、`.tar.gz` 这类是自动更新
/// 用的增量产物，给用户下载会装不上。架构对不上的一律不返回——宁可让用户去发布页
/// 自己挑，也不能把不兼容的安装包推给他。
pub(crate) fn pick_installer(
    assets: &[Asset],
    platform: Platform,
    arch: Option<Arch>,
) -> Option<&Asset> {
    let mut candidates = assets
        .iter()
        .filter_map(|asset| {
            let rank = installer_rank(&asset.name, platform)?;
            let arch_tag = arch_tag(&asset.name);
            let arch_rank = match (arch_tag, arch) {
                (ArchTag::Exact(tag), Some(host)) if tag == host => 0,
                (ArchTag::Universal, _) => 1,
                // 完全没写架构的产物：只有它是唯一候选时才敢用，见下方歧义判断。
                (ArchTag::Unspecified, _) => 2,
                // 架构明确不符，或本机架构未知（32 位 / 其它架构）时不下发链接。
                _ => return None,
            };
            Some((rank, arch_rank, asset))
        })
        .collect::<Vec<_>>();
    candidates.sort_by_key(|(rank, arch_rank, _)| (*rank, *arch_rank));
    let (rank, arch_rank, asset) = *candidates.first()?;
    if arch_rank == 2
        && candidates
            .iter()
            .filter(|(other_rank, other_arch, _)| *other_rank == rank && *other_arch == 2)
            .count()
            > 1
    {
        // 同一类产物有多个且都没写架构：分不清哪个是本机架构，退回发布页。
        return None;
    }
    Some(asset)
}

/// 同一平台内安装方式的优先级，数字越小越优先。
fn installer_rank(name: &str, platform: Platform) -> Option<u8> {
    let name = name.to_ascii_lowercase();
    if [
        ".sig", ".sha256", ".sha512", ".txt", ".json", ".zip", ".tar.gz",
    ]
    .iter()
    .any(|suffix| name.ends_with(suffix))
    {
        return None;
    }
    match platform {
        // Tauri 的 NSIS 产物带 `-setup` 后缀，优先于裸 exe 与 msi（msi 需要额外权限）。
        Platform::Windows if name.ends_with("-setup.exe") => Some(0),
        Platform::Windows if name.ends_with(".exe") => Some(1),
        Platform::Windows if name.ends_with(".msi") => Some(2),
        Platform::Macos if name.ends_with(".dmg") => Some(0),
        Platform::Linux if name.ends_with(".appimage") => Some(0),
        Platform::Linux if name.ends_with(".deb") => Some(1),
        Platform::Linux if name.ends_with(".rpm") => Some(2),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ArchTag {
    Exact(Arch),
    Universal,
    Unspecified,
    /// 产物明确标了本项目不发布的架构（32 位 x86/arm 等）。
    Unsupported,
}

fn arch_tag(name: &str) -> ArchTag {
    let name = name.to_ascii_lowercase();
    // 先判 arm：`aarch64` / `arm64` 都自带 `64`，不能先匹配 x64 的宽松写法。
    if ["aarch64", "arm64", "armv8"]
        .iter()
        .any(|tag| name.contains(tag))
    {
        return ArchTag::Exact(Arch::Arm64);
    }
    if ["x86_64", "x86-64", "amd64", "x64"]
        .iter()
        .any(|tag| name.contains(tag))
    {
        return ArchTag::Exact(Arch::X64);
    }
    // 明确写了其它架构时必须单独标出来，否则会被当成“没写架构”的通用包下发出去。
    if [
        "i686", "i386", "i586", "armv7", "armhf", "armel", "ppc64le", "s390x", "riscv64",
    ]
    .iter()
    .any(|tag| name.contains(tag))
    {
        return ArchTag::Unsupported;
    }
    if name.contains("universal") {
        return ArchTag::Universal;
    }
    ArchTag::Unspecified
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asset(name: &str) -> Asset {
        Asset {
            name: name.to_string(),
            browser_download_url: format!(
                "https://github.com/chenghongxi/pixiu-shell/releases/download/v0.9.29/{name}"
            ),
            size: 1,
        }
    }

    #[test]
    fn picks_the_native_windows_installer() {
        let assets = vec![
            asset("Pixiu Shell_0.9.29_x64-setup.exe.sig"),
            asset("Pixiu Shell_0.9.29_x64_en-US.msi.zip"),
            asset("Pixiu Shell_0.9.29_x64_en-US.msi"),
            asset("Pixiu Shell_0.9.29_x64-setup.exe"),
            asset("Pixiu Shell_0.9.29_arm64-setup.exe"),
        ];
        let picked = pick_installer(&assets, Platform::Windows, Some(Arch::X64)).unwrap();
        assert_eq!(picked.name, "Pixiu Shell_0.9.29_x64-setup.exe");
        let picked = pick_installer(&assets, Platform::Windows, Some(Arch::Arm64)).unwrap();
        assert_eq!(picked.name, "Pixiu Shell_0.9.29_arm64-setup.exe");
    }

    #[test]
    fn picks_the_matching_macos_disk_image() {
        let assets = vec![
            asset("Pixiu Shell_0.9.29_aarch64.dmg"),
            asset("Pixiu Shell_0.9.29_x64.dmg"),
            asset("Pixiu Shell.app.tar.gz"),
            asset("Pixiu Shell_0.9.29_aarch64.dmg.sig"),
        ];
        let picked = pick_installer(&assets, Platform::Macos, Some(Arch::Arm64)).unwrap();
        assert_eq!(picked.name, "Pixiu Shell_0.9.29_aarch64.dmg");
        let picked = pick_installer(&assets, Platform::Macos, Some(Arch::X64)).unwrap();
        assert_eq!(picked.name, "Pixiu Shell_0.9.29_x64.dmg");
    }

    #[test]
    fn prefers_appimage_over_deb_on_linux() {
        let assets = vec![
            asset("Pixiu Shell_0.9.29_amd64.deb"),
            asset("Pixiu Shell_0.9.29_amd64.AppImage"),
            asset("Pixiu Shell_0.9.29_amd64.AppImage.tar.gz"),
        ];
        let picked = pick_installer(&assets, Platform::Linux, Some(Arch::X64)).unwrap();
        assert_eq!(picked.name, "Pixiu Shell_0.9.29_amd64.AppImage");
    }

    #[test]
    fn never_offers_an_installer_for_another_architecture() {
        let assets = vec![asset("Pixiu Shell_0.9.29_arm64-setup.exe")];
        assert!(pick_installer(&assets, Platform::Windows, Some(Arch::X64)).is_none());
        // 本机架构未知时同样不下发链接。
        assert!(pick_installer(&assets, Platform::Windows, None).is_none());
        let assets = vec![asset("Pixiu Shell_0.9.29_i686.deb")];
        assert!(pick_installer(&assets, Platform::Linux, Some(Arch::X64)).is_none());
    }

    #[test]
    fn keeps_the_only_untagged_installer_but_rejects_ambiguous_ones() {
        let single = vec![asset("Pixiu Shell-0.9.29.dmg")];
        assert!(pick_installer(&single, Platform::Macos, Some(Arch::X64)).is_some());
        let ambiguous = vec![
            asset("Pixiu Shell-intel.dmg"),
            asset("Pixiu Shell-silicon.dmg"),
        ];
        assert!(pick_installer(&ambiguous, Platform::Macos, Some(Arch::X64)).is_none());
    }

    #[test]
    fn ignores_assets_of_other_platforms_and_updater_artifacts() {
        let assets = vec![
            asset("Pixiu Shell_0.9.29_x64-setup.exe"),
            asset("Pixiu Shell_0.9.29_x64.dmg"),
            asset("Pixiu Shell_0.9.29_amd64.AppImage"),
            asset("latest.json"),
        ];
        assert!(pick_installer(&assets, Platform::Windows, Some(Arch::X64)).is_some());
        assert!(pick_installer(&assets, Platform::Macos, Some(Arch::X64)).is_some());
        assert!(pick_installer(&assets, Platform::Linux, Some(Arch::X64)).is_some());
        assert!(pick_installer(&assets[..1], Platform::Macos, Some(Arch::X64)).is_none());
    }
}
