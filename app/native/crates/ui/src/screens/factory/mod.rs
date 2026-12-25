//! Every bot's work at a glance: what came out in a range of days, and what it cost.

mod bar;
mod ci;
mod columns;
mod filters;
mod lead;
mod list;
mod model;
mod page;
mod parts;
mod requests;
mod slow;
mod tiles;
mod trend;

use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

use link::calls::factory::{Ask, Covered, Figures, Heard, Want};
use link::conn::CallError;
use link::model::{BotId, Conn};
use rune::{Cx, El, ScrollSpec, Tx, col, el, row, text};

pub(crate) use bar::{offline, tabs, top};
use filters::Filters;
use model::Sort;
use page::{Page, Rows};
use parts::{Line, Paper, quiet, say, title};

use super::palette::Group;
use super::time::custom::{self, Custom};
use super::time::format::day_year;
use super::{Offer, Part, Place, Screen};
use crate::State as App;
use crate::commands::{Command, On};
use crate::kit::{self, dialog, dot};
use crate::theme::{self, Theme, Weight, radius};

pub(crate) const TABS: [(Screen, &str); 2] =
    [(Screen::Factory, "Output"), (Screen::Time, "Agent time")];
pub(crate) const OFFLINE: &str =
    "Not connected to the workspace. The figures come back when it reconnects.";
/// The filters' name among what a start keeps.
const KEPT: &str = "factory.filters";
/// Answers held, so that a filter used a moment ago shows at once.
const HELD: usize = 12;
const WIDEST: f32 = 1280.0;
const DETAILS: &str = "factory.details";

#[derive(Default)]
pub struct State {
    /// Whether this workspace counts merges at all; none until it said so.
    has: Option<bool>,
    answers: BTreeMap<Want, Result<Arc<Figures>, CallError>>,
    filters: Filters,
    bot: Option<BotId>,
    /// The moment the range ends at, set as the filters are.
    now: i64,
    want: Option<Want>,
    page: Option<Page>,
    sort: Sort,
    /// Which CI time the chart shows: runner time rather than wall time.
    runner: bool,
    /// Counts what changes the list's rows.
    version: u64,
    /// The column whose merges are looked into.
    picked: Option<usize>,
    listed: Listed,
    over: Option<Over>,
    /// The mark last pointed at in a chart: a press is on it also once its card is gone.
    aim: Option<(&'static str, usize)>,
    /// The folds that are open, and the lists shown whole.
    open: BTreeSet<String>,
    dialog: Option<Dialog>,
    custom: Custom,
    /// Counts the filters set: each page begins at its top.
    turns: u32,
}

/// The merges on show.
#[derive(Default)]
enum Listed {
    #[default]
    Loading,
    Failed,
    Rows(Rows),
}

/// The mark of a chart that is pointed at, by the pointer or the arrow keys, and where in the chart it is.
#[derive(Clone, Copy, PartialEq)]
struct Over {
    chart: &'static str,
    at: usize,
    x: f32,
    y: f32,
}

#[derive(Clone, Copy, PartialEq)]
enum Dialog {
    Requests,
    Lead,
    Range,
    Seen,
}

impl State {
    /// The period taken apart from the start, for pictures and tests.
    #[doc(hidden)]
    pub fn unfold(&mut self) {
        self.toggle(DETAILS);
    }

    fn toggle(&mut self, key: &str) {
        if !self.open.remove(key) {
            self.open.insert(key.into());
        }
        self.version += 1;
    }

    /// `None` lets go of a mark of this chart only: another may have taken over already.
    fn point(&mut self, chart: &'static str, at: Option<Over>) {
        if at.is_some() || self.aim.is_some_and(|a| a.0 == chart) {
            self.aim = at.map(|o| (chart, o.at));
            self.over = at;
        }
    }

    fn aimed(&self, chart: &'static str) -> Option<usize> {
        self.aim.filter(|a| a.0 == chart).map(|a| a.1)
    }

    fn scroller(&self) -> String {
        format!("factory.scroll/{}", self.turns)
    }

