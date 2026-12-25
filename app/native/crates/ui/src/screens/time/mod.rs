//! Where agents' time went, for all work or one piece of it.

mod bar;
mod breakdown;
mod cards;
pub(crate) mod custom;
mod filters;
mod findings;
#[allow(dead_code)]
pub(crate) mod format;
mod model;
mod parts;
mod sheets;
mod timeline;
mod words;

use std::collections::BTreeMap;
use std::rc::Rc;
use std::sync::Arc;

use link::calls::time::{
    Ask, At, Figures, Findings, Heard, Order, Scope, Show, Span, Step, Want, Whole,
};
use link::conn::CallError;
use rune::{Cx, El, ScrollSpec, Tx, col, el, row, text};

use super::factory::{self, away, top, why};
use super::palette::Group;
use super::{Offer, Part, Place, Screen};
use crate::State as App;
use crate::commands::{Command, On};
use crate::kit::dot;
use crate::theme::{self, Theme, Weight};
use custom::Custom;
use filters::{Filters, minute};
use format::{DAY, HOUR, dur};
use sheets::{Around, List};
use timeline::Line;
use words::{Missing, Names};

/// The filters' name among what a start keeps.
const KEPT: &str = "time.filters";
/// Answers held, so that a filter used a moment ago shows at once.
const HELD: usize = 12;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Tab {
    #[default]
    Breakdown,
    Findings,
    /// Of one piece of work alone.
    Timeline,
}

/// What was last read, and what went wrong reading it since.
struct Held<T: ?Sized> {
    data: Option<Arc<T>>,
    error: Option<CallError>,
}

impl<T: ?Sized> Default for Held<T> {
    fn default() -> Self {
        Held {
            data: None,
            error: None,
        }
    }
}

impl<T: ?Sized> Held<T> {
    /// What couldn't be read anew stays: it is still what it said last.
    fn take(&mut self, answer: Result<Arc<T>, CallError>) {
        match answer {
            Ok(data) => (self.data, self.error) = (Some(data), None),
            Err(error) => self.error = Some(error),
        }
    }
}

#[derive(Default)]
pub struct State {
    tab: Tab,
    /// The piece of work on show; none for all of it.
    order: Option<String>,
    filters: Filters,
    /// The moment the range ends at, set as the filters are.
    now: i64,
    show: Option<Show>,
    /// The last one whose figures came, to look at while the next are asked for.
    was: Option<Show>,
    figures: BTreeMap<Want, Held<Figures>>,
    findings: BTreeMap<(Want, Option<Span>), Held<Findings>>,
    waiting: bool,
    orders: Arc<Vec<Order>>,
    whole: Option<Arc<Whole>>,
    names: Rc<Names>,
    custom: Custom,
    /// The dialog for a range of one's own.
    dated: bool,
    list: Option<List>,
    around: Option<Around>,
    /// The last piece of work's steps. They stay when it is left: opened again, only what changed is asked for.
    line: Line,
    /// Counts the filters set: each page begins at its top.
    turns: u32,
}

impl State {
    fn scroller(&self) -> String {
        format!("time.scroll/{}/{:?}", self.turns, self.tab)
    }

    fn at(&self, show: &Show) -> Option<&Arc<Figures>> {
        self.figures.get(&show.want)?.data.as_ref()
    }

