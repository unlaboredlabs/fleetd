//! The parts time is split into, named by what was happening. The hub keeps its own categories; a part is built from
//! the kinds of step inside them, so the parts of an answer add up to exactly what its categories do.
//! Today's app's `shared/timeParts.ts` and `time/look.ts`.

use std::collections::BTreeMap;

use link::calls::time::{Cat, KindMs};
use rune::{Color, El, Shape, el};

use crate::theme::Theme;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Heading {
    Working,
    Checking,
    Waiting,
}

impl Heading {
    pub const ALL: [Heading; 3] = [Heading::Working, Heading::Checking, Heading::Waiting];

    pub fn label(self) -> &'static str {
        ["Working", "Checking", "Waiting"][self as usize]
    }
}

/// In the order a legend lists them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Part {
    Thinking,
    Commands,
    /// Reads, edits, the web and the rest, and what several tools ran at once: the hub doesn't say which those were.
    Files,
    Overhead,
    /// Older runs, of which only the start and end were recorded.
    Unsplit,
    Reviewing,
    Fixing,
    /// A review as recorded before its two halves were: which of it was the writer's can't be told.
    Review,
    Ci,
    Conflicts,
    Merge,
    You,
    Held,
    Start,
    Usage,
}

use Part::*;

/// Each kind's part; none for the ones in which nothing ran.
const KINDS: [(&str, Option<Part>); 40] = [
    ("run", Some(Overhead)),
    ("model.message", Some(Thinking)),
    ("model.first_token", Some(Thinking)),
    ("model.thinking", Some(Thinking)),
    ("model.output", Some(Thinking)),
    ("tool.bash", Some(Commands)),
    ("git", Some(Commands)),
    ("tool.read", Some(Files)),
    ("tool.edit", Some(Files)),
    ("tool.web", Some(Files)),
    ("tool.mcp", Some(Files)),
    ("tool.other", Some(Files)),
    ("tools.parallel", Some(Files)),
    ("wait.retry.api", Some(Overhead)),
    ("wait.retry.node", Some(Overhead)),
    ("compaction", Some(Overhead)),
    ("runner.other", Some(Overhead)),
    ("run.unsplit", Some(Unsplit)),
    ("change.review", Some(Review)),
    ("change.reviewing", Some(Reviewing)),
    ("change.fixing", Some(Fixing)),
    ("change.ci", Some(Ci)),
    ("ci.check", Some(Ci)),
    ("ci.queue", Some(Ci)),
    ("change.blocked", Some(Conflicts)),
    ("change.held", Some(Held)),
    ("change.queue", Some(Merge)),
    // Every change passes through this on its way in; one with a conflict goes on to `change.blocked`.
    ("change.rebase", Some(Merge)),
    ("change.merge", Some(Merge)),
    ("wait.permission", Some(You)),
    ("wait.request", Some(You)),
    ("intake.route", Some(Start)),
    ("queue.slot", Some(Start)),
    ("queue.lease", Some(Start)),
    ("queue.offline", Some(Start)),
    ("run.queued", Some(Start)),
    ("wake.debounce", Some(Start)),
    ("wait.offline", Some(Start)),
    ("run.startup", Some(Start)),
    ("queue.usage", Some(Usage)),
];

/// These hold other steps' time and none of their own.
const HOLDS: [&str; 2] = ["run", "model.message"];

/// Where a kind of a newer workspace goes until this app knows it, so that its time still counts.
fn of_cat(cat: &Cat) -> Option<Part> {
    match cat {
        Cat::Model => Some(Thinking),
        Cat::Tools => Some(Files),
        Cat::Machine | Cat::Other(_) => Some(Overhead),
        Cat::Queue => Some(Start),
        Cat::Human => Some(You),
        Cat::Pipeline => Some(Review),
        Cat::Idle => None,
    }
}

