//! An agent's steps, oldest first: its own words, what it was told, what it did, and the messages it wrote other
//! agents and got from them where they fell among those.

use std::borrow::Cow;
use std::collections::HashSet;
use std::hash::{DefaultHasher, Hash, Hasher};

use link::calls::agents::{Action, Step, Work};
use link::calls::plan::{Letter, refs};
use link::conn::CallError;
use rune::{El, GrowthSpec, Span, Tx, col, el, memo, rich, row, text};

use super::look::Look;
use super::steps::{self, Label};
use crate::State as App;
use crate::kit::Selects as _;
use crate::kit::{self, Kind};
use crate::screens::chat::markdown::{self, Block};
use crate::screens::chat::prose::{self, Ink};
use crate::screens::chat::flipped;
use crate::screens::plan;
use crate::theme::{self, QUICK, radius};

/// Lines of a failed command's output that say why.
const TAIL: usize = 6;
/// Lines of what it was told, until it is opened.
const FOLD: usize = 3;

/// The steps before the first that is held.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Older {
    #[default]
    None,
    Some,
    Asked,
    Failed,
}

struct Held {
    step: Step,
    says: Says,
    /// Of all it is drawn from.
    hash: u64,
    /// It speaks of agents or orders by id.
    ids: bool,
}

enum Says {
    /// Its own words.
    Own(Vec<Block>),
    /// What came to it: from a person or its lead, or a note.
    Told { user: bool },
    Did(Label),
}

enum Row {
    Top,
    /// A step by its place; what is left of its words once the messages in them stand as cards.
    Step(usize, Option<String>),
    /// By its id.
    Letter(String),
}

#[derive(Default)]
pub struct Feed {
    steps: Vec<Held>,
    before: Option<String>,
    older: Older,
    /// Its newest steps were read.
    read: bool,
    pub failed: bool,
    rows: Vec<Row>,
    /// Counted up with every change of the rows.
    version: u64,
    open: HashSet<String>,
    /// Its agent ended: its steps are read from the page's top, its report before them.
    over: bool,
    /// The number the messages and names had as the rows were laid.
    laid: u64,
}

/// An action that says a message to another agent went: its card says so.
fn wrote(a: &Action) -> bool {
    a.summary.match_indices("agent_message").any(|(at, word)| {
        let before = &a.summary[..at];
        let after = a.summary[at + word.len()..].chars().next();
        let begins = before.is_empty() || before.ends_with("__") || before.ends_with(char::is_whitespace);
        begins && !after.is_some_and(|c| c.is_alphanumeric() || c == '_')
    })
}

/// What came to an agent without the messages in it: each is a block that begins "M12 · T3 ".
fn without(text: &str, letters: &[Letter]) -> Option<String> {
    let is = |block: &str| {
        let block = block.trim_start();
        let Some((id, rest)) = block.split_once(" · T") else {
            return false;
        };
        let by = rest.trim_start_matches(|c: char| c.is_ascii_digit());
        by.len() < rest.len() && by.starts_with(' ') && letters.iter().any(|m| m.id == id)
    };
    let mut kept: Vec<&str> = Vec::new();
    let mut from = 0;
    // Blocks end at a blank line.
    let mut lines = text.split_inclusive('\n').peekable();
    let mut at = 0;
    while let Some(line) = lines.next() {
        at += line.len();
        if line.trim().is_empty() || lines.peek().is_none() {
            let block = &text[from..at];
            if !block.trim().is_empty() && !is(block) {
                kept.push(block.trim_matches('\n'));
            }
            from = at;
        }
    }
    let kept = kept.join("\n\n");
    (!kept.trim().is_empty()).then_some(kept)
}

/// Whether `report` closes with what `last` closes with.
fn ends(report: &str, last: &str) -> bool {
    let last = last.trim();
    let from = last.char_indices().rev().nth(199).map_or(0, |(i, _)| i);
    report.trim().ends_with(&last[from..])
}

