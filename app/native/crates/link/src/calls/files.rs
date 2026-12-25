//! A bot's artifacts and the files of its chat: the list of both, an artifact with its versions, a file read to be
//! shown, and one opened or saved on this computer.
//!
//! A file on show is read by what shows it: `read` runs aside over what is held of the file and says the first bytes it
//! lacks; those are fetched, and it runs again. So a table's first rows, a workbook's one sheet and a picture whole are
//! the same few lines here. What the link cuts off goes on by itself once it is back.

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::sync::mpsc::{Sender, channel};
use std::time::Duration;

use super::{Desk, Reading};
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::BotId;
use crate::row::id_json;
use crate::wire;
use crate::wire::{Shape, Time, Wire};

pub mod kind;
mod source;
pub mod table;
mod take;
#[cfg(test)]
mod tests;
mod web;
mod xlsx;
mod zip;

pub use kind::Show;
use source::{FIRST, Fault, Fetch, Held, Ranged, TIMEOUT, down};
pub use table::Table;
pub use take::To;
pub(super) use take::downloads;
use take::{End, Part, Shared};
pub use web::Framed;
use xlsx::Workbook;

wire! {
    /// One kept version of an artifact.
    Version = "ArtifactVersion" {
        version "version": u64,
        title "title": String,
        /// `md` or `html`.
        format "format": String,
        by "by": String,
        at "at": Time,
        bytes "bytes": u64,
    }
    /// An artifact in the list.
    Summary = "ArtifactSummary" {
        name "name": String,
        newest "newest": Version,
    }
    /// A file of the chat in the list.
    Sent = "ChatFile" {
        id "attachmentId": String,
        name "name": String,
        mime "mime": String,
        bytes "bytes": u64,
        at "at": Time,
    }
    /// Both newest first, as the workspace sorts them.
    Listing = "ArtifactsListOutput" {
        artifacts "artifacts": Vec<Summary>,
        files "files": Vec<Sent>,
    }
    /// An artifact at one version.
    Artifact = "ArtifactGetOutput" {
        name "name": String,
        this "artifact": Version,
        content "content": String,
        versions "versions": Vec<Version>,
    }
    Link = "AttachmentLinkOutput" {
        name "name": String,
        mime "mime": String,
        bytes "bytes": u64,
        url "url": String,
    }
}

#[derive(Debug)]
pub enum Ask {
    /// A bot's artifacts and files; read again whenever they change, as long as it is among the last few asked for.
    List(BotId),
    /// One artifact, at its newest version when none is named: that one is read again when it changes.
    Artifact {
        bot: BotId,
        name: String,
        version: Option<u64>,
    },
    /// The artifact isn't on show any more.
    Left,
    /// One that is a web page, for this computer's browser: held apart there.
    Page(Arc<Artifact>),
    /// A file, to be shown by its kind.
    Look {
        bot: BotId,
        file: String,
        name: String,
        mime: String,
    },
    /// Another sheet of an open workbook.
    Sheet { file: String, sheet: usize },
    /// The file isn't on show any more.
    Close(String),
    Take {
        bot: BotId,
        file: String,
        name: String,
        mime: String,
        to: To,
    },
    Cancel(String),
}

/// Why something isn't here.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Trouble {
    /// The link is down. It is read by itself once it is back.
    Offline,
    /// This person may not see it.
    Forbidden(String),
    Says(String),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    Listed {
        bot: BotId,
        all: Result<Arc<Listing>, Trouble>,
    },
    Artifact {
        bot: BotId,
        name: String,
        /// The one asked for.
        version: Option<u64>,
        got: Result<Arc<Artifact>, Trouble>,
    },
    /// Where the browser finds a report, or why it can't.
    Page {
        name: String,
        at: Result<String, String>,
    },
    Looked {
        file: String,
        got: Result<Looked, Trouble>,
    },
    /// How far a file on its way is; `total` 0 while that isn't known.
    Taking { file: String, done: u64, total: u64 },
    /// Where it is now, or why not; no words when the person cancelled it.
    Took {
        file: String,
        to: To,
        result: Result<std::path::PathBuf, String>,
    },
}

