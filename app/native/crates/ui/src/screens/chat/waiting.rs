//! What the bot waits on you for, over the message box: how many approvals and secrets, else the questions of its
//! newest message. Show goes to them, one a press.

use link::calls::approvals::{About, Item};
use link::model::{Author, Block, Message, Part};
use rune::{El, Tx, row, text};

use super::{Look, capsule};
use crate::State;
use crate::icons;
use crate::kit::icon_button;
use crate::screens::{Offer, Screen};
use crate::screens::palette::Group;
use crate::theme::{self, QUICK, Weight};
use crate::words;

const SHOW: &str = "Show what the bot is waiting on";

#[derive(Debug, PartialEq)]
struct Waiting {
    what: String,
    /// The messages it is about, in the chat's order.
    at: Vec<String>,
    /// Questions may be hidden until there is a new one; an approval stops the bot until it is given.
    questions: bool,
}

fn many(n: usize, one: &str) -> String {
    format!("{n} {one}{}", if n == 1 { "" } else { "s" })
}

fn approvals(items: &[&Item]) -> String {
    let (mut secrets, mut inputs, mut sign_ins) = (0, 0, 0);
    let mut kinds = Vec::new();
    for item in items {
        match &item.about {
            About::Secret { field: None, .. } => secrets += 1,
            About::Secret { .. } => inputs += 1,
            About::SignIn { .. } => sign_ins += 1,
            About::Command(_) => kinds.push(Some("command")),
            About::Bot(_) => kinds.push(Some("new bot")),
            _ => kinds.push(None),
        }
    }
    let approve = match kinds.first() {
        None => String::new(),
        Some(Some(kind)) if kinds.iter().all(|k| *k == Some(kind)) => {
            format!("{} to approve", many(kinds.len(), kind))
        }
        Some(_) => format!("{} to approve", kinds.len()),
    };
    let count = |n: usize, one: &str, end: &str| match n {
        0 => String::new(),
        n => format!("{} {end}", many(n, one)),
    };
    let all = [
        approve,
        count(sign_ins, "sign-in", "to fill in"),
        count(inputs, "secure input", "to enter"),
        count(secrets, "secret", "to enter"),
    ];
    all.into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(", ")
}

/// The questions in a bubble's words: its list's items that ask, else one for a line that ends in a question.
pub(crate) fn questions(words: &str, asks: bool) -> usize {
    let mark = |line: &str| {
        line.split_whitespace()
            .any(|w| w.trim_end_matches(['*', '_', '`', ')', '"']).ends_with('?'))
    };
    let item = |line: &str| {
        let digits = line.trim_start_matches(|c: char| c.is_ascii_digit());
        let numbered = (1..=2).contains(&(line.len() - digits.len()));
        (numbered && digits.starts_with(['.', ')']))
            || ["- ", "* ", "+ "].iter().any(|b| line.starts_with(b))
    };
    let lines = || words.lines().map(str::trim);
    let items = lines().filter(|l| item(l) && mark(l)).count();
    if items > 0 {
        return items;
    }
    if asks {
        return usize::from(!words.trim().is_empty());
    }
    let code = words.trim_start().starts_with("```");
    let ends = |l: &str| {
        !l.starts_with(['>', '|'])
            && l.trim_end_matches(['*', '_', '`', ')', '"', ' ']).ends_with('?')
    };
    usize::from(!code && lines().any(ends))
}

fn asked(m: &Message) -> usize {
    let cards = |p: &&Part| matches!(p.block, Some(Block::Ask { .. }));
    let asks = m.parts.iter().filter(cards);
    if asks.clone().next().is_some() {
        let open = |p: &&Part| {
            !p.dismissed && !matches!(&p.block, Some(Block::Ask { answered: Some(_), .. }))
        };
        return asks.filter(open).count();
    }
    if m.parts.is_empty() {
        return questions(&m.text, false);
    }
    let words = m.parts.iter().filter(|p| p.block.is_none());
    words.map(|p| questions(&p.text, p.asks)).sum()
}

