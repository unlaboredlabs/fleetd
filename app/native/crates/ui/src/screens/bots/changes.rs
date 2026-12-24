//! What changed in memory lately, each with its undo, and what waits for an admin.

use link::calls::bots::{Act, Cleanup, Held, Item, Memory, Changed as Change};
use link::model::BotId;
use rune::{Cx, El, IntoPressHandler, col, row, text};

use super::super::settings::parts::{Tone, card, list, live, words_button};
use super::super::settings::{self, Page};
use super::bits::{rest, told};
use super::memory::{flip, out};
use super::{act, failed, may, words};
use crate::State as App;
use crate::kit::{self, Kind};
use crate::theme;

const FEW_HELD: usize = 3;
const FEW: usize = 5;

/// The first of a long list, and the button for the rest.
fn folded<T>(s: &App, cx: &Cx<App>, key: &str, all: &[T], few: usize, one: impl Fn(&T) -> El) -> Vec<El> {
    let folds = all.len() > few + 2;
    let whole = out(s, key);
    let shown = if folds && !whole { &all[..few] } else { all };
    let mut rows: Vec<El> = shown.iter().map(one).collect();
    if folds {
        rows.push(rest(cx, format!("{key}.rest"), format!("Show {} more", all.len() - few), whole, flip(key)));
    }
    rows
}

fn quiet(cx: &Cx<App>, words: impl Into<String>) -> El {
    text(words.into()).font(theme::xs()).color(theme::of(cx).quiet)
}

/// Those that loosen what a bot asks: an admin says whether they are kept.
pub(super) fn held(s: &App, cx: &Cx<App>, bot: &BotId, all: &[Held]) -> Option<El> {
    if all.is_empty() {
        return None;
    }
    let admin = may(s, bot);
    let answering = |message: &str| {
        super::doing(s, bot, |act| match act {
            Act::Held(_, some, keep) if some.iter().any(|it| it == message) => Some((*keep, some.len())),
            _ => None,
        })
    };
    let busy = all.iter().any(|h| answering(&h.message).is_some());
    let on = live(s) && !busy;
    let answer = |some: Vec<String>, keep: bool| {
        let of = bot.clone();
        move |s: &mut App| act(s, Act::Held(of.clone(), some.clone(), keep))
    };
    let row_of = |h: &Held| {
        let key = format!("held.{}", h.message);
        let open = out(s, &key);
        let from = h.by.as_ref().map_or("the lead", |who| &who.name);
        let what = match (&h.replaced, h.forgotten) {
            (_, true) => Some("would take this out".to_string()),
            (Some(old), _) if open => Some(format!("in place of “{old}”")),
            (Some(_), _) => Some("rewrites a line".into()),
            _ => None,
        };
        let detail = [Some(format!("From {from}")), what, h.topic.clone()];
        let detail = quiet(cx, detail.into_iter().flatten().collect::<Vec<_>>().join(" · "));
        let one = told(&key, &h.text, 2, open, flip(&key)).under(if open { detail.wrap() } else { detail.truncate() });
        if !admin {
            return one.build(cx);
        }
        let doing = answering(&h.message).filter(|(_, n)| *n == 1);
        let button = |name: &str, label: &str, wait: &str, kind, keep: bool| {
            let wait = doing.is_some_and(|(it, _)| it == keep).then_some(wait);
            let press = answer(vec![h.message.clone()], keep);
            kit::button(cx, format!("{key}.{name}"), wait.unwrap_or(label), kind, press)
                .busy(wait.is_some())
                .disabled(!on && wait.is_none())
        };
        one.end(button("keep", "Keep", "Keeping…", Kind::Secondary, true))
            .end(button("drop", "Don't keep", "Dropping…", Kind::Quiet, false))
            .build(cx)
    };
    let hint = if admin {
        "These would let the bot ask you less or merge more on its own. Nothing changes until you keep one."
    } else {
        "These would let the bot ask you less or merge more on its own, so an owner or admin has to approve them. Until \
         then the bot uses its memory as it was."
    };
    let mut out = card(cx, "Waiting for an admin").reveal("memory-held").hint(hint);
    out = out.intro(words::count(all.len() as u64, "change"));
    if admin && all.len() > 1 {
        let every = all.iter().map(|h| h.message.clone()).collect();
        let keeping = all.iter().any(|h| answering(&h.message).is_some_and(|(keep, n)| keep && n > 1));
        let label = if keeping { "Keeping…".into() } else { format!("Keep all {}", all.len()) };
        let button = kit::button(cx, "held.all", label, Kind::Primary, answer(every, true));
        out = out.aside(button.busy(keeping).disabled(!on && !keeping).build());
    }
    let rows = folded(s, cx, "held", all, FEW_HELD, row_of);
    let why = failed(s, cx, |act| matches!(act, Act::Held(..)));
    Some(out.child(list("Waiting for an admin", rows)).children(why).into())
}

