//! One piece of work from start to finish: a row for each that worked on it, its critical path under them, and the way
//! into any stretch. Today's app's `time/Timeline.tsx` and `time/paint.ts`.
//!
//! A row's bars are found and drawn only for the rows in sight, and only when the stretch, the size or the steps
//! change: what the pointer is over is drawn beside them.

use std::cell::Cell;
use std::collections::{BTreeSet, HashSet};

use link::calls::time::{Coverage, Figures, Step};
use link::conn::CallError;
use rune::{
    Align, Color, Cursor, Cx, Drag, El, GrowthSpec, Key, KeyEvent, MagnifyEvent, Phase,
    PointerEvent, ScrollSpec, Shape, Side, Tx, WheelEvent, col, el, row, text,
};

use super::cards::{self, Card};
use super::format::{dur, plural};
use super::model::{Bar, Kind, Model, Row, Tick, View, axis, clock, hit, padded};
use super::parts::{Heading, Part, look, mark};
use super::words::{self, Missing, Names};
use super::{Steps, follow, leads, sheets};
use crate::State as App;
use crate::kit::{self, button, dot};
use crate::screens::factory::{OFFLINE, away, why};
use crate::theme::{self, Theme, Weight, radius};

const ROW: f32 = 26.0;
const BAR: f32 = 12.0;
const AXIS: f32 = 24.0;
/// Clear at the page's right edge.
const INSET: f32 = 16.0;
/// A press that moved less than this is a click.
const CLICK: f32 = 4.0;
/// The shortest stretch to look at.
const SHORTEST: f64 = 1000.0;
/// What isn't lit while something is, and what isn't on the critical path.
const DIM: f32 = 0.22;
const OFF: f32 = 0.75;

#[derive(Clone, Copy, Debug, PartialEq)]
enum On {
    Bar(usize, Bar),
    Lane(usize),
    Path(usize),
}

/// What the pointer or the focus is over.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Hover {
    on: On,
    /// Where the pointer is in the window; none for the focus.
    at: Option<[f32; 2]>,
}

/// The bars of the steps behind a row or a finding.
struct Lit {
    of: Steps,
    bars: HashSet<u64>,
}

/// The rows' own lines and that of the critical path under them.
#[derive(Clone, Copy, PartialEq)]
enum Track {
    Row(usize),
    Path,
}

#[derive(Default)]
pub struct Line {
    pub order: Option<String>,
    pub model: Option<Model>,
    /// Counts what makes the rows look different.
    rev: u32,
    /// The parts it has time in.
    seen: BTreeSet<Part>,
    coverage: Option<Coverage>,
    /// What the steps still going run to.
    read: i64,
    /// Every step is in.
    pub whole: bool,
    pub error: Option<CallError>,
    /// The stretch on show; none for all of it.
    view: Option<View>,
    lit: Option<Lit>,
    /// The role picked: a row lights its steps alone.
    role: Option<&'static str>,
    hover: Option<Hover>,
    /// From where to where a drag has come.
    drag: Option<(f32, f32)>,
    /// The rows' width, as last built.
    width: Cell<f32>,
}

impl Line {
    pub fn of(order: Option<String>) -> Line {
        Line {
            order,
            ..Line::default()
        }
    }

    /// Takes steps that came: new ones, and those that went on since.
    pub fn take(
        &mut self,
        steps: Vec<Step>,
        coverage: Coverage,
        read: i64,
        whole: bool,
    ) -> Vec<Step> {
        (self.coverage, self.read) = (Some(coverage), read);
        (self.whole, self.error) = (whole, None);
        let Some(model) = &mut self.model else {
            return steps;
        };
        let mut all = std::mem::take(&mut model.steps);
        for step in steps {
            match model.by_id.get(&step.id) {
                Some(i) => all[*i] = step,
                None => all.push(step),
            }
        }
        all
    }

    /// The steps held, to arrange anew.
    pub fn steps(&mut self) -> Option<Vec<Step>> {
        Some(std::mem::take(&mut self.model.as_mut()?.steps))
    }

    pub fn arrange(&mut self, steps: Vec<Step>, figures: Option<&Figures>, names: &Names) {
        let under = self.under();
        let path = figures.and_then(|f| f.path.as_ref());
        let coverage = self.coverage.as_ref().or(figures.map(|f| &f.coverage));
        let model = Model::new(steps, path, coverage, names, self.read);
        self.seen = model.items.iter().filter_map(|i| i.part).collect();
        self.model = Some(model);
        self.rev += 1;
        self.relight(names);
        // The same thing is still under the pointer, unless what came moved it.
        if self.under() != under {
            self.hover = None;
        }
    }

