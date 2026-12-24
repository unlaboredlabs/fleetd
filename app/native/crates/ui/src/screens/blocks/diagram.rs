//! Boxes and the arrows between them, laid out by themselves: left to right if that fits, else down.

use rune::{El, LineCap, Path, Shape, TextStyle, col, el};

use super::layout::{self, Layout, Line, Sizes};
use super::pen::{self, Anchor, Pen, long, put};
use super::spec::{Diagram, Head, Node};

const PAD: f32 = 14.0;

const fn title(k: f32) -> TextStyle {
    TextStyle::new(13.0 * k, 600.0).lh(18.0 * k)
}

const fn sub(k: f32) -> TextStyle {
    TextStyle::new(12.0 * k, 400.0).lh(16.0 * k)
}

fn laid(d: &Diagram, wide: f32) -> Layout {
    let size = |n: &Node| {
        let words = long(&n.label, title(1.0)).max(long(&n.sub, sub(1.0)));
        [(words + 2.0 * PAD).clamp(96.0, 240.0).ceil(), if n.sub.is_empty() { 38.0 } else { 52.0 }]
    };
    let nodes: Vec<_> = d.nodes.iter().map(size).collect();
    let label = |s: &String| (!s.is_empty()).then(|| [long(s, sub(1.0)).ceil() + 8.0, 16.0]);
    let labels: Vec<_> = d.edges.iter().map(|e| label(&e.label)).collect();
    let across = layout::lay(d, &Sizes { right: true, nodes: nodes.clone(), labels: labels.clone() });
    if across.size[0] <= wide {
        return across;
    }
    let down = layout::lay(d, &Sizes { right: false, nodes, labels });
    if down.size[0] < across.size[0] { down } else { across }
}

fn spoken(d: &Diagram, head: &Head) -> String {
    let link = |e: &super::spec::Edge| {
        let label = if e.label.is_empty() { String::new() } else { format!(" ({})", e.label) };
        format!("{} to {}{label}", d.nodes[e.from].label, d.nodes[e.to].label)
    };
    let nodes: Vec<&str> = d.nodes.iter().map(|n| n.label.as_str()).collect();
    let links: Vec<String> = d.edges.iter().map(link).collect();
    let title = if head.title.is_empty() { "Diagram" } else { &head.title };
    let links = if links.is_empty() { String::new() } else { format!(" {}.", links.join("; ")) };
    format!("{title}: {}.{links}", nodes.join(", "))
}

pub fn draw(p: Pen, head: &Head, d: &Diagram) -> El {
    let t = p.t;
    let lay = laid(d, p.wide);
    let k = (p.wide / (lay.size[0] + 4.0)).min(1.0);
    let at = |[x, y]: [f32; 2]| [(x + 2.0) * k, (y + 2.0) * k];
    let mut shape = Shape::new();
    let mut words = Vec::new();
    for (g, (band, y)) in d.groups.iter().zip(&lay.groups) {
        let style = TextStyle::new(11.0 * k, 600.0).lh(14.0 * k).tracking(0.66 * k);
        words.push(put(g.1.to_uppercase(), style, t.quiet, at([band.x, y + 8.0]), Anchor::Start));
    }
    let edge = t.quiet.alpha(0.7);
    for e in &lay.edges {
        let path = match &e.line {
            Line::Through(points) => through(&points.iter().map(|q| at(*q)).collect::<Vec<_>>(), 10.0 * k),
            Line::Curve(q) => Path::new().move_to(at(q[0])).cubic_to(at(q[1]), at(q[2]), at(q[3])),
        };
        shape = shape.stroke_path(&path, 1.25 * k, LineCap::Butt, edge);
        let [a, b, c] = e.arrow.map(at);
        shape = shape.fill_path(&Path::new().move_to(a).line_to(b).line_to(c).close(), t.quiet.alpha(0.85));
    }
    for (e, drawn) in d.edges.iter().zip(&lay.edges) {
        if let Some(r) = drawn.label {
            let [x, y] = at([r.x + r.w / 2.0, r.y + r.h / 2.0]);
            let (w, h) = (long(&e.label, sub(k)) + 4.0 * k, 13.0 * k);
            shape = shape.rounded_rect([x - w / 2.0, y - h / 2.0, w, h], 3.0 * k, t.panel);
            words.push(put(e.label.clone(), sub(k), t.quiet, [x, y], Anchor::Middle));
        }
    }
    for (n, r) in d.nodes.iter().zip(&lay.nodes) {
        let [x, y] = at([r.x, r.y]);
        let (fill, line, ink) = match n.hot {
            true => (t.series_1.alpha(0.09), 1.5, t.series_1),
            false => (rune::Color::TRANSPARENT, 1.0, t.border),
        };
        let node = |fill| el().absolute(x, y).size(r.w * k, r.h * k).radius(10.0 * k).fill(fill);
        words.push(node(t.raised));
        words.push(node(fill).border(line * k, ink));
        let room = (r.w - 2.0 * PAD + 8.0) * k;
        let mid = x + r.w * k / 2.0;
        let line = |said: &str, style, ink, at: f32| {
            put(pen::fit(said, room, style), style, ink, [mid, y + at * k], Anchor::Middle)
        };
        let up = if n.sub.is_empty() { r.h / 2.0 } else { 16.5 };
        words.push(line(&n.label, title(k), t.text, up));
        if !n.sub.is_empty() {
            words.push(line(&n.sub, sub(k), t.quiet, 33.8));
        }
    }
    let drawing = el()
        .size((lay.size[0] + 4.0) * k, (lay.size[1] + 4.0) * k)
        .role("img")
        .label(spoken(d, head))
        .shape(shape)
        .children(words);
    col().w_full().gap(12.0).children(pen::heading(t, head, vec![])).child(drawing)
}

/// A line through the points, its corners round.
fn through(points: &[[f32; 2]], round: f32) -> Path {
    let mut path = Path::new().move_to(points[0]);
    for w in points.windows(3) {
        let [a, b, c] = [w[0], w[1], w[2]];
        let near = |to: [f32; 2]| {
            let (dx, dy) = (to[0] - b[0], to[1] - b[1]);
            let far = dx.hypot(dy).max(f32::MIN_POSITIVE);
            let k = round.min(far / 2.0) / far;
            [b[0] + dx * k, b[1] + dy * k]
        };
        path = path.line_to(near(a)).quad_to(b, near(c));
    }
    path.line_to(points[points.len() - 1])
}
