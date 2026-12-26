//! What an agent does or waits for, in words, and the model it runs on. The hub says why an agent waits in words meant
//! for its lead (a machine cap, a Monitor, wait_ci); here they are a person's. A reason that has no words here is
//! shown as it came.
//!
//! These are today's words (app/desktop, live/words.ts, live/waits.ts, shared/finished.ts); words.json holds those
//! files' own answers, and the test here holds this one to them.

use link::calls::agents::{Activity, Lane, Pr, Role, Status};

use super::steps;

/// A wait on a job of its own (its checks, a deploy) this long stands out. One on its pull request doesn't: a busy
/// merge train takes hours, and nothing of the agent's is stuck meanwhile.
pub const STUCK: i64 = 60 * 60_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Tone {
    Quiet,
    /// It does something: as plain text reads.
    Loud,
    Warning,
    Danger,
}

/// One line on what an agent does.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Line {
    pub words: String,
    /// A file, a command: what comes after the words in their own type.
    pub machine: Option<String>,
    pub tone: Tone,
    /// It waits for its model.
    pub thinking: bool,
    /// When the wait it tells of began, ms.
    pub since: Option<i64>,
    /// It waits for a job of its own.
    pub own: bool,
    /// Its computer starts: since when, and how long that takes most times, ms.
    pub start: Option<(i64, Option<i64>)>,
}

impl Line {
    fn new(words: impl Into<String>, tone: Tone) -> Line {
        Line {
            words: words.into(),
            machine: None,
            tone,
            thinking: false,
            since: None,
            own: false,
            start: None,
        }
    }

    /// As it reads at `now`: a wait says how long it has lasted.
    pub fn at(mut self, now: i64) -> Line {
        if let Some(wait) = self.start.and_then(|(since, usual)| start_wait(now - since, usual)) {
            self.words = format!("{} · {wait}", self.words);
        }
        if let Some(since) = self.since {
            let waited = now - since;
            self.words = format!("{} · {}", self.words, waited_words(waited));
            if self.own && waited > STUCK {
                self.tone = Tone::Warning;
            }
        }
        self
    }

    /// Its words change with time alone.
    pub fn timed(&self) -> bool {
        self.since.is_some() || self.start.is_some()
    }

    /// Words and machine text in one, for a tooltip or someone who hears it.
    pub fn whole(&self) -> String {
        match &self.machine {
            Some(machine) => format!("{} {machine}", self.words),
            None => self.words.clone(),
        }
    }
}

pub fn at_work(status: &Status) -> bool {
    matches!(status, Status::Starting | Status::Working)
}

/// What the live feed says of a moment, in plain words; nothing while it only thinks or writes.
pub fn activity(a: &Activity) -> Option<String> {
    steps::doing(&steps::Doing {
        kind: &a.kind,
        text: a.text.as_deref(),
        path: a.path.as_deref(),
        pattern: a.pattern.as_deref(),
        name: a.name.as_deref(),
        server: a.server.as_deref(),
        detail: a.detail.as_deref(),
    })
}

/// A step's words within a line; a name ("GitHub") keeps its capital.
fn lower_first(words: &str) -> String {
    let mut chars = words.chars();
    match (chars.next(), chars.next()) {
        (Some(a), Some(b)) if a.is_ascii_uppercase() && b.is_ascii_lowercase() => {
            format!("{}{}", a.to_ascii_lowercase(), &words[1..])
        }
        _ => words.into(),
    }
}

/// What it does now. `offline`: its machine is, so its last word is stale and nothing it waits for goes on.
pub fn describe(lane: &Lane, offline: bool) -> Line {
    use Tone::*;
    let status = &lane.status;
    if offline && (at_work(status) || *status == Status::Idle) {
        return Line::new("its machine is offline", Warning);
    }
    let reason = lane.reason.as_deref().filter(|r| !r.trim().is_empty());
    let since = lane.waiting.map(|t| t.0);
    let with = |words: &str| match reason {
        Some(reason) => format!("{words}: {reason}"),
        None => words.into(),
    };
    match status {
        Status::Queued => {
            let (words, stuck) = queued_words(reason);
            let mut line = Line::new(words, if stuck { Warning } else { Quiet });
            line.since = since;
            line
        }
        Status::Waiting => Line::new(with("waiting on you"), Warning),
        Status::Parked => Line::new(reason.unwrap_or("usage limit"), Quiet),
        Status::Stalled => Line::new(with("stalled"), Warning),
        Status::Cancelled => Line::new("cancelled", Quiet),
        Status::Failed => Line::new(with("failed"), Danger),
        Status::Idle => {
            let Some(reason) = reason else {
                return Line::new("idle", Quiet);
            };
            let (words, own) = idle_words(reason);
            let mut line = Line::new(words, Quiet);
            (line.since, line.own) = (since, own);
            line
        }
        Status::Done => {
            let took = match (lane.started, lane.ended) {
                (Some(a), Some(b)) => format!("done in {}", elapsed(b.0 - a.0)),
                _ => "done".into(),
            };
            let pr = lane.pr.as_ref().map(|p| format!(" · #{}", p.number));
            Line::new(took + &pr.unwrap_or_default(), Quiet)
        }
        // One this app doesn't know yet, by the hub's own word.
        Status::Other(word) => Line::new(word.clone(), Quiet),
        Status::Starting | Status::Working => {
            let now = lane.live.as_ref().and_then(|l| l.now.as_ref());
            let thinking = || {
                let mut line = Line::new("thinking", Quiet);
                line.thinking = true;
                line
            };
            let Some(act) = now.map(|n| &n.activity) else {
                return match status {
                    Status::Starting => Line::new("starting", Quiet),
                    _ => thinking(),
                };
            };
            let text = |t: &Option<String>| t.clone().unwrap_or_default();
            match act.kind.as_str() {
                "thinking" => thinking(),
                "writing" => Line::new("writing", Loud),
                "compacting" => Line::new("tidying its notes to make room", Quiet),
                "starting" => {
                    let mut line = Line::new(lower_first(&text(&act.text)), Quiet);
                    // A try that failed says why and when it goes again, which is no usual start.
                    let began = act.started.filter(|_| act.failed.is_none());
                    line.start = began.map(|at| (at.0, act.usual.map(|ms| ms as i64)));
                    line
                }
                "retrying" => {
                    let [n, of] = [act.attempt, act.of].map(Option::unwrap_or_default);
                    let why = text(&act.reason);
                    Line::new(format!("retrying ({n} of {of}): {why}"), Warning)
                }
                _ => step_line(&lower_first(activity(act).as_deref().unwrap_or("working"))),
            }
        }
    }
}

