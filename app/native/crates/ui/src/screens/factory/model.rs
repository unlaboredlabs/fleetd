//! Factory's figures laid out: names in their fixed order, days folded into columns, the list's order and its copy.
//! Every number is the workspace's; nothing here knows a window or a colour.

use std::cmp::Ordering;
use std::fmt::Write as _;

use link::calls::factory::{
    Basis, Covered, Day, Merge, Pipeline, Route, SentBack, Skip, Source, Stages,
};

use crate::screens::time::format::{day_label, parse_day, start_of, year};
use crate::words;

/// The routes, bottom up in every chart: a list's name, a legend's, and the short one beside the plot.
pub const ROUTES: [(&str, &str); 4] = [
    ("Through fleetd", "Through fleetd"),
    ("Made by fleetd, merged by you", "Merged by you"),
    ("Merged outside fleetd", "Outside fleetd"),
    ("Pushed straight", "Pushed straight"),
];

/// Its place among `ROUTES`; none for one a newer workspace sends.
pub fn route(r: &Route) -> Option<usize> {
    match r {
        Route::Train => Some(0),
        Route::ByHand => Some(1),
        Route::Outside => Some(2),
        Route::Direct => Some(3),
        Route::Other(_) => None,
    }
}

/// Where the person's minutes went, bottom up.
pub const SOURCES: [&str; 5] = [
    "Chat and approvals",
    "Reviews",
    "The app",
    "Your sessions",
    "Other",
];
/// Reviews are a floor for each act: a host keeps when one was sent, not how long it took.
pub const ESTIMATED: usize = 1;

fn source(s: &Source) -> usize {
    match s {
        Source::Chat => 0,
        Source::Reviews => 1,
        Source::App => 2,
        Source::Sessions => 3,
        Source::Other(_) => 4,
    }
}

/// The train's stages in the order a change goes through them, and what each holds.
pub const STAGES: [(&str, &str); 5] = [
    (
        "Review & revisions",
        "review, and the fixes its findings asked for",
    ),
    (
        "Blocked for fixes",
        "back with the agent that wrote it, for a conflict or failed CI",
    ),
    (
        "Queue & rebases",
        "waiting for the merge train, and updates to the latest changes",
    ),
    ("Checks", "the merge train's CI runs, failed ones too"),
    ("Merge", "the merge itself"),
];

pub fn by_stage(s: &Stages) -> [i64; 5] {
    [s.review, s.back, s.queue, s.ci, s.merge]
}

/// "2 bot PRs not counted".
pub fn skipped(why: &Skip, n: u32) -> String {
    let (one, more) = match why {
        Skip::Bot => ("bot PR", "bot PRs"),
        Skip::OtherBase => ("PR into another branch", "PRs into other branches"),
        Skip::MergeBack => ("merge-back", "merge-backs"),
        Skip::Other(_) => ("other merge", "other merges"),
    };
    format!("{n} {} not counted", if n == 1 { one } else { more })
}

/// A day, or seven of them, as one column of every chart.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Column {
    /// Its first and last day.
    pub from: i64,
    pub to: i64,
    pub days: usize,
    pub label: String,
    pub merged: [u32; 4],
    pub skipped: Vec<(Skip, u32)>,
    /// ms and acts, by source.
    pub human: [(i64, u32); 5],
    pub pipeline: Option<Pipeline>,
}

impl Column {
    pub fn total(&self) -> u32 {
        self.merged.iter().sum()
    }
    pub fn minutes(&self) -> i64 {
        self.human.iter().map(|(ms, _)| ms).sum()
    }
    /// A stage's average for each change; none when the train merged nothing.
    pub fn stage(&self, i: usize) -> Option<f64> {
        let p = self.pipeline.as_ref().filter(|p| p.n > 0)?;
        Some(by_stage(&p.stages)[i] as f64 / f64::from(p.n))
    }
    pub fn holds(&self, day: i64) -> bool {
        (self.from..=self.to).contains(&day)
    }
}

/// Past this many days a column is a week.
const WEEKLY_OVER: usize = 31;

pub fn weekly(days: usize) -> bool {
    days > WEEKLY_OVER
}

