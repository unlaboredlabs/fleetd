//! What Factory's sections are made of.

use std::rc::Rc;

use rune::{
    Align, Color, Cursor, Cx, El, Key, KeyEvent, LineCap, PointerEvent, Shape, Side, Span,
    TextStyle, Tx, col, el, rich, row, text,
};

use super::Over;
use crate::State as App;
use crate::theme::{self, Theme, Weight, radius};

/// What a section is drawn with.
#[derive(Clone, Copy)]
pub struct Paper<'a> {
    pub t: &'static Theme,
    pub still: bool,
    /// The room it has, side to side.
    pub wide: f32,
    pub page: &'a super::page::Page,
    pub s: &'a super::State,
}

/// Digits that keep their places.
pub fn xs() -> TextStyle {
    theme::xs().features("'tnum' 1")
}

pub fn display() -> TextStyle {
    TextStyle::new(28.0, 400.0)
        .lh(34.0)
        .strong()
        .features("'tnum' 1")
}

pub fn quiet(t: &Theme, words: impl Into<String>) -> El {
    text(words.into()).font(xs()).color(t.quiet).wrap()
}

/// A section's name, what it is about beside it, and its explanation at the end.
pub fn head(p: &Paper, key: &'static str, name: &str, about: String, more: super::Dialog) -> El {
    let t = p.t;
    row()
        .w_full()
        .flex_wrap()
        .items_center()
        .gap(8.0)
        .child(
            text(name.to_string())
                .font(theme::lg().strong())
                .color(t.text)
                .role("heading")
                .level(2)
                .nowrap(),
        )
        // The words take what is left, so the link sits at the right, also on a line of its own.
        .child(quiet(t, about).grow(1.0))
        .child(linkish(
            t,
            key,
            "How it’s measured",
            move |s: &mut App, _: &mut Tx| {
                s.screens.factory.dialog = Some(more);
            },
        ))
}

/// Quiet words that do something, told by the line under them.
pub fn linkish(
    t: &Theme,
    key: impl Into<String>,
    words: &str,
    press: impl Fn(&mut App, &mut Tx) + 'static,
) -> El {
    rich(
        words.to_string(),
        vec![Span::new(0, words.len()).underline(t.border)],
    )
    .font(theme::xs())
    .color(t.quiet)
    .nowrap()
    .key(key.into())
    .role("button")
    .label(words.to_string())
    .focusable(true)
    .cursor(Cursor::Pointer)
    .hover_group()
    .group_color(t.text)
    .on_press(press)
}

pub struct Figure {
    /// The mark its series has in the chart below.
    pub mark: Option<El>,
    pub name: &'static str,
    pub value: String,
    pub big: bool,
    pub note: String,
}

/// Three figures side by side, the first with the most room; on a narrow page it has a row of its own.
pub fn summary(p: &Paper, figures: [Figure; 3]) -> El {
    let t = p.t;
    let narrow = p.wide <= 560.0;
    let part = if narrow {
        (p.wide - 16.0) / 2.0
    } else {
        (p.wide - 32.0) / 3.6
    };
    let shares = if narrow {
        [p.wide, part, part]
    } else {
        [part * 1.4, part * 1.2, part]
    };
    let one = |(f, wide): (Figure, f32)| {
        let style = if f.big {
            display()
        } else {
            theme::xl().strong().features("'tnum' 1")
        };
        col()
            .w(wide)
            .min_w(0.0)
            .child(
                row()
                    .items_center()
                    .gap(5.0)
                    .children(f.mark)
                    .child(text(f.name).font(theme::xs()).color(t.quiet).nowrap()),
            )
            .child(
                row()
                    .h(36.0)
                    .items_center()
                    .child(text(f.value).font(style).color(t.text).nowrap()),
            )
            .child(quiet(t, f.note))
    };
    let mut parts = figures.into_iter().zip(shares).map(one);
    let line = || row().w_full().items_start().gap(16.0);
    let first = narrow.then(|| line().children(parts.next()));
    col()
        .w_full()
        .py(4.0)
        .gap(16.0)
        .children(first)
        .child(line().children(parts))
}

/// Words that read across the page, in a dialog too.
pub fn say(t: &Theme, words: impl Into<String>) -> El {
    text(words.into()).font(theme::md()).color(t.text).wrap()
}