    fn under(&self) -> Option<(String, Option<u64>)> {
        let m = self.model.as_ref()?;
        match self.hover?.on {
            On::Lane(row) => Some((m.rows.get(row)?.key.clone(), None)),
            On::Bar(row, bar) => {
                let step = m.items.get(bar.first).and_then(|i| m.steps.get(i.step));
                Some((m.rows.get(row)?.key.clone(), step.map(|s| s.id)))
            }
            On::Path(seg) => {
                let step = m.path.get(seg)?.step;
                Some((
                    String::new(),
                    step.and_then(|i| m.steps.get(i)).map(|s| s.id),
                ))
            }
        }
    }

    /// Lights the bars of these steps; false when none has one.
    pub fn light(&mut self, of: Steps, names: &Names) -> bool {
        let bars = self.bars(&of, names);
        let any = !bars.is_empty();
        self.lit = any.then_some(Lit { of, bars });
        self.rev += 1;
        any
    }

    fn bars(&self, of: &Steps, names: &Names) -> HashSet<u64> {
        let Some(m) = &self.model else {
            return HashSet::new();
        };
        m.bars_for(matched(m, of, self.role, names), of.rule.is_none())
    }

    fn relight(&mut self, names: &Names) {
        if let Some(lit) = self.lit.take() {
            let bars = self.bars(&lit.of, names);
            self.lit = Some(Lit { bars, ..lit });
        }
    }

    /// What is lit follows the role picked.
    pub fn narrow(&mut self, role: Option<&'static str>, names: &Names) {
        if self.role != role {
            self.role = role;
            self.relight(names);
            self.rev += 1;
        }
    }

    pub fn is_lit(&self) -> bool {
        self.lit.is_some()
    }

    pub fn is_zoomed(&self) -> bool {
        self.view.is_some()
    }

    pub fn clear(&mut self) {
        self.lit = None;
        self.rev += 1;
    }

    pub fn unzoom(&mut self) {
        self.set_view(None);
    }

    /// Forgets the mark under the pointer and the drag, as the pointer is elsewhere now.
    pub fn let_go(&mut self) {
        (self.hover, self.drag) = (None, None);
    }

    /// Lit by nothing and shown start to finish, as it opens.
    pub fn rest(&mut self) {
        self.clear();
        self.unzoom();
    }

    fn set_view(&mut self, view: Option<View>) {
        (self.view, self.hover, self.drag) = (view, None, None);
    }

    fn all(&self) -> View {
        let m = self.model.as_ref();
        m.map_or((0.0, 1.0), |m| m.whole(self.width.get()))
    }

    fn view(&self) -> View {
        self.view.unwrap_or_else(|| self.all())
    }

    fn zoom_to(&mut self, (a, b): View) {
        let (from, to) = self.all();
        let more = (SHORTEST - (b - a)).max(0.0) / 2.0;
        let span = (b - a + 2.0 * more).min(to - from);
        let a = (a - more).clamp(from, to - span);
        let whole = span >= (to - from) * 0.999;
        self.set_view((!whole).then_some((a, a + span)));
    }

    /// Makes the stretch `times` as long round the moment at `x`.
    fn zoom_at(&mut self, x: f32, times: f64) {
        let (a, b) = self.view();
        let share = f64::from(x / self.width.get().max(1.0)).clamp(0.0, 1.0);
        let span = ((b - a) * times).max(SHORTEST);
        let from = a + (b - a) * share - span * share;
        self.zoom_to((from, from + span));
    }

    /// Moves the stretch by a share of itself.
    fn pan(&mut self, by: f64) -> bool {
        let Some((a, b)) = self.view else {
            return false;
        };
        let d = (b - a) * by;
        self.zoom_to((a + d, b + d));
        true
    }

    /// The moment at `x`.
    fn at(&self, x: f32) -> f64 {
        let (a, b) = self.view();
        a + (b - a) * f64::from(x / self.width.get().max(1.0))
    }

