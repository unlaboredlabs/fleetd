//! Agent time by what was happening, under its headings, with what is inside each part; an order's critical path the
//! same way; the slowest and the repeated commands, the CI checks, and the time spent waiting on you.

use std::collections::BTreeMap;

use link::calls::time::{Cat, Figures, KindMs, Path, Scope};
use rune::{Color, Cursor, El, Shape, Tx, col, el, row, text};

use super::format::{day_label, dur, plural};
use super::parts::{self, Part, Total, Under};
use super::words::{self, Missing, Names, bytes, capital, change, humanize, share, tokens};
use super::{Drawn, Steps};
use crate::State as App;
use crate::theme::{self, Theme, Weight, radius};

const GAP: f32 = 12.0;
const ROW: f32 = 32.0;

pub fn wall(order: bool) -> &'static str {
    if order { "wall" } else { "wall of all work" }
}

/// "2.0×": how much of the work went on side by side.
pub fn times(f: &Figures) -> String {
    format!("{:.1}×", f.agents as f64 / f.wall as f64)
}

/// A cell of a table, `wide` across.
struct Cell<'a> {
    words: String,
    wide: f32,
    end: bool,
    mono: bool,
    ink: Color,
    help: Option<&'a str>,
}

impl Cell<'_> {
    fn draw(self) -> El {
        let style = match self.mono {
            true => theme::sm().mono().features("'tnum' 1"),
            false => theme::xs(),
        };
        let words = text(self.words)
            .font(style)
            .color(self.ink)
            .min_w(0.0)
            .truncate();
        let words = match self.help {
            Some(help) => words.help_when_truncated(help.to_string()),
            None => words,
        };
        let cell = row().w(self.wide).items_center().child(words);
        if self.end { cell.justify_end() } else { cell }
    }
}

fn cell<'a>(words: impl Into<String>, wide: f32, ink: Color) -> Cell<'a> {
    Cell {
        words: words.into(),
        wide,
        end: false,
        mono: false,
        ink,
        help: None,
    }
}

fn num(words: impl Into<String>, wide: f32, ink: Color) -> El {
    Cell {
        end: true,
        mono: true,
        ..cell(words, wide, ink)
    }
    .draw()
}

fn line(cells: Vec<El>) -> El {
    row()
        .w_full()
        .items_center()
        .gap(GAP)
        .py(4.0)
        .px(8.0)
        .children(cells)
}

/// A row that shows the steps behind it.
fn opens(t: &Theme, key: String, says: String, steps: Steps, body: El) -> El {
    body.key(key)
        .role("button")
        .label(says)
        .focusable(true)
        .focus_ring(2.0, -2.0, t.focus)
        .radius(radius::SM)
        .cursor(Cursor::Pointer)
        .hover(t.hover)
        .on_press(move |s: &mut App, _: &mut Tx| super::light(s, steps.clone()))
}

fn section(t: &Theme, name: &str, about: String, wide: f32, body: Vec<El>) -> El {
    let name = text(name.to_string())
        .font(theme::md().strong())
        .color(t.text)
        .role("heading")
        .level(3)
        .nowrap();
    let about = text(about)
        .font(theme::xs())
        .color(t.quiet)
        .wrap()
        .max_w(wide);
    let head = row()
        .w_full()
        .flex_wrap()
        .items_center()
        .gap(8.0)
        .child(name)
        .child(about);
    col()
        .w_full()
        .pt(24.0)
        .gap(4.0)
        .child(head)
        .child(col().w_full().role("table").children(body))
}

