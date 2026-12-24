//! One piece of work's steps arranged for drawing: a row for the lead, each agent, each pull request with its checks
//! under it, the asks and the rest. Built once per answer, never per frame. Today's app's `time/model.ts`.
//!
//! A row's bars lie sorted by their start beside the furthest end so far, so what a view shows of it is two searches,
//! and bars narrower than a pixel merge into one per column: 15,000 steps draw a few hundred boxes a row at most.

use std::collections::{HashMap, HashSet};
use std::ops::Range;

use link::calls::time::{Coverage, GapWhy, Path, Status, Step};
use rune::LocalTime;

use super::format::{DAY, HOUR, MINUTE, day_label, dur};
use super::parts::{Part, part_of};
use super::words::{self, Names};
use crate::words::day;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Kind {
    Lead,
    Agent,
    Change,
    Check,
    Requests,
    Other,
}

impl Kind {
    /// Its place among the rows; a pull request and its checks share one.
    fn rank(self) -> u8 {
        [0, 1, 2, 2, 3, 4][self as usize]
    }
}

#[derive(Clone, Debug)]
pub struct Row {
    /// Whose it is, by the hub's own names: the lane, and the check in it.
    pub key: String,
    pub name: String,
    pub kind: Kind,
    pub role: Option<String>,
    pub ran_on: Option<String>,
    /// What its model messages measured.
    pub tokens: u64,
    pub items: Range<usize>,
    /// "Bash 41m · Read 22m": what took it longest.
    pub summary: String,
    pub ms: i64,
    /// Where the hub knows it has no steps, and why. A mark under the row, never a bar.
    pub gaps: Vec<(i64, i64, GapWhy)>,
}

/// One bar to draw. A call that ran partly beside others has one for each stretch it ran alone.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Item {
    pub step: usize,
    pub start: i64,
    pub end: i64,
    pub part: Option<Part>,
    pub path: bool,
    pub failed: bool,
}

/// A stretch of the critical path.
#[derive(Clone, Debug)]
pub struct Seg {
    pub row: Option<usize>,
    pub start: i64,
    pub end: i64,
    pub part: Option<Part>,
    pub kind: String,
    pub label: Option<String>,
    /// None where nothing ran.
    pub step: Option<usize>,
}

/// From and to, in the hub's ms.
pub type View = (f64, f64);

#[derive(Debug, Default)]
pub struct Model {
    pub steps: Vec<Step>,
    pub by_id: HashMap<u64, usize>,
    pub rows: Vec<Row>,
    /// By row, then by start.
    pub items: Vec<Item>,
    /// The furthest end of a row's items so far: they can overlap, so their ends alone aren't sorted.
    reach: Vec<i64>,
    pub start: i64,
    pub end: i64,
    pub path: Vec<Seg>,
    pub has_path: bool,
    /// The hub sent only the first part of a longer path.
    pub cut: bool,
    /// Calls that ran inside a group of them: the own time of each is an upper bound.
    pub parallel: HashSet<u64>,
    pub children: HashMap<u64, Vec<usize>>,
    /// The step whose bar shows a step: itself, or its group for a call that never ran alone. None has a bar for what
    /// holds others and for time in which nothing ran.
    pub bar_of: HashMap<u64, u64>,
    /// Long stretches in which no row has a bar or a mark: named, so that they read as a wait, not as a failure to draw.
    pub quiet: Vec<(i64, i64)>,
}

/// A stretch in which nothing ran is named from this share of the whole on, and from a minute.
const QUIET: f64 = 0.1;

type Key<'a> = (&'a str, Option<&'a str>);

fn key(s: &Step) -> Key<'_> {
    let check = s.extra.as_ref().and_then(|e| e.check.as_deref());
    (&s.lane, check.filter(|_| s.kind == "ci.check"))
}

fn kind(s: &Step, names: &Names) -> Kind {
    if s.kind == "ci.check" {
        return Kind::Check;
    }
    match s.lane.split(':').next() {
        Some("change") => Kind::Change,
        Some("requests") => Kind::Requests,
        _ if s.thread.as_ref().is_some_and(|t| names.leads.contains(t)) => Kind::Lead,
        Some("thread") => Kind::Agent,
        _ => Kind::Other,
    }
}