    fn over(&self, track: Track, x: f32) -> Option<On> {
        let m = self.model.as_ref()?;
        let width = self.width.get();
        match track {
            Track::Row(row) => {
                let bars = m.bars(row, self.view(), width, None);
                hit(&bars, x).map(|bar| On::Bar(row, *bar))
            }
            Track::Path => {
                let (view, k) = (self.view(), f64::from(width));
                let px = |at: i64| ((at as f64 - view.0) / (view.1 - view.0) * k) as f32;
                let off = |i: &usize| {
                    let s = &m.path[*i];
                    (px(s.start) - x).max(x - px(s.end)).max(0.0)
                };
                let nearest = (0..m.path.len()).min_by(|a, b| off(a).total_cmp(&off(b)))?;
                (off(&nearest) <= 2.0).then_some(On::Path(nearest))
            }
        }
    }

    fn card(&self, names: &Names) -> Option<Card> {
        let m = self.model.as_ref()?;
        Some(match self.hover?.on {
            On::Bar(row, bar) => cards::bar(m, row, &bar, names, self.read),
            On::Lane(row) => cards::lane(m, row),
            On::Path(seg) => cards::path(m, seg),
        })
    }
}

/// The steps behind a row or a finding among the piece of work's own.
fn matched(m: &Model, of: &Steps, role: Option<&str>, names: &Names) -> Vec<u64> {
    if !of.ids.is_empty() {
        return of.ids.clone();
    }
    let check = |s: &Step| s.extra.as_ref().and_then(|e| e.check.clone());
    let named = |s: &&Step| {
        (of.kinds.is_empty() || of.kinds.contains(&s.kind.as_str()))
            && (of.label.is_none() || of.label == s.label)
            && (of.check.is_none() || of.check == check(s))
            && (role.is_none() || names.role(s) == role)
    };
    m.steps.iter().filter(named).map(|s| s.id).collect()
}

fn line(s: &mut App) -> &mut Line {
    &mut s.screens.time.line
}

/// A bar leads to its step's page or transcript; merged ones and those with neither are looked at closer.
fn click(s: &mut App, track: Track, x: f32, tx: &mut Tx) {
    let own = line(s);
    let (Some(on), Some(m)) = (own.over(track, x), own.model.as_ref()) else {
        return;
    };
    let (step, room) = match on {
        On::Bar(_, bar) if bar.n > 1 => (None, padded(bar.start, bar.end)),
        On::Bar(_, bar) => (Some(m.items[bar.first].step), padded(bar.start, bar.end)),
        On::Path(seg) => (m.path[seg].step, padded(m.path[seg].start, m.path[seg].end)),
        On::Lane(_) => return,
    };
    match step.map(|i| m.steps[i].clone()).filter(leads) {
        Some(step) => {
            own.hover = None;
            follow(s, &step, tx);
        }
        None => own.zoom_to(room),
    }
}

/// How the page is divided.
#[derive(Clone, Copy)]
struct Frame {
    page: f32,
    /// The names' column.
    label: f32,
    width: f32,
}

impl Frame {
    fn of(page: f32) -> Frame {
        let label = (page * 0.3).clamp(160.0, 300.0);
        Frame {
            page,
            label,
            width: (page - label - INSET).max(1.0),
        }
    }

    /// Room for what a lane is beside its name.
    fn roomy(self) -> bool {
        self.label >= 260.0
    }
}

fn quiet(t: &Theme, words: impl Into<String>) -> El {
    text(words.into())
        .font(theme::xs().features("'tnum' 1"))
        .color(t.quiet)
        .nowrap()
}

/// Bars over their gaps, on whole pixels.
fn paint(
    t: &Theme,
    m: &Model,
    r: &Row,
    bars: &[Bar],
    dim: bool,
    view: View,
    [width, scale]: [f32; 2],
) -> Shape {
    let snap = |x: f32| (x * scale).round() / scale;
    let top = (ROW - BAR) / 2.0;
    let mut shape = Shape::new();
    for bar in bars {
        let x = snap(bar.x0);
        let w = (snap(bar.x1) - x).max(1.0);
        let shade = match dim {
            true if bar.lit => 1.0,
            true => DIM,
            false if m.has_path && !bar.path => OFF,
            false => 1.0,
        };
        let mut look = bar.part.map(|p| look(t, p)).unwrap_or_default();
        if bar.failed && w >= 3.0 {
            look.edge = Some(t.danger);
        }
        shape = look.shaded(shade).draw(shape, [x, top, w, BAR], 2.0);
        if bar.lit {
            shape = shape.rect([x, top + BAR + 2.0, w, 2.0], t.accent);
        }
    }
    let px =
        |at: i64| (((at as f64 - view.0) / (view.1 - view.0)) as f32 * width).clamp(0.0, width);
    for (a, b, _) in &r.gaps {
        if (*b as f64) < view.0 || *a as f64 > view.1 {
            continue;
        }
        let x = snap(px(*a));
        let w = (px(*b) - x).max(1.0);
        shape = shape.rect([x, top + BAR + 3.0, w, 3.0], t.warning);
    }
    shape
}