/// "Bash 49m (67) · git 2m (5)": the longest kinds in a part. A lone kind says nothing new.
fn inside(p: &Total, seen: impl Fn(Part) -> bool) -> String {
    let calls = matches!(p.part, Part::Commands | Part::Files);
    let mut kinds: Vec<&KindMs> = p.kinds.iter().filter(|k| k.ms > 0).collect();
    kinds.sort_by_key(|k| std::cmp::Reverse(k.ms));
    if kinds.len() < 2 && !calls {
        kinds.clear();
    }
    let one = |k: &KindMs| {
        let about = if k.kind == "model.first_token" {
            "≈ "
        } else {
            ""
        };
        let n = if calls {
            format!(" ({})", k.n)
        } else {
            String::new()
        };
        format!("{} {about}{}{n}", words::kind(&k.kind), dur(k.ms))
    };
    let note = p.part.note(seen).map(String::from);
    let all: Vec<_> = note
        .into_iter()
        .chain(kinds.into_iter().take(4).map(one))
        .collect();
    all.join(" · ")
}

/// What each part took in the period before.
enum Before {
    /// Nothing is compared.
    No,
    /// It is being asked for.
    Asked,
    Was(BTreeMap<Part, i64>),
}

impl Before {
    fn of(&self, part: Part) -> i64 {
        match self {
            Before::Was(was) => was.get(&part).copied().unwrap_or(0),
            _ => 0,
        }
    }
}

/// The parts' columns on a page this wide.
#[derive(Clone, Copy)]
struct Columns {
    name: f32,
    meter: f32,
    /// What is inside a part, when it has room beside it; else it goes under.
    inside: Option<f32>,
    /// Too narrow for the bars, and beside a comparison for the share and what it was: the name goes first.
    tight: bool,
    whole: f32,
}

const TIME: f32 = 64.0;
const SHARE: f32 = 40.0;
const BEFORE: [f32; 2] = [72.0, 64.0];
/// The change's column where there is little room.
const CHANGE: f32 = 50.0;

impl Columns {
    fn of(wide: f32, compared: bool) -> Columns {
        let whole = wide - 16.0;
        let more = if compared {
            BEFORE[0] + BEFORE[1] + 2.0 * GAP
        } else {
            0.0
        };
        let free = whole - TIME - SHARE - 3.0 * GAP - more;
        let inside = free - 400.0 - GAP;
        if inside >= 140.0 {
            return Columns {
                name: 200.0,
                meter: 200.0,
                inside: Some(inside),
                tight: false,
                whole,
            };
        }
        if free < 210.0 {
            let more = if compared { CHANGE } else { SHARE };
            return Columns {
                name: whole - TIME - more - 2.0 * GAP,
                meter: 0.0,
                inside: None,
                tight: true,
                whole,
            };
        }
        let name = (free - 120.0).clamp(120.0, 200.0);
        Columns {
            name,
            meter: (free - name).max(0.0),
            inside: None,
            tight: false,
            whole,
        }
    }
}

struct Rows<'a> {
    t: &'static Theme,
    at: Columns,
    whole: i64,
    before: &'a Before,
    /// Tells this table's rows from another's.
    key: &'static str,
    /// Behind a part's name, here and over its steps.
    of: &'static str,
    /// The critical path, when its parts are the rows.
    path: Option<&'a Path>,
}

