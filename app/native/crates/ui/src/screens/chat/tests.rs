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

/// A workspace of the cloud, open on a bot that is blocked: what is asked for once its admin is known.
#[test]
fn a_bill_not_paid_offers_billing_and_a_machine_of_ones_own_in_each_workspace() {
    use link::calls::{self, Ask, admin, settings};
    use link::json::Json;
    use link::model::{Bot, Conn, Machine, Turn, Workspace};
    use rune::{Env, Runtime};
    let unpaid = r#"{"setUp":true,"providedOn":true,"currency":"eur","plan":null,
        "credits":{"leftCents":0,"capCents":null,"capSpentCents":0,"expiring":null},"free":null,
        "usage":{"from":"2026-01-01T00:00:00.000Z","to":"2026-02-01T00:00:00.000Z","seconds":0,"cents":0,"bySize":[]},
        "held":"credits","notice":null,"canBuy":true,"plans":[],"topUps":[],"rates":[]}"#;
    let machine = |id: &str, status: &str, runner| Machine { id: id.into(), status: status.into(), runner, ..Machine::default() };
    let bot = BotId { machine: "cloud".into(), project: "shop".into() };
    let (link, sent) = channel();
    let mut rt = Runtime::new(State { link: Some(link), ..State::default() }, crate::view, (1000.0, 700.0), Env::new(false, 1.0));
    let mut at = 0.0;
    let mut tell = |rt: &mut Runtime<State>, events: Vec<Event>| {
        rt.update(|s, _| events.into_iter().for_each(|e| s.apply(e)));
        for _ in 0..4 {
            at += 0.25;
            rt.update_if(|s, tx| crate::poll(s, at, tx));
            rt.frame(at);
        }
        ["blocked.machine", "blocked.billing", "blocked.add"].map(|key| rt.presented(key).is_some())
    };
    let asks = || sent.try_iter().filter(|c| matches!(c, Command::Ask(Ask::Admin(admin::Ask::Read(admin::What::Billing))))).count();
    for workspace in ["one", "two"] {
        let turn = Turn { blocked: Some("No credits left".into()), ..Turn::default() };
        let all = [workspace].map(|id| Workspace { id: id.into(), ..Workspace::default() });
        let mut opened = vec![
            Event::Workspaces { all: all.into(), current: workspace.into(), me: Default::default() },
            Event::Bots(vec![Bot { id: bot.clone(), ..Bot::default() }]),
            Event::Opened(bot.clone()),
            Event::Conn(Conn::Live { hub: String::new(), protocol: link::PROTOCOL }),
            Event::Machines(vec![machine("cloud", "degraded", true)]),
            Event::Turns(vec![(bot.clone(), turn)]),
        ];
        // The second says who asks before the window has drawn again.
        if workspace == "one" {
            assert_eq!(tell(&mut rt, std::mem::take(&mut opened)), [false; 3]);
        }
        let about = settings::About { version: String::new(), admin: true, without: vec!["sandboxes".into()] };
        opened.push(Event::Heard(calls::Heard::Settings(settings::Heard::About(about))));
        assert_eq!(tell(&mut rt, opened), [false; 3], "{workspace}");
        assert_eq!(asks(), 1, "{workspace}: read once it is known who asks");
        let bill = admin::told(admin::What::Billing, Ok(Json::parse_str(unpaid).unwrap())).unwrap();
        assert_eq!(tell(&mut rt, vec![Event::Heard(calls::Heard::Admin(bill))]), [false, true, true], "{workspace}");
    }
    let own = vec![machine("cloud", "degraded", true), machine("devbox", "online", false)];
    assert_eq!(tell(&mut rt, vec![Event::Machines(own)]), [false, true, false], "one of their own is there");
    assert_eq!(asks(), 0);
    // Their own machine is away too: what the hub says fixes it is the way out, and nothing else.
    tell(&mut rt, vec![Event::Machines(vec![machine("cloud", "offline", false)])]);
    let ways = ["blocked.machine", "blocked.billing", "blocked.add", "blocked.connect", "blocked.models"];
    for (fix, way) in [
        ("open_machine", "blocked.machine"),
        ("billing", "blocked.billing"),
        ("connect_model", "blocked.connect"),
        ("switch_on_model", "blocked.models"),
    ] {
        let turn = Turn { blocked: Some("It can’t start".into()), fix: Some(fix.into()), ..Turn::default() };
        tell(&mut rt, vec![Event::Turns(vec![(bot.clone(), turn)])]);
        let shown: Vec<&str> = ways.into_iter().filter(|key| rt.presented(key).is_some()).collect();
        assert_eq!(shown, [way], "{fix}");
    }
}

