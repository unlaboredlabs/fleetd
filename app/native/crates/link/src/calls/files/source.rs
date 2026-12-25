//! A chat's file read by byte ranges: a view reads only what it shows, a table's first rows or a workbook's directory
//! and one sheet, never all of a file to show its name. What reads a file runs over what is held of it and stops at the
//! first byte that isn't; the area then fetches from there and runs it again. An older workspace that knows no ranges
//! sends the whole file, which then stands for all of them (app/desktop: files/source.ts, src/shared/transfer.ts).

use std::collections::BTreeMap;
use std::ops::Range;
use std::time::{Duration, Instant};

use crate::b64;
use crate::conn::CallError;
use crate::json::{Json, Obj};
use crate::model::BotId;
use crate::row::id_json;
use crate::wire;
use crate::wire::Wire;

wire! {
    Got = "AttachmentGetOutput" {
        name "name": String,
        mime "mime": String,
        bytes "bytes": u64,
        offset "offset": Option<u64>,
        data "dataB64": String,
    }
}

/// The first piece: most notes and tables whole, and here at once.
pub const FIRST: u64 = 256 * 1024;
/// The most one call carries, and the least one asks for.
const PIECE: u64 = 512 * 1024;
const LEAST: u64 = 64 * 1024;
/// What a piece should take: every other frame of the link waits behind it.
const PACE: Duration = Duration::from_secs(3);
/// Asked for at once: the next is on its way while one comes.
const AHEAD: usize = 2;
pub const TIMEOUT: Duration = Duration::from_secs(120);

/// Why a file isn't shown or kept.
#[derive(Clone, Debug, PartialEq)]
pub enum Fault {
    /// These bytes aren't here yet.
    Need(Range<u64>),
    Says(&'static str),
    Call(CallError),
    /// This computer's own refusal: a full disk, a folder that may not be written.
    Here(String),
}

pub const PARTIAL: Fault = Fault::Says("The workspace sent only a part of the file.");

impl Fault {
    pub fn words(&self) -> String {
        match self {
            Fault::Says(why) => (*why).into(),
            Fault::Call(e) => e.message.clone(),
            Fault::Here(why) => why.clone(),
            Fault::Need(_) => PARTIAL.words(),
        }
    }
}

impl From<std::io::Error> for Fault {
    fn from(e: std::io::Error) -> Self {
        Fault::Here(e.to_string())
    }
}

/// The link went, not the file: asked for again once it is back.
pub fn down(e: &CallError) -> bool {
    matches!(&*e.code, "disconnected" | "offline" | "timeout")
}

/// Bytes that can be read from anywhere.
pub trait Ranged {
    fn size(&self) -> u64;
    /// Cut at the file's end.
    fn range(&self, offset: u64, length: u64) -> Result<Vec<u8>, Fault>;
}

impl Ranged for &[u8] {
    fn size(&self) -> u64 {
        self.len() as u64
    }
    fn range(&self, offset: u64, length: u64) -> Result<Vec<u8>, Fault> {
        let end = offset.saturating_add(length).min(self.size());
        Ok(self[offset.min(end) as usize..end as usize].to_vec())
    }
}

/// What is here of a file.
#[derive(Debug, Default)]
pub struct Held {
    pub size: u64,
    /// By where each begins; none overlaps the next.
    parts: BTreeMap<u64, Vec<u8>>,
}

impl Held {
    pub fn keep(&mut self, at: u64, data: Vec<u8>) {
        if !data.is_empty() {
            self.parts.insert(at, data);
        }
    }

    /// The part `at` is in.
    fn part(&self, at: u64) -> Option<&[u8]> {
        let (from, part) = self.parts.range(..=at).next_back()?;
        part.get((at - from) as usize..).filter(|p| !p.is_empty())
    }

    /// What isn't here of `range`, up to the next byte that is.
    pub fn missing(&self, range: Range<u64>) -> Option<Range<u64>> {
        let (mut at, end) = (range.start, range.end.min(self.size));
        while let Some(part) = self.part(at) {
            at += part.len() as u64;
        }
        let next = self.parts.range(at..).next().map_or(end, |p| *p.0);
        (at < end).then(|| at..next.min(end))
    }