/// One column a day, or one for every seven from the first.
pub fn columns(days: &[Day], weekly: bool) -> Vec<Column> {
    let days: Vec<(i64, &Day)> = days
        .iter()
        .filter_map(|d| Some((parse_day(&d.day)?, d)))
        .collect();
    let across =
        matches!((days.first(), days.last()), (Some(a), Some(b)) if year(a.0) != year(b.0));
    let name = |day: i64| match across {
        true => format!("{}, {}", day_label(day), year(day)),
        false => day_label(day),
    };
    days.chunks(if weekly { 7 } else { 1 })
        .map(|chunk| {
            let (from, to) = (chunk[0].0, chunk[chunk.len() - 1].0);
            let label = match chunk.len() {
                1 => name(from),
                _ => format!("{} to {}", name(from), name(to)),
            };
            let mut c = Column {
                from,
                to,
                days: chunk.len(),
                label,
                ..Column::default()
            };
            for (_, d) in chunk {
                let m = &d.merged;
                for (sum, n) in c
                    .merged
                    .iter_mut()
                    .zip([m.train, m.by_hand, m.outside, m.direct])
                {
                    *sum += n;
                }
                for s in &d.not_counted {
                    match c.skipped.iter_mut().find(|(why, _)| *why == s.why) {
                        Some((_, n)) => *n += s.n,
                        None => c.skipped.push((s.why.clone(), s.n)),
                    }
                }
                for h in &d.human {
                    let sum = &mut c.human[source(&h.source)];
                    *sum = (sum.0 + h.ms, sum.1 + h.touches);
                }
                if let Some(p) = &d.pipeline {
                    c.pipeline = Some(both(c.pipeline.take(), p));
                }
            }
            c
        })
        .collect()
}

pub fn both(a: Option<Pipeline>, b: &Pipeline) -> Pipeline {
    let Some(a) = a else { return b.clone() };
    let (s, t) = (&a.stages, &b.stages);
    Pipeline {
        n: a.n + b.n,
        stages: Stages {
            review: s.review + t.review,
            back: s.back + t.back,
            queue: s.queue + t.queue,
            ci: s.ci + t.ci,
            merge: s.merge + t.merge,
        },
        sent_back: SentBack {
            conflicts: a.sent_back.conflicts + b.sent_back.conflicts,
            red: a.sent_back.red + b.sent_back.red,
        },
        // The middle of two middles is no median.
        ci_median: None,
        runner_median: None,
    }
}

/// Counts a chart's ticks from 0: 1, 2 or 5 × 10ⁿ units apart, the last at or over `max`.
pub fn nice(max: f64, unit: f64) -> Vec<f64> {
    let top = max.max(unit);
    let raw = top / 4.0;
    let ten = 10f64.powf((raw / unit).log10().floor()) * unit;
    let step = [1.0, 2.0, 5.0, 10.0]
        .map(|k| k * ten)
        .into_iter()
        .find(|s| *s >= raw);
    // Never finer than the unit: there is no half a merge.
    let step = step.unwrap_or(10.0 * ten).max(unit);
    let n = ((top - 1e-9) / step).ceil().max(1.0) as usize;
    (0..=n).map(|i| i as f64 * step).collect()
}

/// Whole minutes, hours past three.
pub fn minutes(max: f64) -> Vec<f64> {
    nice(
        max,
        if max > 10_800_000.0 {
            3_600_000.0
        } else {
            60_000.0
        },
    )
}

/// How far into the range a moment is, in days: a day of 23 or 25 hours is as wide as any other.
pub fn along(at: i64, first: i64, days: usize) -> f32 {
    let day = words::day(at);
    if day < first {
        return 0.0;
    }
    let i = day - first;
    if i >= days as i64 {
        return days as f32;
    }
    let (from, to) = (start_of(day), start_of(day + 1));
    i as f32 + (at - from) as f32 / (to - from).max(1) as f32
}

