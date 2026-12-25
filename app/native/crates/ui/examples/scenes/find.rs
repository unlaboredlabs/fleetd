//! Find in a chat and the palette, in every state they can be in.

use std::cell::{Cell, RefCell};
use std::sync::mpsc::{Receiver, channel};

use link::calls::find::{self, Hit, Other, Page};
use link::calls::{self, Heard};
use link::json::Json;
use link::model::{BotId, Cause, Command, Conn, Event, Trouble};
use link::wire::Wire;
use rune::Tx;
use ui::State;
use ui::screens::palette::find::look_for;
use ui::screens::palette::{toggle, toggle_with};

use crate::fixture::load;

thread_local! {
    static RUN: Cell<u64> = const { Cell::new(0) };
    /// What is asked of the hub in `find-months`, and its one answer to any words.
    static HUB: RefCell<Option<(Receiver<Command>, Page)>> = const { RefCell::new(None) };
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

/// The palette over a chat, with this typed.
fn palette(s: &mut State, words: &str) {
    *s = load("typical", "storefront");
    toggle_with(s, words, &mut Tx::default());
    let other = |project: &str, title: &str| Other {
        workspace: "studio".into(),
        name: "Corner Studio".into(),
        bot: BotId {
            machine: "devbox".into(),
            project: project.into(),
        },
        title: title.into(),
    };
    s.apply(Event::Heard(Heard::Find(find::Heard::Others(vec![
        other("invoices", "Invoices"),
        other(
            "long",
            "Internal tools for the people who answer customers, refunds, returns and everything that comes after them",
        ),
    ]))));
}

/// A chat opened far back, where what is between that and its end hasn't been read.
fn gap(s: &mut State, offline: bool) {
    *s = load("chat-long", "storefront");
    let bot = s.open.clone().expect("a bot");
    s.messages.retain(|m| m.seq <= 200 || m.seq > 490);
    s.apply(Event::Gaps {
        bot: bot.clone(),
        after: vec![200],
    });
    if offline {
        s.apply(away());
    }
    let last = s.messages.iter().find(|m| m.seq == 200);
    let id = last.map(|m| m.id.clone());
    s.open_chat(bot, id);
}

pub(super) fn away() -> Event {
    Event::Conn(Conn::Offline {
        hub: "http://devbox:4790".into(),
        cloud: false,
        cause: Cause::default(),
        retry_at: 0,
    })
}

/// Answers at once, as today's app's fixtures do: a real hub's own time comes on top in both.
pub fn poll(s: &mut State, tx: &mut Tx) -> bool {
    let said = HUB.with_borrow(|hub| {
        let (asked, page) = hub.as_ref()?;
        let run = asked.try_iter().filter_map(|c| match c {
            Command::Ask(calls::Ask::Find(find::Ask::Words { run, .. })) => Some(run),
            _ => None,
        });
        Some((run.last()?, page.clone()))
    });
    let Some((run, page)) = said else {
        return false;
    };
    let page = Ok(page);
    s.hear(
        Event::Heard(Heard::Find(find::Heard::Hits { run, page })),
        tx,
    );
    true
}

/// The chat of `bench/reach.ts`'s file, and all there is to find in it as the hub has answered: to time a search.
fn months(s: &mut State) {
    let name = std::env::var("FLEETD_FIXTURE").unwrap_or("chat-long".into());
    *s = load(&name, "storefront");
    let bytes = crate::fixture::read(&name);
    let json = Json::parse(&bytes).expect("JSON");
    let calls = || {
        json.get("calls")
            .and_then(Json::items)
            .into_iter()
            .flatten()
    };
    let said = |tool: &str| {
        let call = calls().find(|c| c.get("tool").and_then(Json::str).as_deref() == Some(tool));
        call.and_then(|c| c.get("outcome")?.get("output"))
    };
    let bot = s.open.clone().expect("a bot");
    let mut heard = |h| s.apply(Event::Heard(Heard::Find(h)));
    if let Some(out) = said("agents_list").and_then(find::AgentsOut::wire) {
        heard(find::Heard::Agents(out.agents));
    }
    if let Some(out) = said("pr_list").and_then(find::PullsOut::wire) {
        heard(find::Heard::Pulls(bot.clone(), out.prs));
    }
    if let Some(out) = said("artifacts_list").and_then(find::FilesOut::wire) {
        heard(find::Heard::Files(bot, find::files(out)));
    }
    if let Some(out) = said("chat_find").and_then(find::HitsOut::wire) {
        let (link, asked) = channel();
        s.link = Some(link);
        HUB.set(Some((asked, find::hits(out))));
    }
}

/// A scene's name begins with its part's: "find-…".
pub const ALL: &[crate::Scene] = &[
    ("find-gap", |s| gap(s, false)),
    ("find-gap-offline", |s| gap(s, true)),
    ("find-months", months),
    ("find-said", |s| {
        months(s);
        look_for(s, "checkout", &mut Tx::default());
        poll(s, &mut Tx::default());
    }),
    ("find-reach", |s| {
        months(s);
        toggle_with(s, "checkout", &mut Tx::default());
    }),
    ("find-palette", |s| palette(s, "in")),
    ("find-palette-long", |s| palette(s, "internal")),
    ("find-palette-none", |s| palette(s, "zebra")),
    ("find-palette-actions", |s| {
        palette(s, "");
        toggle(s, &mut Tx::default());
    }),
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
        s.apply(away());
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