    pub fn clear(&mut self) {
        self.parts.clear();
    }
}

impl Ranged for Held {
    fn size(&self) -> u64 {
        self.size
    }
    fn range(&self, offset: u64, length: u64) -> Result<Vec<u8>, Fault> {
        let end = offset.saturating_add(length).min(self.size);
        let mut all = Vec::with_capacity(end.saturating_sub(offset) as usize);
        let mut at = offset;
        while at < end {
            let part = self.part(at).ok_or(Fault::Need(at..end))?;
            let part = &part[..part.len().min((end - at) as usize)];
            all.extend_from_slice(part);
            at += part.len() as u64;
        }
        Ok(all)
    }
}

pub fn input(bot: &BotId, id: &str) -> Obj {
    Obj::new()
        .raw("projectRef", &id_json(bot))
        .str("attachmentId", id)
}

/// A piece as it came.
pub struct Piece {
    pub name: String,
    pub mime: String,
    pub at: u64,
    pub data: Vec<u8>,
    /// The file's whole size.
    pub size: u64,
}

/// Pieces of a file on their way.
pub struct Fetch {
    /// Still to ask for, first to last.
    todo: Vec<Range<u64>>,
    flying: Vec<(Range<u64>, Instant)>,
    piece: u64,
}

impl Default for Fetch {
    fn default() -> Self {
        Fetch {
            todo: Vec::new(),
            flying: Vec::new(),
            piece: FIRST,
        }
    }
}

impl Fetch {
    pub fn want(&mut self, range: Range<u64>) {
        self.todo.push(range);
    }

    pub fn idle(&self) -> bool {
        self.todo.is_empty() && self.flying.is_empty()
    }

    /// The input of the next call to make, and what it is of.
    pub fn next(&mut self, bot: &BotId, id: &str) -> Option<(String, Range<u64>)> {
        if self.flying.len() >= AHEAD {
            return None;
        }
        let first = self.todo.first_mut()?;
        let part = first.start..first.end.min(first.start + self.piece);
        first.start = part.end;
        if first.is_empty() {
            self.todo.remove(0);
        }
        self.flying.push((part.clone(), Instant::now()));
        let input = input(bot, id)
            .num("offset", part.start)
            .num("length", part.end - part.start);
        Some((input.end(), part))
    }

    /// The link went: this one again, once it is back.
    pub fn lost(&mut self, part: Range<u64>) {
        self.flying.retain(|f| f.0 != part);
        self.todo.insert(0, part);
    }

    pub fn came(&mut self, part: Range<u64>, answer: Json<'_>) -> Result<Piece, Fault> {
        const UNREAD: Fault = Fault::Says("The workspace sent a file that can’t be read.");
        let asked = self.flying.iter().position(|f| f.0 == part);
        let asked = asked.map(|i| self.flying.remove(i).1);
        let mut got = Got::wire(answer).ok_or(UNREAD)?;
        let data = b64::decode(&std::mem::take(&mut got.data)).ok_or(UNREAD)?;
        let long = data.len() as u64;
        let whole = got.offset.is_none();
        let size = if whole { long } else { got.bytes };
        if whole {
            self.todo.clear();
        } else {
            let ms = asked.map_or(1, |a| a.elapsed().as_millis().max(1) as u64);
            self.piece = (long * PACE.as_millis() as u64 / ms).clamp(LEAST, PIECE);
            // A shorter piece than asked for: the rest of it, before the next.
            let end = part.end.min(size);
            if part.start + long < end {
                if long == 0 {
                    return Err(PARTIAL);
                }
                self.todo.insert(0, part.start + long..end);
            }
        }
        Ok(Piece {
            name: got.name,
            mime: got.mime,
            at: if whole { 0 } else { part.start },
            data,
            size,
        })
    }
}
