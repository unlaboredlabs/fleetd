//! What passed, failed or needs a look, in two columns where there is room, and how many of each.

use rune::{Color, El, LineCap, Shape, col, el, row, text};

use super::pen::{self, Pen};
use super::spec::{Check, Head, Status};
use crate::kit::Selects;
use crate::theme::{self, Theme, Weight};

fn word(s: Status) -> &'static str {
    match s {
        Status::Pass => "Passed",
        Status::Fail => "Failed",
        Status::Warn => "Warning",
    }
}

fn icon(t: &Theme, s: Status, size: f32) -> El {
    let k = size / 16.0;
    let cross = |ink: Color, lines: [[f32; 4]; 2]| {
        let line = |s: Shape, [a, b, c, d]: [f32; 4]| s.line([a * k, b * k], [c * k, d * k], 1.7 * k, LineCap::Round, ink);
        el().size(size, size).shape(lines.into_iter().fold(Shape::new(), line))
    };
    match s {
        Status::Pass => {
            let tick = [[3.2, 8.4], [6.5, 11.6], [12.8, 4.6]].map(|[x, y]| [x * k, y * k]);
            el().size(size, size).shape(Shape::new().stroke(tick.to_vec(), 1.7 * k, t.success))
        }
        Status::Fail => cross(t.danger, [[4.2, 4.2, 11.8, 11.8], [11.8, 4.2, 4.2, 11.8]]),
        Status::Warn => pen::warn(size, t.warning),
    }
}

pub fn draw(p: Pen, head: &Head, items: &[Check]) -> El {
    let t = p.t;
    let count = |s: Status| items.iter().filter(|c| c.status == s).count();
    let kinds: Vec<Status> = [Status::Pass, Status::Fail, Status::Warn].into_iter().filter(|s| count(*s) > 0).collect();
    let counts = (kinds.len() > 1 || !head.title.is_empty()).then(|| {
        row().items_center().gap(12.0).children(kinds.iter().map(|s| {
            let said = text(count(*s).to_string()).font(theme::sm().medium().features("'tnum' 1")).color(t.quiet);
            let label = format!("{} {}", count(*s), word(*s).to_lowercase());
            row().items_center().gap(4.0).role("text").label(label).child(icon(t, *s, 14.0)).child(said)
        }))
    });
    let one = |c: &Check| {
        let words = |s: &String, style, ink| text(s.clone()).font(style).color(ink).wrap().selects(t).copy_breaks(1, 1);
        let note = (!c.note.is_empty()).then(|| words(&c.note, theme::sm(), t.quiet));
        let said = col().grow(1.0).min_w(0.0).child(words(&c.label, theme::md(), t.text)).children(note);
        let mark = icon(t, c.status, 16.0).mt(2.0).role("img").label(word(c.status));
        row().role("listitem").py(5.0).gap(8.0).items_start().child(mark).child(said)
    };
    let two = p.wide >= 2.0 * 240.0 + 24.0 && items.len() > 1;
    let half = if two { items.len().div_ceil(2) } else { items.len().max(1) };
    let lists = items.chunks(half).map(|c| col().w(0.0).grow(1.0).children(c.iter().map(one)));
    let lists = row().role("list").w_full().gap(24.0).items_start().children(lists);
    col().w_full().gap(12.0).children(pen::heading(t, head, counts.into_iter().collect())).child(lists)
}