impl Rows<'_> {
    fn compared(&self, was: i64, ms: i64) -> Vec<El> {
        let [a, b] = match self.before {
            Before::No => return Vec::new(),
            Before::Asked => ["–".into(), "–".into()],
            Before::Was(_) => [dur(was), change(was, ms)],
        };
        let ink = self.t.quiet;
        let was = (!self.at.tight).then(|| num(a, BEFORE[0], ink));
        let wide = if self.at.tight { CHANGE } else { BEFORE[1] };
        was.into_iter().chain([num(b, wide, ink)]).collect()
    }

    fn share(&self, ms: i64) -> Option<El> {
        let shown = !self.at.tight || matches!(self.before, Before::No);
        shown.then(|| num(share(ms, self.whole), SHARE, self.t.quiet))
    }

    /// The room between a heading's share and its change.
    fn skip(&self) -> Option<El> {
        let room = self.at.meter + self.at.inside.map_or(0.0, |w| w + GAP);
        (!self.at.tight).then(|| el().w(room))
    }

    fn heading(&self, h: &Under) -> El {
        let (t, at) = (self.t, self.at);
        let was = h.parts.iter().map(|p| self.before.of(p.part)).sum();
        let name = Cell {
            help: None,
            ..cell(h.heading.label(), at.name, t.quiet)
        };
        let mut cells = vec![name.draw(), num(dur(h.ms), TIME, t.quiet)];
        cells.extend(self.share(h.ms));
        if !matches!(self.before, Before::No) {
            cells.extend(self.skip());
            cells.extend(self.compared(was, h.ms));
        }
        line(cells).pt(8.0)
    }

    fn part(&self, p: &Total, most: i64, within: String) -> El {
        let (t, at) = (self.t, self.at);
        let long = p.ms == most;
        let font = if long {
            theme::md().strong()
        } else {
            theme::md()
        };
        let name = text(p.part.label())
            .font(font)
            .color(t.text)
            .truncate()
            .min_w(0.0);
        let name = row()
            .w(at.name)
            .items_center()
            .gap(8.0)
            .child(parts::mark(t, p.part, 14.0, 8.0))
            .child(name);
        let far = if p.ms == 0 {
            0.0
        } else {
            (p.ms as f32 / most as f32).max(0.02) * at.meter
        };
        let bar = match far > 0.0 {
            true => parts::look(t, p.part).draw(Shape::new(), [0.0, 0.0, far, 10.0], 2.0),
            false => Shape::new(),
        };
        let mut cells = vec![name, num(dur(p.ms), TIME, t.text)];
        cells.extend(self.share(p.ms));
        cells.extend((!at.tight).then(|| el().size(at.meter, 10.0).shape(bar)));
        let says = format!(
            "{}{}: {}, {}. Show these steps.",
            p.part.label(),
            self.of,
            dur(p.ms),
            share(p.ms, self.whole)
        );
        // The path's own steps, not all of the part: its row says only what they took.
        let on = self.path.iter().flat_map(|path| &path.links);
        let on = on.filter(|l| parts::part_of(&l.kind, &l.cat) == Some(p.part));
        let ids: Vec<u64> = on.filter_map(|l| l.step).collect();
        // A long path comes without its later steps.
        let whose = if self.path.is_some() && ids.is_empty() {
            ""
        } else {
            self.of
        };
        let cut = self.path.is_some_and(|path| path.cut) && !ids.is_empty();
        let drawn = if cut { ", the part drawn" } else { "" };
        let steps = Steps {
            title: format!("{}{whose}{drawn}", p.part.label()),
            kinds: p.part.kinds(),
            ids,
            own: true,
            ..Steps::default()
        };
        if let Some(wide) = at.inside {
            let told = Cell {
                help: Some(&within),
                ..cell(within.clone(), wide, t.quiet)
            };
            cells.push(told.draw());
        }
        cells.extend(self.compared(self.before.of(p.part), p.ms));
        let first = line(cells).min_h(ROW);
        let body = match at.inside {
            None if !within.is_empty() => {
                let under = text(within).font(theme::xs()).color(t.quiet).wrap();
                let under = under.max_w(at.whole - 22.0);
                let under = row().w_full().pl(30.0).pr(8.0).pb(6.0).child(under);
                col().w_full().child(first).child(under)
            }
            _ => first,
        };
        opens(
            t,
            format!("time.{}/{:?}", self.key, p.part),
            says,
            steps,
            body,
        )
    }

    fn all(&self, headings: &[Under]) -> Vec<El> {
        let parts = || headings.iter().flat_map(|h| &h.parts);
        let most = parts().map(|p| p.ms).max().unwrap_or(1).max(1);
        let seen = |part| parts().any(|p| p.part == part && p.ms + self.before.of(part) > 0);
        let mut out = Vec::new();
        for h in headings {
            out.push(self.heading(h));
            out.extend(h.parts.iter().map(|p| self.part(p, most, inside(p, seen))));
        }
        out
    }
}

fn by_cat(f: &Figures) -> Vec<Total> {
    parts::totals(f.kinds.iter().map(|c| (&c.cat, c.ms, c.kinds.as_slice())))
}

