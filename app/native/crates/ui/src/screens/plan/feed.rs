//! The History tab: what happened in a bot, newest first, one quiet line each under its day. Lines of one thing fold
//! into a row; a line opens what it names, and a change to what the bot remembers or how it is set up can be undone.

use std::collections::{BTreeSet, HashMap, HashSet};

use link::calls::plan::feed::{self, Kind, Line, Open, Tone, Undo, Undoes};
use link::calls::plan::{Ask, Change, Rule};
use link::model::BotId;
use rune::{Color, Cx, El, Icon, PointerPress, Tx, col, el, row, text};

use super::pages::{Got, Numbered, Older, Pages};
use super::parts::{self, Look};
use super::{held, plain};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, At, Item, Kind as Look2, Menu, Toast, item};
use crate::screens::{Place, go};
use crate::theme::{self, Weight, radius};
use crate::words;

/// How far in a run's lines and a change's rules stand: under their row's words.
const INSIDE: f32 = 30.0;

impl Numbered for Line {
    fn number(&self) -> u64 {
        self.seq
    }
}

#[derive(Default)]
pub struct Held {
    /// The kind on show; none is everything.
    pub only: Option<Kind>,
    pages: HashMap<Option<Kind>, Pages<Line>>,
    /// The last event seen before this was opened: what is newer stands over the mark while it is read.
    pub since: Option<u64>,
    /// The runs that are open, by the first event in them.
    opened: BTreeSet<u64>,
    /// The changes that are open, by their id, and the rules in them that are shown whole.
    shown: HashSet<String>,
    whole: HashSet<(String, usize)>,
    changes: HashMap<String, Change>,
    /// Undone from here, until the lines say it themselves.
    undone: HashSet<String>,
    undoing: HashSet<(String, Option<u64>)>,
    /// All that is undone.
    back: HashSet<String>,
    rows: Vec<Row>,
}

pub enum Row {
    Day(i64),
    Since,
    Line { at: usize, seq: u64, inside: bool },
    Run { key: u64, at: usize, count: usize, open: bool },
    End(Option<u64>, u32),
}

impl parts::Row for Row {
    fn key(&self) -> String {
        match self {
            Row::Day(at) => format!("history.day.{}", words::day(*at)),
            Row::Since => "history.since".into(),
            Row::Line { seq, .. } => format!("history.line.{seq}"),
            Row::Run { key, .. } => format!("history.run.{key}"),
            Row::End(last, again) => format!("history.end.{last:?}.{again}"),
        }
    }
}

impl Held {
    fn page(&self) -> Option<&Pages<Line>> {
        self.pages.get(&self.only)
    }

    fn line(&self, at: usize) -> Option<&Line> {
        self.page()?.all.get(at)
    }

    /// The newest one on show, when everything is.
    pub fn top(&self) -> Option<u64> {
        let page = self.page().filter(|p| self.only.is_none() && p.read)?;
        page.all.first().map(|l| l.seq)
    }

    pub fn hear(&mut self, only: Option<Kind>, before: Option<u64>, got: Got<Line>) {
        let page = self.pages.entry(only).or_default();
        match before {
            None => page.newest(got),
            Some(before) => page.earlier(before, got),
        }
    }

    pub fn came(&mut self, line: Line) {
        for only in [None, Some(line.kind)] {
            if let Some(page) = self.pages.get_mut(&only) {
                page.put(vec![line.clone()]);
            }
        }
    }

    /// Shows one kind. Until its own page is read it is what everything held of it.
    pub fn show(&mut self, only: Option<Kind>) {
        self.only = only;
        let all = self.pages.get(&None).map_or(&[][..], |p| &p.all);
        let mine = all.iter().filter(|l| Some(l.kind) == only);
        let known = mine.cloned().collect();
        self.pages
            .entry(only)
            .or_insert_with(|| Pages::knowing(known));
    }

    /// For a picture.
    pub fn open_all(&mut self) {
        self.shown = self.changes.keys().cloned().collect();
        self.opened = self.rows.iter().filter_map(|r| match r {
            Row::Run { key, .. } => Some(*key),
            _ => None,
        }).collect();
    }

    pub fn remembers(&mut self, changes: Vec<Change>) {
        self.changes = changes.into_iter().map(|c| (c.id.clone(), c)).collect();
    }

