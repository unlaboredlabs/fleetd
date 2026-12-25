//! Where agents' time went: the figures of a period or a piece of work, the findings in them, the steps they are made
//! of, and what the work and its agents are called.
//!
//! What is on show is read in the order it is needed: the figures first, the period before beside them, the findings
//! once the figures are in, and a piece of work's steps page by page. Only a piece of work is kept up with, by its
//! events; the totals of everybody's work move all the time and are read when asked for.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;

use super::factory::{cut_off, iso, of, unread};
use super::{Desk, Reading};
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::BotId;
use crate::wire::{Raw, Shape, Time, Wire};
use crate::{names, wire};

/// Events about a piece of work come in bursts.
const TOGETHER: Duration = Duration::from_secs(2);
/// Steps in one answer, which is the most the hub gives.
pub const PAGE: usize = 500;
/// Items around the one a transcript is opened at, on either side.
const AROUND: u64 = 10;

/// What the figures cover.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Scope {
    Order(String),
    Bot(BotId),
    Machine(String),
    All,
}

/// Which figures. It names their answer too.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Want {
    pub scope: Scope,
    pub since: i64,
    /// Now, when not given.
    pub until: Option<i64>,
    pub role: Option<String>,
}

impl Want {
    fn period(&self) -> Obj {
        let scope = match &self.scope {
            Scope::Order(id) => Obj::new().str("kind", "order").str("workstreamId", id),
            Scope::Bot(bot) => Obj::new()
                .str("kind", "project")
                .raw("projectRef", &of(bot)),
            Scope::Machine(id) => Obj::new().str("kind", "machine").str("machineId", id),
            Scope::All => Obj::new().str("kind", "fleet"),
        };
        Obj::new()
            .raw("scope", &scope.end())
            .str("since", &iso(self.since))
            .maybe(self.until, |o, at| o.str("until", &iso(at)))
    }

    fn filters(&self) -> String {
        Obj::new()
            .maybe(self.role.as_ref(), |o, r| o.str("role", r))
            .end()
    }

    fn figures(&self) -> String {
        self.period().raw("filters", &self.filters()).end()
    }

    fn findings(&self, before: Option<Span>) -> String {
        let period = |(since, until): Span| {
            let of = Obj::new().str("since", &iso(since));
            of.str("until", &iso(until)).end()
        };
        self.period()
            .raw("filters", &self.filters())
            .maybe(before, |o, b| o.raw("compare", &period(b)))
            .end()
    }

    fn steps(&self, after: Option<u64>) -> Obj {
        self.period()
            .maybe(after, |o, id| o.num("afterId", id))
            .num("limit", PAGE as u64)
    }

    /// The period before, seen the same way.
    pub fn over(&self, (since, until): Span) -> Want {
        Want {
            since,
            until: Some(until),
            ..self.clone()
        }
    }
}

/// From, and until.
pub type Span = (i64, i64);

/// What the page shows from now on.
#[derive(Clone, Debug, PartialEq)]
pub struct Show {
    pub want: Want,
    /// The period before, to compare with.
    pub before: Option<Span>,
    /// The findings are what is looked at, so they don't wait for the figures.
    pub findings: bool,
    /// The filters in words that are the same tomorrow: what was last shown under them is shown while there is no
    /// connection.
    pub name: String,
}

/// Steps of one sort, as a finding or a row of the figures links to them.
#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Pick {
    pub rule: Option<String>,
    pub kinds: Vec<&'static str>,
    pub label: Option<String>,
    pub check: Option<String>,
    /// The very steps, when they are known.
    pub ids: Vec<u64>,
}

/// The first steps of one sort.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct List {
    pub steps: Vec<Step>,
    /// The hub has more than it sent.
    pub more: bool,
    /// A role was picked and the hub, an older one, sent every role's.
    pub every_role: bool,
}

/// An item of an agent's transcript.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct At {
    pub machine: String,
    pub thread: String,
    pub item: String,
}