/// A bot's page leaves out what was remembered of a person.
pub(super) fn of_bot(m: &Memory) -> Vec<Change> {
    m.changes.iter().filter(|c| c.one.as_ref().is_none_or(|it| it.scope != "user")).cloned().collect()
}

/// Theirs: what was remembered of them, and cleanups, the newest first.
pub(super) fn of_person(m: &Memory) -> Vec<Change> {
    let tidied = m.tidied.as_ref().filter(|it| it.many.is_some()).map(|it| Change {
        at: it.at,
        message: it.message.clone(),
        bot: it.bot.clone(),
        text: it.text.clone(),
        one: None,
        many: it.many.clone(),
    });
    let own = |c: &&Change| c.many.is_some() || c.one.as_ref().is_some_and(|it| it.scope == "user");
    let mut out: Vec<Change> = tidied.into_iter().collect();
    let first = out.first().map(|c| c.message.clone());
    out.extend(m.changes.iter().filter(own).filter(|c| Some(&c.message) != first.as_ref()).cloned());
    out.sort_by_key(|c| std::cmp::Reverse(c.at.0));
    out
}

pub(super) fn recent(s: &App, cx: &Cx<App>, all: Vec<Change>) -> Option<El> {
    if all.is_empty() {
        return None;
    }
    let rows = folded(s, cx, "changes", &all, FEW, |c| one(s, cx, c));
    let hint = "What the lead remembered, forgot, or tidied. Undo takes a change back.";
    Some(card(cx, "Recent changes").hint(hint).child(list("Recent changes", rows)).into())
}

/// Undone, or undoing, or a button for it; and why the last try failed.
struct Undo<'a> {
    s: &'a App,
    change: &'a Change,
}

impl Undo<'_> {
    fn like(&self, item: Option<u64>) -> impl Fn(&Act) -> bool {
        let message = self.change.message.clone();
        move |act| matches!(act, Act::Undo(_, it, n) if *it == message && *n == item)
    }
    fn button(&self, cx: &Cx<App>, item: Option<u64>, label: &str, says: String) -> El {
        let doing = &self.s.screens.bots.doing;
        // All of them at once, or this one alone.
        let busy = doing.iter().any(|act| self.like(item)(act) || self.like(None)(act));
        let (bot, message) = (self.change.bot.clone(), self.change.message.clone());
        let press = move |s: &mut App| act(s, Act::Undo(bot.clone(), message.clone(), item));
        let key = format!("undo.{}.{}", self.change.message, item.map_or("all".into(), |n| n.to_string()));
        word(cx, key, if busy { "Undoing…" } else { label }, says, live(self.s) && !busy, press)
    }
    fn failed(&self, cx: &Cx<App>, item: Option<u64>) -> Option<El> {
        failed(self.s, cx, self.like(item))
    }
}

fn word<M>(cx: &Cx<App>, key: String, label: &str, says: String, on: bool, press: impl IntoPressHandler<M>) -> El {
    words_button(cx, key, label, Tone::Quiet, on, press).label(says)
}

fn undone(cx: &Cx<App>) -> El {
    row().h(28.0).px(10.0).items_center().child(quiet(cx, "Undone"))
}

fn one(s: &App, cx: &Cx<App>, change: &Change) -> El {
    let key = format!("change.{}", change.message);
    let open = out(s, &key);
    let undo = Undo { s, change };
    let when = quiet(cx, super::bits::capital(&words::when(change.at.0, cx.uses_24_hour_time())));
    if let Some(many) = &change.many {
        return cleanup(s, cx, &key, change, many, when);
    }
    let mut row = told(&key, &change.text, 2, open, flip(&key)).under(when);
    let item = change.one.as_ref();
    let hold = item.and_then(|it| it.hold.as_deref());
    match item {
        // Not kept, or its ask taken back: its words say so.
        None => {}
        Some(_) if hold == Some("dropped") => {}
        Some(it) if it.undone => row = row.faded(true).end(undone(cx)),
        Some(it) => {
            if hold == Some("waiting") {
                let bot = change.bot.clone();
                let press = move |s: &mut App, tx: &mut rune::Tx| {
                    if settings::bot_id(s).as_ref() != Some(&bot) || s.screens.settings.page != Page::BotMemory {
                        settings::open_bot(s, bot.clone(), Page::BotMemory);
                    }
                    settings::show_at(s, Page::BotMemory, "memory-held", tx);
                };
                let label = format!("Review “{}”", it.text);
                row = row.end(word(cx, format!("review.{}", change.message), "Review", label, true, press));
            }
            row = row.end(undo.button(cx, None, "Undo", format!("Undo “{}”", it.text)));
        }
    }
    if let Some(why) = undo.failed(cx, None) {
        row = row.under(why);
    }
    row.build(cx)
}