    /// Draws the figures that answer the filters, holding on to the column that was picked.
    fn read(&mut self) {
        let Some(want) = &self.want else { return };
        let Some(Ok(data)) = self.answers.get(want) else {
            self.page = None;
            return self.list();
        };
        let on = self
            .picked
            .and_then(|i| Some(self.page.as_ref()?.columns.get(i)?.from));
        let page = Page::of(want.clone(), data.clone());
        self.picked = on.and_then(|from| page.columns.iter().position(|c| c.from == from));
        self.over = None;
        // A column aimed at stays so in figures of the same days.
        let days = |p: &Page| p.columns.iter().map(|c| c.from).collect::<Vec<_>>();
        if self.page.as_ref().map(days) != Some(days(&page)) {
            self.aim = None;
        }
        self.page = Some(page);
        self.list();
    }

    fn list(&mut self) {
        self.version += 1;
        self.listed = match (&self.page, self.detail()) {
            (None, _) => Listed::Loading,
            (Some(page), None) => {
                Listed::Rows(Rows::of(page, page.data.clone(), self.picked, self.sort))
            }
            (Some(page), Some(want)) => match self.answers.get(&want) {
                None => Listed::Loading,
                Some(Err(_)) => Listed::Failed,
                Some(Ok(from)) => {
                    Listed::Rows(Rows::of(page, from.clone(), self.picked, self.sort))
                }
            },
        };
    }

    fn detail(&self) -> Option<Want> {
        self.page.as_ref()?.detail(self.picked)
    }

    fn hold(&mut self, want: Want, answer: Result<Arc<Figures>, CallError>) {
        // Figures that couldn't be read anew stay: they are still what it said last.
        if answer.is_err() && matches!(self.answers.get(&want), Some(Ok(_))) {
            return;
        }
        let detail = self.detail();
        while self.answers.len() >= HELD && !self.answers.contains_key(&want) {
            let kept = |w: &&Want| Some(*w) != self.want.as_ref() && Some(*w) != detail.as_ref();
            let Some(old) = self.answers.keys().find(kept).cloned() else {
                break;
            };
            self.answers.remove(&old);
        }
        let shown = self.want.as_ref() == Some(&want);
        self.answers.insert(want, answer);
        if shown {
            self.read();
        } else {
            self.list();
        }
    }
}

pub(crate) fn clock(s: &App) -> i64 {
    let ms = |d: Duration| d.as_millis() as i64;
    s.shell
        .now
        .unwrap_or_else(|| UNIX_EPOCH.elapsed().map_or(0, ms))
}

/// Shows what the filters ask for, from what is held if it is, and asks for it anew.
fn look(s: &mut App) {
    let now = clock(s);
    let page = &mut s.screens.factory;
    let show = page.filters.show(page.bot.clone(), now);
    let want = &show.want;
    page.now = now;
    if page.want.as_ref() != Some(want) {
        (page.picked, page.over, page.page) = (None, None, None);
        page.aim = None;
        page.open.clear();
        page.turns += 1;
    }
    page.want = Some(want.clone());
    page.read();
    s.send(Ask::Show(Some(show)).into());
}

fn of_bot(s: &mut App, bot: Option<BotId>) {
    s.screens.factory.bot = bot;
    look(s);
}

/// Looks into a column's merges; the same one again lets go of it.
fn pick(s: &mut App, i: usize, tx: &mut Tx) {
    let page = &mut s.screens.factory;
    page.over = None;
    page.open
        .retain(|k| !k.starts_with("slow") && !k.starts_with("list"));
    if page.picked == Some(i) {
        page.picked = None;
        page.list();
        return tx.scroll_to_y(page.scroller(), 0.0);
    }
    page.picked = Some(i);
    page.toggle(&slow::row_key(0));
    let ask = page
        .detail()
        .filter(|w| !matches!(page.answers.get(w), Some(Ok(_))));
    // One that failed is asked for again.
    if let Some(want) = &ask {
        page.answers.remove(want);
    }
    page.list();
    slow::reveal(tx);
    if let Some(want) = ask {
        s.send(Ask::Detail(want).into());
    }
}

fn bot_title(s: &App, bot: &BotId) -> String {
    s.bots
        .iter()
        .find(|b| b.id == *bot)
        .map_or("a bot".into(), |b| b.title.clone())
}

impl Part for State {
    fn shown(s: &mut App) {
        if let Some(kept) = s.shell.kept(KEPT) {
            s.screens.factory.filters = Filters::read(kept);
        }
        look(s);
    }

