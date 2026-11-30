use anyhow::{Result, ensure};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use uuid::Uuid;

#[derive(Default)]
pub(super) struct Transfers {
    active: Arc<Mutex<HashMap<Uuid, Arc<AtomicBool>>>>,
}

pub(super) struct Transfer {
    id: Uuid,
    active: Arc<Mutex<HashMap<Uuid, Arc<AtomicBool>>>>,
    pub(super) cancelled: Arc<AtomicBool>,
}

impl Transfers {
    pub(super) fn register(&self, id: Uuid) -> Result<Transfer> {
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        ensure!(!active.contains_key(&id), "传输任务已存在");
        let cancelled = Arc::new(AtomicBool::new(false));
        active.insert(id, cancelled.clone());
        Ok(Transfer {
            id,
            active: self.active.clone(),
            cancelled,
        })
    }

    pub(super) fn cancel(&self, id: Uuid) {
        if let Some(flag) = self
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&id)
        {
            flag.store(true, Ordering::SeqCst);
        }
    }

    pub(super) fn reset(&self) {
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        for flag in active.values() {
            flag.store(true, Ordering::SeqCst);
        }
        active.clear();
    }
}

impl Drop for Transfer {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::SeqCst);
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if active
            .get(&self.id)
            .is_some_and(|flag| Arc::ptr_eq(flag, &self.cancelled))
        {
            active.remove(&self.id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duplicate_cancel_and_drop() -> Result<()> {
        let transfers = Transfers::default();
        let id = Uuid::new_v4();
        let run = transfers.register(id)?;
        assert!(transfers.register(id).is_err());
        transfers.cancel(id);
        assert!(run.cancelled.load(Ordering::SeqCst));
        drop(run);
        assert!(transfers.register(id).is_ok());
        Ok(())
    }

    #[test]
    fn reset_and_old_drop_do_not_remove_replacement() -> Result<()> {
        let transfers = Transfers::default();
        let id = Uuid::new_v4();
        let old = transfers.register(id)?;
        transfers.reset();
        assert!(old.cancelled.load(Ordering::SeqCst));
        let current = transfers.register(id)?;
        drop(old);
        assert!(transfers.register(id).is_err());
        assert!(!current.cancelled.load(Ordering::SeqCst));
        Ok(())
    }
}