    /// Whether this is the answer to an Undo of this bot.
    pub fn undid(&mut self, undo: &Undo, item: Option<u64>, ok: bool) -> bool {
        let ours = self.undoing.remove(&(undo.id.clone(), item));
        if !ours || !ok {
            return ours;
        }
        let Some(n) = item else {
            self.undone.insert(undo.id.clone());
            return true;
        };
        let change = self.changes.get_mut(&undo.id);
        if let Some(all) = change.and_then(|c| c.refreshed.as_mut())
            && let Some(rule) = all.items.get_mut(n as usize)
            && !std::mem::replace(&mut rule.undone, true)
        {
            all.undone = all.undone.map(|n| n + 1);
        }
        true
    }

    pub fn lay(&mut self) {
        let lines = self.pages.values().flat_map(|p| &p.all);
        self.back = lines.filter_map(|l| l.undoes.clone()).collect();
        self.back.extend(self.undone.iter().cloned());
        let changes = self.changes.values().filter(|c| c.undone());
        self.back.extend(changes.map(|c| c.id.clone()));

        let Some(page) = self.pages.get(&self.only) else {
            return self.rows.clear();
        };
        let laid = feed::layout(&page.all, self.since, &self.opened, words::wall());
        let mut rows: Vec<Row> = laid
            .into_iter()
            .map(|row| match row {
                feed::Row::Day(at) => Row::Day(at),
                feed::Row::Since => Row::Since,
                feed::Row::Line { at, inside } => Row::Line {
                    at,
                    seq: page.all[at].seq,
                    inside,
                },
                feed::Row::Run { key, at, count, open } => Row::Run { key, at, count, open },
            })
            .collect();
        if page.read && (!rows.is_empty() || page.older != Older::None) {
            rows.push(Row::End(page.last, page.again));
        }
        self.rows = rows;
    }
}

fn this(s: &App) -> Option<&Held> {
    held(s).map(|h| &h.feed)
}

fn rows(s: &App) -> &[Row] {
    this(s).map_or(&[], |h| &h.rows)
}

fn older(s: &mut App) {
    let Some(bot) = s.open.clone() else {
        return;
    };
    let ask = |h: &mut Held| h.pages.get_mut(&h.only)?.ask();
    if let Some(before) = s.screens.plan.feed(&bot, ask) {
        super::ask(s, Ask::Before(before));
    }
}

/// Shows one kind, or everything.
pub fn pick(s: &mut App, only: Option<Kind>) {
    if let Some(bot) = s.open.clone() {
        s.screens.plan.feed(&bot, |h| h.show(only));
    }
}

const FILTER: &str = "history.filter";

/// The one line over the list: the way to the decisions, and at its end the kind on show.
pub fn head(s: &App, cx: &Cx<App>, look: &Look) -> El {
    let t = look.t;
    let count = held(s).map_or(0, |h| h.decided.live());
    let decisions = row()
        .key("history.decisions")
        .role("link")
        .label(match count {
            0 => "Decisions".into(),
            n => format!("Decisions, {n}"),
        })
        .focusable(true)
        .items_center()
        .gap(8.0)
        .ml(-8.0)
        .py(4.0)
        .px(8.0)
        .radius(radius::MD)
        .hover(t.hover)
        .focus_ring(2.0, -2.0, t.focus)
        .on_press(|s: &mut App, tx: &mut Tx| {
            if let Some(bot) = s.open.clone() {
                super::decided::open(s, &bot, None, tx);
            }
        })
        .child(text("Decisions").font(theme::sm()).color(t.text))
        .children((count > 0).then(|| {
            text(count.to_string())
                .font(parts::figures(theme::xs()))
                .color(t.faint)
        }))
        .child(icon(&icons::CHEVRON_RIGHT, 12.0, t.faint));
    let only = this(s).and_then(|h| h.only);
    let word = only.map_or("Everything", Kind::word);
    let open = |s: &mut App, _: &mut Tx| {
        s.menu = Some(Menu::new(At::UnderEnd(FILTER.into()), "Show", kinds));
    };
    let filter = match only {
        None => parts::tool(
            look,
            FILTER.into(),
            &icons::LIST_FILTER,
            format!("Show: {word}"),
            open,
        ),
        Some(_) => kit::button(cx, FILTER, word, Look2::Secondary, open)
            .icon(&icons::LIST_FILTER)
            .build()
            .label(format!("Show: {word}"))
            .mr(8.0),
    };
    let menu = s.menu.as_ref().is_some_and(|m| m.is_at(FILTER));
    row()
        .w_full()
        .items_center()
        .justify_between()
        .gap(8.0)
        .min_h(32.0)
        .pt(4.0)
        .pl(16.0)
        .pr(8.0)
        .child(decisions)
        .child(filter.help("Show one kind of event").expanded(menu))
}