    fn left(s: &mut App) {
        let page = &mut s.screens.factory;
        (page.over, page.aim, page.dialog) = (None, None, None);
        s.send(Ask::Show(None).into());
    }

    fn on(s: &App, command: Command) -> On {
        match command {
            Command::Factory if s.screens.factory.has != Some(false) => On::Yes,
            _ => On::Hidden,
        }
    }

    fn run(s: &mut App, _: Command, tx: &mut Tx) {
        Self::go(s, Place::Factory, tx);
    }

    fn takes(place: &Place) -> bool {
        *place == Place::Factory
    }

    fn go(s: &mut App, _: Place, tx: &mut Tx) {
        tx.instant();
        s.turn(Screen::Factory);
    }

    fn offers(s: &App) -> Vec<Offer> {
        if s.screen != Screen::Factory {
            return Vec::new();
        }
        let page = &s.screens.factory;
        let offer = |id: &str, title: &str, run: fn(&mut App)| Offer {
            id: id.into(),
            title: title.into(),
            detail: String::new(),
            group: Group::Actions,
            also: &[],
            run: Rc::new(move |s, _| run(s)),
        };
        let compare = if page.filters.compare {
            "Factory: stop comparing"
        } else {
            "Factory: compare with the period before"
        };
        let mut out = vec![offer("factory:compare", compare, bar::compare)];
        if page.bot.is_some() {
            out.push(offer("factory:all", "Factory: all bots", |s| {
                of_bot(s, None)
            }));
        }
        out
    }

    fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
        let page = &s.screens.factory;
        let close = |s: &mut App| s.screens.factory.dialog = None;
        let lines = |lines: Vec<String>, cx: &Cx<App>| {
            let t = theme::of(cx);
            lines.into_iter().map(|line| say(t, line)).collect()
        };
        let about = |title: &str, words: &str, body: Vec<El>, cx: &Cx<App>| {
            let said = kit::Dialog {
                title: title.into(),
                words: Some(words.into()),
                body,
                foot: Vec::new(),
                width: 520.0,
            };
            dialog(cx, "factory.about", said, close)
        };
        match page.dialog? {
            Dialog::Range => {
                let place = custom::Place {
                    keys: [
                        "factory.custom",
                        "factory.custom.since",
                        "factory.custom.until",
                    ],
                    at: |s| &mut s.screens.factory.custom,
                    close,
                    apply: bar::custom,
                };
                Some(custom::view(&page.custom, page.now, place, cx))
            }
            Dialog::Requests => {
                let words = "Elapsed time from when you asked for a request to when the lead marked it done. Each \
                             request counts once, whether it merged several changes or none.";
                Some(about(
                    "Request time",
                    words,
                    lines(requests::about(page.page.as_ref()?)?, cx),
                    cx,
                ))
            }
            Dialog::Seen => {
                let words = "Each act you make (a chat message, an approval, a review, a steer, time with the app \
                             open on a bot) counts the least time it could take; acts under five minutes apart join \
                             into one stretch.";
                let page = page.page.as_ref()?;
                let title = "Your minutes, from what fleetd sees";
                Some(about(title, words, tiles::seen(theme::of(cx), page), cx))
            }
            Dialog::Lead => {
                let words = "Elapsed time from the request to each change merging. One order can produce several \
                             changes. Each counts separately.";
                Some(about(
                    "Order to merge",
                    words,
                    lines(lead::about(page.page.as_ref()?), cx),
                    cx,
                ))
            }
        }
    }
}

/// What the link says.
pub(crate) fn heard(s: &mut App, heard: Heard) {
    let page = &mut s.screens.factory;
    match heard {
        Heard::Has(has) => page.has = Some(has),
        Heard::Figures(want, answer) => {
            let was = page.detail();
            page.hold(want, answer);
            let moved = page.detail().filter(|w| Some(w) != was.as_ref());
            let held = |w: &Want| matches!(page.answers.get(w), Some(Ok(_)));
            let Some(want) = moved.filter(|w| !held(w)) else {
                return;
            };
            // Read anew, the picked column reaches further than its own merges do. They stand until the rest is here.
            if let Some(Ok(merges)) = was.and_then(|w| page.answers.get(&w)).cloned() {
                page.answers.insert(want.clone(), Ok(merges));
                page.list();
            }
            s.send(Ask::Detail(want).into());
        }
    }
}