/// Where a call ran beside none of its lane's groups. The groups never overlap each other, so their ends are sorted.
fn alone(groups: &[(i64, i64)], start: i64, end: i64) -> Vec<(i64, i64)> {
    let mut out = Vec::new();
    let mut from = start;
    let first = groups.partition_point(|g| g.1 <= start);
    for &(a, b) in groups[first..].iter().take_while(|g| g.0 < end) {
        if a > from {
            out.push((from, a));
        }
        from = from.max(b);
    }
    if from < end {
        out.push((from, end));
    }
    out
}

struct Group {
    first: i64,
    kind: Kind,
    items: Vec<Item>,
}

impl Model {
    /// `now` is what a step still going runs to.
    pub fn new(
        steps: Vec<Step>,
        path: Option<&Path>,
        coverage: Option<&Coverage>,
        names: &Names,
        now: i64,
    ) -> Model {
        let by_id: HashMap<u64, usize> = steps.iter().enumerate().map(|(i, s)| (s.id, i)).collect();
        let end_of = |s: &Step| s.end.unwrap_or(now).max(s.start);
        let mut children: HashMap<u64, Vec<usize>> = HashMap::new();
        let mut parallel = HashSet::new();
        let mut together: HashMap<Key, Vec<(i64, i64)>> = HashMap::new();
        for (i, s) in steps.iter().enumerate() {
            if s.kind == "tools.parallel" {
                let group = (s.start, end_of(s));
                together.entry(key(s)).or_default().push(group);
            }
            let Some(parent) = s.parent else { continue };
            children.entry(parent).or_default().push(i);
            let of = by_id.get(&parent).map(|p| steps[*p].kind.as_str());
            if of == Some("tools.parallel") {
                parallel.insert(s.id);
            }
        }
        for groups in together.values_mut() {
            groups.sort_unstable();
        }
        let links = path.map_or(&[][..], |p| &p.links);
        let on_path: HashSet<u64> = links.iter().filter_map(|l| l.step).collect();

        // What is lost, by lane: the machine's own gaps and those the hub knows of.
        let mut gaps: HashMap<&str, Vec<(i64, i64, GapWhy)>> = HashMap::new();
        for s in steps.iter().filter(|s| s.kind == "gap") {
            let gap = (s.start, end_of(s), GapWhy::Dropped);
            gaps.entry(&s.lane).or_default().push(gap);
        }
        for g in coverage.map_or(&[][..], |c| &c.gaps) {
            if let Some(lane) = &g.lane {
                let gap = (g.from, g.to, g.why.clone());
                gaps.entry(lane).or_default().push(gap);
            }
        }

        // Only what holds no others is drawn, and a group in place of the calls in it.
        let mut bar_of = HashMap::new();
        let mut tokens: HashMap<Key, u64> = HashMap::new();
        let mut groups: HashMap<Key, Group> = HashMap::new();
        for (i, s) in steps.iter().enumerate() {
            let message = s.kind == "model.message";
            let out = s.extra.as_ref().and_then(|e| e.out_tokens);
            if let Some(n) = out.filter(|_| message) {
                *tokens.entry(key(s)).or_default() += n;
            }
            if matches!(s.kind.as_str(), "run" | "idle" | "gap")
                || (message && children.contains_key(&s.id))
            {
                continue;
            }
            let end = end_of(s);
            let spans = match s.parent.filter(|_| !message && parallel.contains(&s.id)) {
                None => {
                    bar_of.insert(s.id, s.id);
                    vec![(s.start, end)]
                }
                Some(group) => {
                    let beside = together.get(&key(s)).map_or(&[][..], |g| g);
                    let own = alone(beside, s.start, end);
                    bar_of.insert(s.id, if own.is_empty() { group } else { s.id });
                    own
                }
            };
            if spans.is_empty() {
                continue;
            }
            let group = groups.entry(key(s)).or_insert_with(|| Group {
                first: s.start,
                kind: kind(s, names),
                items: Vec::new(),
            });
            for (start, end) in spans {
                group.first = group.first.min(start);
                group.items.push(Item {
                    step: i,
                    start,
                    end,
                    part: part_of(&s.kind, &s.cat),
                    path: on_path.contains(&s.id),
                    failed: s.status == Status::Failed,
                });
            }
        }

        // The lead, the agents by when they began, each pull request with its checks, the asks and the rest.
        let mut sorted: Vec<(Key, Group)> = groups.into_iter().collect();
        sorted.sort_by(|((la, ca), a), ((lb, cb), b)| {
            let of = |lane, g: &Group| match g.kind {
                Kind::Change | Kind::Check | Kind::Requests => lane,
                _ => "",
            };
            (a.kind.rank().cmp(&b.kind.rank()))
                .then_with(|| of(*la, a).cmp(of(*lb, b)))
                .then_with(|| (a.kind == Kind::Check).cmp(&(b.kind == Kind::Check)))
                .then_with(|| a.first.cmp(&b.first))
                .then_with(|| (la, ca).cmp(&(lb, cb)))
        });

        let mut items: Vec<Item> = Vec::new();
        let mut reach: Vec<i64> = Vec::new();
        let mut rows: Vec<Row> = Vec::new();
        let mut row_of: HashMap<Key, usize> = HashMap::new();
        for (key, mut g) in sorted {
            g.items.sort_by_key(|i| (i.start, i.end));
            let from = items.len();
            let mut furthest = i64::MIN;
            let mut counted = HashSet::new();
            let mut by_word: HashMap<String, i64> = HashMap::new();
            let mut ms = 0;
            for item in &g.items {
                furthest = furthest.max(item.end);
                reach.push(furthest);
                let s = &steps[item.step];
                // The hub's own time is the whole step's: it counts once, however many bars it has.
                let own = match s.own {
                    Some(own) if counted.insert(item.step) => own,
                    Some(_) => 0,
                    None => item.end - item.start,
                };
                ms += own;
                let word = match item.part {
                    Some(Part::Thinking) => "thinking and writing".into(),
                    _ => words::kind(&s.kind),
                };
                *by_word.entry(word).or_default() += own;
            }
            let mut by_word: Vec<_> = by_word.into_iter().collect();
            by_word.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            let most = by_word.iter().take(2);
            let most: Vec<_> = most
                .map(|(word, ms)| format!("{word} {}", dur(*ms)))
                .collect();
            let first = &steps[g.items[0].step];
            let agent = first.thread.as_ref().and_then(|t| names.agents.get(t));
            let (name, role) = match g.kind {
                Kind::Lead => ("lead".into(), Some("lead".into())),
                Kind::Agent => (names.lane(first), agent.map(|a| a.role.clone())),
                Kind::Check => (key.1.unwrap_or("check").into(), None),
                _ => (names.lane(first), None),
            };
            // A pull request's own row says what is missing of it, not each of its checks.
            let gaps = match g.kind {
                Kind::Check => Vec::new(),
                _ => gaps.remove(key.0).unwrap_or_default(),
            };
            items.append(&mut g.items);
            row_of.insert(key, rows.len());
            rows.push(Row {
                key: key
                    .1
                    .map_or(key.0.into(), |check| format!("{}#{check}", key.0)),
                name,
                kind: g.kind,
                role,
                ran_on: agent.and_then(|a| a.ran_on()).map(str::to_string),
                tokens: tokens.get(&key).copied().unwrap_or(0),
                items: from..items.len(),
                summary: most.join(" · "),
                ms,
                gaps,
            });
        }
        // An agent the hub knows of and has no steps of still has its row, or the work would look like it had fewer.
        let mut lost: Vec<_> = gaps.into_iter().collect();
        lost.sort_by_key(|(lane, _)| *lane);
        for (lane, gaps) in lost {
            let thread = lane.strip_prefix("thread:").and_then(|l| l.split_once('/'));
            let agent = thread.and_then(|(_, t)| names.agents.get(t));
            rows.push(Row {
                key: lane.into(),
                name: agent.map_or("an agent with no timeline".into(), |a| a.name.clone()),
                kind: Kind::Other,
                role: agent.map(|a| a.role.clone()),
                ran_on: agent.and_then(|a| a.ran_on()).map(str::to_string),
                tokens: 0,
                items: items.len()..items.len(),
                summary: String::new(),
                ms: 0,
                gaps,
            });
        }
        // Those with the same name are told apart by their order: agents already stand in the order they began.
        let mut same: HashMap<String, Vec<usize>> = HashMap::new();
        for (i, r) in rows.iter().enumerate() {
            if matches!(r.kind, Kind::Agent | Kind::Other) {
                same.entry(r.name.clone()).or_default().push(i);
            }
        }
        for at in same.into_values().filter(|at| at.len() > 1) {
            for (n, i) in at.into_iter().enumerate() {
                rows[i].name = format!("{} · {}", rows[i].name, words::ordinal(n + 1));
            }
        }

        let segs = links.iter().map(|l| {
            let step = l.step.and_then(|id| by_id.get(&id)).copied();
            Seg {
                row: step.and_then(|i| row_of.get(&key(&steps[i]))).copied(),
                start: l.start,
                end: l.end,
                part: part_of(&l.kind, &l.cat),
                kind: l.kind.clone(),
                label: l.label.clone(),
                step,
            }
        });
        let segs = segs.collect();
        let (start, end) = match path {
            Some(p) => (p.start, p.end),
            None => {
                let start = items.iter().map(|i| i.start).min();
                let end = items.iter().map(|i| i.end).max();
                (start.unwrap_or(now), end.unwrap_or(now))
            }
        };
        let end = end.max(start + 1);
        let mut out = Model {
            by_id,
            rows,
            items,
            reach,
            start,
            end,
            path: segs,
            has_path: path.is_some(),
            cut: path.is_some_and(|p| p.cut),
            parallel,
            children,
            bar_of,
            quiet: Vec::new(),
            steps: Vec::new(),
        };
        out.quiet = out.quiet();
        out.steps = steps;
        out
    }