/// The parts with time now or before, under their headings.
fn headings(now: Vec<Total>, before: &Before) -> Vec<Under> {
    let mut all = now;
    if let Before::Was(was) = before {
        for &part in was.keys() {
            if !all.iter().any(|p| p.part == part) {
                let kinds = Vec::new();
                all.push(Total { part, ms: 0, kinds });
            }
        }
    }
    all.retain(|p| p.ms > 0 || before.of(p.part) > 0);
    parts::under(&all)
}

fn summary(t: &Theme, f: &Figures, order: bool, wide: f32) -> El {
    let mut said = format!(
        "{} {} · agent time {}",
        wall(order),
        dur(f.wall),
        dur(f.agents)
    );
    if f.wall > 0 {
        said += &format!(" · parallelism {}", times(f));
    }
    let gaps = f.coverage.gaps.len() as u32;
    let (gaps, ink) = match gaps {
        0 => ("no gaps in the data".to_string(), t.quiet),
        n => (format!("coverage: {}", plural(n, "gap")), t.warning),
    };
    let md = || theme::md().features("'tnum' 1");
    let first = if wide < 560.0 {
        col().gap(2.0)
    } else {
        row().flex_wrap().gap(12.0)
    };
    let first = first
        .w_full()
        .child(text(said).font(md()).color(t.text).wrap().max_w(wide))
        .child(text(gaps).font(md()).color(ink).nowrap());
    let about = "Agent time is each lane’s own time added up, so parallel agents count twice; wall time is the clock from \
                 start to end.";
    col().w_full().gap(4.0).pb(12.0).child(first).child(
        text(about)
            .font(theme::xs())
            .color(t.quiet)
            .wrap()
            .max_w(wide),
    )
}

pub fn view(s: &App, d: &Drawn, t: &'static Theme, wide: f32) -> El {
    let (f, page) = (d.data.as_ref(), &s.screens.time);
    let order = matches!(d.show.want.scope, Scope::Order(_));
    let top = summary(t, f, order, wide);
    let missing = Missing::of(&f.coverage, page.begun(d));
    if f.agents == 0 {
        let line = |words: &str| text(words.to_string()).font(theme::md()).wrap().max_w(wide);
        let empty = col()
            .py(24.0)
            .gap(4.0)
            .child(
                line("No agent time in this period")
                    .font(theme::md().strong())
                    .color(t.text),
            )
            .child(
                line("Nothing ran here in the range picked. Try a longer range or another bot.")
                    .color(t.quiet),
            );
        return col().w_full().child(top).child(empty);
    }
    let prev = d.show.before.and_then(|span| {
        let answer = page.figures.get(&d.show.want.over(span));
        answer?.data.as_ref().map(|was| (span, was))
    });
    let failed = d.show.before.is_some_and(|span| {
        let answer = page.figures.get(&d.show.want.over(span));
        answer.is_some_and(|a| a.data.is_none() && a.error.is_some())
    });
    let before = match (&prev, d.show.before) {
        (Some((_, was)), _) => Before::Was(by_cat(was).iter().map(|p| (p.part, p.ms)).collect()),
        (None, Some(_)) => Before::Asked,
        (None, None) => Before::No,
    };
    let compared = !matches!(before, Before::No);
    let rows = Rows {
        t,
        at: Columns::of(wide, compared),
        whole: f.agents,
        before: &before,
        key: "part",
        of: "",
        path: None,
    };
    let word = |w: &str, wide: f32| cell(w, wide, t.quiet);
    let right = |w: &str, wide: f32| {
        Cell {
            end: true,
            ..word(w, wide)
        }
        .draw()
    };
    let tight = rows.at.tight;
    let mut head = vec![word("Agent time", rows.at.name).draw(), el().w(TIME)];
    if !tight {
        head.extend([el().w(SHARE), el().w(rows.at.meter)]);
    }
    head.extend(rows.at.inside.map(|w| word("inside", w).draw()));
    if compared {
        head.extend((!tight).then(|| right("before", BEFORE[0])));
        head.push(right("change", if tight { CHANGE } else { BEFORE[1] }));
    }
    let table = col()
        .w_full()
        .role("table")
        .label("Agent time by part")
        .child(line(head))
        .children(rows.all(&headings(by_cat(f), &before)));
    let told = match (&prev, d.show.before) {
        (Some(((since, until), was)), _) => {
            let day = |at: i64| day_label(crate::words::day(at));
            Some(format!(
                "Before: {} to {} · agent time {} → {} ({})",
                day(*since),
                day(*until),
                dur(was.agents),
                dur(f.agents),
                change(was.agents, f.agents)
            ))
        }
        (None, Some(_)) if failed => Some("The period before couldn’t be read.".into()),
        (None, Some(_)) => Some("Comparing with the period before…".into()),
        _ => None,
    };
    let told = told.map(|words| {
        let words = text(words)
            .font(theme::xs())
            .color(t.quiet)
            .wrap()
            .max_w(wide);
        row().w_full().pt(8.0).child(words)
    });
    col()
        .w_full()
        .child(top)
        .child(table)
        .children(told)
        .children(profiles(t, f, wide))
        .children(path(t, f, wide).filter(|_| order))
        .children(commands(t, f, wide))
        .children(repeated(t, f, wide, &page.names))
        .children(checks(t, f, wide))
        .children(waits(t, f, wide))
        .child(notes(t, f, wide, &missing))
}