fn kinds(s: &App) -> Vec<Item> {
    let only = this(s).and_then(|h| h.only);
    let one = |of: Option<Kind>| {
        let word = of.map_or("Everything", Kind::word);
        item(word, move |s, _| pick(s, of)).checked(of == only).into()
    };
    let dms = super::has_letters(s);
    let all = Kind::ALL.into_iter().filter(|k| dms || *k != Kind::Messages);
    [one(None), Item::Line]
        .into_iter()
        .chain(all.map(|k| one(Some(k))))
        .collect()
}

/// Everything under the head.
pub fn view(s: &App, cx: &mut Cx<App>, look: Look) -> El {
    let page = this(s).and_then(Held::page);
    let some = page.is_some_and(|p| !p.all.is_empty() || p.older != Older::None);
    if some {
        return parts::list("history.list", "Activity", look, s, rows, draw);
    }
    let everything = this(s).is_none_or(|h| h.only.is_none());
    match page {
        Some(p) if p.read && everything => {
            let line = "What happens in this bot shows here as it happens.";
            parts::empty(&look, "Nothing has happened yet", line)
        }
        Some(p) if p.read => {
            let all = kit::button(cx, "history.all", "Show everything", Look2::Secondary, |s: &mut App, _: &mut Tx| {
                pick(s, None);
            });
            parts::empty(&look, "Nothing of this kind", "").child(all.build().mt(8.0))
        }
        _ if !parts::live(s) => {
            parts::page_note(cx, &look, "Activity shows once you’re connected.", None)
        }
        Some(Pages { failed: Some(why), .. }) => {
            // A hub from before this was in it: asking again helps nothing.
            if why.code == "not_found" && why.message.starts_with("No tool") {
                let words = "This workspace is older than the app: update it to see a bot’s activity.";
                return parts::page_note(cx, &look, words, None);
            }
            let retry = kit::button(cx, "history.retry", "Retry", Look2::Secondary, parts::again);
            let title = "Couldn’t read the activity";
            parts::empty(&look, title, &super::why(why)).child(retry.build().mt(8.0))
        }
        _ => parts::bones(&look, "Loading the activity", &[1.0, 0.7, 0.85, 0.55]),
    }
}

fn draw(s: &App, row: &Row, key: &str, look: &Look) -> El {
    let Some(this) = this(s) else {
        return el();
    };
    match row {
        Row::Day(at) => parts::day(look, *at),
        Row::Since => since(look),
        Row::Line { at, inside, .. } => {
            let Some(line) = this.line(*at) else {
                return el();
            };
            one(s, look, key, this, line, *inside)
        }
        Row::Run { key: run, at, count, open } => {
            let Some(line) = this.line(*at) else {
                return el();
            };
            folded(s, look, key, line, *run, *count, *open)
        }
        Row::End(..) => {
            let older = this.page().map_or(Older::None, |p| p.older);
            let all = "That’s everything from the last 30 days.";
            parts::end(look, &older, all, self::older)
        }
    }
}

fn since(look: &Look) -> El {
    let ink = look.t.accent;
    row()
        .role("separator")
        .label("Since you last looked")
        .items_center()
        .gap(8.0)
        .pt(8.0)
        .px(8.0)
        .child(text("Since you last looked").font(theme::xs()).color(ink))
        .child(el().h(1.0).grow(1.0).fill(ink.alpha(0.5)))
}

fn glyph(of: feed::Icon) -> &'static Icon {
    use feed::Icon as I;
    match of {
        I::Started => &icons::PLAY,
        I::Finished => &icons::CIRCLE_CHECK,
        I::Failed => &icons::CIRCLE_X,
        I::Cancelled => &icons::CIRCLE_SLASH,
        I::Review => &icons::MESSAGE_SQUARE_TEXT,
        I::Queued => &icons::GIT_PULL_REQUEST_ARROW,
        I::Merged => &icons::GIT_MERGE,
        I::SentBack => &icons::UNDO_2,
        I::Refused => &icons::BAN,
        I::Approval => &icons::HAND,
        I::Secret => &icons::KEY_ROUND,
        I::Answered => &icons::SHIELD_CHECK,
        I::Order => &icons::LIST_PLUS,
        I::OrderDone => &icons::FLAG,
        I::Decision => &icons::SCALE,
        I::Warning => &icons::TRIANGLE_ALERT,
        I::Device => &icons::SMARTPHONE,
        I::Cap => &icons::GAUGE,
        I::Message => &icons::MESSAGE_SQUARE,
        I::Memory => &icons::BOOKMARK,
        I::Setup => &icons::SLIDERS_HORIZONTAL,
        I::Connection => &icons::PLUG,
        I::Vault => &icons::LOCK,
        I::Activity => &icons::INFO,
    }
}

