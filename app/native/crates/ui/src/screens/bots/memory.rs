//! What is remembered: of a bot, on its Memory, and of the person, on Your memory. The first file is on the page, each
//! topic is a page of its own.

use std::collections::BTreeSet;

use link::calls::bots::{Act, Change, Done, File, Got, Memory, Nightly, Read, Recall, RunState, Scope, memory};
use link::model::BotId;
use rune::{Cx, El, TextEdit, Tx, text};

use super::super::settings::parts::{
    Leaf, Tone, card, entry, leaf, list, live, notice, plain_card, setting,
};
use super::super::settings::{self, Page};
use super::bits::search;
use super::{act, changes, doing, entries, failed, import, kept, words};
use crate::State as App;
use crate::kit::{self, Kind};
use crate::theme;

#[derive(Default)]
pub struct State {
    search: TextEdit,
    /// The topic whose own page is open.
    topic: Option<String>,
    /// What is unfolded, by its key.
    out: BTreeSet<String>,
    pub entries: entries::State,
    pub import: import::State,
    /// Why the cleanup that was asked for doesn't run.
    refused: Option<String>,
    /// What has the keyboard at the next frame.
    pub next: Option<String>,
}

#[cfg(test)]
impl State {
    pub fn refused(&self) -> Option<&str> {
        self.refused.as_deref()
    }
}

pub(super) fn mine(s: &mut App) -> &mut State {
    &mut s.screens.bots.memory
}

pub(super) fn state(s: &App) -> &State {
    &s.screens.bots.memory
}

pub(super) fn reads(bot: &BotId, out: &mut Vec<Read>) {
    out.extend([
        Read::Settings(bot.clone()),
        Read::Memory(Some(bot.clone())),
        Read::Nightly(bot.clone()),
        Read::Prompts(Some(bot.clone())),
    ]);
}

pub(super) fn tick(s: &mut App, tx: &mut Tx) {
    if let Some(key) = mine(s).next.take() {
        tx.focus_when_shown(key, true);
    }
}

/// Another page: what was typed and not saved stays.
pub(super) fn leave(s: &mut App) {
    let mine = mine(s);
    let before = std::mem::take(mine);
    mine.entries = before.entries.unsaved();
    mine.import = before.import.unsaved();
}

pub(super) fn did(s: &mut App, act: Act, done: Done, here: bool) {
    match (act, done) {
        (Act::Memory(file, change), _) => entries::did(s, file, change, here),
        (Act::CleanUp(_), Done::Cleaning(why)) if here => mine(s).refused = why,
        (Act::Import(_), done) => import::did(s, done),
        _ => {}
    }
}

fn closed(s: &mut App) {
    mine(s).topic = None;
}

/// This topic is gone, and so is its page.
pub(super) fn gone(s: &mut App, topic: Option<&String>) {
    mine(s).topic.take_if(|open| Some(&*open) == topic);
}

/// Whether what has this key is unfolded.
pub(super) fn out(s: &App, key: &str) -> bool {
    state(s).out.contains(key)
}

pub(super) fn flip(key: &str) -> impl Fn(&mut App) + Clone + 'static {
    let key = key.to_string();
    move |s| {
        let out = &mut mine(s).out;
        if !out.remove(&key) {
            out.insert(key.clone());
        }
    }
}

pub(super) fn typed(s: &App) -> &str {
    state(s).search.text.trim()
}

/// Those a search is for.
fn matching(s: &App, file: &Recall) -> usize {
    let hits = memory::lines(file).into_iter().filter(|l| !l.heading && memory::has(&l.text, typed(s)));
    hits.count()
}

pub(super) fn read_of<'a>(s: &'a App, bot: Option<&BotId>) -> Option<&'a Memory> {
    match kept(s, &Read::Memory(bot.cloned())).last.as_ref()? {
        Got::Memory(it) => Some(it),
        _ => None,
    }
}

fn topics(all: &[Recall]) -> impl Iterator<Item = (&str, &Recall)> {
    all.iter().filter_map(|f| Some((f.topic.as_deref()?, f)))
}

fn finder(cx: &Cx<App>, s: &App) -> El {
    let field = search(cx, "memory.search", "Search entries", &state(s).search, |s| &mut mine(s).search, |_, _| {});
    field.w(220.0)
}

fn topic_key(topic: &str) -> String {
    format!("topic.{topic}")
}

/// A topic's own page, while one is open.
fn opened(s: &App, cx: &mut Cx<App>, bot: Option<&BotId>, all: &[Recall]) -> Option<Leaf> {
    let topic = state(s).topic.as_ref()?;
    let file = File { bot: bot.cloned(), topic: Some(topic.clone()) };
    if !topics(all).any(|(name, _)| name == topic) && !entries::dirty(s, &file) {
        return None;
    }
    let title = file.name();
    let hint = bot.map(|_| "Read only when its work comes up.");
    let body = entries::card_of(s, cx, &file, &title, hint, None);
    Some(leaf().title(topic).back("Memory", topic_key(topic), |s, _| closed(s)).aside(finder(cx, s)).child(body))
}

