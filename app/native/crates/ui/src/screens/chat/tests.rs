//! What the chat says of its own end and beginning.

use std::sync::mpsc::channel;

use link::model::{BotId, Command, Event, Message, Relay};

use super::rows::Row;
use super::{between, blank};
use crate::State;

fn page(seqs: std::ops::RangeInclusive<u64>, more: bool) -> Event {
    let one = |seq| Message {
        id: format!("m{seq}"),
        seq,
        ..Message::default()
    };
    Event::Page {
        bot: BotId::default(),
        messages: seqs.map(one).collect(),
        more,
    }
}

fn open() -> State {
    let mut s = State::default();
    s.apply(Event::Opened(BotId::default()));
    s
}

#[test]
fn only_what_comes_after_all_others_is_new_while_the_end_is_out_of_sight() {
    let mut s = open();
    s.apply(page(901..=950, true));
    s.screens.chat.away = true;
    s.apply(page(1..=50, true));
    s.apply(page(851..=900, true));
    assert_eq!(s.screens.chat.missed, 0, "read back, not new");
    // The bot writes one, which grows.
    s.apply(page(951..=951, true));
    s.apply(page(951..=951, true));
    assert_eq!(s.screens.chat.missed, 1);
}

#[test]
#[allow(clippy::reversed_empty_ranges)]
fn a_chat_is_blank_only_once_there_is_nothing_to_read() {
    let mut s = open();
    s.apply(page(1..=0, true));
    assert!(!blank(&s), "this computer holds none of it yet");
    s.apply(page(1..=0, false));
    assert!(blank(&s));
}

/// Whatever the row in sight by a gap is, a page that comes in there moves the others past it: one is asked for, not
/// the next as well before the window has drawn.
#[test]
fn a_page_beside_any_row_asks_for_no_other() {
    let texts = |seqs: std::ops::RangeInclusive<u64>, relay: bool| Event::Page {
        bot: BotId::default(),
        messages: seqs
            .map(|seq| Message {
                id: format!("m{seq}"),
                seq,
                at: seq as i64,
                text: "Hi".into(),
                relay: relay.then_some(Relay::From),
                ..Message::default()
            })
            .collect(),
        more: true,
    };
    // What the reader sees around the gap, from this row to that one; the page that is asked for, and what it brings.
    let reads = |above: bool, brings: std::ops::RangeInclusive<u64>| {
        let (link, sent) = channel();
        let mut s = open();
        s.link = Some(link);
        s.apply(texts(10..=10, above));
        s.apply(Event::Gaps { bot: BotId::default(), after: vec![10] });
        s.apply(texts(500..=500, !above));
        s.apply(texts(501..=540, false));
        let gap = s.screens.chat.rows.iter().position(|r| *r == Row::Gap(10)).unwrap();
        s.screens.chat.sight = if above { gap - 1..gap + 4 } else { gap..gap + 3 };
        between(&mut s);
        let after = if above { *brings.end() } else { 10 };
        s.apply(Event::Gaps { bot: BotId::default(), after: vec![after] });
        s.apply(texts(brings, false));
        let asked = sent.try_iter().filter_map(|c| match c {
            Command::Newer { after, .. } => Some(format!("after {after}")),
            Command::Older { before, .. } => Some(format!("before {before}")),
            _ => None,
        });
        asked.collect::<Vec<_>>()
    };
    assert_eq!(reads(true, 11..=60), ["after 10"]);
    assert_eq!(reads(false, 450..=499), ["before 500"]);
}
