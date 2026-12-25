//! What this computer keeps of a workspace, so the list and the last chat are there before the hub answers, and offline:
//! a cache, never the truth. One folder a workspace, for this user only. A file that can't be read is as good as absent.
//!
//! - `list`: the bots with their last lines, one JSON object, written anew.
//! - `c/<chat>`: a chat, one line a message: its seq, a space, the hub's JSON as it came. A later line for a seq wins, so a
//!   new or changed message is one append. Line 0 says whether the hub has older ones.
//! - `a/<image>`: pictures as shown, the least lately used dropped first.
//! - `k/<name>`: what an area of `calls` last had, or has yet to tell the hub, in its own words.
//! - `out/<id>` and `out/<id>.<n>`: a message not yet with the hub, and its files.
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use crate::model::BotId;

/// A chat's newest messages kept.
const KEEP: usize = 200;
/// A chat's file is written anew past either.
const LOG_BYTES: u64 = 512 * 1024;
const LOG_LINES: usize = 2 * KEEP;
const CHATS: usize = 64;
const NOTES: usize = 256;
const IMAGES: u64 = 50 * 1024 * 1024;

pub struct Store {
    dir: PathBuf,
}

/// How much a chat's file holds, kept while it is written to.
#[derive(Clone, Copy, Debug, Default)]
pub struct Size {
    bytes: u64,
    lines: usize,
}

/// Messages of a chat as they were stored, oldest first.
#[derive(Default)]
pub struct Page {
    text: String,
    rows: Vec<(u64, u32, u32)>,
    /// Older ones exist, here or at the hub.
    pub more: bool,
}

impl Page {
    pub fn iter(&self) -> impl DoubleEndedIterator<Item = (u64, &str)> {
        self.rows
            .iter()
            .map(|(seq, from, to)| (*seq, &self.text[*from as usize..*to as usize]))
    }

    /// Without its oldest `n`.
    pub fn skip(&mut self, n: usize) {
        self.rows.drain(..n);
        self.more |= n > 0;
    }
}

/// A file name for a name the hub gave: it could hold anything.
fn name(of: &str) -> String {
    let digest = ring::digest::digest(&ring::digest::SHA256, of.as_bytes());
    let mut out = String::with_capacity(32);
    for b in &digest.as_ref()[..16] {
        for n in [b >> 4, b & 15] {
            out.push(char::from_digit(n as u32, 16).unwrap_or('0'));
        }
    }
    out
}

pub fn private_dir(dir: &Path) -> io::Result<()> {
    DirBuilder::new().recursive(true).mode(0o700).create(dir)
}

/// The whole file at once: written beside it and put in its place, readable by this user only.
pub fn write_whole(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let beside = path.with_extension("new");
    let _ = fs::remove_file(&beside);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&beside)?;
    file.write_all(bytes)?;
    drop(file);
    fs::rename(&beside, path)
}

fn text(path: &Path) -> Option<String> {
    let mut out = String::new();
    fs::File::open(path).ok()?.read_to_string(&mut out).ok()?;
    Some(out)
}

