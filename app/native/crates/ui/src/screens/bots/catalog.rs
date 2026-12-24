//! fleetd's own prompts in a person's words: a plain name and what each is for, by what someone is looking for. One
//! this app has no words for has the hub's.

use link::calls::bots::{Group, Prompt, Retired, Saved, Scope, Text, Warning};

use super::bits::capital;

pub struct Kind {
    pub name: &'static str,
    pub about: &'static str,
    group: Option<Group>,
}

/// In the order they stand in.
pub const KINDS: [Kind; 5] = [
    Kind {
        name: "The lead",
        about: "Its role and rules, how it talks, and what it is sent as work comes in.",
        group: Some(Group::Lead),
    },
    Kind { name: "Task agents", about: "The first message of each agent the lead starts.", group: Some(Group::Tasks) },
    Kind { name: "Reviews and checks", about: "What a pull request's reviewer is told.", group: Some(Group::Reviews) },
    Kind { name: "Messages", about: "What reaches an agent while it runs.", group: Some(Group::Messages) },
    Kind { name: "Other", about: "Prompts this version of the app has no description for yet.", group: None },
];

struct Known {
    id: &'static str,
    group: Group,
    name: &'static str,
    about: &'static str,
}

const fn known(id: &'static str, group: Group, name: &'static str, about: &'static str) -> Known {
    Known { id, group, name, about }
}

/// In the order they stand in.
static KNOWN: [Known; 6] = [
    known(
        "lead.start",
        Group::Lead,
        "Lead's role, rules and playbooks",
        "What the lead does, what it must never do, and how it runs a bug fix, a feature or research.",
    ),
    known(
        "lead.voice",
        Group::Lead,
        "Voice",
        "How the lead talks in chat: short bubbles, exact details, and the blocks it can show.",
    ),
    known(
        "lead.models",
        Group::Lead,
        "Models",
        "What the lead knows of the models its agents may run on, and how to pick one per task.",
    ),
    known("task.brief.write", Group::Tasks, "Writer task", "First message of a task that changes code and opens a pull request."),
    known("review.reviewer", Group::Reviews, "Reviewer", "Reviews a pull request each round, by the bot's review rules."),
    known(
        "steer.message",
        Group::Messages,
        "Your message to a running agent",
        "Your words (or the lead's) delivered straight to a running agent.",
    ),
];

fn place(id: &str) -> Option<usize> {
    KNOWN.iter().position(|it| it.id == id)
}

pub fn name<'a>(id: &str, title: &'a str) -> &'a str {
    place(id).map_or(title, |at| KNOWN[at].name)
}

/// The hub's "per new `project_stop`" as "Sent per new project stop."
fn sent(when: &str) -> String {
    let when = when.trim().replace('`', "");
    let when = when.strip_suffix('.').unwrap_or(&when);
    let tool = |word: &str| word.contains('_') && word.chars().all(|c| c.is_ascii_lowercase() || "_.,;:()".contains(c));
    let words = when.split(' ').map(|w| if tool(w) { w.replace('_', " ") } else { w.into() });
    let words: Vec<String> = words.collect();
    if when.is_empty() { String::new() } else { format!("Sent {}.", words.join(" ")) }
}

pub fn about(it: &Prompt) -> String {
    place(&it.id).map_or_else(|| sent(&it.sent), |at| KNOWN[at].about.into())
}

fn kind(it: &Prompt) -> usize {
    let group = place(&it.id).map_or(&it.group, |at| &KNOWN[at].group);
    KINDS.iter().position(|kind| kind.group.as_ref() == Some(group)).unwrap_or(KINDS.len() - 1)
}

fn order(it: &Prompt) -> (usize, usize, String) {
    let at = place(&it.id).unwrap_or(KNOWN.len());
    (kind(it), at, name(&it.id, &it.title).to_lowercase())
}

