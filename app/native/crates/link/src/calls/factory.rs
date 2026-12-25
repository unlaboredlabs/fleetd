//! Factory's figures: one answer of `metrics_get` for what is on show, read anew when the workspace says something
//! moved them.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use super::{Desk, Reading, time};
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::BotId;
use crate::wire::{Shape, Time, Wire};
use crate::{names, wire};

/// Events that move the figures come in bursts: a merge, the change's state, the order's.
const TOGETHER: Duration = Duration::from_secs(2);
/// Tries after the first, a second and then two apart.
const TRIES: u32 = 2;
/// The last figures shown, among what the workspace's folder keeps.
const KEPT: &str = "factory";

/// Which figures. It names their answer too.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Want {
    pub since: i64,
    /// Now, when not given.
    pub until: Option<i64>,
    /// With the period before.
    pub compare: bool,
    /// Every bot's when not given.
    pub bot: Option<BotId>,
}

impl Want {
    fn input(&self) -> String {
        Obj::new()
            .str("since", &iso(self.since))
            .maybe(self.until, |o, at| o.str("until", &iso(at)))
            .str("tz", &zone())
            .bool("compare", self.compare)
            .maybe(self.bot.as_ref(), |o, bot| o.raw("projectRef", &of(bot)))
            .end()
    }
}

/// What the page shows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Show {
    pub want: Want,
    /// The filters in words that are the same tomorrow: what was last shown under them is shown while there is no
    /// connection.
    pub name: String,
}

#[derive(Debug)]
pub enum Ask {
    /// Whether this workspace has figures at all.
    Probe,
    /// What the page shows from now on: read, and kept up with. `None` when it shows nothing.
    Show(Option<Show>),
    /// Once: one stretch of the page's own.
    Detail(Want),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    Has(bool),
    Figures(Want, Result<Arc<Figures>, CallError>),
}

pub enum Tag {
    Probed,
    /// The figures, and how many tries this was.
    Read(Want, u32),
    Retry(Want, u32),
    Moved,
}

#[derive(Default)]
pub struct Area {
    shown: Option<Show>,
    /// The reads on their way.
    reads: BTreeMap<Want, Reading>,
    probing: bool,
    moved: bool,
}

/// What moves the figures: a merge, a change's stage, and what the person did.
const MOVES: [&str; 10] = [
    "pr.merged",
    "pr.merged_outside",
    "repo.advanced",
    "change.state",
    "chat.message",
    "decision.recorded",
    "app.presence",
    "workstream.created",
    "workstream.done",
    "workstream.state",
];

/// The connection went, not the answer: the next one asks again.
pub(super) fn cut_off(e: &CallError) -> bool {
    matches!(e.code.as_str(), "offline" | "disconnected" | "timeout")
}

impl Area {
    fn read(&mut self, desk: &mut dyn Desk<Self>, want: Want) {
        if self.reads.entry(want.clone()).or_default().want() {
            send(desk, want, 0);
        }
    }

    fn show(&mut self, desk: &mut dyn Desk<Self>) {
        if let Some(show) = &self.shown {
            let want = show.want.clone();
            self.read(desk, want);
        }
    }

    /// Asked with nothing in it on purpose: a workspace that has the figures refuses it, and reads none.
    fn probe(&mut self, desk: &mut dyn Desk<Self>) {
        if !std::mem::replace(&mut self.probing, true) {
            desk.call("metrics_get", "{}", CALL_TIMEOUT, Tag::Probed);
        }
    }
}

