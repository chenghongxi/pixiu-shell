use anyhow::{Result, anyhow, ensure};
use std::cmp::Ordering;
use std::fmt;

/// 一个可比较的版本号，来源可能是安装包版本（`0.9.28`）或发布标签（`v0.9.29`）。
///
/// 只覆盖本项目会遇到的写法：可选 `v` 前缀、1~3 段数字、可选的 `-预发布` 和
/// `+构建元数据`。构建元数据按语义化版本规范忽略，预发布标识参与比较。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Version {
    core: [u64; 3],
    /// `None` 表示正式版本；同级正式版本高于任何预发布。
    prerelease: Option<Vec<String>>,
}

impl Version {
    pub(crate) fn parse(raw: &str) -> Result<Self> {
        let text = raw.trim();
        // 发布标签习惯带 `v`，安装包版本不带；两者必须能互相比。
        let text = text
            .strip_prefix('v')
            .or_else(|| text.strip_prefix('V'))
            .unwrap_or(text);
        let text = text.split('+').next().unwrap_or(text);
        let (core, prerelease) = match text.split_once('-') {
            Some((core, pre)) => (core, Some(pre)),
            None => (text, None),
        };
        let numbers = core
            .split('.')
            .map(|part| {
                ensure!(!part.is_empty(), "版本号 `{raw}` 缺少数字段");
                ensure!(
                    part.bytes().all(|byte| byte.is_ascii_digit()),
                    "版本号 `{raw}` 含非数字段"
                );
                ensure!(
                    part.len() == 1 || !part.starts_with('0'),
                    "版本号 `{raw}` 含前导零"
                );
                part.parse::<u64>()
                    .map_err(|_| anyhow!("版本号 `{raw}` 的数字段过大"))
            })
            .collect::<Result<Vec<_>>>()?;
        ensure!(
            (1..=3).contains(&numbers.len()),
            "版本号 `{raw}` 需要 1~3 段数字"
        );
        let mut core = [0_u64; 3];
        core[..numbers.len()].copy_from_slice(&numbers);
        let prerelease = prerelease
            .map(|value| -> Result<Vec<String>> {
                let identifiers = value
                    .split('.')
                    .map(|identifier| -> Result<String> {
                        ensure!(!identifier.is_empty(), "版本号 `{raw}` 的预发布段为空");
                        ensure!(
                            identifier
                                .bytes()
                                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'),
                            "版本号 `{raw}` 的预发布段含非法字符"
                        );
                        let numeric = identifier.bytes().all(|byte| byte.is_ascii_digit());
                        ensure!(
                            !numeric || identifier.len() == 1 || !identifier.starts_with('0'),
                            "版本号 `{raw}` 的预发布数字段含前导零"
                        );
                        Ok(identifier.to_string())
                    })
                    .collect::<Result<Vec<_>>>()?;
                ensure!(!identifiers.is_empty(), "版本号 `{raw}` 的预发布段为空");
                Ok(identifiers)
            })
            .transpose()?;
        Ok(Self { core, prerelease })
    }

    /// 带 `-rc.1` 这类后缀的标签在语义化版本里就是预发布，即使发布者没勾“预发布”选框。
    pub(crate) fn is_prerelease(&self) -> bool {
        self.prerelease.is_some()
    }
}

impl Ord for Version {
    fn cmp(&self, other: &Self) -> Ordering {
        self.core
            .cmp(&other.core)
            .then_with(|| match (&self.prerelease, &other.prerelease) {
                (None, None) => Ordering::Equal,
                (None, Some(_)) => Ordering::Greater,
                (Some(_), None) => Ordering::Less,
                (Some(left), Some(right)) => compare_prerelease(left, right),
            })
    }
}

impl PartialOrd for Version {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// 逐段比较预发布标识：数字段按数值、字母段按字典序，数字段排在字母段之前；
/// 前缀相同时段数少的更小（`1.0.0-alpha` < `1.0.0-alpha.1`）。
fn compare_prerelease(left: &[String], right: &[String]) -> Ordering {
    for (left, right) in left.iter().zip(right) {
        let ordering = compare_identifier(left, right);
        if ordering != Ordering::Equal {
            return ordering;
        }
    }
    left.len().cmp(&right.len())
}

fn compare_identifier(left: &str, right: &str) -> Ordering {
    let left_numeric = left.bytes().all(|byte| byte.is_ascii_digit());
    let right_numeric = right.bytes().all(|byte| byte.is_ascii_digit());
    match (left_numeric, right_numeric) {
        // 数字段可能超出 u64（`20261213.1` 这种日期式标签），按长度再按字典序比较。
        (true, true) => left
            .len()
            .cmp(&right.len())
            .then_with(|| left.as_bytes().cmp(right.as_bytes())),
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        (false, false) => left.as_bytes().cmp(right.as_bytes()),
    }
}

impl fmt::Display for Version {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "{}.{}.{}",
            self.core[0], self.core[1], self.core[2]
        )?;
        if let Some(prerelease) = &self.prerelease {
            write!(formatter, "-{}", prerelease.join("."))?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn version(raw: &str) -> Version {
        Version::parse(raw).unwrap_or_else(|error| panic!("{raw}: {error}"))
    }

    #[test]
    fn accepts_the_tag_shapes_releases_use() {
        assert_eq!(version("v0.9.28").to_string(), "0.9.28");
        assert_eq!(version("V0.9.28").to_string(), "0.9.28");
        assert_eq!(version("0.9").to_string(), "0.9.0");
        assert_eq!(version("1").to_string(), "1.0.0");
        assert_eq!(version("1.2.3+build.5").to_string(), "1.2.3");
        assert_eq!(version("1.2.3-rc.1").to_string(), "1.2.3-rc.1");
        for invalid in ["", "v", "0.9.x", "0.9.28.1", "1..2", "0.9.28-", "01.2.3"] {
            assert!(Version::parse(invalid).is_err(), "{invalid} 应当被拒绝");
        }
    }

    #[test]
    fn compares_numerically_across_digit_boundaries() {
        assert!(version("0.9.10") > version("0.9.9"));
        assert!(version("0.10.0") > version("0.9.99"));
        assert!(version("v1.0.0") > version("0.99.99"));
        assert_eq!(version("0.9.28"), version("v0.9.28"));
        assert_eq!(version("0.9"), version("0.9.0"));
    }

    #[test]
    fn final_release_outranks_its_prereleases() {
        assert!(version("1.0.0") > version("1.0.0-rc.1"));
        assert!(version("1.0.0-rc.10") > version("1.0.0-rc.9"));
        assert!(version("1.0.0-rc.1") > version("1.0.0-beta.9"));
        assert!(version("1.0.0-beta.1") > version("1.0.0-alpha"));
        assert!(version("1.0.0-alpha.1") > version("1.0.0-alpha"));
        assert!(version("1.0.1-alpha") > version("1.0.0"));
        assert!(version("2.0.0-alpha") > version("1.9.9"));
    }

    #[test]
    fn compares_long_numeric_prerelease_segments() {
        // 日期式预发布段会超出 u64，不能靠 parse::<u64> 比较。
        assert!(
            version("0.9.28-20261213.1") > version("0.9.28-20261212.9"),
            "按长度比较的数值段"
        );
        assert_eq!(
            version("0.9.28-99999999999999999999"),
            version("0.9.28-99999999999999999999")
        );
    }
}
