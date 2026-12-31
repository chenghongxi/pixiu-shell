use crate::features::{security::redact, settings::LogSettings};
use anyhow::{Context, Result, ensure};
use chrono::{DateTime, Local, NaiveDate};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, ErrorKind, Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use uuid::Uuid;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Source {
    pub session: Uuid,
    pub host_id: Option<Uuid>,
    pub host: String,
}

#[derive(Serialize, Deserialize)]
struct Header {
    source: Source,
    log: Uuid,
    part: u32,
    started: i64,
}

impl Header {
    fn filename(&self) -> String {
        format!("pixiu-{}-{}-{:08}.log", self.started, self.log, self.part)
    }
}

pub(super) fn directory(database: &Path, settings: &LogSettings) -> PathBuf {
    let base = if settings.directory.is_empty() {
        database.parent().unwrap_or(database)
    } else {
        Path::new(&settings.directory)
    };
    base.join("pixiu-session-logs")
}

fn parts(dir: &Path) -> Result<Vec<PathBuf>> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let mut files = Vec::new();
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("pixiu-") && name.ends_with(".log") && entry.file_type()?.is_file() {
            files.push(entry.path());
        }
    }
    files.sort_unstable_by(|a, b| b.cmp(a));
    Ok(files)
}

fn open_part(path: &Path) -> Result<Option<(Header, BufReader<File>)>> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let mut reader = BufReader::new(file);
    let mut bytes = Vec::new();
    reader.by_ref().take(8192).read_until(b'\n', &mut bytes)?;
    let Ok(header) = serde_json::from_slice::<Header>(&bytes) else {
        return Ok(None);
    };
    Ok(
        (path.file_name().and_then(|n| n.to_str()) == Some(header.filename().as_str()))
            .then_some((header, reader)),
    )
}

pub(super) fn prune(dir: &Path, days: u16) -> Result<()> {
    let keep = Duration::from_secs(u64::from(days.max(1)) * 86400);
    for path in parts(dir)? {
        let meta = fs::symlink_metadata(&path)?;
        if meta.is_file()
            && meta.modified()?.elapsed().is_ok_and(|age| age > keep)
            && open_part(&path)?.is_some()
        {
            fs::remove_file(path)?;
        }
    }
    Ok(())
}

pub(super) struct Writer {
    dir: PathBuf,
    header: Header,
    day: NaiveDate,
    line: u64,
    size: u64,
    limit: u64,
    days: u16,
    file: File,
}

fn create(dir: &Path, header: &Header) -> Result<(File, u64)> {
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .write(true)
        .create_new(true)
        .open(dir.join(header.filename()))?;
    let line = serde_json::to_string(header)? + "\n";
    file.write_all(line.as_bytes())?;
    Ok((file, line.len() as u64))
}

impl Writer {
    pub fn new(dir: PathBuf, source: Source, settings: &LogSettings) -> Result<Self> {
        fs::create_dir_all(&dir).context("无法创建会话日志目录")?;
        ensure!(
            !fs::symlink_metadata(&dir)?.is_symlink(),
            "日志目录不能为符号链接"
        );
        prune(&dir, settings.retention_days)?;
        let now = Local::now();
        let header = Header {
            source,
            log: Uuid::new_v4(),
            part: 0,
            started: now.timestamp_millis(),
        };
        let (file, size) = create(&dir, &header)?;
        Ok(Self {
            dir,
            header,
            day: now.date_naive(),
            line: 0,
            size,
            limit: u64::from(settings.max_mb.max(1)) * 1024 * 1024,
            days: settings.retention_days,
            file,
        })
    }