fn hold(step: Step) -> Option<Held> {
    let says = match (&step.action, step.text.as_deref()) {
        (Some(a), _) => Says::Did(label(a)?),
        (None, text) if text.unwrap_or_default().trim().is_empty() => return None,
        (None, Some(text)) if step.role.as_deref() == Some("assistant") => Says::Own(markdown::read(text)),
        (None, _) => Says::Told { user: step.role.as_deref() == Some("user") },
    };
    let mut h = DefaultHasher::new();
    step.text.hash(&mut h);
    if let Some(a) = &step.action {
        (&a.kind, &a.summary, &a.target, &a.status, a.failed, a.exit, &a.output).hash(&mut h);
    }
    let ids = matches!(says, Says::Own(_)) && step.text.as_deref().is_some_and(|t| refs::asks(t).next().is_some());
    Some(Held { hash: h.finish(), step, says, ids })
}

fn label(a: &Action) -> Option<Label> {
    steps::action(&steps::Action {
        kind: &a.kind,
        summary: &a.summary,
        target: a.target.as_deref(),
        running: a.status == "running",
        failed: a.failed,
        exit: a.exit,
    })
}

impl Feed {
    /// A page of it: the newest steps, or those before the ones that are held.
    pub fn hear(&mut self, before: Option<&str>, got: Result<Work, CallError>) {
        let work = match (got, before) {
            (Ok(work), _) => work,
            (Err(_), None) => return self.failed = true,
            (Err(_), Some(_)) => {
                self.older = Older::Failed;
                return self.version += 1;
            }
        };
        let older = if work.before.is_some() { Older::Some } else { Older::None };
        if before.is_some() {
            if self.before.as_deref() != before {
                return;
            }
            let held = std::mem::take(&mut self.steps);
            self.steps = work.steps.into_iter().filter_map(hold).chain(held).collect();
            (self.before, self.older) = (work.before, older);
        } else {
            (self.read, self.failed) = (true, false);
            // It goes on from what is held, or there is a gap between them that nobody would see.
            let first = work.steps.iter().map(|s| &s.id);
            let joint = first.clone().find_map(|id| self.steps.iter().position(|h| h.step.id == **id));
            match joint {
                Some(at) => self.steps.truncate(at),
                None => {
                    self.steps.clear();
                    (self.before, self.older) = (work.before, older);
                }
            }
            self.steps.extend(work.steps.into_iter().filter_map(hold));
        }
        self.laid = 0;
    }

    /// Where the steps before these are, when they are to be asked for now.
    fn ask(&mut self) -> Option<String> {
        if !matches!(self.older, Older::Some | Older::Failed) {
            return None;
        }
        self.older = Older::Asked;
        self.version += 1;
        self.before.clone()
    }

    /// The ids its words name.
    pub fn ids(&self) -> impl Iterator<Item = &str> {
        let said = self.steps.iter().filter(|h| h.ids);
        said.filter_map(|h| h.step.text.as_deref()).flat_map(refs::asks)
    }

    /// Whether what stands around the steps is another than the rows were laid by.
    pub fn stale(&self, version: u64, over: bool) -> bool {
        self.laid != version + 1 || self.over != over
    }

    pub fn unlay(&mut self) {
        self.laid = 0;
    }