/// Each bot numbers its own messages, and a workspace its bots.
#[test]
fn a_question_hidden_in_one_chat_is_not_in_another() {
    use link::model::{Author, Bot, Workspace};
    use rune::{Env, Runtime};
    let bot = |project: &str| BotId { machine: "devbox".into(), project: project.into() };
    let mut rt = Runtime::new(State::default(), crate::view, (1000.0, 700.0), Env::new(false, 1.0));
    let mut at = 0.0;
    let mut open = |rt: &mut Runtime<State>, workspace: &str, project: &str| {
        let asks = Message { id: "m12".into(), seq: 12, author: Author::Lead, text: "Ship it?".into(), ..Message::default() };
        // Far above what is on show: a question in view needs no line to it.
        let after = (13..60).map(|seq| Message { id: format!("m{seq}"), seq, author: Author::Lead, text: "On it.".into(), ..Message::default() });
        let messages = [asks].into_iter().chain(after).collect();
        let all = [workspace].map(|id| Workspace { id: id.into(), ..Workspace::default() });
        let bots = ["shop", "site"].map(|p| Bot { id: bot(p), needs_you: true, ..Bot::default() });
        rt.update(|s, _| {
            s.apply(Event::Workspaces { all: all.into(), current: workspace.into(), me: Default::default() });
            s.apply(Event::Bots(bots.into()));
            s.apply(Event::Opened(bot(project)));
            s.apply(Event::Page { bot: bot(project), messages, more: false });
        });
        for _ in 0..4 {
            at += 0.25;
            rt.frame(at);
        }
        rt.presented("waiting.hide").map(|r| r.0)
    };
    let [x, y, w, h] = open(&mut rt, "one", "shop").expect("it waits on me");
    rt.pointer_down(x + w / 2.0, y + h / 2.0);
    rt.pointer_up(x + w / 2.0, y + h / 2.0);
    assert!(open(&mut rt, "one", "site").is_some());
    assert!(open(&mut rt, "one", "shop").is_none(), "hidden until there is a new one");
    assert!(open(&mut rt, "two", "shop").is_some());
}

/// The line goes while its question is on show over the box, and is there again once that is scrolled away.
#[test]
fn what_is_in_view_has_no_line_that_points_to_it() {
    use link::model::{Author, Bot};
    use rune::{Env, Runtime};
    let bot = BotId { machine: "devbox".into(), project: "shop".into() };
    let say = |seq: u64, text: &str| Message { id: format!("m{seq}"), seq, author: Author::Lead, text: text.into(), ..Message::default() };
    let mut rt = Runtime::new(State::default(), crate::view, (1000.0, 700.0), Env::new(false, 1.0));
    let mut at = 0.0;
    let mut line = |rt: &mut Runtime<State>, to: &str| {
        rt.update(|s, tx| {
            s.screens.chat.goto = Some(to.into());
            super::goto(s, tx);
        });
        for _ in 0..8 {
            at += 0.25;
            rt.frame(at);
        }
        rt.presented("waiting").is_some()
    };
    rt.update(|s, _| {
        s.apply(Event::Bots(vec![Bot { id: bot.clone(), needs_you: true, ..Bot::default() }]));
        s.apply(Event::Opened(bot.clone()));
        let messages = (1..60).map(|seq| say(seq, if seq == 59 { "Ship it?" } else { "On it." })).collect();
        s.apply(Event::Page { bot: bot.clone(), messages, more: false });
    });
    assert!(!line(&mut rt, "m59"), "it is the newest message, in view");
    assert!(line(&mut rt, "m1"), "scrolled away");
    assert!(!line(&mut rt, "m59"), "back in view");
}

/// The hub takes an import's words for a question, and says so of its bot; what waits is the card, in its message.
#[test]
fn an_import_is_no_question_above_the_composer() {
    use link::calls::approvals::Item;
    use link::model::{Author, Bot};
    use link::shapes::ImportCard;
    use link::wire::Wire;
    use rune::{Env, Runtime};
    let bot = BotId { machine: "devbox".into(), project: "shop".into() };
    let bar = |card: Option<Item>| {
        let mut rt = Runtime::new(State::default(), crate::view, (1000.0, 700.0), Env::new(false, 1.0));
        rt.update(|s, _| {
            s.apply(Event::Bots(vec![Bot { id: bot.clone(), needs_you: true, ..Bot::default() }]));
            s.apply(Event::Opened(bot.clone()));
            let asks = Message { id: "m12".into(), seq: 12, author: Author::Lead, card: card.map(Box::new), ..Message::default() };
            s.apply(Event::Page { bot: bot.clone(), messages: vec![asks], more: true });
            s.screens.chat.heard = true;
        });
        for i in 1..5 {
            rt.frame(i as f64 / 4.0);
        }
        rt.presented("waiting").is_some()
    };
    assert!(bar(None), "an older page may hold what it asked");
    let card = r#"{"proposalId":"VP1","state":"open","items":[{"ref":"op://a/b","kind":"login","title":"b"}]}"#;
    let card = ImportCard::wire(link::json::Json::parse_str(card).unwrap()).unwrap();
    assert!(!bar(Item::import(&card)));
}
