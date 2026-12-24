//! Usage, over the last 7, 30 or 90 days: what the models took and what those tokens are worth at API prices ("Token
//! value"), and where that goes, by model, kind of work, bot and person. On fleetd cloud, what the workspace's credits
//! paid for fleetd's computers is a section and a column of its own, never added to it. Then the work done, the work
//! that moved to the workspace's key, and the slowest parts of the app and calls.
//!
//! A person's orders, agents, agent hours and merges are those of the orders they started; their messages and approvals
//! are their own; what no person started is a quiet row of its own.

mod chart;
mod inks;
pub mod model;
mod slow;
mod spent;
mod table;
mod work;

use std::collections::{HashMap, HashSet};

use link::calls::admin::Ask;
use link::calls::admin::usage::{PERIODS, Slow, Used};
use link::model::Trouble;
use rune::{Cx, El, TextStyle, Tx, col, el, row, text};

use self::chart::Over;
use self::model::{Change, Seen};
use super::{again, billing, sells};
use crate::State as App;
use crate::kit;
use crate::screens::settings::parts::{Kept, Leaf, leaf, live};
use crate::theme::{self, Theme, Weight, radius};

/// The period, kept across starts on this computer.
const DAYS: &str = "usage.days";
/// How far a figure's button stands out, so that its words are in line with the page's.
const OUT: f32 = 12.0;

#[derive(Default)]
pub struct Mine {
    kept: Kept<Seen>,
    slow: Option<Slow>,
    /// The colours models had in the periods seen so far.
    held: HashMap<String, u8>,
    view: View,
    /// The colour of the model pointed at in a table.
    lit: Option<u8>,
    /// The tables shown whole and the rows opened, by their keys.
    open: HashSet<String>,
    over: Option<Over>,
}

/// What the person picked, for as long as the page is open.
#[derive(Clone, Copy, Default)]
struct View {
    /// The chart draws tokens, not their value.
    tokens: bool,
    by: Option<spent::By>,
}

impl Mine {
    pub fn heard(&mut self, got: Result<Used, Trouble>) {
        let held = &mut self.held;
        self.kept.heard(got.map(|used| Seen::new(used, held)));
        self.over = None;
    }

    pub fn slow(&mut self, slow: Slow) {
        self.slow = Some(slow);
    }

    pub fn clear(&mut self) {
        (self.view, self.lit, self.over) = (View::default(), None, None);
        self.open.clear();
    }
}

/// What a part of the page is drawn with.
struct Paper<'a> {
    cx: &'a Cx<App>,
    t: &'static Theme,
    mine: &'a Mine,
    seen: &'a Seen,
    /// The page's width, side to side.
    wide: f32,
}

impl Paper<'_> {
    /// The width inside a card.
    fn inside(&self) -> f32 {
        self.wide - 46.0
    }
    fn days(&self) -> usize {
        self.seen.used.days.len()
    }
    /// "the 30 days before", as what the figures are compared with.
    fn against(&self) -> String {
        format!("against the {} days before", self.days())
    }
    fn per(&self) -> &'static str {
        if model::weekly(&self.seen.used.days) { "week" } else { "day" }
    }
}

pub fn days(s: &App) -> u64 {
    let kept = s.shell.kept(DAYS).and_then(|days| days.parse().ok());
    kept.filter(|days| PERIODS.contains(days)).unwrap_or(30)
}

/// Digits that keep their places.
pub(super) fn tnum(style: TextStyle) -> TextStyle {
    style.features("'tnum' 1")
}

/// How wide a page's cards are: what the frame leaves them (settings/frame.rs), as a chart has to know it.
fn wide(cx: &Cx<App>) -> f32 {
    let (window, _) = cx.window_size();
    let (side, index, pads) = if window <= 1024.0 { (8.0, 202.0, 48.0) } else { (48.0, 224.0, 86.0) };
    ((window - 2.0 * side).min(1032.0) - index - 16.0).min(780.0) - pads
}