impl Store {
    pub fn open(dir: PathBuf) -> Self {
        for part in ["c", "a", "k", "out"] {
            let _ = private_dir(&dir.join(part));
        }
        Store { dir }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Everything of the workspace, gone.
    pub fn wipe(dir: &Path) -> io::Result<()> {
        match fs::remove_dir_all(dir) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }

    pub fn list(&self) -> Option<String> {
        text(&self.dir.join("list"))
    }

    pub fn save_list(&self, json: &str) {
        let _ = write_whole(&self.dir.join("list"), json.as_bytes());
    }

    fn chat(&self, bot: &BotId) -> PathBuf {
        self.dir
            .join("c")
            .join(name(&format!("{}/{}", bot.machine, bot.project)))
    }

    /// The newest `most` messages before `before`.
    pub fn page(&self, bot: &BotId, before: u64, most: usize) -> Page {
        text(&self.chat(bot)).map_or_else(Page::default, |t| read(t, before, most))
    }

    /// How much there is of a chat, about to be added to: a last line cut off is ended first.
    pub fn size(&self, bot: &BotId) -> Size {
        let path = self.chat(bot);
        let Some(text) = text(&path) else {
            return Size::default();
        };
        if !text.ends_with('\n') {
            let _ = append(&path, "\n");
        }
        Size {
            bytes: text.len() as u64,
            lines: text.lines().count(),
        }
    }

    /// Adds messages to a chat, or lines for ones that are gone (`None`), and keeps its file within bounds.
    pub fn append<'a>(
        &self,
        bot: &BotId,
        size: &mut Size,
        messages: impl Iterator<Item = (u64, Option<&'a str>)>,
    ) {
        let mut lines = String::new();
        for (seq, json) in messages {
            push(&mut lines, seq, json.unwrap_or("-"));
            size.lines += 1;
        }
        if lines.is_empty() {
            return;
        }
        let path = self.chat(bot);
        let _ = append(&path, &lines);
        size.bytes += lines.len() as u64;
        if size.bytes <= LOG_BYTES && size.lines <= LOG_LINES {
            return;
        }
        let page = self.page(bot, u64::MAX, KEEP);
        // Half of the bound, so the next append isn't the next rewrite.
        let mut held = 0;
        let kept = page
            .iter()
            .rev()
            .take_while(|(_, json)| {
                held += json.len() as u64;
                held <= LOG_BYTES / 2
            })
            .count();
        let from = page.rows.len() - kept;
        *size = self.replace(bot, page.more || from > 0, page.iter().skip(from));
    }

    /// The chat, whole, as just read.
    pub fn replace<'a>(
        &self,
        bot: &BotId,
        more: bool,
        messages: impl Iterator<Item = (u64, &'a str)>,
    ) -> Size {
        let mut out = String::from(if more { "0 more\n" } else { "0 all\n" });
        let mut size = Size { bytes: 0, lines: 1 };
        for (seq, json) in messages {
            push(&mut out, seq, json);
            size.lines += 1;
        }
        size.bytes = out.len() as u64;
        let _ = write_whole(&self.chat(bot), out.as_bytes());
        size
    }

    /// What was kept under this name.
    pub fn note(&self, of: &str) -> Option<String> {
        text(&self.dir.join("k").join(name(of)))
    }

    /// Whole, in the place of what was there; nothing is kept of an empty one.
    pub fn save_note(&self, of: &str, note: &str) {
        let path = self.dir.join("k").join(name(of));
        let _ = match note {
            "" => fs::remove_file(path),
            _ => write_whole(&path, note.as_bytes()),
        };
    }

    pub fn image(&self, id: &str) -> Option<Vec<u8>> {
        let path = self.dir.join("a").join(name(id));
        let bytes = fs::read(&path).ok()?;
        // Lately used: its time is what decides which goes first.
        let _ = fs::File::open(&path).and_then(|f| f.set_modified(std::time::SystemTime::now()));
        Some(bytes)
    }

    pub fn save_image(&self, id: &str, bytes: &[u8]) {
        let _ = write_whole(&self.dir.join("a").join(name(id)), bytes);
    }

    /// Drops the chats, notes and pictures not looked at for longest, past what is kept.
    pub fn trim(&self) {
        let listed = |part: &str| {
            let mut all: Vec<_> = fs::read_dir(self.dir.join(part))
                .into_iter()
                .flatten()
                .flatten()
                .filter_map(|e| {
                    let meta = e.metadata().ok()?;
                    Some((meta.modified().ok()?, meta.len(), e.path()))
                })
                .collect();
            all.sort_by_key(|e| std::cmp::Reverse(e.0));
            all
        };
        let chats = listed("c").into_iter().skip(CHATS);
        for (_, _, path) in chats.chain(listed("k").into_iter().skip(NOTES)) {
            let _ = fs::remove_file(path);
        }
        let images = listed("a");
        if images.iter().map(|i| i.1).sum::<u64>() > IMAGES {
            let mut held = 0;
            for (_, bytes, path) in images {
                held += bytes;
                if held > IMAGES / 5 * 4 {
                    let _ = fs::remove_file(path);
                }
            }
        }
    }

    /// The messages that wait to be sent, by the order they were written in.
    pub fn outbox(&self) -> Vec<String> {
        let mut all: Vec<_> = fs::read_dir(self.dir.join("out"))
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_none())
            .filter_map(|p| Some((fs::metadata(&p).ok()?.modified().ok()?, text(&p)?)))
            .collect();
        all.sort();
        all.into_iter().map(|(_, text)| text).collect()
    }

    fn out(&self, id: &str, file: Option<usize>) -> PathBuf {
        let path = self.dir.join("out").join(name(id));
        match file {
            Some(n) => path.with_extension(n.to_string()),
            None => path,
        }
    }