/// A step's words, with what stands in backticks as its machine text.
fn step_line(text: &str) -> Line {
    let mut line = Line::new(text, Tone::Loud);
    if let (Some(from), Some(to)) = (text.find('`'), text.rfind('`'))
        && to > from
    {
        line.words = text[..from].trim_end().into();
        line.machine = Some(text[from + 1..to].into());
    }
    line
}

const MERGE: &str = "waiting for its PR to merge";
const PR_CHECKS: &str = "waiting for its PR's checks";
const LEAD: &str = "waiting for its lead to answer its question";
const CI_RUN: &str = "waiting for a CI run";

/// Whether `word` begins somewhere in `text`, as a word; `whole` when it has to end there too.
fn has(text: &str, word: &str, whole: bool) -> bool {
    let part = |c: char| c.is_ascii_alphanumeric() || c == '_';
    text.match_indices(word).any(|(at, _)| {
        let before = text[..at].chars().next_back().is_some_and(part);
        let after = text[at + word.len()..].chars().next().is_some_and(part);
        !before && !(whole && after)
    })
}

/// What an agent waits for while a job of its own runs, from what it said it watches: the most telling of them, else
/// the first in its own words.
fn own_job_words(watching: &[&str]) -> String {
    let low: Vec<String> = watching.iter().map(|w| w.to_ascii_lowercase()).collect();
    let any = |test: &dyn Fn(&str) -> bool| low.iter().position(|w| test(w));
    if any(&|w| w.contains("prepush") || w.contains("pre-push")).is_some() {
        return "running its checks before pushing".into();
    }
    if let Some(i) = any(&|w| has(w, "deploy", false)) {
        let cloud = has(&low[i], "cloud", true);
        let what = if cloud { "the cloud's next deploy" } else { "a deploy" };
        return format!("waiting for {what}");
    }
    if any(&|w| has(w, "merge", false)).is_some() {
        return MERGE.into();
    }
    if watching.iter().any(|w| has(w, "CI", true)) {
        return PR_CHECKS.into();
    }
    if any(&|w| has(w, "bench", false)).is_some() {
        return "running a benchmark".into();
    }
    let tests = ["test", "tests", "typecheck", "lint"];
    if any(&|w| tests.iter().any(|t| has(w, t, true))).is_some() {
        return "running its tests".into();
    }
    let named = watching.iter().map(|w| cleaned(w));
    let named: Vec<String> = named.filter(|w| !w.is_empty()).collect();
    match &named[..] {
        [] => "waiting for a job of its own to finish".into(),
        [one] => format!("waiting for “{one}”"),
        [one, more @ ..] => format!("waiting for “{one}” and {} more", more.len()),
    }
}

/// A watch as its agent named it, without a process id and its own "wait for".
fn cleaned(watch: &str) -> String {
    let mut out = watch.to_string();
    let mut from = 0;
    while let Some(open) = out[from..].find('(').map(|i| i + from) {
        let inner = &out[open + 1..];
        let digits = inner
            .strip_prefix("pid")
            .or_else(|| inner.strip_prefix("PID"))
            .map(str::trim_start);
        let rest = digits.and_then(|d| {
            let rest = d.trim_start_matches(|c: char| c.is_ascii_digit());
            (rest.len() < d.len()).then(|| rest.strip_prefix(')'))?
        });
        match rest.map(str::len) {
            Some(rest) => {
                let end = out.len() - rest;
                let start = out[..open].trim_end().len();
                out.replace_range(start..end, "");
                from = start;
            }
            None => from = open + 1,
        }
    }
    let words = out.trim();
    let mut parts = words.splitn(3, char::is_whitespace);
    let is = |w: Option<&str>, any: &[&str]| {
        w.is_some_and(|w| any.iter().any(|a| a.eq_ignore_ascii_case(w)))
    };
    let own = is(parts.next(), &["wait", "waiting", "waits"])
        && is(parts.next(), &["for", "on", "until"]);
    match parts.next().filter(|_| own) {
        Some(rest) => rest.trim().into(),
        None => words.into(),
    }
}

/// The text after `prefix`, in whatever case it was written.
fn after<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    let head = text.get(..prefix.len())?;
    head.eq_ignore_ascii_case(prefix)
        .then(|| &text[prefix.len()..])
}

/// Whether a word ends here.
fn ends(rest: &str) -> bool {
    !rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
}

