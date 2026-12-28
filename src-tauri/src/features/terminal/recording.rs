use super::{
    Event,
    logs::{self, Source, Writer},
};
use crate::{
    features::{security::redact, settings::LogSettings},
    infra::events::EventSink,
};
use anyhow::{Context, Result, ensure};
use chrono::{DateTime, Local};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, Weak,
        mpsc::{Receiver, SyncSender, sync_channel},
    },
    thread::{self, JoinHandle},
};
use uuid::Uuid;

type Chunk = (DateTime<Local>, Vec<u8>);

struct Recording {
    input: SyncSender<Chunk>,
    worker: JoinHandle<()>,
}

pub(super) struct Recorder {
    channel: EventSink<Event>,
    source: Source,
    active: Mutex<Option<Recording>>,
}

#[derive(Default)]
pub(super) struct Recorders(Mutex<HashMap<Uuid, Weak<Recorder>>>);

impl Recorders {
    pub fn attach(
        &self,
        source: Source,
        channel: EventSink<Event>,
        database: &Path,
        settings: Option<&LogSettings>,
    ) -> EventSink<Event> {
        let recorder = Arc::new(Recorder {
            source,
            channel,
            active: Mutex::default(),
        });
        if let Ok(mut entries) = self.0.lock() {
            entries.retain(|_, v| v.strong_count() > 0);
            entries.insert(recorder.source.session, Arc::downgrade(&recorder));
        }
        if let Some(settings) = settings
            && recorder
                .source
                .host_id
                .is_some_and(|id| settings.auto_hosts.contains(&id))
            && let Err(error) =
                recorder.start(logs::directory(database, settings), settings.clone())
        {
            let _ = recorder
                .channel
                .send(Event::RecordingError(error.to_string()));
        }
        EventSink::new(move |event| {
            match &event {
                Event::Output(data) => recorder.output(data),
                Event::Closed => recorder.stop(),
                _ => {}
            }
            recorder.channel.send(event)
        })
    }

    pub fn get(&self, id: Uuid) -> Result<Arc<Recorder>> {
        self.0
            .lock()
            .ok()
            .and_then(|entries| entries.get(&id)?.upgrade())
            .context("终端已断开")
    }

    pub fn stop_all(&self) {
        let active: Vec<_> = self
            .0
            .lock()
            .map(|mut entries| entries.drain().filter_map(|(_, v)| v.upgrade()).collect())
            .unwrap_or_default();
        for recorder in active {
            recorder.stop()
        }
    }
}

impl Recorder {
    pub fn start(self: &Arc<Self>, dir: PathBuf, settings: LogSettings) -> Result<()> {
        let mut active = self
            .active
            .lock()
            .map_err(|_| anyhow::anyhow!("日志状态不可用"))?;
        ensure!(active.is_none(), "当前会话已在记录");
        let (input, rx) = sync_channel(256);
        let source = self.source.clone();
        let weak = Arc::downgrade(self);
        let worker = thread::Builder::new()
            .name("terminal-log".into())
            .spawn(move || {
                let result =
                    Writer::new(dir, source, &settings).and_then(|writer| record(rx, writer));
                if let Err(error) = result
                    && let Some(recorder) = weak.upgrade()
                {
                    if let Ok(mut slot) = recorder.active.lock()
                        && slot
                            .as_ref()
                            .is_some_and(|r| r.worker.thread().id() == thread::current().id())
                    {
                        slot.take();
                    }
                    let _ = recorder
                        .channel
                        .send(Event::RecordingError(format!("会话日志写入失败：{error}")));
                }
            })?;
        *active = Some(Recording { input, worker });
        self.channel.send(Event::Recording(true))
    }

    fn output(&self, data: &[u8]) {
        if let Ok(mut slot) = self.active.lock()
            && let Some(r) = slot.as_ref()
            && r.input.try_send((Local::now(), data.to_vec())).is_err()
        {
            slot.take();
            let _ = self
                .channel
                .send(Event::RecordingError("日志写入积压，已停止记录".into()));
        }
    }

    pub fn stop(&self) {
        let Some(recording) = self.active.lock().ok().and_then(|mut slot| slot.take()) else {
            return;
        };
        drop(recording.input);
        let _ = recording.worker.join();
        let _ = self.channel.send(Event::Recording(false));
    }
}

// The parser and redaction state span transport chunks, including split UTF-8 and ANSI sequences.
#[derive(Default)]
struct Lines {
    text: String,
    ready: Vec<String>,
    private_key: bool,
    overflow: bool,
}

impl Lines {
    fn finish(&mut self) {
        let line = std::mem::take(&mut self.text);
        let key =
            self.private_key || (line.contains("-----BEGIN ") && line.contains("PRIVATE KEY-----"));
        self.private_key =
            key && !(line.contains("-----END ") && line.contains("PRIVATE KEY-----"));
        let clean = if key {
            "[私钥已隐藏]".to_string()
        } else if self.overflow {
            "[超长行已省略]".to_string()
        } else {
            redact(&line)
        };
        self.overflow = false;
        self.ready.push(clean);
    }
}

impl vte::Perform for Lines {
    fn print(&mut self, c: char) {
        if self.text.len() >= 64 * 1024 {
            self.overflow = true
        } else if !c.is_control() {
            self.text.push(c)
        }
    }
    fn execute(&mut self, byte: u8) {
        match byte {
            b'\n' => self.finish(),
            b'\t' => self.print(' '),
            8 => {
                self.text.pop();
            }
            _ => {}
        }
    }
}

fn record(rx: Receiver<Chunk>, mut writer: Writer) -> Result<()> {
    let mut parser = vte::Parser::new();
    let mut lines = Lines::default();
    let mut last = Local::now();
    for (at, data) in rx {
        last = at;
        parser.advance(&mut lines, &data);
        for line in lines.ready.drain(..) {
            writer.append(at, &line)?
        }
    }
    if !lines.text.is_empty() {
        lines.finish();
        writer.append(last, &lines.ready[0])?;
    }
    Ok(())
}
