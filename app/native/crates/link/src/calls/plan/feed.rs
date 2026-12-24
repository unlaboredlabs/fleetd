//! What happened, as lines: which of the hub's events a bot's history shows and in what words, and the rows they are
//! laid out as (days, the mark under what came since the person last looked, runs of one thing folded into one row).
//! The rules are today's app's (`screens/activity/model.ts`). One differs: every line that names something opens it,
//! an order and a decision too.

use super::decisions::key_words;
use crate::json::Json;
use crate::model::BotId;
use crate::wire::{Time, Wire};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Kind {
    Agents,
    Reviews,
    Merges,
    Asks,
    Messages,
    Other,
}

impl Kind {
    pub const ALL: [Kind; 6] = [
        Kind::Agents,
        Kind::Reviews,
        Kind::Merges,
        Kind::Asks,
        Kind::Messages,
        Kind::Other,
    ];

    pub fn word(self) -> &'static str {
        match self {
            Kind::Agents => "Agents",
            Kind::Reviews => "Reviews",
            Kind::Merges => "Merges",
            Kind::Asks => "Asks you",
            Kind::Messages => "DMs",
            Kind::Other => "Other",
        }
    }

    fn types(self) -> &'static [&'static str] {
        match self {
            Kind::Agents => &[
                "task.started",
                "task.completed",
                "task.failed",
                "task.cancelled",
            ],
            Kind::Reviews => &["review.verdict"],
            Kind::Merges => &[
                "change.queued",
                "change.needs_rebase",
                "change.ci_failed",
                "change.refused",
                "pr.merged",
                "pr.merged_outside",
            ],
            Kind::Asks => &["request.opened", "request.updated"],
            Kind::Messages => &[MESSAGED],
            Kind::Other => &[
                ACTIVITY,
                "workstream.created",
                "workstream.done",
                "project.fetch_failed",
                "decision.recorded",
                "agents.cap",
                "key.paired",
            ],
        }
    }

    fn of(kind: &str) -> Option<Kind> {
        Kind::ALL.into_iter().find(|k| k.types().contains(&kind))
    }
}

const MESSAGED: &str = "agent.messaged";
const ACTIVITY: &str = "chat.activity";

/// The types to read for one kind, or for all of them. A hub that doesn't know a type refuses the whole read, so what
/// it can't do is left out.
pub fn types(only: Option<Kind>, features: &[String]) -> impl Iterator<Item = &'static str> {
    let has = |f: &str| features.iter().any(|x| x == f);
    let (messages, activity) = (has("agent_messages"), has("chat_activity"));
    Kind::ALL
        .into_iter()
        .filter(move |k| only.is_none_or(|o| o == *k))
        .flat_map(|k| k.types().iter().copied())
        .filter(move |t| (messages || *t != MESSAGED) && (activity || *t != ACTIVITY))
}

/// Whether to read the hub's own events with the bot's: a device paired is Other.
pub fn hub_wide(only: Option<Kind>) -> bool {
    only.is_none_or(|k| k == Kind::Other)
}

/// What a line's icon draws.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Icon {
    Started,
    Finished,
    Failed,
    Cancelled,
    Review,
    Queued,
    Merged,
    SentBack,
    Refused,
    Approval,
    Secret,
    Answered,
    Order,
    OrderDone,
    Decision,
    Warning,
    Device,
    Cap,
    Message,
    Memory,
    Setup,
    Connection,
    Vault,
    Activity,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Tone {
    NeedsYou,
    Failed,
    Done,
    Quiet,
}