/// A table of a name and figures: the name's width, and the figures'.
fn table(wide: f32, figures: &[f32], name: Option<f32>) -> f32 {
    let rest = wide - 16.0 - figures.iter().map(|w| w + GAP).sum::<f32>();
    name.map_or(rest, |most| rest.min(most)).max(80.0)
}

fn heads(t: &Theme, name: (&str, f32), figures: &[(&str, f32)]) -> El {
    let mut cells = vec![cell(name.0, name.1, t.quiet).draw()];
    cells.extend(figures.iter().map(|(w, wide)| {
        Cell {
            end: true,
            ..cell(*w, *wide, t.quiet)
        }
        .draw()
    }));
    line(cells)
}

fn command(t: &Theme, name: &str, wide: f32) -> El {
    Cell {
        mono: true,
        help: Some(name),
        ..cell(name, wide, t.text)
    }
    .draw()
}

fn profiles(t: &Theme, f: &Figures, wide: f32) -> Option<El> {
    let whole: i64 = f.profiles.iter().map(|p| p.agents).sum();
    let one = ((wide - 16.0 - 96.0) / 4.0 - GAP).clamp(56.0, 96.0);
    let name = table(wide, &[one; 4], Some(160.0));
    // Beside figures this narrow the longer names of the columns wouldn't fit.
    let short = one < 90.0;
    let words = match short {
        true => ["agents", "share", "model", "tokens"],
        false => ["agent time", "share", "model time", "output tokens"],
    };
    let head = heads(t, ("Profile", name), &words.map(|w| (w, one)));
    let row = |p: &link::calls::time::Profile| {
        let label = text(p.profile.clone())
            .font(theme::sm())
            .color(t.text)
            .truncate();
        line(vec![
            row().w(name).child(label.min_w(0.0)),
            num(dur(p.agents), one, t.text),
            num(share(p.agents, whole), one, t.quiet),
            num(dur(p.model), one, t.text),
            num(tokens(p.tokens), one, t.text),
        ])
        .min_h(ROW)
    };
    let rows = [head]
        .into_iter()
        .chain(f.profiles.iter().map(row))
        .collect();
    let about = "Agent time and output tokens on each; the lead and every review run high";
    (!f.profiles.is_empty()).then(|| section(t, "By task profile", about.into(), wide, rows))
}