/// An idle agent's reason, and whether it is stuck once it has waited past `STUCK`.
fn idle_words(reason: &str) -> (String, bool) {
    let watch = after(reason, "waiting on its Monitor");
    let watch = watch.map(|r| after(r, "s").unwrap_or(r)).filter(|r| ends(r));
    if let Some(watch) = watch {
        let mut parts: Vec<&str> = watch.split('"').collect();
        // Without its closing mark the last isn't one.
        if parts.len().is_multiple_of(2) {
            parts.pop();
        }
        let quoted: Vec<&str> = parts.into_iter().skip(1).step_by(2).collect();
        let words = own_job_words(&quoted);
        let own = words != MERGE && words != PR_CHECKS;
        return (words, own);
    }
    let waits = ci_waits(Some(reason));
    if !waits.is_empty() {
        return (ci_long(&waits), false);
    }
    if after(reason, LEADS).is_some_and(ends) {
        return (LEAD.into(), false);
    }
    if after(reason, "its box is still up").is_some_and(ends) {
        return ("still running on fleetd's computers".into(), true);
    }
    (reason.into(), false)
}

const LEADS: &str = "waiting on its lead's answer";

/// "2 of 5" at the start of a text, and what follows.
fn counts(text: &str) -> Option<(u64, u64, &str)> {
    fn number(text: &str) -> Option<(u64, &str)> {
        let end = text.find(|c: char| !c.is_ascii_digit());
        let end = end.unwrap_or(text.len());
        Some((text[..end].parse().ok()?, &text[end..]))
    }
    let (used, rest) = number(text)?;
    let (of, rest) = number(rest.strip_prefix(" of ")?)?;
    Some((used, of, rest))
}

/// fleetd's computers are full: how many of how many, and whether it calls them so.
fn hosted_full(reason: &str) -> Option<(u64, u64, bool)> {
    let find = |words: &str| {
        let at = reason.find(words)? + words.len();
        let rest = &reason[at..];
        // Whose they are may stand before the numbers.
        let at = rest.find(|c: char| c.is_ascii_digit() || c == ';')?;
        counts(&rest[at..]).map(|(used, of, _)| (used, of))
    };
    let named = |words| find(words).map(|(used, of)| (used, of, true));
    named("fleetd's computers are full: ")
        .or_else(|| find("hosted sandboxes are full: ").map(|(used, of)| (used, of, false)))
        .or_else(|| named("fleetd's computers, and they are full: "))
        .or_else(|| named("fleetd's computers only, and they are full: "))
}

/// The hub's own terms, put plainly.
fn plainly(reason: &str) -> String {
    const PLAIN: [(&str, &str); 7] = [
        (
            "its working copy and any work it hasn't pushed are on",
            "its unpushed work is on",
        ),
        (
            "its working copy and any work it hasn't pushed is on",
            "its unpushed work is on",
        ),
        ("its working copy", "its files"),
        ("machine cap", "the machine's limit"),
        ("fleet cap", "the workspace's limit"),
        // Today's app says "fleetd's computeres" here.
        ("hosted sandboxes", "fleetd's computers"),
        ("hosted sandbox", "fleetd's computer"),
    ];
    let all = PLAIN.iter();
    all.fold(reason.into(), |s: String, (from, to)| s.replace(from, to))
}

/// A queued agent's reason, and whether it is stuck: its machine is offline, or an admin has to change a setting. Only
/// the reason's first clause counts; why it doesn't go elsewhere is the lead's.
pub(crate) fn queued_words(reason: Option<&str>) -> (String, bool) {
    let calm = |words: String| (words, false);
    let Some(reason) = reason else {
        return calm("waiting to start".into());
    };
    let offline = reason.strip_prefix("machine ");
    let offline = offline.and_then(|r| r.strip_suffix(" is offline"));
    if let Some(name) = offline.filter(|n| !n.contains(char::is_whitespace)) {
        return (format!("waiting for {name} to come back online"), true);
    }
    let kept = ["the workspace", "the team"].iter().find_map(|who| {
        reason
            .strip_prefix(who)?
            .strip_prefix("'s agents run on fleetd's computers only, and ")
    });
    let full = |k: &&str| k.starts_with("they are full") || k.starts_with("it is full");
    if let Some(kept) = kept.filter(|k| !full(k)) {
        let kept = kept.split(": an admin picks ").next().unwrap_or(kept);
        let why = plainly(kept);
        let words = format!("can't start until an admin lets it run on your machines: {why}");
        return (words, true);
    }
    let hosted = hosted_full(reason);
    let machine = reason.strip_prefix("machine cap: ").and_then(counts);
    let machine = machine.and_then(|(used, of, rest)| {
        let (name, _) = rest.strip_prefix(" running on ")?.split_once(" (")?;
        Some((used, of, name))
    });
    if let Some((used, of, name)) = machine {
        return calm(match hosted {
            Some((_, _, true)) => format!("waiting for a free slot on {name} or on fleetd's computers (all busy)"),
            Some(_) => format!("waiting for a free slot on {name} or in a hosted sandbox (all busy)"),
            None => format!("waiting for a free slot on {name} ({used} of {of} busy)"),
        });
    }
    if let Some((used, of, _)) = hosted {
        return calm(format!(
            "waiting for a free slot on fleetd's computers ({used} of {of} busy)"
        ));
    }
    let running = |cap: &str| {
        let got = counts(reason.strip_prefix(cap)?)?;
        got.2.starts_with(" running").then_some(got)
    };
    if let Some((used, of, _)) = running("fleet cap: ") {
        return calm(format!(
            "waiting for a free slot ({used} of {of} agents running)"
        ));
    }
    if let Some((_, of, _)) = running("Max agents: ") {
        let agents = if of == 1 { "agent" } else { "agents" };
        return calm(format!(
            "waiting for a free slot: this bot runs up to {of} {agents} at once"
        ));
    }
    let disk = reason.strip_prefix("disk: no room for another agent on ");
    if let Some((name, _)) = disk.and_then(|d| d.split_once(" until")) {
        return calm(format!("waiting for disk space on {name}"));
    }
    calm(format!("waiting to start: {}", plainly(reason)))
}