/// What a line opens.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Open {
    Agent(String),
    Order(String),
    /// The repository as today's links name it, and the number.
    Pull(String, u64),
    /// What was decided, at this one.
    Decisions(Option<String>),
    /// The messages between agents, at this one.
    Messages(Option<String>),
    /// A request, by its id.
    Request(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Undo {
    pub id: String,
    pub of: Undoes,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Undoes {
    Memory,
    /// Several rules at once, each to be undone alone too.
    Refreshed,
    Setup,
}

/// Lines beside each other with one of these fold into one row.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Run {
    /// Agents of an order.
    Started(String),
    /// Of a pull request ("#31"), or of an order when it isn't known; and what tells it from others.
    Reviews(Option<String>, String),
    SentBack(String),
    /// What it asks for, and its id.
    Request(String, String),
    /// Everyone in it, by id, in order.
    Messages(Vec<String>),
}

fn plural(n: u64, one: &str) -> String {
    format!("{n} {one}{}", if n == 1 { "" } else { "s" })
}

impl Run {
    pub fn label(&self, n: usize) -> String {
        let n = n as u64;
        match self {
            Run::Started(_) => format!("{} started", plural(n, "agent")),
            Run::Reviews(pull, _) => {
                let of = pull.as_deref().unwrap_or("one PR");
                format!("{} of {of}", plural(n, "review"))
            }
            Run::SentBack(_) => format!("Sent back {}", plural(n, "time")),
            Run::Request(what, _) => what.clone(),
            Run::Messages(who) => format!("{} · {}", plural(n, "DM"), who.join(" ↔ ")),
        }
    }
}

/// One event in words. An id in `text` or `detail` is said by its name on screen (`refs::named`).
#[derive(Clone, Debug, PartialEq, Hash)]
pub struct Line {
    pub seq: u64,
    pub at: i64,
    pub kind: Kind,
    pub icon: Icon,
    pub tone: Tone,
    /// What happened: "Agent finished".
    pub text: String,
    /// A step stronger than a quiet line, without asking anything of the person.
    pub strong: bool,
    /// Its task's title, the reason, the command.
    pub detail: String,
    pub open: Option<Open>,
    pub run: Option<Run>,
    pub undo: Option<Undo>,
    /// It says itself that it was undone.
    pub undone: bool,
    /// The id of the earlier change this one took back.
    pub undoes: Option<String>,
}

struct Data<'a>(Json<'a>);

impl<'a> Data<'a> {
    fn of(j: Option<Json<'a>>) -> Self {
        Data(j.unwrap_or(Json::NULL))
    }
    fn str(&self, key: &str) -> Option<String> {
        let s = self.0.get(key)?.str()?;
        (!s.is_empty()).then(|| s.into())
    }
    fn is(&self, key: &str, word: &str) -> bool {
        self.0
            .get(key)
            .and_then(Json::str)
            .is_some_and(|s| s == word)
    }
    fn yes(&self, key: &str) -> bool {
        self.0.get(key).and_then(Json::bool) == Some(true)
    }
    fn num(&self, key: &str) -> Option<u64> {
        self.0.get(key)?.u64().filter(|n| *n > 0)
    }
}

/// What follows "T12 completed: ", which the line says already.
fn tail(summary: &str) -> String {
    let rest = summary.split_once(": ").map_or("", |s| s.1);
    rest.trim().into()
}

/// A pull request's address as its repository, the host before it when it isn't GitHub, and its number.
pub fn pull_of(url: &str) -> Option<(String, u64)> {
    let rest = url.strip_prefix("https://").unwrap_or(url);
    let mut parts = rest.split('/');
    let (host, mut repo) = match parts.next()? {
        "github.com" => ("", Vec::new()),
        "git.cafe" => ("git.cafe/", Vec::new()),
        "cursor.com" => {
            (parts.next()? == "codebase").then_some(())?;
            ("origin.cursor.com/", Vec::new())
        }
        _ => return None,
    };
    repo.extend([parts.next()?, parts.next()?]);
    if repo.iter().any(|p| p.is_empty()) || !matches!(parts.next()?, "pull" | "pulls") {
        return None;
    }
    let number = parts.next()?;
    let digits = number.find(|c: char| !c.is_ascii_digit());
    let number = number[..digits.unwrap_or(number.len())].parse().ok()?;
    Some((format!("{host}{}", repo.join("/")), number))
}

/// The address of one.
pub fn pull_url(repo: &str, number: u64) -> String {
    if let Some(repo) = repo.strip_prefix("origin.cursor.com/") {
        return format!("https://cursor.com/codebase/{repo}/pull/{number}");
    }
    let host = if repo.starts_with("git.cafe/") {
        ""
    } else {
        "github.com/"
    };
    format!("https://{host}{repo}/pull/{number}")
}

