use anyhow::{Context, Result};
use zeroize::Zeroizing;

// 系统凭据库的服务名是凭据身份的一部分：一改名，旧版本存下的口令就找不到了。
// 旧名字只出现在 crate::app::migration 的一次性迁移里。
pub(crate) const SSH_SERVICE: &str = "com.xiaobai.pixiu-shell.ssh";
pub(crate) const AI_SERVICE: &str = "com.xiaobai.pixiu-shell.ai";
pub(crate) const PROXY_SERVICE: &str = "com.xiaobai.pixiu-shell.proxy";
pub(crate) const LOCK_SERVICE: &str = "com.xiaobai.pixiu-shell.lock";
pub(crate) const AI_ACCOUNT: &str = "openai-compatible-api-key";

pub(crate) trait AuthStore: Send + Sync {
    fn read(&self, account: &str) -> Result<Option<Zeroizing<String>>>;
    fn write(&self, account: &str, value: &str) -> Result<()>;
    fn delete(&self, account: &str) -> Result<()>;
}
pub(crate) struct KeychainStore;
impl AuthStore for KeychainStore {
    fn read(&self, account: &str) -> Result<Option<Zeroizing<String>>> {
        match keyring::Entry::new(LOCK_SERVICE, account)?.get_password() {
            Ok(value) => Ok(Some(Zeroizing::new(value))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(error).context("无法读取系统凭据，请检查系统凭据库权限"),
        }
    }
    fn write(&self, account: &str, value: &str) -> Result<()> {
        keyring::Entry::new(LOCK_SERVICE, account)?
            .set_password(value)
            .context("保存系统凭据失败")
    }
    fn delete(&self, account: &str) -> Result<()> {
        match keyring::Entry::new(LOCK_SERVICE, account)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(error).context("清除系统凭据失败"),
        }
    }
}
#[cfg(test)]
#[derive(Default)]
pub(crate) struct MemoryStore(pub std::sync::Mutex<std::collections::HashMap<String, String>>);
#[cfg(test)]
impl AuthStore for MemoryStore {
    fn read(&self, account: &str) -> Result<Option<Zeroizing<String>>> {
        Ok(self
            .0
            .lock()
            .map_err(|_| anyhow::anyhow!("store lock"))?
            .get(account)
            .map(|value| Zeroizing::new(value.to_owned())))
    }
    fn write(&self, account: &str, value: &str) -> Result<()> {
        self.0
            .lock()
            .map_err(|_| anyhow::anyhow!("store lock"))?
            .insert(account.to_owned(), value.to_owned());
        Ok(())
    }
    fn delete(&self, account: &str) -> Result<()> {
        self.0
            .lock()
            .map_err(|_| anyhow::anyhow!("store lock"))?
            .remove(account);
        Ok(())
    }
}
