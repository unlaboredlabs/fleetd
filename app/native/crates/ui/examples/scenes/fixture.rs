//! Today's app's made-up hub answers (`app/desktop/fixtures`), read by the link's own decoder, so that a picture here
//! and one of today's app show the same.

use std::cell::RefCell;

use link::chat::{Answer, People, answer, message};
use link::json::Json;
use link::model::{
    Author, Bot, BotId, Conn, Event, Message, Notice, Person, Section, Tone, Turn, Workspace,
};
use link::row::{Row, latest_of};
use link::shapes::{ChatState, MessageIn, PersonIn, ProjectIn, StatusRow};
use link::wire::{Time, Wire};
use rune::Tx;
use ui::State;
use ui::screens::chat::turn::Step;

struct Known(Vec<PersonIn>);

impl People for Known {
    fn me(&self) -> Option<&str> {
        self.0.first().map(|p| p.id.as_str())
    }
    fn name(&self, id: &str) -> Option<&str> {
        let one = self.0.iter().find(|p| p.id == id);
        one.map(|p| p.name.as_str())
    }
    fn picture(&self, _: &str) -> Option<String> {
        None
    }
}

// What the hub still says while the scene runs, with the ms since its start.
/// When the replay began, and what comes how long after.
type Later = (Option<f64>, Vec<(f64, Event)>);

thread_local! {
    static LATER: RefCell<Later> = const { RefCell::new((None, Vec::new())) };
}

pub fn read(name: &str) -> Vec<u8> {
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../desktop/fixtures");
    // One at a path of its own is that file, as for today's app.
    let file = if name.starts_with('/') {
        name.into()
    } else {
        format!("{dir}/{name}.json")
    };
    std::fs::read(file).expect("a fixture of today's app")
}