    pub fn save_out(&self, id: &str, json: &str) -> io::Result<()> {
        write_whole(&self.out(id, None), json.as_bytes())
    }

    pub fn save_file(&self, id: &str, n: usize, bytes: &[u8]) -> io::Result<()> {
        write_whole(&self.out(id, Some(n)), bytes)
    }

    /// A piece of a waiting message's file; shorter only at its end.
    pub fn file(&self, id: &str, n: usize, at: u64, most: usize) -> io::Result<Vec<u8>> {
        let mut file = fs::File::open(self.out(id, Some(n)))?;
        file.seek(SeekFrom::Start(at))?;
        let mut out = Vec::new();
        file.take(most as u64).read_to_end(&mut out)?;
        Ok(out)
    }

    pub fn drop_out(&self, id: &str, files: usize) {
        let _ = fs::remove_file(self.out(id, None));
        for n in 0..files {
            let _ = fs::remove_file(self.out(id, Some(n)));
        }
    }
}

fn append(path: &Path, lines: &str) -> io::Result<()> {
    OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(path)?
        .write_all(lines.as_bytes())
}

fn push(out: &mut String, seq: u64, json: &str) {
    // The hub's JSON has no line break outside its strings, and none in them that isn't escaped.
    if json.contains('\n') {
        return;
    }
    out.push_str(&seq.to_string());
    out.push(' ');
    out.push_str(json);
    out.push('\n');
}

fn read(text: String, before: u64, most: usize) -> Page {
    let mut rows: Vec<(u64, u32, u32)> = Vec::new();
    let mut more = false;
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        let from = at;
        at += line.len();
        // Without its end it was cut off.
        let Some((seq, json)) = line.strip_suffix('\n').and_then(|l| l.split_once(' ')) else {
            continue;
        };
        match seq.parse() {
            Ok(0) => more = json == "more",
            Ok(seq) => rows.push((
                seq,
                (from + line.len() - 1 - json.len()) as u32,
                (at - 1) as u32,
            )),
            Err(_) => {}
        }
    }
    // Nearly always in order already; of two for a seq the later stands.
    rows.sort_by_key(|r| (r.0, r.1));
    rows.dedup_by(|later, kept| {
        let same = later.0 == kept.0;
        if same {
            *kept = *later;
        }
        same
    });
    rows.retain(|(seq, from, to)| *seq < before && &text[*from as usize..*to as usize] != "-");
    if rows.len() > most {
        rows.drain(..rows.len() - most);
        more = true;
    }
    rows.shrink_to_fit();
    Page { text, rows, more }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// A folder of its own, gone with it.
    pub struct Temp(pub PathBuf);
    impl Temp {
        pub fn new(of: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("link-{of}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            private_dir(&dir).unwrap();
            Temp(dir)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_chat_keeps_its_newest_and_reads_past_a_torn_line() {
        let dir = Temp::new("store");
        let store = Store::open(dir.0.clone());
        let bot = BotId {
            machine: "../..".into(),
            project: "p".into(),
        };
        let mut size = store.replace(&bot, false, [(1, "a"), (2, "b"), (3, "c")].into_iter());
        store.append(
            &bot,
            &mut size,
            [(2, Some("B")), (4, Some("d")), (3, None)].into_iter(),
        );
        append(&store.chat(&bot), "5 torn").unwrap();
        let all = store.page(&bot, u64::MAX, 50);
        assert_eq!(
            all.iter().collect::<Vec<_>>(),
            [(1, "a"), (2, "B"), (4, "d")]
        );
        assert!(!all.more);
        let older = store.page(&bot, 4, 1);
        assert_eq!((older.iter().next(), older.more), (Some((2, "B")), true));

        for seq in 10..1000 {
            store.append(&bot, &mut size, std::iter::once((seq, Some("x"))));
        }
        let kept = store.page(&bot, u64::MAX, 9999);
        assert!(kept.more && kept.rows.len() <= LOG_LINES && size.lines <= LOG_LINES);
        assert_eq!(kept.iter().next_back(), Some((999, "x")));
        store.save_note("plan/../x", "[1]");
        assert_eq!(store.note("plan/../x").as_deref(), Some("[1]"));
        store.save_note("plan/../x", "");
        assert_eq!(store.note("plan/../x"), None);
        Store::wipe(&dir.0).unwrap();
        assert!(store.list().is_none() && !dir.0.exists());
    }
}