    /// Puts the steps and the messages of agent `me` in one row after the other. What it said last is its `report`,
    /// which stands over them.
    pub fn lay(&mut self, letters: &[Letter], me: &str, version: u64, over: bool, report: Option<&str>) {
        (self.laid, self.over) = (version + 1, over);
        self.version += 1;
        let mut rows = Vec::with_capacity(self.steps.len() + 1);
        if self.older != Older::None || self.before.is_some() {
            rows.push(Row::Top);
        }
        // Each when it was sent, or came to this agent. Those from before the steps that are held come with those.
        let first = self.steps.first().filter(|_| self.older != Older::None).map(|h| h.step.at.0);
        let mut cards: Vec<(i64, &str)> = letters
            .iter()
            .map(|m| {
                let got = m.to.iter().find(|t| m.from.agent != me && t.agent == me);
                (got.and_then(|t| t.at).unwrap_or(m.at).0, &*m.id)
            })
            .filter(|(at, _)| first.is_none_or(|first| *at >= first))
            .collect();
        cards.sort_unstable();
        let mut cards = cards.into_iter().peekable();
        let last = self.steps.last().and_then(|h| match h.says {
            Says::Own(_) => h.step.text.as_deref(),
            _ => None,
        });
        let twice = last.zip(report).is_some_and(|(last, report)| ends(report, last));
        for (i, held) in self.steps.iter().take(self.steps.len() - usize::from(twice)).enumerate() {
            while let Some((_, id)) = cards.next_if(|(at, _)| *at <= held.step.at.0) {
                rows.push(Row::Letter(id.into()));
            }
            if letters.is_empty() {
                rows.push(Row::Step(i, None));
                continue;
            }
            match (&held.says, &held.step) {
                (Says::Did(_), Step { action: Some(a), .. }) if wrote(a) => {}
                (Says::Told { user: true }, Step { text: Some(text), .. }) => {
                    if let Some(left) = without(text, letters) {
                        rows.push(Row::Step(i, Some(left)));
                    }
                }
                _ => rows.push(Row::Step(i, None)),
            }
        }
        rows.extend(cards.map(|(_, id)| Row::Letter(id.into())));
        self.rows = rows;
    }

    /// Its steps were read, and are in its rows.
    pub fn known(&self) -> bool {
        self.read && self.laid != 0
    }

    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }

    /// The newest step while it runs, when no more is known of it than its name.
    pub fn running(&self) -> Option<&str> {
        let a = self.steps.last()?.step.action.as_ref()?;
        (a.status == "running" && a.kind == "other").then_some(&*a.summary)
    }

    fn key(&self, i: usize) -> String {
        match self.rows.get(i) {
            Some(Row::Step(at, _)) => format!("step.{}", self.steps[*at].step.id),
            Some(Row::Letter(id)) => format!("letter.{id}"),
            _ => "step.top".into(),
        }
    }
}

fn feed(s: &App) -> Option<&Feed> {
    s.screens.panel.page.as_ref().map(|p| &p.feed)
}

/// Asks for the steps before those that are held.
pub fn older(s: &mut App) {
    let thread = super::page::thread(s);
    let page = s.screens.panel.page.as_mut();
    if let Some((page, thread)) = page.zip(thread)
        && let Some(before) = page.feed.ask()
    {
        s.send(link::calls::agents::Ask::Older { thread, before }.into());
    }
}

fn key_of(s: &App, i: usize) -> Cow<'_, str> {
    feed(s).map(|f| f.key(i)).unwrap_or_default().into()
}

/// All its rows, for a column that scrolls: only those in sight are made.
pub fn rows(s: &App, look: Look) -> El {
    let Some(feed) = feed(s) else { return el() };
    col()
        .key("work.rows")
        .w_full()
        .role("list")
        .label("Its work")
        .selection_group(true)
        .growth(GrowthSpec::default())
        .virtual_rows(feed.rows.len(), 28.0, key_of, move |s: &App, i| {
            let one = self::feed(s).and_then(|f| f.rows.get(i).map(|r| draw(s, &look, f, i, r)));
            one.unwrap_or_else(el).w_full()
        })
        .virtual_rows_version(feed.version)
        .virtual_overscan(1.0, 0.5)
}

