//! A diagram's layout from its nodes and edges alone, the same as today's (its shared/reportBlocks/diagramLayout.ts):
//! small, layered (after Sugiyama), and always the same picture for the same diagram and sizes. Each group is a band
//! of its own, stacked in the groups' order; inside a band nodes take ranks along the flow by the longest path to
//! them, and those of one rank are ordered to cross fewer edges. An edge between bands keeps its rank where it can, so
//! a hand-off runs straight down. Cycles are broken for ranking only.

use super::spec::Diagram;

type P = [f32; 2];

/// What the caller measured, and which way the flow runs.
pub struct Sizes {
    /// Left to right; else top to bottom.
    pub right: bool,
    /// Each node's box: its words and padding.
    pub nodes: Vec<P>,
    /// Each edge's label; none without one.
    pub labels: Vec<Option<P>>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl Rect {
    fn center(&self) -> P {
        [self.x + self.w / 2.0, self.y + self.h / 2.0]
    }
    fn end(&self) -> P {
        [self.x + self.w, self.y + self.h]
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Line {
    /// Straight, or around corners.
    Through(Vec<P>),
    /// From, its two handles, to.
    Curve([P; 4]),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Drawn {
    /// It ends where the arrowhead starts.
    pub line: Line,
    /// Its tip is on the target's edge.
    pub arrow: [P; 3],
    /// The label's box.
    pub label: Option<Rect>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Layout {
    pub size: P,
    pub nodes: Vec<Rect>,
    pub edges: Vec<Drawn>,
    /// Each group's band, and where its label starts above it.
    pub groups: Vec<(Rect, f32)>,
}

const ARROW: f32 = 7.0;
const WING: f32 = 4.0;
/// Between boxes of one rank.
const APART: f32 = 16.0;
const BAND_GAP: f32 = 32.0;
const BAND_LABEL: f32 = 24.0;
/// Between the boxes a detour passes and its lane.
const LANE: f32 = 20.0;

/// The edges as ranking reads them: one that would close a cycle with those before it is turned around, as the flow is
/// usually written first and its feedback after.
fn acyclic(n: usize, edges: &[(usize, usize)]) -> Vec<(usize, usize)> {
    let mut to = vec![Vec::new(); n];
    let reaches = |to: &[Vec<usize>], from: usize, goal: usize| {
        let mut seen = vec![false; n];
        let mut stack = vec![from];
        while let Some(u) = stack.pop() {
            if u == goal {
                return true;
            }
            if !std::mem::replace(&mut seen[u], true) {
                stack.extend(&to[u]);
            }
        }
        false
    };
    let turn = |&(u, v): &(usize, usize)| {
        let pair = if reaches(&to, v, u) { (v, u) } else { (u, v) };
        to[pair.0].push(pair.1);
        pair
    };
    edges.iter().map(turn).collect()
}

fn ranks(n: usize, dag: &[(usize, usize)], band: &[usize]) -> Vec<usize> {
    let step = |u: usize, v: usize| i32::from(band[u] == band[v]);
    let mut waits = vec![0; n];
    let mut to = vec![Vec::new(); n];
    for (u, v) in dag {
        waits[*v] += 1;
        to[*u].push(*v);
    }
    let mut order: Vec<usize> = (0..n).filter(|u| waits[*u] == 0).collect();
    let mut at = 0;
    while let Some(&u) = order.get(at) {
        at += 1;
        for v in &to[u] {
            waits[*v] -= 1;
            if waits[*v] == 0 {
                order.push(*v);
            }
        }
    }
    let mut rank = vec![0i32; n];
    for u in &order {
        for v in &to[*u] {
            rank[*v] = rank[*v].max(rank[*u] + step(*u, *v));
        }
    }
    // A node sits just before its nearest successor, not as far back as it may: a source joins the flow where it feeds
    // it, and a hand-off to another band lines up with what it hands to.
    for u in order.iter().rev() {
        if let Some(near) = to[*u].iter().map(|v| rank[*v] - step(*u, *v)).min() {
            rank[*u] = rank[*u].max(near);
        }
    }
    let least = rank.iter().copied().min().unwrap_or(0);
    rank.into_iter().map(|r| (r - least) as usize).collect()
}

/// The nodes of each band and rank, `cells[band][rank]`, ordered by the middle of their neighbours, sweep after sweep.
fn cells(rank: &[usize], band: &[usize], bands: usize, dag: &[(usize, usize)]) -> Vec<Vec<Vec<usize>>> {
    let n = rank.len();
    let ranks = rank.iter().max().map_or(0, |r| r + 1);
    let mut cells = vec![vec![Vec::new(); ranks]; bands];
    let mut near = vec![Vec::new(); n];
    let mut pos = vec![0usize; n];
    for u in 0..n {
        let cell: &mut Vec<usize> = &mut cells[band[u]][rank[u]];
        pos[u] = cell.len();
        cell.push(u);
    }
    for (u, v) in dag.iter().filter(|(u, v)| band[*u] == band[*v]) {
        near[*u].push(*v);
        near[*v].push(*u);
    }
    for sweep in 0..8 {
        let down = sweep % 2 == 0;
        for step in 0..ranks {
            let r = if down { step } else { ranks - 1 - step };
            for cell in cells.iter_mut().map(|b| &mut b[r]).filter(|c| c.len() > 1) {
                let middle = |(i, u): (usize, &usize)| {
                    let from = near[*u].iter().filter(|v| if down { rank[**v] < r } else { rank[**v] > r });
                    let (sum, n) = from.fold((0, 0), |(sum, n), v| (sum + pos[*v], n + 1));
                    (if n == 0 { i as f32 } else { sum as f32 / n as f32 }, *u)
                };
                let mut keyed: Vec<_> = cell.iter().enumerate().map(middle).collect();
                keyed.sort_by(|a, b| a.0.total_cmp(&b.0));
                *cell = keyed.into_iter().map(|(_, u)| u).collect();
                for (i, u) in cell.iter().enumerate() {
                    pos[*u] = i;
                }
            }
        }
    }
    cells
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Side {
    Left,
    Right,
    Top,
    Bottom,
}

impl Side {
    /// Outward.
    fn dir(self) -> P {
        match self {
            Side::Left => [-1.0, 0.0],
            Side::Right => [1.0, 0.0],
            Side::Top => [0.0, -1.0],
            Side::Bottom => [0.0, 1.0],
        }
    }
    /// Left or right.
    fn flat(self) -> bool {
        matches!(self, Side::Left | Side::Right)
    }
    /// A point on that side of a box, `off` its middle.
    fn on(self, b: &Rect, off: f32) -> P {
        let ([x, y], [right, foot]) = (b.center(), b.end());
        match self {
            Side::Left => [b.x, y + off],
            Side::Right => [right, y + off],
            Side::Top => [x + off, b.y],
            Side::Bottom => [x + off, foot],
        }
    }
}

/// From a port to where the arrowhead at `tip` starts.
fn curve(p0: P, s0: Side, tip: P, s1: Side) -> [P; 4] {
    let (d0, d1) = (s0.dir(), s1.dir());
    let p3 = [tip[0] + d1[0] * ARROW, tip[1] + d1[1] * ARROW];
    let far = if s0.flat() { p3[0] - p0[0] } else { p3[1] - p0[1] };
    let span = 24f32.max(far.abs() * 0.5).max(if s0 == s1 { 36.0 } else { 0.0 });
    let by = |p: P, d: P| [p[0] + d[0] * span, p[1] + d[1] * span];
    [p0, by(p0, d0), by(p3, d1), p3]
}

/// Whether a curve passes through a box, a little inside its border.
fn hits(c: &[P; 4], b: &Rect) -> bool {
    let [right, foot] = b.end();
    (1..32).any(|k| {
        let t = k as f32 / 32.0;
        let m = 1.0 - t;
        let on = |i: usize| {
            m * m * m * c[0][i] + 3.0 * m * m * t * c[1][i] + 3.0 * m * t * t * c[2][i] + t * t * t * c[3][i]
        };
        let (x, y) = (on(0), on(1));
        x > b.x + 2.0 && x < right - 2.0 && y > b.y + 2.0 && y < foot - 2.0
    })
}

/// The same for a level or upright line.
fn crosses(p: P, q: P, b: &Rect) -> bool {
    let [right, foot] = b.end();
    p[0].max(q[0]) > b.x + 2.0
        && p[0].min(q[0]) < right - 2.0
        && p[1].max(q[1]) > b.y + 2.0
        && p[1].min(q[1]) < foot - 2.0
}

/// An edge whose curve would cut through another box runs around them instead, in a lane past the far side of the
/// boxes it passes: a box a line passes through reads as a step it doesn't take. Each end reaches the lane straight
/// from its box's far side when no box is in the way, else through the gap beside its rank, where none sits.
struct Detour {
    edge: usize,
    lane: f32,
    /// The last band it touches.
    low: usize,
    out: bool,
    into: bool,
    gap_out: f32,
    gap_in: f32,
}

/// Detours that share a lane or a gap run side by side, 8 px apart, so none hides another.
#[derive(Default)]
struct Slots(Vec<(i32, usize)>);

impl Slots {
    fn next(&mut self, at: f32) -> f32 {
        // As JavaScript rounds.
        let at = (at + 0.5).floor() as i32;
        if let Some((_, taken)) = self.0.iter_mut().find(|(a, _)| *a == at) {
            *taken += 1;
            return (*taken - 1).min(2) as f32 * 8.0;
        }
        self.0.push((at, 1));
        0.0
    }
}

struct Made<'a> {
    right: bool,
    rank_gap: f32,
    pairs: &'a [(usize, usize)],
    labels: &'a [Option<P>],
    boxes: Vec<Rect>,
    detours: Vec<Detour>,
    sides: Vec<(Side, Side)>,
    /// Each edge's two ports, off the middle of their sides.
    ports: Vec<[f32; 2]>,
}

pub fn lay(d: &Diagram, sizes: &Sizes) -> Layout {
    let right = sizes.right;
    let n = d.nodes.len();
    let pairs: Vec<_> = d.edges.iter().map(|e| (e.from, e.to)).collect();
    // The groups, and nodes without one in a band of their own: first if the first node has none.
    let loose = d.nodes.iter().any(|n| n.group.is_none());
    let first = loose && d.nodes[0].group.is_none();
    let bands = d.groups.len() + usize::from(loose);
    let group_of = |b: usize| if first { b.checked_sub(1) } else { Some(b).filter(|b| *b < d.groups.len()) };
    let band: Vec<usize> = d
        .nodes
        .iter()
        .map(|n| match n.group {
            Some(g) => g + usize::from(first),
            None if first => 0,
            None => bands - 1,
        })
        .collect();
    let dag = acyclic(n, &pairs);
    let rank = ranks(n, &dag, &band);
    let cells = cells(&rank, &band, bands, &dag);
    let ranks = cells.first().map_or(0, Vec::len);

    // One height for all; one width for each rank going right, one for all going down.
    let h = sizes.nodes.iter().fold(0f32, |m, s| m.max(s[1]));
    let all = sizes.nodes.iter().fold(0f32, |m, s| m.max(s[0]));
    let mut wide = vec![0f32; ranks];
    for (r, s) in rank.iter().zip(&sizes.nodes) {
        wide[*r] = wide[*r].max(s[0]);
    }

    // Between ranks, room for the labels of the edges that cross; between bands, for one beside a hand-off.
    let rank_gap = if right { 48.0 } else { 40.0 };
    let mut gaps: Vec<f32> = vec![rank_gap; ranks];
    let mut between = BAND_GAP;
    for ((u, v), label) in pairs.iter().zip(&sizes.labels) {
        let (a, b) = (rank[*u].min(rank[*v]), rank[*u].max(rank[*v]));
        if band[*u] != band[*v] {
            between = between.max(label.map_or(0.0, |l| l[1]) + 16.0);
        } else if let Some(l) = label.filter(|_| b == a + 1) {
            gaps[a] = gaps[a].max(if right { l[0] + 28.0 } else { l[1] + 20.0 });
        }
    }

    let mut boxes = vec![Rect { h, ..Rect::default() }; n];
    let mut groups: Vec<(Rect, f32)> = Vec::new();
    // Where each band starts, its label included, and which band a group is.
    let mut starts = Vec::new();
    let mut group_band = Vec::new();
    let mut y = 0f32;
    let mut width = 0f32;
    let stack = |k: usize| k as f32 * h + k.saturating_sub(1) as f32 * APART;
    if right {
        let mut xs = Vec::with_capacity(ranks);
        for r in 0..ranks {
            xs.push(width);
            width += wide[r] + if r + 1 < ranks { gaps[r] } else { 0.0 };
        }
        for (b, cells) in cells.iter().enumerate() {
            let label = y;
            starts.push(y);
            if group_of(b).is_some() {
                y += BAND_LABEL;
            }
            let tall = cells.iter().map(|c| stack(c.len())).fold(0f32, f32::max);
            for (r, cell) in cells.iter().enumerate() {
                for (i, u) in cell.iter().enumerate() {
                    boxes[*u] = Rect { x: xs[r], y: y + i as f32 * (h + APART), w: wide[r], h };
                }
            }
            // Each cell is centred on its neighbours, so that chains run straight.
            for (r, cell) in cells.iter().enumerate() {
                let (mut sum, mut count) = (0f32, 0f32);
                for u in cell {
                    let near = pairs.iter().filter_map(|(p, q)| match u {
                        u if u == p => Some(*q),
                        u if u == q => Some(*p),
                        _ => None,
                    });
                    for v in near.filter(|v| band[*v] == b && rank[*v] != r) {
                        sum += boxes[v].y + h / 2.0;
                        count += 1.0;
                    }
                }
                if count == 0.0 {
                    continue;
                }
                let long = stack(cell.len());
                let from = (sum / count - long / 2.0).max(y).min(y + tall - long);
                for (i, u) in cell.iter().enumerate() {
                    boxes[*u].y = from + i as f32 * (h + APART);
                }
            }
            if group_of(b).is_some() {
                groups.push((Rect { x: 0.0, y, w: width, h: tall }, label));
                group_band.push(b);
            }
            y += tall + if b + 1 < bands { between } else { 0.0 };
        }
    } else {
        let long = |k: usize| k as f32 * all + k.saturating_sub(1) as f32 * APART;
        width = cells.iter().flatten().map(|c| long(c.len())).fold(0f32, f32::max);
        for (b, cells) in cells.iter().enumerate() {
            let label = y;
            starts.push(y);
            if group_of(b).is_some() {
                y += BAND_LABEL;
            }
            let top = y;
            let mut gap = 0.0;
            for (r, cell) in cells.iter().enumerate().filter(|(_, c)| !c.is_empty()) {
                y += gap;
                gap = gaps[r];
                for (i, u) in cell.iter().enumerate() {
                    let x = (width - long(cell.len())) / 2.0 + i as f32 * (all + APART);
                    boxes[*u] = Rect { x, y, w: all, h };
                }
                y += h;
            }
            if group_of(b).is_some() {
                groups.push((Rect { x: 0.0, y: top, w: width, h: y - top }, label));
                group_band.push(b);
            }
            y += if b + 1 < bands { between } else { 0.0 };
        }
    }

    // Which sides each edge leaves and enters by, and which must run around.
    let sides_of = |a: &Rect, b: &Rect| {
        use Side::*;
        let ([a_right, a_foot], [b_right, b_foot]) = (a.end(), b.end());
        if right {
            match () {
                () if b.x >= a_right => (Right, Left),
                () if b_right <= a.x && (b.y - a.y).abs() < 1.0 => (Left, Right),
                () if b.y >= a_foot => (Bottom, Top),
                () if b_foot <= a.y => (Top, Bottom),
                () => (Bottom, Bottom),
            }
        } else {
            match () {
                () if b.y >= a_foot => (Bottom, Top),
                () if b.x >= a_right => (Right, Left),
                () if b_right <= a.x => (Left, Right),
                () => (Right, Right),
            }
        }
    };
    let mut sides = Vec::with_capacity(pairs.len());
    let mut detours = Vec::new();
    for (edge, (u, v)) in pairs.iter().enumerate() {
        let (a, b) = (boxes[*u], boxes[*v]);
        let (s0, s1) = sides_of(&a, &b);
        sides.push((s0, s1));
        let c = curve(s0.on(&a, 0.0), s0, s1.on(&b, 0.0), s1);
        let others = || boxes.iter().enumerate().filter(|(k, _)| k != u && k != v);
        if !others().any(|(_, o)| hits(&c, o)) {
            continue;
        }
        let along = |r: &Rect| if right { (r.x, r.end()[0], r.end()[1]) } else { (r.y, r.end()[1], r.end()[0]) };
        let (lo, hi) = (along(&a).0.min(along(&b).0), along(&a).1.max(along(&b).1));
        // Going right bands stack downward: the lane stays under the bands the edge joins, not under every one below.
        let (first, low) = (band[*u].min(band[*v]), band[*u].max(band[*v]));
        let passed = boxes.iter().zip(&band).filter(|(o, k)| {
            let (from, to, _) = along(o);
            from < hi && to > lo && (!right || (first..=low).contains(*k))
        });
        let lane = passed.map(|(o, _)| along(o).2).fold(f32::NEG_INFINITY, f32::max) + LANE;
        detours.push(Detour { edge, lane, low, out: false, into: false, gap_out: 0.0, gap_in: 0.0 });
    }
    // The one that starts further from the lane takes the outside, so they nest rather than cross.
    let from = |e: usize| if right { boxes[pairs[e].0].y } else { boxes[pairs[e].0].x };
    detours.sort_by(|a, b| from(b.edge).total_cmp(&from(a.edge)).then(a.edge.cmp(&b.edge)));
    let mut lanes = Slots::default();
    for t in &mut detours {
        t.lane += lanes.next(t.lane);
    }
    // A lane and its label may need more than the gap to the next band: what is below moves down.
    if right {
        for b in 0..bands.saturating_sub(1) {
            let end = |t: &Detour| t.lane + sizes.labels[t.edge].map_or(0.0, |l| 4.0 + l[1]) + 8.0;
            let need = detours.iter().filter(|t| t.low == b).map(end).fold(f32::NEG_INFINITY, f32::max);
            let more = need - starts[b + 1];
            if more <= 0.0 {
                continue;
            }
            boxes.iter_mut().zip(&band).filter(|(_, k)| **k > b).for_each(|(o, _)| o.y += more);
            for ((group, label), _) in groups.iter_mut().zip(&group_band).filter(|(_, k)| **k > b) {
                group.y += more;
                *label += more;
            }
            detours.iter_mut().filter(|t| t.low > b).for_each(|t| t.lane += more);
            starts[b + 1..].iter_mut().for_each(|s| *s += more);
            y += more;
        }
    }
    let height = y;

    let blocked = |p: P, q: P, skip: usize| boxes.iter().enumerate().any(|(k, o)| k != skip && crosses(p, q, o));
    let mut gaps_taken = Slots::default();
    for t in &mut detours {
        let (u, v) = pairs[t.edge];
        let (a, b) = (&boxes[u], &boxes[v]);
        let far = if right { Side::Bottom } else { Side::Right };
        let lane = |p: P| if right { [p[0], t.lane] } else { [t.lane, p[1]] };
        let (p, q) = (far.on(a, 0.0), far.on(b, 0.0));
        t.out = blocked(p, lane(p), u);
        t.into = blocked(lane(q), q, v);
        let (after, before) = if right { (a.end()[0], b.x) } else { (a.end()[1], b.y) };
        if t.out {
            t.gap_out = gaps_taken.next(after + rank_gap / 2.0);
        }
        if t.into {
            t.gap_in = -gaps_taken.next(before - rank_gap / 2.0);
        }
        let flow = if right { (Side::Right, Side::Left) } else { (Side::Bottom, Side::Top) };
        sides[t.edge] = (if t.out { flow.0 } else { far }, if t.into { flow.1 } else { far });
    }

    // The ports spread along each side, in the order of where they lead. A detour through a gap heads for its lane: it
    // takes the port nearest it and crosses none of its siblings.
    let mut ends: Vec<(usize, Side, usize, usize, f32)> = Vec::new();
    for (i, (u, v)) in pairs.iter().enumerate() {
        let lane = detours.iter().find(|t| t.edge == i).map(|t| t.lane);
        for (node, side, end, other) in [(*u, sides[i].0, 0, *v), (*v, sides[i].1, 1, *u)] {
            let center = boxes[other].center()[usize::from(side.flat())];
            let toward = lane.filter(|_| side.flat() == right).unwrap_or(center);
            ends.push((node, side, i, end, toward));
        }
    }
    let mut ports = vec![[0f32; 2]; pairs.len()];
    while let Some((node, side, ..)) = ends.first().copied() {
        let (mut mine, rest): (Vec<_>, Vec<_>) = ends.into_iter().partition(|e| (e.0, e.1) == (node, side));
        ends = rest;
        mine.sort_by(|a, b| a.4.total_cmp(&b.4).then(a.2.cmp(&b.2)));
        let (long, most) = if side.flat() { (boxes[node].h, 12f32) } else { (boxes[node].w, 28.0) };
        let gaps = (mine.len() - 1) as f32;
        let step = if gaps == 0.0 { 0.0 } else { most.min(long * 0.6 / gaps) };
        for (i, (_, _, edge, end, _)) in mine.into_iter().enumerate() {
            ports[edge][end] = (i as f32 - gaps / 2.0) * step;
        }
    }

    let mut made = Made { right, rank_gap, pairs: &pairs, labels: &sizes.labels, boxes, detours, sides, ports };
    // A leg, a label or an arrowhead may poke past the boxes. Past the top or the left everything moves over to make
    // room; past the other two the picture grows.
    let [mut left, mut top] = [0f32; 2];
    for i in 0..pairs.len() {
        for p in made.edge(i).1 {
            left = left.min(p[0]);
            top = top.min(p[1]);
        }
    }
    let (dx, dy) = (-left, -top);
    for r in made.boxes.iter_mut().chain(groups.iter_mut().map(|(g, _)| g)) {
        r.x += dx;
        r.y += dy;
    }
    groups.iter_mut().for_each(|(_, label)| *label += dy);
    made.detours.iter_mut().for_each(|t| t.lane += if right { dy } else { dx });
    let mut size = [width + dx, height + dy];
    let mut edges = Vec::with_capacity(pairs.len());
    for i in 0..pairs.len() {
        let (drawn, reach) = made.edge(i);
        for p in reach {
            size = [size[0].max(p[0]), size[1].max(p[1])];
        }
        edges.push(drawn);
    }
    Layout { size, nodes: made.boxes, edges, groups }
}

impl Made<'_> {
    /// An edge, and every point it reaches: its corners or handles, its arrowhead, its label's corners.
    fn edge(&self, i: usize) -> (Drawn, Vec<P>) {
        let (u, v) = self.pairs[i];
        let (s0, s1) = self.sides[i];
        let (a, b) = (&self.boxes[u], &self.boxes[v]);
        let p0 = s0.on(a, self.ports[i][0]);
        let tip = s1.on(b, self.ports[i][1]);
        let c = curve(p0, s0, tip, s1);
        let p3 = c[3];
        let near = |k: usize| (p0[k] - p3[k]).abs() < 0.5;
        let straight = (near(1) && s0.flat() && s1.flat()) || (near(0) && !s0.flat() && !s1.flat());
        let size = self.labels[i];
        let beside = |[x, y]: P| size.map(|[w, h]| Rect { x: x - w / 2.0, y: y - h / 2.0, w, h });
        let [w, h] = size.unwrap_or_default();
        let (line, label) = if let Some(t) = self.detours.iter().find(|t| t.edge == i) {
            let (line, from, to) = self.around(t, p0, p3);
            // Under the lane going right, beside it going down.
            let mid = |k: usize| (from[k] + to[k]) / 2.0;
            let at = if self.right { [mid(0), t.lane + 4.0 + h / 2.0] } else { [t.lane + 8.0 + w / 2.0, mid(1)] };
            (Line::Through(line), beside(at))
        } else {
            let mid = |k: usize| match straight {
                true => (p0[k] + p3[k]) / 2.0,
                false => (p0[k] + 3.0 * c[1][k] + 3.0 * c[2][k] + p3[k]) / 8.0,
            };
            let at = if !s0.flat() && !s1.flat() {
                [mid(0) + 8.0 + w / 2.0, mid(1)]
            } else if s0.flat() && s1.flat() && straight {
                [mid(0), mid(1) - 4.0 - h / 2.0]
            } else {
                [mid(0), mid(1)]
            };
            (if straight { Line::Through(vec![p0, p3]) } else { Line::Curve(c) }, beside(at))
        };
        // The arrowhead points into the target.
        let [ax, ay] = s1.dir().map(|d| -d);
        let back = [tip[0] - ax * ARROW, tip[1] - ay * ARROW];
        let arrow = [tip, [back[0] - ay * WING, back[1] + ax * WING], [back[0] + ay * WING, back[1] - ax * WING]];
        let mut reach = match &line {
            Line::Through(points) => points.clone(),
            Line::Curve(c) => c.to_vec(),
        };
        reach.extend(arrow);
        reach.extend(label.iter().flat_map(|l| [[l.x, l.y], l.end()]));
        (Drawn { line, arrow, label }, reach)
    }

    /// A detour's corners: out of the source (through the gap past its rank when it must), along the lane, and in; and
    /// the two ends of its lane.
    fn around(&self, t: &Detour, p0: P, p3: P) -> (Vec<P>, P, P) {
        let (u, v) = self.pairs[t.edge];
        let (a, b) = (&self.boxes[u], &self.boxes[v]);
        // As if going right, then turned.
        let turn = |[x, y]: P| if self.right { [x, y] } else { [y, x] };
        let (q0, q3) = (turn(p0), turn(p3));
        let after = turn(a.end())[0] + self.rank_gap / 2.0 + t.gap_out;
        let before = turn([b.x, b.y])[0] - self.rank_gap / 2.0 + t.gap_in;
        let from = [if t.out { after } else { q0[0] }, t.lane];
        let to = [if t.into { before } else { q3[0] }, t.lane];
        let mut line = vec![q0];
        line.extend(t.out.then_some([after, q0[1]]));
        line.extend([from, to]);
        line.extend(t.into.then_some([before, q3[1]]));
        line.push(q3);
        (line.into_iter().map(turn).collect(), turn(from), turn(to))
    }
}

#[cfg(test)]
mod tests {
    use super::super::spec::{Body, Kind, read};
    use super::*;

    fn case(line: &str) {
        let [way, source, want] = line.split('@').collect::<Vec<_>>()[..] else { panic!("{line}") };
        let Body::Diagram(d) = read(Kind::Diagram, source).unwrap().body else { panic!() };
        let node = |id: &str| [96.0 + id.len() as f32 * 20.0, if id.len() > 1 { 52.0 } else { 38.0 }];
        let label = |l: &str| (!l.is_empty()).then_some([l.len() as f32 * 7.0 + 8.0, 16.0]);
        let sizes = Sizes {
            right: way == "right",
            nodes: d.nodes.iter().map(|n| node(&n.label)).collect(),
            labels: d.edges.iter().map(|e| label(&e.label)).collect(),
        };
        let l = lay(&d, &sizes);
        let mut got = vec![l.size.to_vec()];
        got.extend(l.nodes.iter().map(|r| vec![r.x, r.y, r.w, r.h]));
        got.extend(l.groups.iter().map(|(r, label)| vec![r.x, r.y, r.w, r.h, *label]));
        got.extend(l.edges.iter().map(|e| {
            let points = match &e.line {
                Line::Through(p) => p.clone(),
                Line::Curve(c) => c.to_vec(),
            };
            let all = points.into_iter().chain([e.arrow[0]]).chain(e.label.map(|l| l.center()));
            all.flatten().collect()
        }));
        let want: Vec<Vec<f32>> =
            want.split(' ').map(|p| p.split(',').map(|n| n.parse().unwrap()).collect()).collect();
        let same = |(a, b): (&Vec<f32>, &Vec<f32>)| {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| (a - b).abs() < 0.11)
        };
        assert!(got.len() == want.len() && got.iter().zip(&want).all(same), "{source}\n{got:?}\n{want:?}");
    }

    /// Way, diagram and what today's layoutDiagram makes of it: the size, the nodes, the groups, then each edge's
    /// points, the tip of its arrow and the middle of its label.
    const TODAY: &[&str] = &[
        r#"right@{"groups":["g0","g1"],"nodes":["a",{"id":"b","group":"g0"},{"id":"c","group":"g1"},"dd"],"edges":[{"from":"b","to":"dd","label":"wordwordword"},{"from":"dd","to":"c","label":"wordwordword"},{"from":"a","to":"dd","label":"wordwordword"}]}@404,308 0,0,116,52 236,108,136,52 236,216,136,52 236,0,136,52 0,108,372,52,84 0,216,372,52,192 304,108,304,59,304,52,358,83.5 372,26,396,26,396,288,304,288,304,275,304,268,350,300 116,26,229,26,236,26,172.5,14"#,
        r#"right@{"groups":["g0","g2","g1"],"nodes":[{"id":"a","group":"g0"},"bb",{"id":"cc","group":"g2"},{"id":"dd","group":"g1"},{"id":"e","group":"g0"},{"id":"f","group":"g0"},{"id":"g","group":"g0"},"h"],"edges":[{"from":"e","to":"a","label":"wordword"},{"from":"f","to":"h","label":"word"}]}@344,620 228,24,116,52 0,460,136,52 0,268,136,52 0,376,136,52 0,24,136,52 0,92,136,52 0,160,136,52 0,528,136,52 0,24,344,188,0 0,268,344,52,244 0,376,344,52,352 136,50,221,50,228,50,178.5,38 136,118,160,118,160,600,68,600,68,587,68,580,114,612"#,
        r#"down@{"groups":["g1","g2"],"nodes":["aa",{"id":"bb","group":"g1"},{"id":"cc","group":"g2"},{"id":"d","group":"g2"}],"edges":[{"from":"cc","to":"aa","label":"word"},{"from":"bb","to":"cc"}]}@352,288 76,0,136,52 76,108,136,52 0,216,136,52 152,216,136,52 0,108,288,52,84 0,216,288,52,192 68,268,68,288,308,288,308,26,219,26,212,26,334,157 144,160,144,184.5,68,184.5,68,209,68,216"#,
        r#"down@{"groups":["g1","g0"],"nodes":["aa",{"id":"b","group":"g1"},"c",{"id":"d","group":"g1"},{"id":"ee","group":"g1"},{"id":"f","group":"g0"},"gg"],"edges":[{"from":"b","to":"gg","label":"wordwordword"},{"from":"aa","to":"ee"}]}@560,268 0,0,136,52 0,108,136,52 152,0,136,52 152,108,136,52 304,108,136,52 152,216,136,52 304,0,136,52 0,108,440,52,84 0,216,440,52,192 68,160,68,180,460,180,460,26,447,26,440,26,514,103 68,52,68,76.5,372,76.5,372,101,372,108"#,
    ];

    #[test]
    fn a_diagram_lies_as_in_todays_app() {
        TODAY.iter().for_each(|line| case(line));
    }
}
