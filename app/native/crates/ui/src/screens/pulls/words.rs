//! What is said of a pull request: where it is on its way to main, its checks and reviews, and who wrote it. State
//! first, in plain words, and never the hub's own names for them. Today's app's `prs/words.ts` and `councilWords.ts`.

use std::borrow::Cow;

use link::calls::pulls::{
    Check, Checks, Council, Finding, Lane, Limit, One, Queue, Review, Row, Writer,
};

use crate::words;

/// How a state is coloured.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    NeedsYou,
    Failed,
    Working,
    Quiet,
    Idle,
    Done,
}

/// Words with their tone.
#[derive(Clone, Debug, PartialEq)]
pub struct Hint {
    pub text: String,
    pub tone: Tone,
}

fn hint(text: impl Into<String>, tone: Tone) -> Hint {
    Hint {
        text: text.into(),
        tone,
    }
}

/// Where one stands: a word or two for a row, a sentence for its page.
#[derive(Clone, Debug, PartialEq)]
pub struct Stand {
    pub word: String,
    pub sentence: String,
    pub tone: Tone,
}

fn stand(word: &str, sentence: impl Into<String>, tone: Tone) -> Stand {
    Stand {
        word: word.into(),
        sentence: sentence.into(),
        tone,
    }
}

/// The site a repository is on, by its name: other sites than GitHub stand before the owner.
pub fn host(repo: &str) -> &'static str {
    let on = |site: &str| repo.strip_prefix(site).is_some_and(|r| r.starts_with('/'));
    if on("git.cafe") {
        "GitCafe"
    } else if on("origin.cursor.com") {
        "Origin"
    } else {
        "GitHub"
    }
}

pub fn github(repo: &str) -> bool {
    host(repo) == "GitHub"
}

/// "acme/storefront#11"
pub fn full_ref(repo: &str, number: u32) -> String {
    match repo.split_once('/') {
        Some((_, path)) if !github(repo) => format!("{path}#{number} on {}", host(repo)),
        _ => format!("{repo}#{number}"),
    }
}

/// "storefront#11": the project names its owner.
pub fn short_ref(repo: &str, number: u32) -> String {
    if github(repo) {
        format!("{}#{number}", name(repo))
    } else {
        full_ref(repo, number)
    }
}

pub fn name(repo: &str) -> &str {
    repo.rsplit('/').next().unwrap_or(repo)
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

/// The hub's words with an "s" where there are more than one.
pub fn many(n: u32, one: &str) -> String {
    format!("{n} {one}{}", if n == 1 { "" } else { "s" })
}

/// GitHub closes one that landed in a batch; the train's own word counts then.
pub fn merged(r: &Row) -> bool {
    let landed = r.queue.as_ref().is_some_and(|q| q.state == "merged");
    r.state == "merged" || (r.state == "closed" && landed)
}

pub fn open(r: &Row) -> bool {
    !merged(r) && (r.state == "open" || r.state == "draft")
}

/// Whom a ready one that the train leaves alone waits for: you, or somebody to let it go.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Waits {
    You,
    Held,
}

pub fn waits_on(q: Option<&Queue>) -> Option<Waits> {
    let q = q.filter(|q| q.state == "ready")?;
    let held = q.held_for.as_deref()?;
    Some(if held == "person" { Waits::You } else { Waits::Held })
}

/// Its place in the line, from 0, while it waits in one.
pub fn place(q: &Queue) -> Option<u32> {
    q.position
        .filter(|_| matches!(q.state.as_str(), "queued" | "reviewing" | "ready"))
}

/// A state of the train: the word for a row, and its move in the history.
fn queue_words(state: &str) -> Option<(&'static str, &'static str, Tone)> {
    Some(match state {
        "queued" => ("waiting to merge", "Lined up to merge", Tone::Working),
        "reviewing" => ("in review", "Went to review", Tone::Working),
        "ready" => ("ready to merge", "Ready to merge", Tone::Working),
        "rebasing" => ("updating", "Updating to the latest main", Tone::Working),
        "ci" => ("final checks", "Final checks started", Tone::Working),
        "merging" => ("merging", "Merging", Tone::Working),
        "merged" => ("merged", "Merged", Tone::Done),
        "needs_rebase" => ("conflicts", "Conflicted with main", Tone::Failed),
        "ci_failed" => ("checks failed", "Checks failed", Tone::Failed),
        "refused" => ("not merged", "Turned away", Tone::Failed),
        "abandoned" => ("dropped", "Dropped", Tone::Idle),
        _ => return None,
    })
}

