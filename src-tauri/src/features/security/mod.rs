mod lock;
mod repository;
mod service;
pub(crate) use lock::{ACCOUNT, LockStatus, ScreenLock};
pub(crate) use service::{lock_configure, lock_status, screen_lock, screen_unlock};

pub(crate) fn redact(text: &str) -> String {
    use regex::Regex;
    use std::sync::LazyLock;
    static KEYS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?s)-----BEGIN [^-]*PRIVATE KEY-----.*?(?:-----END [^-]*PRIVATE KEY-----|$)")
            .unwrap()
    });
    static SECRETS: LazyLock<Regex> = LazyLock::new(|| {
        let patterns: Vec<String> =
            serde_json::from_str(include_str!("../../../../src/lib/credential-patterns.json"))
                .unwrap();
        Regex::new(&format!("(?i){}", patterns.join("|"))).unwrap()
    });
    SECRETS
        .replace_all(&KEYS.replace_all(text, "[私钥已隐藏]"), "[凭据已隐藏]")
        .into_owned()
}