fn draw(s: &App, look: &Look, feed: &Feed, i: usize, one: &Row) -> El {
    let key = feed.key(i);
    let named = plan::version(s);
    match one {
        Row::Top => top(look, feed.older, feed.over).no_scroll_anchor(),
        Row::Letter(id) => {
            let me = super::agent(s).unwrap_or_default();
            let letter = plan::letters_of(s, me).iter().find(|m| m.id == *id);
            let Some(letter) = letter else { return el() };
            memo(key, (named, look.env()), || plan::letter(s, look, letter, me))
        }
        Row::Step(at, left) => {
            let held = &feed.steps[*at];
            let open = feed.open.contains(&held.step.id);
            let id = format!("{key}.");
            let names = held.ids.then_some(named);
            let flips = flipped(s.screens.chat.flips(), &id);
            memo(key.clone(), (held.hash, left, open, names, flips, look.env()), || {
                let text = left.as_deref().or(held.step.text.as_deref()).unwrap_or_default();
                match &held.says {
                    Says::Own(blocks) => own(s, look, &id, blocks, held.ids),
                    Says::Told { user } => told(look, &key, &held.step.id, *user, text, open),
                    Says::Did(label) => {
                        let output = held.step.action.as_ref().and_then(|a| a.output.as_deref());
                        did(look, &key, &held.step.id, label, output, open)
                    }
                }
            })
        }
    }
}

fn top(look: &Look, before: Older, over: bool) -> El {
    let line = row().w_full().h(28.0).items_center().gap(8.0);
    let quiet = |words: &str| text(words.to_string()).font(theme::xs()).color(look.t.faint);
    let press = |s: &mut App, _: &mut Tx| older(s);
    match before {
        Older::None => el(),
        Older::Some if over => {
            let more = kit::Button::new(look.t, look.still, "step.older", "Earlier steps", Kind::Quiet, press);
            row().w_full().mx(-8.0).child(more.build())
        }
        Older::Some | Older::Asked => line.role("status").child(quiet("Reading its earlier steps…")),
        Older::Failed => {
            let retry = kit::Button::new(look.t, look.still, "step.older", "Retry", Kind::Link, press);
            line.role("alert").child(quiet("Couldn’t read its earlier steps.")).child(retry.build())
        }
    }
}

/// Its own words.
fn own(s: &App, look: &Look, id: &str, blocks: &[Block], ids: bool) -> El {
    let ink = Ink::page(look.t, s.screens.chat.flips());
    let drawn = if ids {
        let mut blocks = blocks.to_vec();
        markdown::name(&mut blocks, &|id| super::name(s, id));
        prose::blocks(ink, id, &blocks, theme::md())
    } else {
        prose::blocks(ink, id, blocks, theme::md())
    };
    col().w_full().py(8.0).role("listitem").child(drawn)
}

fn flip(id: &str) -> impl Fn(&mut App, &mut Tx) + 'static {
    let id = id.to_string();
    move |s, tx| {
        if let Some(page) = &mut s.screens.panel.page
            && !page.feed.open.remove(&id)
        {
            page.feed.open.insert(id.clone());
        }
        tx.animated();
    }
}

/// What came to it: a few lines, the rest on a press. The agent's own words are what the page is for.
fn told(look: &Look, key: &str, id: &str, user: bool, words: &str, open: bool) -> El {
    let t = look.t;
    let head = if user { "Told" } else { "Note" };
    let long = words.lines().count() > FOLD || words.len() > 120;
    let said = text(words.to_string())
        .font(theme::sm())
        .color(t.quiet)
        .wrap()
        .wrap_anywhere()
        .max_lines(if open { 0 } else { FOLD });
    let said = if long {
        col()
            .key(format!("{key}/words"))
            .role("button")
            .label(if open { "Show less" } else { "Show all of it" })
            .expanded(open)
            .focusable(true)
            .radius(radius::XS)
            .focus_ring(2.0, 2.0, t.focus)
            .on_press(flip(id))
            .child(said)
    } else {
        said.selects(t)
    };
    let body = col()
        .w_full()
        .gap(4.0)
        .pl(12.0)
        .border_sides([0.0, 0.0, 0.0, 2.0], t.hairline)
        .child(text(head).font(theme::xs()).color(t.quiet))
        .child(said);
    col().w_full().py(8.0).role("listitem").child(body)
}

