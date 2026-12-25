//! Find in a chat: what is at hand stands on the key press, the hub's answer takes its place, and the chat goes to
//! each hit and back.

use std::sync::mpsc::{Receiver, channel};

use link::calls;
use link::calls::find::{Ask, Heard, Hit, Page, Query};
use link::model::{Bot, BotId, Command, Event, Message, Trouble};
use rune::{Env, Key, KeyEvent, Mods, Runtime};
use ui::State;

fn bot() -> BotId {
    BotId {
        machine: "devbox".into(),
        project: "shop".into(),
    }
}

fn messages(first: u64, last: u64, more: bool) -> Event {
    let one = |seq: u64| Message {
        id: format!("m{seq}"),
        seq,
        at: seq as i64 * 60_000,
        text: if seq.is_multiple_of(10) {
            format!("Deploy {seq} is out")
        } else {
            format!("Message {seq}")
        },
        ..Message::default()
    };
    Event::Page {
        bot: bot(),
        messages: (first..=last).map(one).collect(),
        more,
    }
}

struct Window {
    rt: Runtime<State>,
    sent: Receiver<Command>,
    at: f64,
}

impl Window {
    /// A chat of 80 messages, every tenth a deploy; its search open.
    fn new() -> Window {
        Window::holding(1, false)
    }

    /// The 80 messages from this one on.
    fn holding(first: u64, more: bool) -> Window {
        let bot = bot();
        let (link, sent) = channel();
        let mut s = State {
            link: Some(link),
            ..State::default()
        };
        s.apply(Event::Bots(vec![Bot {
            id: bot.clone(),
            title: "Shop".into(),
            ..Bot::default()
        }]));
        s.apply(Event::Opened(bot.clone()));
        s.apply(messages(first, first + 79, more));
        let rt = Runtime::new(s, ui::view, (1000.0, 700.0), Env::new(false, 1.0));
        let mut w = Window { rt, sent, at: 0.0 };
        w.later(1.0);
        w.rt.update(|s, tx| {
            ui::commands::run(s, ui::commands::Command::Find, tx);
        });
        w.later(1.0);
        w
    }

    fn later(&mut self, secs: f64) {
        for _ in 0..4 {
            self.at += secs / 4.0;
            let now = self.at;
            self.rt.update(|s, tx| {
                ui::poll(s, now, tx);
            });
            self.rt.frame(now);
        }
    }

    /// One key, and the one frame after it.
    fn key(&mut self, key: Key, shift: bool) {
        self.rt.key(KeyEvent {
            key,
            mods: Mods {
                shift,
                ..Mods::default()
            },
        });
        self.at += 0.016;
        let now = self.at;
        self.rt.update(|s, tx| {
            ui::poll(s, now, tx);
        });
        self.rt.frame(now);
    }

    fn typed(&mut self, words: &str) {
        for c in words.chars() {
            self.key(Key::Text(c.to_string()), false);
        }
    }

    /// The newest question to the hub.
    fn asked(&self) -> Option<(u64, Query, Option<String>)> {
        let all = self.sent.try_iter().filter_map(|c| match c {
            Command::Ask(calls::Ask::Find(Ask::Words { run, query, before })) => {
                Some((run, query, before))
            }
            _ => None,
        });
        all.last()
    }

    fn hear(&mut self, run: u64, page: Result<Page, Trouble>) {
        self.rt
            .update(|s, _| s.apply(Event::Heard(calls::Heard::Find(Heard::Hits { run, page }))));
        self.later(0.5);
    }

    fn apply(&mut self, events: impl IntoIterator<Item = Event>) {
        self.rt
            .update(|s, _| events.into_iter().for_each(|e| s.apply(e)));
        self.later(0.5);
    }

    /// The pages of the chat asked for since the last look.
    fn read(&self) -> Vec<String> {
        let said = |c| match c {
            Command::Around { message, .. } => Some(format!("around {message}")),
            Command::Newer { after, .. } => Some(format!("after {after}")),
            Command::Older { before, .. } => Some(format!("before {before}")),
            _ => None,
        };
        self.sent.try_iter().filter_map(said).collect()
    }

    fn rows(&self) -> usize {
        (0..)
            .take_while(|i| self.rt.presented(&format!("find.{i}")).is_some())
            .count()
    }

    fn sees(&self, message: u64) -> bool {
        let at = self.rt.presented(&format!("say.m{message}.0")).map(|p| p.0);
        at.is_some_and(|[_, y, _, h]| y >= 0.0 && y + h <= 700.0)
    }
}

fn hit(seq: u64) -> Hit {
    Hit {
        id: format!("m{seq}"),
        seq,
        author: "lead".into(),
        text: format!("Deploy {seq} is out"),
        ..Hit::default()
    }
}

fn page(seqs: &[u64], more: bool) -> Page {
    Page {
        hits: seqs.iter().map(|s| hit(*s)).collect(),
        more,
        count: Some(20),
        ..Page::default()
    }
}

