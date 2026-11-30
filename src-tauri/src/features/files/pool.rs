use super::operations::{connect, explain, from_libssh2};
use crate::{features::hosts, infra::sftp::Sftp};
use anyhow::Result;
use std::{collections::HashMap, path::Path, sync::Mutex};
use uuid::Uuid;

const POOL_LIMIT: usize = 2;

struct PoolState<T> {
    generation: u64,
    idle: HashMap<Uuid, Vec<T>>,
}

impl<T> Default for PoolState<T> {
    fn default() -> Self {
        Self {
            generation: 0,
            idle: HashMap::new(),
        }
    }
}

impl<T> PoolState<T> {
    fn take(&mut self, id: Uuid) -> (u64, Option<T>) {
        (self.generation, self.idle.get_mut(&id).and_then(Vec::pop))
    }

    fn put(&mut self, id: Uuid, generation: u64, value: T) {
        if generation == self.generation {
            let idle = self.idle.entry(id).or_default();
            if idle.len() < POOL_LIMIT {
                idle.push(value);
            }
        }
    }

    fn invalidate(&mut self, id: Option<Uuid>) {
        self.generation = self.generation.wrapping_add(1);
        match id {
            Some(id) => {
                self.idle.remove(&id);
            }
            None => self.idle.clear(),
        }
    }
}

#[derive(Default)]
pub(super) struct SftpPool {
    state: Mutex<PoolState<Sftp>>,
}

impl SftpPool {
    pub(super) fn invalidate(&self, id: Option<Uuid>) {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .invalidate(id);
    }

    pub(super) fn with_sftp<T>(
        &self,
        id: Uuid,
        database: &Path,
        known_hosts: &Path,
        operation: impl Fn(&Sftp) -> Result<T>,
    ) -> Result<T> {
        let (generation, cached) = self
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take(id);
        if let Some(sftp) = cached {
            match operation(&sftp) {
                Ok(value) => {
                    self.checkin(id, generation, sftp);
                    return Ok(value);
                }
                Err(error) if from_libssh2(&error) => {}
                Err(error) => {
                    self.checkin(id, generation, sftp);
                    return Err(explain(error));
                }
            }
        }
        let host = hosts::get(database, id)?;
        let sftp = connect(&host, known_hosts)?;
        let result = operation(&sftp);
        if result.is_ok() {
            self.checkin(id, generation, sftp);
        }
        result.map_err(explain)
    }

    fn checkin(&self, id: Uuid, generation: u64, sftp: Sftp) {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .put(id, generation, sftp);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_lease_cannot_repopulate_invalidated_pool() {
        let mut pool = PoolState::<u8>::default();
        let id = Uuid::new_v4();
        let (generation, _) = pool.take(id);
        pool.invalidate(Some(id));
        pool.put(id, generation, 1);
        assert!(pool.take(id).1.is_none());
        let (generation, _) = pool.take(id);
        pool.put(id, generation, 2);
        pool.put(id, generation, 3);
        pool.put(id, generation, 4);
        assert_eq!(pool.idle[&id].len(), POOL_LIMIT);
        pool.invalidate(None);
        assert!(pool.idle.is_empty());
    }
}
