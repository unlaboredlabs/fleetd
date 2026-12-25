//! Steps, agents and gaps in words. Today's app's `time/format.ts`.

use std::collections::{BTreeMap, BTreeSet};

use link::calls::time::{Cat, Coverage, Gap, GapWhy, Lane, Order, Said, Step, Whole};
use link::model::BotId;

use super::format::{day_label, dur, stamp};
use crate::screens::panel::words::queued_words;
use crate::words;

const KINDS: [(&str, &str); 42] = [
    ("run", "run"),
    ("model.message", "model message"),
    ("model.first_token", "first token"),
    ("model.thinking", "thinking"),
    ("model.output", "output"),
    ("tool.bash", "Bash"),
    ("tool.read", "Read"),
    ("tool.edit", "Edit"),
    ("tool.web", "web"),
    ("tool.mcp", "MCP"),
    ("tool.other", "other tools"),
    ("tools.parallel", "parallel tools"),
    ("git", "git"),
    ("wait.retry.api", "API retries"),
    ("wait.retry.node", "fleetd retries"),
    ("run.startup", "startup"),
    ("compaction", "compaction"),
    ("runner.other", "agent overhead"),
    ("run.unsplit", "whole run"),
    ("wait.offline", "machine offline"),
    // Every wait in a queue that has no kind of its own; the step's reason says which.
    ("queue.slot", "queued"),
    ("queue.lease", "waiting on another agent"),
    ("queue.usage", "usage limit"),
    ("queue.offline", "machine offline"),
    ("run.queued", "waiting for an earlier run"),
    ("wake.debounce", "lead start delay"),
    ("park.usage", "paused at usage limit"),
    ("wait.permission", "approvals"),
    ("wait.request", "requests"),
    ("change.review", "review"),
    ("change.reviewing", "being reviewed"),
    ("change.fixing", "fixing what it found"),
    ("change.held", "held"),
    ("change.queue", "merge queue"),
    ("change.rebase", "rebase"),
    ("change.ci", "CI"),
    ("ci.check", "CI check"),
    ("ci.queue", "CI queue"),
    ("change.merge", "merge"),
    ("change.blocked", "blocked"),
    ("intake.route", "routing"),
    ("idle", "idle"),
];

/// A kind in a word; one of a newer workspace by its own name ("change.new" is "change new").
pub fn kind(kind: &str) -> String {
    if kind == "gap" {
        return "missing data".into();
    }
    match KINDS.iter().find(|(k, _)| *k == kind) {
        Some((_, word)) => (*word).into(),
        None => kind.replace(['.', '_'], " "),
    }
}

/// "39%", or "<1%" for a sliver that is still there.
pub fn share(part: i64, whole: i64) -> String {
    if whole <= 0 || part <= 0 {
        return "0%".into();
    }
    match part as f64 * 100.0 / whole as f64 {
        p if p < 1.0 => "<1%".into(),
        p => format!("{}%", p.round()),
    }
}

/// "▲ 12%", "▼ 31%", "same", or "new" when there was none before.
pub fn change(before: i64, now: i64) -> String {
    match before {
        0 if now == 0 => return "same".into(),
        0 => return "new".into(),
        _ => {}
    }
    match ((now - before) as f64 * 100.0 / before as f64).round() as i64 {
        0 => "same".into(),
        p if p > 0 => format!("▲ {p}%"),
        p => format!("▼ {}%", -p),
    }
}

/// "312 B", "48 KB", "1.2 MB", "118 MB".
pub fn bytes(n: u64) -> String {
    const K: f64 = 1024.0;
    let b = n as f64;
    if b < K {
        format!("{n} B")
    } else if b < K * K {
        format!("{} KB", (b / K).round())
    } else if b < 10.0 * K * K {
        format!("{:.1} MB", b / K / K)
    } else if b < K * K * K {
        format!("{} MB", (b / K / K).round())
    } else {
        format!("{:.1} GB", b / K / K / K)
    }
}

/// "912", "1.2k", "12k", "1.2M".
pub fn tokens(n: u64) -> String {
    let v = n as f64;
    if n < 1000 {
        n.to_string()
    } else if n < 9_950 {
        format!("{:.1}k", v / 1e3)
    } else if n < 999_500 {
        format!("{}k", (v / 1e3).round())
    } else {
        format!("{:.1}M", v / 1e6)
    }
}