/// Why there is no answer, and what helps.
pub(crate) fn why(e: &CallError) -> String {
    let says = match e.code.as_str() {
        "offline" | "disconnected" => OFFLINE,
        "timeout" => "The workspace took too long to answer. Try a shorter range.",
        "forbidden" => "This app’s key can’t read these figures on this workspace.",
        "not_found" => "The workspace has no figures for this yet.",
        _ => "The workspace couldn’t answer.",
    };
    match &e.fix {
        Some(fix) => format!("{says} {fix}"),
        None => says.into(),
    }
}

/// Away for longer than a blink.
pub(crate) fn away(s: &App) -> bool {
    !matches!(
        s.conn,
        Conn::Live { .. } | Conn::Starting | Conn::Connecting { attempt: ..=1, .. }
    )
}

fn empty(t: &Theme, strong: Option<&str>, words: impl Into<String>) -> El {
    let strong = strong.map(|s| {
        text(s.to_string())
            .font(theme::md().strong())
            .color(t.text)
            .wrap()
    });
    col()
        .gap(4.0)
        .px(24.0)
        .py(24.0)
        .children(strong)
        .child(say(t, words).color(t.quiet))
}

/// Where the figures will be.
fn loading(t: &Theme, wide: f32) -> El {
    let bone = |w: f32, h: f32| el().size(w, h).radius(radius::SM).fill(t.hover);
    let one = (wide - 32.0) / 3.6;
    let parts =
        [1.4, 1.2, 1.0].map(|share| row().w(one * share).child(bone(120.0_f32.min(one), 70.0)));
    let lines = (0..6).map(|_| {
        col()
            .w_full()
            .h(48.0)
            .child(el().w_full().h(1.0).fill(t.hairline))
    });
    // Named, or its grey would fade out of the figures that come in its place.
    col()
        .key("factory.wait")
        .role("status")
        .label("Loading the figures")
        .w_full()
        .h(390.0)
        .gap(16.0)
        .child(bone(260.0_f32.min(wide), 24.0))
        .child(row().gap(16.0).children(parts))
        .child(col().w_full().children(lines))
}

pub fn view(s: &App, cx: &mut Cx<App>) -> El {
    let t = theme::of(cx);
    let page = &s.screens.factory;
    let side = s.shell.room();
    let window = cx.window_size().0;
    let wide = (window - side - 48.0).clamp(280.0, WIDEST);
    let answer = page.want.as_ref().and_then(|w| page.answers.get(w));
    let gone = away(s);
    let body = match (&page.page, answer) {
        (Some(data), _) => figures(
            s,
            &Paper {
                t,
                still: cx.is_reduced_motion(),
                wide,
                page: data,
                s: page,
            },
        ),
        (None, _) if page.has == Some(false) => empty(
            t,
            Some("This workspace doesn’t report metrics yet"),
            "Update fleetd on the workspace’s machine, and merges, order to merged and your minutes show here.",
        ),
        (None, Some(Err(e))) => {
            empty(t, Some("The workspace couldn’t answer"), why(e)).role("alert")
        }
        (None, _) if gone => empty(t, None, OFFLINE),
        (None, _) => loading(t, wide),
    };
    let name = match &page.bot {
        Some(bot) => format!("Factory: {}", bot_title(s, bot)),
        None => "Factory".into(),
    };
    let mut end: Vec<El> = tabs(s, cx, Screen::Factory).into_iter().collect();
    if gone && page.page.is_some() {
        end.push(offline(t));
    }
    let scroll = col()
        .key(page.scroller())
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec::default())
        .child(
            col()
                .w_full()
                .pt(16.0)
                .px(24.0)
                .pb(32.0)
                .child(body.max_w(WIDEST)),
        );
    whole()
        .child(top(
            s,
            cx,
            Vec::new(),
            name,
            "What came out, and what it cost you",
            end,
        ))
        .child(bar::filters(s, cx))
        .child(scroll)
        .children(card(page, cx))
}