/// What lies between a change's milestones. A time that is missing, or runs backwards, is left out.
pub fn milestones(m: &Merge) -> [(&'static str, Option<i64>); 4] {
    let opened = m.first_pr_at.or(m.pr_created_at);
    let gap = |a: Option<link::wire::Time>, b: Option<link::wire::Time>| {
        Some(b?.0 - a?.0).filter(|ms| *ms >= 0)
    };
    let merged = Some(m.merged_at);
    [
        ("Before PR opened", gap(m.requested_at, opened)),
        (
            if opened.is_some() {
                "PR to review pass"
            } else {
                "Order to review pass"
            },
            gap(opened.or(m.requested_at), m.passed_at),
        ),
        ("Pass to merge", gap(m.passed_at, merged)),
        (
            "PR to merge",
            if m.passed_at.is_some() {
                None
            } else {
                gap(opened, merged)
            },
        ),
    ]
}

const HOSTS: [(&str, &str); 3] = [
    ("github.com", "GitHub"),
    ("git.cafe", "GitCafe"),
    ("origin.cursor.com", "Origin"),
];

/// `owner/name` as the hosts allow it.
fn plain(path: &str) -> bool {
    let Some((owner, name)) = path.split_once('/') else {
        return false;
    };
    let word = |c: char, more: &str| c.is_ascii_alphanumeric() || more.contains(c);
    (1..=39).contains(&owner.len())
        && owner.starts_with(|c: char| c.is_ascii_alphanumeric())
        && owner.chars().all(|c| word(c, "-"))
        && (1..=100).contains(&name.len())
        && name.chars().all(|c| word(c, "._-"))
        && name != "."
        && name != ".."
}

fn named(repo: &str, number: &str) -> String {
    let (host, path) = repo.split_once('/').unwrap_or(("", repo));
    match HOSTS.iter().find(|(key, _)| *key == host) {
        Some((_, name)) if host != HOSTS[0].0 && plain(path) => format!("{path}{number} on {name}"),
        Some(_) if host == HOSTS[0].0 => format!("{path}{number}"),
        _ if host.is_empty() => format!("{path}{number}"),
        _ => format!("{path}{number} on {host}"),
    }
}

/// "acme/web" on GitHub, "team/api on gitlab.example.com" elsewhere.
pub fn repo(key: &str) -> String {
    named(key, "")
}

/// "acme/web#249", or where a commit without a pull request went.
pub fn change(m: &Merge, repos: &[Covered]) -> String {
    if let Some(n) = m.number {
        return named(&m.repo, &format!("#{n}"));
    }
    let branch = repos
        .iter()
        .find(|c| c.repo == m.repo)
        .and_then(|c| c.branch.as_deref());
    format!(
        "{}, pushed to {}",
        repo(&m.repo),
        branch.unwrap_or("the default branch")
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Key {
    Date,
    Change,
    Route,
    Order,
    ToMerged,
    PrOpen,
    Ci,
    Lines,
    Touches,
}

/// Which way each value of a column goes; `true` starts at the most.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Sort {
    pub key: Key,
    pub down: bool,
}

impl Default for Sort {
    fn default() -> Sort {
        NEWEST
    }
}

pub const NEWEST: Sort = Sort {
    key: Key::Date,
    down: true,
};

/// What a column sorts by, `order` giving an order's title. What is missing goes last either way.
fn value(m: &Merge, key: Key, order: &dyn Fn(&str) -> Option<String>) -> Option<(String, i64)> {
    let n = |n: Option<i64>| n.map(|n| (String::new(), n));
    match key {
        Key::Date => n(Some(m.merged_at.0)),
        Key::Change => Some((m.repo.clone(), i64::from(m.number.unwrap_or(0)))),
        Key::Route => n(route(&m.route).map(|i| i as i64)),
        Key::Order => m
            .order
            .as_deref()
            .map(|id| (order(id).unwrap_or_default().to_lowercase(), 0)),
        Key::ToMerged => n(m.to_merged),
        Key::PrOpen => n(m.pr_open),
        Key::Ci => n(m.pipeline.as_ref().and_then(|p| p.wall)),
        Key::Lines => n(match (m.additions, m.deletions) {
            (None, None) => None,
            (a, d) => Some(i64::from(a.unwrap_or(0)) + i64::from(d.unwrap_or(0))),
        }),
        Key::Touches => n(Some(i64::from(m.touches))),
    }
}

/// The places of `all` in their order; equal ones newest first.
pub fn sorted(
    all: &[Merge],
    keep: impl Fn(usize) -> bool,
    by: Sort,
    order: &dyn Fn(&str) -> Option<String>,
) -> Vec<usize> {
    let mut rows: Vec<(usize, Option<(String, i64)>)> = (0..all.len())
        .filter(|i| keep(*i))
        .map(|i| (i, value(&all[i], by.key, order)))
        .collect();
    rows.sort_by(|(i, a), (j, b)| {
        let it = match (a, b) {
            (Some(a), Some(b)) if by.down => b.cmp(a),
            (Some(a), Some(b)) => a.cmp(b),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => Ordering::Equal,
        };
        it.then_with(|| all[*j].merged_at.0.cmp(&all[*i].merged_at.0))
    });
    rows.into_iter().map(|(i, _)| i).collect()
}

/// "#1, #2, … (5) +n more".
pub fn numbers<'a>(merges: impl Iterator<Item = &'a Merge>) -> String {
    let all: Vec<_> = merges
        .map(|m| m.number.map_or("a push".into(), |n| format!("#{n}")))
        .collect();
    let mut out = all[..all.len().min(5)].join(", ");
    if all.len() > 5 {
        let _ = write!(out, " +{} more", all.len() - 5);
    }
    out
}

/// The rows as a sheet reads them. A cell that would start a formula there is kept as text.
pub fn csv<'a>(
    rows: impl Iterator<Item = &'a Merge>,
    order: &dyn Fn(&str) -> Option<String>,
) -> String {
    let mut out = String::from(
        "merged_at,repo,pr,title,route,order,order_to_merged_min,pr_open_to_merged_min,ci_wall_min,ci_runner_min,\
         ci_runs,review_rounds,blocking_findings,sent_back,additions,deletions,touches\n",
    );
    let cell = |s: String| {
        let s = if s.starts_with(['=', '+', '-', '@', '\t', '\r']) {
            format!("'{s}")
        } else {
            s
        };
        if s.contains(['"', ',', '\n', '\r']) {
            format!("\"{}\"", s.replace('"', "\"\""))
        } else {
            s
        }
    };
    let min = |ms: Option<i64>| {
        ms.map_or(String::new(), |ms| {
            ((ms + 30_000).div_euclid(60_000)).to_string()
        })
    };
    let n = |n: Option<u32>| n.map_or(String::new(), |n| n.to_string());
    for m in rows {
        let p = m.pipeline.as_ref();
        let cells = [
            iso(m.merged_at.0),
            cell(repo(&m.repo)),
            n(m.number),
            cell(m.title.clone().unwrap_or_default()),
            cell(route(&m.route).map_or("Merged", |i| ROUTES[i].0).into()),
            cell(m.order.as_deref().and_then(order).unwrap_or_default()),
            min(m.to_merged),
            min(m.pr_open),
            min(p.and_then(|p| p.wall)),
            min(p.and_then(|p| p.runner)),
            n(p.map(|p| p.runs)),
            n(p.map(|p| p.reviews)),
            n(p.map(|p| p.blocking)),
            n(p.map(|p| p.sent_back.conflicts + p.sent_back.red)),
            n(m.additions),
            n(m.deletions),
            m.touches.to_string(),
        ];
        out.push_str(&cells.join(","));
        out.push('\n');
    }
    out
}