fn tone(look: &Look, tone: Tone) -> Color {
    match tone {
        Tone::NeedsYou => look.t.warning,
        Tone::Failed => look.t.danger,
        Tone::Done => look.t.success,
        Tone::Quiet => look.t.faint,
    }
}

/// What a line and a run have in common: the icon, what happened, and beside it why or what of.
fn body(s: &App, look: &Look, key: &str, line: &Line, title: String, more: String) -> El {
    let t = look.t;
    let loud = line.strong || line.tone == Tone::NeedsYou;
    let style = if loud { theme::sm().strong() } else { theme::sm() };
    let mut title = parts::route(&plain(s, &title), style, t.text);
    if more.is_empty() {
        title = title.grow(1.0).min_w(0.0);
    } else {
        // What happened is said whole before what of, as long as both have room.
        let names = line.kind == Kind::Messages;
        title = title.shrink().max_w_frac(if names { 0.66 } else { 0.6 });
    }
    let more = (!more.is_empty()).then(|| {
        let first = plain(s, more.lines().next().unwrap_or_default());
        parts::cut(first, theme::xs(), t.quiet).grow(1.0)
    });
    parts::seat(look, key)
        .items_center()
        .gap(8.0)
        .min_h(32.0)
        .py(4.0)
        .px(8.0)
        .child(icon(glyph(line.icon), 14.0, tone(look, line.tone)))
        .child(title)
        .children(more)
}

/// What can be undone of a change that is open or can be opened.
struct Left {
    /// All of it at once: more than one is left, or some aren't in the list.
    all: bool,
    /// How many it made beyond those it lists.
    more: u64,
}

fn left(change: &Change) -> Option<Left> {
    let r = change.refreshed.as_ref()?;
    let listed = r.items.len() as u64;
    let total = r.total.unwrap_or(listed);
    let open = r.items.iter().filter(|i| !i.undone).count() as u64;
    let left = total.saturating_sub(r.undone.unwrap_or(listed - open));
    Some(Left {
        all: left > 1 || left > open,
        more: total.saturating_sub(listed),
    })
}

fn one(s: &App, look: &Look, key: &str, this: &Held, line: &Line, inside: bool) -> El {
    let t = look.t;
    let Some(bot) = s.open.clone() else {
        return el();
    };
    let change = line.undo.as_ref().and_then(|u| this.changes.get(&u.id));
    let undo = line
        .undo
        .as_ref()
        .filter(|_| !change.is_some_and(Change::dropped));
    let undone = line.undone || undo.is_some_and(|u| this.back.contains(&u.id));
    let busy = undo.is_some_and(|u| this.undoing.contains(&(u.id.clone(), None)));
    let several = undo.filter(|u| u.of == Undoes::Refreshed);
    let left = several.and(change).and_then(left);
    let open = several.is_some_and(|u| this.shown.contains(&u.id));

    let mut row = body(s, look, key, line, line.text.clone(), line.detail.clone())
        .label(said(s, look, line));
    if inside {
        row = row.pl(INSIDE);
    }
    let quiet = |words: &str| text(words.to_string()).font(theme::xs()).color(t.faint);
    if undone {
        row = row.child(quiet("Undone"));
    } else if busy {
        row = row.child(quiet("Undoing…"));
    } else if let Some(undo) = undo.filter(|_| left.as_ref().is_none_or(|l| l.all)) {
        let label = if several.is_some() { "Undo all" } else { "Undo" };
        let (bot, undo) = (bot.clone(), undo.clone());
        let press = move |s: &mut App, _: &mut Tx| take_back(s, &bot, &undo, None);
        row = row.child(parts::act(look, format!("{key}/undo"), label, press));
    }
    row = row.child(parts::clock(look, line.at));
    let menu = (bot.clone(), line.clone(), undo.filter(|_| !undone && !busy).cloned());
    row = row.on_secondary_press(move |s: &mut App, p: PointerPress, _: &mut Tx| {
        let (bot, line, undo) = menu.clone();
        let label = plain(s, &line.text);
        s.menu = Some(Menu::at(p, label, move |s| choices(s, &bot, &line, undo.as_ref())));
    });
    if let (Some(undo), Some(left)) = (several, left) {
        let id = undo.id.clone();
        row = row
            .expanded(open)
            .hover(t.hover)
            .child(parts::chevron(look, open))
            .on_press(move |s: &mut App, _: &mut Tx| {
                let bot = s.open.clone().unwrap_or_default();
                s.screens.plan.feed(&bot, |h| flip(&mut h.shown, id.clone()));
            });
        if !open {
            return row;
        }
        let items = change.and_then(|c| c.refreshed.as_ref()).map_or(&[][..], |r| &r.items);
        let rules = items.iter().enumerate();
        return col()
            .child(row)
            .child(
                col()
                    .role("list")
                    .label("Memory changes")
                    .gap(4.0)
                    .pt(4.0)
                    .pr(8.0)
                    .pb(8.0)
                    .pl(INSIDE)
                    .children(rules.map(|(n, r)| rule(s, look, key, this, &bot, undo, n, r, undone)))
                    .children((left.more > 0).then(|| {
                        text(format!("and {} more", left.more))
                            .font(theme::xs())
                            .color(t.quiet)
                            .pl(64.0)
                    })),
            );
    }
    let Some(open) = line.open.clone() else {
        return row;
    };
    row.hover(t.hover)
        .on_press(move |s: &mut App, tx: &mut Tx| follow(s, &bot, &open, tx))
}