/// A step's words, its machine text (in backticks there) in its own type.
pub fn spoken(words: &str, style: rune::TextStyle) -> El {
    let mut all = String::with_capacity(words.len());
    let mut spans = Vec::new();
    let runs: Vec<&str> = words.split('`').collect();
    if runs.len() < 3 {
        return text(words.to_string()).font(style);
    }
    for (i, run) in runs.into_iter().enumerate() {
        let start = all.len();
        all.push_str(run);
        if i % 2 == 1 && !run.is_empty() {
            spans.push(Span::new(start, all.len()).mono().size(theme::sm().size));
        }
    }
    rich(all, spans).font(style)
}

/// Something it did, on a quiet rail. One with more to it opens in place.
fn did(look: &Look, key: &str, id: &str, label: &Label, output: Option<&str>, open: bool) -> El {
    let t = look.t;
    let tail = output.filter(|_| label.failed.is_some()).map(|out| {
        let lines: Vec<&str> = out.trim_end().lines().collect();
        lines[lines.len().saturating_sub(TAIL)..].join("\n").trim().to_string()
    });
    let tail = tail.filter(|t| !t.is_empty());
    let more = label.raw.is_some() || tail.is_some();
    let words = spoken(&label.text, theme::md()).min_w(0.0);
    let words = match label.prose {
        true => words.color(t.quiet).wrap().wrap_anywhere().grow(1.0),
        false => words.color(t.text).truncate().shrink(),
    };
    let failed = label.failed.as_ref();
    let failed = failed.map(|f| text(format!("· {f}")).font(theme::md()).color(t.danger).nowrap());
    let line = row()
        .w_full()
        .items_center()
        .gap(6.0)
        .pt(3.0)
        .pb(3.0)
        .pl(12.0)
        .pr(8.0)
        .radius(radius::SM)
        .child(words)
        .children(failed);
    let mut step = col()
        .w_full()
        .role("listitem")
        .border_sides([0.0, 0.0, 0.0, 1.0], t.hairline);
    if !more {
        return step.child(line);
    }
    let line = line
        .key(format!("{key}/line"))
        .role("button")
        .label(steps::plain(&label.text))
        .expanded(open)
        .focusable(true)
        .hover_fill(t.row_hover)
        .hover_motion(QUICK, QUICK)
        .focus_ring(2.0, -2.0, t.focus)
        .on_press(flip(id));
    step = step.child(if open { line.fill(t.row_hover) } else { line });
    if !open {
        return step;
    }
    let block = |name: &str, words: &str, color| {
        // Nine lines and a half: that there is more is seen.
        col()
            .key(format!("{key}/{name}"))
            .w_full()
            .max_h(9.5 * theme::sm().line_height)
            .scroll(rune::ScrollSpec::default())
            .child(
                text(words.to_string())
                    .font(theme::sm().mono())
                    .color(color)
                    .wrap()
                    .wrap_anywhere()
                    .selects(t),
            )
    };
    let raw = label.raw.as_deref().map(|raw| block("raw", raw, t.quiet));
    let tail = tail.as_deref().map(|tail| block("tail", tail, t.faint));
    step.child(
        col()
            .w_full()
            .gap(4.0)
            .pt(2.0)
            .pb(6.0)
            .pl(12.0)
            .pr(8.0)
            .children(raw)
            .children(tail),
    )
}

#[cfg(test)]
mod tests {
    use link::calls::plan::{Letters, Outcome};
    use link::json::Json;
    use link::wire::Wire;

    use super::*;