fn path(t: &'static Theme, f: &Figures, wide: f32) -> Option<El> {
    let p = f.path.as_ref()?;
    let whole = p.end - p.start;
    let mut about = format!(
        "{} end to end; {} of agent time ran off it",
        dur(whole),
        dur(p.off)
    );
    if p.nothing > 0 {
        about += &format!("; {} with nothing running (missing data)", dur(p.nothing));
    }
    let rows = Rows {
        t,
        at: Columns::of(wide, false),
        whole,
        before: &Before::No,
        key: "path",
        of: " on the critical path",
        path: Some(p),
    };
    let totals = parts::totals(p.totals.iter().map(|c| (&c.cat, c.ms, c.kinds.as_slice())));
    let mut out = rows.all(&headings(totals, &Before::No));
    let idle = p
        .totals
        .iter()
        .find(|c| c.cat == Cat::Idle)
        .map_or(0, |c| c.ms);
    if idle > 0 {
        let name = text("Nothing running").font(theme::sm()).color(t.text);
        let cells = vec![
            row().w(rows.at.name).child(name),
            num(dur(idle), TIME, t.text),
            num(share(idle, whole), SHARE, t.quiet),
        ];
        out.push(line(cells).pt(8.0));
    }
    Some(section(t, "Critical path", about, wide, out))
}

/// What each figure of a table of commands is, and how wide its column: fewer on a narrow page.
fn figures(wide: f32) -> (f32, bool) {
    if wide < 560.0 {
        (60.0, true)
    } else {
        (72.0, false)
    }
}

struct Five<'a> {
    key: String,
    name: &'a str,
    says: String,
    steps: Steps,
    n: u32,
    times: [i64; 3],
    last: (String, Color),
}

/// A name with its runs, total, median, longest and one figure more. A narrow page leaves the median out.
fn five(t: &Theme, wide: f32, names: [&str; 2], rows: Vec<Five>) -> Vec<El> {
    let (one, narrow) = figures(wide);
    let mut heads_of = vec![
        ("runs", one),
        ("total", one),
        ("median", one),
        ("longest", one),
    ];
    if narrow {
        heads_of.remove(2);
        heads_of[0].1 = 36.0;
    }
    heads_of.push((names[1], one));
    let widths: Vec<f32> = heads_of.iter().map(|h| h.1).collect();
    let name = table(wide, &widths, None);
    let mut out = vec![heads(t, (names[0], name), &heads_of)];
    out.extend(rows.into_iter().map(|r| {
        let [total, median, longest] = r.times;
        let mut cells = vec![
            command(t, r.name, name),
            num(r.n.to_string(), widths[0], t.text),
        ];
        let times = [Some(total), (!narrow).then_some(median), Some(longest)];
        cells.extend(
            times
                .into_iter()
                .flatten()
                .map(|ms| num(dur(ms), one, t.text)),
        );
        cells.push(num(r.last.0, one, r.last.1));
        opens(t, r.key, r.says, r.steps, line(cells).min_h(ROW))
    }));
    out
}

