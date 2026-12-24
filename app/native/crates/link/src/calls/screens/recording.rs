//! A recording's file, read from the hub in pieces: the first alone, which says how large it is, then the rest in
//! order, two at a time. That is several times faster than a screen's recording plays, and leaves the hub free for
//! others.

use std::time::Duration;

use super::super::Desk;
use super::{Area, File, Heard, Tag, unreadable};
use crate::b64;
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::wire;
use crate::wire::Wire;

/// The most the hub sends at once.
const PIECE: u64 = 512 * 1024;
const AT_ONCE: usize = 2;
/// Before a piece that failed is asked for again; after the last it is given up.
const AGAIN: [Duration; 2] = [Duration::from_millis(500), Duration::from_millis(1500)];

wire! {
    Got = "BrowserRecordingGetOutput" { data "dataB64": String, bytes "bytes": u64, offset "offset": u64 }
}

pub(super) struct Read {
    pub session: String,
    pub file: File,
    /// Which read, counted: an answer for one that was stopped is nobody's.
    run: u32,
    whole: bool,
    /// The file's size, once a piece has said it.
    total: Option<u64>,
    /// What isn't asked for yet: gaps short pieces left, and all from the last on.
    gaps: Vec<(u64, u64)>,
    next: u64,
    flying: usize,
}

#[derive(Clone)]
pub struct Piece {
    run: u32,
    at: u64,
    to: u64,
    tries: usize,
}

impl Area {
    pub(super) fn read(&mut self, desk: &mut dyn Desk<Self>, session: String, file: File, from: u64, whole: bool) {
        let was = |r: &Read| r.session == session && r.file == file;
        if let Some(read) = self.reads.iter_mut().find(|r| was(r)) {
            // Its first piece is on its way for a picture of it, and now it plays.
            read.whole |= whole;
            return;
        }
        self.runs += 1;
        let run = self.runs;
        self.reads.push(Read {
            session,
            file,
            run,
            whole,
            total: None,
            gaps: Vec::new(),
            next: from + PIECE,
            flying: 1,
        });
        let to = from + PIECE;
        let piece = Piece { run, at: from, to, tries: 0 };
        self.again(desk, piece);
    }

    /// Asks for a piece, for the first time or again.
    pub(super) fn again(&mut self, desk: &mut dyn Desk<Self>, piece: Piece) {
        let Some(read) = self.reads.iter().find(|r| r.run == piece.run) else {
            return;
        };
        let input = Obj::new()
            .str("sessionId", &read.session)
            .str("file", read.file.as_str())
            .num("offset", piece.at)
            .end();
        desk.call("browser_recording_get", &input, CALL_TIMEOUT, Tag::Piece(piece));
    }

    pub(super) fn piece(&mut self, desk: &mut dyn Desk<Self>, piece: Piece, answer: Result<Json<'_>, CallError>) {
        let Some(i) = self.reads.iter().position(|r| r.run == piece.run) else {
            return;
        };
        let got = answer.and_then(|j| {
            let got = Got::wire(j).ok_or_else(unreadable)?;
            let bytes = b64::decode(&got.data).ok_or_else(unreadable)?;
            Ok((got.bytes, bytes))
        });
        let (total, mut bytes) = match got {
            // Nothing at a place before the end would be asked for forever.
            Ok((total, bytes)) if !bytes.is_empty() || piece.at >= total => (total, bytes),
            other => {
                if let Some(wait) = AGAIN.get(piece.tries) {
                    let tries = piece.tries + 1;
                    return desk.later(*wait, Tag::Piece(Piece { tries, ..piece }));
                }
                let read = self.reads.swap_remove(i);
                let why = other.err().unwrap_or_else(|| CallError {
                    code: "short".into(),
                    message: "The workspace's recording ended early.".into(),
                    fix: None,
                    reason: None,
                });
                return desk.say(Heard::Unread {
                    session: read.session,
                    file: read.file,
                    why,
                });
            }
        };
        // A gap's piece runs on into what was asked for already.
        bytes.truncate((piece.to - piece.at) as usize);
        let read = &mut self.reads[i];
        read.flying -= 1;
        read.total = Some(total);
        let (end, wanted) = (piece.at + bytes.len() as u64, piece.to.min(total));
        if end < wanted {
            read.gaps.push((end, wanted));
        }
        desk.say(Heard::Piece {
            session: read.session.clone(),
            file: read.file.clone(),
            at: piece.at,
            total,
            bytes,
        });
        let mut asks = Vec::new();
        while read.whole && read.flying < AT_ONCE {
            let (at, to) = if !read.gaps.is_empty() {
                read.gaps.remove(0)
            } else if read.next < total {
                read.next += PIECE;
                (read.next - PIECE, read.next)
            } else {
                break;
            };
            read.flying += 1;
            asks.push(Piece { run: read.run, at, to, tries: 0 });
        }
        if read.flying == 0 {
            self.reads.swap_remove(i);
        }
        for ask in asks {
            self.again(desk, ask);
        }
    }
}
