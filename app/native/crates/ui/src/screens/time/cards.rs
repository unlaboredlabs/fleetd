//! What the timeline says of what the pointer is over: a step's own words, the shares of a merged bar, a row's totals
//! and gaps, a stretch of the critical path. Words only; the timeline lays them out. Today's app's `time/cards.ts`.

use link::calls::time::{Status, Step};

use super::format::{dur, plural};
use super::model::{Bar, Kind, Model, clock};
use super::words::{self, Names, SPLIT, between, gap_word, inexact, took};
use super::{leads, parts::Part};

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Card {
    pub title: String,
    /// The title is a machine's own text.
    pub mono: bool,
    pub tag: Option<&'static str>,
    pub lines: Vec<String>,
    /// What is missing.
    pub warnings: Vec<String>,
    pub path: bool,
    /// Why a figure isn't exact.
    pub note: Option<String>,
    /// What a press does.
    pub hint: String,
    pub danger: bool,
}

fn from_to(a: i64, b: i64) -> String {
    format!("{} to {}", clock(a), clock(b))
}

fn joined(parts: impl IntoIterator<Item = Option<String>>) -> Option<String> {
    let parts: Vec<String> = parts.into_iter().flatten().collect();
    (!parts.is_empty()).then(|| parts.join(" · "))
}

/// `now` is what a step still going runs to.
pub fn bar(m: &Model, row: usize, bar: &Bar, names: &Names, now: i64) -> Card {
    if bar.n > 1 {
        let (total, share) = m.shares(bar);
        let part = bar.part.map_or("idle", Part::label);
        return Card {
            title: format!("{} steps, mostly {part} ({share}%)", bar.n),
            lines: vec![format!("{} · {}", dur(total), from_to(bar.start, bar.end))],
            note: Some("Too short to draw one by one at this zoom.".into()),
            hint: "Click to zoom in.".into(),
            ..Card::default()
        };
    }
    let step = &m.steps[m.items[bar.first].step];
    let took = |s: &Step| dur(took(s, now));
    let ms = words::took(step, now);
    let (said, note) = inexact(step, names, m.parallel.contains(&step.id), ms);
    let state = match step.status {
        Status::Failed if step.exit.is_none() => Some("failed"),
        Status::Cancelled => Some("cancelled"),
        Status::Incomplete => Some("cut short"),
        _ => None,
    };
    let facts = [
        Some(m.rows[row].name.clone()),
        Some(said),
        step.exit.map(|code| format!("exit {code}")),
        step.bytes.map(|n| format!("{} output", words::bytes(n))),
        state.map(String::from),
    ];
    let mut lines: Vec<String> = joined(facts).into_iter().collect();
    lines.push(match step.end {
        None => format!("since {}, still running", clock(step.start)),
        Some(end) => from_to(step.start, end),
    });
    let inside = |id: u64| {
        let all = m.children.get(&id).map_or(&[][..], |c| c);
        all.iter().map(|i| &m.steps[*i])
    };
    let parent = step.parent.and_then(|id| m.by_id.get(&id));
    if let Some(message) = parent
        .map(|i| &m.steps[*i])
        .filter(|p| p.kind == "model.message")
    {
        let phase = |s: &Step| format!("{} {}", words::kind(&s.kind), took(s));
        let phases: Vec<String> = inside(message.id).map(phase).collect();
        lines.push(format!(
            "message {} · {}",
            took(message),
            phases.join(" · ")
        ));
        if let Some(x) = message.extra.as_deref() {
            lines.extend(joined([
                x.out_tokens.map(|n| format!("{n} output tokens")),
                x.thinking_tokens.map(|n| format!("{n} thinking (exact)")),
                x.stopped.as_ref().map(|why| format!("stopped: {why}")),
            ]));
        }
    }
    if step.kind == "tools.parallel" {
        let calls = inside(step.id).count();
        lines.push(format!("{calls} calls at once; the group’s time is exact"));
        let one = |s: &Step| format!("≤ {}  {}", took(s), words::title(s).0);
        lines.extend(inside(step.id).take(6).map(one));
    }
    let extra = step.extra.as_deref();
    if let Some(x) = extra {
        if let Some(by) = &x.decided_by {
            let who = match (by.as_str(), &x.answered_by) {
                ("human", Some(who)) => format!("you ({who})"),
                ("human", None) => "you".into(),
                ("policy", _) => "the machine’s policy, at once".into(),
                ("hub_rule", _) => "a bot tool rule".into(),
                ("lead", _) => "the lead".into(),
                (other, _) => other.into(),
            };
            lines.push(format!("answered by {who}"));
        }
        if let Some(http) = x.http {
            let wait = x.delay.map(|ms| format!(" · told to wait {}", dur(ms)));
            lines.push(format!(
                "retried on HTTP {http}{}",
                wait.unwrap_or_default()
            ));
        }
        if let Some(waited) = words::waited(step) {
            // The workspace's own reason too, where the words put it another way.
            let own = x.reason.clone().filter(|r| !waited.contains(r.trim()));
            lines.push(waited);
            lines.extend(own);
        }
        if let Some(ms) = x.runner {
            lines.push(format!("the agent’s own figure: {}", dur(ms)));
        }
    }
    let hint = match extra.and_then(|x| x.url.as_deref()) {
        Some(url) => {
            let on = match words::host_of(Some(url)) {
                "The code host" => String::new(),
                host => format!(" on {host}"),
            };
            format!("Click to open the check{on}.")
        }
        None if leads(step) => "Click to open the transcript.".into(),
        None => "Click to zoom to it.".into(),
    };
    let (title, mono) = words::title(step);
    Card {
        title,
        mono,
        tag: bar.part.map(Part::label),
        lines,
        path: bar.path,
        note,
        hint,
        ..Card::default()
    }
}