/// `event` in words, when the history of `bot` shows it.
pub fn line(event: Json<'_>, bot: &BotId) -> Option<Line> {
    let seq = event.get("seq")?.u64()?;
    let at = event.get("at").and_then(Time::wire)?.0;
    let kind = event.get("type")?.str()?;
    let whose = |key| event.get(key).and_then(Json::str);
    let ours = match (whose("machineId"), whose("projectId")) {
        (None, None) => true,
        (machine, project) => {
            machine.as_deref() == Some(&*bot.machine) && project.as_deref() == Some(&*bot.project)
        }
    };
    if !ours {
        return None;
    }
    let data = Data::of(event.get("data"));
    let summary = event.get("summary").and_then(Json::str).unwrap_or_default();
    let known = Kind::of(&kind);
    let blank = Line {
        seq,
        at,
        kind: known.unwrap_or(Kind::Other),
        icon: Icon::Activity,
        tone: Tone::Quiet,
        text: String::new(),
        strong: false,
        detail: String::new(),
        open: None,
        run: None,
        undo: None,
        undone: false,
        undoes: None,
    };
    if known.is_none() {
        return (kind == "chat.message")
            .then(|| older_system(&data, &summary, blank))
            .flatten();
    }
    let agent = data.str("taskId").map(Open::Agent);
    let order = data.str("workstreamId");
    let pull = match data.num("prNumber") {
        Some(number) => Some((data.str("repo").unwrap_or_default(), number)),
        None => data
            .str("prUrl")
            .or_else(|| data.str("pr"))
            .and_then(|url| pull_of(&url)),
    };
    let named = pull
        .as_ref()
        .map_or("a PR".into(), |(_, number)| format!("#{number}"));
    let to_pull = pull
        .clone()
        .filter(|(repo, _)| !repo.is_empty())
        .map(|(repo, number)| Open::Pull(repo, number));
    let with = |icon, tone, text: &str, detail: String, open| Line {
        icon,
        tone,
        text: text.into(),
        detail,
        open,
        ..blank.clone()
    };
    let more = tail(&summary);
    Some(match &*kind {
        "task.started" => Line {
            run: order.map(Run::Started),
            ..with(Icon::Started, Tone::Quiet, "Agent started", more, agent)
        },
        "task.completed" => with(Icon::Finished, Tone::Done, "Agent finished", more, agent),
        "task.failed" => with(Icon::Failed, Tone::Failed, "Agent failed", more, agent),
        "task.cancelled" => with(Icon::Cancelled, Tone::Quiet, "Agent stopped", more, agent),
        "review.verdict" => {
            // What this one reviewer found, not where the whole review stands.
            let found = [
                data.str("model"),
                data.num("blocking")
                    .map(|n| plural(n, "new blocking finding")),
                data.num("nonBlocking").map(|n| plural(n, "new suggestion")),
            ];
            let found: Vec<_> = found.into_iter().flatten().collect();
            let text = match &pull {
                Some(_) => format!("Reviewer reported on {named}"),
                None => "Reviewer reported".into(),
            };
            let run = match &pull {
                Some((repo, _)) => Some(Run::Reviews(Some(named), repo.clone())),
                None => order.map(|o| Run::Reviews(None, o)),
            };
            Line {
                run,
                ..with(
                    Icon::Review,
                    Tone::Quiet,
                    &text,
                    found.join(" · "),
                    to_pull.or(agent),
                )
            }
        }
        "change.queued" => {
            let text = format!("{named} queued to merge");
            with(Icon::Queued, Tone::Quiet, &text, String::new(), to_pull)
        }
        "change.needs_rebase" | "change.ci_failed" => {
            let text = match &*kind {
                "change.ci_failed" => "Sent back: CI failed",
                _ => "Sent back: needs updating with the latest changes",
            };
            let checks = data.0.get("checks").and_then(Json::items);
            let checks: Vec<_> = checks.into_iter().flatten().filter_map(Json::str).collect();
            let why = match checks.is_empty() {
                true => more,
                false => checks.join(", "),
            };
            Line {
                run: data.str("changeId").map(Run::SentBack),
                ..with(Icon::SentBack, Tone::NeedsYou, text, why, to_pull)
            }
        }
        "change.refused" => {
            let text = format!("{named} refused by the merge train");
            let why = data.str("fix").unwrap_or(more);
            with(Icon::Refused, Tone::Failed, &text, why, to_pull)
        }
        "pr.merged" => {
            let into = data
                .str("base")
                .map_or(String::new(), |b| format!(" into {b}"));
            let text = format!("Merged {named}{into}");
            with(Icon::Merged, Tone::Done, &text, String::new(), to_pull)
        }
        "pr.merged_outside" => {
            let text = format!("{named} merged outside the merge train");
            let by = data.str("mergedBy").unwrap_or_default();
            with(Icon::Merged, Tone::Quiet, &text, by, to_pull)
        }
        "request.opened" | "request.updated" => request(&data, more, &kind, blank),
        "workstream.created" => {
            let open = order.map(Open::Order);
            with(Icon::Order, Tone::Quiet, "New order", more, open)
        }
        "workstream.done" => {
            let why = data.str("reason").unwrap_or(more);
            let open = order.map(Open::Order);
            with(Icon::OrderDone, Tone::Done, "Order closed", why, open)
        }
        "project.fetch_failed" => {
            let why = if more.is_empty() {
                summary.into()
            } else {
                more
            };
            with(
                Icon::Warning,
                Tone::Failed,
                "Couldn’t fetch the remote",
                why,
                None,
            )
        }
        "decision.recorded" => with(
            Icon::Decision,
            Tone::Quiet,
            "Decision recorded",
            decided(&summary),
            Some(Open::Decisions(
                summary
                    .split_once(' ')
                    .filter(|(id, _)| decided(&format!("{id} ")).is_empty())
                    .map(|(id, _)| id.into()),
            )),
        ),
        "agents.cap" => with(
            Icon::Cap,
            Tone::Quiet,
            "Max agents changed",
            summary.into(),
            None,
        ),
        "key.paired" => {
            // A browser that signs in to the web app pairs a key each time: Your devices lists it, a history doesn't.
            if data.yes("web") || data.is("deviceName", "Web browser") {
                return None;
            }
            let name = data.str("deviceName").unwrap_or_default();
            with(Icon::Device, Tone::Quiet, "A device paired", name, None)
        }
        MESSAGED => return messaged(&data, blank),
        ACTIVITY => activity(&data, &summary, blank),
        _ => return None,
    })
}

