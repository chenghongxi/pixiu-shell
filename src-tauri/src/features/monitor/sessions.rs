use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use uuid::Uuid;

type Key = (Uuid, Uuid);

struct State<T> {
    sessions: HashMap<Key, T>,
    pending: HashMap<Key, u64>,
    sequence: u64,
}

pub(super) struct MonitorSessions<T>(Arc<Mutex<State<T>>>);

impl<T> Default for MonitorSessions<T> {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(State {
            sessions: HashMap::new(),
            pending: HashMap::new(),
            sequence: 0,
        })))
    }
}

pub(super) struct Probe<T> {
    state: Arc<Mutex<State<T>>>,
    key: Key,
    token: u64,
}

impl<T> MonitorSessions<T> {
    pub(super) fn begin(&self, key: Key) -> (Probe<T>, Option<T>) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.sequence = state.sequence.wrapping_add(1);
        let token = state.sequence;
        state.pending.insert(key, token);
        let cached = state.sessions.remove(&key);
        (
            Probe {
                state: self.0.clone(),
                key,
                token,
            },
            cached,
        )
    }

    pub(super) fn stop(&self, key: Key) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.sessions.remove(&key);
        state.pending.remove(&key);
    }

    pub(super) fn invalidate_host(&self, host: Uuid) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.sessions.retain(|(id, _), _| *id != host);
        state.pending.retain(|(id, _), _| *id != host);
    }

    pub(super) fn reset(&self) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.sessions.clear();
        state.pending.clear();
    }
}

impl<T> Probe<T> {
    pub(super) fn finish(self, session: T) -> bool {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.pending.get(&self.key) == Some(&self.token) {
            state.pending.remove(&self.key);
            state.sessions.insert(self.key, session);
            return true;
        }
        false
    }
}

impl<T> Drop for Probe<T> {
    fn drop(&mut self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.pending.get(&self.key) == Some(&self.token) {
            state.pending.remove(&self.key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stopped_and_reset_probes_cannot_restore_sessions() {
        let sessions = MonitorSessions::<u8>::default();
        let key = (Uuid::new_v4(), Uuid::new_v4());
        let (old, _) = sessions.begin(key);
        sessions.stop(key);
        old.finish(1);
        let (old, cached) = sessions.begin(key);
        assert!(cached.is_none());
        sessions.reset();
        old.finish(2);
        let (old, cached) = sessions.begin(key);
        assert!(cached.is_none());
        let (current, _) = sessions.begin(key);
        old.finish(3);
        current.finish(4);
        let (_, cached) = sessions.begin(key);
        assert_eq!(cached, Some(4));
    }
}