/// How long a computer's start takes, as today's app says it (shared/startWait.ts). With no measured time none is
/// promised, only the time so far.
fn start_wait(ms: i64, usual: Option<i64>) -> Option<String> {
    let far = (ms >= 60_000).then(|| format!("{} min so far", ms / 60_000));
    let Some(usual) = usual.filter(|u| *u > 0) else {
        return far;
    };
    if ms > (usual * 3 / 2).max(usual + 15_000) {
        return Some(far.map_or("longer than usual".into(), |far| format!("longer than usual, {far}")));
    }
    let about = match usual {
        ..57_500 => format!("{} seconds", ((usual + 2_500) / 5_000 * 5).max(5)),
        57_500..90_000 => "1 minute".into(),
        _ => format!("{} minutes", (usual + 30_000) / 60_000),
    };
    Some(format!("usually about {about}"))
}

/// "under a minute", "6 min", "1 h 12 min", "3 d 4 h".
pub fn waited_words(ms: i64) -> String {
    let two = |a: i64, unit: &str, b: i64, small: &str| match b {
        0 => format!("{a} {unit}"),
        _ => format!("{a} {unit} {b} {small}"),
    };
    match ms / 60_000 {
        ..=0 => "under a minute".into(),
        min @ ..60 => format!("{min} min"),
        min @ ..1440 => two(min / 60, "h", min % 60, "min"),
        min => two(min / 1440, "d", min / 60 % 24, "h"),
    }
}

/// "now", "42s", "4m 12s", "41m", "1h 12m", "3d": by the second for its first ten minutes.
pub fn tick(ms: i64) -> String {
    match ms.max(0) / 1000 {
        0 => "now".into(),
        s @ ..60 => format!("{s}s"),
        s @ ..600 => format!("{}m {:02}s", s / 60, s % 60),
        s @ ..3600 => format!("{}m", s / 60),
        s @ ..86_400 => format!("{}h {:02}m", s / 3600, s % 3600 / 60),
        s => format!("{}d", s / 86_400),
    }
}

/// "1,204".
pub fn grouped(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, digit) in digits.char_indices() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

/// What an agent at work does, in a few words: the kind of work, never its command or its file.
pub fn doing(lane: &Lane, line: &Line) -> String {
    let words = &*line.words;
    if matches!(line.tone, Tone::Warning | Tone::Danger) {
        return words.into();
    }
    match (&lane.pr, &lane.role) {
        (Some(pr), Role::Reviewer) => return format!("reviewing #{}", pr.number),
        (Some(pr), Role::Qa | Role::Verifier) => return format!("testing #{}", pr.number),
        _ => {}
    }
    let now = lane.live.as_ref().and_then(|l| l.now.as_ref());
    let begins = |word: &str| words.strip_prefix(word).is_some_and(ends);
    let named = line.machine.is_some();
    match (now.map(|n| &*n.activity.kind), words) {
        (Some("read"), _) if words.starts_with("searching") => "searching the code",
        (Some("read"), _) => "reading code",
        (Some("edit"), _) => "editing code",
        (Some("web"), _) => "reading the web",
        (_, "running the tests") => "running tests",
        (_, "running the checks") => "running checks",
        (_, "running the linter") => "linting",
        (_, "building the app") => "building",
        (_, "checking the PR") => "reading the PR",
        _ if named && begins("reading") => "reading code",
        _ if named && begins("searching") => "searching the code",
        _ if named && (begins("editing") || begins("writing")) => "editing code",
        (_, "running") if named => "running a script",
        _ => words,
    }
    .into()
}

/// "4:12" under an hour, then "1h 05m".
pub fn elapsed(ms: i64) -> String {
    match ms.max(0) / 1000 {
        s @ ..3600 => format!("{}:{:02}", s / 60, s % 60),
        s => format!("{}h {:02}m", s / 3600, s % 3600 / 60),
    }
}