#[derive(Debug)]
pub enum Ask {
    /// Read, and for a piece of work kept up with. `None` when the page is gone.
    Show(Option<Show>),
    /// Once: the first steps of one sort.
    List(Want, Pick),
    /// Once: what was said and run around a step.
    Around(At),
    /// What work is called, back to a moment.
    Names(i64),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    /// Of the period on show, or of the one before it.
    Figures(Want, Result<Arc<Figures>, CallError>),
    Findings(Want, Option<Span>, Result<Arc<Findings>, CallError>),
    /// More of a piece of work's steps, or some of them again.
    Steps(String, Result<Steps, CallError>),
    List(Want, Pick, Result<Arc<List>, CallError>),
    Around(At, Result<Arc<Window>, CallError>),
    Names(Arc<Vec<Order>>),
    /// One piece of work with every agent it had, and its bot's lead.
    Order(Arc<Whole>),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Steps {
    pub steps: Vec<Step>,
    /// Every one is in, as of `read`.
    pub whole: bool,
    pub coverage: Coverage,
    /// The app's clock when this came: open steps run to it.
    pub read: i64,
}

pub enum Tag {
    Figures(Want, bool),
    Findings(Want, Option<Span>),
    Steps(String),
    List(Want, Pick),
    Around(At),
    Names,
    Order,
    /// Something happened to the work on show.
    Moved,
}

/// The steps of the piece of work on show, as far as they were read.
#[derive(Default)]
struct Pages {
    order: String,
    /// The last one read of this round.
    after: Option<u64>,
    /// The highest seen, and those that were still going on.
    last: Option<u64>,
    open: BTreeSet<u64>,
    reading: Reading,
}

impl Pages {
    fn took(&mut self, steps: &[Step]) {
        for s in steps {
            if s.end.is_none() {
                self.open.insert(s.id);
            } else {
                self.open.remove(&s.id);
            }
            self.last = self.last.max(Some(s.id));
        }
    }

    /// Where the next round begins: just before the oldest one still open, so that it comes back with its end.
    fn resume(&self) -> Option<u64> {
        match self.open.first() {
            Some(id) => id.checked_sub(1).filter(|id| *id > 0),
            None => self.last,
        }
    }
}

#[derive(Default)]
pub struct Area {
    shown: Option<Show>,
    figures: BTreeMap<Want, Reading>,
    findings: Option<(Want, Option<Span>, Reading)>,
    pages: Pages,
    names: Reading,
    since: Option<i64>,
    moved: bool,
}

/// What can add, close or move a step of the work an event names.
fn moves(kind: &str) -> bool {
    ["task.", "change.", "ask.", "request.", "workstream."]
        .iter()
        .any(|p| kind.starts_with(p))
        || matches!(kind, "lead.woken" | "pr.merged")
}

/// Whether an event is about this piece of work; the lead can be woken for several.
fn names_order(event: Json<'_>, order: &str) -> bool {
    let data = event.get("data");
    let one = |j: Option<Json<'_>>| {
        j.and_then(|j| j.get("workstreamId"))
            .and_then(Json::str)
            .is_some_and(|id| id == order)
    };
    let mut several = data
        .and_then(|d| d.get("workstreamIds"))
        .and_then(Json::items)
        .into_iter()
        .flatten();
    one(Some(event)) || one(data) || several.any(|id| id.str().is_some_and(|id| id == order))
}

const FIGURES: &str = "figures";
const FINDINGS: &str = "findings";

/// Keeps an answer whole under the words it was asked with, for a start without a connection.
pub(super) fn keep<A: super::Area>(desk: &mut dyn Desk<A>, file: &str, name: &str, raw: &str) {
    desk.keep(file, &format!("{name}\n{raw}"));
}

/// The answer last kept, if it is to the same words.
pub(super) fn kept<A: super::Area, T: Wire>(
    desk: &dyn Desk<A>,
    file: &str,
    name: &str,
) -> Option<T> {
    let kept = desk.kept(file)?;
    let (of, raw) = kept.split_once('\n')?;
    (of == name).then(|| Json::parse_str(raw).and_then(T::wire))?
}

impl Area {
    fn read(&mut self, desk: &mut dyn Desk<Self>, again: bool) {
        let Some(show) = self.shown.clone() else {
            return;
        };
        let wants = [
            Some(show.want.clone()),
            show.before.filter(|_| !again).map(|b| show.want.over(b)),
        ];
        for (want, main) in wants.into_iter().zip([true, false]) {
            let Some(want) = want else { continue };
            if self.figures.entry(want.clone()).or_default().want() {
                figures(desk, want, main);
            }
        }
        if show.findings {
            self.find(desk);
        }
        if let Scope::Order(id) = &show.want.scope {
            let input = Obj::new().str("workstreamId", id).end();
            desk.call("order_get", &input, CALL_TIMEOUT, Tag::Order);
            self.steps(desk);
        }
    }

