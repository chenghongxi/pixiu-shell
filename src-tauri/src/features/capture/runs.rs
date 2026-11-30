use anyhow::{Result, ensure};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use uuid::Uuid;

const BUFFER_LIMIT: usize = 8;

#[derive(Default)]
struct State {
    active: HashMap<Uuid, Arc<AtomicBool>>,
    buffers: HashMap<Uuid, Vec<u8>>,
}

#[derive(Default)]
pub(super) struct Captures(Arc<Mutex<State>>);

pub(super) struct Capture {
    id: Uuid,
    state: Arc<Mutex<State>>,
    pub(super) stop: Arc<AtomicBool>,
}

impl Captures {
    pub(super) fn begin(&self, id: Uuid) -> Result<Capture> {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        ensure!(!state.active.contains_key(&id), "当前抓包任务正在运行");
        let stop = Arc::new(AtomicBool::new(false));
        state.active.insert(id, stop.clone());
        state.buffers.remove(&id);
        Ok(Capture {
            id,
            state: self.0.clone(),
            stop,
        })
    }

    pub(super) fn stop(&self, id: Uuid) {
        if let Some(stop) = self
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active
            .get(&id)
        {
            stop.store(true, Ordering::SeqCst);
        }
    }

    pub(super) fn clear(&self, id: Uuid) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.buffers.remove(&id);
        if let Some(stop) = state.active.remove(&id) {
            stop.store(true, Ordering::SeqCst);
        }
    }

    pub(super) fn buffer(&self, id: Uuid) -> Option<Vec<u8>> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .buffers
            .get(&id)
            .cloned()
    }

    pub(super) fn reset(&self) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        for stop in state.active.values() {
            stop.store(true, Ordering::SeqCst);
        }
        state.active.clear();
        state.buffers.clear();
    }
}

impl Capture {
    pub(super) fn finish(self, bytes: Vec<u8>) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state
            .active
            .get(&self.id)
            .is_some_and(|flag| Arc::ptr_eq(flag, &self.stop))
        {
            state.active.remove(&self.id);
            if !bytes.is_empty() {
                if state.buffers.len() >= BUFFER_LIMIT {
                    state.buffers.clear();
                }
                state.buffers.insert(self.id, bytes);
            }
        }
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state
            .active
            .get(&self.id)
            .is_some_and(|flag| Arc::ptr_eq(flag, &self.stop))
        {
            state.active.remove(&self.id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reset_and_clear_reject_old_completion() -> Result<()> {
        let captures = Captures::default();
        let id = Uuid::new_v4();
        let old = captures.begin(id)?;
        captures.reset();
        old.finish(vec![1]);
        assert!(captures.buffer(id).is_none());
        let old = captures.begin(id)?;
        captures.clear(id);
        let current = captures.begin(id)?;
        old.finish(vec![2]);
        assert!(captures.begin(id).is_err());
        current.finish(vec![3]);
        assert_eq!(captures.buffer(id), Some(vec![3]));
        Ok(())
    }

    #[test]
    fn dropped_run_releases_id_and_stop_preserves_export() -> Result<()> {
        let captures = Captures::default();
        let id = Uuid::new_v4();
        drop(captures.begin(id)?);
        let run = captures.begin(id)?;
        captures.stop(id);
        assert!(run.stop.load(Ordering::SeqCst));
        run.finish(vec![1]);
        assert_eq!(captures.buffer(id), Some(vec![1]));
        Ok(())
    }
}
