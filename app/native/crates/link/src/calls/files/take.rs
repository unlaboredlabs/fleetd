//! A file kept on this computer: opened in its app from a folder of its own, saved where the person said, or put in
//! Downloads. It streams from the workspace's link into a file beside its place and goes there once it is whole, so a
//! cut one never stands under its name (app/desktop: src/main/files.ts).

use std::fs::{DirBuilder, File, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::os::unix::fs::{DirBuilderExt, FileExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::Receiver;
use std::time::Duration;

use super::kind::{numbered, opened_name, safe_name};
use super::source::Fault;
use crate::http;
use crate::space::random_id;

/// Where a file goes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum To {
    /// To be opened in this computer's app for it.
    Open,
    Downloads,
    Save(PathBuf),
}

/// How a cut download goes on: how often, and the wait before each.
const RESUMES: u32 = 5;
/// Opened files are kept this long after the last was opened: their app may still have them.
const KEPT: Duration = Duration::from_secs(24 * 3600);
const CUT: Fault = Fault::Says("The download was cut off again and again.");
const OPENED: &str = "fleetd-native-";

/// What a transfer and the area tell each other while it runs.
#[derive(Clone, Default)]
pub struct Shared {
    pub done: Arc<AtomicU64>,
    pub stop: Arc<AtomicBool>,
}

impl Shared {
    fn stopped(&self) -> bool {
        self.stop.load(Ordering::Relaxed)
    }
}

/// How a transfer's thread ended.
pub enum End {
    Kept(PathBuf),
    /// The link has expired: a fresh one, and on from the same byte.
    Stale(Part),
    /// Not a byte came from there: in pieces over the socket.
    Nothing(Part),
    Failed(Fault),
    Stopped,
}

/// A file until it is whole. Dropped before, nothing is left of it.
pub struct Part {
    file: File,
    path: PathBuf,
    place: Place,
    at: u64,
    tries: u32,
}

enum Place {
    At(PathBuf),
    /// The first free name in this folder.
    Free(PathBuf, String),
    Kept,
}

impl Drop for Part {
    fn drop(&mut self) {
        if !matches!(self.place, Place::Kept) {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

impl Part {
    pub fn begin(to: &To, name: &str, mime: &str) -> Result<Part, Fault> {
        let place = match to {
            To::Open => {
                let folder = folder(&std::env::temp_dir())?;
                Place::At(folder.join(opened_name(name, mime)))
            }
            To::Save(path) => Place::At(path.clone()),
            To::Downloads => {
                let folder = downloads();
                std::fs::create_dir_all(&folder)?;
                Place::Free(folder, safe_name(name, mime))
            }
        };
        let folder = match &place {
            Place::At(path) => path.parent().unwrap_or(Path::new("/")),
            Place::Free(folder, _) => folder,
            Place::Kept => Path::new("/"),
        };
        let path = folder.join(format!(".fleetd-{}.download", random_id()));
        // Saved, it is a file like any other of the person's; opened, it is nobody else's.
        let mode = if *to == To::Open { 0o600 } else { 0o666 };
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .open(&path)?;
        Ok(Part {
            file,
            path,
            place,
            at: 0,
            tries: 0,
        })
    }

    /// It is whole: to its place.
    fn whole(mut self) -> End {
        let to = match std::mem::replace(&mut self.place, Place::Kept) {
            Place::At(path) => Ok(path),
            Place::Free(folder, name) => claim(&folder, &name),
            Place::Kept => Ok(self.path.clone()),
        };
        let moved = to.and_then(|to| std::fs::rename(&self.path, &to).map(|()| to));
        match moved {
            Ok(to) => End::Kept(to),
            Err(e) => {
                let _ = std::fs::remove_file(&self.path);
                End::Failed(e.into())
            }
        }
    }

    /// From `url`, on from where it stopped, `size` bytes in all.
    pub fn fetch(mut self, url: &str, size: u64, shared: &Shared) -> End {
        loop {
            if shared.stopped() {
                return End::Stopped;
            }
            let from = self.at;
            if let Err(e) = self.file.seek(SeekFrom::Start(from)) {
                return End::Failed(e.into());
            }
            shared.done.store(from, Ordering::Relaxed);
            let mut to = Counted {
                file: &mut self.file,
                done: &shared.done,
                refused: None,
            };
            let got = http::fetch(url, from, size, &mut to, &|| shared.stopped());
            if let Some(e) = to.refused {
                return End::Failed(e.into());
            }
            self.at = shared.done.load(Ordering::Relaxed);
            let status = got.as_ref().map_or(0, |g| g.status);
            match status {
                _ if shared.stopped() => return End::Stopped,
                // The whole again, where only the rest was asked for: from its start.
                200 if from > 0 => {
                    self.at = 0;
                    if let Err(e) = self.file.set_len(0) {
                        return End::Failed(e.into());
                    }
                }
                200 | 206 if self.at == size => return self.whole(),
                _ if self.at == 0 => return End::Nothing(self),
                _ => {}
            }
            self.tries += 1;
            if self.tries > RESUMES {
                return End::Failed(CUT);
            }
            if matches!(status, 401 | 403 | 404 | 410) {
                return End::Stale(self);
            }
            for _ in 0..(5 << (self.tries - 1)).min(20) {
                if !shared.stopped() {
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        }
    }

    /// From pieces, in whichever order they come, until all of `size` is here.
    pub fn pieces(self, pieces: &Receiver<(u64, Vec<u8>, u64)>, shared: &Shared) -> End {
        let mut done = 0;
        shared.done.store(0, Ordering::Relaxed);
        while let Ok((at, data, size)) = pieces.recv() {
            if let Err(e) = self.file.write_all_at(&data, at) {
                return End::Failed(e.into());
            }
            done += data.len() as u64;
            shared.done.store(done, Ordering::Relaxed);
            if done >= size {
                return self.whole();
            }
        }
        End::Stopped
    }
}

struct Counted<'a> {
    file: &'a mut File,
    done: &'a AtomicU64,
    refused: Option<std::io::Error>,
}

impl Write for Counted<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        match self.file.write(bytes) {
            Ok(n) => {
                self.done.fetch_add(n as u64, Ordering::Relaxed);
                Ok(n)
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => Err(e),
            Err(e) => {
                let why = std::io::Error::new(e.kind(), e.to_string());
                self.refused = Some(e);
                Err(why)
            }
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// The first of `name`, `name (1)`, … that nobody has, taken with an empty file.
fn claim(folder: &Path, name: &str) -> std::io::Result<PathBuf> {
    let mut n = 0;
    loop {
        let path = folder.join(numbered(name, n));
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(_) => return Ok(path),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && n < 10_000 => n += 1,
            Err(e) => return Err(e),
        }
    }
}

/// A new folder under `temp` that only this person can read; the ones of a day ago go.
fn folder(temp: &Path) -> std::io::Result<PathBuf> {
    for old in std::fs::read_dir(temp).into_iter().flatten().flatten() {
        let ours = old.file_name().to_string_lossy().starts_with(OPENED);
        // Not through a link somebody else put there.
        let meta = old.metadata().ok().filter(|m| ours && m.is_dir());
        let age = meta.and_then(|m| m.modified().ok()?.elapsed().ok());
        if age.is_some_and(|a| a > KEPT) {
            let _ = std::fs::remove_dir_all(old.path());
        }
    }
    let folder = temp.join(format!("{OPENED}{}", random_id()));
    DirBuilder::new().mode(0o700).create(&folder)?;
    Ok(folder)
}

/// Where this person's downloads go: on Linux as the desktop's own settings say.
pub fn downloads() -> PathBuf {
    let home = PathBuf::from(std::env::var_os("HOME").unwrap_or_default());
    let config = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from);
    let config = config.unwrap_or_else(|| home.join(".config"));
    let said = if cfg!(target_os = "linux") {
        std::fs::read_to_string(config.join("user-dirs.dirs")).ok()
    } else {
        None
    };
    said.and_then(|s| said_downloads(&s, &home))
        .unwrap_or_else(|| home.join("Downloads"))
}

fn said_downloads(dirs: &str, home: &Path) -> Option<PathBuf> {
    let line = |l: &str| Some(l.trim().strip_prefix("XDG_DOWNLOAD_DIR=")?.to_owned());
    let said = dirs.lines().rev().find_map(line)?;
    let said = said.trim_matches('"');
    match said.strip_prefix("$HOME") {
        Some(rest) => Some(home.join(rest.trim_start_matches('/'))),
        None => Some(PathBuf::from(said)).filter(|p| p.is_absolute()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> PathBuf {
        folder(&std::env::temp_dir()).unwrap()
    }

    #[test]
    fn the_downloads_folder_is_the_desktops() {
        let home = Path::new("/home/mara");
        let read = |s: &str| said_downloads(s, home);
        let said = "# made by xdg-user-dirs\nXDG_DOWNLOAD_DIR=\"$HOME/Hentet\"\n";
        assert_eq!(read(said), Some(home.join("Hentet")));
        assert_eq!(read("XDG_DOWNLOAD_DIR=\"/data/in\""), Some("/data/in".into()));
        assert_eq!(read("XDG_MUSIC_DIR=\"$HOME/m\""), None);
    }

    #[test]
    fn a_file_stands_under_its_name_only_once_it_is_whole() {
        let dir = temp();
        let place = dir.join("harbour.csv");
        std::fs::write(&place, "the one before").unwrap();
        let left = || std::fs::read_dir(&dir).unwrap().count();
        let part = |to| Part::begin(&to, "harbour.csv", "text/csv").unwrap();

        let (send, pieces) = std::sync::mpsc::channel();
        send.send((4, b"b,2".to_vec(), 7)).unwrap();
        drop(send);
        let cut = part(To::Save(place.clone()));
        assert_eq!(left(), 2);
        assert!(matches!(cut.pieces(&pieces, &Shared::default()), End::Stopped));
        assert_eq!(left(), 1, "nothing is left of a cut one");
        assert_eq!(std::fs::read(&place).unwrap(), b"the one before");

        let (send, pieces) = std::sync::mpsc::channel();
        send.send((4, b"b,2".to_vec(), 7)).unwrap();
        send.send((0, b"a,1\n".to_vec(), 7)).unwrap();
        let end = part(To::Save(place.clone())).pieces(&pieces, &Shared::default());
        assert!(matches!(end, End::Kept(p) if p == place));
        assert_eq!(std::fs::read(&place).unwrap(), b"a,1\nb,2");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_name_that_is_taken_gets_a_number() {
        let dir = temp();
        assert_eq!(claim(&dir, "pebble.png").unwrap(), dir.join("pebble.png"));
        assert_eq!(claim(&dir, "pebble.png").unwrap(), dir.join("pebble (1).png"));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