    fn find(&mut self, desk: &mut dyn Desk<Self>) {
        let Some(Show { want, before, .. }) = &self.shown else {
            return;
        };
        let same = self
            .findings
            .as_ref()
            .is_some_and(|(w, b, _)| (w, b) == (want, before));
        if !same {
            self.findings = Some((want.clone(), *before, Reading::default()));
        }
        if let Some((_, _, reading)) = &mut self.findings
            && reading.want()
        {
            findings(desk, want.clone(), *before);
        }
    }

    fn steps(&mut self, desk: &mut dyn Desk<Self>) {
        let Some(want) = self.shown.as_ref().map(|s| &s.want) else {
            return;
        };
        let Scope::Order(id) = &want.scope else {
            return;
        };
        if self.pages.order != *id {
            self.pages = Pages {
                order: id.clone(),
                ..Pages::default()
            };
        }
        if self.pages.reading.want() {
            self.pages.after = self.pages.resume();
            let input = want.steps(self.pages.after).end();
            desk.call("time_spans", &input, CALL_TIMEOUT, Tag::Steps(id.clone()));
        }
    }

    /// A page of steps; the next one follows, and once they are all in, what changed meanwhile.
    fn page(&mut self, desk: &mut dyn Desk<Self>, order: String, got: Result<Page, CallError>) {
        if self.pages.order != order {
            return;
        }
        let shown = self.shown.as_ref().map(|s| s.want.clone());
        let shown = shown.filter(|w| w.scope == Scope::Order(order.clone()));
        let next = got.as_ref().ok().and_then(|p| p.next);
        if let Ok(page) = &got {
            self.pages.took(&page.steps);
        }
        let more = next.filter(|_| shown.is_some());
        if let (Some(after), Some(want)) = (more, &shown) {
            self.pages.after = Some(after);
            let input = want.steps(Some(after)).end();
            desk.call(
                "time_spans",
                &input,
                CALL_TIMEOUT,
                Tag::Steps(order.clone()),
            );
        } else {
            let again = self.pages.reading.came() && got.is_ok();
            self.pages.reading = Reading::default();
            if again {
                self.steps(desk);
            }
        }
        let said = got.map(|page| Steps {
            whole: next.is_none(),
            steps: page.steps,
            coverage: page.coverage,
            read: Time::now().0,
        });
        desk.say(Heard::Steps(order, said));
    }

    fn board(&mut self, desk: &mut dyn Desk<Self>) {
        let Some(since) = self.since else { return };
        if self.names.want() {
            let input = Obj::new().str("includeDoneSince", &iso(since)).end();
            desk.call("orders_board", &input, CALL_TIMEOUT, Tag::Names);
        }
    }

    /// What was last shown under the same words, when there is no connection to ask.
    fn say_kept(&self, desk: &mut dyn Desk<Self>, want: &Want, file: &str) {
        let Some(show) = self.shown.as_ref().filter(|s| s.want == *want) else {
            return;
        };
        if file == FIGURES {
            if let Some(was) = kept::<_, Figures>(desk, file, &show.name) {
                desk.say(Heard::Figures(want.clone(), Ok(Arc::new(was))));
            }
        } else if let Some(was) = kept::<_, Findings>(desk, file, &show.name) {
            let found = Heard::Findings(want.clone(), show.before, Ok(Arc::new(was)));
            desk.say(found);
        }
    }

    fn keep(&self, desk: &mut dyn Desk<Self>, want: &Want, file: &str, raw: &str) {
        if let Some(show) = self.shown.as_ref().filter(|s| s.want == *want) {
            keep(desk, file, &show.name, raw);
        }
    }
}

fn figures(desk: &mut dyn Desk<Area>, want: Want, main: bool) {
    let input = want.figures();
    desk.call(
        "time_breakdown",
        &input,
        CALL_TIMEOUT,
        Tag::Figures(want, main),
    );
}

fn findings(desk: &mut dyn Desk<Area>, want: Want, before: Option<Span>) {
    let input = want.findings(before);
    desk.call(
        "time_insights",
        &input,
        CALL_TIMEOUT,
        Tag::Findings(want, before),
    );
}