/// A step of its history; none for a state this app doesn't know.
pub fn step(to: &str) -> Option<&'static str> {
    queue_words(to).map(|w| w.1)
}

fn queue_sentence(q: &Queue) -> String {
    let line = match place(q) {
        Some(at) if q.length > 1 => format!(", {} of {} in line", ordinal(at + 1), q.length),
        Some(_) => ", next in line".into(),
        None => String::new(),
    };
    match q.state.as_str() {
        "queued" => format!("Waiting to merge{line}."),
        "reviewing" => format!("In review{line}."),
        "ready" => format!("Ready to merge{line}."),
        "rebasing" => "Updating to the latest main before it merges.".into(),
        "ci" => "Running its checks on the latest main before it merges.".into(),
        "merging" => "Merging now.".into(),
        "merged" => "Merged.".into(),
        "needs_rebase" => "Conflicts with main.".into(),
        "ci_failed" => "Checks failed, so it won't merge until they pass.".into(),
        "refused" => "Turned away before merging.".into(),
        "abandoned" => "Dropped. It won't merge.".into(),
        _ => "Open.".into(),
    }
}

/// Where it is on its way to main: its site's state, then the train's for an open one.
pub fn stands(r: &Row) -> Stand {
    if merged(r) {
        return stand("merged", "Merged.", Tone::Done);
    }
    let plain = || stand("open", "Open.", Tone::Quiet);
    match r.state.as_str() {
        "closed" => return stand("closed", "Closed without merging.", Tone::Idle),
        // The train's word is an earlier one's: it was opened again.
        _ if r.queue.as_ref().is_some_and(|q| q.state == "merged") => return plain(),
        "draft" => return stand("draft", "A draft, not ready for review yet.", Tone::Quiet),
        _ => {}
    }
    // A review stopped at a limit waits for a person, whatever the train says.
    if let Some(c) = council(r).filter(|c| c.verdict == "needs-you") {
        return stand("round limit", stopped(&c), Tone::NeedsYou);
    }
    let Some(q) = &r.queue else { return plain() };
    let Some((word, _, tone)) = queue_words(&q.state) else {
        return plain();
    };
    if q.state == "ci" && r.checks.as_ref().is_some_and(|c| c.state == "none") {
        return stand("preparing to merge", "Preparing to merge.", tone);
    }
    match waits_on(Some(q)) {
        Some(Waits::You) => {
            let says = format!("Waiting for you to merge on {}.", host(&r.repo));
            return stand("yours to merge", says, Tone::NeedsYou);
        }
        Some(Waits::Held) => {
            let says = "Held until someone lets it merge.";
            return stand("held", says, Tone::NeedsYou);
        }
        None => {}
    }
    if q.state == "reviewing" {
        if let Some(held) = held(r) {
            let says = format!("Changes requested: {}.", held.text);
            return stand("changes requested", says, held.tone);
        }
        if let Some(why) = q.reason.as_ref().filter(|r| r.starts_with("Recovery needed:")) {
            return stand("blocked", why.clone(), Tone::Failed);
        }
    }
    stand(word, queue_sentence(q), tone)
}

pub const URGENT: &str =
    "A person moved it ahead of other work. Its reviews and checks still have to pass before it merges.";
pub const MARK_URGENT: &str = "Move it ahead of other work. Its reviews and checks still have to pass.";
pub const UNMARK_URGENT: &str = "Back to its normal place in line.";

/// Whether a person can mark it urgent, or take that back: open, and not on its way in this moment.
pub fn can_hurry(r: &Row) -> bool {
    if r.urgent {
        return open(r);
    }
    let movable = |q: &Queue| {
        matches!(
            q.state.as_str(),
            "queued" | "reviewing" | "ready" | "rebasing" | "ci" | "needs_rebase" | "ci_failed"
        )
    };
    r.state == "open" && r.queue.as_ref().is_some_and(movable)
}