/// A file as it is shown.
#[derive(Clone, Debug, PartialEq)]
pub struct Looked {
    pub show: Show,
    pub doc: Doc,
    /// The whole file's.
    pub size: u64,
    /// It is longer than what is shown: this many bytes are.
    pub cut: Option<u64>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Doc {
    Text(Arc<str>),
    /// Text that is whole and reads as JSON.
    Json(Arc<str>),
    Table(Arc<Table>),
    Book {
        sheets: Arc<[String]>,
        at: usize,
        table: Arc<Table>,
    },
    /// A picture's file, whole.
    Bytes(Arc<[u8]>),
}

/// What one view reads of a file at most: past it, the file's start is shown and said to be only that.
const TEXT_MOST: u64 = 1024 * 1024;
const TABLE_MOST: u64 = 4 * 1024 * 1024;
const JSON_MOST: u64 = 8 * 1024 * 1024;
/// The bots whose lists are kept fresh.
const LISTS: usize = 4;
/// A longer artifact isn't kept for when the link is down.
const KEEP_MOST: usize = 256 * 1024;
/// How often the window hears how far a file is.
const TICK: Duration = Duration::from_millis(100);

#[doc(hidden)]
pub enum Tag {
    List(BotId),
    Artifact,
    /// A piece of a look or a transfer, by their number.
    Look(u64, std::ops::Range<u64>),
    Read(u64, Box<Reader>, Result<Looked, Fault>),
    Link(u64),
    Piece(u64, std::ops::Range<u64>),
    Tick(u64),
    Ended(u64, End),
}

/// What reads a file, wherever it runs, with what it has of it.
#[doc(hidden)]
#[derive(Default)]
pub struct Reader {
    held: Held,
    name: String,
    mime: String,
    book: Option<Workbook>,
    sheet: usize,
}

struct Look {
    n: u64,
    bot: BotId,
    file: String,
    /// `None` while it reads.
    reader: Option<Box<Reader>>,
    fetch: Fetch,
    /// The sheet to read once it is done with another.
    next: Option<usize>,
}

struct Transfer {
    n: u64,
    bot: BotId,
    file: String,
    name: String,
    mime: String,
    to: To,
    shared: Shared,
    size: u64,
    told: u64,
    /// The file so far, while a fresh link is asked for.
    part: Option<Part>,
    /// In pieces.
    fetch: Fetch,
    pieces: Option<Sender<(u64, Vec<u8>, u64)>>,
    /// The link went before it was asked for.
    waits: bool,
}

impl Drop for Transfer {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::Relaxed);
    }
}

struct List {
    bot: BotId,
    reading: Reading,
    /// What the window has stands, but for what an event says.
    good: bool,
}

struct Open {
    bot: BotId,
    /// Empty once it isn't on show.
    name: String,
    version: Option<u64>,
    reading: Reading,
    good: bool,
}

#[derive(Default)]
pub struct Area {
    count: u64,
    /// The last asked for at the end.
    lists: Vec<List>,
    open: Option<Open>,
    looks: Vec<Look>,
    transfers: Vec<Transfer>,
    pages: web::Pages,
}

type Mine<'a> = &'a mut dyn Desk<Area>;

fn trouble(e: &CallError) -> Trouble {
    match &*e.code {
        "forbidden" => Trouble::Forbidden(e.message.clone()),
        _ if down(e) => Trouble::Offline,
        _ => Trouble::Says(e.message.clone()),
    }
}

fn unread<T>() -> Result<T, Trouble> {
    let says = "The workspace sent something this app can’t read. Update it.";
    Err(Trouble::Says(says.into()))
}

/// What was read last, to be shown while the link is down and until the next answer.
fn last<T: Wire>(desk: Mine<'_>, name: &str) -> Option<T> {
    T::wire(Json::parse_str(&desk.kept(name)?)?)
}

/// Keeps it, or drops what was kept of one that is gone or no longer for this person.
fn keep(desk: Mine<'_>, name: &str, answer: &Result<Json<'_>, CallError>) {
    match answer {
        Ok(json) if json.raw().len() <= KEEP_MOST => desk.keep(name, json.raw()),
        Err(e) if matches!(&*e.code, "not_found" | "forbidden") => desk.keep(name, ""),
        _ => {}
    }
}