fn read<T: Wire>(answer: Result<Json<'_>, CallError>) -> Result<T, CallError> {
    answer.and_then(|j| T::wire(j).ok_or_else(unread))
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        match ask {
            Ask::Show(show) => {
                self.shown = show;
                self.read(desk, false);
            }
            Ask::List(want, pick) => {
                let input = want
                    .steps(None)
                    .raw("filters", &want.filters())
                    .maybe(pick.rule.as_ref(), |o, r| o.str("rule", r))
                    .maybe((!pick.kinds.is_empty()).then_some(&pick.kinds), |o, k| {
                        o.strs("kinds", k.iter().copied())
                    })
                    .maybe(pick.label.as_ref(), |o, l| o.str("label", l))
                    .maybe(pick.check.as_ref(), |o, c| o.str("check", c))
                    .maybe((!pick.ids.is_empty()).then_some(&pick.ids), |o, ids| {
                        let ids: Vec<_> = ids.iter().map(u64::to_string).collect();
                        o.raw("ids", &format!("[{}]", ids.join(",")))
                    })
                    .end();
                desk.call("time_spans", &input, CALL_TIMEOUT, Tag::List(want, pick));
            }
            Ask::Around(at) => {
                let input = Obj::new()
                    .str("machineId", &at.machine)
                    .str("threadId", &at.thread)
                    .str("itemId", &at.item)
                    .num("before", AROUND)
                    .num("after", AROUND)
                    .end();
                desk.call("thread_window", &input, CALL_TIMEOUT, Tag::Around(at));
            }
            Ask::Names(since) => {
                self.since = Some(since);
                self.board(desk);
            }
        }
    }

    fn answer(&mut self, desk: &mut dyn Desk<Self>, tag: Tag, answer: Result<Json<'_>, CallError>) {
        match tag {
            Tag::Figures(want, main) => {
                if self.figures.get_mut(&want).is_some_and(Reading::came) {
                    figures(desk, want.clone(), main);
                } else {
                    self.figures.remove(&want);
                }
                match &answer {
                    Ok(json) if main => self.keep(desk, &want, FIGURES, json.raw()),
                    Err(e) if main && cut_off(e) => self.say_kept(desk, &want, FIGURES),
                    _ => {}
                }
                let shown = self.shown.as_ref().is_some_and(|s| s.want == want);
                desk.say(Heard::Figures(want, read(answer).map(Arc::new)));
                if main && shown {
                    self.find(desk);
                }
            }
            Tag::Findings(want, before) => {
                if let Some((w, b, reading)) = &mut self.findings
                    && (&*w, &*b) == (&want, &before)
                    && reading.came()
                {
                    findings(desk, want.clone(), before);
                }
                match &answer {
                    Ok(json) => self.keep(desk, &want, FINDINGS, json.raw()),
                    Err(e) if cut_off(e) => self.say_kept(desk, &want, FINDINGS),
                    _ => {}
                }
                let found = read(answer).map(Arc::new);
                desk.say(Heard::Findings(want, before, found));
            }
            Tag::Steps(order) => self.page(desk, order, read(answer)),
            Tag::List(want, pick) => {
                let list = read(answer).map(|p: Page| {
                    Arc::new(List {
                        more: p.next.is_some(),
                        every_role: want.role.is_some() && p.role != want.role,
                        steps: p.steps,
                    })
                });
                desk.say(Heard::List(want, pick, list));
            }
            Tag::Around(at) => desk.say(Heard::Around(at, read(answer).map(Arc::new))),
            Tag::Names => {
                if self.names.came() {
                    self.names = Reading::default();
                    self.board(desk);
                }
                if let Ok(board) = read::<Board>(answer) {
                    desk.say(Heard::Names(Arc::new(board.orders)));
                }
            }
            Tag::Order => {
                if let Ok(whole) = read::<Whole>(answer) {
                    desk.say(Heard::Order(Arc::new(whole)));
                }
            }
            Tag::Moved => {}
        }
    }

    fn event(&mut self, desk: &mut dyn Desk<Self>, kind: &str, event: Json<'_>) {
        let Some(Scope::Order(order)) = self.shown.as_ref().map(|s| &s.want.scope) else {
            return;
        };
        if !self.moved && moves(kind) && names_order(event, order) {
            self.moved = true;
            desk.later(TOGETHER, Tag::Moved);
        }
    }

    fn connected(&mut self, desk: &mut dyn Desk<Self>, resumed: bool) {
        if !resumed {
            // Events were missed, so every step is read again, behind those on show.
            (self.pages.last, self.pages.open) = (None, BTreeSet::new());
        }
        self.board(desk);
        self.read(desk, false);
    }

    fn back(&mut self, desk: &mut dyn Desk<Self>, tag: Tag) {
        if let Tag::Moved = tag {
            self.moved = false;
            self.read(desk, true);
        }
    }
}