/// The part a step's time goes to; none when nothing ran.
pub fn part_of(kind: &str, cat: &Cat) -> Option<Part> {
    match kind {
        "park.usage" => Some(Usage),
        "idle" | "gap" => None,
        _ => match KINDS.iter().find(|(k, _)| *k == kind) {
            Some((_, part)) => *part,
            None => of_cat(cat),
        },
    }
}

impl Part {
    pub const ALL: [Part; 15] = [
        Thinking, Commands, Files, Overhead, Unsplit, Reviewing, Fixing, Review, Ci, Conflicts, Merge, You,
        Held, Start, Usage,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Thinking => "Thinking and writing",
            Commands => "Running commands",
            Files => "Other and parallel tools",
            Overhead => "Retries and overhead",
            Unsplit => "Not broken down",
            Reviewing => "Being reviewed",
            Fixing => "Fixing what it found",
            Review => "Review",
            Ci => "CI",
            Conflicts => "Conflicts and blocked",
            Merge => "Waiting to merge",
            You => "Waiting on you",
            Held => "Held changes",
            Start => "Waiting to start",
            Usage => "Usage limit",
        }
    }

    pub fn heading(self) -> Heading {
        match self {
            Thinking | Commands | Files | Overhead | Unsplit => Heading::Working,
            Reviewing | Fixing | Review | Ci | Conflicts | Merge => Heading::Checking,
            You | Held | Start | Usage => Heading::Waiting,
        }
    }

    /// The kinds whose steps make it up, as a press on it lists them.
    pub fn kinds(self) -> Vec<&'static str> {
        let own = KINDS
            .iter()
            .filter(|(k, p)| *p == Some(self) && !HOLDS.contains(k));
        let mut out: Vec<_> = own.map(|(k, _)| *k).collect();
        if self == Usage {
            out.push("park.usage");
        }
        out
    }

    /// What its time also holds that its name doesn't say, among the parts of its period.
    pub fn note(self, seen: impl Fn(Part) -> bool) -> Option<&'static str> {
        match self {
            Unsplit => Some("older runs, recorded only from start to end"),
            Review if seen(Reviewing) || seen(Fixing) => {
                Some("older time, includes fixing what it found")
            }
            Review => Some("includes fixing what it found"),
            _ => None,
        }
    }

    /// Whether a legend names it: a review is one part or two, whichever has time; runs not broken down only
    /// where there are any.
    pub fn in_legend(self, seen: impl Fn(Part) -> bool) -> bool {
        match self {
            Review | Unsplit => seen(self),
            Reviewing | Fixing => seen(self) || !seen(Review),
            _ => true,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Total {
    pub part: Part,
    pub ms: i64,
    pub kinds: Vec<KindMs>,
}

/// An answer's categories as parts, adding up to exactly the same time. Each category and each kind arrives rounded by
/// itself, so a category can differ from its kinds by a few ms: its largest part takes the difference.
pub fn totals<'a>(cats: impl Iterator<Item = (&'a Cat, i64, &'a [KindMs])>) -> Vec<Total> {
    let mut all: BTreeMap<Part, (i64, Vec<KindMs>)> = BTreeMap::new();
    for (cat, ms, kinds) in cats {
        let Some(rest) = of_cat(cat) else { continue };
        let mut own: BTreeMap<Part, (i64, Vec<KindMs>)> = BTreeMap::new();
        for k in kinds {
            let p = own
                .entry(part_of(&k.kind, cat).unwrap_or(rest))
                .or_default();
            p.0 += k.ms;
            p.1.push(k.clone());
        }
        if own.is_empty() {
            own.insert(rest, Default::default());
        }
        let mut off = ms - own.values().map(|p| p.0).sum::<i64>();
        let mut largest: Vec<_> = own.values_mut().collect();
        largest.sort_by_key(|p| std::cmp::Reverse(p.0));
        for p in largest {
            let take = off.max(-p.0);
            p.0 += take;
            off -= take;
        }
        for (part, (ms, kinds)) in own {
            let sum = all.entry(part).or_default();
            sum.0 += ms;
            sum.1.extend(kinds);
        }
    }
    let total = |(part, (ms, kinds))| Total { part, ms, kinds };
    all.into_iter().map(total).collect()
}

/// The parts under one heading, longest first.
#[derive(Clone, Debug, PartialEq)]
pub struct Under {
    pub heading: Heading,
    pub ms: i64,
    pub parts: Vec<Total>,
}

/// A heading with no parts is left out.
pub fn under(parts: &[Total]) -> Vec<Under> {
    let one = |heading: Heading| {
        let own = parts.iter().filter(|p| p.part.heading() == heading);
        let mut parts: Vec<Total> = own.cloned().collect();
        parts.sort_by_key(|p| std::cmp::Reverse(p.ms));
        let ms = parts.iter().map(|p| p.ms).sum();
        (!parts.is_empty()).then_some(Under { heading, ms, parts })
    };
    Heading::ALL.into_iter().filter_map(one).collect()
}

/// How a part is drawn: a heading is one hue, and its parts differ by shade and pattern.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Look {
    pub fill: Option<Color>,
    /// The fill is stripes, over `under` if it has one.
    pub striped: bool,
    pub under: Option<Color>,
    pub edge: Option<Color>,
}