fn send(desk: &mut dyn Desk<Area>, want: Want, tries: u32) {
    let input = want.input();
    desk.call("metrics_get", &input, CALL_TIMEOUT, Tag::Read(want, tries));
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        match ask {
            Ask::Probe => self.probe(desk),
            Ask::Show(show) => {
                self.shown = show;
                self.show(desk);
            }
            Ask::Detail(want) => self.read(desk, want),
        }
    }

    fn answer(&mut self, desk: &mut dyn Desk<Self>, tag: Tag, answer: Result<Json<'_>, CallError>) {
        match tag {
            Tag::Probed => {
                self.probing = false;
                match answer {
                    Ok(_) => desk.say(Heard::Has(true)),
                    Err(e) if e.code == "invalid" => desk.say(Heard::Has(true)),
                    Err(e) if e.code == "not_found" => desk.say(Heard::Has(false)),
                    // It couldn't tell: the next connection asks again.
                    Err(_) => {}
                }
            }
            Tag::Read(want, tries) => {
                let raw = answer.as_ref().map(|j| j.raw()).ok();
                let got = answer.and_then(|j| Figures::wire(j).map(Arc::new).ok_or_else(unread));
                if let Err(e) = &got
                    && !matches!(e.code.as_str(), "invalid" | "forbidden" | "not_found")
                    && !cut_off(e)
                    && tries < TRIES
                {
                    let after = Duration::from_secs(1 << tries);
                    return desk.later(after, Tag::Retry(want, tries + 1));
                }
                let again = self.reads.get_mut(&want).is_some_and(Reading::came);
                if again {
                    send(desk, want.clone(), 0);
                } else {
                    self.reads.remove(&want);
                }
                if let Some(show) = self.shown.as_ref().filter(|s| s.want == want) {
                    match (&got, raw) {
                        (Ok(_), Some(raw)) => time::keep(desk, KEPT, &show.name, raw),
                        (Err(e), _) if cut_off(e) => {
                            if let Some(was) = time::kept::<_, Figures>(desk, KEPT, &show.name) {
                                desk.say(Heard::Figures(want.clone(), Ok(Arc::new(was))));
                            }
                        }
                        _ => {}
                    }
                }
                desk.say(Heard::Figures(want, got));
            }
            Tag::Retry(..) | Tag::Moved => {}
        }
    }

    fn event(&mut self, desk: &mut dyn Desk<Self>, kind: &str, _: Json<'_>) {
        if self.shown.is_some()
            && MOVES.contains(&kind)
            && !std::mem::replace(&mut self.moved, true)
        {
            desk.later(TOGETHER, Tag::Moved);
        }
    }

    /// The workspace's program may be another one now, so it is asked again what it has.
    fn connected(&mut self, desk: &mut dyn Desk<Self>, _: bool) {
        self.probe(desk);
        self.show(desk);
    }

    fn back(&mut self, desk: &mut dyn Desk<Self>, tag: Tag) {
        match tag {
            Tag::Moved => {
                self.moved = false;
                self.show(desk);
            }
            Tag::Retry(want, tries) => send(desk, want, tries),
            Tag::Probed | Tag::Read(..) => {}
        }
    }
}

/// An answer this app can't make out.
pub(super) fn unread() -> CallError {
    CallError {
        code: "unread".into(),
        message: "The workspace's answer couldn't be read.".into(),
        fix: None,
        reason: None,
    }
}

/// `projectRef`, as every call takes it.
pub(super) fn of(bot: &BotId) -> String {
    let of = Obj::new().str("machineId", &bot.machine);
    of.str("projectId", &bot.project).end()
}

/// The person's time zone, which the days are cut in.
fn zone() -> String {
    crate::outbox::time_zone().unwrap_or_else(|| "UTC".into())
}

/// A moment as the hub reads it, "2026-12-24T14:17:15.311Z".
pub(super) fn iso(ms: i64) -> String {
    let (days, of_day) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    // The civil date of a day since 1970 (Howard Hinnant's civil_from_days).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let day = doy - (153 * mp + 2) / 5 + 1;
    let (s, ms) = (of_day / 1000, of_day % 1000);
    let (h, m) = (s / 3600, s / 60 % 60);
    let s = s % 60;
    format!("{year:04}-{month:02}-{day:02}T{h:02}:{m:02}:{s:02}.{ms:03}Z")
}

