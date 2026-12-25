//! Who merges a bot's pull requests, by which rules, and how fleetd does it.

use link::calls::bots::{Bot, MergeMode, Merger, Risks, Set, Shared, UpToDate};
use link::model::BotId;
use rune::{Cx, El, TextEdit, col, row};

use super::super::settings;
use super::super::settings::parts::{Row, Tone, choice_if, live, notice, setting, words_button};
use super::bits::area;
use super::general::with;
use super::words::{Host, all_of, host, hosts};
use super::{set, setting_to, settings_of, unset};
use crate::State as App;
use crate::kit::{self, Kind};

#[derive(Default)]
pub struct State {
    /// The rules on show, while they are being read or written.
    open: Option<Edits>,
}

struct Edits {
    itself: TextEdit,
    person: TextEdit,
    /// What the workspace had when they were opened.
    from: Risks,
}

impl Edits {
    fn new(from: Risks) -> Edits {
        Edits { itself: TextEdit::new(from.itself.join("\n")), person: TextEdit::new(from.person.join("\n")), from }
    }

    fn typed(&self) -> Risks {
        Risks { itself: lines(&self.itself.text), person: lines(&self.person.text) }
    }

    fn dirty(&self) -> bool {
        self.typed() != self.from
    }
}

/// One rule a line; empty ones aren't.
fn lines(text: &str) -> Vec<String> {
    text.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect()
}

fn mine(s: &mut App) -> &mut State {
    &mut s.screens.bots.rules.merging
}

/// Older hubs say nothing, and merge.
pub(super) fn merger(s: &App, bot: &Bot) -> Merger {
    let chosen = setting_to(s, &bot.id(), |set| match set {
        Set::Merges(it) => Some(it.clone()),
        _ => None,
    });
    match chosen.or_else(|| bot.merges.clone()) {
        Some(Merger::People) => Merger::People,
        _ => Merger::Fleetd,
    }
}

fn names(hosts: &[Host]) -> String {
    let all: Vec<&str> = hosts.iter().map(|h| h.name).collect();
    if all.is_empty() { "GitHub".into() } else { all.join(" or ") }
}

fn on_hosts(bot: &Bot) -> Vec<Host> {
    hosts(bot.repos.iter().filter_map(|r| r.key.as_deref()))
}

/// The rules were saved: they are what a next change begins from.
pub(super) fn did(s: &mut App, saved: Risks) {
    if let Some(open) = &mut mine(s).open {
        open.from = saved;
    }
}

pub(super) fn who(s: &App, cx: &mut Cx<App>, bot: &Bot, may: bool) -> El {
    let id = bot.id();
    let now = merger(s, bot);
    let people = now == Merger::People;
    let hint = format!(
        "Who merges the bot's pull requests once they're reviewed and their tests pass.\n\n\
         You: fleetd reviews its PRs and keeps them up to date, merges only those its rules let merge themselves, and \
         tells you when each other one is ready; you merge it on {}.\n\n\
         fleetd: The merge train (fleetd's own way of testing and merging reviewed pull requests) merges each one once \
         it's reviewed and its tests pass. One with the hold label waits for you either way.",
        names(&on_hosts(bot))
    );
    let mut out = setting(cx, "Who merges").reveal("projects.merges").hint(hint);
    let rules = settings_of(s, &id).and_then(|it| it.rules.as_ref());
    let rules = rules.filter(|_| people && may);
    let open = s.screens.bots.rules.merging.open.as_ref();
    if let Some(rules) = rules {
        let (is_open, from) = (open.is_some(), rules.clone());
        let press = move |s: &mut App| mine(s).open = if is_open { None } else { Some(Edits::new(from.clone())) };
        out = out.control(words_button(cx, "merges.rules", if is_open { "Hide rules" } else { "Rules" }, Tone::Quiet, true, press));
    }
    let of = id.clone();
    let choice = choice_if(cx, "merges", "Who merges", &[(true, "You"), (false, "fleetd")], people, live(s) && may, move |s, people| {
        let to = if people { Merger::People } else { Merger::Fleetd };
        let now = super::general::known(s, &of);
        if merger(s, &now) != to {
            set(s, &of, Set::Merges(to));
        }
    });
    out = with(out.control(choice), unset(s, cx, |set| matches!(set, Set::Merges(_))));
    match (rules, open) {
        (Some(now), Some(open)) => out.below(editor(s, cx, &id, now, open)).into(),
        _ => out.into(),
    }
}