fn waiting(s: &State, now: i64, h24: bool) -> Option<Waiting> {
    let open = |m: &&Message| m.card.as_deref().is_some_and(|item| {
        // An import is no request of its bot's: it waits in its message alone.
        !matches!(item.about, About::Import { .. }) && s.cards.waits(item)
    });
    let cards: Vec<&Message> = s.messages.iter().filter(open).collect();
    if !cards.is_empty() {
        let items: Vec<&Item> = cards.iter().filter_map(|m| m.card.as_deref()).collect();
        return Some(Waiting {
            what: approvals(&items),
            at: cards.iter().map(|m| m.id.clone()).collect(),
            questions: false,
        });
    }
    // Only a bot that says it waits: a question in passing asks nothing of you.
    if !super::open_bot(s).is_some_and(|b| b.needs_you) {
        return None;
    }
    // No further back than messages are missing: one of them may have answered.
    let whole = s.screens.chat.gaps.last().copied().unwrap_or(0);
    let known = s.messages.iter().rev().take_while(|m| m.seq == 0 || m.seq > whole);
    for m in known {
        match m.author {
            Author::Human if m.mine => return None,
            Author::Lead if m.relay.is_none() => {}
            _ => continue,
        }
        let n = asked(m);
        if n > 0 {
            let when = match words::day(now) - words::day(m.at) {
                0 => format!("at {}", words::clock(m.at, h24)),
                _ => words::day_line(m.at, now, h24),
            };
            return Some(Waiting {
                what: format!("{}, asked {when}", many(n, "question")),
                at: vec![m.id.clone()],
                questions: true,
            });
        }
    }
    None
}

fn next(s: &mut State, at: &[String], tx: &mut Tx) {
    let shown = s.screens.chat.shown.as_ref();
    let was = shown.and_then(|id| at.iter().position(|a| a == id));
    let to = was.map_or(0, |i| (i + 1) % at.len());
    s.screens.chat.shown = Some(at[to].clone());
    super::show(s, &at[to], tx);
}

/// Its button, as a row of the palette.
pub(super) fn offer(s: &State) -> Option<Offer> {
    let at = waiting(s, 0, false)?.at;
    Some(Offer {
        id: "chat.showWaiting".into(),
        title: SHOW.into(),
        detail: String::new(),
        group: Group::Actions,
        also: &["question", "approve", "answer"],
        run: std::rc::Rc::new(move |s, tx| {
            s.turn(Screen::Chat);
            next(s, &at, tx);
        }),
    })
}

pub(super) fn pill(s: &State, cx: &mut rune::Cx<State>, l: &Look) -> Option<El> {
    let t = l.t;
    let chat = &s.screens.chat;
    let waiting = waiting(s, l.now, l.h24)?;
    if waiting.questions && chat.hidden == waiting.at.first().cloned() {
        return None;
    }
    let of = waiting.at.len();
    let shown = chat.shown.as_ref().and_then(|id| waiting.at.iter().position(|a| a == id));
    let which = shown.filter(|_| of > 1).map(|i| format!("{} of {of}", i + 1));
    let small = |words: String| text(words).font(theme::xs()).color(t.quiet).nowrap();
    let label = format!("Waiting on you: {}", waiting.what);
    let hide = waiting.questions.then(|| {
        let id = waiting.at[0].clone();
        icon_button(cx, "waiting.hide", &icons::X, "Hide until there’s a new question", 20.0, move |s: &mut State, _: &mut Tx| {
            s.screens.chat.hidden = Some(id.clone());
        })
        .help("Hide until there’s a new question")
        .mr(-8.0)
    });
    let at = waiting.at;
    Some(
        capsule(t, row())
            .key("waiting")
            .h(28.0)
            .px(12.0)
            .gap(8.0)
            .shrink()
            .min_w(0.0)
            .role("status")
            .label(label)
            .child(
                row()
                    .shrink()
                    .min_w(0.0)
                    .gap(4.0)
                    .child(
                        text("Waiting on you:")
                            .font(theme::xs().medium())
                            .color(t.text)
                            .nowrap(),
                    )
                    .child(small(waiting.what).truncate().shrink()),
            )
            .children(which.map(small))
            .child(
                row()
                    .key("waiting.show")
                    .role("button")
                    .label(SHOW)
                    .focusable(true)
                    .h(28.0)
                    .items_center()
                    .hover_motion(QUICK, QUICK)
                    .on_press(move |s: &mut State, tx: &mut Tx| next(s, &at, tx))
                    .child(text("Show").font(theme::xs().medium()).color(t.link)),
            )
            .children(hide),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_what_is_asked() {
        assert_eq!(questions("1. Copy link?\n2. Headline (\"40×\")?\nRec: as is.", false), 2);
        assert_eq!(questions("Done. Ship it?", false), 1);
        assert_eq!(questions("Is it? It is.", false), 0);
        assert_eq!(questions("```\nwhat?\n```", false), 0);
        assert_eq!(questions("Pick one", true), 1);
    }
}