fn paint_path(t: &Theme, m: &Model, view: View, width: f32) -> Shape {
    let px = |at: i64| ((at as f64 - view.0) / (view.1 - view.0)) as f32 * width;
    let mut shape = Shape::new();
    for s in &m.path {
        let (a, b) = (px(s.start).max(0.0), px(s.end).min(width));
        if b <= 0.0 || a >= width {
            continue;
        }
        let ink = if s.step.is_some() { t.accent } else { t.danger };
        shape = shape.rect([a, ROW / 2.0 - 1.0, (b - a).max(1.0), 2.0], ink);
    }
    shape
}

/// Where the pointer reads, drags a stretch to look at, and presses a bar.
fn track(on: Track, width: f32, shape: impl Fn([f32; 2], f32) -> Shape + 'static) -> El {
    let key = match on {
        Track::Row(i) => format!("time.track/{i}"),
        Track::Path => "time.track/path".into(),
    };
    el().key(key)
        .size(width, ROW)
        .cursor(if on == Track::Path {
            Cursor::Pointer
        } else {
            Cursor::Crosshair
        })
        .shape_with(shape)
        .on_pointer_move_local(move |s: &mut App, e: PointerEvent, tx: &mut Tx| {
            let line = line(s);
            let at = Some([e.window_x, e.window_y]);
            let over = line.over(on, e.x).filter(|_| line.drag.is_none());
            let hover = over.map(|on| Hover { on, at });
            if hover == line.hover {
                tx.live_only();
            }
            line.hover = hover;
        })
        .on_hover_change(|s: &mut App, on: bool, _: &mut Tx| {
            if !on {
                line(s).hover = None;
            }
        })
        .on_drag(move |s: &mut App, d: &mut Drag, tx: &mut Tx| {
            let line = line(s);
            let x = d.x.clamp(0.0, d.w);
            match d.phase {
                Phase::Down => tx.live_only(),
                Phase::Move if line.drag.is_some() || d.dx.abs() > CLICK => {
                    (line.drag, line.hover) = (Some((d.start_x, x)), None);
                }
                Phase::Move => tx.live_only(),
                Phase::Up => match line.drag.take() {
                    _ if d.cancelled() => {}
                    None => click(s, on, x, tx),
                    Some((a, b)) => {
                        let (a, b) = (line.at(a.min(b)), line.at(a.max(b)));
                        line.zoom_to((a, b));
                    }
                },
            }
        })
}

fn ink(t: &Theme, role: &str) -> Color {
    match role {
        "lead" => t.role_lead,
        "reviewer" => t.role_reviewer,
        "verifier" | "qa" => t.role_verifier,
        _ => t.role_implementer,
    }
}