wire! {
    Figures = "TimeBreakdownOutput" {
        agents "agentMs": i64,
        wall "wallMs": i64,
        kinds "byCategory": Vec<Total>,
        profiles "byProfile": Vec<Profile>,
        checks "ciChecks": Vec<Check>,
        coverage "coverage": Coverage,
        path "criticalPath": Option<Path>,
        waits "humanWait": Waits,
        repeated "repeated": Vec<Repeat>,
        retention "retentionDays": u32,
        stored "storedBytes": u64,
        commands "topCommands": Vec<Cmd>,
    }
    Total = "CategoryTotal" { cat "cat": Cat, ms "ms": i64, kinds "kinds": Vec<KindMs> }
    KindMs = "KindTotal" { kind "kind": String, ms "ms": i64, n "n": u32 }
    Profile = "ProfileTotal" {
        profile "profile": String,
        agents "agentMs": i64,
        model "modelMs": i64,
        tokens "outputTokens": u64,
    }
    Check = "CiCheckStat" {
        name "name": String,
        n "n": u32,
        total "totalMs": i64,
        median "p50Ms": i64,
        longest "maxMs": i64,
        /// What it added past the second slowest.
        excess "criticalExcessMs": i64,
    }
    Cmd = "CommandStat" {
        label "label": String,
        n "n": u32,
        total "totalMs": i64,
        median "p50Ms": i64,
        longest "maxMs": i64,
        failed "failed": u32,
    }
    Repeat = "RepeatStat" {
        label "label": String,
        thread "threadId": String,
        n "n": u32,
        total "totalMs": i64,
    }
    Waits = "HumanWait" { n "n": u32, total "totalMs": i64, longest "longest": Option<Longest> }
    Longest = "LongestWait" { label "label": Option<String>, ms "ms": i64 }
    Coverage = "Coverage" {
        capped "capped": bool,
        /// Steps are kept only from here; the totals before it come from each day's own.
        since "detailSince": Option<Time>,
        gaps "gaps": Vec<Gap>,
    }
    Gap = "Gap" {
        why "why": GapWhy,
        from "fromMs": i64,
        to "toMs": i64,
        count "count": Option<u64>,
        lane "lane": Option<String>,
        machine "machineId": Option<String>,
    }
    /// The chain of steps the work's whole time is.
    Path = "CriticalPath" {
        start "startMs": i64,
        end "endMs": i64,
        nothing "nothingRunningMs": i64,
        off "offPathMs": i64,
        links "segments": Vec<Link>,
        cut "segmentsTruncated": bool,
        totals "totals": Vec<PathTotal>,
    }
    PathTotal = "CategoryMs" { cat "cat": Cat, ms "ms": i64, kinds "kinds": Vec<KindMs> }
    Link = "PathSegment" {
        cat "cat": Cat,
        kind "kind": String,
        label "label": Option<String>,
        step "spanId": Option<u64>,
        start "startMs": i64,
        end "endMs": i64,
    }

    Findings = "TimeInsightsOutput" {
        findings "insights": Vec<Finding>,
        /// The one they were narrowed to; none from an older hub.
        role "role": Option<String>,
    }
    Finding = "Insight" {
        rule "rule": String,
        message "message": String,
        numbers "numbers": Vec<Number>,
        before "compare": Option<Vec<Number>>,
        fired "firedIn": Option<Fired>,
        steps "spanIds": Vec<u64>,
    }
    Number = "InsightNumber" { name "name": String, value "value": i64 }

    Page = "TimeSpansOutput" {
        steps "spans": Vec<Step>,
        next "nextAfterId": Option<u64>,
        role "role": Option<String>,
        coverage "coverage": Coverage,
    }
    Step = "Span" {
        id "id": u64,
        parent "parent": Option<u64>,
        kind "kind": String,
        cat "cat": Cat,
        lane "lane": String,
        start "startMs": i64,
        /// None while it goes on.
        end "endMs": Option<i64>,
        /// The part of it that no step inside it covers.
        own "exclMs": Option<i64>,
        status "status": Status,
        label "label": Option<String>,
        exit "exitCode": Option<i64>,
        bytes "outBytes": Option<u64>,
        item "itemId": Option<String>,
        thread "threadId": Option<String>,
        machine "machineId": Option<String>,
        order "workstreamId": Option<String>,
        extra "extra": Option<Box<Extra>>,
    }
    Extra = "SpanExtra" {
        answered_by "answeredBy": Option<String>,
        decided_by "decidedBy": Option<String>,
        check "check": Option<String>,
        http "httpStatus": Option<u32>,
        key "key": Option<String>,
        out_tokens "outputTokens": Option<u64>,
        thinking_tokens "thinkingTokens": Option<u64>,
        reason "reason": Option<String>,
        runner "runnerMs": Option<i64>,
        delay "statedDelayMs": Option<i64>,
        stopped "stopReason": Option<String>,
        url "url": Option<String>,
    }

    Window = "ThreadWindowOutput" { focus "focus": Option<u32>, items "items": Vec<Said> }

    Board = "OrdersBoardOutput" { orders "orders": Vec<Order> }
    Order = "OrderCard" {
        id "workstreamId": String,
        title "title": String,
        bot "projectRef": BotId,
        lanes "lanes": Vec<Lane>,
        prs "prs": Vec<Pr>,
    }
    Pr = "PrRef" { change "changeId": String, number "number": u32 }
    Lane = "AgentLane" {
        id "laneId": String,
        role "role": String,
        title "title": String,
        model "model": Option<String>,
        profile "profile": Option<String>,
        started "startedAt": Option<Time>,
        thread "threadRef": Option<Thread>,
    }
    Thread = "ThreadRef" { id "threadId": String }
    Whole = "OrderGetOutput" {
        order "order": Order,
        lead "lead": Option<Lane>,
        done "doneLanes": Vec<Lane>,
    }
}