/// What a change did, in the order they are counted.
fn kind(item: &Item) -> usize {
    match (item.forgotten, &item.replaced) {
        (true, _) => 2,
        (_, Some(_)) => 1,
        _ => 0,
    }
}

/// "Memory tidied: 3 added, 1 updated, 2 removed". The hub's own "+3 ~1 −2" counts those the line doesn't list too.
fn counts(text: &str, many: &Cleanup) -> String {
    let mut all = [0u64; 3];
    let mut said = false;
    for (i, sign) in ['+', '~', '−'].into_iter().enumerate() {
        for part in text.split(sign).skip(1) {
            let digits: String = part.chars().take_while(char::is_ascii_digit).collect();
            if let Ok(n) = digits.parse::<u64>() {
                all[i] += n;
                said = true;
            }
        }
    }
    if !said {
        many.items.iter().for_each(|item| all[kind(item)] += 1);
    }
    let parts = all.iter().zip(["added", "updated", "removed"]).filter(|(n, _)| **n > 0);
    let parts: Vec<String> = parts.map(|(n, word)| format!("{n} {word}")).collect();
    if parts.is_empty() { "Memory tidied".into() } else { format!("Memory tidied: {}", parts.join(", ")) }
}

/// How many changes were made in all, and how many of them can still be undone: all together, and of those listed.
fn left(many: &Cleanup) -> (u64, u64, u64) {
    let listed = many.items.len() as u64;
    let total = many.total.unwrap_or(listed).max(listed);
    let open = many.items.iter().filter(|it| !it.undone).count() as u64;
    (total, total.saturating_sub(many.undone.unwrap_or(listed - open)), open)
}

fn cleanup(s: &App, cx: &Cx<App>, key: &str, change: &Change, many: &Cleanup, when: El) -> El {
    let open = out(s, key);
    let undo = Undo { s, change };
    let says = counts(&change.text, many);
    let (total, all, listed) = left(many);
    let mut row = told(key, &says, 2, open, flip(key)).under(when);
    if let Some(why) = undo.failed(cx, None) {
        row = row.under(why);
    }
    if all == 0 {
        row = row.faded(true).end(undone(cx));
    } else if all > 1 || all > listed {
        row = row.end(undo.button(cx, None, "Undo all", format!("Undo all of “{says}”")));
    }
    let row = row.build(cx);
    if !open {
        return row;
    }
    let mut items: Vec<El> = many.items.iter().enumerate().map(|(n, it)| part(s, cx, key, &undo, n, it)).collect();
    let more = total - many.items.len() as u64;
    if more > 0 {
        items.push(rune::row().py(4.0).pl(24.0).role("listitem").child(quiet(cx, format!("and {more} more"))));
    }
    col().w_full().child(row).child(list(says, items).pl(28.0).pb(4.0))
}

fn part(s: &App, cx: &Cx<App>, key: &str, undo: &Undo, n: usize, item: &Item) -> El {
    let key = format!("{key}.{n}");
    let open = out(s, &key);
    let file = match (&item.topic, item.scope.as_str()) {
        (Some(topic), _) => format!("{topic}.md: "),
        (None, "user") => "user.md: ".into(),
        _ => String::new(),
    };
    let did = ["Added", "Updated", "Removed"][kind(item)];
    let word = rune::row().w(60.0).h(28.0).items_center().child(quiet(cx, did));
    let mut row = told(&key, format!("{file}{}", item.text), 2, open, flip(&key)).before(word).faded(item.undone);
    if open {
        let was = item.replaced.as_ref().map(|it| format!("Was: {it}"));
        let why = item.reason.as_ref().map(|it| format!("Why: {it}"));
        for words in [was, why].into_iter().flatten() {
            row = row.under(kit::said(theme::of(cx), &words, theme::xs(), theme::of(cx).quiet).wrap());
        }
    }
    let at = Some(n as u64);
    if let Some(why) = undo.failed(cx, at) {
        row = row.under(why);
    }
    row.end(if item.undone { undone(cx) } else { undo.button(cx, at, "Undo", format!("Undo “{}”", item.text)) }).build(cx)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(undone: bool, forgotten: bool) -> Item {
        let (text, scope) = ("Ship on Fridays".into(), "project".into());
        Item { text, scope, undone, forgotten, replaced: None, topic: None, hold: None, reason: None, by: None, person: None }
    }

    #[test]
    fn a_cleanup_counts_what_it_says_and_else_what_it_lists() {
        let many = Cleanup { items: vec![item(true, false), item(false, true)], total: Some(9), undone: None };
        assert_eq!(counts("Memory refreshed: +5 ~1 −3", &many), "Memory tidied: 5 added, 1 updated, 3 removed");
        assert_eq!(counts("Memory refreshed", &many), "Memory tidied: 1 added, 1 removed");
        assert_eq!(left(&many), (9, 8, 1));
        assert_eq!(left(&Cleanup { undone: Some(9), ..many }), (9, 0, 1));
    }
}