/// An ask's own key in words: "p1-pickDatabaseUrl" is "Pick database url".
pub fn humanize(key: &str) -> String {
    let mut spaced = String::with_capacity(key.len() + 4);
    let mut lower = false;
    for c in key.chars() {
        if c.is_uppercase() && lower {
            spaced.push(' ');
        }
        lower = c.is_lowercase() || c.is_ascii_digit();
        spaced.push(if "-_./".contains(c) { ' ' } else { c });
    }
    let mut parts: Vec<&str> = spaced.split_whitespace().collect();
    let counts = |w: &str| {
        let rest = w.trim_start_matches(|c: char| c.is_ascii_alphabetic());
        w.len() - rest.len() <= 1 && rest.chars().all(|c| c.is_ascii_digit())
    };
    if parts.len() > 1 && counts(parts[0]) {
        parts.remove(0);
    }
    capital(&parts.join(" ").to_lowercase())
}

/// With a capital first.
pub fn capital(s: &str) -> String {
    let mut chars = s.chars();
    let first = chars.next().map(|c| c.to_uppercase().to_string());
    first.unwrap_or_default() + chars.as_str()
}

/// "claude-opus-5-6" is "opus".
pub fn model(id: &str) -> &str {
    let family = |f: &&&str| id.split(['-', '_', '.']).any(|w| w == **f);
    ["haiku", "sonnet", "opus", "fable"]
        .iter()
        .find(family)
        .copied()
        .unwrap_or(id)
}

pub fn role(role: &str) -> &str {
    match role {
        "implementer" => "writer",
        "qa" => "QA",
        other => other,
    }
}

/// "1st", "2nd", "11th", "22nd".
pub fn ordinal(n: usize) -> String {
    let end = match (n % 100, n % 10) {
        (11..=13, _) => "th",
        (_, 1) => "st",
        (_, 2) => "nd",
        (_, 3) => "rd",
        _ => "th",
    };
    format!("{n}{end}")
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Agent {
    pub role: String,
    pub name: String,
    pub model: Option<String>,
    pub profile: Option<String>,
}

impl Agent {
    /// What it ran on: its task profile, or its model in a workspace that has none.
    pub fn ran_on(&self) -> Option<&str> {
        self.profile.as_deref().or(self.model.as_deref().map(model))
    }
}

/// What the workspace's ids are called.
#[derive(Clone, Debug, Default)]
pub struct Names {
    pub agents: BTreeMap<String, Agent>,
    pub leads: BTreeSet<String>,
    /// Pull requests' numbers by change.
    pub changes: BTreeMap<String, u32>,
    /// Newest first.
    pub orders: Vec<(String, String, BotId)>,
}

impl Names {
    pub fn of<'a>(orders: &'a [Order], whole: Option<&'a Whole>) -> Names {
        let mut out = Names::default();
        let mut lanes: BTreeMap<&str, &Lane> = BTreeMap::new();
        let mut take = |lane: &'a Lane| {
            if let Some(thread) = &lane.thread {
                lanes.insert(&thread.id, lane);
            }
        };
        let own = whole.map(|w| &w.order);
        for order in orders.iter().chain(own) {
            order.lanes.iter().for_each(&mut take);
            for pr in &order.prs {
                out.changes.insert(pr.change.clone(), pr.number);
            }
            if !out.orders.iter().any(|(id, ..)| *id == order.id) {
                let one = (order.id.clone(), order.title.clone(), order.bot.clone());
                out.orders.push(one);
            }
        }
        if let Some(whole) = whole {
            whole.done.iter().chain(&whole.lead).for_each(&mut take);
        }
        let number = |id: &str| {
            id.trim_start_matches(|c: char| !c.is_ascii_digit())
                .parse::<u64>()
        };
        out.orders
            .sort_by_key(|(id, ..)| std::cmp::Reverse(number(id).unwrap_or(0)));

        // Agents that did the same work are told apart by the order they started in.
        let mut same: BTreeMap<(&str, &str), Vec<(&str, &Lane)>> = BTreeMap::new();
        for (thread, lane) in lanes {
            if lane.role == "lead" {
                out.leads.insert(thread.into());
            }
            let name = match lane.title.trim() {
                "" => role(&lane.role),
                _ => &lane.title,
            };
            let key = (lane.role.as_str(), name);
            same.entry(key).or_default().push((thread, lane));
        }
        for ((role, name), mut lanes) in same {
            lanes.sort_by_key(|(_, l)| (l.started.map(|t| t.0), &l.id));
            let several = lanes.len() > 1;
            for (i, (thread, lane)) in lanes.into_iter().enumerate() {
                let name = match several {
                    true => format!("{name} · {}", ordinal(i + 1)),
                    false => name.to_string(),
                };
                let agent = Agent {
                    role: role.into(),
                    name,
                    model: lane.model.clone(),
                    profile: lane.profile.clone(),
                };
                out.agents.insert(thread.into(), agent);
            }
        }
        out
    }

    pub fn order(&self, id: &str) -> Option<(&str, &BotId)> {
        let (_, title, bot) = self.orders.iter().find(|(o, ..)| o == id)?;
        Some((title, bot))
    }

    /// What the agent whose step it is does; none for what no agent ran, as a pull request's checks.
    pub fn role(&self, step: &Step) -> Option<&str> {
        let thread = step.thread.as_ref()?;
        if self.leads.contains(thread) {
            return Some("lead");
        }
        self.agents.get(thread).map(|a| a.role.as_str())
    }

    /// Whose step it is: "About page", "lead", "PR #212", "requests".
    pub fn lane(&self, step: &Step) -> String {
        if let Some(thread) = &step.thread {
            if self.leads.contains(thread) {
                return "lead".into();
            }
            let agent = self.agents.get(thread);
            return agent.map_or("an agent".into(), |a| a.name.clone());
        }
        let (what, id) = step.lane.split_once(':').unwrap_or((&step.lane, ""));
        match what {
            "change" => match self.changes.get(id) {
                Some(n) => format!("PR #{n}"),
                None => "PR".into(),
            },
            "train" => "merge queue".into(),
            "fleet" => "all bots".into(),
            "order" => "this work".into(),
            other => other.into(),
        }
    }
}