/// The state right after a start with this fixture, `open` (a part of its title) on show.
pub fn load(name: &str, open: &str) -> State {
    let bytes = read(name);
    let json = Json::parse(&bytes).expect("JSON");
    let at = |j: Json, path: &str| -> Option<String> {
        let mut j = j;
        for key in path.split('.') {
            j = j.get(key)?;
        }
        Some(j.raw().to_string())
    };
    let list = |raw: Option<String>| -> Vec<String> {
        let raw = raw.unwrap_or_default();
        let items = Json::parse_str(&raw).and_then(Json::items);
        items.map_or(Vec::new(), |i| i.map(|j| j.raw().to_string()).collect())
    };
    fn all<T: Wire>(raw: Vec<String>) -> Vec<T> {
        let one = |r: &String| Json::parse_str(r).and_then(T::wire);
        raw.iter().filter_map(one).collect()
    }

    let frames = list(at(json, "frames"));
    let snapshot = frames
        .iter()
        .find_map(|f| at(Json::parse_str(f)?, "snapshot"))
        .expect("a snapshot");
    let snapshot = Json::parse_str(&snapshot).unwrap();
    let mut rows: Vec<Row> = all::<ProjectIn>(list(at(snapshot, "projects")))
        .into_iter()
        .map(Row::of)
        .collect();
    for raw in list(at(snapshot, "chats")) {
        let bot = Json::parse_str(&raw).and_then(|j| BotId::wire(j.get("projectRef")?));
        let state = Json::parse_str(&raw).and_then(ChatState::wire);
        if let (Some(row), Some(state)) = (
            rows.iter_mut().find(|r| Some(&r.bot) == bot.as_ref()),
            state,
        ) {
            row.chat(state);
        }
    }

    let (mut people, mut warnings) = (Vec::new(), Vec::new());
    let mut histories: Vec<(BotId, Vec<MessageIn>, bool)> = Vec::new();
    for call in list(at(json, "calls")) {
        let call = Json::parse_str(&call).unwrap();
        let tool = call.get("tool").and_then(Json::str).unwrap_or_default();
        let Some(output) = at(call, "outcome.output") else {
            continue;
        };
        let output = Json::parse_str(&output).unwrap();
        match tool.as_ref() {
            "people_list" => people = all::<PersonIn>(list(at(output, "people"))),
            "status_get" => {
                for status in all::<StatusRow>(list(at(output, "rows"))) {
                    if status.warning.is_some() {
                        warnings.push((status.bot.clone(), status.warning));
                    }
                    if let Some(row) = rows.iter_mut().find(|r| r.bot == status.bot) {
                        row.running = status.running;
                        row.blocked =
                            (status.state == "blocked").then(|| status.reason.unwrap_or_default());
                    }
                }
            }
            "chat_history" => {
                let input = call.get("input").unwrap();
                let bot = input.get("projectRef").and_then(BotId::wire).unwrap();
                let page: Vec<MessageIn> = all(list(at(output, "messages")));
                let more = output.get("moreBefore").and_then(Json::bool) == Some(true);
                match histories.iter_mut().find(|h| h.0 == bot) {
                    Some(h) => {
                        h.1.extend(page);
                        h.2 &= more;
                    }
                    None => histories.push((bot, page, more)),
                }
            }
            _ => {}
        }
    }
    // What came in while it was recorded is history here, up to the first frame that waits a second or more: from there on
    // it comes while the window is open. A message being written isn't shown, as in the link.
    let (mut later, mut t) = (Vec::new(), 0.0);
    for frame in &frames {
        let frame = Json::parse_str(frame).unwrap();
        let after = frame.get("afterMs").and_then(Json::u64).unwrap_or(0) as f64;
        let Some(raw) = at(frame, "event.data.message") else {
            continue;
        };
        let raw = Json::parse_str(&raw).unwrap();
        let bot = raw.get("projectRef").and_then(BotId::wire);
        let (Some(bot), Some(m)) = (bot, MessageIn::wire(raw)) else {
            continue;
        };
        if raw.get("state").and_then(Json::str).as_deref() == Some("streaming") {
            continue;
        }
        if t > 0.0 || after >= 1000.0 {
            t += after;
            later.push((t, bot, m));
        } else if let Some(h) = histories.iter_mut().find(|h| h.0 == bot) {
            h.1.push(m);
        }
    }
    let people = Known(people);

    let mut events = vec![
        Event::Conn(Conn::Live {
            hub: "http://devbox:4790".into(),
            protocol: link::PROTOCOL,
        }),
        Event::Workspaces {
            all: vec![Workspace {
                id: "devbox".into(),
                name: "devbox".into(),
                ..Workspace::default()
            }],
            current: "devbox".into(),
            me: people.0.first().map_or(Person::default(), |p| Person {
                id: p.id.clone(),
                name: p.name.clone(),
                picture: None,
            }),
        },
    ];
    for (bot, messages, _) in &mut histories {
        messages.sort_by_key(|m| m.seq);
        messages.dedup_by_key(|m| m.seq);
        if let Some(row) = rows.iter_mut().find(|r| r.bot == *bot) {
            row.latest = Some(latest_of(messages, None));
        }
    }
    let mut bots: Vec<Bot> = rows
        .iter()
        .map(|r| r.show(&people, Some(&[]), None))
        .collect();
    bots.sort_by_key(|b| -b.at);
    let shown = bots
        .iter()
        .find(|b| b.title.contains(open))
        .or(bots.first());
    let shown = shown.map(|b| b.id.clone()).unwrap_or_default();
    events.push(Event::Bots(bots));
    events.push(Event::Opened(shown.clone()));
    for (bot, messages, more) in histories {
        let answers: Vec<Answer> = messages.iter().filter_map(Answer::of).collect();
        let messages = messages.into_iter().filter(MessageIn::visible).map(|m| {
            let (id, seq) = (m.id.clone(), m.seq);
            message(m, &people, |part, options| {
                answer(answers.iter(), &id, seq, part, people.me(), options)
            })
        });
        events.push(Event::Page {
            bot,
            messages: messages.collect(),
            more,
        });
    }

    let later = later.into_iter().map(|(t, bot, m)| {
        let message = Box::new(message(m, &people, |_, _| None));
        (t, Event::Message { bot, message })
    });
    LATER.set((None, later.collect()));

    let mut s = State::default();
    s.shell.now = at(json, "now").and_then(|now| Some(Time::parse(now.trim_matches('"'))?.0));
    events.into_iter().for_each(|e| s.apply(e));
    for (bot, warning) in warnings {
        s.turns.entry(bot).or_default().warning = warning;
    }
    s
}