    fn quiet(&self) -> Vec<(i64, i64)> {
        if self.items.is_empty() {
            return Vec::new();
        }
        let least = (((self.end - self.start) as f64 * QUIET) as i64).max(MINUTE);
        let gaps = self.rows.iter().flat_map(|r| &r.gaps);
        let mut covered: Vec<(i64, i64)> = self.items.iter().map(|i| (i.start, i.end)).collect();
        covered.extend(gaps.map(|g| (g.0, g.1)));
        covered.push((self.end, self.end));
        covered.sort_unstable();
        let mut out = Vec::new();
        let mut to = self.start;
        for (a, b) in covered {
            let a = a.min(self.end);
            if a - to >= least {
                out.push((to, a));
            }
            to = to.max(b);
        }
        out
    }

    /// The bars that show these steps, by their steps' ids. A call that only ran beside others counts to its group; it
    /// lights the group only when it was named itself (`own` off).
    pub fn bars_for(&self, ids: impl IntoIterator<Item = u64>, own: bool) -> HashSet<u64> {
        let bar = |id: u64| {
            let bar = *self.bar_of.get(&id)?;
            (bar == id || !own).then_some(bar)
        };
        ids.into_iter().filter_map(bar).collect()
    }

    /// All of a row, to zoom to.
    pub fn row_range(&self, row: usize) -> Option<View> {
        let items = &self.rows.get(row)?.items;
        let last = items.clone().next_back()?;
        let (a, b) = (self.items[items.start].start, self.reach[last]);
        Some((a as f64, b.max(a + 1000) as f64))
    }