/// The command, the path, the check, the ask, or the kind's word; and whether it is a machine's own text.
pub fn title(step: &Step) -> (String, bool) {
    let extra = step.extra.as_deref();
    if let Some(check) = extra.and_then(|e| e.check.clone()) {
        return (check, true);
    }
    if let Some(key) = extra.and_then(|e| e.key.as_deref()) {
        return (format!("secret: {}", humanize(key)), false);
    }
    match step.label.as_deref() {
        Some(label) if !label.is_empty() => (label.into(), true),
        _ => (kind(&step.kind), false),
    }
}

/// What a wait waited for; a wait in a queue as the panel says it of the same agent.
pub fn waited(step: &Step) -> Option<String> {
    let reason = step.extra.as_ref()?.reason.as_deref()?.trim();
    if reason.is_empty() {
        return None;
    }
    Some(match step.cat {
        Cat::Queue => queued_words(Some(reason)).0,
        _ => reason.into(),
    })
}

/// A call's own time when it is less than the whole call: the rest overlapped other steps, which count it.
pub fn own(step: &Step) -> Option<i64> {
    let whole = step.end? - step.start;
    step.own
        .filter(|own| step.cat == Cat::Tools && *own < whole)
}

/// How long a step took, or has run by `at`.
pub fn took(step: &Step, at: i64) -> i64 {
    step.end.unwrap_or(at.max(step.start)) - step.start
}

pub const FIRST_TOKEN: &str = "Time to the first token includes the agent’s own work before the request, the network, the \
     provider’s queue and reading the prompt; they can’t be told apart.";
pub const PHASES: &str =
    "Split as streamed: summarized thinking can arrive in bursts. The message’s total is exact.";
pub const PARALLEL: &str = "Ran alongside other tools from the same message, so this call’s own time is an upper bound. The group’s \
     time is exact.";
pub const ASKED: &str =
    "From when the ask was published to your answer; when you first saw it isn’t known.";
pub const SPLIT: &str =
    "One turn of the lead can serve several pieces of work; its time is split equally across them.";