    /// Steps "o<n>", each the words "said <n>"; `more` before them.
    fn work(ids: std::ops::Range<u32>, more: Option<&str>) -> Work {
        let step = |i| format!(r#"{{"kind":"message","id":"o{i}","at":"2026-10-19T09:{i:02}:00.000Z","role":"assistant","text":"said {i}"}}"#);
        let steps: Vec<String> = ids.map(step).collect();
        let before = more.map(|m| format!(r#","before":"{m}""#)).unwrap_or_default();
        let raw = format!(r#"{{"steps":[{}]{before},"running":true}}"#, steps.join(","));
        Work::wire(Json::parse_str(&raw).unwrap()).unwrap()
    }

    fn letter(id: &str, from: &str, to: &str, at: u32) -> Letter {
        let raw = format!(
            r#"{{"messages":[{{"id":"{id}","from":{{"taskId":"{from}"}},"text":"hello","sentAt":"2026-10-19T09:{at:02}:30.000Z",
            "to":[{{"taskId":"{to}","outcome":"delivered"}}]}}],"total":1}}"#
        );
        Letters::wire(Json::parse_str(&raw).unwrap()).unwrap().messages.remove(0)
    }

    fn laid(feed: &mut Feed, letters: &[Letter], report: Option<&str>) -> Vec<String> {
        feed.lay(letters, "T1", 0, report.is_some(), report);
        (0..feed.rows.len()).map(|i| feed.key(i)).collect()
    }

    #[test]
    fn steps_go_on_from_those_held_and_older_ones_come_before() {
        let mut feed = Feed::default();
        feed.hear(None, Ok(work(4..6, Some("p1"))));
        assert_eq!(laid(&mut feed, &[], None), ["step.top", "step.o4", "step.o5"]);
        feed.hear(None, Ok(work(5..8, Some("p2"))));
        assert_eq!(laid(&mut feed, &[], None), ["step.top", "step.o4", "step.o5", "step.o6", "step.o7"]);
        assert_eq!(feed.ask().as_deref(), Some("p1"));
        assert_eq!(feed.ask(), None, "asked once");
        // An answer to another page than the one asked for is left.
        feed.hear(Some("p0"), Ok(work(0..2, None)));
        feed.hear(Some("p1"), Ok(work(2..4, None)));
        assert_eq!(laid(&mut feed, &[], None)[..2], ["step.o2", "step.o3"]);
        // Too long away: nobody would see that steps are missing between.
        feed.hear(None, Ok(work(20..22, Some("p3"))));
        assert_eq!(laid(&mut feed, &[], None), ["step.top", "step.o20", "step.o21"]);
    }

    #[test]
    fn a_page_that_fails_keeps_the_steps_and_can_be_asked_again() {
        let mut feed = Feed::default();
        feed.hear(None, Ok(work(4..6, Some("p1"))));
        feed.ask();
        let failed = CallError { code: "timeout".into(), message: String::new(), fix: None, reason: None };
        feed.hear(Some("p1"), Err(failed));
        assert_eq!(feed.older, Older::Failed);
        assert_eq!(laid(&mut feed, &[], None).len(), 3);
        assert_eq!(feed.ask().as_deref(), Some("p1"));
    }

    #[test]
    fn messages_stand_where_they_fell() {
        let mut feed = Feed::default();
        feed.hear(None, Ok(work(4..7, Some("p1"))));
        let letters = [letter("M3", "T2", "T1", 5), letter("M2", "T1", "T2", 4), letter("M1", "T1", "T2", 1)];
        // One from before the oldest step comes with the steps of its time.
        let want = ["step.top", "step.o4", "letter.M2", "step.o5", "letter.M3", "step.o6"];
        assert_eq!(laid(&mut feed, &letters, None), want);
        assert_eq!(letters[0].to[0].outcome, Outcome::Delivered);
    }

    #[test]
    fn a_report_isnt_said_twice() {
        let mut feed = Feed::default();
        feed.hear(None, Ok(work(4..7, None)));
        assert_eq!(laid(&mut feed, &[], Some("All done.\n\nsaid 6\n")), ["step.o4", "step.o5"]);
        assert_eq!(laid(&mut feed, &[], Some("Something else")).len(), 3);
    }

    #[test]
    fn a_message_among_what_it_was_told_is_only_its_card() {
        let letters = [letter("M3", "T2", "T1", 5)];
        let told = "M3 \u{b7} T2 (Another) writes: 'hello'\n\nGo on with the tests.\n\nM4 \u{b7} T2 writes: 'later'";
        let left = without(told, &letters).unwrap();
        assert_eq!(left, "Go on with the tests.\n\nM4 \u{b7} T2 writes: 'later'");
        assert_eq!(without("M3 \u{b7} T2 writes: 'hello'", &letters), None);
    }
}