/// A heading of rows inside a section.
pub fn title(t: &Theme, words: impl Into<String>) -> El {
    text(words.into())
        .font(theme::md().strong())
        .color(t.text)
        .role("heading")
        .level(2)
        .wrap()
}

/// A chevron that turns as what it stands for opens, drawn rather than an icon so that it is as light as the text.
pub fn turn(t: &Theme, open: bool) -> El {
    let at = |x: f32, y: f32| if open { [x, y] } else { [y, x] };
    let shape = Shape::new().stroke([at(2.0, 4.5), at(6.0, 8.5), at(10.0, 4.5)], 1.5, t.quiet);
    el().size(12.0, 12.0).shape(shape)
}

/// A row that opens what is under it.
pub fn fold(p: &Paper, key: String, name: El, end: Vec<El>) -> El {
    let open = p.s.open.contains(&key);
    let id = key.clone();
    row()
        .key(key)
        .role("button")
        .focusable(true)
        .expanded(open)
        .on_press(move |s: &mut App, _: &mut Tx| s.screens.factory.toggle(&id))
        .cursor(Cursor::Pointer)
        .hover(p.t.hover)
        .w_full()
        .min_h(22.0)
        .items_center()
        .gap(8.0)
        .child(turn(p.t, open))
        .child(name)
        .children(end)
}

pub fn dot(shape: Shape, [x, y]: [f32; 2], r: f32, ink: Color) -> Shape {
    shape.line([x, y], [x + 0.01, y], 2.0 * r, LineCap::Round, ink)
}

/// Words of a chart's axis: right-aligned to `x`, or centred on it, their middle at `y`.
pub fn tick(t: &Theme, words: String, at: Tick, y: f32) -> El {
    let said = text(words).font(xs()).color(t.quiet).nowrap();
    let place = row().inert();
    match at {
        Tick::Before(x) => place.absolute(0.0, y - 8.5).w(x).justify_end(),
        Tick::Over(x) => place.absolute(x - 60.0, y - 8.5).w(120.0).justify_center(),
        Tick::From(x) => place.absolute(x, y - 8.5),
    }
    .child(said)
}

#[derive(Clone, Copy)]
pub enum Tick {
    Before(f32),
    Over(f32),
    From(f32),
}

/// A line of the card at a chart's mark.
pub struct Line {
    pub ink: Option<Color>,
    pub words: String,
    pub tone: Tone,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Plain,
    Quiet,
    Warning,
}

impl Line {
    pub fn plain(words: String) -> Line {
        Line {
            ink: None,
            words,
            tone: Tone::Plain,
        }
    }
    pub fn quiet(words: String) -> Line {
        Line {
            tone: Tone::Quiet,
            ..Line::plain(words)
        }
    }
}

/// What a chart says of the mark under the pointer, or the one the arrow keys are at.
pub fn card(cx: &mut Cx<App>, over: &Over, name: String, lines: Vec<Line>) -> Option<El> {
    let t = theme::of(cx);
    let [x, y, ..] = cx.layout(over.chart)?;
    let row_of = |l: Line| {
        let color = match l.tone {
            Tone::Plain => t.text,
            Tone::Quiet => t.quiet,
            Tone::Warning => t.warning,
        };
        let ink = l.ink.map(|ink| el().size(10.0, 2.0).radius(1.0).fill(ink));
        row()
            .items_center()
            .gap(8.0)
            .children(ink)
            .child(text(l.words).font(xs()).color(color).wrap().min_w(0.0))
    };
    let card = col()
        .key("factory.card")
        .role("status")
        .max_w(360.0)
        .gap(2.0)
        .py(8.0)
        .px(12.0)
        .radius(radius::ROW)
        .fill(t.raised)
        .inert()
        .child(text(name).font(theme::md().strong()).color(t.text).wrap())
        .children(lines.into_iter().map(row_of));
    let at = [x + over.x, y + over.y + 16.0, 0.0, 0.0];
    Some(
        t.menu_lift(card)
            .anchored_rect(at, Side::Right, Align::Start, 12.0),
    )
}

/// How a chart is read without a pointer.
pub struct Reads {
    pub key: &'static str,
    pub n: usize,
    /// What it says: of the mark it is at, or of the whole.
    pub label: String,
    /// A press lists the merges of the column it is at.
    pub picks: bool,
}

