//! A live screen's performance, beside the screen and never over it: the verdict in words, the frames shown each second
//! over the last minute, then the measures. Closed by default; the choice holds for every screen and across starts.

use link::calls::screens::Session;
use rune::{Color, Cx, El, ScrollSpec, Shape, TextStyle, Tx, canvas_with, col, row, text};

use super::model;
use super::perf::{self, Bar, HISTORY, LOST, Tone, Where};
use super::replay::slab;
use super::wall::digits;
use crate::State as App;
use crate::commands::{self, Command};
use crate::icons;
use crate::kit::icon_button;
use crate::theme::{self, Theme, Weight};

/// The width it takes beside the screen.
pub(super) const WIDE: f32 = 248.0;
/// A place no wider than this has it under the screen.
pub(super) const NARROW: f32 = 720.0;
const KEPT: &str = "screen.performance";
const LABEL: f32 = 76.0;
const HIGH: f32 = 36.0;

pub(super) fn on(s: &App) -> bool {
    s.shell.kept(KEPT) == Some("open")
}

/// Whether there is something to measure: a live one whose pictures come here.
pub(super) fn can(s: &App) -> bool {
    let me = &s.screens.sessions;
    me.away.is_none() && me.shown().is_some_and(|x| model::Stands::of(x).is_live())
}

pub(super) fn turn(s: &mut App) {
    let on = on(s);
    s.shell.keep(KEPT, if on { "" } else { "open" });
    // The picture's place is measured anew.
    s.screens.sessions.here.refit();
}

pub(super) fn toggle(s: &App, cx: &mut Cx<App>) -> Option<El> {
    let on = on(s);
    can(s).then(|| {
        let t = theme::of(cx);
        let press = |s: &mut App, _: &mut Tx| turn(s);
        let button = icon_button(cx, "screen.performance", &icons::ACTIVITY, "Performance", 28.0, press);
        let button = if on { button.fill(t.hover) } else { button };
        button.a11y_selected(on).help(help(if on { "Hide" } else { "Show" }))
    })
}

fn help(does: &str) -> String {
    let keys = commands::ALL.iter().find(|c| c.command == Command::ScreenPerformance).and_then(|c| c.display());
    keys.map_or(format!("{does} performance"), |k| format!("{does} performance · {k}"))
}

/// `wide`: how wide the picture is, in this display's own pixels. `under`: it goes under the screen, `most` high.
pub(super) fn view(s: &App, cx: &mut Cx<App>, x: &Session, wide: f32, under: Option<f32>) -> El {
    let t = theme::of(cx);
    let me = &s.screens.sessions;
    let now = me.now.as_ref();
    let says = perf::verdict(now);
    let at = Where {
        kind: model::kind(x).clone(),
        screen: me.live.as_ref().filter(|l| l.session == x.id && l.width > 0).map(|l| (l.width, l.height)),
        wide: (wide > 0.0).then_some(wide),
        machine: x.machine.as_deref().map(|id| model::machine(&s.machines, id)),
    };
    let color = match says.tone {
        Tone::Good => t.success,
        Tone::Bad => t.warning,
        Tone::Quiet => t.text,
    };
    let small = |words: String, color: Color| text(words).font(digits(theme::xs())).color(color).wrap();
    let verdict = col()
        .gap(2.0)
        .role("status")
        .child(text(says.word).font(theme::md().strong()).color(color))
        .child(small(says.line, t.quiet))
        .children(says.detail.map(|why| small(why.into(), t.faint)));
    let groups = perf::groups(now, &at).into_iter().map(|g| {
        let rows = g.rows.into_iter().map(|r| {
            let value = small(r.value, if r.bad { t.warning } else { t.text }).nowrap();
            let note = r.note.map(|note| small(note, if r.bad { t.warning } else { t.faint }).shrink().min_w(0.0));
            row()
                .w_full()
                .items_start()
                .child(small(r.label.into(), t.quiet).w(LABEL))
                .child(row().grow(1.0).shrink().min_w(0.0).flex_wrap().gaps(0.0, 8.0).child(value).children(note))
        });
        col().w_full().gap(3.0).child(small(g.label, t.faint).pb(1.0)).children(rows)
    });
    let graph = graph(t, now.map_or(&[], |n| &n.history));
    let hide = |s: &mut App, _: &mut Tx| turn(s);
    let head = row()
        .w_full()
        .h(32.0)
        .pl(12.0)
        .pr(8.0)
        .items_center()
        .child(text("Performance").font(theme::xs().strong()).color(t.quiet).grow(1.0))
        .child(icon_button(cx, "performance.hide", &icons::X, "Hide performance", 24.0, hide).help(help("Hide")));
    let body = col().key("performance.all").w_full().padding(12.0);
    let panel = col().key("performance").role("complementary").label("Performance");
    let Some(most) = under else {
        let body = body.gap(16.0).child(verdict).child(graph).children(groups);
        return panel
            .w(WIDE)
            .h_full()
            .border_sides([0.0, 0.0, 0.0, 1.0], t.hairline)
            .child(head)
            .child(body.grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: false }));
    };
    // Side by side as they fit.
    let one = |el: El, least: f32| el.grow(1.0).w(least).min_w(least);
    let parts = row()
        .w_full()
        .gaps(12.0, 24.0)
        .flex_wrap()
        .items_start()
        .child(one(verdict, 220.0))
        .child(one(graph, 220.0))
        .children(groups.map(|g| one(g, 180.0)));
    panel
        .w_full()
        .max_h(most)
        .border_sides([1.0, 0.0, 0.0, 0.0], t.hairline)
        .child(head)
        .child(body.shrink().min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).child(parts))
}