names! {
    Cat = "Category" {
        Model "model",
        Tools "tools",
        Machine "machine",
        Queue "queue",
        Human "human",
        Pipeline "pipeline",
        Idle "idle",
    }
    GapWhy = "GapWhy" {
        Older "node_older",
        Dropped "node_dropped",
        HubDropped "hub_dropped",
        NoSteps "no_node_spans",
        Nothing "nothing_running",
    }
    Fired = "FiredIn" { Now "current", Before "compare", Both "both" }
    Status = "SpanStatus" { Ok "ok", Failed "failed", Cancelled "cancelled", Incomplete "incomplete" }
}

/// An item of a transcript: what was said, or what was run.
#[derive(Clone, Debug, PartialEq)]
pub enum Said {
    Words {
        at: Time,
        role: String,
        text: String,
    },
    Ran {
        at: Time,
        what: Ran,
    },
}

wire! {
    Words = "TailMessage" { at "at": Time, role "role": String, text "text": String }
    Act = "TailAction" { at "at": Time, what "action": Ran }
    Ran = "ActionItem" {
        summary "summary": String,
        failed "failed": bool,
        exit "exitCode": Option<i64>,
        tail "outputTail": Option<String>,
    }
}

impl Wire for Said {
    fn wire(j: Json<'_>) -> Option<Self> {
        if let Some(Act { at, what }) = Act::wire(j) {
            return Some(Said::Ran { at, what });
        }
        Words::wire(j).map(|Words { at, role, text }| Said::Words { at, role, text })
    }
    fn shape() -> Shape {
        Raw::shape()
    }
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &[
    "time_breakdown",
    "time_insights",
    "time_spans",
    "thread_window",
    "orders_board",
    "order_get",
];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    vec![
        Figures::shape(),
        Findings::shape(),
        Page::shape(),
        Window::shape(),
        Words::shape(),
        Act::shape(),
        Board::shape(),
        Whole::shape(),
    ]
}

#[cfg(test)]
mod tests {
    use super::super::trial::Trial;
    use super::*;