/// "D4 merge.style = squash" as the decisions word it: "Merge style = squash".
fn decided(summary: &str) -> String {
    let said = match summary.strip_prefix('D') {
        Some(rest) => rest
            .trim_start_matches(|c: char| c.is_ascii_digit())
            .strip_prefix(' ')
            .unwrap_or(summary),
        None => summary,
    };
    match said.split_once('=') {
        Some((key, value)) if !key.trim().is_empty() && !key.trim().contains(' ') => {
            format!("{} = {}", key_words(key.trim()), value.trim_start())
        }
        _ => said.into(),
    }
}

/// A secret or an approval, asked for or answered. The hub names the secret by its key and the approval by its command,
/// never by a value.
fn request(data: &Data, what: String, kind: &str, blank: Line) -> Line {
    let secret = data.is("kind", "secret");
    let state = data.str("state").unwrap_or("open".into());
    let what = match secret {
        true => what
            .strip_prefix("secret ")
            .map_or(what.clone(), |w| w.trim_start().into()),
        false => what,
    };
    let or = |other: &str| match what.is_empty() {
        true => other.to_owned(),
        false => what.clone(),
    };
    let named = match secret {
        true => format!("Secret {}", or("request")),
        false => format!("Approval: {}", or("a command")),
    };
    use {Icon as I, Tone as T};
    let (text, icon, tone) = match (secret, &*state) {
        (true, "open") => ("Secret asked for", I::Secret, T::NeedsYou),
        (true, "stored") => ("Secret stored", I::Answered, T::Done),
        (true, "withdrawn") => ("Secret request withdrawn", I::Cancelled, T::Quiet),
        (true, _) => ("Secret request updated", I::Secret, T::Quiet),
        (_, "open") if kind == "request.opened" => ("Approval asked", I::Approval, T::NeedsYou),
        (_, "open") => ("Approval asked again", I::Approval, T::NeedsYou),
        (_, "approved") => ("Approved", I::Answered, T::Done),
        (_, "denied") => ("Denied", I::Cancelled, T::Quiet),
        (_, "ran") => ("Approved command ran", I::Answered, T::Done),
        (_, "failed") => ("Approved command failed", I::Failed, T::Failed),
        _ => ("Approval updated", I::Approval, T::Quiet),
    };
    let id = data.str("requestId");
    Line {
        icon,
        tone,
        text: text.into(),
        detail: what,
        open: id.clone().map(Open::Request),
        run: id.map(|id| Run::Request(named, id)),
        ..blank
    }
}