fn list_name(bot: &BotId) -> String {
    format!("list/{}/{}", bot.machine, bot.project)
}

impl Open {
    /// Only the newest version is kept.
    fn kept(&self) -> Option<String> {
        let BotId { machine, project } = &self.bot;
        self.version.is_none().then(|| format!("artifact/{machine}/{project}/{}", self.name))
    }

    fn say(&self, desk: Mine<'_>, got: Result<Arc<Artifact>, Trouble>) {
        desk.say(Heard::Artifact {
            bot: self.bot.clone(),
            name: self.name.clone(),
            version: self.version,
            got,
        });
    }
}

fn read_list(desk: Mine<'_>, bot: &BotId) {
    let input = Obj::new().raw("projectRef", &id_json(bot)).end();
    desk.call("artifacts_list", &input, CALL_TIMEOUT, Tag::List(bot.clone()));
}

fn read_artifact(desk: Mine<'_>, open: &Open) {
    let input = Obj::new()
        .raw("projectRef", &id_json(&open.bot))
        .str("name", &open.name)
        .maybe(open.version, |o, v| o.num("version", v));
    desk.call("artifact_get", &input.end(), TIMEOUT, Tag::Artifact);
}

impl Look {
    fn say(&self, desk: Mine<'_>, got: Result<Looked, Trouble>) {
        let file = self.file.clone();
        desk.say(Heard::Looked { file, got });
    }

    fn fetch(&mut self, desk: Mine<'_>) {
        while let Some((input, part)) = self.fetch.next(&self.bot, &self.file) {
            desk.call("attachment_get", &input, TIMEOUT, Tag::Look(self.n, part));
        }
    }

    /// Reads on, over what is here, once nothing is on its way any more.
    fn read(&mut self, desk: Mine<'_>) {
        if !self.fetch.idle() {
            return self.fetch(desk);
        }
        let Some(mut reader) = self.reader.take() else {
            return;
        };
        if let Some(sheet) = self.next.take() {
            reader.sheet = sheet;
        }
        let n = self.n;
        desk.aside(
            "file",
            Box::new(move || {
                let got = reader.read();
                Tag::Read(n, reader, got)
            }),
        );
    }

    /// What `reader` lacks, or what it has read.
    fn came(&mut self, desk: Mine<'_>, mut reader: Box<Reader>, got: Result<Looked, Fault>) {
        let got = match got {
            Err(Fault::Need(range)) => {
                let lacks = reader.held.missing(range);
                self.reader = Some(reader);
                return match lacks {
                    Some(lacks) => {
                        self.fetch.want(lacks);
                        self.fetch(desk);
                    }
                    None => self.say(desk, Err(Trouble::Says(source::PARTIAL.words()))),
                };
            }
            got => got,
        };
        if reader.book.is_none() {
            reader.held.clear();
        }
        self.reader = Some(reader);
        if self.next.is_some() {
            return self.read(desk);
        }
        self.say(desk, got.map_err(|e| Trouble::Says(e.words())));
    }
}

impl Reader {
    fn start(&self, most: u64) -> Result<(Vec<u8>, Option<u64>), Fault> {
        let bytes = self.held.range(0, most)?;
        Ok((bytes, (self.held.size > most).then_some(most)))
    }

    fn read(&mut self) -> Result<Looked, Fault> {
        let show = Show::of(&self.name, &self.mime);
        let mut cut = None;
        let mut text = |most: u64| -> Result<String, Fault> {
            let (bytes, short) = self.start(most)?;
            cut = short;
            Ok(decoded(bytes))
        };
        let doc = match show {
            Show::Table(sep) => {
                let text = text(TABLE_MOST)?;
                let table = Table::delimited(&text, sep, table::MAX_ROWS, cut.is_some());
                Doc::Table(table.into())
            }
            Show::Json => {
                let text = text(JSON_MOST)?;
                if cut.is_none() && Json::parse_str(&text).is_some() {
                    Doc::Json(text.into())
                } else {
                    // Its start is only read, and as text.
                    let mut text = text;
                    if text.len() as u64 > TEXT_MOST {
                        text.truncate(text.floor_char_boundary(TEXT_MOST as usize));
                        cut = Some(TEXT_MOST);
                    }
                    Doc::Text(text.into())
                }
            }
            Show::Markdown | Show::Code(_) | Show::Text => Doc::Text(text(TEXT_MOST)?.into()),
            Show::Image | Show::Pdf | Show::App => {
                Doc::Bytes(self.held.range(0, self.held.size)?.into())
            }
            Show::Sheet => {
                let book = match self.book.take() {
                    Some(book) => book,
                    None => Workbook::open(&self.held)?,
                };
                let book = self.book.insert(book);
                let table = book.read(&self.held, self.sheet, table::MAX_ROWS)?;
                Doc::Book {
                    sheets: book.sheets.iter().map(|s| s.name.clone()).collect(),
                    at: self.sheet,
                    table: table.into(),
                }
            }
        };
        Ok(Looked {
            show,
            doc,
            size: self.held.size,
            cut,
        })
    }
}