/// Whose row it is; a press looks at its stretch.
fn label(t: &'static Theme, r: &Row, i: usize, frame: Frame) -> El {
    let check = r.kind == Kind::Check;
    let tag = match &r.role {
        _ if !frame.roomy() => None,
        Some(role) => Some(quiet(t, words::role(role)).color(ink(t, role))),
        None if check => Some(quiet(t, "ci")),
        None => None,
    };
    let tag = tag.map(|tag| if check { tag } else { row().w(72.0).child(tag) });
    let shade = if r.items.is_empty() { t.quiet } else { t.text };
    let font = if check {
        theme::sm().mono()
    } else {
        theme::xs()
    };
    // The lead's turns serve other work too, and beside its role its name says nothing more.
    let share = r.kind == Kind::Lead && frame.roomy();
    let name = if share {
        "its share for this work".into()
    } else {
        r.name.clone()
    };
    let name = text(name).font(font).color(shade);
    let tokens = (r.tokens > 0).then(|| format!("{} out", words::tokens(r.tokens)));
    let meta: Vec<String> = match r.kind {
        // A figure here would be taken for this work's alone.
        Kind::Lead => Vec::new(),
        _ => r.ran_on.clone().into_iter().chain(tokens).collect(),
    };
    let meta = (frame.roomy() && !meta.is_empty()).then(|| quiet(t, meta.join(" · ")));
    let says = format!(
        "{}: {} of agent time. Zoom to this lane.",
        r.name,
        dur(r.ms)
    );
    let key = format!("time.lane/{}", r.key);
    let body = row()
        .key(key)
        .role("button")
        .label(says)
        .focusable(true)
        .focus_ring(2.0, -2.0, t.focus)
        .cursor(Cursor::Pointer)
        .w(frame.label - 8.0)
        .h(ROW)
        .pl(if check { 28.0 } else { 8.0 })
        .pr(8.0)
        .gap(8.0)
        .items_center()
        .radius(radius::SM)
        .hover(t.hover)
        .on_press(move |s: &mut App, _: &mut Tx| {
            let line = line(s);
            if let Some(range) = line.model.as_ref().and_then(|m| m.row_range(i)) {
                line.zoom_to(range);
            }
        })
        .on_pointer_move_local(move |s: &mut App, e: PointerEvent, _: &mut Tx| {
            let at = Some([e.window_x, e.window_y]);
            line(s).hover = Some(Hover {
                on: On::Lane(i),
                at,
            });
        })
        .on_hover_change(|s: &mut App, on: bool, _: &mut Tx| {
            if !on {
                line(s).hover = None;
            }
        })
        .on_focus_change(move |s: &mut App, on: bool, _: &mut Tx| {
            let hover = Hover {
                on: On::Lane(i),
                at: None,
            };
            line(s).hover = on.then_some(hover);
        })
        .children(tag)
        .child(name.truncate().min_w(0.0).grow(1.0).flex_basis(0.0))
        .children(meta);
    row().w(frame.label).pl(8.0).child(body)
}

fn lane(s: &App, t: &'static Theme, i: usize, frame: Frame) -> El {
    let line = &s.screens.time.line;
    let Some((m, r)) = line.model.as_ref().and_then(|m| Some((m, m.rows.get(i)?))) else {
        return el();
    };
    let view = line.view();
    let bars = m.bars(i, view, frame.width, line.lit.as_ref().map(|l| &l.bars));
    // Drawn here for both kinds of screen: a shape knows the pixels only when it paints.
    let at = |scale| {
        paint(
            t,
            m,
            r,
            &bars,
            line.lit.is_some(),
            view,
            [frame.width, scale],
        )
    };
    let shapes = [1.0, 2.0].map(at);
    let shape = move |_, scale: f32| shapes[usize::from(scale >= 1.5)].clone();
    row()
        .w_full()
        .h(ROW)
        .child(label(t, r, i, frame))
        .child(track(Track::Row(i), frame.width, shape))
}

fn rows(t: &'static Theme, line: &Line, m: &Model, frame: Frame) -> El {
    let n = m.rows.len();
    let view = line.view();
    let version = (
        line.rev,
        view.0.to_bits(),
        view.1.to_bits(),
        frame.width.to_bits(),
        t.dark,
    );
    let list = col()
        .key("time.lanes")
        .w_full()
        .h_full()
        .scroll(ScrollSpec::default())
        .growth(GrowthSpec::default())
        .virtual_rows(
            n,
            ROW,
            |s: &App, i| {
                let m = s.screens.time.line.model.as_ref();
                let row = m.and_then(|m| m.rows.get(i));
                format!("time.row/{}", row.map_or("", |r| &r.key)).into()
            },
            move |s: &App, i| lane(s, t, i, frame),
        )
        .virtual_rows_version(version)
        .virtual_overscan(1.0, 0.5);
    // A long stretch in which nothing ran is said, or it would look like bars that failed to come.
    let k = f64::from(frame.width) / (view.1 - view.0);
    let nothing = m.quiet.iter().filter_map(|(a, b)| {
        let x0 = ((*a as f64).max(view.0) - view.0) * k;
        let x1 = ((*b as f64).min(view.1) - view.0) * k;
        let wide = (x1 - x0) as f32;
        let said = quiet(t, format!("nothing ran · {}", dur(b - a)));
        (wide >= 160.0).then(|| {
            row()
                .absolute(frame.label + x0 as f32, 0.0)
                .w(wide)
                .h_frac(1.0)
                .items_center()
                .justify_center()
                .inert()
                .child(row().px(4.0).fill(t.bg).child(said))
        })
    });
    col()
        .w_full()
        .h(n as f32 * ROW)
        .min_h(2.0 * ROW)
        .shrink()
        .child(list)
        .children(nothing)
}