    /// The figures to draw, those of the period before, and whether they are still those of the last filters.
    fn drawn(&self) -> Option<Drawn<'_>> {
        let show = self.show.as_ref()?;
        let of = |show, old| {
            let data = self.at(show)?;
            Some(Drawn { show, data, old })
        };
        let was = || {
            let was = self.was.as_ref()?;
            of(was, was.name != show.name)
        };
        of(show, false).or_else(was)
    }

    fn found(&self) -> Option<&Held<Findings>> {
        let show = self.show.as_ref()?;
        self.findings.get(&(show.want.clone(), show.before))
    }

    /// Why the last reading of what the tab shows failed, and whether something older is there to look at.
    fn status(&self) -> (Option<&CallError>, bool) {
        match self.tab {
            Tab::Timeline => (self.line.error.as_ref(), self.line.model.is_some()),
            Tab::Breakdown => (self.error(), self.drawn().is_some()),
            Tab::Findings => self.found().map_or((None, false), |held| {
                (held.error.as_ref(), held.data.is_some())
            }),
        }
    }

    /// When what is drawn began. A piece of work is asked for a year back, so its own start counts, not the range's; while
    /// that isn't known, nothing can be said to lie before the days that are kept.
    fn begun(&self, d: &Drawn) -> i64 {
        let Scope::Order(id) = &d.show.want.scope else {
            return d.show.want.since;
        };
        let line = Some(&self.line).filter(|l| l.order.as_ref() == Some(id));
        let model = line.and_then(|l| l.model.as_ref());
        let start = model.filter(|m| !m.rows.is_empty()).map(|m| m.start);
        let path = d.data.path.as_ref().map(|p| p.start);
        start.or(path).unwrap_or(i64::MAX)
    }

    fn error(&self) -> Option<&CallError> {
        self.figures.get(&self.show.as_ref()?.want)?.error.as_ref()
    }

    fn named(&mut self) {
        self.names = Rc::new(Names::of(&self.orders, self.whole.as_deref()));
        self.arrange(None);
    }

    /// Lays the work's steps out anew, with those that came if any did. They are laid out also when the work was left
    /// meanwhile: they aren't sent again.
    fn arrange(&mut self, steps: Option<Vec<Step>>) {
        let own = self.line.order == self.order;
        if !own && steps.is_none() {
            return;
        }
        if let Some(steps) = steps.or_else(|| self.line.steps()) {
            let show = self.show.as_ref().filter(|_| own);
            let figures = show.and_then(|s| self.at(s)).cloned();
            self.line.arrange(steps, figures.as_deref(), &self.names);
        }
    }

    /// Lets go of the answers nothing on show needs.
    fn trim(&mut self) {
        let shows: Vec<Show> = [&self.show, &self.was]
            .into_iter()
            .flatten()
            .cloned()
            .collect();
        let used = |want: &Want| {
            let before = |s: &Show| s.before.is_some_and(|b| s.want.over(b) == *want);
            shows.iter().any(|s| s.want == *want || before(s))
        };
        while self.figures.len() > HELD {
            let Some(old) = self.figures.keys().find(|w| !used(w)).cloned() else {
                break;
            };
            self.figures.remove(&old);
        }
        while self.findings.len() > HELD {
            let Some(old) = self.findings.keys().find(|(w, _)| !used(w)).cloned() else {
                break;
            };
            self.findings.remove(&old);
        }
    }
}

struct Drawn<'a> {
    show: &'a Show,
    data: &'a Arc<Figures>,
    old: bool,
}

/// Shows what the filters ask for, from what is held if it is, and asks for it anew.
fn look(s: &mut App) {
    let now = minute(factory::clock(s));
    let page = &mut s.screens.time;
    page.now = now;
    page.line.narrow(page.filters.role, &page.names);
    let findings = page.tab == Tab::Findings;
    let show = page.filters.show(page.order.as_deref(), now, findings);
    if let Some(last) = page.show.take() {
        if last.name != show.name {
            page.turns += 1;
            page.list = None;
        }
        if last.want.scope != show.want.scope && page.order.is_some() {
            // Another piece of work's figures would read as this one's.
            page.was = None;
        } else if page.at(&last).is_some() {
            page.was = Some(last);
        }
    }
    page.show = Some(show.clone());
    page.waiting = true;
    page.trim();
    s.send(Ask::Show(Some(show)).into());
}

fn set(s: &mut App, change: impl FnOnce(&mut Filters)) {
    change(&mut s.screens.time.filters);
    let kept = s.screens.time.filters.text();
    s.shell.keep(KEPT, &kept);
    look(s);
}

/// Shows one piece of work, or all of it.
pub fn of_order(s: &mut App, order: Option<String>) {
    let page = &mut s.screens.time;
    if page.order != order {
        (page.order, page.whole, page.was) = (order, None, None);
        page.tab = match (&page.order, page.tab) {
            (Some(_), _) => Tab::Timeline,
            (None, Tab::Timeline) => Tab::Breakdown,
            (None, tab) => tab,
        };
        // What was open or looked at closer was of the work before.
        (page.list, page.around, page.dated) = (None, None, false);
        page.line.rest();
        if page.order.is_some() && page.line.order != page.order {
            page.line = Line::of(page.order.clone());
        }
        page.named();
    }
    look(s);
}