/// "40s", "3m 40s", "1h 12m".
pub fn worked_for(ms: i64) -> String {
    match ms.max(0) / 1000 {
        s @ ..60 => format!("{s}s"),
        s @ ..3600 => format!("{}m {}s", s / 60, s % 60),
        s => format!("{}h {}m", s / 3600, s % 3600 / 60),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum On {
    Merge,
    Checks,
    Run,
}

/// Something on GitHub that an idle agent waits for; one that the hub only counted has no address.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CiWait {
    pub url: String,
    pub pr: Option<u64>,
    pub on: On,
    /// How many of the checks are done, as the hub last read them.
    pub done: Option<(u64, u64)>,
}

impl CiWait {
    /// Whether this is the pull request it names: another repository may have one of the same number.
    pub fn is_of(&self, pr: &Pr) -> bool {
        let bare = |url: &str| url.trim_end_matches('/').to_lowercase();
        bare(&pr.url) == bare(&self.url)
    }
}

/// What a reason says it waits for on GitHub; empty for any other reason.
pub fn ci_waits(reason: Option<&str>) -> Vec<CiWait> {
    let Some(rest) = after(reason.unwrap_or_default().trim(), "waiting on wait_ci for ") else {
        return Vec::new();
    };
    let many = rest.trim_start_matches(|c: char| c.is_ascii_digit());
    let many = many
        .strip_prefix(" waits (")
        .and_then(|m| m.strip_suffix(')'));
    if let Some(kinds) = many {
        let mut all = Vec::new();
        for kind in kinds.split(',') {
            let (n, kind) = kind.trim().split_once(' ').unwrap_or_default();
            let on = match kind {
                "merge" | "merges" => On::Merge,
                "on checks" => On::Checks,
                "run" | "runs" => On::Run,
                _ => continue,
            };
            // The hub counts them; a million of them would only be a mistake.
            for _ in 0..n.parse().unwrap_or(0).min(999) {
                all.push(CiWait {
                    url: String::new(),
                    pr: None,
                    on,
                    done: None,
                });
            }
        }
        all.sort_by_key(|w| w.on);
        return all;
    }
    // Each begins with its address.
    let mut parts: Vec<&str> = Vec::new();
    let mut from = 0;
    for (at, _) in rest.match_indices(',') {
        let next = rest[at + 1..].trim_start();
        let gap = next.len() < rest.len() - at - 1;
        if gap && (next.starts_with("https://") || next.starts_with("http://")) {
            parts.push(&rest[from..at]);
            from = rest.len() - next.len();
        }
    }
    parts.push(&rest[from..]);
    let one = |part: &str| {
        let url = part.split_whitespace().next().unwrap_or_default();
        let pr = url.split_once("/pull/").and_then(|(_, n)| {
            let end = n.find(|c: char| !c.is_ascii_digit()).unwrap_or(n.len());
            n[..end].parse().ok()
        });
        let done = part.split('(').skip(1).find_map(|p| {
            let (done, of, rest) = counts(p)?;
            (of > 0 && rest.starts_with(" checks done)")).then_some((done.min(of), of))
        });
        CiWait {
            url: url.into(),
            pr,
            on: match pr {
                _ if part.contains("(until it merges)") => On::Merge,
                Some(_) => On::Checks,
                None => On::Run,
            },
            done,
        }
    };
    parts.into_iter().map(one).collect()
}

fn of(waits: &[CiWait], on: On) -> usize {
    waits.iter().filter(|w| w.on == on).count()
}

fn some(n: usize, one: &str) -> String {
    format!("{n} {one}{}", if n == 1 { "" } else { "s" })
}

/// "waiting for its PR's checks, 7 of 12 done"; several by kind: "waiting for 3 PRs to merge and checks on 1 PR".
fn ci_long(waits: &[CiWait]) -> String {
    if let [one] = waits {
        return match (one.on, one.done) {
            (On::Run, _) => CI_RUN.into(),
            (On::Merge, _) => MERGE.into(),
            (On::Checks, None) => PR_CHECKS.into(),
            (On::Checks, Some((done, all))) => format!("{PR_CHECKS}, {done} of {all} done"),
        };
    }
    let [merges, checks, runs] = [On::Merge, On::Checks, On::Run].map(|on| of(waits, on));
    let mut parts = Vec::new();
    if merges > 0 {
        parts.push(format!("{} to merge", some(merges, "PR")));
    }
    if checks > 0 {
        parts.push(format!("checks on {}", some(checks, "PR")));
    }
    if runs > 0 {
        parts.push(some(runs, "CI run"));
    }
    let last = parts.pop().unwrap_or_default();
    let list = match parts.is_empty() {
        true => last,
        false => format!("{} and {last}", parts.join(", ")),
    };
    format!("waiting for {list}")
}

/// The same in a few words: "#12 to merge", "#12 checks 7/12", "2 CI runs".
fn ci_short(waits: &[CiWait]) -> String {
    let n = waits.len();
    if let [one] = waits {
        let pr = one.pr.map_or("its PR".into(), |n| format!("#{n}"));
        return match (one.on, one.done) {
            (On::Run, _) => "CI run".into(),
            (On::Merge, _) => format!("{pr} to merge"),
            (On::Checks, None) => format!("{pr} checks"),
            (On::Checks, Some((done, all))) => format!("{pr} checks {done}/{all}"),
        };
    }
    if of(waits, On::Merge) == n {
        return format!("{n} PRs to merge");
    }
    if of(waits, On::Checks) == n {
        return format!("checks on {n} PRs");
    }
    if of(waits, On::Run) == n {
        return format!("{n} CI runs");
    }
    format!("{n} CI waits")
}

/// How far the checks are that this one waits for; several waits have no one answer.
pub fn checks_done(reason: Option<&str>) -> Option<(u64, u64)> {
    match &ci_waits(reason)[..] {
        [one] => one.done,
        _ => None,
    }
}

fn ordinal(n: u32) -> String {
    let end = match (n % 100, n % 10) {
        (11..=13, _) => "th",
        (_, 1) => "st",
        (_, 2) => "nd",
        (_, 3) => "rd",
        _ => "th",
    };
    format!("{n}{end}")
}

/// Where a pull request that waits to merge stands: "#3031 in review", "#3031 3rd in line", "#3031 merging".
pub fn merge_words(number: u64, state: Option<&str>, place: Option<u32>) -> String {
    match (state, place) {
        (Some("reviewing"), _) => format!("#{number} in review"),
        (Some("rebasing"), _) => format!("#{number} rebasing"),
        (Some("ci"), _) => format!("#{number} train checks"),
        (Some("merging"), _) => format!("#{number} merging"),
        (Some("queued" | "ready"), Some(0)) => format!("#{number} next to merge"),
        (Some("queued" | "ready"), Some(n)) => format!("#{number} {} in line", ordinal(n + 1)),
        _ => format!("#{number} to merge"),
    }
}

/// What an agent that isn't at work waits for, in a few words; nothing when it says nothing in particular.
pub fn wait_words(lane: &Lane, line: &Line) -> Option<String> {
    let words = line.words.as_str();
    let pr = lane.pr.as_ref().map(|p| p.number);
    let its = |what: &str, none: &str| match pr {
        Some(n) => format!("#{n} {what}"),
        None => none.into(),
    };
    let fixed = match (&lane.status, words) {
        (Status::Parked, _) => "usage limit",
        (Status::Waiting, _) => "you",
        (Status::Stalled, _) => "stalled",
        (_, "running its checks before pushing") => "pre-push checks",
        (_, "waiting for the cloud's next deploy") => "cloud deploy",
        (_, "waiting for a deploy") => "deploy",
        (_, "running a benchmark") => "benchmark",
        (_, "running its tests") => "its tests",
        (_, LEAD) => "lead's answer",
        (_, "still running on fleetd's computers") => "its box",
        (_, "idle") => return None,
        _ => "",
    };
    if !fixed.is_empty() {
        return Some(fixed.into());
    }
    if lane.status == Status::Idle {
        let waits = ci_waits(lane.reason.as_deref());
        if !waits.is_empty() {
            return Some(ci_short(&waits));
        }
    }
    match words {
        MERGE => return Some(its("to merge", "its PR to merge")),
        PR_CHECKS => return Some(its("checks", "its PR's checks")),
        _ => {}
    }
    let rest = |prefix: &str| words.strip_prefix(prefix);
    if let Some(name) = rest("waiting for ").and_then(|w| w.strip_suffix(" to come back online"))
        && !name.contains(char::is_whitespace)
    {
        return Some(format!("{name} offline"));
    }
    if words.starts_with("can't start until an admin") {
        return Some("an admin".into());
    }
    if rest("waiting for disk space on ").is_some_and(|r| !r.is_empty()) {
        return Some("disk space".into());
    }
    if rest("waiting for a free slot").is_some_and(ends) {
        return Some("free slot".into());
    }
    if rest("waiting to start").is_some_and(ends) {
        return Some("start".into());
    }
    if let Some(own) = rest("waiting for “") {
        let own = own.rsplit_once('”').map_or(own, |(own, _)| own);
        return Some(own.into());
    }
    Some(words.into())
}

/// The reasoning levels, lowest first.
const LEVELS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// The levels a model takes; none for one that has no levels.
fn levels_of(model: &str) -> &'static [&'static str] {
    const NO_XHIGH: [&str; 4] = ["low", "medium", "high", "max"];
    let (none, to_high, to_xhigh) = (&LEVELS[..0], &LEVELS[..3], &LEVELS[..4]);
    if model.starts_with('@') {
        return &LEVELS;
    }
    if model.starts_with("grok-") || model.starts_with("xai/") {
        return match model.strip_prefix("xai/").unwrap_or(model) {
            "grok-4.7" | "grok-4.6" => to_xhigh,
            "grok-4.5" => to_high,
            "grok-4.3" => &LEVELS[..2],
            _ => none,
        };
    }
    let agy = model.strip_prefix("antigravity/");
    // Behind a proxy's own prefix, the model after it.
    if agy.is_none()
        && !model.starts_with("openai/")
        && let Some((before, model)) = model.rsplit_once('/')
        && !before.is_empty()
    {
        return levels_of(model);
    }
    if let Some(agy) = agy.or_else(|| model.starts_with("gemini-").then_some(model)) {
        return match agy {
            "gemini-4-neon" | "gemini-4-hydrogen" => to_xhigh,
            _ => to_high,
        };
    }
    let Some(claude) = model.strip_prefix("claude-") else {
        return &LEVELS;
    };
    let claude = claude.strip_suffix(']').and_then(|c| c.rsplit_once('['));
    let claude = claude.map_or(&model["claude-".len()..], |(c, _)| c);
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let dated = claude.rsplit_once('-');
    let claude = dated
        .filter(|(_, date)| date.len() == 8 && digits(date))
        .map_or(claude, |(c, _)| c);
    let mut parts = claude.split('-');
    let family = parts.next().unwrap_or_default();
    let version: Vec<&str> = parts.collect();
    let known = ["fable", "opus", "sonnet", "haiku"].contains(&family);
    if !known || !matches!(version.len(), 1 | 2) || !version.iter().all(|v| digits(v)) {
        // "claude-3-5-sonnet" is of the old ones; any other name is newer than this list.
        let old = family.starts_with(|c: char| c.is_ascii_digit());
        return if old { none } else { &LEVELS };
    }
    let part = |i: usize| version.get(i).map_or(0, |v| v.parse::<u32>().unwrap_or(0));
    match part(0) * 100 + part(1) {
        _ if family == "fable" => &LEVELS,
        500.. => &LEVELS,
        407.. if family == "opus" => &LEVELS,
        406 if family != "haiku" => &NO_XHIGH,
        _ => none,
    }
}