wire! {
    Figures = "MetricsGetOutput" {
        since "since": Time,
        until "until": Time,
        days "days": Vec<Day>,
        compare "compare": Option<Compare>,
        merges "merges": Vec<Merge>,
        merges_total "mergesTotal": u32,
        requests "requests": Option<Requests>,
        tiles "tiles": Tiles,
        repos "repos": Option<Vec<Repo>>,
        jobs "ciJobs": Vec<Job>,
        coverage "coverage": Coverage,
        truncated "truncated": bool,
    }
    Compare = "MetricsComparePeriod" {
        since "since": Time,
        until "until": Time,
        days "days": Vec<Day>,
    }
    Day = "MetricsDay" {
        /// "2026-10-12", in the person's zone.
        day "day": String,
        human "human": Vec<SourceTime>,
        merged "merged": Routes,
        not_counted "notCounted": Vec<Skipped>,
        pipeline "pipeline": Option<Pipeline>,
    }
    SourceTime = "SourceMs" { source "source": Source, ms "ms": i64, touches "touches": u32 }
    Routes = "RouteCounts" {
        train "train": u32,
        by_hand "fleetdByHand": u32,
        outside "outside": u32,
        direct "direct": u32,
    }
    Skipped = "SkipCount" { why "why": Skip, n "n": u32 }
    /// The merge train's stages of the changes merged that day, added up.
    Pipeline = "PipelineDay" {
        n "n": u32,
        stages "stages": Stages,
        sent_back "sentBack": SentBack,
        ci_median "ciMedianMs": Option<i64>,
        runner_median "runnerMedianMs": Option<i64>,
    }
    Stages = "StageMs" {
        review "review": i64,
        back "back": i64,
        queue "queue": i64,
        ci "ci": i64,
        merge "merge": i64,
    }
    SentBack = "SentBack" { conflicts "conflicts": u32, red "redCi": u32 }
    Merge = "MetricsMerge" {
        merged_at "mergedAt": Time,
        repo "repo": String,
        number "prNumber": Option<u32>,
        title "title": Option<String>,
        route "route": Route,
        order "workstreamId": Option<String>,
        order_title "workstreamTitle": Option<String>,
        bot "projectRef": Option<BotId>,
        requested_at "requestedAt": Option<Time>,
        basis "requestedBasis": Option<Basis>,
        first_pr_at "firstPrAt": Option<Time>,
        pr_created_at "prCreatedAt": Option<Time>,
        passed_at "reviewPassedAt": Option<Time>,
        to_merged "orderToMergedMs": Option<i64>,
        pr_open "prOpenToMergedMs": Option<i64>,
        pipeline "pipeline": Option<MergePipeline>,
        additions "additions": Option<u32>,
        deletions "deletions": Option<u32>,
        touches "touches": u32,
        sha "sha": Option<String>,
    }
    MergePipeline = "MergePipeline" {
        blocking "blocking": u32,
        runs "ciRuns": u32,
        red "redRuns": u32,
        wall "ciWallMs": Option<i64>,
        runner "runnerMs": Option<i64>,
        reviews "reviews": u32,
        sent_back "sentBack": SentBack,
        stages "stages": Stages,
        flaky "flaky": u32,
        /// From the train's push to the first job's start.
        wait "waitMs": Option<i64>,
        slowest "slowestJob": Option<JobTime>,
    }
    JobTime = "CiJobTime" { name "name": String, ms "ms": i64 }
    Repo = "MetricsRepoRow" {
        repo "repo": String,
        n "n": u32,
        per_day "mergedPerDay": f64,
        to_merged "orderToMergedMedianMs": Option<i64>,
        human "humanPerPrMs": Option<i64>,
        through "throughFleetdPct": Option<f64>,
        bots "projects": Vec<BotId>,
        spark "spark": Vec<Point>,
    }
    Point = "SparkPoint" { value "value": Option<f64> }
    Requests = "MetricsRequests" {
        done "done": u32,
        open "open": u32,
        stopped "stopped": u32,
        automated "automated": u32,
        between "betweenBots": Option<u32>,
        from_opened "fromOpened": u32,
        median "medianMs": Option<i64>,
        p90 "p90Ms": Option<i64>,
        oldest "oldestOpenMs": Option<i64>,
        was_done "previousDone": Option<u32>,
        was_median "previousMedianMs": Option<i64>,
        was_p90 "previousP90Ms": Option<i64>,
        open_orders "openOrders": Vec<Request>,
        done_orders "doneOrders": Vec<Request>,
    }
    Request = "MetricsRequestOrder" {
        order "workstreamId": String,
        title "title": Option<String>,
        bot "projectRef": Option<BotId>,
        message "messageId": Option<String>,
        asked "requestedAt": Time,
        basis "requestedBasis": Option<Basis>,
        done "doneAt": Option<Time>,
        took "durationMs": i64,
    }
    Tiles = "MetricsTiles" {
        merged "merged": Merged,
        to_merged "orderToMerged": ToMerged,
        human "human": Human,
        through "throughFleetd": Through,
        pipeline "pipeline": Option<PipelineTiles>,
    }
    Merged = "MergedTile" {
        n "n": u32,
        per_day "perDay": f64,
        was_per_day "previousPerDay": Option<f64>,
    }
    ToMerged = "OrderToMergedTile" {
        n "n": u32,
        from_opened "fromOpened": u32,
        no_order "noOrder": u32,
        median "medianMs": Option<i64>,
        p90 "p90Ms": Option<i64>,
        pr_open "prOpenMedianMs": Option<i64>,
        was_n "previousN": Option<u32>,
        was_median "previousMedianMs": Option<i64>,
        was_p90 "previousP90Ms": Option<i64>,
        trend "trend": Option<Vec<Bucket>>,
        was_from_opened "previousFromOpened": Option<u32>,
        was_trend "previousTrend": Option<Vec<Bucket>>,
    }
    /// A column's own: its days, first and last.
    Bucket = "OrderToMergedBucket" {
        from "from": String,
        to "to": String,
        n "n": u32,
        from_opened "fromOpened": u32,
        median "medianMs": Option<i64>,
        p90 "p90Ms": Option<i64>,
    }
    Human = "HumanTile" {
        total "totalMs": i64,
        low "lowMs": i64,
        per_pr "perPrMs": Option<i64>,
        was_per_pr "previousPerPrMs": Option<i64>,
        outside "outsideTotalMs": i64,
        outside_prs "outsidePrs": u32,
        spark "spark": Vec<Point>,
    }
    Through = "ThroughFleetdTile" {
        pct "pct": Option<f64>,
        was_pct "previousPct": Option<f64>,
        made_pct "madeByFleetdPct": Option<f64>,
        spark "spark": Vec<Point>,
    }
    PipelineTiles = "PipelineTiles" {
        ci "ci": Ci,
        first_pass "firstPass": FirstPass,
        reviews "reviews": Reviews,
        sent_back "sentBack": Back,
    }
    Ci = "CiTile" {
        n "n": u32,
        median "medianMs": Option<i64>,
        p90 "p90Ms": Option<i64>,
        was_median "previousMedianMs": Option<i64>,
        runner_median "runnerMedianMs": Option<i64>,
        runner_per_pr "runnerPerPrMs": Option<i64>,
        was_runner_per_pr "previousRunnerPerPrMs": Option<i64>,
        spark "spark": Vec<Point>,
    }
    FirstPass = "FirstPassTile" {
        n "n": u32,
        flaky "flaky": u32,
        pct "pct": Option<f64>,
        was_pct "previousPct": Option<f64>,
        spark "spark": Vec<Point>,
    }
    Reviews = "ReviewsTile" {
        n "n": u32,
        per_pr "perPr": Option<f64>,
        was_per_pr "previousPerPr": Option<f64>,
        blocking "blockingPerPr": Option<f64>,
        spark "spark": Vec<Point>,
    }
    Back = "SentBackTile" {
        conflicts "conflicts": u32,
        red "redCi": u32,
        pct "pct": Option<f64>,
        was_pct "previousPct": Option<f64>,
        spark "spark": Vec<Point>,
    }
    /// A check, by its name.
    Job = "CiJob" {
        name "name": String,
        repo "repo": String,
        runs "runs": u32,
        failed "failed": u32,
        median "medianMs": i64,
        p90 "p90Ms": i64,
        was_median "previousMedianMs": Option<i64>,
    }
    Coverage = "MetricsCoverage" {
        repos "repos": Vec<Covered>,
        stale "stale": Vec<Stale>,
        /// What fleetd can't see, a sentence each.
        invisible "invisible": Vec<String>,
    }
    Covered = "RepoCoverage" {
        repo "repo": String,
        /// `github`, `gitlab`…, or `git` for one whose reviews fleetd can't read.
        host "host": String,
        branch "defaultBranch": Option<String>,
        known_since "knownSince": Option<Time>,
        partly "partlyRead": bool,
    }
    Stale = "RepoStale" { repo "repo": String, reason "reason": String }
}