/// What a list is missing whose site didn't answer. Checks come only from there: with some the list is an earlier one.
pub fn unanswered<'a>(mut rows: impl Iterator<Item = &'a Row>, host: &str) -> String {
    if rows.any(|r| r.checks.is_some()) {
        format!("{host} didn’t answer just now, so checks and reviews may be out of date.")
    } else {
        format!("{host} couldn’t be reached, so these are only the PRs fleetd made, without checks.")
    }
}

/// "All 9 checks passed", "2 checks failed"; none when none ran.
pub fn checks_word(c: &Checks) -> Option<Hint> {
    Some(match (c.failed, c.pending, c.passed) {
        (0, 0, 0) => return None,
        (0, 0, 1) => hint("1 check passed", Tone::Done),
        (0, 0, n) => hint(format!("All {n} checks passed"), Tone::Done),
        (0, n, _) => hint(format!("{} running", many(n, "check")), Tone::Working),
        (n, ..) => hint(format!("{} failed", many(n, "check")), Tone::Failed),
    })
}

/// The same beside an icon that says they are checks: "2 failed".
pub fn checks_short(c: &Checks) -> Option<Hint> {
    Some(match (c.failed, c.pending, c.passed) {
        (0, 0, 0) => return None,
        (0, 0, n) => hint(format!("{n} passed"), Tone::Done),
        (0, n, _) => hint(format!("{n} running"), Tone::Working),
        (n, ..) => hint(format!("{n} failed"), Tone::Failed),
    })
}

/// "7 passed · 2 failed · 1 running"
pub fn checks_all(c: &Checks) -> String {
    let parts = [(c.passed, "passed"), (c.failed, "failed"), (c.pending, "running")];
    let some = parts.iter().filter(|p| p.0 > 0);
    some.map(|(n, w)| format!("{n} {w}")).collect::<Vec<_>>().join(" · ")
}

/// A check's word: its site's own where that says more ("skipped", "timed out").
pub fn check_word(c: &Check) -> Hint {
    let own = c.conclusion.as_ref().map(|w| w.replace('_', " "));
    let unless = |plain: &str, short: &str| {
        let own = own.clone().filter(|w| w != plain);
        own.unwrap_or_else(|| short.into())
    };
    match c.state.as_str() {
        "failing" => hint(unless("failure", "failed"), Tone::Failed),
        "pending" => hint("running", Tone::Working),
        "passing" => hint(unless("success", "passed"), Tone::Done),
        _ => hint(own.unwrap_or_else(|| "didn't run".into()), Tone::Idle),
    }
}

/// Failed first, then running, then passed, then the rest; each as their site has them.
pub fn sorted(checks: &[Check]) -> Vec<&Check> {
    let mut all: Vec<_> = checks.iter().collect();
    all.sort_by_key(|c| match c.state.as_str() {
        "failing" => 0,
        "pending" => 1,
        "passing" => 2,
        "none" => 3,
        _ => 4,
    });
    all
}

/// How long a check took, once it ended.
pub fn took(c: &Check) -> Option<String> {
    let ms = c.ended?.0 - c.started?.0;
    (ms >= 0).then(|| duration(ms))
}

/// "1h 05m", "14m", "40s"
pub fn duration(ms: i64) -> String {
    let s = (ms.max(0) + 500) / 1000;
    match s {
        ..60 => format!("{s}s"),
        60..3600 => format!("{}m", s / 60),
        _ => format!("{}h {:02}m", s / 3600, s % 3600 / 60),
    }
}

/// A size of a change: "940", "1.2k", "20k".
pub fn stat(n: u32) -> String {
    match n {
        ..1000 => n.to_string(),
        1000..10_000 => format!("{:.1}k", f64::from(n / 100) / 10.0).replace(".0k", "k"),
        _ => format!("{}k", (n + 500) / 1000),
    }
}