/// One line for whoever hears it: what happened, what of, and when.
fn said(s: &App, look: &Look, line: &Line) -> String {
    let mut out = plain(s, &line.text);
    if !line.detail.is_empty() {
        out = format!("{out}, {}", plain(s, &line.detail));
    }
    format!("{out}, {}", look.whole(line.at))
}

fn flip<T: std::hash::Hash + Eq>(set: &mut HashSet<T>, one: T) {
    if !set.remove(&one) {
        set.insert(one);
    }
}

/// Where a rule is written.
fn file(rule: &Rule) -> String {
    match (&rule.topic, &*rule.scope) {
        (Some(topic), _) => format!("{topic}.md: "),
        (None, "user") => "user.md: ".into(),
        _ => String::new(),
    }
}

/// One rule of a change: what became of it and its words, whole with what it was once pressed.
#[allow(clippy::too_many_arguments)]
fn rule(
    s: &App,
    look: &Look,
    key: &str,
    this: &Held,
    bot: &BotId,
    undo: &Undo,
    n: usize,
    rule: &Rule,
    all_undone: bool,
) -> El {
    let t = look.t;
    let word = match rule {
        Rule { forgotten: true, .. } => "Removed",
        Rule { replaced: Some(_), .. } => "Updated",
        _ => "Added",
    };
    let undone = rule.undone || all_undone;
    let whole = this.whole.contains(&(undo.id.clone(), n));
    let ink = if undone { t.faint } else { t.text };
    let bare = |words: &str| plain(s, &words.replace('`', ""));
    let words = format!("{}{}", file(rule), bare(&rule.text));
    let words = text(words)
        .font(theme::xs())
        .color(ink)
        .wrap_anywhere()
        .max_lines(if whole { 0 } else { 2 });
    let more = |label: &str, what: &Option<String>| {
        let what = what.as_ref().filter(|_| whole)?;
        let words = text(format!("{label}: {}", bare(what)));
        Some(words.font(theme::xs()).color(t.quiet).wrap_anywhere())
    };
    let id = undo.id.clone();
    let main = col()
        .key(format!("{key}/rule.{n}"))
        .role("button")
        .expanded(whole)
        .focusable(true)
        .focus_group_item(false)
        .grow(1.0)
        .min_w(0.0)
        .gap(2.0)
        .radius(radius::XS)
        .focus_ring(2.0, 2.0, t.focus)
        .on_press(move |s: &mut App, _: &mut Tx| {
            let bot = s.open.clone().unwrap_or_default();
            s.screens.plan.feed(&bot, |h| flip(&mut h.whole, (id.clone(), n)));
        })
        .child(words)
        .children(more("Was", &rule.replaced))
        .children(more("Why", &rule.reason));
    let item = Some(n as u64);
    let quiet = |words: &str| text(words.to_string()).font(theme::xs()).color(t.faint).px(4.0);
    let end = if undone {
        quiet("Undone")
    } else if this.undoing.contains(&(undo.id.clone(), item)) {
        quiet("Undoing…")
    } else {
        let (bot, undo) = (bot.clone(), undo.clone());
        let press = move |s: &mut App, _: &mut Tx| take_back(s, &bot, &undo, item);
        parts::act(look, format!("{key}/undo.{n}"), "Undo", press)
    };
    row()
        .role("listitem")
        .items_start()
        .gap(8.0)
        .child(text(word).font(theme::xs()).color(t.quiet).w(56.0))
        .child(main)
        .child(end)
}

