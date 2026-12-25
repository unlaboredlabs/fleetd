//! What the pages say of a machine, as words: how it stands, what is wrong with it, what runs there.

use link::calls::machines::{Check, Computer, Fix, Found, From, Level, On, Role, Standing, Status, Works};

/// The team's own computers, those offline last. What starts agents on fleetd's computers is none.
pub(super) fn computers(all: &Status) -> Vec<&Computer> {
    let mut out: Vec<_> = all.machines.iter().filter(|m| !m.runner).collect();
    out.sort_by_cached_key(|m| (m.status == Standing::Offline, m.name.to_lowercase()));
    out
}

/// The words with a capital first.
pub(super) fn capital(words: &str) -> String {
    let mut all = words.chars();
    match all.next() {
        Some(first) => first.to_uppercase().chain(all).collect(),
        None => String::new(),
    }
}

/// The hub's words as a sentence: a capital first, a full stop last.
pub(super) fn sentence(words: &str) -> String {
    let mut out = capital(words.trim());
    if !out.is_empty() && !out.ends_with(['.', '!', '?', '`']) {
        out.push('.');
    }
    out
}

/// "1 machine", "3 machines".
pub(super) fn count(n: u64, one: &str) -> String {
    match n {
        1 => format!("1 {one}"),
        n => format!("{n} {one}s"),
    }
}

/// How it stands: online, what the workspace says is wrong, or since when nothing was heard of it.
pub(super) fn stands(m: &Computer, now: i64, h24: bool) -> String {
    match m.status {
        Standing::Online => "Online".into(),
        Standing::Degraded => {
            let why = m.reason.as_deref().unwrap_or_default();
            // The page has the fix itself.
            let why = why.split(" Fix:").next().unwrap_or_default().trim();
            let why = why.strip_suffix(['.', ':']).unwrap_or(why);
            if why.is_empty() { "Needs attention".into() } else { capital(why) }
        }
        // A newer workspace's word for it.
        Standing::Other(ref word) => capital(word),
        Standing::Offline if m.seen.0 <= 0 => "Offline".into(),
        Standing::Offline => {
            let (at, day) = (m.seen.0, crate::words::day);
            let since = match day(now) - day(at) {
                1 => format!("yesterday {}", crate::words::clock(at, h24)),
                _ => crate::words::when(at, now, h24),
            };
            format!("Offline since {since}")
        }
    }
}

/// One thing wrong with a machine, and what mends it.
pub(super) struct Problem<'a> {
    /// The check's name.
    pub key: &'static str,
    pub words: String,
    /// Failed, not a warning.
    pub failed: bool,
    pub fix: Option<&'a Fix>,
    /// Claude's sign-in there, which is made from here.
    pub login: bool,
    /// A kind of screen it can't host, with no command that mends it: its Screens say more.
    pub screens: bool,
}

const CHECKS: [&str; 8] = [
    "claude_version",
    "claude_login",
    "runner_conformance",
    "commit_identity",
    "service_manager",
    "git_fetch",
    "android",
    "desktop",
];

/// This machine's check of that name.
pub(super) fn check<'a>(all: &'a [Check], machine: &str, name: &str) -> Option<&'a Check> {
    all.iter().find(|c| {
        let id = c.id.strip_prefix(machine).and_then(|id| id.strip_prefix('/'));
        c.machine.as_deref() == Some(machine) && id == Some(name)
    })
}

/// What failed first, then what only warns; nothing while all is well or not known yet.
pub(super) fn problems<'a>(all: &'a [Check], machine: &str) -> Vec<Problem<'a>> {
    let one = |key: &'static str| {
        let it = check(all, machine, key)?;
        let failed = match it.status {
            Level::Fail => true,
            Level::Warn => false,
            _ => return None,
        };
        let command = it.fix.as_ref().and_then(|f| f.command.as_ref());
        Some(Problem {
            key,
            words: brief(&it.message, machine),
            failed,
            fix: it.fix.as_ref(),
            login: key == "claude_login" && failed,
            screens: matches!(key, "android" | "desktop") && command.is_none(),
        })
    };
    let mut out: Vec<_> = CHECKS.into_iter().filter_map(one).collect();
    out.sort_by_key(|p| !p.failed);
    out
}

/// A message's first sentence, without the machine's name before it and its full stop.
fn brief(message: &str, machine: &str) -> String {
    let own = message.strip_prefix(machine).and_then(|m| m.strip_prefix(": "));
    let own = own.unwrap_or(message);
    let ends = own.char_indices().find(|(at, c)| {
        let next = own[at + c.len_utf8()..].trim_start();
        let spaced = own[at + c.len_utf8()..].starts_with(char::is_whitespace);
        matches!(c, '.' | '!' | '?') && spaced && next.starts_with(|c: char| c.is_ascii_uppercase() || c == '`')
    });
    let first = ends.map_or(own, |(at, c)| &own[..at + c.len_utf8()]);
    let first = first.trim_end().strip_suffix('.').unwrap_or(first.trim_end());
    if first.starts_with(machine) { first.into() } else { capital(first) }
}

/// Why it needs someone; nothing for one that is well.
pub(super) fn needs(m: &Computer, checks: Option<&[Check]>, now: i64, h24: bool) -> Option<String> {
    if m.status != Standing::Online {
        return Some(stands(m, now, h24));
    }
    let wrong = problems(checks?, &m.id);
    wrong.into_iter().find(|p| p.failed).map(|p| p.words)
}

/// Where a fix's command runs. Nothing from a hub that doesn't say: its own words do.
pub(super) fn place(fix: &Fix, name: &str, hosts: Option<&[Found]>) -> Option<String> {
    match fix.on.as_ref()? {
        On::Machine => Some(name.into()),
        On::Other(_) => None,
        On::Workspace => {
            let it = hosts.and_then(|all| all.iter().find(|h| h.from == From::Itself));
            Some(it.map_or_else(|| "the workspace's machine".into(), |h| format!("{}, the workspace", h.machine)))
        }
    }
}

/// What a well machine does now: "2 agents · 1 screen".
pub(super) fn load(agents: Option<u64>, screens: Option<u64>) -> String {
    let some = |n: Option<u64>, one| n.filter(|n| *n > 0).map(|n| count(n, one));
    let all: Vec<_> = [some(agents, "agent"), some(screens, "screen")].into_iter().flatten().collect();
    if all.is_empty() { "Idle".into() } else { all.join(" · ") }
}

/// What it is for, where that isn't the usual both.
pub(super) fn role(it: &Works) -> Option<&'static str> {
    if it.mac.is_some() {
        return Some("Agents' Mac");
    }
    match (it.roles.contains(&Role::Agents), it.screens()) {
        (_, false) => Some("Agents only"),
        (false, true) => Some("Screens only"),
        (true, true) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_check_says_its_first_sentence_without_the_machines_name() {
        let says = |message: &str| brief(message, "lab");
        assert_eq!(says("lab: claude is not logged in. Its agents wait."), "Claude is not logged in");
        assert_eq!(says("Node 1.2 is old. `fleetd update` mends it"), "Node 1.2 is old");
        assert_eq!(says("lab has no key"), "lab has no key");
        assert_eq!(says("Reads example.com first"), "Reads example.com first");
        assert_eq!(says(""), "");
    }

    #[test]
    fn what_runs_there() {
        assert_eq!(load(Some(2), Some(1)), "2 agents · 1 screen");
        assert_eq!(load(Some(0), None), "Idle");
        assert_eq!(sentence("couldn't start"), "Couldn't start.");
        assert_eq!(sentence("run `fleetd up`"), "Run `fleetd up`");
    }
}