/// Open findings and people who asked for changes. That it has an author doesn't say that anyone is on it.
fn held(r: &Row) -> Option<Hint> {
    let must = |f: &&Finding| f.bucket == "must" && f.state.as_deref() != Some("fixed");
    let open = r.council.as_ref().map_or(0, |c| c.findings.iter().filter(must).count());
    let n = (open as u32).max(r.review.blocking.unwrap_or(0));
    let people = r.review.people.unwrap_or(0);
    let hold = format!("{} review hold", host(&r.repo));
    let parts = [
        (n > 0).then(|| many(n, "open finding")),
        (people > 0).then(|| many(people, &hold)),
    ];
    let parts: Vec<_> = parts.into_iter().flatten().collect();
    (!parts.is_empty()).then(|| hint(parts.join(" · "), Tone::Failed))
}

/// What people decided on the site, from their latest reviews.
fn decided(entries: &[Review]) -> Option<&'static str> {
    let vote = |e: &&Review| {
        e.agent.is_none()
            && e.blocking.is_none()
            && matches!(e.verdict.as_str(), "approved" | "changes_requested" | "dismissed")
    };
    let mut last: Vec<&Review> = Vec::new();
    for e in entries.iter().filter(vote) {
        match last.iter_mut().find(|l| l.login == e.login) {
            Some(l) if l.at < e.at => *l = e,
            Some(_) => {}
            None => last.push(e),
        }
    }
    let all = ["changes_requested", "approved", "dismissed"];
    all.into_iter().find(|v| last.iter().any(|e| e.verdict == *v))
}

fn on_site(r: &Row, entries: Option<&[Review]>) -> Option<Hint> {
    let asked = r.queue.is_none() && r.review.state == "pending";
    let said = r.review.github.as_deref().or(asked.then_some("pending"));
    let site = host(&r.repo);
    Some(match said.or_else(|| decided(entries?))? {
        "pending" => hint(format!("Review required on {site}"), Tone::Working),
        "approved" => hint(format!("Approved on {site}"), Tone::Done),
        "changes_requested" => hint("Changes requested", Tone::Failed),
        "dismissed" => hint("Review dismissed", Tone::Quiet),
        _ => return None,
    })
}

/// Its reviews in a few words. What reviewers report is progress; only the workspace's verdict approves.
pub fn reviews(r: &Row, entries: Option<&[Review]>) -> Option<Hint> {
    let c = council(r);
    let held = held(r);
    let state = r.review.state.as_str();
    let required = || hint(format!("Review required on {}", host(&r.repo)), Tone::Working);
    if let Some(c) = &c {
        if c.verdict == "needs-you" {
            return Some(hint(c.short.clone(), Tone::NeedsYou));
        }
        if c.verdict == "reviewing" {
            let done = |l: &&Lane| matches!(l.verdict.as_str(), "approved" | "blocked" | "reported");
            let progress = format!("{} of {}", c.lanes.iter().filter(done).count(), c.lanes.len());
            // A reason of the workspace's own to wait is worth more than "Reviewing".
            let mut says = match c.short.as_str() {
                short if c.lanes.is_empty() => short.to_string(),
                "Reviewing" => format!("{progress} reported"),
                short => format!("{short} · {progress}"),
            };
            let site = on_site(r, entries);
            if let Some(site) = &site {
                says = format!("{says} · {}", site.text);
            }
            let failed = held.is_some() || site.is_some_and(|s| s.tone == Tone::Failed);
            return Some(hint(says, if failed { Tone::Failed } else { Tone::Working }));
        }
    }
    if held.is_some() {
        return held;
    }
    if state == "changes_requested" {
        return Some(hint("Changes requested", Tone::Failed));
    }
    if let Some(c) = &c {
        return Some(if c.verdict == "approved" && state == "pending" {
            required()
        } else {
            hint(c.short.clone(), verdict_tone(c))
        });
    }
    if state == "approved" && r.queue.is_none() && r.review.needed == 0 && r.review.done == 0 {
        return Some(hint(format!("Approved on {}", host(&r.repo)), Tone::Done));
    }
    if let Some(site) = on_site(r, entries) {
        return Some(site);
    }
    if r.queue.is_some() && !open(r) {
        let some = entries.is_some_and(|e| !e.is_empty());
        let says = if some { "Review not confirmed" } else { "Not recorded" };
        return Some(hint(says, Tone::Quiet));
    }
    match state {
        "approved" => Some(hint("Review not confirmed", Tone::Quiet)),
        "pending" => Some(hint("Review pending", Tone::Working)),
        _ => None,
    }
}