fn folded(s: &App, look: &Look, key: &str, line: &Line, run: u64, count: usize, open: bool) -> El {
    let Some(what) = &line.run else {
        return el();
    };
    let latest = match (what, line.detail.is_empty()) {
        (feed::Run::Started(_) | feed::Run::Messages(_), false) => &line.detail,
        _ => &line.text,
    };
    let label = what.label(count);
    // Two names leave little room; what one of them said last needs no word before it.
    let more = match what {
        feed::Run::Messages(_) => latest.clone(),
        _ => format!("Latest: {latest}"),
    };
    body(s, look, key, line, label.clone(), more)
        .label(format!("{}, {}", plain(s, &label), look.whole(line.at)))
        .expanded(open)
        .hover(look.t.hover)
        .on_press(move |s: &mut App, _: &mut Tx| {
            let bot = s.open.clone().unwrap_or_default();
            s.screens.plan.feed(&bot, |h| {
                if !h.opened.remove(&run) {
                    h.opened.insert(run);
                }
            });
        })
        .child(parts::clock(look, line.at))
        .child(parts::chevron(look, open))
}

fn choices(s: &App, bot: &BotId, line: &Line, undo: Option<&Undo>) -> Vec<Item> {
    let mut out = Vec::new();
    if let Some(open) = line.open.clone() {
        let bot = bot.clone();
        out.push(item("Open", move |s, tx| follow(s, &bot, &open, tx)).into());
    }
    if let Some(undo) = undo.cloned() {
        let bot = bot.clone();
        let word = match undo.of {
            Undoes::Refreshed => "Undo all",
            _ => "Undo",
        };
        let undo = item(word, move |s, _| take_back(s, &bot, &undo, None));
        out.push(undo.icon(&icons::UNDO_2).into());
    }
    if !out.is_empty() {
        out.push(Item::Line);
    }
    let words = match line.detail.is_empty() {
        true => plain(s, &line.text),
        false => format!("{}: {}", plain(s, &line.text), plain(s, &line.detail)),
    };
    out.push(item("Copy text", move |_, tx| tx.copy(words.clone())).into());
    let id = match &line.open {
        Some(Open::Agent(id) | Open::Order(id) | Open::Request(id)) => Some(id),
        Some(Open::Messages(id) | Open::Decisions(id)) => id.as_ref(),
        _ => None,
    };
    if let Some(id) = id.cloned() {
        out.push(item("Copy id", move |_, tx| tx.copy(id.clone())).into());
    }
    out
}

/// Opens what a line names.
fn follow(s: &mut App, bot: &BotId, open: &Open, tx: &mut Tx) {
    match open.clone() {
        Open::Agent(id) => go(s, Place::Agent(bot.clone(), id), tx),
        Open::Order(id) => go(s, Place::Order(bot.clone(), id), tx),
        Open::Pull(repo, number) => super::pull(s, bot, &feed::pull_url(&repo, number), tx),
        Open::Decisions(id) => super::decided::open(s, bot, id.as_deref(), tx),
        Open::Messages(id) => {
            pick(s, Some(Kind::Messages));
            s.screens.plan.letters(bot, |h| h.goto(id));
        }
        // The chat shows it by the message it stands in, which may be further back than what it holds.
        Open::Request(id) => s.open_chat(bot.clone(), Some(id)),
    }
}

fn take_back(s: &mut App, bot: &BotId, undo: &Undo, item: Option<u64>) {
    let one = (undo.id.clone(), item);
    if s.screens.plan.feed(bot, |h| h.undoing.insert(one)) {
        super::ask(s, Ask::Undo(bot.clone(), undo.clone(), item));
    }
}

/// What became of an Undo.
pub fn undone(s: &mut App, undo: &Undo, item: Option<u64>, got: Result<(), link::conn::CallError>) {
    let bots: Vec<_> = s.screens.plan.bots.keys().cloned().collect();
    for bot in bots {
        s.screens.plan.feed(&bot, |h| h.undid(undo, item, got.is_ok()));
    }
    if let Err(why) = got {
        s.toast = Some(Toast::new("Couldn’t undo", super::why(&why)).bad());
    }
}