    /// All of the work across `width` points: ten seconds at the least, in the middle, clear of both edges.
    pub fn whole(&self, width: f32) -> View {
        let span = ((self.end - self.start) as f64).max(10_000.0);
        let a = ((self.start + self.end) as f64 - span) / 2.0;
        let width = f64::from(width);
        let pad = match width > 4.0 * EDGE {
            true => span * EDGE / (width - 2.0 * EDGE),
            false => 0.0,
        };
        (a - pad, a + span + pad)
    }

    /// A row's bars in a view across `width` points. Those at least a point wide have one each; narrower ones merge by
    /// column into one, coloured by the part with the most time in it.
    pub fn bars(&self, row: usize, view: View, width: f32, lit: Option<&HashSet<u64>>) -> Vec<Bar> {
        let Some(range) = self.rows.get(row).map(|r| r.items.clone()) else {
            return Vec::new();
        };
        let (v0, v1) = view;
        if v1 <= v0 || width <= 0.0 {
            return Vec::new();
        }
        let k = f64::from(width) / (v1 - v0);
        // What came before the first ended before the view: nothing hides behind it, as the reach only grows.
        let lo = range.start + self.reach[range.clone()].partition_point(|r| *r as f64 <= v0);
        let hi = range.start + self.items[range].partition_point(|i| (i.start as f64) < v1);
        let mut out: Vec<Bar> = Vec::new();
        let mut open: Option<(Bar, i32, [i64; PARTS])> = None;
        let flush = |open: &mut Option<(Bar, i32, [i64; PARTS])>, out: &mut Vec<Bar>| {
            if let Some((mut bar, _, ms)) = open.take() {
                if bar.n > 1 {
                    bar.part = most(&ms).0;
                }
                out.push(bar);
            }
        };
        for i in lo..hi.max(lo) {
            let item = self.items[i];
            if item.end as f64 <= v0 {
                continue;
            }
            let x0 = ((item.start as f64).max(v0) - v0) * k;
            let x1 = ((item.end as f64).min(v1) - v0) * k;
            let mut one = Bar {
                x0: x0 as f32,
                x1: x1 as f32,
                part: item.part,
                first: i,
                n: 1,
                start: item.start,
                end: item.end,
                path: item.path,
                failed: item.failed,
                lit: lit.is_some_and(|lit| lit.contains(&self.steps[item.step].id)),
            };
            if x1 - x0 >= 1.0 {
                flush(&mut open, &mut out);
                out.push(one);
                continue;
            }
            let column = x0.floor() as i32;
            let own = item.end - item.start;
            match &mut open {
                Some((bar, at, ms)) if *at == column => {
                    ms[code(item.part)] += own;
                    bar.n += 1;
                    bar.end = bar.end.max(item.end);
                    bar.path |= one.path;
                    bar.failed |= one.failed;
                    bar.lit |= one.lit;
                }
                _ => {
                    flush(&mut open, &mut out);
                    (one.x0, one.x1) = (column as f32, column as f32 + 1.0);
                    let mut ms = [0; PARTS];
                    ms[code(item.part)] = own;
                    open = Some((one, column, ms));
                }
            }
        }
        flush(&mut open, &mut out);
        out
    }