/// "2026-12-24T14:17:15Z".
fn iso(ms: i64) -> String {
    let (y, m, d) = crate::screens::time::format::date(ms.div_euclid(86_400_000));
    let s = ms.rem_euclid(86_400_000) / 1000;
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        s / 3600,
        s / 60 % 60,
        s % 60
    )
}

/// Whether the clock of this change started when the lead opened its order.
pub fn from_opened(m: &Merge) -> bool {
    m.basis == Some(Basis::Opened)
}

#[cfg(test)]
pub mod tests {
    use link::calls::factory::{Routes, Skipped, SourceTime};
    use link::wire::Time;

    use super::*;

    pub fn day(day: &str, train: u32, ms: i64) -> Day {
        Day {
            day: day.into(),
            human: vec![
                SourceTime {
                    source: Source::Chat,
                    ms,
                    touches: 2,
                },
                SourceTime {
                    source: Source::Other("watch".into()),
                    ms: 5,
                    touches: 1,
                },
            ],
            merged: Routes {
                train,
                by_hand: 1,
                outside: 0,
                direct: 0,
            },
            not_counted: vec![Skipped {
                why: Skip::Bot,
                n: 1,
            }],
            pipeline: Some(Pipeline {
                n: train,
                stages: Stages {
                    review: 60_000,
                    back: 0,
                    queue: 0,
                    ci: 120_000,
                    merge: 1,
                },
                sent_back: SentBack {
                    conflicts: 1,
                    red: 0,
                },
                ci_median: None,
                runner_median: None,
            }),
        }
    }

    pub fn merge(at: i64, number: u32, took: Option<i64>) -> Merge {
        Merge {
            merged_at: Time(at),
            repo: "github.com/acme/web".into(),
            number: Some(number),
            title: Some("Orders keep their place".into()),
            route: Route::Train,
            order: took.map(|_| format!("o{number}")),
            order_title: None,
            bot: None,
            requested_at: took.map(|ms| Time(at - ms)),
            basis: None,
            first_pr_at: None,
            pr_created_at: None,
            passed_at: None,
            to_merged: took,
            pr_open: None,
            pipeline: None,
            additions: None,
            deletions: None,
            touches: 0,
            sha: None,
        }
    }

