//! The audit log: what was done in the workspace, newest first, by whom and on which bot, a hundred rows a page, with
//! filters over it and all of them as a file. Under it, what a bot did without asking.

mod ran;
mod table;

use std::path::PathBuf;

use link::calls::admin::audit::{Audit, Filter, Ran, Rows};
use link::calls::admin::Ask;
use link::model::{BotId, Trouble};
use rune::{Cx, El, Tx, col, row, text};

use super::{again, boxed};
use crate::State as App;
use crate::kit::menu::{Item, item};
use crate::kit::{self, Kind, Toast};
use crate::screens::settings::parts::{Kept, Leaf, card, leaf, live, note, said};
use crate::screens::settings::{self, cloud};
use crate::theme;

const DAY: i64 = 86_400_000;
const EVERYONE: &str = "Everyone";
const EVERY_BOT: &str = "Every bot";
const EVERYTHING: &str = "Everything";
const ANY_TIME: &str = "Any time";
/// The groups of what is written down, by their first word.
const KINDS: [(&str, &str); 10] = [
    ("person", "People"),
    ("invite", "Invites"),
    ("device", "Devices"),
    ("bot", "Bots"),
    ("vault", "Vault"),
    ("approval", "Approvals"),
    ("pr", "Merges"),
    ("workspace", "Workspace settings"),
    ("connection", "Connections"),
    ("share_link", "Share links"),
];
/// Those only fleetd cloud has.
const CLOUDY: [(&str, &str); 5] = [
    ("signin", "Sign-ins"),
    ("sso", "SSO"),
    ("billing", "Billing"),
    ("spend", "Spend limits"),
    ("staff", "fleetd staff"),
];
const PERIODS: [(i64, &str); 4] = [
    (1, "Last 24 hours"),
    (7, "Last 7 days"),
    (30, "Last 30 days"),
    (90, "Last 90 days"),
];

#[derive(Default)]
pub struct Mine {
    rows: Kept<Audit>,
    /// The rows on show are of the filters before, until their own come.
    behind: bool,
    filter: Filter,
    /// Which of [`PERIODS`] its `since` is of: fixed while the filters stay, so that a page is the same one again.
    days: Option<i64>,
    /// Where each page after the first began, the one on show last.
    pages: Vec<u64>,
    exporting: bool,
    ran: ran::Mine,
}

impl Mine {
    pub fn clear(&mut self) {
        // What is on show next is the newest of all, which these may not be.
        let first = self.at() == Rows::default() && !self.behind;
        let rows = std::mem::take(&mut self.rows);
        let exporting = self.exporting;
        let ran = std::mem::take(&mut self.ran);
        *self = Mine { exporting, ran: ran.closed(), ..Mine::default() };
        if first {
            self.rows = rows;
        }
    }

    pub fn heard(&mut self, got: Result<Audit, Trouble>) {
        if got.is_err() && self.behind {
            self.rows.last = None;
        }
        self.behind = false;
        self.rows.heard(got);
    }

    pub fn ran(&mut self, got: Result<Ran, Trouble>) {
        self.ran.kept.heard(got);
    }

    pub fn older(&mut self, got: Result<Ran, Trouble>) {
        self.ran.older(got);
    }

    /// The page on show.
    fn at(&self) -> Rows {
        Rows { of: self.filter.clone(), before: self.pages.last().copied() }
    }
}

/// What the page needs told before it is read.
pub fn opens(s: &mut App) {
    s.send(Ask::Audit(Rows::default()).into());
    s.screens.admin.audit.ran.told = false;
}

/// Whose actions without asking are read follows the pick, and the bots there are. True when it is another's now.
pub fn tick(s: &mut App) -> bool {
    let bot = ran::bot(s).map(|b| b.id.clone());
    let mine = &mut s.screens.admin.audit.ran;
    if mine.told && mine.of == bot {
        return false;
    }
    let other = mine.of.is_some() && mine.of != bot;
    if other {
        mine.other();
    }
    (mine.of, mine.told) = (bot.clone(), true);
    s.send(Ask::Bot(bot).into());
    other
}

fn turn(s: &mut App) {
    let mine = &mut s.screens.admin.audit;
    mine.behind = true;
    let at = mine.at();
    s.send(Ask::Audit(at).into());
}

