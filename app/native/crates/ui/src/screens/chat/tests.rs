//! What the chat says of its own end and beginning.

use link::model::{BotId, Event, Message};

use super::blank;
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