/// The level a model runs at for the one asked for: the nearest below that it takes.
fn level_on<'a>(levels: &[&'static str], asked: &'a str) -> &'a str {
    let Some(rank) = LEVELS.iter().position(|l| *l == asked) else {
        return asked;
    };
    let fits = |l: &&&str| LEVELS.iter().position(|x| x == *l) <= Some(rank);
    let below = levels.iter().rev().find(fits);
    below.or(levels.first()).copied().unwrap_or(asked)
}

/// The id an added endpoint has for a model; nothing for a provider's own.
pub fn whole_id(model: Option<&str>) -> Option<&str> {
    let (on, id) = model?.strip_prefix('@')?.split_once('/')?;
    let ours = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    let theirs = |b: u8| b.is_ascii_alphanumeric() || b"._:/@~+=#[]-".contains(&b);
    let good = on.len() == 8 && on.bytes().all(ours) && (1..=200).contains(&id.len());
    (good && id.bytes().all(theirs)).then_some(id)
}

/// A model's short name as it ran: the hub's, or an id's last part where that is all there is.
pub fn ran_name<'a>(name: Option<&'a str>, model: Option<&'a str>) -> &'a str {
    let name = name.filter(|n| !n.is_empty());
    let Some(id) = whole_id(model) else {
        return name.or(model).unwrap_or_default();
    };
    // The hub cuts a name at 80 characters.
    let cut = |n: &str| n == id || (n.chars().count() == 80 && id.starts_with(n));
    match name {
        Some(name) if !cut(name) => name,
        _ => {
            let last = id.rsplit('/').next().unwrap_or(id);
            if last.is_empty() { id } else { last }
        }
    }
}