/// The hub's answers to what the window asks for once it is up, each at its time in milliseconds.
pub fn answers(events: Vec<(f64, Event)>) {
    LATER.set((None, events));
}

/// Gives the window what has come due. The clock starts with the first call.
pub fn poll(s: &mut State, now: f64, tx: &mut Tx) -> bool {
    LATER.with_borrow_mut(|(start, later)| {
        if later.is_empty() {
            return false;
        }
        let since = (now - *start.get_or_insert(now)) * 1000.0;
        let due = later.iter().take_while(|(t, _)| *t <= since).count();
        for (_, event) in later.drain(..due) {
            s.hear(event, tx);
        }
        if let Some((t, _)) = later.first() {
            let wait = std::time::Duration::from_secs_f64((t - since) / 1000.0);
            tx.wake_after_key(rune::WakeKey::new(100), wait);
        }
        due > 0
    })
}

/// The list with everything it can hold: pins, sections, one folded, faces of every kind.
fn many() -> State {
    let mut s = load("showcase-hero", "storefront");
    let names: [(&str, &str, &str, &str); 9] = [
        (
            "مساعد المتجر",
            "kitty",
            "teal",
            "تم دمج طلب السحب، والاختبارات ناجحة",
        ),
        ("店面助手", "bunny", "pink", "合并已完成，所有测试通过 🎉"),
        ("Docs", "ghost", "blue", "Idle"),
        (
            "Release notes and the changelog",
            "toast",
            "yellow",
            "Drafted the notes for 4.12",
        ),
        ("Finance", "pebble", "green", "You: thanks"),
        (
            "Ops",
            "bunny",
            "orange",
            "Certificate renewed, next one in March",
        ),
        (
            "Research 🔭",
            "ghost",
            "purple",
            "Three sources read, one still open",
        ),
        ("Old site", "toast", "red", "Idle"),
        ("Mobile", "kitty", "blue", "TestFlight build 212 is out"),
    ];
    for (i, (title, shape, color, preview)) in names.iter().enumerate() {
        s.bots.push(Bot {
            id: BotId {
                machine: "devbox".into(),
                project: format!("p{i}"),
            },
            title: (*title).into(),
            shape: (*shape).into(),
            color: (*color).into(),
            preview: (*preview).into(),
            unread: u32::from(i % 4 == 1),
            at: s.shell.now.unwrap_or(0) - (i as i64 + 1) * 31_000_000,
            ..Bot::default()
        });
    }
    let id = |i: usize| BotId {
        machine: "devbox".into(),
        project: format!("p{i}"),
    };
    let section = |name: &str, bots: Vec<BotId>| Section {
        id: name.to_lowercase(),
        name: name.into(),
        bots,
    };
    let sections = vec![
        section("Company", vec![id(4), id(5)]),
        section("Side projects", vec![id(6), id(2)]),
        section("Hidden", vec![id(7)]),
    ];
    s.apply(Event::Sections(sections));
    for (pin, at) in [(0, 0), (1, 5), (2, 6), (3, 13)] {
        if let Some(bot) = s.bots.get_mut(at) {
            bot.pin = Some(pin);
        }
    }
    s
}

/// A question just asked, and what stands beside the bot while its answer waits.
fn waits(s: &mut State, change: impl FnOnce(&mut Turn, i64) -> Option<Step>) {
    *s = load("typical", "storefront");
    let now = s.shell.now.unwrap_or_default();
    let open = s.open.clone().unwrap_or_default();
    let mut turn = Turn::default();
    let step = change(&mut turn, now);
    let mut bots = s.bots.clone();
    for b in bots.iter_mut().filter(|b| b.id == open) {
        b.working = step.is_some();
    }
    s.screens.chat.beside.step = step;
    s.apply(Event::Turns(vec![(open.clone(), turn)]));
    s.apply(Event::Bots(bots));
    let last = s.messages.last().map_or(1, |m| m.seq);
    let message = Message {
        id: "asked".into(),
        seq: last + 1,
        at: now - 60_000,
        author: Author::Human,
        mine: true,
        text: "Can you make the gift card field accept codes with spaces?".into(),
        ..Message::default()
    };
    s.apply(Event::Message {
        bot: open,
        message: Box::new(message),
    });
}

