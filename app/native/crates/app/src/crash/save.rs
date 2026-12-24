//! Small files written off the window's thread: the newest contents of each at once, then at most ten times a second.
//! Each is replaced whole, so a crash in the middle leaves the one before.

use std::fs::{DirBuilder, OpenOptions, remove_file, rename};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, TryLockError};
use std::thread::Thread;
use std::time::Duration;

/// `None` removes the file.
type Job = (PathBuf, Option<Vec<u8>>);

static WAITING: Mutex<Vec<Job>> = Mutex::new(Vec::new());
/// Held while writing, so what quits or crashes never writes beside the thread.
static WRITING: Mutex<()> = Mutex::new(());
static WRITER: OnceLock<Option<Thread>> = OnceLock::new();

pub fn save(file: PathBuf, contents: Option<Vec<u8>>) {
    if let Ok(mut waiting) = WAITING.lock() {
        waiting.retain(|(other, _)| *other != file);
        waiting.push((file, contents));
    }
    let writer = WRITER.get_or_init(|| {
        let thread = std::thread::Builder::new().name("save".into());
        thread.spawn(run).ok().map(|h| h.thread().clone())
    });
    match writer {
        Some(writer) => writer.unpark(),
        None => flush(),
    }
}

fn run() {
    loop {
        if write_all() {
            std::thread::sleep(Duration::from_millis(100));
        } else {
            std::thread::park();
        }
    }
}

fn write_all() -> bool {
    let Ok(_writing) = WRITING.lock() else {
        return false;
    };
    let jobs = WAITING.lock().map(|mut w| std::mem::take(&mut *w));
    let jobs = jobs.unwrap_or_default();
    jobs.iter().for_each(write);
    !jobs.is_empty()
}

fn write((file, contents): &Job) {
    let done = match contents {
        Some(contents) => replace(file, contents),
        None => remove_file(file),
    };
    if let Err(e) = done
        && e.kind() != std::io::ErrorKind::NotFound
    {
        super::log::note(&format!("couldn't save {}: {e}", file.display()));
    }
}

fn replace(file: &Path, contents: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        super::log::private(DirBuilder::new().recursive(true)).create(dir)?;
    }
    let next = file.with_extension("new");
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(&next)?.write_all(contents)?;
    rename(next, file)
}

/// Writes what still waits, now. Also from a panic, which may hold a lock itself: it waits a little and no more.
pub fn flush() {
    for _ in 0..50 {
        match (WRITING.try_lock(), WAITING.try_lock()) {
            (Ok(_writing), Ok(mut waiting)) => {
                return std::mem::take(&mut *waiting).iter().for_each(write);
            }
            (Err(TryLockError::Poisoned(_)), _) | (_, Err(TryLockError::Poisoned(_))) => return,
            _ => std::thread::sleep(Duration::from_millis(10)),
        }
    }
}
