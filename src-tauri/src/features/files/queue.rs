use super::{operations, transfer_io};
use crate::{features::hosts, infra::sftp::Sftp};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU8, Ordering},
    },
    time::Instant,
};
use uuid::Uuid;

pub(super) const RUN: u8 = 0;
pub(super) const PAUSE: u8 = 1;
pub(super) const CANCEL: u8 = 2;
const CONCURRENCY: usize = 2;
const MAX_TASKS: usize = 10_000;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Direction {
    Upload,
    Download,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ConflictPolicy {
    #[default]
    Skip,
    Overwrite,
    Rename,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TransferAction {
    Pause,
    Resume,
    Retry,
    Cancel,
    Remove,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) enum Status {
    Queued,
    Running,
    Pausing,
    Paused,
    Cancelling,
    Cancelled,
    Completed,
    Skipped,
    Failed,
}

impl Status {
    fn terminal(self) -> bool {
        matches!(
            self,
            Self::Cancelled | Self::Completed | Self::Skipped | Self::Failed
        )
    }
    fn working(self) -> bool {
        matches!(self, Self::Running | Self::Pausing | Self::Cancelling)
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TransferTask {
    pub(super) id: Uuid,
    pub(super) batch_id: Uuid,
    pub(super) host_id: Uuid,
    pub(super) host_name: String,
    pub(super) name: String,
    pub(super) direction: Direction,
    pub(super) local_path: PathBuf,
    pub(super) remote_path: String,
    pub(super) policy: ConflictPolicy,
    pub(super) is_directory: bool,
    pub(super) status: Status,
    pub(super) transferred: u64,
    pub(super) total: u64,
    pub(super) bytes_per_second: u64,
    pub(super) remaining_seconds: Option<u64>,
    pub(super) error: Option<String>,
}

#[derive(Default)]
pub(super) struct Checkpoint {
    pub(super) identity: Option<(u64, u64)>,
    pub(super) remote_temporary: Option<String>,
    pub(super) local_temporary: Option<PathBuf>,
    pub(super) destination: Option<String>,
}

#[derive(Clone)]
pub(super) struct Work {
    pub(super) task: TransferTask,
    pub(super) control: Arc<AtomicU8>,
    pub(super) checkpoint: Arc<Mutex<Checkpoint>>,
}

struct Job {
    work: Work,
    started: Instant,
    initial_bytes: u64,
}

pub(crate) struct TransferQueue {
    database: PathBuf,
    known_hosts: PathBuf,
    jobs: Mutex<Vec<Job>>,
}

impl TransferQueue {
    pub(super) fn new(database: PathBuf, known_hosts: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            database,
            known_hosts,
            jobs: Default::default(),
        })
    }

    pub(super) fn connection(&self, host_id: Uuid) -> Result<Sftp> {
        operations::connect(&hosts::get(&self.database, host_id)?, &self.known_hosts)
    }

    pub(crate) fn enqueue(
        self: &Arc<Self>,
        host_id: Uuid,
        direction: Direction,
        directory: String,
        paths: Vec<PathBuf>,
        remote_paths: Vec<String>,
        policy: ConflictPolicy,
    ) -> Result<Vec<Uuid>> {
        operations::validate_path(&directory)?;
        let host = hosts::get(&self.database, host_id)?;
        let mut tasks = Vec::new();
        match direction {
            Direction::Upload => {
                for path in paths {
                    if let Err(error) =
                        transfer_io::collect_upload(&path, &directory, &mut tasks, 0)
                    {
                        tasks.push((path, directory.clone(), false, Some(format!("{error:#}"))));
                    }
                }
            }
            Direction::Download => {
                let destination = paths.first().context("请选择本地保存目录")?;
                ensure!(
                    destination.is_absolute() && destination.is_dir(),
                    "请选择有效的本地目录"
                );
                transfer_io::safe_local_directory(destination)?;
                let sftp = self.connection(host_id)?;
                let mut names = std::collections::HashSet::new();
                for remote in remote_paths {
                    operations::validate_path(&remote)?;
                    let name = super::service::download_filename(&remote, None)?;
                    if !names.insert(name.to_lowercase()) {
                        tasks.push((
                            destination.join(name),
                            remote,
                            false,
                            Some("本地文件名冲突，已停止传输该文件".into()),
                        ));
                        continue;
                    }
                    if let Err(error) =
                        transfer_io::collect_download(&sftp, &remote, destination, &mut tasks, 0)
                    {
                        tasks.push((
                            destination.join(name),
                            remote,
                            false,
                            Some(format!("{error:#}")),
                        ));
                    }
                }
            }
        }
        ensure!(!tasks.is_empty(), "没有可传输的文件");
        let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        ensure!(
            jobs.len() + tasks.len() <= MAX_TASKS,
            "队列最多容纳 10000 个任务，请先清理已完成任务"
        );
        let batch_id = Uuid::new_v4();
        let mut ids = Vec::new();
        for (local_path, remote_path, is_directory, error) in tasks {
            let id = Uuid::new_v4();
            ids.push(id);
            let name = if direction == Direction::Upload {
                local_path
                    .file_name()
                    .map(|v| v.to_string_lossy().into_owned())
                    .unwrap_or_default()
            } else {
                operations::display_path(&remote_path)
                    .rsplit('/')
                    .next()
                    .unwrap_or("")
                    .to_owned()
            };
            jobs.push(Job {
                work: Work {
                    task: TransferTask {
                        id,
                        batch_id,
                        host_id,
                        host_name: host.name.clone(),
                        name,
                        direction,
                        local_path,
                        remote_path,
                        policy,
                        is_directory,
                        status: if error.is_some() {
                            Status::Failed
                        } else {
                            Status::Queued
                        },
                        transferred: 0,
                        total: 0,
                        bytes_per_second: 0,
                        remaining_seconds: None,
                        error,
                    },
                    control: Arc::new(AtomicU8::new(RUN)),
                    checkpoint: Default::default(),
                },
                started: Instant::now(),
                initial_bytes: 0,
            });
        }
        drop(jobs);
        self.schedule();
        Ok(ids)
    }

    pub(crate) fn list(&self) -> Vec<TransferTask> {
        self.jobs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|job| job.work.task.clone())
            .collect()
    }

    pub(crate) fn action(self: &Arc<Self>, id: Uuid, action: TransferAction) -> Result<()> {
        let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        let Some(index) = jobs.iter().position(|job| job.work.task.id == id) else {
            // Multiple views can acknowledge the same completed upload.
            ensure!(matches!(action, TransferAction::Remove), "传输任务不存在");
            return Ok(());
        };
        let work = &mut jobs[index].work;
        match action {
            TransferAction::Pause => match work.task.status {
                Status::Queued if work.control.load(Ordering::SeqCst) != CANCEL => {
                    work.control.store(PAUSE, Ordering::SeqCst);
                    work.task.status = Status::Paused;
                }
                Status::Running => {
                    work.control.store(PAUSE, Ordering::SeqCst);
                    work.task.status = Status::Pausing;
                }
                _ => {}
            },
            TransferAction::Resume | TransferAction::Retry => {
                ensure!(
                    matches!(work.task.status, Status::Paused | Status::Failed),
                    "当前任务不能恢复"
                );
                if work.control.load(Ordering::SeqCst) == CANCEL {
                    ensure!(
                        matches!(action, TransferAction::Retry),
                        "任务正在取消，请重试清理"
                    );
                } else {
                    work.control.store(RUN, Ordering::SeqCst);
                }
                work.task.status = Status::Queued;
                work.task.error = None;
            }
            TransferAction::Cancel => {
                if !matches!(
                    work.task.status,
                    Status::Completed | Status::Skipped | Status::Cancelled
                ) {
                    work.control.store(CANCEL, Ordering::SeqCst);
                    if work.task.status.working() {
                        work.task.status = Status::Cancelling;
                    } else {
                        work.task.status = Status::Queued;
                    }
                }
            }
            TransferAction::Remove => {
                ensure!(work.task.status.terminal(), "请先取消或完成任务");
                let checkpoint = work.checkpoint.lock().unwrap_or_else(|e| e.into_inner());
                ensure!(
                    checkpoint.remote_temporary.is_none() && checkpoint.local_temporary.is_none(),
                    "任务还有临时文件，请先取消以清理"
                );
                drop(checkpoint);
                jobs.remove(index);
            }
        }
        drop(jobs);
        self.schedule();
        Ok(())
    }

    pub(super) fn reset(self: &Arc<Self>) {
        let ids: Vec<_> = self
            .list()
            .iter()
            .filter(|task| {
                !matches!(
                    task.status,
                    Status::Completed | Status::Skipped | Status::Cancelled
                )
            })
            .map(|task| task.id)
            .collect();
        for id in ids {
            let _ = self.action(id, TransferAction::Cancel);
        }
    }

    fn schedule(self: &Arc<Self>) {
        let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        let mut available = CONCURRENCY.saturating_sub(
            jobs.iter()
                .filter(|job| job.work.task.status.working())
                .count(),
        );
        let mut selected = Vec::new();
        let mut occupied: Vec<_> = jobs
            .iter()
            .filter(|job| job.work.task.status.working())
            .map(|job| {
                (
                    job.work.task.host_id,
                    job.work.task.remote_path.clone(),
                    job.work.task.local_path.clone(),
                )
            })
            .collect();
        for job in jobs.iter_mut() {
            if available == 0 {
                break;
            }
            if job.work.task.status != Status::Queued {
                continue;
            }
            let task = &job.work.task;
            // Two tasks targeting the same file must not race their conflict checks.
            if occupied.iter().any(|(host, remote, local)| {
                (*host == task.host_id && remote == &task.remote_path)
                    || (task.direction == Direction::Download && local == &task.local_path)
            }) {
                continue;
            }
            occupied.push((
                task.host_id,
                task.remote_path.clone(),
                task.local_path.clone(),
            ));
            job.work.task.status = if job.work.control.load(Ordering::SeqCst) == CANCEL {
                Status::Cancelling
            } else {
                Status::Running
            };
            job.work.task.bytes_per_second = 0;
            job.started = Instant::now();
            job.initial_bytes = job.work.task.transferred;
            selected.push(job.work.clone());
            available -= 1;
        }
        drop(jobs);
        for work in selected {
            let queue = Arc::clone(self);
            tokio::task::spawn_blocking(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    transfer_io::run(&queue, &work, |bytes, total| {
                        queue.progress(work.task.id, bytes, total)
                    })
                }))
                .unwrap_or_else(|_| Err(anyhow::anyhow!("传输线程异常，请重试")));
                queue.finish(&work, result);
                queue.schedule();
            });
        }
    }

    fn progress(&self, id: Uuid, transferred: u64, total: u64) {
        let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(job) = jobs.iter_mut().find(|job| job.work.task.id == id) {
            if transferred < job.initial_bytes {
                job.initial_bytes = transferred;
                job.started = Instant::now();
            }
            let speed = (transferred.saturating_sub(job.initial_bytes) as f64
                / job.started.elapsed().as_secs_f64().max(0.1)) as u64;
            job.work.task.transferred = transferred;
            job.work.task.total = total;
            job.work.task.bytes_per_second = speed;
            job.work.task.remaining_seconds =
                (speed > 0).then(|| total.saturating_sub(transferred).div_ceil(speed));
        }
    }

    fn finish(&self, work: &Work, result: Result<Status>) {
        let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(job) = jobs.iter_mut().find(|job| job.work.task.id == work.task.id) {
            match result {
                Ok(status) => {
                    job.work.task.status = status;
                    if status == Status::Completed {
                        let checkpoint = work.checkpoint.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(destination) = &checkpoint.destination {
                            if work.task.direction == Direction::Upload {
                                job.work.task.remote_path = destination.clone();
                                job.work.task.name = operations::display_path(destination)
                                    .rsplit('/')
                                    .next()
                                    .unwrap_or("")
                                    .to_owned();
                            } else {
                                job.work.task.local_path = PathBuf::from(destination);
                                job.work.task.name = job
                                    .work
                                    .task
                                    .local_path
                                    .file_name()
                                    .map(|v| v.to_string_lossy().into_owned())
                                    .unwrap_or_default();
                            }
                        }
                    }
                }
                Err(error) => {
                    job.work.task.status = match work.control.load(Ordering::SeqCst) {
                        PAUSE => Status::Paused,
                        CANCEL if work.task.status != Status::Cancelling => Status::Queued,
                        _ => Status::Failed,
                    };
                    job.work.task.error = Some(format!("{error:#}"));
                }
            }
            job.work.task.bytes_per_second = 0;
            job.work.task.remaining_seconds = None;
        }
    }
}