fn topic_list(s: &App, cx: &Cx<App>, all: &[Recall]) -> Option<El> {
    let searching = !typed(s).is_empty();
    let row = |(topic, file): (&str, &Recall)| {
        let n = if searching { matching(s, file) } else { memory::lines(file).iter().filter(|l| !l.heading).count() };
        let says = match (searching, n) {
            (true, 1) => "1 match".into(),
            (true, n) => format!("{n} matches"),
            (_, n) => words::count(n as u64, "line"),
        };
        let name = topic.to_string();
        entry(cx, topic_key(topic), topic).meta(says).opens(move |s: &mut App| mine(s).topic = Some(name.clone())).into()
    };
    let rows: Vec<El> = topics(all).map(row).collect();
    let hint = "Each is read only when its work comes up.";
    (!rows.is_empty()).then(|| card(cx, "Topics").hint(hint).child(list("Topics", rows)).into())
}

/// Over the page: nothing on it has what is searched for.
fn none(s: &App, cx: &Cx<App>, files: &[&Recall]) -> Option<El> {
    let typed = typed(s);
    let found = typed.is_empty() || files.iter().any(|f| matching(s, f) > 0);
    let words = format!("No entry has “{typed}”.");
    (!found).then(|| text(words).font(theme::md()).color(theme::of(cx).quiet).wrap().role("status"))
}

/// The card of a memory nothing is known of yet, or why there is nothing newer over what is.
fn unread(s: &App, cx: &Cx<App>, read: &Read, title: &str, what: &str) -> Vec<El> {
    let kept = kept(s, read);
    let rows = kept.view(s, cx, what, super::again, |_| Vec::new());
    if kept.last.is_some() {
        return rows;
    }
    let out = card(cx, title);
    vec![if matches!(read, Read::Memory(Some(_))) { out.reveal("memory") } else { out }.children(rows).into()]
}

pub(super) fn of_bot(s: &App, cx: &mut Cx<App>, bot: &BotId) -> Leaf {
    let read = Read::Memory(Some(bot.clone()));
    let lost = unread(s, cx, &read, "Always on", "what this bot remembers");
    let known = read_of(s, Some(bot));
    let none_read = Vec::new();
    let files = known.map_or(&none_read, |m| &m.files);
    if let Some(leaf) = opened(s, cx, Some(bot), files) {
        return leaf;
    }
    let mut out = leaf().aside(finder(cx, s)).children(lost);
    if let Some(m) = known {
        let all: Vec<&Recall> = files.iter().collect();
        let first = File { bot: Some(bot.clone()), topic: None };
        let hint = "Always read. What the lead remembers about this bot: edit or delete anything that's wrong.";
        out = out
            .children(changes::held(s, cx, bot, &m.held))
            .children(none(s, cx, &all))
            .child(entries::card_of(s, cx, &first, "Always on", Some(hint), Some("memory")))
            .children(topic_list(s, cx, files))
            .children(changes::recent(s, cx, changes::of_bot(m)));
    }
    out.child(refresh(s, cx, bot)).child(more(s, cx, bot))
}

/// The person's own.
pub(super) fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    let lost = unread(s, cx, &Read::Memory(None), "Your memory", "your memory");
    let known = read_of(s, None);
    let none_read = Vec::new();
    let files = known.map_or(&none_read, |m| &m.yours);
    if let Some(leaf) = opened(s, cx, None, files) {
        return leaf;
    }
    let mut out = leaf().aside(finder(cx, s)).children(lost);
    if let Some(m) = known {
        if let Some(run) = m.last.as_ref().filter(|run| run.state == RunState::Failed) {
            let why = run.why.as_deref().unwrap_or("it failed");
            out = out.child(notice(cx, Tone::Danger, format!("Your memory's last cleanup didn't run: {why}"), None));
        }
        let all: Vec<&Recall> = std::iter::once(&m.you).chain(files).collect();
        let hint = "How you work, as the leads remember it. The agents of work you start read it, and only you edit it.";
        out = out
            .children(none(s, cx, &all))
            .child(entries::card_of(s, cx, &File { bot: None, topic: None }, "Your memory", Some(hint), None))
            .children(topic_list(s, cx, files))
            .children(changes::recent(s, cx, changes::of_person(m)));
    }
    out.children(import::card_of(s, cx))
}