#[test]
fn only_the_hits_in_sight_are_built_and_the_next_letter_is_back_at_the_top() {
    let mut w = Window::new();
    let all: Vec<u64> = (1..=80).rev().collect();
    let look = |w: &mut Window, letter: &str| {
        w.typed(letter);
        let run = w.asked().expect("the hub is asked").0;
        w.hear(run, Ok(page(&all, false)));
    };
    look(&mut w, "d");
    let first = w.rows();
    assert!((7..30).contains(&first), "{first} rows");
    (0..40).for_each(|_| w.key(Key::Down, false));
    w.later(0.5);
    assert!(w.rt.presented("find.40").is_some() && w.rows() == 0);
    look(&mut w, "e");
    assert_eq!(w.rows(), first);
}

#[test]
fn a_hit_stands_with_the_key_press_and_the_chat_goes_to_it_and_back() {
    let mut w = Window::new();
    assert!(w.sees(80) && !w.sees(20));
    w.typed("deplo");
    // The hub hasn't said a word.
    assert_eq!(w.rows(), 8);
    let (run, query, before) = w.asked().expect("the hub is asked too");
    assert_eq!((&*query.words, before), ("deplo", None));

    // An answer to an older question changes nothing.
    w.hear(run - 1, Ok(page(&[1], false)));
    assert_eq!(w.rows(), 8);
    // What is picked stays picked where the hub's list has it.
    w.key(Key::Down, false);
    w.hear(run, Ok(page(&[75, 80, 70, 20], false)));
    assert_eq!(w.rows(), 4);
    w.key(Key::Enter, false);
    w.later(1.0);
    assert_eq!(w.rows(), 0);
    assert!(w.sees(70));
    // Return goes on to the older one, Shift Return back.
    w.key(Key::Enter, false);
    w.later(1.0);
    assert!(w.sees(20) && !w.sees(70));
    w.key(Key::Enter, true);
    w.later(1.0);
    assert!(w.sees(70) && !w.sees(20));

    w.key(Key::Escape, false);
    w.later(1.0);
    assert!(w.rt.presented("find.bar").is_none());
    assert!(w.sees(80), "closed, the chat is where it was");
}

#[test]
fn a_hit_among_the_texts_of_another_bot_opens_them_and_stands_in_sight() {
    let mut w = Window::new();
    let text = |seq: u64| Message {
        id: format!("m{seq}"),
        seq,
        at: seq as i64 * 60_000,
        text: format!("Deploy {seq} is out"),
        by: Some("Docs".into()),
        relay: Some(link::model::Relay::From),
        ..Message::default()
    };
    w.apply([Event::Page {
        bot: bot(),
        messages: (20..=22).map(text).collect(),
        more: false,
    }]);
    w.typed("deploy");
    let (run, ..) = w.asked().expect("asked");
    w.hear(run, Ok(page(&[21], false)));
    assert!(w.rt.presented("say.m21.0").is_none());
    w.key(Key::Enter, false);
    w.later(1.0);
    assert!(w.sees(21));
}

#[test]
fn find_opened_again_has_its_words_typed_over() {
    let mut w = Window::new();
    w.typed("deploy");
    w.rt.update(|s, tx| {
        ui::commands::run(s, ui::commands::Command::Find, tx);
    });
    w.later(0.2);
    w.typed("m");
    let (_, query, _) = w.asked().expect("asked");
    assert_eq!(query.words, "m");
}

#[test]
fn a_hit_far_back_opens_at_once_and_the_chat_reads_on_from_it() {
    let mut w = Window::holding(901, true);
    w.typed("deploy");
    let (run, ..) = w.asked().expect("asked");
    w.hear(run, Ok(page(&[300, 5], false)));
    w.read();
    w.key(Key::Enter, false);
    w.later(1.0);
    assert_eq!(w.read(), ["around m300"], "asked once, not page by page");
    let gaps = |after: &[u64]| Event::Gaps {
        bot: bot(),
        after: after.to_vec(),
    };
    w.apply([gaps(&[325]), messages(276, 325, true)]);
    w.later(1.0);
    assert!(w.sees(300) && !w.sees(980));

    // On to where messages are missing: they are read before one gets there, from the side one comes from.
    assert_eq!(w.read(), [""; 0]);
    w.rt.update(|_, tx| tx.scroll_center("row.m322"));
    w.later(1.0);
    assert!(w.sees(322));
    assert_eq!(w.read(), ["after 325"]);
    w.apply([gaps(&[375]), messages(326, 375, true)]);
    assert!(w.sees(322) && w.sees(326), "nothing in sight moved");
    w.read();
    // The gap in sight, with the end of a message above it: what comes in there pushes it on, and it asks no more.
    w.rt.update(|_, tx| tx.scroll_center_in_instant("messages.devbox/shop", "row.m901"));
    w.later(1.0);
    assert!(w.sees(901));
    assert_eq!(w.read(), ["after 375"]);
    w.apply([gaps(&[425]), messages(376, 425, true)]);
    w.later(1.0);
    assert!(w.sees(376) && !w.sees(901));
    assert_eq!(w.read(), [""; 0]);
    // From below it is above all that is in sight, and one page is asked for, not one after the other.
    w.rt.update(|_, tx| tx.scroll_center_in_instant("messages.devbox/shop", "row.m912"));
    w.later(1.0);
    assert!(!w.sees(425));
    assert_eq!(w.read(), ["before 901"]);
    w.apply([messages(851, 900, true)]);
    w.later(1.0);
    assert!(w.sees(912), "nothing in sight moved");
    assert_eq!(w.read(), [""; 0]);
    w.rt.update(|_, tx| tx.scroll_center_in_instant("messages.devbox/shop", "row.m903"));
    w.later(1.0);

    // One that is gone says so, and the chat stays.
    w.key(Key::Enter, false);
    w.later(1.0);
    assert_eq!(w.read(), ["around m5"]);
    w.apply([Event::NotFound {
        bot: bot(),
        message: "m5".into(),
        why: Trouble::default(),
    }]);
    assert!(w.rt.state.toast.is_some() && w.sees(903));

    w.key(Key::Escape, false);
    w.later(1.0);
    assert!(w.sees(980), "closed, the chat is where it was");
}