/// A model with the level it ran at.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct Model {
    pub name: String,
    /// "high"; nothing for a model that has no levels.
    pub level: Option<String>,
}

impl Model {
    /// "Opus 5.6 · high".
    pub fn whole(&self) -> String {
        match &self.level {
            Some(level) => format!("{} · {level}", self.name),
            None => self.name.clone(),
        }
    }
}

/// What an agent thinks with; nothing before it is known.
pub fn model(lane: &Lane) -> Option<Model> {
    let id = lane.model.as_deref().filter(|m| !m.is_empty());
    let unknown = || {
        Some(Model {
            name: "Model not recorded".into(),
            level: None,
        })
    };
    let checks = matches!(lane.role, Role::Reviewer | Role::Qa);
    let name = ran_name(lane.model_name.as_deref(), id);
    if name.is_empty() || (checks && id.is_none()) {
        return match &lane.profile {
            _ if checks || lane.thread.is_some() => unknown(),
            Some(profile) => Some(Model {
                name: profile.clone(),
                level: None,
            }),
            None => None,
        };
    }
    let levels = id.map(levels_of);
    let level = match lane.effort.as_deref().filter(|e| !e.is_empty()) {
        _ if levels.is_some_and(<[_]>::is_empty) => None,
        None => Some("level not recorded"),
        Some(asked) => Some(levels.map_or(asked, |all| level_on(all, asked))),
    };
    Some(Model {
        name: name.into(),
        level: level.map(Into::into),
    })
}

pub fn role(role: &Role) -> &str {
    match role {
        Role::Lead => "lead",
        Role::Implementer => "writer",
        Role::Reader => "reader",
        Role::Reviewer => "reviewer",
        Role::Verifier => "verifier",
        Role::Qa => "QA",
        Role::Other(word) => word,
    }
}

/// A status in a word.
pub fn state(status: &Status) -> &str {
    match status {
        Status::Queued => "queued",
        Status::Starting => "starting",
        Status::Working => "working",
        Status::Stalled => "stalled",
        Status::Idle => "idle",
        Status::Done => "done",
        Status::Failed => "failed",
        Status::Cancelled => "cancelled",
        Status::Waiting => "needs you",
        Status::Parked => "paused",
        Status::Other(word) => word,
    }
}

/// Where a pull request is, in the merge train's words made plain.
pub fn pr_state(state: &str) -> &str {
    match state {
        "reviewing" => "in review",
        "rebasing" => "updating with the latest changes",
        "ci" => "in CI",
        "needs_rebase" => "needs updating with the latest changes",
        "ci_failed" => "CI failed",
        "abandoned" => "closed",
        other => other,
    }
}

/// A branch without the part fleetd names it by: the hub calls a writer's "<prefix>T12-<words>".
pub fn branch(name: &str) -> &str {
    let last = name.rsplit('/').next().unwrap_or(name);
    let slug = last.strip_prefix('T').and_then(|r| {
        let rest = r.trim_start_matches(|c: char| c.is_ascii_digit());
        rest.strip_prefix('-').filter(|_| rest.len() < r.len())
    });
    slug.filter(|s| !s.is_empty()).unwrap_or(name)
}

/// The computer of fleetd's that an agent runs on, from "4/8".
pub fn computer(size: &str) -> String {
    let (cpu, memory) = size.split_once('/').unwrap_or((size, "?"));
    format!("{OURS} · {cpu} CPU · {memory} GB")
}

/// Where an agent runs that isn't on a machine of the person's.
pub const OURS: &str = "fleetd’s computers";

#[cfg(test)]
mod tests {
    use link::json::Json;
    use link::wire::Wire;

    use super::*;

    #[test]
    fn a_time_that_goes_on() {
        let at = [0, 999, 42_000, 252_000, 599_999, 2_460_000, 4_320_000, 3 * 86_400_000];
        let want = ["now", "now", "42s", "4m 12s", "9m 59s", "41m", "1h 12m", "3d"];
        assert_eq!(at.map(tick), want);
        assert_eq!([7, 1204, 1_000_000].map(grouped), ["7", "1,204", "1,000,000"]);
    }