fn runs(job: &Nightly, asked: bool, h24: bool) -> String {
    let Some(last) = &job.last else {
        let next = job.next.map(|at| format!("Next run {} · ", words::next(at.0, h24)));
        return next.unwrap_or_default() + "Not run yet.";
    };
    if last.state == RunState::Running && asked {
        return "Refreshing: a line in the chat lists what it changed.".into();
    }
    let why = last.why.as_deref().unwrap_or("no reason given");
    let counts = [(last.added, "added"), (last.replaced, "updated"), (last.removed, "removed")];
    let counts = counts.iter().filter(|(n, _)| *n > 0).map(|(n, word)| format!("{n} {word}"));
    let counts: Vec<String> = counts.collect();
    let changed = if counts.is_empty() { "no changes".into() } else { counts.join(", ") };
    let went = match &last.state {
        RunState::Skipped => format!(": skipped, {why}"),
        RunState::Failed => format!(": failed, {why}"),
        RunState::Running => String::new(),
        _ => format!(": {changed}"),
    };
    let word = if last.state == RunState::Running { "Started" } else { "Last run" };
    let by = if last.began == "manual" { " (Run now)" } else { "" };
    let ends = if went.ends_with(['.', '!', '?']) { "" } else { "." };
    let last = format!("{word} {}{by}{went}{ends}", words::when(last.at.0, h24));
    match job.next {
        Some(at) => format!("{last} Next run {}.", words::next(at.0, h24)),
        None => last,
    }
}

fn refresh(s: &App, cx: &Cx<App>, bot: &BotId) -> El {
    let job = match &kept(s, &Read::Nightly(bot.clone())).last {
        Some(Got::Nightly(job)) => job.as_ref(),
        _ => None,
    };
    let asking = doing(s, bot, |act| matches!(act, Act::CleanUp(_)).then_some(())).is_some();
    let last = job.and_then(|job| job.last.as_ref());
    let busy = asking || last.is_some_and(|run| run.state == RunState::Running);
    let night = job.map_or("Every night".into(), |job| format!("Every night at {} ({})", job.at, job.zone));
    let hint = format!(
        "{night} when there was chat or work, the lead adds what it missed to memory, merges repeats, removes what's no \
         longer true, and lists the changes in the chat, each with Undo."
    );
    let of = bot.clone();
    let press = move |s: &mut App| {
        mine(s).refused = None;
        act(s, Act::CleanUp(of.clone()));
    };
    let button = kit::button(cx, "refresh.run", if busy { "Refreshing…" } else { "Run now" }, Kind::Secondary, press);
    let row = setting(cx, "Tidy it now").hint(hint).control(button.busy(busy).disabled(!live(s) && !busy));
    let row = match (&state(s).refused, job) {
        (Some(why), _) => row.says(Tone::Warning, format!("Not run: {why}")),
        (None, Some(job)) => {
            let asked = last.is_some_and(|run| run.began == "manual");
            row.line(runs(job, asked, cx.uses_24_hour_time()))
        }
        _ => row,
    };
    let why = failed(s, cx, |act| matches!(act, Act::CleanUp(_)));
    card(cx, "Memory refresh").child(super::general::with(row, why)).into()
}

/// What else its agents are told, each a page of its own.
fn more(s: &App, cx: &Cx<App>, bot: &BotId) -> El {
    let edits = match &kept(s, &Read::Prompts(Some(bot.clone()))).last {
        Some(Got::Prompts(it)) => {
            it.all.iter().filter(|p| p.scope == Scope::Bot).count() + it.lost.iter().filter(|p| p.scope == Scope::Bot).count()
        }
        _ => 0,
    };
    let skills = entry(cx, "bot.skills", "Skills").hint("How to do a kind of work, which its agents read when it comes up.");
    let prompts = entry(cx, "builtin-prompts", "Built-in prompts").hint("What fleetd itself tells this bot's agents.");
    let prompts = if edits > 0 { prompts.meta(format!("{edits} edited")) } else { prompts };
    let rows = [
        skills.opens(|s: &mut App| settings::show(s, Page::Skills)).into(),
        prompts.opens(|s: &mut App| settings::show(s, Page::Prompts)).into(),
    ];
    plain_card(cx).child(list("What else its agents are told", rows)).into()
}

/// An undone delete is put back by the toast that told it.
pub(super) fn put_back(file: File, change: Change) -> impl Fn(&mut App, &mut Tx) + 'static {
    move |s, _| act(s, Act::Memory(file.clone(), change.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use link::calls::bots::Refreshed;
    use link::wire::Time;

    #[test]
    fn a_run_says_how_it_went() {
        let run = |state, why: Option<&str>, added| Refreshed {
            at: Time(0),
            began: "nightly".into(),
            state,
            added,
            replaced: 0,
            removed: added,
            why: why.map(Into::into),
        };
        let job = |last| Nightly { at: "04:00".into(), zone: "Europe/Berlin".into(), on: true, last, next: None };
        let says = |last, asked| runs(&job(last), asked, true);
        assert_eq!(says(None, false), "Not run yet.");
        assert!(says(Some(run(RunState::Done, None, 2)), false).ends_with(": 2 added, 2 removed."));
        assert!(says(Some(run(RunState::Done, None, 0)), false).ends_with(": no changes."));
        assert!(says(Some(run(RunState::Skipped, Some("nothing was said."), 0)), false).ends_with(": skipped, nothing was said."));
        assert!(says(Some(run(RunState::Running, None, 0)), true).starts_with("Refreshing"));
        assert!(says(Some(run(RunState::Running, None, 0)), false).starts_with("Started"));
    }
}