fn path(t: &'static Theme, m: &Model, view: View, frame: Frame) -> El {
    let whole = dur(m.end - m.start);
    let took = match (m.has_path, m.cut) {
        (false, _) => "when the work is done".to_string(),
        (true, true) => format!("{whole} (part drawn)"),
        (true, false) => whole,
    };
    let name = text("critical path")
        .font(theme::xs().strong())
        .color(t.text)
        .nowrap();
    let said = quiet(t, took.clone())
        .truncate()
        .min_w(0.0)
        .help_when_truncated(took);
    let label = row()
        .w(frame.label)
        .pl(16.0)
        .pr(8.0)
        .gap(8.0)
        .items_center()
        .child(name)
        .child(said);
    let shape = paint_path(t, m, view, frame.width);
    let body = track(Track::Path, frame.width, move |_, _| shape.clone());
    row()
        .w_full()
        .h(ROW)
        .items_center()
        .child(label)
        .child(body)
}

/// The moments over the rows, their lines down through them, and the stretch being dragged.
fn grid(
    t: &'static Theme,
    ticks: Vec<Tick>,
    drag: Option<(f32, f32)>,
    frame: Frame,
) -> impl Fn([f32; 2], f32) -> Shape {
    let (left, line, picked) = (frame.label, t.hairline, t.selected);
    move |[_, h], scale| {
        let mut shape = Shape::new();
        if let Some((a, b)) = drag {
            shape = shape.rect([left + a.min(b), AXIS, (b - a).abs(), h - AXIS], picked);
        }
        for tick in &ticks {
            let x = ((left + tick.x) * scale).round() / scale;
            shape = shape.rect([x, AXIS, 1.0 / scale, h - AXIS], line);
        }
        shape
    }
}

fn hairline(t: &Theme) -> El {
    el().w_full().h(1.0).fill(t.hairline)
}

fn legend(cx: &Cx<App>, line: &Line, m: &Model, frame: Frame) -> El {
    let t = theme::of(cx);
    let item = |swatch: El, words: &str| {
        row()
            .items_center()
            .gap(4.0)
            .child(swatch)
            .child(quiet(t, words))
    };
    let seen = |p| line.seen.contains(&p);
    let room = frame.page - 32.0;
    let heading = |h: Heading| {
        let parts = Part::ALL.into_iter();
        let parts = parts.filter(|p| p.heading() == h && p.in_legend(seen));
        let parts = parts.map(|p| item(mark(t, p, 14.0, 8.0), p.label()));
        let name = row().w(60.0).child(quiet(t, h.label()).color(t.text));
        let parts = row()
            .flex_wrap()
            .items_center()
            .gaps(4.0, 12.0)
            .max_w(room - 72.0)
            .children(parts);
        row().items_start().gap(12.0).child(name).child(parts)
    };
    let failed = el().size(14.0, 8.0).radius(2.0).border(1.0, t.danger);
    let gaps = m.rows.iter().any(|r| !r.gaps.is_empty());
    let gaps = gaps.then(|| item(el().size(14.0, 3.0).fill(t.warning), "missing data"));
    let key = if cfg!(target_os = "macos") {
        "⌘"
    } else {
        "Ctrl"
    };
    let how = format!("drag to zoom · {key} + scroll to zoom · click a bar for its transcript");
    let whole = |s: &mut App| line_whole(s);
    let whole = line
        .is_zoomed()
        .then(|| button(cx, "time.whole", "Whole order", kit::Kind::Secondary, whole).build());
    let last = row()
        .w_full()
        .min_h(28.0)
        .flex_wrap()
        .items_center()
        .gaps(4.0, 12.0)
        .child(item(failed, "failed"))
        .children(gaps)
        .child(el().grow(1.0))
        .child(quiet(t, how).wrap().max_w(room))
        .children(whole);
    col()
        .w_full()
        .py(8.0)
        .px(16.0)
        .gap(4.0)
        .children(Heading::ALL.map(heading))
        .child(last)
}