/// One agent's message to others, folded with the same ones' other messages of that hour. A wake that was refused
/// stands on its own.
fn messaged(data: &Data, blank: Line) -> Option<Line> {
    let from = data.str("from")?;
    let said = data.str("text").unwrap_or_default();
    let blank = Line {
        icon: Icon::Message,
        open: Some(Open::Messages(data.str("messageId"))),
        ..blank
    };
    if data.yes("toBot") {
        return Some(Line {
            text: format!("{from} → the bot"),
            detail: said,
            ..blank
        });
    }
    let to = data.0.get("to").and_then(Json::items);
    let to: Vec<_> = to.into_iter().flatten().map(Data).collect();
    let ids: Vec<String> = to.iter().filter_map(|t| t.str("taskId")).collect();
    if ids.is_empty() {
        return None;
    }
    let first = |outcome| to.iter().find(|t| t.is("outcome", outcome));
    let id = |t: &Data| t.str("taskId").unwrap_or_default();
    if let Some(no) = first("not_woken") {
        return Some(Line {
            icon: Icon::Refused,
            strong: true,
            text: format!("{from} didn’t wake {}", id(no)),
            detail: no.str("detail").unwrap_or(said),
            ..blank
        });
    }
    let detail = match first("woke") {
        Some(t) if said.is_empty() => format!("started {} again", id(t)),
        Some(t) => format!("started {} again · {said}", id(t)),
        None => said,
    };
    let text = match &ids[..] {
        [one] => format!("{from} → {one}"),
        all => format!("{from} → {} +{}", all[0], all.len() - 1),
    };
    let mut all = ids;
    all.push(from);
    all.sort();
    Some(Line {
        text,
        detail,
        run: Some(Run::Messages(all)),
        ..blank
    })
}

/// What the chat's own lines say: a rule remembered, a change to the setup, a connection.
fn activity(data: &Data, summary: &str, blank: Line) -> Line {
    let kind = data.str("kind").unwrap_or_default();
    let icon = match &*kind {
        "memory" | "memory_refreshed" => Icon::Memory,
        "setup" | "skill" | "repo" => Icon::Setup,
        "connection" => Icon::Connection,
        "vault" | "purchase" => Icon::Vault,
        "stop" | "agent" => Icon::Cancelled,
        "train" => Icon::Merged,
        "approval" => Icon::Answered,
        "lead" | "machine" | "billing" | "cap" => Icon::Warning,
        _ => Icon::Activity,
    };
    let tone = match data.str("tone").as_deref() {
        Some("danger") => Tone::Failed,
        Some("warning") => Tone::NeedsYou,
        _ => Tone::Quiet,
    };
    let of = match &*kind {
        "memory_refreshed" => Undoes::Refreshed,
        _ => Undoes::Memory,
    };
    let undo = data
        .str("memoryId")
        .map(|id| Undo { id, of })
        .or_else(|| {
            let id = data.str("setupId")?;
            Some(Undo {
                id,
                of: Undoes::Setup,
            })
        });
    let undone = data.yes("undone");
    Line {
        icon,
        tone,
        text: data.str("label").unwrap_or_else(|| summary.into()),
        detail: data.str("detail").unwrap_or_default(),
        undoes: undone
            .then(|| undo.as_ref().map(|u| u.id.clone()))
            .flatten(),
        undo: undo.filter(|_| !undone),
        ..blank
    }
}