#[test]
fn the_top_reached_past_missing_messages_is_read_on_from_too() {
    let mut w = Window::holding(901, true);
    let gaps = |after: u64| Event::Gaps {
        bot: bot(),
        after: vec![after],
    };
    w.apply([gaps(325), messages(276, 325, true)]);
    w.rt.update(|_, tx| tx.scroll_center_in_instant("messages.devbox/shop", "row.m322"));
    w.later(1.0);
    assert_eq!(w.read(), ["after 325"]);
    // At the top before that is here: its own page waits, and isn't lost.
    w.rt.update(|_, tx| tx.scroll_center_in_instant("messages.devbox/shop", "row.m276"));
    w.later(1.0);
    assert_eq!(w.read(), [""; 0]);
    w.apply([gaps(375), messages(326, 375, true)]);
    assert_eq!(w.read(), ["before 276"]);
}

#[test]
fn a_filter_is_picked_typed_and_taken_back() {
    let mut w = Window::new();
    assert!(
        w.rows() > 5,
        "the filters are offered before anything is typed"
    );
    w.typed("has:link ");
    let (_, query, _) = w.asked().expect("asked");
    assert_eq!((query.has, &*query.words), (vec!["link"], ""));
    w.typed("x has:im");
    w.key(Key::Enter, false);
    let (_, query, _) = w.asked().expect("asked");
    assert_eq!((query.has, &*query.words), (vec!["link", "image"], "x"));
    w.key(Key::Backspace, false);
    w.key(Key::Backspace, false);
    w.key(Key::Backspace, false);
    let (_, query, _) = w.asked().expect("asked");
    assert_eq!(query.has, ["link"]);
}

#[test]
fn return_before_the_answer_opens_the_hit_when_it_comes() {
    let mut w = Window::new();
    w.typed("Message 9");
    let (run, ..) = w.asked().expect("asked");
    w.hear(run, Ok(page(&[9], false)));
    w.typed("zz");
    let (run, ..) = w.asked().expect("asked");
    w.key(Key::Enter, false);
    w.later(1.0);
    assert!(w.sees(80));
    w.hear(run, Ok(page(&[30], false)));
    w.later(1.0);
    assert!(w.sees(30));
}

#[test]
fn a_search_that_failed_keeps_what_is_at_hand() {
    let mut w = Window::new();
    w.typed("deploy");
    let (run, ..) = w.asked().expect("asked");
    w.hear(
        run,
        Err(Trouble {
            code: "offline".into(),
            ..Trouble::default()
        }),
    );
    assert_eq!(w.rows(), 8);
    // The next page is asked for only when there is one.
    assert_eq!(w.asked(), None);
}

#[test]
fn a_hit_whose_page_never_comes_is_given_up_on() {
    let mut w = Window::new();
    let bot = w.rt.state.open.clone().expect("open");
    let nothing = |bot: &BotId| Event::Page {
        bot: bot.clone(),
        messages: Vec::new(),
        more: true,
    };
    w.rt.update(|s, _| s.more = true);
    w.typed("older");
    let (run, ..) = w.asked().expect("asked");
    let far = Hit {
        id: "far".into(),
        ..hit(0)
    };
    let page = Page {
        hits: vec![far],
        ..Page::default()
    };
    w.hear(run, Ok(page));
    w.key(Key::Enter, false);
    let mut asked = 0;
    for _ in 0..5 {
        w.later(0.1);
        let older = |c: &Command| matches!(c, Command::Older { .. });
        asked += w.sent.try_iter().filter(older).count();
        w.rt.update(|s, _| s.apply(nothing(&bot)));
    }
    assert_eq!(asked, 1);
    assert!(w.rt.state.toast.is_some(), "it says so");
}