/// Shows the figures of what is chosen.
pub fn breakdown(s: &mut App) {
    turn(s, Tab::Breakdown);
}

/// Shows what the rules found.
pub fn insights(s: &mut App) {
    turn(s, Tab::Findings);
}

/// The steps of one of the parts, by its place in the legend.
fn of_part(part: usize) -> Steps {
    let part = parts::Part::ALL[part];
    Steps {
        title: part.label().into(),
        kinds: part.kinds(),
        own: true,
        ..Steps::default()
    }
}

/// Lists the steps of one of the parts.
pub fn list(s: &mut App, part: usize) {
    sheets::open(s, of_part(part));
}

/// Lights the steps of one of the parts where they ran.
pub fn light_part(s: &mut App, part: usize) {
    light(s, of_part(part));
}

/// Shows the steps behind a row or a finding where they ran, or lists them where there is no timeline of them.
fn light(s: &mut App, steps: Steps) {
    let page = &mut s.screens.time;
    let own = page.order.is_some() && page.line.order == page.order;
    if own && page.line.light(steps.clone(), &page.names) {
        return turn(s, Tab::Timeline);
    }
    sheets::open(s, steps);
}

fn turn(s: &mut App, tab: Tab) {
    s.screens.time.tab = tab;
    if tab == Tab::Findings {
        look(s);
    }
}

fn compare(s: &mut App) {
    set(s, |f| f.compare = !f.compare);
}

/// The steps behind a row or a finding.
#[derive(Clone, Debug, Default, PartialEq)]
struct Steps {
    title: String,
    rule: Option<String>,
    kinds: Vec<&'static str>,
    label: Option<String>,
    check: Option<String>,
    /// The very steps, when they are known.
    ids: Vec<u64>,
    /// They are of the period before.
    before: bool,
    /// They are a part's: a call that ran beside others shows only what counts to it.
    own: bool,
}

impl Steps {
    /// Whether they are only some of what the workspace is asked for.
    fn narrows(&self) -> bool {
        self.label.is_some() || self.check.is_some() || !self.ids.is_empty()
    }
}

/// What a step is of leads to: its page, or what the agent said and ran around it.
fn follow(s: &mut App, step: &Step, tx: &mut Tx) {
    if let Some(url) = step.extra.as_ref().and_then(|e| e.url.as_deref()) {
        let _ = tx.open_url(url);
        return;
    }
    let (Some(machine), Some(thread), Some(item)) = (&step.machine, &step.thread, &step.item)
    else {
        return;
    };
    let at = At {
        machine: machine.clone(),
        thread: thread.clone(),
        item: item.clone(),
    };
    read_around(s, at);
}

/// Opens what an agent said and ran around one item.
pub fn read_around(s: &mut App, at: At) {
    s.screens.time.around = Some(Around {
        at: at.clone(),
        answer: None,
    });
    s.send(Ask::Around(at).into());
}

fn leads(step: &Step) -> bool {
    let linked = step.extra.as_ref().is_some_and(|e| e.url.is_some());
    linked || (step.machine.is_some() && step.thread.is_some() && step.item.is_some())
}

impl Part for State {
    fn shown(s: &mut App) {
        if let Some(kept) = s.shell.kept(KEPT) {
            s.screens.time.filters = Filters::read(kept);
        }
        // To the hour, so that opening the page again asks for the same.
        let now = factory::clock(s);
        s.send(Ask::Names(now.div_euclid(HOUR) * HOUR - DAY).into());
        look(s);
    }

    fn left(s: &mut App) {
        let page = &mut s.screens.time;
        (page.list, page.around, page.dated) = (None, None, false);
        page.line.let_go();
        s.send(Ask::Show(None).into());
    }

    fn on(_: &App, command: Command) -> On {
        match command {
            Command::AgentTime => On::Yes,
            _ => On::Hidden,
        }
    }

