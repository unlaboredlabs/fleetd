//! The audit log: what was done in the workspace, a page of rows at a time or all of them as a file, and what a bot's
//! lead did without asking. The workspace keeps no value and no chat in it.

use std::fs::{OpenOptions, create_dir_all, remove_file};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use super::Actor;
use crate::calls::factory::iso;
use crate::calls::files::kind::numbered;
use crate::json::Obj;
use crate::model::BotId;
use crate::wire::{Shape, Time, Wire};
use crate::{names, wire};

/// Rows on a page.
const PAGE: u64 = 100;
/// Rows in each read for the file, and the most it holds: a year of a busy workspace fits.
const PART: u64 = 500;
const MOST: usize = 200_000;
/// Of what ran without asking: the first read, and each older one.
const FIRST: u64 = 25;
const OLDER: u64 = 50;

names! {
    Outcome = "AuditOutcome" { Ok "ok", Refused "refused", Failed "failed" }
    /// Who let it through: a second model that checks, or nobody, as the bot never asks.
    Leave = "AutoApprovedBy" { Checker "checker", Never "yolo" }
}

wire! {
    /// Newest first.
    Audit = "AuditListOutput" { events "events": Vec<Entry>, more "more": bool }
    Entry = "AuditEvent" {
        n "n": u64,
        at "at": Time,
        kind "kind": String,
        actor "actor": Actor,
        bot "bot": Option<Of>,
        target "target": Option<String>,
        outcome "outcome": Outcome,
        summary "summary": String,
    }
    Of = "AuditBot" { name "name": String }

    /// What ran without asking, newest first; `older` is where the next page begins.
    Ran = "ProjectApprovalsOutput" { log "log": Vec<Allowed>, older "older": Option<u64>, total "total": Option<u64> }
    Allowed = "AutoApproved" {
        at "at": Time,
        by "by": Leave,
        what "what": String,
        reason "reason": Option<String>,
        /// The line in the bot's chat that told the person.
        message "messageId": Option<String>,
    }
}

/// Which rows; none of these: all.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Filter {
    pub person: Option<String>,
    pub bot: Option<String>,
    /// A group of kinds: `vault` is every `vault.…`.
    pub kind: Option<&'static str>,
    pub since: Option<i64>,
}

impl Filter {
    fn asks(&self, rows: u64, before: Option<u64>) -> String {
        let mut o = Obj::new();
        if let Some(id) = &self.person {
            o = o.str("personId", id);
        }
        if let Some(id) = &self.bot {
            o = o.str("projectId", id);
        }
        if let Some(kind) = self.kind {
            o = o.str("kind", kind);
        }
        if let Some(at) = self.since {
            o = o.str("since", &iso(at));
        }
        o = o.num("limit", rows);
        if let Some(n) = before {
            o = o.num("before", n);
        }
        o.end()
    }
}

/// The page on show: the rows before that one.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Rows {
    pub of: Filter,
    pub before: Option<u64>,
}

impl Rows {
    pub(super) fn asks(&self) -> String {
        self.of.asks(PAGE, self.before)
    }
}

pub(super) fn asks_ran(bot: &BotId, before: Option<u64>) -> String {
    let o = Obj::new().str("machineId", &bot.machine).str("projectId", &bot.project);
    match before {
        None => o.num("limit", FIRST),
        Some(n) => o.num("limit", OLDER).num("before", n),
    }
    .end()
}

/// The file as it grows, a read at a time: the same lines as `fleetd audit --csv` writes (shared/auditCsv.ts).
pub struct Export {
    of: Filter,
    name: String,
    text: String,
    rows: usize,
}

impl Export {
    pub fn new(of: Filter, workspace: &str, now: i64) -> Export {
        let text = "time,person,actor,kind,bot,target,outcome,summary\r\n".into();
        Export { of, name: file_name(workspace, now), text, rows: 0 }
    }

    pub fn asks(&self, before: Option<u64>) -> String {
        self.of.asks(PART, before)
    }

    /// These rows too; where the next read begins, if there is more to have.
    pub fn add(&mut self, page: &Audit) -> Option<u64> {
        for e in &page.events {
            let bot = e.bot.as_ref().map_or("", |b| &b.name);
            let target = e.target.as_deref().unwrap_or_default();
            let (at, who) = (iso(e.at.0), &e.actor);
            let cells = [&at, &who.name, who.kind.as_str(), &e.kind, bot, target, e.outcome.as_str(), &e.summary];
            for (i, words) in cells.into_iter().enumerate() {
                if i > 0 {
                    self.text.push(',');
                }
                cell(&mut self.text, words);
            }
            self.text.push_str("\r\n");
        }
        self.rows += page.events.len();
        let last = page.events.last()?;
        (page.more && self.rows < MOST).then_some(last.n)
    }

    /// Into the folder, under the first name nobody has; nothing is left of one that can't be written whole.
    pub fn save(self, folder: &Path) -> std::io::Result<PathBuf> {
        create_dir_all(folder)?;
        let mut n = 0;
        let (path, mut file) = loop {
            let path = folder.join(numbered(&self.name, n));
            match OpenOptions::new().write(true).create_new(true).open(&path) {
                Ok(file) => break (path, file),
                Err(e) if e.kind() == ErrorKind::AlreadyExists && n < 10_000 => n += 1,
                Err(e) => return Err(e),
            }
        };
        if let Err(e) = file.write_all(self.text.as_bytes()) {
            let _ = remove_file(&path);
            return Err(e);
        }
        Ok(path)
    }
}

/// One a spreadsheet would read as a formula starts with a quote.
fn cell(out: &mut String, words: &str) {
    let formula = words.starts_with(['=', '+', '-', '@', '\t', '\r']);
    let quoted = words.contains([',', '"', '\r', '\n']);
    if quoted {
        out.push('"');
    }
    if formula {
        out.push('\'');
    }
    if quoted {
        out.push_str(&words.replace('"', "\"\""));
        out.push('"');
    } else {
        out.push_str(words);
    }
}

/// `fleetd-audit-<workspace>-<yyyy-mm-dd>.csv`
fn file_name(workspace: &str, now: i64) -> String {
    let low = workspace.to_lowercase();
    let parts = low.split(|c: char| !c.is_ascii_alphanumeric()).filter(|p| !p.is_empty());
    let slug = parts.collect::<Vec<_>>().join("-");
    let slug = if slug.is_empty() { "workspace" } else { &slug };
    format!("fleetd-audit-{slug}-{}.csv", &iso(now)[..10])
}

/// What these calls answer, for tests/schema.rs.
pub(super) fn shapes() -> Vec<Shape> {
    vec![Audit::shape(), Ran::shape()]
}