/// Other rows, from the newest on; the same picked again changes nothing.
fn sift(s: &mut App, change: impl FnOnce(&mut Mine)) {
    let mine = &mut s.screens.admin.audit;
    let before = (mine.filter.clone(), mine.days);
    change(mine);
    if (&mine.filter, mine.days) != (&before.0, before.1) {
        mine.filter.since = mine.days.map(|days| crate::now() - days * DAY);
        mine.pages.clear();
        turn(s);
    }
}

pub fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    let mine = &s.screens.admin.audit;
    let lacks = |why: &Trouble| matches!(&*why.code, "unknown_tool" | "not_found");
    if mine.rows.last.is_none() && mine.rows.trouble.as_ref().is_some_and(lacks) {
        let words = "This workspace doesn't keep an audit log yet. Update fleetd on the workspace to start one.";
        return leaf().child(card(cx, "Activity").child(note(cx, words)));
    }
    let any = mine.rows.last.as_ref().is_some_and(|it| !it.events.is_empty());
    let words = if mine.exporting { "Exporting…" } else { "Export CSV" };
    let export = kit::button(cx, "audit.export", words, Kind::Secondary, export);
    let export = export.disabled(!live(s) || !any || mine.behind || mine.exporting);
    let rows = mine.rows.view(s, cx, "the audit log", again, |it| shown(s, cx, it));
    let rows = card(cx, "Activity").child(filters(s, cx)).children(rows);
    leaf().aside(export).child(rows).children(ran::card(s, cx))
}

fn shown(s: &App, cx: &Cx<App>, it: &Audit) -> Vec<El> {
    let mine = &s.screens.admin.audit;
    let mut out = Vec::new();
    out.push(if !it.events.is_empty() {
        table::draw(cx, &it.events)
    } else if mine.filter == Filter::default() {
        note(cx, "Nothing yet.")
    } else {
        note(cx, "Nothing matches these filters.")
    });
    if !mine.pages.is_empty() || it.more {
        out.push(pager(s, cx, it));
    }
    if !mine.behind {
        return out;
    }
    vec![col().key("audit.behind").w_full().opacity(0.55).children(out)]
}

fn pager(s: &App, cx: &Cx<App>, it: &Audit) -> El {
    let t = theme::of(cx);
    let mine = &s.screens.admin.audit;
    let able = live(s) && !mine.behind;
    let newer = kit::button(cx, "audit.newer", "Newer", Kind::Quiet, |s: &mut App, tx: &mut Tx| {
        s.screens.admin.audit.pages.pop();
        turned(s, tx);
    });
    let last = it.events.last().map(|e| e.n);
    let older = kit::button(cx, "audit.older", "Older", Kind::Quiet, move |s: &mut App, tx: &mut Tx| {
        s.screens.admin.audit.pages.extend(last);
        turned(s, tx);
    });
    let first = mine.pages.is_empty();
    let newer = newer.disabled(!able || first).build();
    let newer = if first { newer.help("Already on the newest page.") } else { newer };
    let older = older.disabled(!able || !it.more || last.is_none()).build();
    let older = if it.more { older } else { older.help("No older records.") };
    let page = format!("Page {}", mine.pages.len() + 1);
    let page = text(page).font(theme::sm()).color(t.quiet).role("status");
    row().items_center().gap(8.0).pt(12.0).pb(6.0).ml(-10.0).child(newer).child(page).child(older)
}

/// Another page is read from its first row.
fn turned(s: &mut App, tx: &mut Tx) {
    turn(s);
    tx.scroll_into_view("audit.filters");
}

