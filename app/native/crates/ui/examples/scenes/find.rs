//! Find in a chat, in every state it can be in.

use std::cell::Cell;
use std::sync::mpsc::channel;

use link::calls::find::{self, Hit, Page};
use link::calls::{self, Heard};
use link::model::{Cause, Command, Conn, Event, Trouble};
use rune::Tx;
use ui::State;
use ui::screens::palette::find::look_for;

use crate::fixture::load;

thread_local! {
    static RUN: Cell<u64> = const { Cell::new(0) };
}

/// A chat with this looked for in it; the hub hasn't answered.
fn looking(s: &mut State, words: &str) {
    *s = load("typical", "storefront");
    let (link, asked) = channel();
    s.link = Some(link);
    look_for(s, words, &mut Tx::default());
    let run = |c| match c {
        Command::Ask(calls::Ask::Find(find::Ask::Words { run, .. })) => Some(run),
        _ => None,
    };
    RUN.set(asked.try_iter().find_map(run).unwrap_or(0));
    s.link = None;
}

fn heard(s: &mut State, page: Result<Page, Trouble>) {
    let run = RUN.get();
    s.apply(Event::Heard(Heard::Find(find::Heard::Hits { run, page })));
}

fn hub(s: &mut State, indexing: bool) {
    let now = s.shell.now.unwrap_or(0);
    let hit = |i: i64, author: &str, text: &str| Hit {
        id: format!("found{i}"),
        seq: (900 - i) as u64,
        at: now - i * 13 * 3_600_000 - 400_000,
        author: author.into(),
        text: text.into(),
        marks: text
            .match_indices("heckout")
            .map(|(at, w)| (at - 1, at + w.len()))
            .collect(),
        ..Hit::default()
    };
    let hits = vec![
        hit(
            0,
            "lead",
            "Checkout totals are right again: the discount was taken off twice when a cart had a gift card in it",
        ),
        hit(
            1,
            "human",
            "Can you look at why checkout is slow on phones?",
        ),
        hit(
            2,
            "lead",
            "…the new checkout is on staging. The old checkout stays until Friday",
        ),
        hit(3, "agent", "checkout.spec.ts: 41 passed"),
        hit(20, "human", "Ship the checkout"),
        hit(
            60,
            "lead",
            "Moved the address form out of checkout and into its own step",
        ),
        hit(700, "lead", "First version of checkout is up"),
    ];
    heard(
        s,
        Ok(Page {
            hits,
            more: true,
            count: Some(48),
            count_more: false,
            indexing,
        }),
    );
}

/// A scene's name begins with its part's: "find-…".
pub const ALL: &[crate::Scene] = &[
    ("find-filters", |s| looking(s, "")),
    ("find-hits", |s| {
        looking(s, "checkout");
        hub(s, false);
    }),
    ("find-indexing", |s| {
        looking(s, "checkout");
        hub(s, true);
    }),
    ("find-local", |s| looking(s, "the")),
    ("find-none", |s| {
        looking(s, "zebra");
        heard(
            s,
            Ok(Page {
                count: Some(0),
                ..Page::default()
            }),
        );
    }),
    ("find-offline", |s| {
        looking(s, "the");
        s.apply(Event::Conn(Conn::Offline {
            hub: "http://devbox:4790".into(),
            cloud: false,
            cause: Cause::default(),
            retry_at: 0,
        }));
        let code = "offline".into();
        heard(
            s,
            Err(Trouble {
                code,
                ..Trouble::default()
            }),
        );
    }),
    ("find-failed", |s| {
        looking(s, "zebra");
        heard(
            s,
            Err(Trouble {
                code: "timeout".into(),
                message: "The hub took too long to answer.".into(),
                fix: Some("Try again in a moment.".into()),
            }),
        );
    }),
];