    fn run(s: &mut App, _: Command, tx: &mut Tx) {
        Self::go(s, Place::Time(None), tx);
    }

    fn takes(place: &Place) -> bool {
        matches!(place, Place::Time(_))
    }

    fn go(s: &mut App, place: Place, tx: &mut Tx) {
        tx.instant();
        let Place::Time(of) = place else { return };
        let on = s.screen == Screen::Time;
        s.screens.time.show = None;
        of_order(s, of.map(|(_, id)| id));
        if !on {
            s.turn(Screen::Time);
        }
    }

    fn offers(s: &App) -> Vec<Offer> {
        if s.screen != Screen::Time {
            return Vec::new();
        }
        let page = &s.screens.time;
        let offer = |id: &str, title: &str, run: fn(&mut App)| Offer {
            id: format!("time:{id}"),
            title: format!("Time: {title}"),
            detail: String::new(),
            group: Group::Actions,
            also: &[],
            run: Rc::new(move |s, _| run(s)),
        };
        let mut out = Vec::new();
        if page.order.is_some() {
            out.push(offer("timeline", "timeline", |s| turn(s, Tab::Timeline)));
        }
        if page.tab == Tab::Timeline && page.line.is_zoomed() {
            let whole = |s: &mut App| s.screens.time.line.unzoom();
            out.push(Offer {
                detail: "Undo the zoom".into(),
                ..offer("whole", "show it start to finish", whole)
            });
        }
        if page.tab == Tab::Timeline && page.line.is_lit() {
            let clear = |s: &mut App| s.screens.time.line.clear();
            out.push(offer("clear", "clear the lit steps", clear));
        }
        out.extend([
            offer("breakdown", "breakdown", breakdown),
            offer("insights", "insights", insights),
        ]);
        if page.order.is_none() {
            let words = match page.filters.compare {
                true => "stop comparing",
                false => "compare with the period before",
            };
            out.push(offer("compare", words, compare));
        }
        out
    }

    fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
        let page = &s.screens.time;
        if page.dated {
            let place = custom::Place {
                keys: ["time.custom", "time.custom.since", "time.custom.until"],
                at: |s| &mut s.screens.time.custom,
                close: |s| s.screens.time.dated = false,
                apply: |s, span, _| {
                    set(s, |f| {
                        (f.range, f.custom) = (filters::Range::Custom, Some(span));
                    });
                },
            };
            return Some(custom::view(&page.custom, page.now, place, cx));
        }
        if let Some(around) = &page.around {
            return Some(sheets::around(s, around, cx));
        }
        Some(sheets::list(s, page.list.as_ref()?, cx))
    }
}

/// What the link says.
pub(crate) fn heard(s: &mut App, heard: Heard) {
    let now = factory::clock(s);
    let page = &mut s.screens.time;
    match heard {
        Heard::Figures(want, answer) => {
            let own = page.show.as_ref().is_some_and(|s| s.want == want);
            page.waiting &= !own;
            page.figures.entry(want).or_default().take(answer);
            if own && page.order.is_some() {
                page.arrange(None);
            }
        }
        Heard::Findings(want, before, answer) => {
            page.findings
                .entry((want, before))
                .or_default()
                .take(answer);
        }
        Heard::Names(orders) => {
            page.orders = orders;
            page.named();
        }
        Heard::Order(whole) if page.order.as_deref() == Some(&whole.order.id) => {
            page.whole = Some(whole);
            page.named();
        }
        Heard::List(want, pick, answer) => {
            if let Some(list) = page.list.as_mut().filter(|l| l.asked(&want, &pick)) {
                list.take(answer, now);
            }
        }
        Heard::Around(at, answer) => {
            if let Some(around) = page.around.as_mut().filter(|a| a.at == at) {
                around.answer = Some(answer);
            }
        }
        Heard::Steps(order, answer) if page.line.order.as_ref() == Some(&order) => match answer {
            Ok(came) => {
                let line = &mut page.line;
                let steps = line.take(came.steps, came.coverage, came.read, came.whole);
                page.arrange(Some(steps));
            }
            Err(error) => page.line.error = Some(error),
        },
        Heard::Order(_) | Heard::Steps(..) => {}
    }
    page.trim();
}