fn filters(s: &App, cx: &Cx<App>) -> El {
    let mine = &s.screens.admin.audit;
    let person = mine.filter.person.as_deref();
    let bot = mine.filter.bot.as_deref();
    let named = |all: Vec<(String, String)>, id: Option<&str>, any: &str| match id {
        None => any.to_owned(),
        Some(id) => all.into_iter().find(|(i, _)| i == id).map_or_else(|| "No longer here".into(), |(_, n)| n),
    };
    let who = named(people(s), person, EVERYONE);
    let whose = named(bots(s), bot, EVERY_BOT);
    let kind = kinds(s).find(|(k, _)| Some(*k) == mine.filter.kind).map_or(EVERYTHING, |(_, w)| w);
    let since = PERIODS.iter().find(|(d, _)| Some(*d) == mine.days).map_or(ANY_TIME, |(_, w)| w);
    let on = live(s);
    let ways = [
        boxed(cx, "audit.person", "Person", who, on, |s| {
            let now = s.screens.admin.audit.filter.person.clone();
            pick(EVERYONE, people(s), now, |mine, id| mine.filter.person = id)
        }),
        boxed(cx, "audit.bot", "Bot", whose, on, |s| {
            let now = s.screens.admin.audit.filter.bot.clone();
            pick(EVERY_BOT, bots(s), now, |mine, id| mine.filter.bot = id)
        }),
        boxed(cx, "audit.kind", "Kind", kind, on, |s| {
            let now = s.screens.admin.audit.filter.kind;
            pick(EVERYTHING, kinds(s), now, |mine, kind| mine.filter.kind = kind)
        }),
        boxed(cx, "audit.since", "Date", since, on, |s| {
            let now = s.screens.admin.audit.days;
            pick(ANY_TIME, PERIODS, now, |mine, days| mine.days = days)
        }),
    ];
    let mut ways = ways.map(|w| w.grow(1.0).flex_basis(0.0).min_w(0.0).justify_between()).into_iter();
    let line = || row().w_full().gap(8.0);
    let out = col().key("audit.filters").w_full().gap(8.0).role("group").label("Filters");
    if narrow(cx) {
        let two = line().children(ways.by_ref().take(2));
        return out.child(two).child(line().children(ways));
    }
    out.child(line().children(ways))
}

/// Settings stands in its smaller frame.
fn narrow(cx: &Cx<App>) -> bool {
    cx.window_size().0 <= 1024.0
}

/// A menu of all of them, and of each.
fn pick<T: Clone + PartialEq + 'static>(
    any: &str,
    all: impl IntoIterator<Item = (T, impl Into<String>)>,
    now: Option<T>,
    set: fn(&mut Mine, Option<T>),
) -> Vec<Item> {
    let line = |id: Option<T>, words: String| -> Item {
        let on = id == now;
        let press = move |s: &mut App, _: &mut Tx| sift(s, |mine| set(mine, id.clone()));
        item(words, press).checked(on).into()
    };
    let first = line(None, any.into());
    let rest = all.into_iter().map(|(id, words)| line(Some(id), words.into()));
    std::iter::once(first).chain(rest).collect()
}

fn by_name(all: &mut [(String, String)]) {
    all.sort_by_key(|(_, name)| name.to_lowercase());
}

/// Those who left too: what they did stays.
fn people(s: &App) -> Vec<(String, String)> {
    let all = s.screens.admin.people.last.iter().flat_map(|p| &p.people);
    let mut all: Vec<_> = all.map(|p| (p.id.clone(), p.name.clone())).collect();
    by_name(&mut all);
    all
}

fn bots(s: &App) -> Vec<(String, String)> {
    let mut all: Vec<_> = s.bots.iter().map(|b| (b.id.project.clone(), b.title.clone())).collect();
    by_name(&mut all);
    all
}

fn kinds(s: &App) -> impl Iterator<Item = (&'static str, &'static str)> + use<> {
    let cloudy = if cloud(s) { &CLOUDY[..] } else { &[] };
    KINDS.iter().chain(cloudy).copied()
}

fn export(s: &mut App) {
    let of = s.screens.admin.audit.filter.clone();
    let here = s.workspaces.iter().find(|w| w.id == s.workspace);
    let workspace = here.map(|w| w.name.clone()).unwrap_or_default();
    s.screens.admin.audit.exporting = true;
    s.send(Ask::Export { of, workspace, now: crate::now() }.into());
}

pub fn exported(s: &mut App, got: Result<PathBuf, Trouble>) {
    s.screens.admin.audit.exporting = false;
    s.toast = Some(match got {
        Err(why) => Toast::new("Export didn’t finish", said(&why)).bad(),
        Ok(path) => {
            let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
            let toast = Toast::new(format!("Saved {name} to Downloads"), "").good();
            toast.action("Show", move |s: &mut App, tx: &mut Tx| {
                if let Err(e) = tx.reveal_path(&path) {
                    s.toast = Some(Toast::new("Couldn’t show the file", e.to_string()).bad());
                }
            })
        }
    });
}

/// Opens the chat at the line that told of it.
fn in_chat(s: &mut App, bot: BotId, message: String) {
    settings::close(s);
    s.open_chat(bot, Some(message));
}