pub fn lane(m: &Model, row: usize) -> Card {
    let r = &m.rows[row];
    let title = match (&r.role, r.kind) {
        (_, Kind::Lead) => "The bot’s lead".into(),
        (Some(role), kind) if kind != Kind::Other => {
            format!("{}: {}", words::capital(words::role(role)), r.name)
        }
        _ => r.name.clone(),
    };
    let n = plural(r.items.len() as u32, "step");
    let mut lines = vec![format!("{n} · {} of agent time", dur(r.ms))];
    let tokens = (r.tokens > 0).then(|| format!("{} output tokens", words::tokens(r.tokens)));
    lines.extend(joined([r.ran_on.clone(), tokens]));
    lines.extend((!r.summary.is_empty()).then(|| r.summary.clone()));
    let gaps = r.gaps.iter().take(4);
    let hint = match r.items.is_empty() {
        true => "Nothing to zoom to.",
        false => "Click to zoom to this lane.",
    };
    let shared = r.kind == Kind::Lead;
    Card {
        title,
        mono: r.kind == Kind::Check,
        lines,
        warnings: gaps
            .map(|(a, b, why)| format!("{} {}", gap_word(why), between(*a, *b)))
            .collect(),
        note: shared.then(|| format!("{SPLIT} This lane shows this work’s share.")),
        hint: hint.into(),
        ..Card::default()
    }
}

pub fn path(m: &Model, seg: usize) -> Card {
    let s = &m.path[seg];
    let when = format!("{} · {}", dur(s.end - s.start), from_to(s.start, s.end));
    let Some(step) = s.step else {
        let note = "Nothing recorded covers this stretch of the path, which usually means missing data rather than a \
                    real pause.";
        return Card {
            title: "Nothing running".into(),
            danger: true,
            lines: vec![when],
            note: Some(note.into()),
            hint: "Click to zoom to it.".into(),
            ..Card::default()
        };
    };
    let who = s.row.map(|r| format!("{} · ", m.rows[r].name));
    let hint = match leads(&m.steps[step]) {
        true => "Click to open it.",
        false => "Click to zoom to it.",
    };
    let words = s.label.clone().unwrap_or_else(|| words::kind(&s.kind));
    Card {
        title: words,
        mono: s.label.is_some(),
        tag: s.part.map(Part::label),
        lines: vec![format!("{}{when}", who.unwrap_or_default())],
        note: Some("On the critical path: the work’s wall time is these steps end to end.".into()),
        hint: hint.into(),
        ..Card::default()
    }
}

