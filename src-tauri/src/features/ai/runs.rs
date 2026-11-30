use anyhow::{Result, ensure};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};
use tokio::sync::watch;
use uuid::Uuid;

struct ActiveRun {
    terminal: Uuid,
    cancel: watch::Sender<bool>,
    token: Arc<()>,
}

#[derive(Default)]
struct Registry {
    active: HashMap<Uuid, ActiveRun>,
    pending: HashSet<Uuid>,
}

#[derive(Default)]
pub(super) struct AiRuns(Mutex<Registry>);

pub(super) struct Run<'a> {
    runs: &'a AiRuns,
    id: Uuid,
    token: Arc<()>,
    pub(super) receiver: watch::Receiver<bool>,
}

impl AiRuns {
    pub(super) fn begin(&self, id: Uuid, terminal: Uuid) -> Result<Run<'_>> {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        ensure!(
            !state.active.contains_key(&id)
                && !state.active.values().any(|run| run.terminal == terminal),
            "当前终端的 AI 请求仍在处理中"
        );
        let stopped = state.pending.remove(&id);
        let (cancel, receiver) = watch::channel(stopped);
        let token = Arc::new(());
        state.active.insert(
            id,
            ActiveRun {
                terminal,
                cancel,
                token: token.clone(),
            },
        );
        Ok(Run {
            runs: self,
            id,
            token,
            receiver,
        })
    }

    pub(super) fn cancel(&self, id: Uuid) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(run) = state.active.get(&id) {
            let _ = run.cancel.send(true);
        } else {
            if state.pending.len() >= 256 {
                state.pending.clear();
            }
            state.pending.insert(id);
        }
    }

    pub(super) fn cancel_terminal(&self, terminal: Uuid) {
        let state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        for run in state.active.values().filter(|run| run.terminal == terminal) {
            let _ = run.cancel.send(true);
        }
    }

    pub(super) fn cancel_all(&self) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        for run in state.active.values() {
            let _ = run.cancel.send(true);
        }
        state.active.clear();
        state.pending.clear();
    }
}

impl Drop for Run<'_> {
    fn drop(&mut self) {
        let mut state = self.runs.0.lock().unwrap_or_else(|e| e.into_inner());
        if state
            .active
            .get(&self.id)
            .is_some_and(|run| Arc::ptr_eq(&run.token, &self.token))
        {
            if let Some(run) = state.active.remove(&self.id) {
                let _ = run.cancel.send(true);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_guard_cannot_finish_new_run_after_reset() -> Result<()> {
        let runs = AiRuns::default();
        let id = Uuid::new_v4();
        let terminal = Uuid::new_v4();
        let old = runs.begin(id, terminal)?;
        runs.cancel_all();
        assert!(*old.receiver.borrow());
        let current = runs.begin(id, terminal)?;
        drop(old);
        assert!(runs.begin(id, terminal).is_err());
        assert!(!*current.receiver.borrow());
        Ok(())
    }
}