/// A file that is whole in hand, read as a view reads it: for pictures and checks without a workspace.
pub fn look(name: &str, mime: &str, bytes: Vec<u8>, sheet: usize) -> Result<Looked, String> {
    let mut reader = Reader {
        name: name.into(),
        mime: mime.into(),
        sheet,
        ..Reader::default()
    };
    reader.held.size = bytes.len() as u64;
    reader.held.keep(0, bytes);
    reader.read().map_err(|e| e.words())
}

/// A text file's words: UTF-8, or UTF-16 by its mark. A letter cut in half at the end is left out.
fn decoded(bytes: Vec<u8>) -> String {
    let wide = |read: fn([u8; 2]) -> u16| {
        let units = bytes[2..].as_chunks().0.iter().map(|c| read(*c));
        char::decode_utf16(units)
            .map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER))
            .collect()
    };
    match bytes.get(..2) {
        Some([0xff, 0xfe]) => return wide(u16::from_le_bytes),
        Some([0xfe, 0xff]) => return wide(u16::from_be_bytes),
        _ => {}
    }
    let mut text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(e) if e.utf8_error().error_len().is_none() => {
            let whole = e.utf8_error().valid_up_to();
            let mut bytes = e.into_bytes();
            bytes.truncate(whole);
            String::from_utf8(bytes).unwrap_or_default()
        }
        Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
    };
    if text.starts_with('\u{feff}') {
        text.drain(..3);
    }
    text
}

impl Transfer {
    fn link(&mut self, desk: Mine<'_>) {
        self.waits = false;
        let input = source::input(&self.bot, &self.file).end();
        desk.call("attachment_link", &input, CALL_TIMEOUT, Tag::Link(self.n));
    }

    fn part(&mut self) -> Result<Part, Fault> {
        match self.part.take() {
            Some(part) => Ok(part),
            None => Part::begin(&self.to, &self.name, &self.mime),
        }
    }

    fn stream(&mut self, desk: Mine<'_>, link: &Link) -> Result<(), Fault> {
        let url = if link.url.contains("://") {
            link.url.clone()
        } else {
            format!("{}/{}", desk.address(), link.url.trim_start_matches('/'))
        };
        // The workspace's own word on what it is, over the one in the chat.
        self.name.clone_from(&link.name);
        self.mime.clone_from(&link.mime);
        self.size = link.bytes;
        let (part, shared, size) = (self.part()?, self.shared.clone(), link.bytes);
        self.run(desk, move || part.fetch(&url, size, &shared));
        Ok(())
    }

    fn in_pieces(&mut self, desk: Mine<'_>) -> Result<(), Fault> {
        let part = self.part()?;
        let (send, pieces) = channel();
        self.pieces = Some(send);
        // The first piece says how many more there are, also after a link had.
        self.size = 0;
        let shared = self.shared.clone();
        self.run(desk, move || part.pieces(&pieces, &shared));
        self.fetch = Fetch::default();
        self.fetch.want(0..FIRST);
        self.fetch(desk);
        Ok(())
    }

    fn run(&self, desk: Mine<'_>, run: impl FnOnce() -> End + Send + 'static) {
        let n = self.n;
        desk.aside("transfer", Box::new(move || Tag::Ended(n, run())));
    }