    /// The time in a merged bar, and the percentage its part has of it.
    pub fn shares(&self, bar: &Bar) -> (i64, i64) {
        let mut ms = [0; PARTS];
        for item in &self.items[bar.first..bar.first + bar.n] {
            ms[code(item.part)] += item.end - item.start;
        }
        let total: i64 = ms.iter().sum();
        (total, ms[code(bar.part)] * 100 / total.max(1))
    }
}

/// Points kept clear at either end, so that the first bar doesn't touch the names nor the last the page's edge.
const EDGE: f64 = 12.0;

/// The parts, and the time in which nothing ran.
const PARTS: usize = Part::ALL.len() + 1;

fn code(part: Option<Part>) -> usize {
    part.map_or(PARTS - 1, |p| p as usize)
}

fn most(ms: &[i64; PARTS]) -> (Option<Part>, i64) {
    let mut best = 0;
    for (i, v) in ms.iter().enumerate() {
        if *v > ms[best] {
            best = i;
        }
    }
    (Part::ALL.get(best).copied(), ms[best])
}

/// One drawn bar: an item, or the `n` that share a column at this zoom.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Bar {
    pub x0: f32,
    pub x1: f32,
    pub part: Option<Part>,
    /// Its first item.
    pub first: usize,
    pub n: usize,
    pub start: i64,
    pub end: i64,
    pub path: bool,
    pub failed: bool,
    pub lit: bool,
}

/// The bar at `x`, give or take two points for the thin ones. Of several the nearest, and of those the shortest: it is
/// the innermost, drawn on top.
pub fn hit(bars: &[Bar], x: f32) -> Option<&Bar> {
    let off = |b: &Bar| (b.x0 - x).max(x - b.x1).max(0.0);
    let near = bars.iter().filter(|b| off(b) <= 2.0);
    near.min_by(|a, b| {
        off(a)
            .total_cmp(&off(b))
            .then((a.end - a.start).cmp(&(b.end - b.start)))
    })
}

/// A bar with some room round it, to zoom to.
pub fn padded(a: i64, b: i64) -> View {
    let d = ((b - a) / 4).max(2000);
    ((a - d) as f64, (b + d) as f64)
}