names! {
    Source = "HumanSource" { App "app", Chat "chat", Reviews "reviews", Sessions "sessions" }
    Skip = "SkipWhy" { Bot "bot", OtherBase "other_base", MergeBack "merge_back" }
    Route = "MergeRoute" { Train "train", ByHand "fleetd_by_hand", Outside "outside", Direct "direct" }
    /// Where the clock of a request starts.
    Basis = "RequestedBasis" { Source "source", Chat "chat", Opened "opened" }
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &["metrics_get"];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    vec![Figures::shape()]
}

#[cfg(test)]
mod tests {
    use super::super::trial::Trial;
    use super::*;

    const EMPTY: &str = r#"{"since":"2026-10-12T00:00:00Z","until":"2026-10-19T10:30:00Z","days":[],"merges":[],
        "mergesTotal":0,"coverage":{"repos":[],"stale":[],"invisible":[]},"tiles":{
        "merged":{"n":0,"perDay":0,"byRoute":{"train":0,"fleetdByHand":0,"outside":0,"direct":0},"spark":[]},
        "orderToMerged":{"n":0,"fromOpened":0,"noOrder":0,"spark":[]},
        "human":{"totalMs":0,"lowMs":0,"prs":0,"outsideTotalMs":0,"outsidePrs":0,"spark":[]},
        "throughFleetd":{"n":0,"lines":[],"spark":[{"since":"2026-10-12T00:00:00Z"}]}}}"#;

    fn want() -> Want {
        Want {
            since: 1_792_368_000_000,
            until: None,
            compare: true,
            bot: Some(BotId {
                machine: "devbox".into(),
                project: "a".into(),
            }),
        }
    }

    fn show() -> Show {
        Show {
            want: want(),
            name: "month".into(),
        }
    }

    fn failed(code: &str) -> CallError {
        CallError {
            code: code.into(),
            ..unread()
        }
    }

    #[test]
    fn a_moment_goes_out_as_it_came() {
        for at in [
            "2026-12-24T14:17:15.311Z",
            "2024-02-29T23:59:59.000Z",
            "1969-12-31T23:59:59.999Z",
        ] {
            assert_eq!(iso(Time::parse(at).unwrap().0), at);
        }
    }

    #[test]
    fn what_is_shown_is_kept_up_with() {
        let mut t = Trial::<Area>::default();
        t.event(r#"{"type":"pr.merged"}"#);
        assert!(t.table.later.is_empty(), "nothing is read that isn't shown");
        t.ask(Ask::Show(Some(show())));
        let input = t.answer("metrics_get", EMPTY);
        assert!(
            input.contains(r#""since":"2026-10-19T00:00:00.000Z""#),
            "{input}"
        );
        assert!(input.contains(r#""compare":true,"projectRef":{"machineId":"devbox""#));
        assert!(matches!(&t.table.said[..], [Heard::Figures(w, Ok(f))]
            if *w == want() && f.tiles.through.spark[0].value.is_none()));
        for _ in 0..3 {
            t.event(r#"{"type":"pr.merged"}"#);
        }
        t.event(r#"{"type":"task.started"}"#);
        assert_eq!(t.table.later.len(), 1, "a burst is one read");
        t.back();
        t.answer("metrics_get", EMPTY);
        t.ask(Ask::Show(None));
        t.event(r#"{"type":"pr.merged"}"#);
        assert!(t.table.calls.is_empty() && t.table.later.is_empty());
    }

    #[test]
    fn without_a_connection_the_last_figures_stand() {
        let mut t = Trial::<Area>::default();
        t.ask(Ask::Show(Some(show())));
        t.answer("metrics_get", EMPTY);
        let kept = t.table.kept.clone();
        for (name, stands) in [("month", true), ("week", false)] {
            let mut t = Trial::<Area>::default();
            t.table.kept = kept.clone();
            // A day later the same filters start a day later.
            let mut show = show();
            (show.want.since, show.name) = (5, name.into());
            t.ask(Ask::Show(Some(show)));
            t.refuse("metrics_get", CallError::offline());
            let ok = |h: &Heard| matches!(h, Heard::Figures(_, Ok(_)));
            assert_eq!(t.table.said.iter().any(ok), stands, "{name}");
            let last = t.table.said.last();
            assert!(matches!(last, Some(Heard::Figures(_, Err(_)))));
        }
    }

    #[test]
    fn a_busy_workspace_is_asked_again_and_a_refusal_is_said() {
        let mut t = Trial::<Area>::default();
        t.ask(Ask::Show(Some(show())));
        for _ in 0..TRIES {
            t.refuse("metrics_get", failed("internal"));
            assert!(t.table.said.is_empty());
            t.back();
        }
        t.refuse("metrics_get", failed("internal"));
        assert_eq!(t.table.said.len(), 1);
        t.ask(Ask::Detail(want()));
        t.refuse("metrics_get", failed("forbidden"));
        assert_eq!(t.table.said.len(), 2);
        // The connection comes back: what is on show is read anew.
        t.connected(false);
        assert_eq!(t.table.calls.len(), 2, "whether it has figures, and them");
        t.answer("metrics_get", "{}");
        assert_eq!(t.table.said.last(), Some(&Heard::Has(true)));
    }

    #[test]
    fn an_older_workspace_has_none() {
        let mut t = Trial::<Area>::default();
        for (code, says) in [
            ("invalid", Some(true)),
            ("not_found", Some(false)),
            ("timeout", None),
        ] {
            t.table.said.clear();
            t.ask(Ask::Probe);
            assert_eq!(t.refuse("metrics_get", failed(code)), "{}");
            let said = t.table.said.first().map(|h| *h == Heard::Has(true));
            assert_eq!(said, says, "{code}");
        }
    }
}