    fn fetch(&mut self, desk: Mine<'_>) {
        while let Some((input, part)) = self.fetch.next(&self.bot, &self.file) {
            desk.call("attachment_get", &input, TIMEOUT, Tag::Piece(self.n, part));
        }
    }

    fn piece(&mut self, part: std::ops::Range<u64>, answer: Json<'_>) -> Result<(), Fault> {
        let first = self.size == 0 && part.start == 0;
        let got = self.fetch.came(part, answer)?;
        if first && got.data.len() as u64 != got.size && got.size > FIRST {
            self.fetch.want(FIRST..got.size);
        }
        self.size = got.size;
        if let Some(pieces) = &self.pieces {
            let _ = pieces.send((got.at, got.data, got.size));
        }
        Ok(())
    }

    fn ended(&self, desk: Mine<'_>, result: Result<std::path::PathBuf, String>) {
        desk.say(Heard::Took {
            file: self.file.clone(),
            to: self.to.clone(),
            result,
        });
    }
}

impl Area {
    fn number(&mut self) -> u64 {
        self.count += 1;
        self.count
    }

    fn fail(&mut self, desk: Mine<'_>, n: u64, why: &Fault) {
        if let Some(i) = self.transfers.iter().position(|t| t.n == n) {
            self.transfers.remove(i).ended(desk, Err(why.words()));
        }
    }

    fn list(&mut self, desk: Mine<'_>, bot: &BotId) {
        if let Some(list) = self.lists.iter_mut().find(|l| l.bot == *bot)
            && list.reading.want()
        {
            read_list(desk, bot);
        }
    }

    fn looked(
        &mut self,
        desk: Mine<'_>,
        n: u64,
        part: std::ops::Range<u64>,
        answer: Result<Json<'_>, CallError>,
    ) {
        let Some(look) = self.looks.iter_mut().find(|l| l.n == n) else {
            return;
        };
        let json = match answer {
            Ok(json) => json,
            Err(e) => {
                if down(&e) {
                    look.fetch.lost(part);
                } else {
                    look.fetch = Fetch::default();
                }
                return look.say(desk, Err(trouble(&e)));
            }
        };
        let got = look.fetch.came(part, json);
        let Some(reader) = look.reader.as_mut() else {
            return;
        };
        match got {
            Ok(piece) => {
                if piece.data.len() as u64 == piece.size {
                    reader.held.clear();
                }
                reader.held.size = piece.size;
                reader.held.keep(piece.at, piece.data);
                (reader.name, reader.mime) = (piece.name, piece.mime);
                look.read(desk);
            }
            Err(e) => {
                look.fetch = Fetch::default();
                look.say(desk, Err(Trouble::Says(e.words())));
            }
        }
    }

    fn linked(&mut self, desk: Mine<'_>, n: u64, answer: Result<Json<'_>, CallError>) {
        let Some(t) = self.transfers.iter_mut().find(|t| t.n == n) else {
            return;
        };
        let did = match answer.map(Link::wire) {
            Ok(Some(link)) => t.stream(desk, &link),
            Err(e) if down(&e) => {
                t.waits = true;
                return;
            }
            Err(e) if matches!(&*e.code, "not_found" | "forbidden") => Err(Fault::Call(e)),
            // An older workspace gives none.
            Ok(None) | Err(_) => t.in_pieces(desk),
        };
        if let Err(e) = did {
            self.fail(desk, n, &e);
        }
    }