pub fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    let t = theme::of(cx);
    let mine = &s.screens.admin.usage;
    let days = days(s);
    let words = PERIODS.map(|days| (days.to_string(), format!("{days} days")));
    let options = words.each_ref().map(|(value, word)| (value.as_str(), word.as_str()));
    let pick = |s: &mut App, days: &str, _: &mut Tx| {
        s.shell.keep(DAYS, days);
        s.screens.admin.usage.over = None;
        s.send(Ask::Period(self::days(s)).into());
    };
    let period = kit::segmented(t, "usage.period", "Period", &options, &days.to_string(), pick);
    let out = leaf().aside(period);

    let waits = mine.kept.last.is_none() && mine.kept.trouble.is_none() && live(s);
    let out = if waits {
        out.child(skeleton(t, wide(cx)))
    } else {
        // What it shows while another period is on its way steps back.
        let old = mine.kept.last.as_ref().is_some_and(|it| it.used.days.len() as u64 != days);
        let show = |seen: &Seen| {
            let p = Paper { cx, t, mine, seen, wide: wide(cx) };
            let parts = parts(&p);
            if !old {
                return parts;
            }
            vec![col().w_full().gap(22.0).opacity(0.55).busy(true).children(parts)]
        };
        out.children(mine.kept.view(s, cx, "usage", again, show))
    };
    // Where the workspace has no Billing, its foot is this page's.
    let foot = (!sells(s)).then(|| billing::foot(s, cx)).flatten();
    let slow = mine.slow.as_ref().filter(|_| !waits);
    out.children(slow.map(|slow| slow::card_of(mine, cx, slow))).children(foot)
}

/// What the column pointed at says, over the page.
pub fn layer(s: &App, cx: &Cx<App>) -> Option<El> {
    let mine = &s.screens.admin.usage;
    let (over, seen) = (mine.over?, mine.kept.last.as_ref()?);
    let p = Paper { cx, t: theme::of(cx), mine, seen, wide: wide(cx) };
    let chart = match over.chart {
        spent::TOKENS => spent::over_time(&p),
        work::CLOUD => work::spend_over_time(&p),
        work::ORDERS => work::orders_over_time(&p),
        _ => work::hours_over_time(&p),
    };
    chart::card(&p, over, &chart)
}

fn parts(p: &Paper) -> Vec<El> {
    let mut out = spent::parts(p);
    out.extend(work::cloud(p));
    out.push(work::done(p));
    out.extend(work::reviews(p));
    out.extend(work::moved(p));
    out
}

/// The page's own shape while its first answer comes.
fn skeleton(t: &Theme, wide: f32) -> El {
    let block = |w: f32, h: f32| el().size(w, h).radius(radius::SM).fill(t.settings_card);
    let third = (wide - 16.0) / 3.0;
    let top = row().gap(8.0).children((0..3).map(|_| block(third, 95.0)));
    let out = col().gap(16.0).role("group").label("Reading usage").busy(true);
    out.child(top).child(block(wide, 214.0))
}

fn quiet(t: &Theme, words: impl Into<String>) -> El {
    text(words.into()).font(tnum(theme::xs())).color(t.quiet)
}

fn changed(t: &Theme, change: Option<Change>, font: TextStyle) -> Option<El> {
    let change = change?;
    let ink = match change.good {
        Some(true) => t.success,
        Some(false) => t.danger,
        None => t.quiet,
    };
    Some(text(change.words).font(tnum(font)).color(ink).nowrap())
}

/// One of a section's large figures; with `picks`, what the chart can draw.
struct Headline {
    label: &'static str,
    value: String,
    change: Option<Change>,
    under: Option<String>,
    hint: String,
    /// Whether it is drawn now, and whether it is the tokens.
    picks: Option<(bool, bool)>,
}

/// Three have a line; `size` is their figures' and its line's.
fn headlines(t: &Theme, wide: f32, size: (f32, f32), all: Vec<Headline>) -> El {
    let each = (wide + 2.0 * OUT - 16.0) / 3.0;
    let mut big = tnum(TextStyle::new(size.0, 400.0).strong());
    (big.tracking, big.line_height) = (size.0 * -0.03, size.1);
    let one = |h: Headline| {
        let label = text(h.label).font(theme::sm()).color(t.quiet).nowrap();
        let value = text(h.value.clone()).font(big).color(t.text).nowrap();
        let value = row().w_full().flex_wrap().items_baseline().gap(8.0).child(value);
        let out = col()
            .key(format!("usage.{}", h.label))
            .w(each)
            .gap(1.0)
            .py(8.0)
            .px(OUT)
            .radius(radius::SM)
            .child(label)
            .child(value.children(changed(t, h.change, theme::sm())))
            .children(h.under.map(|words| text(words).font(theme::xs()).color(t.quiet).wrap()))
            .help(h.hint);
        let Some((on, tokens)) = h.picks else {
            return out.role("group").label(h.label);
        };
        let out = out
            .role("button")
            .label(format!("{} {}: draw it in the chart", h.label, h.value))
            .focusable(true)
            .checked(on)
            .focus_ring(2.0, 0.0, t.focus)
            .on_press(move |s: &mut App| s.screens.admin.usage.view.tokens = tokens);
        if on { out.fill(t.selected) } else { out.hover(t.hover) }
    };
    row().ml(-OUT).w(wide + 2.0 * OUT).items_stretch().gap(8.0).children(all.into_iter().map(one))
}