#[cfg(test)]
mod tests {
    use link::json::Json;
    use link::wire::Wire;

    use super::*;

    /// 2026-10-19, 12:00 UTC.
    const NOON: i64 = 1_792_411_200_000;

    fn step(id: u64, kind: &str, from: i64, to: i64, more: &str) -> Step {
        let text = format!(
            r#"{{"id":{id},"kind":"{kind}","cat":"tools","lane":"task:1","startMs":{},"endMs":{},"status":"ok"{more}}}"#,
            NOON + from,
            NOON + to
        );
        Json::parse_str(&text).and_then(Step::wire).expect("a step")
    }

    fn model(steps: Vec<Step>) -> Model {
        Model::new(steps, None, None, &Names::default(), NOON + 600_000)
    }

    /// The card of the first bar when 1,000 px hold all of it.
    fn first(m: &Model) -> Card {
        let bars = m.bars(0, m.whole(1000.0), 1000.0, None);
        bar(m, 0, &bars[0], &Names::default(), NOON + 600_000)
    }

    #[test]
    fn a_step_says_how_it_ended_and_where_a_press_leads() {
        let ran =
            r#","label":"bun test","exitCode":1,"machineId":"devbox","threadId":"t","itemId":"i""#;
        let failed = ran.replace(r#","exitCode":1"#, "");
        let card = first(&model(vec![step(1, "tool.bash", 0, 90_000, ran)]));
        assert_eq!((card.title.as_str(), card.mono), ("bun test", true));
        assert_eq!(card.hint, "Click to open the transcript.");
        assert!(!card.lines.join(" ").contains("failed"), "{card:?}");

        let mut own = step(1, "tool.bash", 0, 90_000, &failed);
        own.status = Status::Failed;
        let card = first(&model(vec![own]));
        assert!(card.lines[0].ends_with("failed"), "{card:?}");

        let going = Step {
            end: None,
            ..step(1, "tool.bash", 0, 0, "")
        };
        let card = first(&model(vec![going]));
        assert!(card.lines.iter().any(|l| l.ends_with("still running")));
        assert_eq!(card.hint, "Click to zoom to it.", "it leads nowhere");
    }

    #[test]
    fn a_check_names_where_it_opens() {
        let on = |url: &str| {
            let more = format!(r#","extra":{{"check":"build","url":"{url}"}}"#);
            first(&model(vec![step(1, "ci.check", 0, 90_000, &more)])).hint
        };
        assert_eq!(
            on("https://github.com/a/b/runs/1"),
            "Click to open the check on GitHub."
        );
        assert_eq!(on("https://ci.example.com/1"), "Click to open the check.");
    }

    #[test]
    fn what_is_too_short_to_draw_is_summed() {
        let from = |id: u64| 500_000 + id as i64 * 10;
        let short = |id: u64| step(id, "tool.bash", from(id), from(id) + 10, "");
        let mut steps: Vec<Step> = (0..20).map(short).collect();
        steps.push(step(98, "tool.bash", 0, 100_000, ""));
        steps.push(step(99, "tool.bash", 550_000, 600_000, ""));
        let m = model(steps);
        let bars = m.bars(0, m.whole(1000.0), 1000.0, None);
        assert_eq!(bars.len(), 3);
        let card = bar(&m, 0, &bars[1], &Names::default(), NOON);
        assert!(card.title.starts_with("20 steps, mostly "), "{card:?}");
        assert_eq!(card.hint, "Click to zoom in.");
    }
}