    pub fn append(&mut self, at: DateTime<Local>, text: &str) -> Result<()> {
        self.line += 1;
        let row = format!("{}\t{}\t{}\n", at.timestamp_millis(), self.line, text);
        let day = at.date_naive();
        if self.day != day || self.size + row.len() as u64 > self.limit {
            if self.day != day {
                prune(&self.dir, self.days)?;
            }
            self.day = day;
            self.header.part += 1;
            (self.file, self.size) = create(&self.dir, &self.header)?;
        }
        self.file.write_all(row.as_bytes())?;
        self.size += row.len() as u64;
        Ok(())
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct LogQuery {
    host: String,
    keyword: String,
    from: Option<i64>,
    until: Option<i64>,
    log: Option<Uuid>,
    session: Option<Uuid>,
    first_line: Option<u64>,
    last_line: Option<u64>,
    offset: usize,
    page_size: Option<usize>,
}

#[derive(Serialize)]
struct Row {
    #[serde(flatten)]
    source: Source,
    log: Uuid,
    at: i64,
    line: u64,
    text: String,
}

#[derive(Serialize)]
pub(crate) struct LogPage {
    directory: PathBuf,
    rows: Vec<Row>,
    total: usize,
}

pub(super) fn search(dir: PathBuf, settings: &LogSettings, query: LogQuery) -> Result<LogPage> {
    ensure!(
        query.keyword.len() <= 1024 && query.host.len() <= 256,
        "查询条件过长"
    );
    let mut page = LogPage {
        directory: dir,
        rows: Vec::new(),
        total: 0,
    };
    let dir = &page.directory;
    if !dir.try_exists()? {
        return Ok(page);
    }
    ensure!(
        !fs::symlink_metadata(dir)?.is_symlink(),
        "日志目录不能为符号链接"
    );
    prune(dir, settings.retention_days)?;
    let host = query.host.trim().to_lowercase();
    let keyword = query.keyword.trim().to_lowercase();
    let slice = query.session.is_some();
    if slice {
        ensure!(
            query.log.is_some()
                && query.offset == 0
                && keyword.is_empty()
                && (matches!((query.first_line, query.last_line), (Some(a), Some(b)) if a > 0 && a <= b)
                    || matches!((query.from, query.until), (Some(a), Some(b)) if a <= b)),
            "请选择同一次记录中的有效行段或时间范围"
        );
    }
    let page_size = query.page_size.unwrap_or(10).clamp(1, 100);
    let mut bytes = 0;
    let log_name = query.log.map(|id| format!("-{id}-"));
    for path in parts(dir)? {
        if log_name.as_ref().is_some_and(|name| {
            !path
                .file_name()
                .is_some_and(|file| file.to_string_lossy().contains(name))
        }) {
            continue;
        }
        let Some((header, mut reader)) = open_part(&path)? else {
            continue;
        };
        if query.log.is_some_and(|id| id != header.log)
            || query.session.is_some_and(|id| id != header.source.session)
            || (!host.is_empty()
                && !header.source.host.to_lowercase().contains(&host)
                && !header.source.session.to_string().starts_with(&host))
            || query.until.is_some_and(|end| header.started > end)
        {
            continue;
        }
        let mut row = String::new();
        loop {
            row.clear();
            if reader.by_ref().take(128 * 1024).read_line(&mut row)? == 0 || !row.ends_with('\n') {
                break;
            }
            let mut fields = row.trim_end_matches('\n').splitn(3, '\t');
            let (Some(at), Some(line), Some(text)) = (
                fields.next().and_then(|v| v.parse::<i64>().ok()),
                fields.next().and_then(|v| v.parse::<u64>().ok()),
                fields.next(),
            ) else {
                continue;
            };
            if query.from.is_some_and(|start| at < start)
                || query.until.is_some_and(|end| at > end)
                || query.first_line.is_some_and(|first| line < first)
                || query.last_line.is_some_and(|last| line > last)
                || (!keyword.is_empty() && !text.to_lowercase().contains(&keyword))
            {
                continue;
            }
            page.total += 1;
            if slice {
                bytes += text.len();
                ensure!(
                    page.total <= 10_000 && bytes <= 4 * 1024 * 1024,
                    "所选日志超过 10,000 行或 4 MiB，请缩小分析范围"
                );
            } else if page.total <= query.offset || page.rows.len() == page_size {
                continue;
            }
            page.rows.push(Row {
                source: header.source.clone(),
                log: header.log,
                at,
                line,
                text: text.into(),
            });
        }
    }
    if slice {
        page.rows.sort_unstable_by_key(|row| row.line);
    }
    Ok(page)
}

pub(crate) fn export_text(path: &Path, text: &str) -> Result<()> {
    ensure!(
        !text.trim().is_empty() && text.len() <= 32 * 1024 * 1024,
        "导出内容为空或超过 32 MiB，请缩小选区"
    );
    let mut file = tempfile::NamedTempFile::new_in(path.parent().context("导出路径无效")?)?;
    file.write_all(redact(text).as_bytes())?;
    file.persist(path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        features::terminal::{Event, recording::Recorders},
        infra::events::EventSink,
    };

    fn source() -> Source {
        Source {
            session: Uuid::new_v4(),
            host_id: Some(Uuid::new_v4()),
            host: "node-a".into(),
        }
    }

    #[test]
    fn recording_is_scoped_to_each_connection_and_masks_streamed_output() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let db = tmp.path().join("state.db");
        let first = source();
        let second = Source {
            session: Uuid::new_v4(),
            ..first.clone()
        };
        let settings = LogSettings {
            auto_hosts: vec![first.host_id.unwrap()],
            ..Default::default()
        };
        let dir = directory(&db, &settings);
        let recorders = Recorders::default();
        let attach =
            |src, settings| recorders.attach(src, EventSink::new(|_| Ok(())), &db, settings);
        let a = attach(first.clone(), Some(&settings));
        let b = attach(second.clone(), Some(&settings));
        let c = attach(source(), Some(&settings));
        c.send(Event::Output(b"disabled\n".to_vec()))?;
        for piece in "你好\x1b[31m token=HIDDEN\x1b[0m\r\n-----BEGIN PRIVATE KEY-----\nHIDDEN\n-----END PRIVATE KEY-----\nlast".as_bytes().chunks(2) {
            a.send(Event::Output(piece.to_vec()))?;
        }
        b.send(Event::Output(b"other\n".to_vec()))?;
        a.send(Event::Closed)?;
        b.send(Event::Closed)?;
        let page = search(dir.clone(), &settings, LogQuery::default())?;
        assert_eq!(page.rows.len(), 6);
        assert!(page.rows.iter().all(|r| !r.text.contains("HIDDEN")));
        let a: Vec<_> = page
            .rows
            .iter()
            .filter(|r| r.source.session == first.session)
            .collect();
        assert_eq!(a[0].text, "你好 [凭据已隐藏]");
        assert_eq!(a[4].text, "last");
        let b = search(
            dir,
            &settings,
            LogQuery {
                host: second.session.to_string(),
                keyword: "OTHER".into(),
                ..Default::default()
            },
        )?;
        assert_eq!(b.rows.len(), 1);
        assert_ne!(b.rows[0].log, a[0].log);
        Ok(())
    }

    #[test]
    fn log_slice_keeps_source_and_order_across_parts() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path().to_path_buf();
        let settings = LogSettings::default();
        let src = source();
        let mut writer = Writer::new(dir.clone(), src.clone(), &settings)?;
        let now = Local::now();
        for n in 0..4 {
            writer.append(now + chrono::Duration::seconds(n), &format!("row {n}"))?;
            writer.limit = writer.size;
        }
        Writer::new(dir.clone(), src.clone(), &settings)?.append(now, "other log")?;
        let query = || LogQuery {
            session: Some(src.session),
            log: Some(writer.header.log),
            ..Default::default()
        };
        let read = |q| search(dir.clone(), &settings, q);
        let lines = || LogQuery {
            first_line: Some(2),
            last_line: Some(3),
            ..query()
        };
        let rows = read(lines())?.rows;
        assert_eq!(rows.iter().map(|r| r.line).collect::<Vec<_>>(), [2, 3]);
        let window = read(LogQuery {
            from: Some(now.timestamp_millis()),
            until: Some(now.timestamp_millis() + 1000),
            ..query()
        })?;
        assert_eq!(window.total, 2);
        assert!(read(query()).is_err());
        assert_eq!(
            read(LogQuery {
                session: Some(Uuid::new_v4()),
                ..lines()
            })?
            .total,
            0
        );
        Ok(())
    }