    fn end(&mut self, desk: Mine<'_>, n: u64, end: End) {
        let Some(i) = self.transfers.iter().position(|t| t.n == n) else {
            return;
        };
        match end {
            End::Kept(path) => self.transfers.remove(i).ended(desk, Ok(path)),
            End::Failed(why) => self.fail(desk, n, &why),
            End::Stopped => self.transfers.remove(i).ended(desk, Err(String::new())),
            End::Stale(part) => {
                self.transfers[i].part = Some(part);
                self.transfers[i].link(desk);
            }
            End::Nothing(part) => {
                self.transfers[i].part = Some(part);
                if let Err(e) = self.transfers[i].in_pieces(desk) {
                    self.fail(desk, n, &e);
                }
            }
        }
    }
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        match ask {
            Ask::List(bot) => {
                let had = self.lists.iter().position(|l| l.bot == bot);
                let list = had.map(|i| self.lists.remove(i));
                if list.is_none()
                    && let Some(all) = last(desk, &list_name(&bot))
                {
                    let (bot, all) = (bot.clone(), Ok(Arc::new(all)));
                    desk.say(Heard::Listed { bot, all });
                }
                self.lists.push(list.unwrap_or_else(|| List {
                    bot: bot.clone(),
                    reading: Reading::default(),
                    good: false,
                }));
                if self.lists.len() > LISTS {
                    self.lists.remove(0);
                }
                self.list(desk, &bot);
            }
            Ask::Artifact { bot, name, version } => {
                let mut open = Open {
                    bot,
                    name,
                    version,
                    reading: self.open.take().map_or_else(Reading::default, |o| o.reading),
                    good: false,
                };
                if let Some(of) = open.kept().and_then(|name| last(desk, &name)) {
                    open.say(desk, Ok(Arc::new(of)));
                }
                // One still on its way for another is answered first, and nobody's then.
                if open.reading.want() {
                    read_artifact(desk, &open);
                }
                self.open = Some(open);
            }
            Ask::Left => {
                if let Some(open) = &mut self.open {
                    open.name.clear();
                }
            }
            Ask::Page(of) => {
                let at = self.pages.put(&of.this.title, &of.content);
                desk.say(Heard::Page {
                    name: of.name.clone(),
                    at: at.map_err(Into::into),
                });
            }
            Ask::Look {
                bot,
                file,
                name,
                mime,
            } => {
                self.looks.retain(|l| l.file != file);
                let n = self.number();
                let reader = Reader {
                    name,
                    mime,
                    ..Reader::default()
                };
                let mut look = Look {
                    n,
                    bot,
                    file,
                    reader: Some(Box::new(reader)),
                    fetch: Fetch::default(),
                    next: None,
                };
                look.fetch.want(0..FIRST);
                look.fetch(desk);
                self.looks.push(look);
            }
            Ask::Sheet { file, sheet } => {
                if let Some(look) = self.looks.iter_mut().find(|l| l.file == file) {
                    look.next = Some(sheet);
                    if look.fetch.idle() {
                        look.read(desk);
                    }
                }
            }
            Ask::Close(file) => self.looks.retain(|l| l.file != file),
            Ask::Take {
                bot,
                file,
                name,
                mime,
                to,
            } => {
                if self.transfers.iter().any(|t| t.file == file) {
                    return;
                }
                let mut transfer = Transfer {
                    n: self.number(),
                    bot,
                    file: file.clone(),
                    name,
                    mime,
                    to,
                    shared: Shared::default(),
                    size: 0,
                    told: 0,
                    part: None,
                    fetch: Fetch::default(),
                    pieces: None,
                    waits: false,
                };
                desk.say(Heard::Taking {
                    file,
                    done: 0,
                    total: 0,
                });
                desk.later(TICK, Tag::Tick(transfer.n));
                transfer.link(desk);
                self.transfers.push(transfer);
            }
            Ask::Cancel(file) => {
                if let Some(i) = self.transfers.iter().position(|t| t.file == file) {
                    self.transfers.remove(i).ended(desk, Err(String::new()));
                }
            }
        }
    }

    fn answer(&mut self, desk: &mut dyn Desk<Self>, tag: Tag, answer: Result<Json<'_>, CallError>) {
        match tag {
            Tag::List(bot) => {
                keep(desk, &list_name(&bot), &answer);
                let all = match answer.map(Listing::wire) {
                    Ok(Some(all)) => Ok(Arc::new(all)),
                    Ok(None) => unread(),
                    Err(e) => Err(trouble(&e)),
                };
                if let Some(list) = self.lists.iter_mut().find(|l| l.bot == bot) {
                    list.good = !matches!(all, Err(Trouble::Offline));
                    if list.reading.came() {
                        read_list(desk, &bot);
                    }
                }
                desk.say(Heard::Listed { bot, all });
            }
            Tag::Artifact => {
                let Some(open) = &mut self.open else { return };
                if open.reading.came() {
                    // Another was asked for meanwhile, or this one changed: that answer is the one shown.
                    if open.name.is_empty() {
                        open.reading.came();
                    } else {
                        read_artifact(desk, open);
                    }
                    return;
                }
                if open.name.is_empty() {
                    return;
                }
                if let Some(name) = open.kept() {
                    keep(desk, &name, &answer);
                }
                let got = match answer.map(Artifact::wire) {
                    Ok(Some(got)) => Ok(Arc::new(got)),
                    Ok(None) => unread(),
                    Err(e) => Err(trouble(&e)),
                };
                open.good = !matches!(got, Err(Trouble::Offline));
                open.say(desk, got);
            }
            Tag::Look(n, part) => self.looked(desk, n, part, answer),
            Tag::Link(n) => self.linked(desk, n, answer),
            Tag::Piece(n, part) => {
                let Some(t) = self.transfers.iter_mut().find(|t| t.n == n) else {
                    return;
                };
                let did = match answer {
                    Ok(json) => t.piece(part, json),
                    Err(e) if down(&e) => return t.fetch.lost(part),
                    Err(e) => Err(Fault::Call(e)),
                };
                match did {
                    Ok(()) => t.fetch(desk),
                    Err(e) => self.fail(desk, n, &e),
                }
            }
            Tag::Read(..) | Tag::Tick(_) | Tag::Ended(..) => {}
        }
    }

    fn event(&mut self, desk: &mut dyn Desk<Self>, kind: &str, event: Json<'_>) {
        let data = event.get("data").unwrap_or(Json::NULL);
        let changed = match kind {
            "artifacts.changed" => true,
            // A file sent in the chat is in the list too.
            "chat.message" => {
                let files = data.get("message").unwrap_or(data).get("attachments");
                files.and_then(Json::items).is_some_and(|mut f| f.next().is_some())
            }
            _ => false,
        };
        if !changed {
            return;
        }
        let word = |key: &str| event.get(key).and_then(Json::str).map(Into::into);
        let bot = match (word("machineId"), word("projectId")) {
            (Some(machine), Some(project)) => Some(BotId { machine, project }),
            _ => BotId::wire(data.get("projectRef").unwrap_or(Json::NULL)),
        };
        let Some(bot) = bot else { return };
        self.list(desk, &bot);
        if let Some(open) = &mut self.open
            && kind == "artifacts.changed"
            && open.bot == bot
            && !open.name.is_empty()
            && open.reading.want()
        {
            read_artifact(desk, open);
        }
    }

    fn connected(&mut self, desk: &mut dyn Desk<Self>, resumed: bool) {
        for list in self.lists.iter_mut().filter(|l| !(resumed && l.good)) {
            if list.reading.want() {
                read_list(desk, &list.bot);
            }
        }
        let open = self.open.as_mut().filter(|o| !o.name.is_empty());
        if let Some(open) = open.filter(|o| !(resumed && o.good))
            && open.reading.want()
        {
            read_artifact(desk, open);
        }
        self.looks.iter_mut().for_each(|l| l.fetch(desk));
        for t in &mut self.transfers {
            t.fetch(desk);
            if t.waits {
                t.link(desk);
            }
        }
    }

    fn back(&mut self, desk: &mut dyn Desk<Self>, tag: Tag) {
        match tag {
            Tag::Read(n, reader, got) => {
                if let Some(look) = self.looks.iter_mut().find(|l| l.n == n) {
                    look.came(desk, reader, got);
                }
            }
            Tag::Tick(n) => {
                if let Some(t) = self.transfers.iter_mut().find(|t| t.n == n) {
                    let done = t.shared.done.load(Ordering::Relaxed);
                    if done != std::mem::replace(&mut t.told, done) {
                        desk.say(Heard::Taking {
                            file: t.file.clone(),
                            done,
                            total: t.size,
                        });
                    }
                    desk.later(TICK, Tag::Tick(n));
                }
            }
            Tag::Ended(n, end) => self.end(desk, n, end),
            _ => {}
        }
    }
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &[
    "artifacts_list",
    "artifact_get",
    "attachment_get",
    "attachment_link",
];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    vec![
        Listing::shape(),
        Artifact::shape(),
        Link::shape(),
        source::Got::shape(),
    ]
}