/// A page of figures. It and what changes in it are there at once: a press would else fade it through what stood there
/// and slide its rows to their places.
pub fn whole() -> El {
    col()
        .w_full()
        .h_full()
        .instant_changes()
        .transition(rune::Transition::none())
}

fn card(s: &State, cx: &mut Cx<App>) -> Option<El> {
    let (over, page) = (s.over.as_ref()?, s.page.as_ref()?);
    let (name, lines): (String, Vec<Line>) = match over.chart {
        lead::KEY => lead::said(page, over.at),
        ci::KEY => ci::said(page, s.runner, over.at),
        chart => columns::said(theme::of(cx), page, chart, over.at),
    };
    parts::card(cx, over, name, lines)
}

fn figures(s: &App, p: &Paper) -> El {
    let (t, page) = (p.t, p.page);
    let data = &page.data;
    let coverage = &data.coverage;
    let warn = |words: String| text(words).font(theme::xs()).color(t.warning).wrap();
    let stale = coverage.stale.iter().map(|stale| {
        let words = quiet(t, format!("{}. Its figures stop there.", stale.reason)).color(t.text);
        row()
            .items_start()
            .gap(8.0)
            .child(dot(t.warning, 6.0).mt(6.0))
            .child(words.min_w(0.0))
    });
    let mut out = col().w_full().gap(24.0);
    if !coverage.stale.is_empty() {
        out = out.child(col().role("note").gap(4.0).children(stale));
    }
    if data.since.0 > page.want.since {
        let from = page
            .columns
            .first()
            .map_or(String::new(), |c| day_year(c.from));
        out = out.child(warn(format!(
            "Showing only the range available from {from}."
        )));
    }
    let short =
        |r: &Covered| r.partly || r.known_since.as_ref().is_some_and(|at| at.0 > data.since.0);
    if coverage.repos.iter().any(short) {
        out = out.child(warn(
            "Some repos have only part of this history. Earlier figures may be incomplete.".into(),
        ));
    }
    out = out.children(requests::view(p, s));
    let none = data.tiles.merged.n == 0;
    out = if none {
        out.child(nothing(p))
    } else {
        out.child(lead::view(p)).child(slow::view(p))
    };
    let list = || (!none).then(|| list::view(p));
    let picked = p.s.picked.is_some();
    out.children(picked.then(list).flatten())
        .child(details(p, none))
        .children(tiles::repos(p, s))
        .children((!picked).then(list).flatten())
}

/// The period taken apart, drawn only once it is asked for.
fn details(p: &Paper, none: bool) -> El {
    let t = p.t;
    let name = text("Period details · Merge routes, checks and your minutes")
        .font(theme::md().medium())
        .color(t.text)
        .wrap()
        .min_w(0.0);
    let out = col()
        .w_full()
        .child(parts::fold(p, DETAILS.into(), name, Vec::new()).py(8.0));
    if !p.s.open.contains(DETAILS) {
        return out;
    }
    let mut inside = vec![tiles::view(p)];
    if !none {
        let trained = |c: &model::Column| c.pipeline.as_ref().is_some_and(|p| p.n > 0);
        inside.push(columns::view(p, columns::MERGED));
        inside.extend(ci::view(p));
        if p.page.columns.iter().any(trained) {
            inside.push(columns::view(p, columns::STAGED));
        }
        inside.push(columns::view(p, columns::MINUTES));
    }
    out.child(col().w_full().pt(16.0).gap(24.0).children(inside))
}

fn nothing(p: &Paper) -> El {
    let (t, page) = (p.t, p.page);
    let was = page.data.compare.as_ref().map(|_| match &page.before {
        Some(before) => {
            let n: u32 = before.iter().map(|c| c.total()).sum();
            format!("{n} merged in the previous period.")
        }
        None => "Not enough history to compare the previous period.".into(),
    });
    let why = if page.data.coverage.repos.is_empty() {
        "No repos to read here. Choose another bot or add a repo to see its merges."
    } else {
        "fleetd reads the default branch of every bot’s repo: merges by the merge train, by you, or by anyone else \
         show up here."
    };
    col()
        .gap(4.0)
        .px(24.0)
        .py(24.0)
        .child(title(t, "No merges in this range."))
        .children(was.map(|was| quiet(t, was)))
        .child(say(t, why).color(t.quiet))
}