const SECOND: i64 = 1000;
const STEPS: [i64; 20] = [
    SECOND,
    2 * SECOND,
    5 * SECOND,
    10 * SECOND,
    30 * SECOND,
    MINUTE,
    2 * MINUTE,
    5 * MINUTE,
    10 * MINUTE,
    15 * MINUTE,
    30 * MINUTE,
    HOUR,
    2 * HOUR,
    3 * HOUR,
    6 * HOUR,
    12 * HOUR,
    DAY,
    2 * DAY,
    7 * DAY,
    14 * DAY,
];

/// Round moments in a view, at most `most` of them: round on the person's own clock, also where it changes.
fn ticks((v0, v1): View, most: usize) -> Vec<i64> {
    let span = (v1 - v0).max(1.0);
    let most = most as f64;
    let fits = STEPS.iter().find(|s| span / **s as f64 <= most);
    let days = || (span / most / DAY as f64).ceil() as i64 * DAY;
    let step = fits.copied().unwrap_or_else(days);
    let offset = |at: i64| i64::from(LocalTime::at(at).offset) * 1000;
    let from = v0.ceil() as i64;
    let first = offset(from);
    let mut out: Vec<i64> = Vec::new();
    let mut local = (from + first).div_euclid(step) * step;
    loop {
        let at = local - offset(local - first);
        if at as f64 >= v1 {
            return out;
        }
        if at >= from && out.last().is_none_or(|last| at > *last) {
            out.push(at);
        }
        local += step;
    }
}

/// "15:04:05".
pub fn clock(at: i64) -> String {
    let t = LocalTime::at(at);
    format!("{:02}:{:02}:{:02}", t.hour, t.minute, t.second)
}

#[derive(Clone, Debug, PartialEq)]
pub struct Tick {
    pub x: f32,
    /// None where it would run past the end: the line stays, and no label is cut.
    pub label: Option<String>,
}