    #[test]
    fn days_fold_into_weeks_and_lose_nothing() {
        let days: Vec<Day> = (1..=9)
            .map(|d| day(&format!("2026-10-{d:02}"), d, 1000))
            .collect();
        let one = columns(&days, false);
        assert_eq!(
            (one.len(), one[8].label.as_str(), one[8].merged),
            (9, "Oct 9", [9, 1, 0, 0])
        );
        let weeks = columns(&days, true);
        assert_eq!(
            (weeks.len(), weeks[0].label.as_str(), weeks[1].days),
            (2, "Oct 1 to Oct 7", 2)
        );
        assert_eq!(weeks.iter().map(Column::total).sum::<u32>(), 45 + 9);
        assert_eq!(weeks[0].skipped, [(Skip::Bot, 7)]);
        // What this app has no name for is still counted, as Other.
        assert_eq!(
            (weeks[0].human[0], weeks[0].human[4]),
            ((7000, 14), (35, 7))
        );
        assert_eq!(weeks[0].stage(0), Some(7.0 * 60_000.0 / 28.0));
        let across = columns(&[day("2025-12-31", 1, 0), day("2026-01-01", 1, 0)], false);
        assert_eq!(across[0].label, "Dec 31, 2025");
        assert!(!weekly(31) && weekly(32));
    }

    #[test]
    fn ticks_never_split_a_unit() {
        assert_eq!(nice(0.0, 1.0), [0.0, 1.0]);
        assert_eq!(nice(7.0, 1.0), [0.0, 2.0, 4.0, 6.0, 8.0]);
        assert_eq!(nice(40.0, 1.0), [0.0, 10.0, 20.0, 30.0, 40.0]);
        assert_eq!(
            minutes(4.0 * 3_600_000.0).last(),
            Some(&(4.0 * 3_600_000.0))
        );
    }

    #[test]
    fn a_change_is_named_as_its_host_does() {
        assert_eq!(repo("github.com/acme/web"), "acme/web");
        assert_eq!(repo("git.cafe/acme/web"), "acme/web on GitCafe");
        assert_eq!(
            repo("gitlab.example.com/team/sub/api"),
            "team/sub/api on gitlab.example.com"
        );
        let mut m = merge(0, 249, None);
        assert_eq!(change(&m, &[]), "acme/web#249");
        m.repo = "git.cafe/acme/web".into();
        assert_eq!(change(&m, &[]), "acme/web#249 on GitCafe");
        m.number = None;
        assert_eq!(
            change(&m, &[]),
            "acme/web on GitCafe, pushed to the default branch"
        );
    }

    #[test]
    fn what_is_missing_sorts_last_either_way() {
        let all = [
            merge(1, 1, Some(50)),
            merge(2, 2, None),
            merge(3, 3, Some(70)),
            merge(4, 4, Some(50)),
        ];
        let titles = |id: &str| Some(if id == "o3" { "Alpha" } else { "beta" }.to_string());
        let by = |key, down| sorted(&all, |_| true, Sort { key, down }, &titles);
        assert_eq!(by(Key::Date, true), [3, 2, 1, 0]);
        assert_eq!(by(Key::ToMerged, true), [2, 3, 0, 1]);
        assert_eq!(by(Key::ToMerged, false), [3, 0, 2, 1]);
        // By the title on show, not by an id nobody sees.
        assert_eq!(by(Key::Order, false), [2, 3, 0, 1]);
        assert_eq!(
            numbers(all.iter().cycle().take(7)),
            "#1, #2, #3, #4, #1 +2 more"
        );
    }

    #[test]
    fn a_copy_is_safe_to_open_in_a_sheet() {
        let mut m = merge(1_792_368_000_000, 7, Some(90_000));
        m.title = Some("=SUM(\"a\", 1)".into());
        let out = csv([m].iter(), &|_| None);
        let line = out.lines().nth(1).unwrap();
        assert_eq!(
            line,
            "2026-10-19T00:00:00Z,acme/web,7,\"'=SUM(\"\"a\"\", 1)\",Through fleetd,,2,,,,,,,,,,0"
        );
        assert!(out.ends_with('\n'));
    }

    #[test]
    fn milestones_leave_out_what_runs_backwards() {
        let mut m = merge(1000, 1, Some(900));
        m.first_pr_at = Some(Time(400));
        m.passed_at = Some(Time(300));
        let [before, review, pass, open] = milestones(&m).map(|(_, ms)| ms);
        assert_eq!(
            (before, review, pass, open),
            (Some(300), None, Some(700), None)
        );
        m.passed_at = None;
        assert_eq!(milestones(&m)[3], ("PR to merge", Some(600)));
    }

    #[test]
    fn a_moment_stands_in_its_days_column() {
        let first = parse_day("2026-10-12").unwrap();
        let noon = start_of(first + 2) + 43_200_000;
        assert!((along(noon, first, 7) - 2.5).abs() < 0.03);
        assert_eq!(
            (along(0, first, 7), along(start_of(first + 9), first, 7)),
            (0.0, 7.0)
        );
    }
}