fn editor(s: &App, cx: &mut Cx<App>, bot: &BotId, now: &Risks, open: &Edits) -> El {
    let label = |words: &str| rune::text(words.to_string()).font(crate::theme::sm()).color(crate::theme::of(cx).text);
    let tall = |edit: &TextEdit| edit.text.split('\n').count().clamp(3, 12);
    let first = area(cx, "rules.itself", "Merges itself when every file matches", &open.itself, tall(&open.itself), |s: &mut App| {
        &mut mine(s).open.as_mut().expect("the rules are open").itself
    });
    let second = area(cx, "rules.person", "Always waits for a person when any file matches", &open.person, tall(&open.person), |s: &mut App| {
        &mut mine(s).open.as_mut().expect("the rules are open").person
    });
    let about = "One a line: a path such as docs/** or *.sql, or a kind. Merges itself: docs, tests, lockfile-bumps \
                 (lockfile-only patch or minor bumps), formatting (blank lines and spaces at a line's end only). Always a \
                 person: auth, billing, migrations, infra, ci, secrets.";
    let about = label(about).color(crate::theme::of(cx).quiet).wrap();
    let out = col().w_full().gap(12.0).child(about);
    let out = out.child(first).child(second).children(unset(s, cx, |set| matches!(set, Set::Rules(_))));
    if !open.dirty() {
        return out;
    }
    let busy = setting_to(s, bot, |set| matches!(set, Set::Rules(_)).then_some(())).is_some();
    // Another person's change since they were opened: saving would drop it, which is said first.
    let out = if *now != open.from && !busy {
        out.child(notice(cx, Tone::Warning, "Someone changed these rules since you opened them. Saving replaces theirs; Cancel shows them.", None))
    } else {
        out
    };
    let (of, typed, back) = (bot.clone(), open.typed(), now.clone());
    let save = kit::button(cx, "rules.save", if busy { "Saving…" } else { "Save rules" }, Kind::Primary, move |s: &mut App| {
        set(s, &of, Set::Rules(typed.clone()));
    });
    let cancel = kit::button(cx, "rules.cancel", "Cancel", Kind::Secondary, move |s: &mut App| {
        mine(s).open = Some(Edits::new(back.clone()));
        s.screens.bots.failed.retain(|(act, _)| !matches!(act, super::Act::Set(_, Set::Rules(_))));
    });
    out.child(row().gap(8.0).child(save.busy(busy).disabled(!live(s) && !busy).build()).child(cancel.disabled(busy).build()))
}

const TEST_FIRST: &str = "Ready pull requests merge in groups, only after their combined code passes the tests, so main never \
    breaks. If one fails, the others in its group are tried one at a time.";
const VERIFY_AFTER: &str = "Each reviewed pull request merges as soon as its own tests pass on the latest main, up to 4 at once \
    unless the repo sets another number, so a slow or failing one holds up no other. If main then breaks, fleetd finds the pull \
    request that broke it, undoes it and sends it back to the agent that wrote it. A test that passes when run again never causes \
    an undo.";

fn shared_with(shared: &Shared) -> String {
    format!("Shared with {} (same repo): a change here changes it there too.", all_of(&shared.bots))
}

/// Its main wants every branch up to date first: what that means here, and who ends it.
fn up_to_date(rule: &UpToDate, admin: bool) -> String {
    let line = &rule.line;
    match (rule.may_end, admin) {
        (true, true) => line.clone(),
        (true, false) => format!("{line} Ask a workspace admin to turn it off."),
        (false, _) if line.contains("organization") => line.clone(),
        (false, _) => {
            let on = host(&rule.repo).name;
            format!("{line} An admin of the repo turns off \"Require branches to be up to date\" on {on}.")
        }
    }
}