/// What was shown a second as a line, what the screen made as a faint one, and between them what went missing, filled:
/// steady, the two run together near the top.
fn graph(t: &'static Theme, history: &[Bar]) -> El {
    let last = history.last().copied();
    let (words, bad) = match last {
        None => (String::new(), false),
        Some(Bar { made: None, shown }) => (format!("{shown} shown"), false),
        Some(Bar { made: Some(made), shown }) => {
            (format!("{shown} of {made} shown"), f64::from(shown) < f64::from(made) * (1.0 - LOST))
        }
    };
    let label = match &*words {
        "" => "Frames a second over the last minute".into(),
        words => format!("Frames a second over the last minute: {words} now"),
    };
    let bars = history.to_vec();
    let line = canvas_with(move |[w, h], _| {
        let base = slab(Shape::new(), (0.0, h - 1.0), (w, 1.0), 0.0, t.hairline);
        let most = bars.iter().map(|b| b.shown.max(b.made.unwrap_or(0))).max().unwrap_or(0).max(10);
        let one = w / HISTORY as f32;
        let from = HISTORY.saturating_sub(bars.len());
        let y = |n: u32| h - n as f32 / (most as f32 * 1.1) * (h - 2.0);
        let mut shape = base;
        for (i, bar) in bars.iter().enumerate() {
            let (x, made) = ((from + i) as f32 * one, bar.made.unwrap_or(bar.shown));
            if bar.shown < made {
                shape = slab(shape, (x, y(made)), (one, y(bar.shown) - y(made)), 0.0, t.warning.alpha(0.28));
            }
            // Dashes that run on from one second to the next.
            let mut dash = (x / 4.0).ceil() * 4.0;
            while dash < x + one {
                shape = slab(shape, (dash, y(made) - 0.5), (2f32.min(x + one - dash), 1.0), 0.0, t.faint);
                dash += 4.0;
            }
        }
        let mut before: Option<f32> = None;
        for (i, bar) in bars.iter().enumerate() {
            let (x, now) = ((from + i) as f32 * one, y(bar.shown));
            if let Some(before) = before.filter(|b| (b - now).abs() > 0.1) {
                let (top, low) = (before.min(now), before.max(now));
                shape = slab(shape, (x - 0.75, top - 0.75), (1.5, low - top + 1.5), 0.0, t.text);
            }
            shape = slab(shape, (x, now - 0.75), (one, 1.5), 0.0, t.text);
            before = Some(now);
        }
        shape
    });
    let small = |words: String, color| text(words).font(digits(theme::xs())).color(color).nowrap();
    let ends = |words: &str| text(words.to_string()).font(TextStyle { size: 11.0, ..theme::xs() }).color(t.faint);
    col()
        .w_full()
        .gap(4.0)
        .role("img")
        .label(label)
        .child(
            row()
                .w_full()
                .child(small("Frames a second".into(), t.quiet).grow(1.0))
                .child(small(words, if bad { t.warning } else { t.faint })),
        )
        .child(line.w_full().h(HIGH))
        .child(row().w_full().justify_between().child(ends("1 min ago")).child(ends("now")))
}
