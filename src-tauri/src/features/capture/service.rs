use super::{
    model::{CaptureEvent, CaptureOptions},
    transport as capture,
};
use crate::infra::events::EventSink;

use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::{path::PathBuf, sync::Arc};
use uuid::Uuid;

pub(crate) struct CaptureService {
    database: PathBuf,
    known_hosts: PathBuf,
    runs: super::runs::Captures,
}
impl CaptureService {
    pub(crate) fn new(database: PathBuf, known_hosts: PathBuf) -> Self {
        Self {
            database,
            known_hosts,
            runs: Default::default(),
        }
    }
}

pub(crate) async fn host_capture_interfaces(
    state: &CaptureService,
    host_id: Uuid,
) -> Result<Vec<String>> {
    let database = state.database.to_path_buf();
    let known = state.known_hosts.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<Vec<String>> {
        let host = crate::features::hosts::get(&database, host_id)?;
        capture::probe_interfaces(&host, &known)
    })
    .await?
}

pub(crate) async fn host_capture_start(
    state: &CaptureService,
    host_id: Uuid,
    capture_id: Uuid,
    options: CaptureOptions,
    channel: EventSink<CaptureEvent>,
) -> Result<()> {
    options.validate()?;
    let run = state.runs.begin(capture_id)?;
    let stop = Arc::clone(&run.stop);

    let database = state.database.to_path_buf();
    let known = state.known_hosts.to_path_buf();
    let worker_result = tokio::task::spawn_blocking(move || -> Result<capture::CaptureOutcome> {
        let host = crate::features::hosts::get(&database, host_id)?;
        Ok(capture::run_capture(
            &host, &known, &options, &stop, &channel,
        ))
    })
    .await;

    let outcome = worker_result??;
    run.finish(outcome.raw_pcap);
    Ok(())
}

pub(crate) async fn host_capture_stop(state: &CaptureService, capture_id: Uuid) -> Result<()> {
    state.runs.stop(capture_id);
    Ok(())
}

pub(crate) async fn host_capture_clear(state: &CaptureService, capture_id: Uuid) -> Result<()> {
    state.runs.clear(capture_id);
    Ok(())
}

pub(crate) fn capture_export_data(state: &CaptureService, capture_id: Uuid) -> Result<Vec<u8>> {
    state
        .runs
        .buffer(capture_id)
        .filter(|data| !data.is_empty())
        .with_context(|| "当前没有可导出的抓包数据，请先完成一次抓包".to_owned())
}

pub(crate) async fn host_capture_export(bytes: Vec<u8>, picked: Option<PathBuf>) -> Result<Value> {
    let Some(destination) = picked else {
        return Ok(json!({ "cancelled": true }));
    };
    let path_display = destination.display().to_string();
    tokio::task::spawn_blocking(move || {
        crate::infra::filesystem::write_download(&destination, &bytes)
    })
    .await??;
    Ok(json!({ "cancelled": false, "path": path_display }))
}

impl CaptureService {
    pub(crate) fn reset(&self) {
        self.runs.reset();
    }
}