/// The same from before the hub had an event for them: the chat's own message.
fn older_system(data: &Data, summary: &str, blank: Line) -> Option<Line> {
    if !data.is("author", "system") {
        return None;
    }
    let message = Data::of(data.0.get("message"));
    let part = |key| message.0.get(key).or_else(|| data.0.get(key));
    let say = |key| message.str(key).or_else(|| data.str(key));
    let id = say("messageId");
    let (icon, undone, of) = if let Some(rule) = part("remembered").map(Data) {
        if rule.is("hold", "waiting") {
            return None;
        }
        let of = (!rule.is("hold", "dropped")).then_some(Undoes::Memory);
        (Icon::Memory, rule.yes("undone"), of)
    } else if part("memoryRefreshed").is_some() {
        (Icon::Memory, false, Some(Undoes::Refreshed))
    } else if let Some(setup) = part("setupChanged").map(Data) {
        (Icon::Setup, setup.yes("undone"), Some(Undoes::Setup))
    } else {
        (Icon::Activity, false, None)
    };
    Some(Line {
        icon,
        text: say("text").unwrap_or_else(|| summary.into()),
        undone,
        undo: of
            .filter(|_| !undone)
            .and_then(|of| Some(Undo { id: id?, of })),
        ..blank
    })
}

/// A row, naming its lines by where they are in the list it was made from.
#[derive(Clone, Debug, PartialEq)]
pub enum Row {
    /// Over the lines of a day; the first one's moment.
    Day(i64),
    /// What is under it had been seen.
    Since,
    /// `inside` a run that is open.
    Line { at: usize, inside: bool },
    /// A folded run and how many lines it has, from `at` on. `key` stays while newer ones join it.
    Run {
        key: u64,
        at: usize,
        count: usize,
        open: bool,
    },
}