/// `t` of the way from one colour to the other as a style sheet mixes them: by their written values, not by light.
fn mix(from: Color, to: Color, t: f32) -> Color {
    let written = |c: f32| match c <= 0.003_130_8 {
        true => c * 12.92,
        false => 1.055 * c.powf(1.0 / 2.4) - 0.055,
    };
    let light = |c: f32| match c <= 0.040_45 {
        true => c / 12.92,
        false => ((c + 0.055) / 1.055).powf(2.4),
    };
    let one = |a: f32, b: f32| light(written(a) + (written(b) - written(a)) * t);
    Color {
        r: one(from.r, to.r),
        g: one(from.g, to.g),
        b: one(from.b, to.b),
        a: from.a,
    }
}

pub fn look(t: &Theme, part: Part) -> Look {
    let half = |c: Color, with: Color| mix(c, with, 0.5);
    let working = t.series_1;
    let checking = mix(t.series_3, t.text, 0.15);
    let deep = half(checking, t.text);
    let waiting = t.warning;
    let solid = |c| Look {
        fill: Some(c),
        ..Look::default()
    };
    let edged = |c| Look {
        edge: Some(c),
        ..Look::default()
    };
    let striped = |c| Look {
        fill: Some(c),
        striped: true,
        edge: Some(c),
        under: None,
    };
    let pale = |c| Look {
        fill: Some(half(c, t.bg)),
        edge: Some(c),
        ..Look::default()
    };
    match part {
        Thinking => solid(working),
        Commands => solid(half(working, t.text)),
        Files => striped(working),
        Overhead => edged(working),
        Unsplit => pale(working),
        Reviewing => solid(checking),
        // Solid, its shade is too near to running commands'.
        Fixing => Look {
            under: Some(checking),
            edge: None,
            ..striped(deep)
        },
        Review => solid(deep),
        Ci => pale(checking),
        Conflicts => striped(checking),
        Merge => edged(checking),
        You => solid(waiting),
        Held => pale(waiting),
        Start => striped(waiting),
        Usage => edged(waiting),
    }
}

/// A stripe and the gap after it, across them.
const STRIPE: [f32; 2] = [1.5, 3.0];

