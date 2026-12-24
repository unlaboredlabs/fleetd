//! What every block is drawn with: its place in the state, its width, and the parts they share.

use rune::{Color, El, LineCap, Path, Shape, TextStyle, col, el, row, text};

use super::State;
use super::spec::Head;
use crate::kit::Selects;
use crate::theme::{self, Theme, Weight, radius};

#[derive(Clone, Copy)]
pub struct Pen<'a> {
    pub t: &'static Theme,
    pub s: &'a State,
    /// The block's own name in the state: its message or its document, and which of their blocks it is.
    pub id: &'a str,
    pub wide: f32,
    pub still: bool,
}

/// A card's room at its sides, its hairline with it.
pub const CARD: f32 = 17.0;

/// The frame of a plotted block. What is in it is `wide` less [`CARD`] twice.
pub fn card(t: &Theme) -> El {
    col().w_full().padding(CARD).gap(12.0).radius(radius::CARD).border(1.0, t.hairline).fill(t.raised)
}

pub fn series(t: &Theme, i: usize) -> Color {
    [t.series_1, t.series_2, t.series_3, t.series_4, t.series_5][i % 5]
}

pub const fn tick() -> TextStyle {
    TextStyle::new(12.0, 400.0).lh(16.0).features("'tnum' 1")
}

pub fn long(said: &str, style: TextStyle) -> f32 {
    rune::text::advance(said, style)
}

/// The longest of them.
pub fn longest<'a>(said: impl IntoIterator<Item = &'a String>, style: TextStyle) -> f32 {
    said.into_iter().map(|s| long(s, style)).fold(0.0, f32::max)
}

/// As much of `said` as fits, an ellipsis for the rest.
pub fn fit(said: &str, most: f32, style: TextStyle) -> String {
    if long(said, style) <= most {
        return said.into();
    }
    let ends: Vec<usize> = said.char_indices().map(|(i, _)| i).collect();
    let cut = |n: usize| format!("{}…", said[..ends[n]].trim_end());
    let n = ends.partition_point(|i| long(&format!("{}…", said[..*i].trim_end()), style) <= most);
    cut(n.saturating_sub(1))
}

#[derive(Clone, Copy, PartialEq)]
pub enum Anchor {
    Start,
    Middle,
    End,
}

/// One line of words in a drawing: `at` is its start, middle or end, and the middle of its height.
pub fn put(said: impl Into<String>, style: TextStyle, ink: Color, at: [f32; 2], anchor: Anchor) -> El {
    let said = said.into();
    let x = match anchor {
        Anchor::Start => at[0],
        Anchor::Middle => at[0] - long(&said, style) / 2.0,
        Anchor::End => at[0] - long(&said, style),
    };
    text(said).font(style).color(ink).nowrap().absolute(x, at[1] - style.line_height / 2.0)
}

/// A block's title and subtitle, and what stands at its right.
pub fn heading(t: &Theme, head: &Head, right: Vec<El>) -> Option<El> {
    let said = |s: &String| !s.is_empty();
    if !said(&head.title) && !said(&head.subtitle) && right.is_empty() {
        return None;
    }
    let line = |s: &String, style, ink| {
        said(s).then(|| text(s.clone()).font(style).color(ink).wrap().selects(t).copy_breaks(1, 1))
    };
    let titles = col()
        .grow(1.0)
        .flex_basis(200.0)
        .min_w(0.0)
        .gap(2.0)
        .children(line(&head.title, theme::md().strong(), t.text).map(|l| l.role("heading")))
        .children(line(&head.subtitle, theme::sm(), t.quiet));
    let right = (!right.is_empty()).then(|| row().flex_wrap().gap(8.0).children(right));
    Some(row().w_full().flex_wrap().items_start().gaps(8.0, 16.0).child(titles).children(right))
}

/// Which colour is which series: a line for lines, a square for the rest. One series needs none.
pub fn legend(t: &Theme, names: &[&str], line: bool) -> Option<El> {
    let key = |(i, name): (usize, &&str)| {
        let mark = if line { el().size(12.0, 2.0) } else { el().size(9.0, 9.0) };
        row()
            .items_center()
            .gap(6.0)
            .child(mark.radius(2.0).fill(series(t, i)))
            .child(text(name.to_string()).font(theme::sm()).color(t.quiet).nowrap())
    };
    let keys = names.iter().enumerate().map(key);
    (names.len() > 1).then(|| row().w_full().flex_wrap().gaps(4.0, 16.0).children(keys))
}

/// A line of a readout. One alone without a name is only its value.
pub struct Said {
    pub name: String,
    pub value: String,
    /// Its series; none for a total.
    pub key: Option<usize>,
}