/// Those edited at this level, then the rest by kind.
pub fn listed(all: &[Prompt], level: Scope) -> (Vec<&Prompt>, Vec<(&'static Kind, Vec<&Prompt>)>) {
    let mut all: Vec<&Prompt> = all.iter().collect();
    all.sort_by_cached_key(|it| order(it));
    let (edited, rest): (Vec<_>, Vec<_>) = all.into_iter().partition(|it| it.scope == level);
    let rest = rest.chunk_by(|a, b| kind(a) == kind(b));
    (edited, rest.map(|some| (&KINDS[kind(some[0])], some.to_vec())).collect())
}

/// A note is what fleetd's "wake" and "digest" are to a person.
fn note(title: &str) -> Option<&str> {
    let (what, rest) = title.trim().split_once(':')?;
    let is = what.eq_ignore_ascii_case("wake") || what.eq_ignore_ascii_case("digest");
    Some(rest.trim()).filter(|rest| is && !rest.is_empty())
}

pub fn retired_name(it: &Retired) -> String {
    match note(&it.title) {
        Some(note) => format!("The lead's “{note}” note"),
        None => capital(&it.title),
    }
}

/// The prompt that what it said now belongs in.
pub fn target(it: &Retired) -> Option<(&str, &str)> {
    let id = it.now.as_deref()?;
    Some((id, name(id, id)))
}

pub fn retired_advice(it: &Retired) -> String {
    match target(it) {
        Some((_, name)) => {
            format!("fleetd doesn't send it any more. If you still want what it said, copy it into {name}.")
        }
        None => "fleetd doesn't send it any more, and no other prompt takes its place. Copy what you still need into \
                 memory."
            .into(),
    }
}

pub fn retired_why(it: &Retired) -> String {
    let mut words = it.why.split(|c: char| !c.is_alphanumeric());
    let of_notes = words.any(|w| ["wake", "wakes", "digest", "digests"].iter().any(|it| w.eq_ignore_ascii_case(it)));
    if of_notes || note(&it.title).is_some() {
        return "fleetd now writes these notes to the lead itself, and they can't be edited.".into();
    }
    let why = capital(it.why.trim());
    if why.is_empty() || why.ends_with(['.', '?', '!', '…']) { why } else { why + "." }
}

/// Which text is sent, and what a save here changes. `bot` is whose page it is on.
pub fn effect(it: &Text, bot: Option<&str>) -> String {
    let now = match (&it.scope, bot) {
        (Scope::Everywhere, _) => "the workspace-wide edit".into(),
        (Scope::Bot, Some(bot)) => format!("{bot}'s own edit"),
        (Scope::Bot, None) => "a bot's own edit".into(),
        _ => "fleetd's built-in text".to_string(),
    };
    let lands = match bot {
        Some(bot) if it.per_bot => format!("Saving changes it for {bot} only."),
        _ if !it.per_bot => "This prompt has one workspace-wide text: saving changes it for every bot.".into(),
        _ => "Saving changes it for every bot without its own edit.".into(),
    };
    format!("In effect: {now}. {lands}")
}

/// What is wrong, and for a rule that keeps things safe, who still keeps it.
pub fn warning(it: &Warning) -> String {
    let more = match it.enforced.as_deref() {
        _ if it.code != "safety_rule_missing" || it.message.contains("enforces") => "",
        Some("code") => " fleetd still enforces this, so agents will be refused without having been warned.",
        Some("prompt") => " Nothing else enforces this.",
        _ => "",
    };
    format!("{}{more}", it.message)
}

pub fn saved(it: &Saved) -> String {
    let warned = match it.warnings.len() {
        0 => String::new(),
        n => format!(" with {}", super::words::count(n as u64, "warning")),
    };
    format!("Saved{warned}. New agents get it; running ones keep the text they started with.")
}

/// What a reset did, on the page of `bot` or of every bot.
pub fn was_reset(bot: Option<&str>) -> String {
    match bot {
        Some(bot) => {
            format!("{bot}'s own edit is gone; it uses the workspace-wide text again. New agents get it; running ones keep theirs.")
        }
        None => "The workspace-wide edit is gone; fleetd's built-in text applies to every bot without its own edit. New \
                 agents get it; running ones keep theirs."
            .into(),
    }
}

/// What a reset will do.
pub fn will_reset(bot: Option<&str>) -> String {
    match bot {
        Some(bot) => format!(
            "Your edit for {bot} is deleted; {bot} gets the workspace-wide text again. New agents get it; running ones \
             keep theirs."
        ),
        None => "The workspace-wide edit is deleted. Bots with their own edit keep it. New agents get the built-in text; \
                 running ones keep theirs."
            .into(),
    }
}

/// Whether two changes of the same lines still stand side by side in it.
pub fn clashes(text: &str) -> bool {
    let mark = |line: &str| {
        ["<<<<<<<", ">>>>>>>"].iter().any(|m| line.strip_prefix(m).is_some_and(|rest| rest.is_empty() || rest.starts_with(' ')))
    };
    text.lines().any(mark)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prompt(id: &str, title: &str, group: Group, scope: Scope) -> Prompt {
        Prompt { id: id.into(), title: title.into(), group, sent: "per new `task_start` order.".into(), scope, stale: false, own: None }
    }

    fn retired(title: &str, why: &str, now: Option<&str>) -> Retired {
        Retired {
            id: "x".into(),
            title: title.into(),
            text: String::new(),
            why: why.into(),
            scope: Scope::Bot,
            bot: None,
            now: now.map(Into::into),
        }
    }

    #[test]
    fn the_edited_stand_first_and_the_rest_by_kind_in_our_order() {
        let all = [
            prompt("z.new", "Zeta", Group::Shots, Scope::BuiltIn),
            prompt("lead.zz", "A newer one", Group::Lead, Scope::BuiltIn),
            prompt("lead.voice", "x", Group::Lead, Scope::BuiltIn),
            prompt("steer.message", "x", Group::Messages, Scope::Bot),
            prompt("lead.start", "x", Group::Lead, Scope::Bot),
            prompt("review.reviewer", "x", Group::Reviews, Scope::Everywhere),
        ];
        let ids = |some: &[&Prompt]| some.iter().map(|p| p.id.clone()).collect::<Vec<_>>();
        let (edited, rest) = listed(&all, Scope::Bot);
        assert_eq!(ids(&edited), ["lead.start", "steer.message"]);
        let rest: Vec<_> = rest.iter().map(|(kind, some)| (kind.name, ids(some))).collect();
        let is = |name, ids: &[&str]| (name, ids.iter().map(|id| id.to_string()).collect::<Vec<_>>());
        let want = [
            is("The lead", &["lead.voice", "lead.zz"]),
            is("Reviews and checks", &["review.reviewer"]),
            is("Other", &["z.new"]),
        ];
        assert_eq!(rest, want);
        assert_eq!(about(&all[0]), "Sent per new task start order.");
    }

    #[test]
    fn a_retired_prompt_says_what_it_was_and_where_to_go() {
        let it = retired("Wake: task finished", "the wakes are facts now", None);
        assert_eq!(retired_name(&it), "The lead's “task finished” note");
        assert!(retired_why(&it).starts_with("fleetd now writes these notes"));
        assert!(retired_advice(&it).ends_with("into memory."));
        let it = retired("plan task", "it became one prompt", Some("task.brief.write"));
        assert_eq!((retired_name(&it).as_str(), retired_why(&it).as_str()), ("Plan task", "It became one prompt."));
        assert!(retired_advice(&it).ends_with("copy it into Writer task."));
    }

    #[test]
    fn a_missing_rule_says_who_still_keeps_it() {
        let it = |code: &str, enforced: &str, message: &str| {
            let enforced = Some(enforced.into());
            warning(&Warning { code: code.into(), message: message.into(), placeholder: None, rule: None, enforced })
        };
        assert!(it("safety_rule_missing", "code", "Gone.").starts_with("Gone. fleetd still enforces"));
        assert_eq!(it("safety_rule_missing", "prompt", "Gone."), "Gone. Nothing else enforces this.");
        assert_eq!(it("safety_rule_missing", "code", "fleetd enforces it."), "fleetd enforces it.");
        assert_eq!(it("other", "code", "Gone."), "Gone.");
    }

    #[test]
    fn marks_of_a_clash_are_seen_at_a_lines_start_only() {
        assert!(clashes("a\n<<<<<<< yours\nb") && clashes(">>>>>>>"));
        assert!(!clashes("a <<<<<<< b") && !clashes("<<<<<<<<"));
    }
}