    #[test]
    fn pagination_counts_filtered_rows_without_skipping_long_lines() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path().to_path_buf();
        let settings = LogSettings::default();
        let mut writer = Writer::new(dir.clone(), source(), &settings)?;
        let text = format!("match {}", "x".repeat(60 * 1024));
        for _ in 0..13 {
            writer.append(Local::now(), "other")?;
            writer.append(Local::now(), &text)?;
        }
        let mut lines = Vec::new();
        for offset in [0, 11, 22] {
            let page = search(
                dir.clone(),
                &settings,
                LogQuery {
                    keyword: "MATCH".into(),
                    offset,
                    page_size: Some(11),
                    ..Default::default()
                },
            )?;
            assert_eq!(page.total, 13);
            assert_eq!(page.rows.len(), 13usize.saturating_sub(offset).min(11));
            lines.extend(page.rows.into_iter().map(|row| row.line));
        }
        assert_eq!(lines, (2..=26).step_by(2).collect::<Vec<u64>>());
        Ok(())
    }

    #[test]
    fn rotates_and_expires_only_own_files() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let settings = LogSettings::default();
        let dir = tmp.path().to_path_buf();
        let mut writer = Writer::new(dir.clone(), source(), &settings)?;
        let now = Local::now();
        writer.append(now, "first")?;
        writer.limit = writer.size;
        writer.append(now, "second")?;
        writer.limit = u64::MAX;
        let tomorrow = now + chrono::Duration::days(1);
        writer.append(tomorrow, "third")?;
        drop(writer);
        let paths = parts(&dir)?;
        assert_eq!(paths.len(), 3);
        let results = search(
            dir.clone(),
            &settings,
            LogQuery {
                from: Some(tomorrow.timestamp_millis()),
                ..Default::default()
            },
        )?;
        assert_eq!(results.rows.len(), 1);
        assert_eq!(results.rows[0].line, 3);
        let keep = dir.join("pixiu-unrelated.log");
        fs::write(&keep, "untouched")?;
        for path in [&keep, &paths[2]] {
            File::options()
                .write(true)
                .open(path)?
                .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1_000_000_000))?;
        }
        prune(&dir, 1)?;
        assert!(keep.exists() && !paths[2].exists() && paths[0].exists());
        Ok(())
    }

    #[test]
    fn unavailable_directory_does_not_interrupt_output() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let db = tmp.path().join("state.db");
        let src = source();
        let settings = LogSettings {
            auto_hosts: vec![src.host_id.unwrap()],
            ..Default::default()
        };
        fs::write(directory(&db, &settings), "not a directory")?;
        let (tx, rx) = std::sync::mpsc::channel();
        let events = Recorders::default().attach(
            src,
            EventSink::new(move |event| Ok(tx.send(event)?)),
            &db,
            Some(&settings),
        );
        assert!(matches!(
            rx.recv_timeout(Duration::from_secs(3))?,
            Event::Recording(true)
        ));
        assert!(matches!(
            rx.recv_timeout(Duration::from_secs(3))?,
            Event::RecordingError(_)
        ));
        events.send(Event::Output(b"ok".to_vec()))?;
        assert!(
            matches!(rx.recv_timeout(Duration::from_secs(3))?,Event::Output(data) if data == b"ok")
        );
        Ok(())
    }
}