/// Stripes from the lower left to the upper right, as far as the box goes.
fn stripes(mut shape: Shape, [x, y, w, h]: [f32; 4], c: Color) -> Shape {
    let [line, gap] = STRIPE.map(|s| s * std::f32::consts::SQRT_2);
    // The two ends of the slanted line through every point whose way right and way down add up to `d`.
    let upper = |d: f32| if d <= w { [d, 0.0] } else { [w, d - w] };
    let lower = |d: f32| if d <= h { [0.0, d] } else { [d - h, h] };
    let mut from = 0.0;
    while from < w + h {
        let to = (from + line).min(w + h);
        let within = |d: f32| from < d && d < to;
        let points = [
            Some(upper(from)),
            within(w).then_some([w, 0.0]),
            Some(upper(to)),
            Some(lower(to)),
            within(h).then_some([0.0, h]),
            Some(lower(from)),
        ];
        let points = points
            .into_iter()
            .flatten()
            .map(|[px, py]| [x + px, y + py]);
        shape = shape.fill(points.collect::<Vec<_>>(), c);
        from += line + gap;
    }
    shape
}

/// The middle of a line one pixel wide just inside a box, round its corners.
fn outline([x, y, w, h]: [f32; 4], r: f32) -> Vec<[f32; 2]> {
    let r = (r - 0.5).clamp(0.0, (w.min(h) - 1.0) / 2.0);
    let (left, top) = (x + 0.5 + r, y + 0.5 + r);
    let (right, bottom) = (x + w - 0.5 - r, y + h - 0.5 - r);
    let corners = [
        (left, top, 2),
        (right, top, 3),
        (right, bottom, 0),
        (left, bottom, 1),
    ];
    let mut points: Vec<_> = corners
        .into_iter()
        .flat_map(|(cx, cy, quarter)| {
            (0..=3).map(move |i| {
                let turn = std::f32::consts::FRAC_PI_2 * (quarter as f32 + i as f32 / 3.0);
                [cx + r * turn.cos(), cy + r * turn.sin()]
            })
        })
        .collect();
    points.push(points[0]);
    points
}

impl Look {
    /// Fainter, all of it.
    pub fn shaded(mut self, by: f32) -> Look {
        for c in [&mut self.fill, &mut self.under, &mut self.edge] {
            *c = c.map(|c| c.alpha(c.a * by));
        }
        self
    }

    /// In a box, with its corners rounded by `r`.
    pub fn draw(&self, shape: Shape, at: [f32; 4], r: f32) -> Shape {
        let [x, y, w, h] = at;
        let mut shape = shape;
        let wide = w >= 3.0;
        if let Some(under) = self.under {
            shape = shape.rounded_rect(at, r, under);
        }
        if let Some(fill) = self.fill {
            shape = match self.striped {
                true if wide && self.edge.is_some() => {
                    stripes(shape, [x + 0.5, y + 0.5, w - 1.0, h - 1.0], fill)
                }
                true if wide => stripes(shape, at, fill),
                true => shape.rect(at, fill.alpha(0.6)),
                false => shape.rounded_rect(at, r, fill),
            };
        }
        match self.edge {
            Some(edge) if wide => shape.stroke(outline(at, r), 1.0, edge),
            Some(edge) if self.fill.is_none() => shape.rect(at, edge.alpha(0.6)),
            _ => shape,
        }
    }
}