pub const ALL: &[crate::Scene] = &[
    ("turn-thinking", |s| waits(s, |_, _| Some(Step::Thinking))),
    ("turn-step", |s| {
        waits(s, |_, _| Some(Step::Doing("Editing discounts.ts".into())));
    }),
    ("turn-writing", |s| {
        waits(s, |_, _| Some(Step::Writing(1240)))
    }),
    ("turn-starting", |s| {
        waits(s, |_, now| {
            Some(Step::Starting(Some("files".into()), Some(now - 4000)))
        });
    }),
    ("turn-slow", |s| {
        waits(s, |_, now| Some(Step::Starting(None, Some(now - 65_000))));
    }),
    ("turn-failed", |s| {
        waits(s, |_, now| {
            Some(Step::Failed {
                why: "no computer was free".into(),
                retry: Some(now + 24_000),
                free: None,
            })
        });
    }),
    ("turn-retrying", |s| {
        waits(s, |_, now| {
            Some(Step::Retrying("overloaded".into(), now - 40_000, None))
        });
    }),
    ("turn-held", |s| {
        waits(s, |turn, _| {
            turn.blocked = Some("No machine that runs agents is online".into());
            None
        });
    }),
    ("turn-model", |s| {
        waits(s, |turn, _| {
            turn.blocked = Some("Connect a model to start".into());
            None
        });
    }),
    ("turn-stopped", |s| {
        waits(s, |turn, now| {
            turn.over = Some(now);
            turn.notice = Some(Notice {
                label:
                    "The bot stopped: its account is signed out. Sign in again under AI & models."
                        .into(),
                tone: Tone::Danger,
                ends: true,
                at: now,
                ..Notice::default()
            });
            None
        });
    }),
    ("typical", |s| *s = load("typical", "storefront")),
    // Four bots wait on someone, as on a morning.
    ("needs", |s| {
        *s = load("typical", "storefront");
        s.bots.iter_mut().take(4).for_each(|b| b.needs_you = true);
    }),
    ("long", |s| *s = load("chat-long", "storefront")),
    // `bench/answers.ts` writes it.
    ("answers", |s| {
        *s = load(
            &std::env::var("FLEETD_FIXTURE").unwrap_or_default(),
            "storefront",
        );
    }),
    ("showcase", |s| *s = load("showcase-hero", "storefront")),
    ("relays", |s| *s = load("dms-relays", "")),
    ("long-text", |s| *s = load("long-text", "")),
    ("streaming", |s| *s = load("chat-streaming", "storefront")),
    ("order", |s| *s = load("showcase-order", "storefront")),
    ("live", |s| *s = load("live-3", "")),
    ("asks", |s| *s = load("inline-asks", "storefront")),
    ("items", |s| *s = load("inline-items", "storefront")),
    ("many", |s| *s = many()),
    ("search", |s| {
        *s = load("typical", "storefront");
        ui::screens::palette::toggle(s, &mut Tx::default());
    }),
    ("shortcuts", |s| {
        *s = load("typical", "storefront");
        ui::screens::palette::toggle_sheet(s);
    }),
    ("compact", |s| {
        *s = many();
        s.shell.compact = true;
    }),
    ("jump", |s| {
        *s = many();
        let mods = rune::Mods {
            cmd: true,
            ..rune::Mods::default()
        };
        ui::shell::modifiers(s, mods, &mut Tx::default());
    }),
    ("waiting", |s| {
        *s = State::default();
        s.apply(Event::Conn(Conn::Live {
            hub: "http://devbox:4790".into(),
            protocol: link::PROTOCOL,
        }));
    }),
];
