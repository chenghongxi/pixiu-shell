use anyhow::{Context, Result, anyhow, ensure};

use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier, password_hash::SaltString};

use rand_core::OsRng;

use serde::Serialize;

use std::{
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

pub(crate) const ACCOUNT: &str = "__pixiu_shell_screen_lock";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LockStatus {
    pub configured: bool,
    pub locked: bool,
}

#[derive(Default)]
struct Attempts {
    count: u32,
    retry_at: Option<Instant>,
}

pub(crate) struct ScreenLock {
    database: PathBuf,
    configured: AtomicBool,
    locked: AtomicBool,
    attempts: Mutex<Attempts>,
    store: Arc<dyn crate::infra::auth_store::AuthStore>,
}

impl ScreenLock {
    pub fn new(database: &Path) -> Result<Self> {
        let read = |key: &str| -> Result<bool> { super::repository::read(database, key) };
        let configured = read("lock_configured")?;
        Ok(Self {
            database: database.to_path_buf(),
            configured: AtomicBool::new(configured),
            locked: AtomicBool::new(configured && read("screen_locked")?),
            attempts: Mutex::new(Attempts::default()),
            store: Arc::new(crate::infra::auth_store::KeychainStore),
        })
    }
    pub fn status(&self) -> LockStatus {
        LockStatus {
            configured: self.configured.load(Ordering::SeqCst),
            locked: self.locked.load(Ordering::SeqCst),
        }
    }
    pub fn ensure_unlocked(&self) -> Result<()> {
        ensure!(!self.status().locked, "应用已锁定，请先解锁");
        Ok(())
    }
    fn persist(&self, key: &str, value: bool) -> Result<()> {
        super::repository::persist(&self.database, key, value)
    }
    pub fn lock(&self) -> Result<LockStatus> {
        ensure!(self.status().configured, "请先在安全设置中设置锁屏密码");
        self.persist("screen_locked", true)?;
        self.locked.store(true, Ordering::SeqCst);
        Ok(self.status())
    }
    fn verify(&self, password: &str) -> Result<()> {
        let mut attempts = self
            .attempts
            .lock()
            .map_err(|_| anyhow!("锁屏状态不可用"))?;
        if let Some(at) = attempts.retry_at {
            ensure!(Instant::now() >= at, "请稍后再试");
        }
        let hash = self
            .store
            .read(ACCOUNT)?
            .context("锁屏凭据不可用，请检查系统凭据库")?;
        let parsed = PasswordHash::new(&hash).map_err(|_| anyhow!("锁屏凭据格式无效"))?;
        if Argon2::default()
            .verify_password(password.as_bytes(), &parsed)
            .is_err()
        {
            attempts.count += 1;
            attempts.retry_at =
                Some(Instant::now() + Duration::from_secs(u64::from(attempts.count.min(30))));
            return Err(anyhow!("解锁密码错误"));
        }
        attempts.count = 0;
        attempts.retry_at = None;
        Ok(())
    }
    pub fn unlock(&self, password: &str) -> Result<LockStatus> {
        self.verify(password)?;
        self.persist("screen_locked", false)?;
        self.locked.store(false, Ordering::SeqCst);
        Ok(self.status())
    }
    pub fn configure(&self, current: &str, next: &str) -> Result<LockStatus> {
        self.ensure_unlocked()?;
        if self.status().configured {
            self.verify(current)?;
        }
        ensure!(
            next.is_empty() || (next.chars().count() >= 6 && next.len() <= 512),
            "锁屏密码至少 6 个字符，最长 512 字节"
        );
        if next.is_empty() {
            self.store.delete(ACCOUNT)?;
            self.persist("lock_configured", false)?;
            self.configured.store(false, Ordering::SeqCst);
        } else {
            let salt = SaltString::generate(&mut OsRng);
            let hash = Argon2::default()
                .hash_password(next.as_bytes(), &salt)
                .map_err(|_| anyhow!("生成锁屏凭据失败"))?
                .to_string();
            self.store.write(ACCOUNT, &hash)?;
            self.persist("lock_configured", true)?;
            self.configured.store(true, Ordering::SeqCst);
        }
        Ok(self.status())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lock_survives_recreation_and_denies_native_operations_until_password_verified() -> Result<()>
    {
        let dir = tempfile::tempdir()?;
        let db = dir.path().join("lock.db");
        let store = Arc::new(crate::infra::auth_store::MemoryStore::default());
        let mut gate = ScreenLock::new(&db)?;
        gate.store = store.clone();
        gate.configure("", "test-password")?;
        gate.lock()?;
        assert!(gate.ensure_unlocked().is_err());
        drop(gate);
        let mut restored = ScreenLock::new(&db)?;
        restored.store = store;
        assert!(restored.status().locked);
        assert!(restored.unlock("incorrect").is_err());
        assert!(restored.status().locked);
        assert!(restored.unlock("test-password").is_err());
        std::thread::sleep(Duration::from_millis(1100));
        restored.unlock("test-password")?;
        assert!(restored.ensure_unlocked().is_ok());
        let raw = crate::storage::open(&db)?.query_row(
            "SELECT group_concat(value) FROM settings",
            [],
            |row| row.get::<_, String>(0),
        )?;
        assert!(!raw.contains("test-password"));
        Ok(())
    }
}