/// A part's mark: its look in a small box.
pub fn mark(t: &Theme, part: Part, w: f32, h: f32) -> El {
    let look = look(t, part);
    el().size(w, h)
        .shape(look.draw(Shape::new(), [0.0, 0.0, w, h], 2.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kind(kind: &str, ms: i64) -> KindMs {
        KindMs {
            kind: kind.into(),
            ms,
            n: 1,
        }
    }

    #[test]
    fn parts_add_up_to_their_categories() {
        let tools = [
            kind("tool.bash", 700),
            kind("git", 100),
            kind("tool.read", 199),
        ];
        let line = [kind("change.ci", 50), kind("change.new", 10)];
        let idle = [kind("idle", 9)];
        let cats = [
            (&Cat::Tools, 1000, &tools[..]),
            (&Cat::Pipeline, 60, &line[..]),
            (&Cat::Human, 5, &[][..]),
            (&Cat::Idle, 9, &idle[..]),
        ];
        let all = totals(cats.into_iter());
        let said: Vec<_> = all.iter().map(|p| (p.part, p.ms)).collect();
        assert_eq!(
            said,
            [
                (Commands, 801),
                (Files, 199),
                (Review, 10),
                (Ci, 50),
                (You, 5)
            ]
        );
        let under = under(&all);
        let said: Vec<_> = under
            .iter()
            .map(|u| (u.heading.label(), u.ms, u.parts[0].part))
            .collect();
        assert_eq!(
            said,
            [
                ("Working", 1000, Commands),
                ("Checking", 60, Ci),
                ("Waiting", 5, You)
            ]
        );
    }

    #[test]
    fn every_kind_has_the_part_todays_app_gives_it() {
        // Read from its own table, so a kind added there shows here.
        let file = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../desktop/src/shared/timeParts.ts"
        );
        let Ok(source) = std::fs::read_to_string(file) else {
            return;
        };
        let names = [
            ("thinking", Thinking),
            ("commands", Commands),
            ("files", Files),
            ("overhead", Overhead),
            ("unsplit", Unsplit),
            ("reviewing", Reviewing),
            ("fixing", Fixing),
            ("review", Review),
            ("ci", Ci),
            ("conflicts", Conflicts),
            ("merge", Merge),
            ("you", You),
            ("held", Held),
            ("start", Start),
            ("usage", Usage),
        ];
        let table = source
            .split("KIND_PART = {")
            .nth(1)
            .unwrap()
            .split("} as const")
            .next()
            .unwrap();
        let mut n = 0;
        for line in table
            .lines()
            .map(str::trim)
            .filter(|l| !l.starts_with("//"))
        {
            let Some((kind, part)) = line.trim_end_matches(',').split_once(": ") else {
                continue;
            };
            let part = names
                .iter()
                .find(|(name, _)| part.trim_matches('"') == *name)
                .map(|n| n.1);
            assert_eq!(part_of(kind.trim_matches('"'), &Cat::Idle), part, "{kind}");
            n += 1;
        }
        assert_eq!(n, KINDS.len() + 3);
        for (name, part) in names {
            assert!(
                source.contains(&format!("label: \"{}\"", part.label())),
                "{name}"
            );
        }
    }

    #[test]
    fn a_part_lists_no_step_that_holds_others() {
        assert_eq!(
            Thinking.kinds(),
            ["model.first_token", "model.thinking", "model.output"]
        );
        assert_eq!(Usage.kinds(), ["queue.usage", "park.usage"]);
        assert!(!Overhead.kinds().contains(&"run"));
    }

    #[test]
    fn a_review_is_one_part_or_two() {
        let named = |has: &[Part]| {
            Part::ALL
                .into_iter()
                .filter(|p| p.in_legend(|x| has.contains(&x)))
                .count()
        };
        assert_eq!(named(&[]), 13);
        assert_eq!(named(&[Review]), 12);
        assert_eq!(named(&[Review, Fixing]), 13);
        assert_eq!(
            Review.note(|p| p == Fixing),
            Some("older time, includes fixing what it found")
        );
        assert_eq!(Ci.note(|_| true), None);
    }

    #[test]
    fn older_runs_known_only_as_a_whole_are_a_part_of_their_own() {
        let machine = [
            kind("run.unsplit", 60),
            kind("runner.other", 20),
            kind("compaction", 10),
        ];
        let all = totals([(&Cat::Machine, 90, &machine[..])].into_iter());
        let said: Vec<_> = all.iter().map(|p| (p.part, p.ms)).collect();
        assert_eq!(said, [(Overhead, 30), (Unsplit, 60)]);
        assert!(Unsplit.in_legend(|p| p == Unsplit) && !Unsplit.in_legend(|_| false));
    }
}