fn verdict_tone(c: &Council) -> Tone {
    match c.verdict.as_str() {
        "needs-you" => Tone::NeedsYou,
        "fixing" => Tone::Failed,
        "approved" => Tone::Done,
        _ => Tone::Working,
    }
}

/// The verdict as it may be read: a stopped review on a finished one is history, and an approval that its own votes and
/// findings don't bear out isn't one.
pub fn council(r: &Row) -> Option<Cow<'_, Council>> {
    let c = r.council.as_deref()?;
    let unsure = |mut c: Council| {
        c.verdict = "unknown".into();
        c.short = "Review not confirmed".into();
        c.line = "Review outcome not confirmed.".into();
        Some(Cow::Owned(c))
    };
    let (approved, fixing) = (c.verdict == "approved", c.verdict == "fixing");
    if c.verdict == "needs-you" && (r.state == "closed" || merged(r)) {
        let mut c = c.clone();
        c.ask = None;
        c.verdict = "stopped".into();
        c.short = "Review stopped".into();
        c.line = "Review stopped.".into();
        return Some(Cow::Owned(c));
    }
    // An old hub made up both the reviewers' names and their votes.
    if (approved || fixing) && !c.current && !c.lanes.iter().any(|l| l.task.is_some()) {
        let mut c = c.clone();
        c.lanes.clear();
        c.findings.iter_mut().for_each(|f| f.by.clear());
        return unsure(c);
    }
    let must = |f: &Finding| f.bucket == "must" && f.state.as_deref() != Some("fixed");
    let borne = c.current
        && !c.lanes.is_empty()
        && c.lanes.iter().all(|l| l.verdict == "approved")
        && r.review.blocking.unwrap_or(0) == 0
        && !c.findings.iter().any(must);
    if approved && !borne {
        return unsure(c.clone());
    }
    if fixing {
        let mut c = c.clone();
        c.line = "Changes requested.".into();
        return Some(Cow::Owned(c));
    }
    Some(Cow::Borrowed(c))
}

/// Why a review stopped: the limit it met.
pub fn stopped(c: &Council) -> String {
    match &c.ask {
        Some(ask) if ask.limit == "rounds" => {
            format!("Stopped after {} rounds of review.", c.rounds)
        }
        Some(ask) => ask.why.clone(),
        None => c.line.clone(),
    }
}

/// A choice's button.
pub fn choice(ask: &Limit, id: &str) -> String {
    let own = ask.choices.iter().find(|c| c.id == id);
    match own.map_or("", |c| c.label.as_str()) {
        "" => match id {
            "round" => "One more round".into(),
            "merge" => "Merge as is".into(),
            _ => id.into(),
        },
        label => label.into(),
    }
}

/// A reviewer's chip, and its hover.
pub fn lane_name(l: &Lane) -> String {
    let model = if l.model.is_empty() { "Model not recorded" } else { &l.model };
    let said = matches!(l.verdict.as_str(), "unavailable" | "reported").then_some(&*l.verdict);
    let parts = [Some(model), l.effort.as_deref(), said];
    parts.into_iter().flatten().collect::<Vec<_>>().join(" · ")
}

pub fn lane_words(l: &Lane) -> String {
    let said = if l.verdict == "blocked" { "must fix" } else { &l.verdict };
    let parts = [l.company.as_str(), said];
    let some = parts.into_iter().filter(|p| !p.is_empty());
    some.collect::<Vec<_>>().join(" · ")
}

/// The groups of findings by what becomes of them; one of a kind this app doesn't know stays in sight.
pub const GROUPS: [(&str, &str); 4] = [
    ("must", "Must fix"),
    ("followup", "Follow-up"),
    ("other", "Other findings"),
    ("note", "Notes"),
];

pub fn group(f: &Finding) -> &'static str {
    let known = GROUPS.iter().find(|g| g.0 == f.bucket);
    known.map_or("other", |g| g.0)
}