fn line_whole(s: &mut App) {
    line(s).unzoom();
}

fn lines(s: &App, cx: &Cx<App>, m: &Model, frame: Frame) -> El {
    let t = theme::of(cx);
    let line = &s.screens.time.line;
    let view = line.view();
    let ticks = axis(view, frame.width);
    let labels = ticks.iter().filter_map(|tick| {
        let said = quiet(t, tick.label.clone()?).font(theme::xs().mono());
        let at = row().absolute(frame.label + tick.x, 0.0).pl(4.0).pt(4.0);
        Some(at.inert().child(said))
    });
    let says = format!(
        "Timeline of {}, {} to {}. Use the Breakdown tab for the same figures as a table.",
        plural(m.rows.len() as u32, "lane"),
        clock(view.0 as i64),
        clock(view.1 as i64)
    );
    let axis = row().w_full().h(AXIS).children(labels);
    let left = frame.label;
    col()
        .key("time.line")
        .role("group")
        .label(says)
        .w_full()
        .min_h(0.0)
        .shrink()
        .focusable(true)
        .focus_ring(2.0, -2.0, t.focus)
        .shape_with(grid(t, ticks.clone(), line.drag, frame))
        .on_wheel(move |s: &mut App, e: WheelEvent, _: &mut Tx| {
            let line = self::line(s);
            let zooms = e.mods.cmd || e.mods.ctrl;
            if zooms && e.dy != 0.0 {
                line.zoom_at(e.x - left, (f64::from(-e.dy) * 0.002).exp());
                return true;
            }
            let by = if e.mods.shift && e.dx == 0.0 {
                e.dy
            } else {
                e.dx
            };
            let sideways = by != 0.0 && (e.mods.shift || e.dx.abs() > e.dy.abs());
            sideways && line.pan(-f64::from(by / line.width.get().max(1.0)))
        })
        .on_magnify(move |s: &mut App, e: MagnifyEvent, _: &mut Tx| {
            let times = 1.0 / f64::from(1.0 + e.delta).max(0.1);
            self::line(s).zoom_at(e.x - left, times);
            true
        })
        .on_key(|s: &mut App, e: &KeyEvent, _: &mut Tx| {
            let line = self::line(s);
            let middle = line.width.get() / 2.0;
            if e.mods.cmd || e.mods.ctrl || e.mods.alt {
                return false;
            }
            match &e.key {
                Key::Left => return line.pan(-0.25),
                Key::Right => return line.pan(0.25),
                Key::Text(c) => match c.as_str() {
                    "+" | "=" => line.zoom_at(middle, 0.5),
                    "-" | "_" => line.zoom_at(middle, 2.0),
                    "0" => line.unzoom(),
                    _ => return false,
                },
                _ => return false,
            }
            true
        })
        .child(axis)
        .child(hairline(t))
        .child(rows(t, line, m, frame))
        .child(hairline(t))
        .child(path(t, m, view, frame))
}

/// What the pointer is over, beside it; it never takes the pointer.
pub fn card(s: &App, cx: &mut Cx<App>) -> Option<El> {
    let t = theme::of(cx);
    let page = &s.screens.time;
    let line = &page.line;
    let card = line.card(&page.names)?;
    let hover = line.hover?;
    let at = match (hover.at, hover.on) {
        (Some([x, y]), _) => [x, y + 16.0],
        (None, On::Lane(row)) => {
            let key = &line.model.as_ref()?.rows.get(row)?.key;
            let [x, y, w, _] = cx.layout(&format!("time.lane/{key}"))?;
            [x + w, y]
        }
        _ => return None,
    };
    let font = if card.mono {
        theme::sm().mono()
    } else {
        theme::md().strong()
    };
    let shade = if card.danger { t.danger } else { t.text };
    let room = 396.0_f32.min(cx.window_size().0 - 40.0);
    let small = |words: String, ink| {
        let words = text(words).font(theme::xs().features("'tnum' 1"));
        words.color(ink).wrap().max_w(room)
    };
    let tag = card.tag.map(|tag| quiet(t, tag));
    let left = if card.tag.is_some() {
        room - 150.0
    } else {
        room
    };
    let title = text(card.title).font(font).color(shade).wrap().max_w(left);
    let head = row().items_center().gap(8.0).child(title).children(tag);
    let path = card
        .path
        .then(|| small("on the critical path".into(), t.accent));
    let last = |words: String| row().pt(4.0).child(small(words, t.quiet));
    let body = col()
        .key("time.card")
        .role("status")
        .gap(2.0)
        .py(8.0)
        .px(12.0)
        .radius(radius::ROW)
        .fill(t.raised)
        .inert()
        .child(head)
        .children(card.lines.into_iter().map(|l| small(l, t.quiet)))
        .children(card.warnings.into_iter().map(|l| small(l, t.warning)))
        .children(path)
        .children(card.note.map(last))
        .child(last(card.hint));
    let at = [at[0], at[1], 0.0, 0.0];
    Some(
        t.menu_lift(body)
            .anchored_rect(at, Side::Right, Align::Start, 12.0),
    )
}