/// Who keeps a check's times, by its address.
pub fn host_of(url: Option<&str>) -> &'static str {
    let host = url.and_then(|u| u.split("://").nth(1)?.split('/').next());
    match host {
        Some("github.com") => "GitHub",
        Some("git.cafe") => "GitCafe",
        Some("origin.cursor.com") => "Origin",
        _ => "The code host",
    }
}

/// What a step's figure can't say exactly: the figure with its mark, and the sentence behind it.
pub fn inexact(step: &Step, names: &Names, parallel: bool, ms: i64) -> (String, Option<String>) {
    let said = dur(ms);
    let why = |mark: &str, why: &str| (format!("{mark}{said}"), Some(why.to_string()));
    match step.kind.as_str() {
        "model.first_token" => return why("≈ ", FIRST_TOKEN),
        "model.thinking" | "model.output" => return why("≈ ", PHASES),
        _ if parallel => return why("≤ ", PARALLEL),
        "ci.check" => {
            let host = host_of(step.extra.as_ref().and_then(|e| e.url.as_deref()));
            let why = format!("{host}’s own start and end, which are whole seconds.");
            return (format!("{said} ±1 s"), Some(why));
        }
        "wait.request" => return why("", ASKED),
        _ => {}
    }
    match &step.thread {
        Some(thread) if names.leads.contains(thread) => why("", SPLIT),
        _ => (said, None),
    }
}

/// "Oct 16, 16:20 to 18:02", or with both days.
pub fn between(from: i64, to: i64) -> String {
    let end = match words::day(from) == words::day(to) {
        true => words::clock(to, true),
        false => stamp(to),
    };
    format!("{} to {end}", stamp(from))
}

fn gap(g: &Gap) -> String {
    let count = g.count.map_or(String::new(), |n| format!("{n} "));
    let what = match &g.why {
        GapWhy::Older => "a machine runs a fleetd too old to record tool time".into(),
        GapWhy::Dropped => {
            format!("a machine dropped {count}step timings it couldn’t send in time")
        }
        GapWhy::HubDropped => format!("the workspace was too busy to keep {count}step timings"),
        GapWhy::NoSteps => "a session has no tool timeline".into(),
        GapWhy::Nothing => "the critical path found time with nothing running".into(),
        GapWhy::Other(_) => format!("{count}step timings are missing"),
    };
    let on = g
        .machine
        .as_ref()
        .map_or(String::new(), |m| format!(" ({m})"));
    format!("{what}{on}, {}", between(g.from, g.to))
}

/// A gap in the word beside its mark.
pub fn gap_word(why: &GapWhy) -> &'static str {
    match why {
        GapWhy::Older | GapWhy::NoSteps => "no tool timeline",
        GapWhy::Nothing => "nothing running",
        _ => "timings lost",
    }
}

/// What isn't in an answer.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Missing {
    pub gaps: Vec<String>,
    pub capped: bool,
    /// "Oct 12": single steps are kept only from this day, and what is shown began before it.
    pub since: Option<String>,
}

impl Missing {
    pub fn of(c: &Coverage, from: i64) -> Missing {
        let since = c.since.map(|t| t.0).filter(|cut| from < *cut);
        Missing {
            gaps: c.gaps.iter().map(gap).collect(),
            capped: c.capped,
            since: since.map(|cut| day_label(words::day(cut))),
        }
    }

    /// "2 gaps in the data · capped · detail since Oct 12".
    pub fn short(&self) -> Option<String> {
        let gaps = match self.gaps.len() {
            0 => None,
            1 => Some("1 gap in the data".into()),
            n => Some(format!("{n} gaps in the data")),
        };
        let capped = self.capped.then(|| "capped".to_string());
        let since = self.since.as_ref().map(|d| format!("detail since {d}"));
        let all: Vec<_> = [gaps, capped, since].into_iter().flatten().collect();
        (!all.is_empty()).then(|| all.join(" · "))
    }

    pub fn whole(&self) -> Option<String> {
        let mut all = self.gaps.clone();
        if self.capped {
            let capped = "capped: there are more steps than the workspace reads at once, so only the newest are drawn";
            all.push(capped.into());
        }
        if let Some(day) = &self.since {
            all.push(format!(
                "detail since {day}; totals before that come from daily roll-ups"
            ));
        }
        (!all.is_empty()).then(|| all.join("; "))
    }
}