fn commands(t: &Theme, f: &Figures, wide: f32) -> Option<El> {
    let one = |(i, c): (usize, &'_ link::calls::time::Cmd)| (i, c.clone());
    let all: Vec<_> = f.commands.iter().enumerate().map(one).collect();
    let rows = all.iter().map(|(i, c)| Five {
        key: format!("time.command/{i}"),
        name: &c.label,
        says: format!(
            "{}: {} runs, {}. Show these steps.",
            c.label,
            c.n,
            dur(c.total)
        ),
        steps: Steps {
            title: c.label.clone(),
            rule: Some("slow_commands".into()),
            label: Some(c.label.clone()),
            ..Steps::default()
        },
        n: c.n,
        times: [c.total, c.median, c.longest],
        last: (
            c.failed.to_string(),
            if c.failed > 0 { t.danger } else { t.quiet },
        ),
    });
    let rows = five(t, wide, ["Command", "failed"], rows.collect());
    let about = "per call: each call’s own time, so calls that ran together can overlap";
    (!all.is_empty()).then(|| section(t, "Slowest commands", about.into(), wide, rows))
}

fn checks(t: &Theme, f: &Figures, wide: f32) -> Option<El> {
    let rows = f.checks.iter().enumerate().map(|(i, c)| Five {
        key: format!("time.check/{i}"),
        name: &c.name,
        says: format!(
            "CI check {}: {} runs, {}. Show these steps.",
            c.name,
            c.n,
            dur(c.total)
        ),
        steps: Steps {
            title: format!("CI check {}", c.name),
            kinds: vec!["ci.check"],
            check: Some(c.name.clone()),
            ..Steps::default()
        },
        n: c.n,
        times: [c.total, c.median, c.longest],
        last: match c.excess {
            ms if ms > 0 => (format!("+{}", dur(ms)), t.text),
            _ => ("–".into(), t.quiet),
        },
    });
    let rows = five(t, wide, ["Check", "on path"], rows.collect());
    let about = "the code host’s own start and end for each run, ±1 s; “on path” is what a check added past the \
                 second-slowest";
    (!f.checks.is_empty()).then(|| section(t, "Longest CI checks", about.into(), wide, rows))
}

/// Who ran it, by what it worked on; none when it is another piece of work's agent.
fn agent(names: &Names, thread: &str) -> Option<String> {
    if names.leads.contains(thread) {
        return Some("lead".into());
    }
    names.agents.get(thread).map(|a| a.name.clone())
}

fn repeated(t: &Theme, f: &Figures, wide: f32, names: &Names) -> Option<El> {
    let known = f.repeated.iter().any(|r| agent(names, &r.thread).is_some()) && wide >= 480.0;
    let mut heads_of = vec![("runs", 64.0), ("total", 72.0)];
    if known {
        heads_of.insert(0, ("agent", 160.0));
    }
    let widths: Vec<f32> = heads_of.iter().map(|h| h.1).collect();
    let name = table(wide, &widths, None);
    let mut rows = vec![heads(
        t,
        ("Ran again with no edit between", name),
        &heads_of,
    )];
    rows.extend(f.repeated.iter().enumerate().map(|(i, r)| {
        let mut cells = vec![command(t, &r.label, name)];
        cells.extend(known.then(|| {
            Cell {
                end: true,
                ..cell(
                    agent(names, &r.thread).unwrap_or("–".into()),
                    160.0,
                    t.quiet,
                )
            }
            .draw()
        }));
        cells.push(num(format!("{}×", r.n), 64.0, t.text));
        cells.push(num(dur(r.total), 72.0, t.text));
        let says = format!("{}: {} runs in a row. Show these steps.", r.label, r.n);
        let steps = Steps {
            title: format!("{} repeated with no edit", r.label),
            rule: Some("repeat_no_change".into()),
            label: Some(r.label.clone()),
            ..Steps::default()
        };
        opens(
            t,
            format!("time.repeat/{i}"),
            says,
            steps,
            line(cells).min_h(ROW),
        )
    }));
    let about = "the same command in one session with nothing edited between runs";
    (!f.repeated.is_empty()).then(|| section(t, "Repeated commands", about.into(), wide, rows))
}

fn waits(t: &Theme, f: &Figures, wide: f32) -> Option<El> {
    let w = Some(&f.waits).filter(|w| w.n > 0)?;
    let mut said = format!("{} over {}", dur(w.total), plural(w.n, "wait"));
    if let Some(longest) = &w.longest {
        let what = longest.label.as_ref();
        let what = what.map_or(String::new(), |l| format!("{}, ", capital(&humanize(l))));
        said += &format!("; longest {what}{}", dur(longest.ms));
    }
    let words = text(said)
        .font(theme::md())
        .color(t.text)
        .wrap()
        .max_w(wide - 38.0);
    let body = line(vec![parts::mark(t, Part::You, 14.0, 8.0), words])
        .gap(8.0)
        .min_h(ROW);
    let steps = Steps {
        title: Part::You.label().into(),
        kinds: Part::You.kinds(),
        own: true,
        ..Steps::default()
    };
    let says = "Show the waits on you".to_string();
    let body = opens(t, "time.waits".into(), says, steps, body);
    let about = "blocking asks and approvals, from publish to your answer";
    Some(section(t, "Waiting on you", about.into(), wide, vec![body]))
}

/// What these figures can't say, and what is missing from them.
fn notes(t: &Theme, f: &Figures, wide: f32, missing: &Missing) -> El {
    let mut warn: Vec<String> = missing
        .gaps
        .iter()
        .map(|g| format!("Missing: {g}."))
        .collect();
    warn.extend(missing.since.as_ref().map(|day| {
        format!(
            "Details start on {day}: older commands, CI checks and findings are no longer kept, so totals before then \
             come from daily summaries."
        )
    }));
    if missing.capped {
        warn.push(
            "Capped: there were too many steps, so the workspace read only the newest ones.".into(),
        );
    }
    let quiet = [
        "≈ First token includes the agent’s own work before the request, the network, the provider’s queue and reading the \
         prompt; they can’t be told apart. Thinking and output are split as streamed; each message’s total is exact.",
        "≤ When several tools ran from one message, each call’s own time is an upper bound; the group’s time is exact and \
         is under Other and parallel tools, whichever tools ran.",
        "One turn of the lead can serve several pieces of work, so its time is split equally across them. That is a rule, \
         not a measurement.",
        "±1 s: CI checks use the code host’s start and end, in whole seconds. Rows from different machines line up to \
         within the network delay between them.",
        "Waiting on you runs from when an ask was published to your answer; when you first saw it isn’t known.",
    ];
    let kept = format!(
        "Step timings are kept {}; they take {} on the workspace.",
        plural(f.retention, "day"),
        bytes(f.stored)
    );
    let said = |words: String, ink| {
        text(words)
            .font(theme::xs())
            .color(ink)
            .wrap()
            .max_w(wide.min(860.0))
    };
    let title = text("What isn’t exact")
        .font(theme::md().strong())
        .color(t.text)
        .role("heading")
        .level(3);
    col()
        .w_full()
        .pt(24.0)
        .gap(4.0)
        .child(title)
        .children(warn.into_iter().map(|w| said(w, t.warning)))
        .children(quiet.map(|w| said(w.into(), t.quiet)))
        .child(said(kept, t.quiet))
}

/// Where the parts will be: a name, a bar and what is inside.
pub fn loading(t: &Theme, wide: f32) -> El {
    let bone = |w: f32, h: f32| el().size(w, h).radius(radius::XS).fill(t.hover);
    let at = Columns::of(wide, false);
    let groups: [(f32, &[[f32; 3]]); 3] = [
        (
            58.0,
            &[
                [124.0, 0.78, 0.52],
                [112.0, 0.44, 0.36],
                [102.0, 0.12, 0.48],
            ],
        ),
        (
            64.0,
            &[[96.0, 0.28, 0.0], [114.0, 0.22, 0.0], [62.0, 0.16, 0.38]],
        ),
        (52.0, &[[92.0, 0.24, 0.0], [104.0, 0.12, 0.58]]),
    ];
    let group = |(head, rows): (f32, &[[f32; 3]])| {
        let one = |[name, bar, inside]: &[f32; 3]| {
            line(vec![
                row().w(at.name).child(bone(*name, 12.0)),
                el().w(TIME),
                el().w(SHARE),
                row().w(at.meter).child(bone(at.meter * bar, 10.0)),
                bone(at.inside.unwrap_or(0.0) * inside, 10.0),
            ])
            .h(ROW)
        };
        col()
            .w_full()
            .child(row().h(30.0).pl(8.0).items_center().child(bone(head, 10.0)))
            .children(rows.iter().map(one))
    };
    // Named, or its grey would fade out of the figures that come in its place.
    col()
        .key("time.wait")
        .role("status")
        .label("Loading the figures")
        .w_full()
        .gap(8.0)
        .child(bone(300.0_f32.min(wide), 16.0))
        .children(groups.map(group))
}