/// Lists the steps that are lit.
fn list(s: &mut App) {
    let page = &s.screens.time;
    let (Some(m), Some(lit)) = (&page.line.model, &page.line.lit) else {
        return;
    };
    let steps = m.steps.iter().filter(|s| lit.bars.contains(&s.id));
    let of = Steps {
        ids: lit.bars.iter().copied().collect(),
        ..lit.of.clone()
    };
    let (steps, read) = (steps.cloned().collect(), page.line.read);
    sheets::known(s, of, steps, read);
}

fn banner(t: &Theme, mark: El, words: El, end: Vec<El>) -> El {
    let line = row()
        .w_full()
        .py(8.0)
        .px(16.0)
        .gap(8.0)
        .items_center()
        .child(mark)
        .child(words)
        .children(end);
    col().w_full().child(line).child(hairline(t))
}

pub fn view(s: &App, cx: &Cx<App>, page: f32) -> El {
    let t = theme::of(cx);
    let time = &s.screens.time;
    let line = &time.line;
    let frame = Frame::of(page);
    line.width.set(frame.width);
    let note = |strong: Option<&str>, words: String| super::note(t, strong, words).px(24.0);
    let Some(m) = line.model.as_ref().filter(|m| !m.rows.is_empty()) else {
        return match &line.error {
            _ if line.whole => note(
                Some("No steps recorded for this work yet"),
                "Recording starts when its first agent starts; a machine running an older fleetd records none.".into(),
            ),
            _ if away(s) => note(None, OFFLINE.into()),
            Some(e) => note(Some("The workspace couldn’t answer"), why(e))
                .role("alert")
                .child(super::bar::again(cx)),
            None => note(None, "Loading its steps…".into()).role("status"),
        };
    };
    let words = |words: String| {
        let words = text(words).font(theme::xs()).color(t.text);
        words.wrap().min_w(0.0)
    };
    let from = m.start;
    let figures = time.drawn().filter(|d| !d.old).map(|d| &d.data.coverage);
    let missing = line.coverage.as_ref().or(figures);
    let missing = missing.and_then(|c| Missing::of(c, from).whole()).map(|what| {
        let said = format!(
            "Timeline not complete: {what}. Missing stretches are marked under their rows; they have no bars and are \
             not idle time."
        );
        banner(t, dot(t.warning, 6.0), words(said).max_w(page - 46.0), Vec::new())
    });
    let lit = line.lit.as_ref().map(|lit| {
        let n = plural(lit.bars.len() as u32, "step");
        let said = words(format!("{n} lit: {}", lit.of.title)).truncate();
        let press = |key: &'static str, name: &str, run: fn(&mut App)| {
            button(cx, key, name, kit::Kind::Ghost, run).build()
        };
        let clear = |s: &mut App| self::line(s).clear();
        let end = vec![
            el().grow(1.0),
            press("time.lit.list", "List them", list),
            press("time.lit.clear", "Clear", clear),
        ];
        let mark = el().size(10.0, 2.0).radius(1.0).fill(t.accent);
        banner(t, mark, said, end)
    });
    let coming = (!line.whole && line.error.is_none() && !away(s)).then(|| {
        let n = super::format::count(m.steps.len() as f64);
        let said = quiet(t, format!("Loading steps… {n} so far"));
        row().w_full().px(16.0).py(4.0).role("status").child(said)
    });
    col()
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .children(missing)
        .children(lit)
        .children(coming)
        .child(lines(s, cx, m, frame))
        .child(hairline(t))
        .child(legend(cx, line, m, frame))
}