/// Where a readout stands beside what it reads: right of `x`, or left of it near the right edge.
pub fn beside(x: f32, wide: f32, top: f32) -> (f32, f32, bool) {
    if x > wide * 0.58 { (x - 12.0, top, true) } else { (x + 12.0, top, false) }
}

fn sizes(head: &str, lines: &[Said]) -> [f32; 4] {
    let value = lines.iter().map(|l| long(&l.value, theme::sm().strong().features("'tnum' 1"))).fold(0.0, f32::max);
    let name = lines.iter().map(|l| long(&l.name, theme::sm())).fold(0.0, f32::max);
    let keys = if name > 0.0 { 26.0 } else { 0.0 };
    let title = long(head, theme::sm().medium());
    let wide = ((keys + value + name).max(title).ceil() + 25.0).clamp(96.0, 280.0);
    let head = rune::text::measure(head, &[], theme::sm().medium(), Some(wide - 24.0)).1;
    [wide, 18.0 + head + 21.0 * lines.len() as f32, value.ceil(), wide - 24.0 - keys - value.ceil()]
}

pub fn tall(head: &str, lines: &[Said]) -> f32 {
    sizes(head, lines)[1]
}

/// The values under the pointer or the keyboard, over the drawing, and as a screen reader hears them. `left`: `x` is
/// its right edge.
pub fn readout(p: Pen, head: &str, lines: &[Said], bars: bool, (x, y, left): (f32, f32, bool)) -> [El; 2] {
    let t = p.t;
    let [wide, _, value, name] = sizes(head, lines);
    let strong = theme::sm().strong().features("'tnum' 1");
    let line = |l: &Said| {
        if l.name.is_empty() {
            return text(l.value.clone()).font(strong).color(t.text).nowrap();
        }
        let mark = if bars { el().size(10.0, 8.0) } else { el().size(10.0, 2.0) };
        let mark = mark.radius(2.0);
        let mark = l.key.map_or(el().w(10.0), |i| mark.fill(series(t, i)));
        row()
            .items_center()
            .gap(8.0)
            .child(mark)
            .child(row().w(value).justify_end().child(text(l.value.clone()).font(strong).color(t.text).nowrap()))
            .child(text(l.name.clone()).font(theme::sm()).color(t.quiet).truncate().max_w(name.max(20.0)))
    };
    let tip = col()
        .key(format!("{}/said", p.id))
        .w(wide)
        .px(12.0)
        .py(8.0)
        .gap(3.0)
        .radius(radius::ROW)
        .fill(t.raised)
        .child(text(head.to_string()).font(theme::sm().medium()).color(t.quiet).wrap().mb(2.0))
        .children(lines.iter().map(line));
    // The last is on top, unlike CSS: the hairline stays clear of the shadows.
    let tip = tip
        .box_shadow(theme::drop(16.0, 36.0, -12.0, t.shadow))
        .box_shadow(theme::drop(2.0, 4.0, -1.0, t.shadow))
        .box_shadow(theme::ring(t.hairline))
        .absolute(if left { x - wide } else { x }, y)
        .raise()
        .inert()
        .transition(if p.still { rune::Transition::none() } else { theme::fade() });
    // The one drawn lets the pointer through, which hides it from a screen reader too.
    let word = |l: &Said| if l.name.is_empty() { l.value.clone() } else { format!("{} {}", l.name, l.value) };
    let said: Vec<String> = [head.to_string()].into_iter().chain(lines.iter().map(word)).collect();
    [tip, el().absolute(0.0, 0.0).size(1.0, 1.0).role("status").label(said.join(", "))]
}

/// A dot that stands clear of the line under it.
pub fn dot(shape: Shape, [x, y]: [f32; 2], r: f32, ink: Color, ground: Color) -> Shape {
    let to = [x + 0.01, y];
    shape.line([x, y], to, 2.0 * r + 2.0, LineCap::Round, ground).line([x, y], to, 2.0 * r - 2.0, LineCap::Round, ink)
}

/// The triangle that says look here, `size` of 16.
pub fn warn(size: f32, ink: Color) -> El {
    let k = size / 16.0;
    let edge = Path::new().move_to([8.0 * k, 2.4 * k]).line_to([14.2 * k, 13.3 * k]).line_to([1.8 * k, 13.3 * k]).close();
    let shape = Shape::new()
        .stroke_path(&edge, 1.4 * k, LineCap::Round, ink)
        .line([8.0 * k, 6.7 * k], [8.0 * k, 9.7 * k], 1.4 * k, LineCap::Round, ink)
        .line([8.0 * k, 11.55 * k], [8.0 * k + 0.01, 11.55 * k], 1.7 * k, LineCap::Round, ink);
    el().size(size, size).shape(shape)
}