/// Where a finding is: "apply.ts:57", and whole.
pub fn finding_place(f: &Finding) -> Option<(String, String)> {
    let at = f.at.as_deref().filter(|a| !a.is_empty());
    let (path, line) = match at.and_then(|a| a.rsplit_once(':')) {
        Some((path, lines)) if lines.starts_with(|c: char| c.is_ascii_digit()) => {
            (Some(path), lines.split('-').next())
        }
        _ => (at, None),
    };
    let path = f.path.as_deref().or(path).filter(|p| !p.is_empty())?;
    let line = f.line.map(|n| n.to_string()).or(line.map(String::from));
    let end = line.map_or(String::new(), |n| format!(":{n}"));
    Some((format!("{}{end}", name(path)), format!("{path}{end}")))
}

/// "A writer (high)", or "sam on GitHub"; none when the hub knows neither.
pub fn author(a: &Writer, repo: &str) -> Option<String> {
    let Some(role) = &a.role else {
        let login = a.login.as_ref()?;
        return Some(format!("{login} on {}", host(repo)));
    };
    let who = match role.as_str() {
        "lead" => "The lead",
        "implementer" => "A writer",
        "reader" => "A reader",
        "reviewer" => "A reviewer",
        "verifier" => "A verifier",
        "qa" => "A QA agent",
        _ => "An agent",
    };
    Some(match &a.profile {
        Some(profile) => format!("{who} ({profile})"),
        None => who.into(),
    })
}

/// A report outlives its agent: its counts tell it from a person's review.
fn report(r: &Review) -> bool {
    r.agent.is_some() || r.blocking.is_some()
}

pub fn reviewer(r: &Review, repo: &str) -> String {
    if report(r) {
        return "Reviewer".into();
    }
    format!("{} on {}", r.login.as_deref().unwrap_or("Someone"), host(repo))
}

pub fn verdict(r: &Review) -> Hint {
    match r.verdict.as_str() {
        "approved" | "commented" if report(r) => hint("reported", Tone::Quiet),
        "approved" => hint("approved", Tone::Done),
        "changes_requested" => hint("asked for changes", Tone::Failed),
        "commented" => hint("commented", Tone::Quiet),
        "dismissed" => hint("dismissed", Tone::Idle),
        _ => hint("reviewed", Tone::Quiet),
    }
}

/// "2 blocking, 1 suggestion"
pub fn found(r: &Review) -> String {
    let (must, more) = (r.blocking.unwrap_or(0), r.suggested.unwrap_or(0));
    let parts = [
        (must > 0).then(|| format!("{must} blocking")),
        (more > 0).then(|| many(more, "suggestion")),
    ];
    parts.into_iter().flatten().collect::<Vec<_>>().join(", ")
}

/// The hub's words as a sentence.
pub fn sentence(words: &str) -> String {
    let mut chars = words.chars();
    let first = chars.next().map(|c| c.to_uppercase().to_string());
    let end = if words.ends_with(['.', '!', '?']) { "" } else { "." };
    format!("{}{}{end}", first.unwrap_or_default(), chars.as_str())
}

/// "09:46" today, "Sat 09:46" this week, "12 Oct" before.
pub fn when(at: i64, now: i64, h24: bool) -> String {
    match words::day(now) - words::day(at) {
        0 => words::clock(at, h24),
        1..6 => format!("{} {}", words::weekday(at), words::clock(at, h24)),
        _ => words::date(at, now),
    }
}

/// Why the train holds it or sent it back, without its own tag and code marks.
pub fn why(r: &Row) -> Option<String> {
    let said = r.queue.as_ref()?.reason.as_ref()?.trim().replace('`', "");
    let said = said.strip_prefix("held: ").map(String::from).unwrap_or(said);
    (!said.is_empty()).then_some(said)
}

/// The title, or its number while it has none.
pub fn title(r: &Row) -> Cow<'_, str> {
    if r.title.is_empty() {
        format!("#{}", r.number).into()
    } else {
        (&r.title).into()
    }
}

/// "acme/storefront#11 · its branch → main"
pub fn whereabouts(r: &Row, one: Option<&One>) -> String {
    let of = full_ref(&r.repo, r.number);
    match (&r.branch, one.and_then(|o| o.base.as_ref())) {
        (Some(branch), Some(base)) => format!("{of} · {branch} → {base}"),
        (Some(branch), None) => format!("{of} · {branch}"),
        _ => of,
    }
}