/// The axis of a view across `width` points.
pub fn axis(view: View, width: f32) -> Vec<Tick> {
    let (v0, v1) = view;
    let span = v1 - v0;
    let one = |at: i64| {
        let x = ((at as f64 - v0) / span) as f32 * width;
        let t = LocalTime::at(at);
        let label = if span >= HOUR as f64 && (t.hour, t.minute, t.second) == (0, 0, 0) {
            day_label(day(at))
        } else if span < (10 * MINUTE) as f64 {
            clock(at)
        } else {
            format!("{:02}:{:02}", t.hour, t.minute)
        };
        let room = label.len() as f32 * 7.0 + 4.0;
        Tick {
            x,
            label: (x + room <= width).then_some(label),
        }
    };
    let most = ((width / 96.0) as usize).max(2);
    ticks(view, most).into_iter().map(one).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use link::calls::time::{Cat, Extra, Gap, Link};
    use link::json::Json;
    use link::wire::Wire;

    fn step(id: u64, kind: &str, start: i64, end: i64) -> Step {
        let cat = match kind.split('.').next() {
            Some("model") => Cat::Model,
            Some("change" | "ci") => Cat::Pipeline,
            _ => Cat::Tools,
        };
        Step {
            id,
            parent: None,
            kind: kind.into(),
            cat,
            lane: "thread:devbox/t".into(),
            start,
            end: Some(end),
            own: None,
            status: Status::Ok,
            label: None,
            exit: None,
            bytes: None,
            item: None,
            thread: Some("t".into()),
            machine: None,
            order: None,
            extra: None,
        }
    }

    fn within(parent: u64, own: i64, mut s: Step) -> Step {
        (s.parent, s.own) = (Some(parent), Some(own));
        s
    }

    fn of(lane: &str, mut s: Step) -> Step {
        (s.lane, s.thread) = (lane.into(), None);
        s
    }

    fn checks(check: &str, mut s: Step) -> Step {
        let extra = format!(r#"{{"check":"{check}"}}"#);
        s.extra = Json::parse_str(&extra).and_then(Extra::wire).map(Box::new);
        s
    }

    fn model(steps: Vec<Step>) -> Model {
        Model::new(steps, None, None, &Names::default(), 100_000)
    }

    fn drawn(m: &Model, part: Part) -> Vec<(u64, i64, i64)> {
        let of = m.items.iter().filter(|i| i.part == Some(part));
        of.map(|i| (m.steps[i.step].id, i.start, i.end)).collect()
    }

    #[test]
    fn a_call_is_drawn_only_where_it_ran_alone() {
        let group = |mut s: Step, own| {
            s.own = Some(own);
            s
        };
        let m = model(vec![
            within(3, 30_000, step(1, "tool.bash", 0, 60_000)),
            within(3, 0, step(2, "tool.bash", 0, 30_000)),
            group(step(3, "tools.parallel", 0, 30_000), 30_000),
        ]);
        assert_eq!(drawn(&m, Part::Commands), [(1, 30_000, 60_000)]);
        assert_eq!(drawn(&m, Part::Files), [(3, 0, 30_000)]);
        assert_eq!(m.rows[0].ms, 60_000);
        assert_eq!(m.bars_for([2], false), HashSet::from([3]));
        assert_eq!(m.bars_for([1, 2], true), HashSet::from([1]));

        // One that outlasts two groups runs alone before, between and after them, and its own time counts once.
        let m = model(vec![
            within(5, 30_000, step(1, "tool.bash", 0, 50_000)),
            within(3, 0, step(2, "tool.read", 10_000, 20_000)),
            group(step(3, "tools.parallel", 10_000, 20_000), 10_000),
            within(5, 0, step(4, "tool.read", 30_000, 40_000)),
            group(step(5, "tools.parallel", 30_000, 40_000), 10_000),
        ]);
        assert_eq!(
            drawn(&m, Part::Commands),
            [(1, 0, 10_000), (1, 20_000, 30_000), (1, 40_000, 50_000)]
        );
        assert_eq!(m.rows[0].ms, 50_000);
    }

    #[test]
    fn rows_stand_in_the_order_the_work_went() {
        let mut names = Names::default();
        names.leads.insert("l".into());
        names.changes.insert("c1".into(), 7);
        let lead = Step {
            thread: Some("l".into()),
            lane: "thread:devbox/l".into(),
            ..step(1, "tool.bash", 500, 900)
        };
        let second = Step {
            thread: Some("u".into()),
            lane: "thread:devbox/u".into(),
            ..step(2, "tool.bash", 300, 400)
        };
        let lost = Coverage {
            capped: false,
            since: None,
            gaps: vec![Gap {
                why: GapWhy::NoSteps,
                from: 0,
                to: 100,
                count: None,
                lane: Some("thread:devbox/gone".into()),
                machine: None,
            }],
        };
        let steps = vec![
            of("requests:W1", step(3, "wait.request", 0, 10)),
            checks("lint", of("change:c1", step(4, "ci.check", 60, 70))),
            of("change:c1", step(5, "change.review", 80, 90)),
            step(6, "tool.read", 200, 250),
            second,
            lead,
        ];
        let m = Model::new(steps, None, Some(&lost), &names, 1000);
        let said: Vec<_> = m.rows.iter().map(|r| (r.name.as_str(), r.kind)).collect();
        assert_eq!(
            said,
            [
                ("lead", Kind::Lead),
                ("an agent · 1st", Kind::Agent),
                ("an agent · 2nd", Kind::Agent),
                ("PR #7", Kind::Change),
                ("lint", Kind::Check),
                ("requests", Kind::Requests),
                ("an agent with no timeline", Kind::Other),
            ]
        );
        assert_eq!(m.rows[6].gaps.len(), 1);
        assert_eq!((m.start, m.end), (0, 900));
    }

    #[test]
    fn narrow_bars_merge_by_column() {
        // Four of 1 ms within the first point, then one of a second.
        let mut steps: Vec<Step> = (0..4)
            .map(|i| step(i, "tool.read", i as i64 * 2, i as i64 * 2 + 1))
            .collect();
        steps[3] = step(3, "tool.bash", 5, 9);
        steps[3].status = Status::Failed;
        steps.push(step(9, "tool.bash", 1000, 2000));
        let m = model(steps);
        let bars = m.bars(0, (0.0, 10_000.0), 100.0, Some(&HashSet::from([9])));
        assert_eq!(bars.len(), 2);
        assert_eq!((bars[0].n, bars[0].part), (4, Some(Part::Commands)));
        assert!(bars[0].failed && !bars[0].lit && bars[1].lit);
        assert_eq!((bars[1].x0, bars[1].x1), (10.0, 20.0));
        assert_eq!(m.shares(&bars[0]), (7, 57));
        assert_eq!(hit(&bars, 2.5).map(|b| b.n), Some(4));
        assert_eq!(hit(&bars, 5.0), None);
        // What ended before the view is left out, and what reaches into it is cut at its edge.
        let bars = m.bars(0, (1500.0, 2500.0), 100.0, None);
        assert_eq!(bars.len(), 1);
        assert_eq!((bars[0].x0, bars[0].x1), (0.0, 50.0));
    }

    #[test]
    fn a_long_step_reaches_into_a_view_past_short_ones() {
        let m = model(vec![
            step(1, "tool.bash", 0, 50_000),
            step(2, "wait.permission", 100, 200),
            step(3, "wait.permission", 300, 400),
        ]);
        let bars = m.bars(0, (20_000.0, 30_000.0), 100.0, None);
        assert_eq!(bars.len(), 1);
        assert_eq!((bars[0].x0, bars[0].x1), (0.0, 100.0));
        // The innermost of two is the one under the pointer.
        let bars = m.bars(0, (0.0, 1000.0), 1000.0, None);
        assert_eq!(
            hit(&bars, 150.0).map(|b| m.steps[m.items[b.first].step].id),
            Some(2)
        );
    }

    #[test]
    fn the_whole_is_clear_of_its_edges_and_never_too_short() {
        let m = model(vec![step(1, "tool.bash", 50_000, 50_400)]);
        let (a, b) = m.whole(1024.0);
        assert!((b - a - 10_000.0 * 1024.0 / 1000.0).abs() < 0.01);
        assert!((a + b - 100_400.0).abs() < 0.01);
        assert_eq!(padded(0, 1000), (-2000.0, 3000.0));
    }

    #[test]
    fn what_nothing_ran_in_is_named() {
        let m = model(vec![
            step(1, "tool.bash", 0, 100_000),
            step(2, "tool.bash", 400_000, 1_000_000),
        ]);
        assert_eq!(m.quiet, [(100_000, 400_000)]);
        assert!(model(Vec::new()).quiet.is_empty());
    }

    #[test]
    fn the_path_says_whose_step_it_is_at() {
        let link = |step, start, end| Link {
            cat: Cat::Tools,
            kind: "tool.bash".into(),
            label: None,
            step,
            start,
            end,
        };
        let path = Path {
            start: 0,
            end: 100,
            nothing: 0,
            off: 0,
            links: vec![link(Some(1), 0, 60), link(None, 60, 100)],
            cut: true,
            totals: Vec::new(),
        };
        let steps = vec![step(1, "tool.bash", 0, 60), step(2, "tool.bash", 0, 90)];
        let m = Model::new(steps, Some(&path), None, &Names::default(), 100);
        assert!(m.has_path && m.cut);
        assert_eq!((m.path[0].row, m.path[0].step), (Some(0), Some(0)));
        assert_eq!(m.path[1].step, None);
        let on: Vec<_> = m.items.iter().map(|i| i.path).collect();
        assert_eq!(on, [true, false]);
    }

    #[test]
    fn ticks_are_round_and_whole() {
        let at = super::super::format::local(20_000, 9 * HOUR + 7 * MINUTE);
        let view = (at as f64, (at + HOUR) as f64);
        let all = axis(view, 700.0);
        let labels: Vec<_> = all.iter().filter_map(|t| t.label.as_deref()).collect();
        assert_eq!(
            labels,
            ["09:10", "09:20", "09:30", "09:40", "09:50", "10:00"]
        );
        // One at the very end keeps its line and leaves its label.
        let all = axis((at as f64, (at + 4 * MINUTE) as f64), 200.0);
        assert_eq!(all[0].label.as_deref(), Some("09:08:00"));
        assert_eq!(all.last().unwrap().label, None);
        let night = super::super::format::local(20_000, 0);
        let all = axis(
            ((night - 6 * HOUR) as f64, (night + 6 * HOUR) as f64),
            500.0,
        );
        assert!(
            all.iter().any(|t| t.label.as_deref() == Some("Oct 4")),
            "{all:?}"
        );
    }
}