/// The rows of `lines`, newest first. `seen` is the last one the person had seen; `local` shifts a moment by the
/// clock on the wall, so that days and hours end where that clock says.
pub fn layout(
    lines: &[Line],
    seen: Option<u64>,
    opened: &std::collections::BTreeSet<u64>,
    local: impl Fn(i64) -> i64,
) -> Vec<Row> {
    const HOUR: i64 = 3_600_000;
    let day = |l: &Line| local(l.at).div_euclid(24 * HOUR);
    let same = |a: &Line, b: &Line| {
        let hours = matches!(a.run, Some(Run::Messages(_)));
        a.run.is_some()
            && a.run == b.run
            && day(a) == day(b)
            && (!hours || local(a.at).div_euclid(HOUR) == local(b.at).div_euclid(HOUR))
            && seen.is_none_or(|s| (a.seq > s) == (b.seq > s))
    };
    let mut rows = Vec::with_capacity(lines.len() + 8);
    let (mut shown, mut newer, mut marked) = (None, false, false);
    let mut at = 0;
    while let Some(top) = lines.get(at) {
        if let Some(seen) = seen.filter(|_| !marked) {
            if top.seq > seen {
                newer = true;
            } else {
                marked = true;
                if newer {
                    rows.push(Row::Since);
                }
            }
        }
        if shown.replace(day(top)) != Some(day(top)) {
            rows.push(Row::Day(top.at));
        }
        let count = 1 + lines[at + 1..].iter().take_while(|l| same(top, l)).count();
        if count == 1 {
            rows.push(Row::Line { at, inside: false });
        } else {
            let key = lines[at + count - 1].seq;
            let open = opened.contains(&key);
            rows.push(Row::Run {
                key,
                at,
                count,
                open,
            });
            if open {
                rows.extend((at..at + count).map(|at| Row::Line { at, inside: true }));
            }
        }
        at += count;
    }
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bot() -> BotId {
        BotId {
            machine: "m".into(),
            project: "p".into(),
        }
    }

    fn event(seq: u64, at: &str, kind: &str, summary: &str, data: &str) -> Option<Line> {
        let json = format!(
            r#"{{"seq":{seq},"at":"2026-12-{at}Z","type":"{kind}","summary":"{summary}","machineId":"m","projectId":"p","data":{data}}}"#
        );
        line(Json::parse_str(&json).expect(&json), &bot())
    }

    fn says(kind: &str, summary: &str, data: &str) -> (String, String, Tone) {
        let l = event(1, "24T08:00:00", kind, summary, data).expect(kind);
        (l.text, l.detail, l.tone)
    }

    #[test]
    fn each_event_is_said_in_plain_words() {
        for (kind, summary, data, text, detail, tone) in [
            ("task.completed", "T1 completed: Fix it", r#"{"taskId":"T1"}"#, "Agent finished", "Fix it", Tone::Done),
            ("review.verdict", "x", r##"{"prNumber":31,"repo":"a/b","model":"astra","blocking":1,"nonBlocking":2}"##, "Reviewer reported on #31", "astra · 1 new blocking finding · 2 new suggestions", Tone::Quiet),
            ("change.ci_failed", "X1: x", r#"{"checks":["test","lint"]}"#, "Sent back: CI failed", "test, lint", Tone::NeedsYou),
            ("pr.merged", "x", r#"{"prUrl":"https://github.com/a/b/pull/31","base":"main"}"#, "Merged #31 into main", "", Tone::Done),
            ("request.updated", "Q1 stored: secret NPM_TOKEN", r#"{"kind":"secret","state":"stored"}"#, "Secret stored", "NPM_TOKEN", Tone::Done),
            ("request.opened", "Q1 open: bun publish", r#"{"kind":"approval","state":"open"}"#, "Approval asked", "bun publish", Tone::NeedsYou),
            ("decision.recorded", "D4 merge.style = squash", "{}", "Decision recorded", "Merge style = squash", Tone::Quiet),
            ("workstream.done", "W1 done: Shop", r#"{"reason":"All merged"}"#, "Order closed", "All merged", Tone::Done),
            ("agent.messaged", "x", r#"{"from":"T1","to":[{"taskId":"T2","outcome":"woke"}],"text":"hi"}"#, "T1 → T2", "started T2 again · hi", Tone::Quiet),
            ("chat.activity", "x", r#"{"kind":"vault","label":"Card added","tone":"warning"}"#, "Card added", "", Tone::NeedsYou),
        ] {
            assert_eq!(says(kind, summary, data), (text.into(), detail.into(), tone));
        }
    }

    #[test]
    fn a_line_opens_what_it_names() {
        let open = |kind, data| event(1, "24T08:00:00", kind, "x", data).unwrap().open;
        assert_eq!(
            open("workstream.created", r#"{"workstreamId":"W1"}"#),
            Some(Open::Order("W1".into()))
        );
        assert_eq!(
            open("pr.merged", r#"{"prUrl":"git.cafe/a/b/pulls/3"}"#),
            Some(Open::Pull("git.cafe/a/b".into(), 3))
        );
        let decided = event(1, "24T08:00:00", "decision.recorded", "D4 a = b", "{}");
        assert_eq!(
            decided.unwrap().open,
            Some(Open::Decisions(Some("D4".into())))
        );
        for url in [
            "https://github.com/a/b/pull/31",
            "https://git.cafe/a/b/pull/3",
            "https://cursor.com/codebase/a/b/pull/9",
        ] {
            let (repo, number) = pull_of(url).unwrap();
            assert_eq!(pull_url(&repo, number), url);
        }
        assert_eq!(pull_of("https://github.com/a/b/issues/3"), None);
    }

    #[test]
    fn a_web_sign_in_and_other_bots_are_left_out() {
        let at = "24T08:00:00";
        assert!(event(1, at, "key.paired", "x", r#"{"web":true}"#).is_none());
        assert!(event(1, at, "presence.changed", "x", "{}").is_none());
        let other = r#"{"seq":1,"at":"2026-12-24T08:00:00Z","type":"pr.merged","summary":"x","machineId":"m","projectId":"q"}"#;
        assert!(line(Json::parse_str(other).unwrap(), &bot()).is_none());
        let hub = r#"{"seq":1,"at":"2026-12-24T08:00:00Z","type":"agents.cap","summary":"8 now"}"#;
        assert!(line(Json::parse_str(hub).unwrap(), &bot()).is_some());
        let features = |all: &[&str]| all.iter().map(|f| f.to_string()).collect::<Vec<_>>();
        assert!(types(None, &[]).all(|t| t != MESSAGED && t != ACTIVITY));
        assert_eq!(
            types(Some(Kind::Messages), &features(&["agent_messages"])).count(),
            1
        );
    }

    #[test]
    fn a_change_can_be_taken_back_until_it_was() {
        let of = |data| event(1, "24T08:00:00", "chat.activity", "x", data).unwrap();
        let undo = of(r#"{"kind":"memory","memoryId":"M10"}"#).undo.unwrap();
        assert_eq!((&*undo.id, undo.of), ("M10", Undoes::Memory));
        let back = of(r#"{"kind":"setup","setupId":"M11","undone":true}"#);
        assert_eq!((back.undo, back.undoes.as_deref()), (None, Some("M11")));
        let old = |hold: &str| {
            let data = format!(
                r#"{{"author":"system","message":{{"messageId":"M1","text":"Remembered","remembered":{{"hold":"{hold}"}}}}}}"#
            );
            event(1, "24T08:00:00", "chat.message", "x", &data)
        };
        assert!(old("waiting").is_none());
        assert_eq!(old("dropped").unwrap().undo, None);
        assert_eq!(old("kept").unwrap().undo.unwrap().id, "M1");
    }

    #[test]
    fn runs_fold_within_a_day_an_hour_and_what_was_seen() {
        let dm = r#"{"from":"T1","to":[{"taskId":"T2","outcome":"held"}]}"#;
        let start = r#"{"taskId":"T1","workstreamId":"W1"}"#;
        let message = |seq, at| event(seq, at, "agent.messaged", "x", dm).unwrap();
        let started = |seq, at| event(seq, at, "task.started", "x", start).unwrap();
        let lines = vec![
            started(7, "24T10:00:00"),
            started(6, "24T09:30:00"),
            started(5, "24T09:00:00"),
            message(4, "24T08:50:00"),
            message(3, "24T08:10:00"),
            message(2, "24T07:59:00"),
            started(1, "23T23:00:00"),
        ];
        let rows = |seen, opened: &[u64], shift: i64| {
            let opened = opened.iter().copied().collect();
            layout(&lines, seen, &opened, |at| at + shift)
        };
        let one = |at| Row::Line { at, inside: false };
        let run = |key, at, count, open| Row::Run {
            key,
            at,
            count,
            open,
        };
        let day = |at: usize| Row::Day(lines[at].at);
        assert_eq!(
            rows(None, &[], 0),
            [day(0), run(5, 0, 3, false), run(3, 3, 2, false), one(5), day(6), one(6)]
        );
        // The mark parts a run; an open one shows its lines.
        assert_eq!(
            rows(Some(6), &[5], 0)[..6],
            [
                day(0),
                one(0),
                Row::Since,
                run(5, 1, 2, true),
                Row::Line { at: 1, inside: true },
                Row::Line { at: 2, inside: true },
            ]
        );
        assert!(!rows(Some(7), &[], 0).contains(&Row::Since));
        // Two hours further east the evening of the 23rd is the 24th, and an hour still ends on the hour.
        assert_eq!(rows(None, &[], 2 * 3_600_000).iter().filter(|r| matches!(r, Row::Day(_))).count(), 1);
        let run = lines[3].run.as_ref().unwrap();
        assert_eq!(run.label(2), "2 DMs · T1 ↔ T2");
    }
}
