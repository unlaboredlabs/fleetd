use rune::{Color, El, Span, TextStyle, col, rich, row, text};

use super::Selects;
use crate::theme::{self, Theme, radius};

/// The space beside inline code. Not a thin one: the app's own type has none, so a box would stand there until the
/// system's fonts are read. No line ends at it, so code stays with the comma after it, and one that begins a line has its
/// ground at the line's edge.
pub const AIR: &str = "\u{a0}";

/// Words with `code` between backticks in them, set as inline code; an unpaired backtick stays as written.
pub fn said(t: &Theme, words: &str, style: TextStyle, color: Color) -> El {
    let (mut out, mut spans, mut airs) =
        (String::with_capacity(words.len()), Vec::new(), Vec::new());
    let mut rest = words;
    while let Some(a) = rest.find('`') {
        let Some(len) = rest[a + 1..].find('`') else {
            break;
        };
        // The code's ground is wider than its letters: a space keeps it off its neighbours.
        out.push_str(&rest[..a]);
        if a > 0 {
            airs.push(out.len());
            out.push_str(AIR);
        }
        let from = out.len();
        out.push_str(&rest[a + 1..a + 1 + len]);
        spans.push(inline(t, from, out.len(), style.size));
        rest = &rest[a + len + 2..];
        if !rest.is_empty() {
            airs.push(out.len());
            out.push_str(AIR);
        }
    }
    out.push_str(rest);
    let el = rich(out, spans)
        .font(style)
        .color(color)
        .span_radius(radius::XS);
    airs.into_iter()
        .fold(el, |el, at| el.uncopied(at..at + AIR.len()))
}

/// Bytes `from..to` as inline code beside text of `size`.
pub fn inline(t: &Theme, from: usize, to: usize, size: f32) -> Span {
    Span::new(from, to)
        .mono()
        .size(size * 0.92)
        .bg(t.selected, 3.0)
}

/// A block of code or output: its own words over it ("bash"), and lines that scroll sideways and copy whole.
pub fn block(t: &Theme, key: &str, head: Option<&str>, code: &str) -> El {
    let el = col()
        .key(key.to_string())
        .w_full()
        .radius(radius::MD)
        .fill(t.inset)
        .border(1.0, t.hairline);
    let el = match head {
        Some(head) => el.child(
            row()
                .items_center()
                .h(28.0)
                .px(12.0)
                .child(text(head.to_string()).font(theme::xs()).color(t.quiet)),
        ),
        None => el,
    };
    el.child(
        row()
            .key(format!("{key}-lines"))
            .px(12.0)
            .pt(if head.is_some() { 0.0 } else { 8.0 })
            .pb(8.0)
            .scroll_x()
            .child(
                text(code.to_string())
                    .font(theme::sm().mono())
                    .color(t.text)
                    .nowrap()
                    .selects(t),
            ),
    )
}