    const FIGURES_EMPTY: &str = r#"{"agentMs":0,"wallMs":0,"byCategory":[],"ciChecks":[],"repeated":[],
        "coverage":{"complete":true,"gaps":[]},"humanWait":{"n":0,"totalMs":0},"retentionDays":30,"storedBytes":0,
        "topCommands":[]}"#;

    fn show(scope: Scope) -> Show {
        let want = Want {
            scope,
            since: 1_792_368_000_000,
            until: None,
            role: Some("reviewer".into()),
        };
        Show {
            want,
            before: None,
            findings: false,
            name: "week".into(),
        }
    }

    fn order() -> Show {
        show(Scope::Order("W8".into()))
    }

    fn step(id: u64, open: bool) -> String {
        let end = if open { "" } else { r#""endMs":9,"# };
        format!(
            r#"{{"id":{id},"kind":"tool.bash","cat":"tools","lane":"thread:a/b","startMs":5,{end}"status":"ok"}}"#
        )
    }

    fn page(steps: &[String], next: Option<u64>) -> String {
        let next = next.map_or(String::new(), |n| format!(r#""nextAfterId":{n},"#));
        format!(
            r#"{{"spans":[{}],{next}"coverage":{{"complete":true,"gaps":[]}}}}"#,
            steps.join(",")
        )
    }

    fn waits(t: &Trial<Area>) -> Vec<&str> {
        t.table.calls.iter().map(|c| c.0.as_str()).collect()
    }

    #[test]
    fn the_figures_come_first_and_the_findings_after() {
        let mut t = Trial::<Area>::default();
        let bot = BotId {
            machine: "devbox".into(),
            project: "a".into(),
        };
        let mut all = show(Scope::Bot(bot));
        all.before = Some((1_791_763_200_000, 1_792_368_000_000));
        t.ask(Ask::Show(Some(all.clone())));
        assert_eq!(waits(&t), ["time_breakdown", "time_breakdown"]);
        let input = t.answer("time_breakdown", FIGURES_EMPTY);
        assert!(input.contains(r#""scope":{"kind":"project","projectRef":{"machineId":"devbox""#));
        assert!(
            input.contains(r#""since":"2026-10-19T00:00:00.000Z","filters":{"role":"reviewer"}"#)
        );
        assert_eq!(waits(&t), ["time_breakdown", "time_insights"]);
        let input = t.answer("time_breakdown", FIGURES_EMPTY);
        assert!(
            input.contains(r#""until":"2026-10-19T00:00:00.000Z""#),
            "{input}"
        );
        let input = t.answer("time_insights", r#"{"insights":[]}"#);
        assert!(input.contains(r#""compare":{"since":"2026-10-12T"#), "{input}");
        assert!(
            input.contains(r#""filters":{"role":"reviewer"}"#),
            "{input}"
        );
        // The work of everybody isn't kept up with.
        t.event(r#"{"type":"task.started","workstreamId":"W8"}"#);
        assert!(t.table.later.is_empty() && t.table.calls.is_empty());
        // Looked at by themselves, the findings don't wait.
        all.findings = true;
        t.ask(Ask::Show(Some(all)));
        assert!(waits(&t).contains(&"time_insights"));
    }

    #[test]
    fn steps_come_page_by_page_and_then_only_what_changed() {
        let mut t = Trial::<Area>::default();
        t.ask(Ask::Show(Some(order())));
        t.answer("order_get", "{}");
        t.answer("time_breakdown", FIGURES_EMPTY);
        t.answer("time_insights", r#"{"insights":[]}"#);
        let first = t.answer(
            "time_spans",
            &page(&[step(3, true), step(4, false)], Some(4)),
        );
        assert!(!first.contains("afterId"), "{first}");
        // The timeline draws every role's lane.
        assert!(!first.contains("filters"), "{first}");
        // An event meanwhile is read once the pages are in.
        t.event(r#"{"type":"task.done","data":{"workstreamIds":["W1","W8"]}}"#);
        t.back();
        let second = t.answer("time_spans", &page(&[step(9, false)], None));
        assert!(second.contains(r#""afterId":4"#), "{second}");
        let third = t.answer("time_spans", &page(&[step(3, false), step(4, false)], None));
        assert!(
            third.contains(r#""afterId":2"#),
            "from before the open one: {third}"
        );
        let whole: Vec<_> = t
            .table
            .said
            .iter()
            .filter_map(|h| match h {
                Heard::Steps(_, Ok(s)) => Some((s.steps.len(), s.whole)),
                _ => None,
            })
            .collect();
        assert_eq!(whole, [(2, false), (1, true), (2, true)]);
        // Nothing is open now: the next round begins after the last.
        t.event(r#"{"type":"change.state","workstreamId":"W8"}"#);
        t.event(r#"{"type":"change.state","workstreamId":"W9"}"#);
        t.back();
        let again = t.answer("time_spans", &page(&[], None));
        assert!(again.contains(r#""afterId":9"#), "{again}");
        // A connection that lost events reads them all.
        t.connected(false);
        assert!(!t.answer("time_spans", &page(&[], None)).contains("afterId"));
    }

    #[test]
    fn pages_stop_with_the_page_and_a_failure_goes_on_where_it_was() {
        let mut t = Trial::<Area>::default();
        t.ask(Ask::Show(Some(order())));
        t.answer("time_spans", &page(&[step(3, false)], Some(3)));
        t.refuse("time_spans", CallError::offline());
        assert!(matches!(t.table.said.last(), Some(Heard::Steps(_, Err(_)))));
        t.ask(Ask::Show(Some(order())));
        let input = t.answer("time_spans", &page(&[step(4, false)], Some(4)));
        assert!(input.contains(r#""afterId":3"#), "{input}");
        t.ask(Ask::Show(None));
        t.answer("time_spans", &page(&[step(5, false)], Some(5)));
        assert!(!waits(&t).contains(&"time_spans"));
    }

    #[test]
    fn without_a_connection_the_last_figures_stand() {
        let mut t = Trial::<Area>::default();
        t.ask(Ask::Show(Some(show(Scope::All))));
        t.answer("time_breakdown", FIGURES_EMPTY);
        let kept = t.table.kept.clone();
        for (name, stands) in [("week", true), ("month", false)] {
            let mut t = Trial::<Area>::default();
            t.table.kept = kept.clone();
            let mut show = show(Scope::All);
            (show.want.since, show.name) = (5, name.into());
            t.ask(Ask::Show(Some(show)));
            t.refuse("time_breakdown", CallError::offline());
            let ok = |h: &Heard| matches!(h, Heard::Figures(_, Ok(_)));
            assert_eq!(t.table.said.iter().any(ok), stands, "{name}");
            assert!(matches!(
                t.table.said.last(),
                Some(Heard::Figures(_, Err(_)))
            ));
        }
    }

    #[test]
    fn a_list_and_a_transcript_are_asked_once() {
        let mut t = Trial::<Area>::default();
        let pick = Pick {
            kinds: vec!["ci.check"],
            label: Some("bun test".into()),
            check: Some("site".into()),
            ids: vec![7, 9],
            ..Pick::default()
        };
        t.ask(Ask::List(show(Scope::All).want, pick));
        let input = t.answer("time_spans", &page(&[step(1, false)], Some(1)));
        assert!(input.contains(r#""kinds":["ci.check"]"#), "{input}");
        assert!(
            input.contains(r#""filters":{"role":"reviewer"}"#),
            "{input}"
        );
        assert!(
            input.contains(r#""label":"bun test","check":"site","ids":[7,9]"#),
            "{input}"
        );
        // This hub said neither that these are all nor that they are the role's.
        let Some(Heard::List(.., Ok(list))) = t.table.said.last() else {
            panic!("no list")
        };
        assert!(list.more && list.every_role);
        t.ask(Ask::Around(At {
            machine: "devbox".into(),
            thread: "t".into(),
            item: "i".into(),
        }));
        let window = r#"{"focus":1,"items":[
            {"kind":"message","at":"2026-10-19T00:00:00Z","role":"user","text":"go"},
            {"kind":"action","at":"2026-10-19T00:00:01Z","action":{"at":"2026-10-19T00:00:01Z","kind":"command",
             "status":"done","summary":"bun test","failed":true,"exitCode":1}}]}"#;
        t.answer("thread_window", window);
        let Some(Heard::Around(_, Ok(w))) = t.table.said.last() else {
            panic!("no transcript")
        };
        assert!(
            matches!(&w.items[..], [Said::Words { role, .. }, Said::Ran { what, .. }]
            if role == "user" && what.exit == Some(1))
        );
        assert!(t.table.calls.is_empty());
        t.ask(Ask::Names(0));
        let input = t.answer("orders_board", r#"{"orders":[]}"#);
        assert_eq!(input, r#"{"includeDoneSince":"1970-01-01T00:00:00.000Z"}"#);
    }
}