/// Words in the middle of a tab with nothing else to show.
fn note(t: &Theme, strong: Option<&str>, words: impl Into<String>) -> El {
    let line = |words: String| text(words).font(theme::md()).wrap();
    col()
        .gap(4.0)
        .py(24.0)
        .max_w(560.0)
        .children(strong.map(|s| line(s.into()).font(theme::md().strong()).color(t.text)))
        .child(line(words.into()).color(t.quiet))
}

/// "wall 2h44m · path 2h44m · agents 5h23m · 2.0× in parallel".
fn figures_line(d: &Drawn, order: bool) -> String {
    let f = d.data;
    let mut out = vec![format!("{} {}", breakdown::wall(order), dur(f.wall))];
    out.extend(
        f.path
            .as_ref()
            .map(|p| format!("path {}", dur(p.end - p.start))),
    );
    out.push(format!("agents {}", dur(f.agents)));
    if f.wall > 0 {
        out.push(format!("{} in parallel", breakdown::times(f)));
    }
    out.join(" · ")
}

pub fn view(s: &App, cx: &mut Cx<App>) -> El {
    let t = theme::of(cx);
    let page = &s.screens.time;
    let side = s.shell.room();
    let wide = (cx.window_size().0 - side - 48.0).max(280.0);
    let drawn = page.drawn();
    let gone = away(s);

    let known = page.order.as_deref().map(|id| page.names.order(id));
    let title = match &known {
        None => "Where the time went".to_string(),
        Some(order) => order.map_or("This work", |(title, _)| title).to_string(),
    };
    let about = drawn
        .as_ref()
        .filter(|d| !d.old)
        .map_or(String::new(), |d| figures_line(d, page.order.is_some()));
    let missing = drawn
        .as_ref()
        .map(|d| Missing::of(&d.data.coverage, page.begun(d)));
    // There is no room for it on a narrow page, where the first words of the tab under it say the same.
    let badge = missing.as_ref().filter(|_| wide >= 480.0);
    let badge = badge.and_then(Missing::short).map(|words| {
        row()
            .key("time.missing")
            .items_center()
            .gap(4.0)
            .child(dot(t.warning, 6.0))
            .child(text(words).font(theme::xs()).color(t.warning).nowrap())
    });
    let end = factory::tabs(s, cx, Screen::Time).into_iter().chain(badge);
    let back = bar::back(cx, known.flatten(), s);
    let head = top(s, cx, back, title, &about, end.collect());

    let line = page.tab == Tab::Timeline;
    let body = match (&drawn, page.tab, page.error()) {
        (_, Tab::Timeline, _) => timeline::view(s, cx, wide + 48.0),
        (_, Tab::Findings, _) => findings::view(s, cx, wide),
        (Some(d), Tab::Breakdown, _) => {
            let body = breakdown::view(s, d, t, wide);
            if d.old {
                body.opacity(0.52).inert()
            } else {
                body
            }
        }
        (None, _, _) if gone => note(t, None, factory::OFFLINE),
        (None, _, Some(e)) => note(t, Some("The workspace couldn’t answer"), why(e))
            .role("alert")
            .child(bar::again(cx)),
        (None, ..) => breakdown::loading(t, wide),
    };
    // The timeline scrolls its rows alone.
    let scroll = if line {
        body
    } else {
        col()
            .key(page.scroller())
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .scroll(ScrollSpec::default())
            .child(col().w_full().pt(16.0).px(24.0).pb(24.0).child(body))
    };
    let card = if line { timeline::card(s, cx) } else { None };
    let own = &page.line;
    let escapes = line && (own.is_lit() || own.is_zoomed());
    let whole = factory::whole()
        .child(head)
        .child(bar::filters(s, cx))
        .child(bar::tabs(s, cx))
        .child(el().w_full().h(1.0).fill(t.hairline))
        .child(scroll)
        .children(card);
    if !escapes {
        return whole;
    }
    whole.on_escape(|s: &mut App, _: &mut Tx| {
        let line = &mut s.screens.time.line;
        if line.is_lit() {
            line.clear()
        } else {
            line.unzoom()
        }
    })
}