/// A chart that the pointer and the arrow keys go through. `hit` is the mark under the pointer, `at` where a mark's
/// card goes.
pub fn reads(
    body: El,
    t: &'static Theme,
    over: Option<usize>,
    how: Reads,
    hit: impl Fn(f32, f32) -> Option<usize> + 'static,
    at: impl Fn(usize) -> [f32; 2] + 'static,
) -> El {
    let Reads {
        key,
        n,
        label,
        picks,
    } = how;
    let mark = Rc::new(move |i: usize| {
        let [x, y] = at(i);
        Over {
            chart: key,
            at: i,
            x,
            y,
        }
    });
    let marked = mark.clone();
    let on = move |s: &App| s.screens.factory.over.filter(|o| o.chart == key);
    let gone = move |s: &mut App, on: bool, _: &mut Tx| {
        if !on {
            s.screens.factory.point(key, None);
        }
    };
    let body = body
        .key(key)
        .role("group")
        .label(label)
        .focusable(true)
        .focus_ring(2.0, 2.0, t.focus)
        .radius(radius::XS)
        .cursor(if picks && over.is_some() {
            Cursor::Pointer
        } else {
            Cursor::Default
        })
        .on_pointer_move_local(move |s: &mut App, e: PointerEvent, _: &mut Tx| {
            s.screens
                .factory
                .point(key, hit(e.x, e.y).map(|i| marked(i)));
        })
        .on_hover_change(gone)
        .on_focus_change(gone)
        .on_key(move |s: &mut App, e: &KeyEvent, tx: &mut Tx| {
            let last = n.saturating_sub(1);
            let at = on(s).map(|o| o.at);
            let picked = s.screens.factory.picked.filter(|_| picks);
            let from = at.or(picked);
            let to = match e.key {
                Key::Escape if from.is_some() => {
                    s.screens.factory.point(key, None);
                    if let Some(i) = picked {
                        super::pick(s, i, tx);
                    }
                    return true;
                }
                Key::Left => from.map_or(last, |i| i.saturating_sub(1)),
                Key::Right => from.map_or(0, |i| (i + 1).min(last)),
                Key::Home => 0,
                Key::End => last,
                _ => return false,
            };
            if n > 0 {
                s.screens.factory.point(key, Some(mark(to)));
            }
            n > 0
        });
    if !picks {
        return body;
    }
    body.on_press(move |s: &mut App, tx: &mut Tx| {
        if let Some(o) = on(s) {
            super::pick(s, o.at, tx);
        }
    })
}

/// A few choices side by side, the one that is on raised.
pub fn segmented<T: Copy + PartialEq + 'static>(
    t: &'static Theme,
    key: &str,
    label: &str,
    options: &[(T, &'static str)],
    on: T,
    set: impl Fn(&mut App, T, &mut Tx) + Copy + 'static,
) -> El {
    let one = |(value, name): &(T, &'static str)| {
        let (value, pressed) = (*value, *value == on);
        let (ink, fill) = if pressed {
            (t.text, t.raised)
        } else {
            (t.quiet, Color::TRANSPARENT)
        };
        let mut one = row()
            .key(format!("{key}/{name}"))
            .role("button")
            .label(name.to_string())
            .checked(pressed)
            .focusable(true)
            .on_press(move |s: &mut App, tx: &mut Tx| set(s, value, tx))
            .cursor(Cursor::Pointer)
            .center()
            .h(24.0)
            .px(12.0)
            .radius(radius::SM)
            .fill(fill)
            .hover_group()
            .child(
                text(*name)
                    .font(theme::sm().medium())
                    .color(ink)
                    .group_color(t.text)
                    .nowrap(),
            );
        if pressed {
            one = one.border(1.0, t.hairline).box_shadow(theme::drop(
                1.0,
                2.0,
                0.0,
                t.shadow.alpha(0.05),
            ));
        }
        one
    };
    row()
        .role("group")
        .label(label.to_string())
        .gap(2.0)
        .px(2.0)
        .py(2.0)
        .radius(radius::MD)
        .fill(t.inset)
        .border(1.0, t.hairline)
        .children(options.iter().map(one))
}