pub(super) fn how(s: &App, cx: &mut Cx<App>, bot: &Bot, may: bool) -> Row {
    let id = bot.id();
    let out = setting(cx, "How it merges").reveal("projects.merge_mode");
    let all = on_hosts(bot);
    let alone: Vec<&Host> = all.iter().filter(|h| !h.full).collect();
    let one_by_one = |h: &&Host| format!("{} has no way to test PRs together, so they merge one by one.", h.name);
    let mut line: Vec<String> = alone.iter().map(one_by_one).collect();
    if !all.is_empty() && alone.len() == all.len() {
        return out.line(line.join(" "));
    }
    let known = settings_of(s, &id);
    let shared = known.and_then(|it| it.shared.as_ref());
    let mode = shared.map(|it| &it.mode).or(bot.merge_mode.as_ref());
    let chosen = setting_to(s, &id, |set| match set {
        Set::MergeMode(it) => Some(it),
        _ => None,
    });
    let after = chosen.or(mode) == Some(&MergeMode::VerifyAfter);
    line.extend(shared.map(shared_with));
    let hint = format!(
        "How the merge train, fleetd's own way of testing and merging reviewed pull requests, lands the bot's pull \
         requests.\n\nTest, then merge: {TEST_FIRST}\n\nMerge, then verify: {VERIFY_AFTER}"
    );
    let all = [(false, "Test, then merge"), (true, "Merge, then verify")];
    let of = id.clone();
    let choice = choice_if(cx, "merge-mode", "How it merges", &all, after, live(s) && may, move |s, to| {
        if to != after {
            set(s, &of, Set::MergeMode(if to { MergeMode::VerifyAfter } else { MergeMode::TestFirst }));
        }
    });
    let mut out = out.hint(hint).control(choice);
    if !line.is_empty() {
        out = out.line(line.join(" "));
    }
    out = with(out, unset(s, cx, |set| matches!(set, Set::MergeMode(_))));
    let rule = known.and_then(|it| it.up_to_date.iter().find(|r| host(&r.repo).full)).filter(|_| after);
    let Some(rule) = rule else { return out };
    let admin = settings::admin(s);
    let off = (rule.may_end && may).then(|| {
        let busy = setting_to(s, &id, |set| matches!(set, Set::UpToDateOff(_)).then_some(())).is_some();
        let (of, repo) = (id.clone(), rule.repo.clone());
        let press = move |s: &mut App| set(s, &of, Set::UpToDateOff(repo.clone()));
        let words = if busy { "Turning off…" } else { "Turn off" };
        kit::button(cx, "up-to-date.off", words, Kind::Secondary, press).busy(busy).disabled(!live(s)).into()
    });
    let out = out.below(notice(cx, Tone::Warning, up_to_date(rule, admin), off));
    with(out, unset(s, cx, |set| matches!(set, Set::UpToDateOff(_))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_rule_is_a_line() {
        assert_eq!(lines(" docs/** \n\n*.sql\n"), ["docs/**", "*.sql"]);
        let from = Risks { itself: vec!["docs".into()], person: Vec::new() };
        let mut open = Edits::new(from);
        assert!(!open.dirty());
        open.itself = TextEdit::new("docs\n\n");
        assert!(!open.dirty(), "an empty line is no rule");
        open.person = TextEdit::new("auth");
        assert!(open.dirty());
    }

    #[test]
    fn who_can_end_the_up_to_date_rule_is_named() {
        let rule = |line: &str, may_end| UpToDate { repo: "github.com/acme/web".into(), base: "main".into(), line: line.into(), may_end };
        let line = "main wants branches up to date.";
        assert_eq!(up_to_date(&rule(line, true), true), line);
        assert!(up_to_date(&rule(line, true), false).ends_with("Ask a workspace admin to turn it off."));
        assert!(up_to_date(&rule(line, false), true).ends_with("on GitHub."));
        let org = "An organization rule wants branches up to date.";
        assert_eq!(up_to_date(&rule(org, false), true), org);
    }
}