    fn rows(key: &str) -> Vec<Vec<Json<'static>>> {
        let all = Json::parse_str(include_str!("words.json")).unwrap();
        let rows = all.get(key).and_then(Json::items).unwrap();
        rows.map(|r| r.items().unwrap().collect()).collect()
    }

    fn text(j: Json<'_>) -> Option<String> {
        j.str().map(Into::into)
    }

    fn same<T: PartialEq + std::fmt::Debug>(all: impl Iterator<Item = (String, T, T)>) {
        let mut n = 0;
        let wrong: Vec<String> = all
            .inspect(|_| n += 1)
            .filter(|(_, ours, today)| ours != today)
            .map(|(of, ours, today)| format!("{of}\n   now {ours:?}\n today {today:?}"))
            .collect();
        assert!(n > 5 && wrong.is_empty(), "{} of {n} differ:\n{}", wrong.len(), wrong.join("\n"));
    }

    #[test]
    fn agents_read_as_they_do_today() {
        same(rows("lanes").into_iter().map(|r| {
            let lane = Lane::wire(r[0]).unwrap();
            let line = describe(&lane, r[1].bool().unwrap());
            let tone = match line.tone {
                Tone::Quiet => "quiet",
                Tone::Loud => "loud",
                Tone::Warning => "warning",
                Tone::Danger => "danger",
            };
            let waits = match lane.status {
                Status::Idle => ci_waits(lane.reason.as_deref()),
                _ => Vec::new(),
            };
            let waits: Vec<_> = waits
                .into_iter()
                .map(|w| {
                    let (n, of) = w.done.unzip();
                    let on = match w.on {
                        On::Merge => "merge",
                        On::Checks => "checks",
                        On::Run => "run",
                    };
                    (Some(w.url), w.pr, Some(on.to_string()), n, of)
                })
                .collect();
            let ours = (
                line.words.clone(),
                line.machine.clone(),
                tone.to_string(),
                (line.thinking, line.since.map(|s| s as f64), line.own),
                wait_words(&lane, &line),
                waits,
            );
            let num = |j: Json<'_>| j.f64().map(|n| n as u64);
            let today_waits = r[9].items().unwrap().map(|w| {
                let w: Vec<_> = w.items().unwrap().collect();
                (text(w[0]), num(w[1]), text(w[2]), num(w[3]), num(w[4]))
            });
            // Two of today's slips aren't copied: a plural, and a short word with its long line still after it.
            let words = |j| text(j).map(|w| w.replace("computeres", "computers"));
            let short = words(r[8]).map(|w| match w.starts_with("an admin ") {
                true => "an admin".into(),
                false => w,
            });
            let today = (
                words(r[2]).unwrap(),
                text(r[3]),
                text(r[4]).unwrap(),
                (r[5].bool().unwrap(), r[6].f64(), r[7].bool().unwrap()),
                short,
                today_waits.collect(),
            );
            (r[0].raw().to_string(), ours, today)
        }));
    }

    #[test]
    fn times_and_merges_read_as_they_do_today() {
        same(rows("times").into_iter().map(|r| {
            let ms = r[0].f64().unwrap() as i64;
            let ours = [waited_words(ms), elapsed(ms), worked_for(ms)];
            (ms.to_string(), ours, [1, 2, 3].map(|i| text(r[i]).unwrap()))
        }));
        same(rows("merges").into_iter().map(|r| {
            let (state, place) = (text(r[0]), r[1].f64().map(|n| n as u32));
            let ours = merge_words(3, state.as_deref(), place);
            (format!("{state:?} {place:?}"), ours, text(r[2]).unwrap())
        }));
    }

    #[test]
    fn models_read_as_they_do_today() {
        let bare = r#"{"laneId":"a","title":"x","role":"implementer","status":"working","threadRef":{"machineId":"m","threadId":"t"}}"#;
        let bare = Lane::wire(Json::parse_str(bare).unwrap()).unwrap();
        same(rows("models").into_iter().map(|r| {
            let of = |role| {
                let lane = Lane {
                    role,
                    model: text(r[0]),
                    model_name: text(r[1]),
                    effort: text(r[2]),
                    ..bare.clone()
                };
                model(&lane).map(|m| m.whole())
            };
            let id = text(r[0]);
            let ours = (of(Role::Implementer), of(Role::Reviewer), whole_id(id.as_deref()).map(String::from));
            let name = format!("{} {} {}", r[0].raw(), r[1].raw(), r[2].raw());
            (name, ours, (text(r[3]), text(r[4]), text(r[5])))
        }));
    }

    #[test]
    fn a_start_says_how_long_it_usually_takes() {
        let act = |more: &str| {
            let raw = format!(
                r#"{{"laneId":"a","title":"x","role":"implementer","status":"starting","live":{{"laneId":"a",
                "status":"starting","activity":{{"since":"1970-01-01T00:00:00.000Z","activity":{{"kind":"starting",
                "text":"Starting its computer","startedAt":"1970-01-01T00:00:00.000Z"{more}}}}}}}}}"#
            );
            let lane = Lane::wire(Json::parse_str(&raw).unwrap()).unwrap();
            move |at| describe(&lane, false).at(at).words
        };
        let usual = act(r#","usualMs":21000"#);
        assert_eq!(usual(4_000), "starting its computer · usually about 20 seconds");
        assert_eq!(usual(40_000), "starting its computer · longer than usual");
        assert_eq!(usual(130_000), "starting its computer · longer than usual, 2 min so far");
        let first = act("");
        assert_eq!(first(4_000), "starting its computer");
        assert_eq!(first(70_000), "starting its computer · 1 min so far");
        let failed = act(r#","usualMs":21000,"failed":{"reason":"No room"}"#);
        assert_eq!(failed(4_000), "starting its computer");
        let about = |usual| start_wait(0, Some(usual)).unwrap();
        assert_eq!(
            [1_000, 57_400, 57_500, 89_999, 90_000, 200_000].map(about),
            ["5 seconds", "55 seconds", "1 minute", "1 minute", "2 minutes", "3 minutes"].map(|a| format!("usually about {a}"))
        );
    }

    #[test]
    fn a_wait_says_how_long() {
        let mut line = Line::new("running its tests", Tone::Quiet);
        (line.since, line.own) = (Some(0), true);
        assert_eq!(line.clone().at(STUCK - 1).words, "running its tests · 59 min");
        assert_eq!(line.at(STUCK + 60_000).tone, Tone::Warning);
        assert_eq!(branch("fleetd/T12-receipt-dates"), "receipt-dates");
        assert_eq!(branch("topic/x"), "topic/x");
    }
}