/// Who said an item of a transcript.
pub fn speaker(said: &Said) -> &str {
    match said {
        Said::Words { role, .. } => match role.as_str() {
            "user" => "you",
            "assistant" => "agent",
            other => other,
        },
        Said::Ran { .. } => "",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use link::model::BotId;

    fn lane(id: &str, role: &str, title: &str, started: i64) -> Lane {
        Lane {
            id: id.into(),
            role: role.into(),
            title: title.into(),
            model: Some("claude-opus-5-6".into()),
            profile: None,
            started: Some(link::wire::Time(started)),
            thread: Some(link::calls::time::Thread {
                id: format!("t-{id}"),
            }),
        }
    }

    #[test]
    fn agents_that_did_the_same_are_told_apart_by_when_they_began() {
        let order = |id: &str, lanes| Order {
            id: id.into(),
            title: format!("Order {id}"),
            bot: BotId::default(),
            lanes,
            prs: Vec::new(),
        };
        let lanes = vec![
            lane("c", "reviewer", "review #9", 5),
            lane("b", "reviewer", "review #9", 3),
            lane("a", "implementer", "", 1),
            lane("l", "lead", "Lead", 0),
        ];
        let names = Names::of(&[order("W9", lanes), order("W10", Vec::new())], None);
        let name = |id: &str| names.agents[id].name.clone();
        assert_eq!(name("t-b"), "review #9 · 1st");
        assert_eq!(name("t-c"), "review #9 · 2nd");
        assert_eq!(name("t-a"), "writer");
        assert_eq!(names.agents["t-a"].ran_on(), Some("opus"));
        assert!(names.leads.contains("t-l"));
        assert_eq!(names.orders[0].0, "W10");
        assert_eq!(names.order("W9").unwrap().0, "Order W9");
    }

    #[test]
    fn figures_in_words() {
        assert_eq!(
            [share(0, 9), share(1, 900), share(39, 100)],
            ["0%", "<1%", "39%"]
        );
        assert_eq!(
            [
                change(0, 0),
                change(0, 4),
                change(100, 112),
                change(100, 69),
                change(1000, 1001)
            ],
            ["same", "new", "▲ 12%", "▼ 31%", "same"]
        );
        assert_eq!(
            [
                bytes(312),
                bytes(49_152),
                bytes(1_258_291),
                bytes(123_731_968)
            ],
            ["312 B", "48 KB", "1.2 MB", "118 MB"]
        );
        assert_eq!(
            [tokens(912), tokens(1234), tokens(12_400), tokens(1_230_000)],
            ["912", "1.2k", "12k", "1.2M"]
        );
        assert_eq!(
            [ordinal(1), ordinal(12), ordinal(22), ordinal(103)],
            ["1st", "12th", "22nd", "103rd"]
        );
        assert_eq!(kind("change.new_thing"), "change new thing");
        assert_eq!(kind("gap"), "missing data");
    }

    #[test]
    fn a_key_reads_as_words() {
        assert_eq!(humanize("p1-pickDatabaseUrl"), "Pick database url");
        assert_eq!(humanize("stripe_api_key"), "Stripe api key");
        assert_eq!(humanize("q"), "Q");
    }

    #[test]
    fn what_is_missing_is_said_with_its_day() {
        let hour = 3_600_000;
        let c = Coverage {
            capped: true,
            since: Some(link::wire::Time(10 * 24 * hour)),
            gaps: vec![Gap {
                why: GapWhy::Dropped,
                from: 0,
                to: hour,
                count: Some(12),
                lane: None,
                machine: Some("devbox".into()),
            }],
        };
        let m = Missing::of(&c, 0);
        assert!(
            m.short()
                .unwrap()
                .starts_with("1 gap in the data · capped · detail since ")
        );
        let whole = m.whole().unwrap();
        assert!(
            whole.starts_with(
                "a machine dropped 12 step timings it couldn’t send in time (devbox), "
            )
        );
        assert_eq!(
            Missing::of(
                &Coverage {
                    since: c.since,
                    ..Coverage {
                        capped: false,
                        gaps: vec![],
                        since: None
                    }
                },
                11 * 24 * hour
            )
            .whole(),
            None
        );
    }
}
