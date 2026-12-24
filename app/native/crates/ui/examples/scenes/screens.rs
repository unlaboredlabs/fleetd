//! The live screens of today's app's made-up workspace (`sessions-page`, `sessions-preview`).

use std::collections::BTreeSet;

use link::calls::Heard as Any;
use link::calls::screens::{
    Act, Control, Count, Download, Heard, Host, Kept, Kind, LinkPerf, List, Live, Perf, Picture,
    Session, agents, listed,
};
use link::json::Json;
use link::model::{Bot, BotId, Event, Machine};
use link::wire::Wire;
use ui::State;
use ui::screens::{Screen, sessions};

fn hear(s: &mut State, heard: Heard) {
    s.apply(Event::Heard(Any::Screens(heard)));
}

fn word(j: Json<'_>, key: &str) -> String {
    j.get(key).and_then(Json::str).unwrap_or_default().into()
}

fn picture(j: Json<'_>, watched: bool) -> Option<Picture> {
    Some(Picture {
        session: word(j, "sessionId"),
        watched,
        jpeg: link::b64::decode(&word(j, "jpegB64"))?,
        count: Count::default(),
    })
}

/// A fixture's chats and list of bots, and all its screens with their pictures.
pub fn load(name: &str) -> State {
    let mut s = super::fixture::load(name, "storefront");
    let bytes = super::fixture::read(name);
    let all = Json::parse(&bytes).expect("JSON");
    let list = |key: &str| all.get(key).and_then(Json::items).into_iter().flatten();
    let features = all
        .get("state")
        .and_then(|s| s.get("features"))
        .and_then(Json::items);
    let features = features
        .into_iter()
        .flatten()
        .filter_map(Json::str)
        .map(Into::into);
    s.apply(Event::Features(features.collect()));

    for call in list("calls") {
        let Some(out) = call.get("outcome").and_then(|o| o.get("output")) else {
            continue;
        };
        match &*word(call, "tool") {
            "browser_sessions" => {
                let bot = call
                    .get("input")
                    .and_then(|i| i.get("projectRef"))
                    .and_then(BotId::wire);
                let Some((bot, mut list)) = bot.zip(listed(out)) else {
                    continue;
                };
                // The fixture holds one screen in all the states a person can bring it to: the first is how it began.
                let mut met = BTreeSet::new();
                list.sessions.retain(|x| met.insert(x.id.clone()));
                hear(&mut s, Heard::Listed(bot, Ok(list)));
            }
            "agents_list" => hear(&mut s, Heard::Agents(agents(out))),
            "machine_roles" => {
                let hosts = out.get("machines").and_then(Vec::<Host>::wire);
                hear(&mut s, Heard::Hosts(Ok(hosts.expect("the computers"))));
            }
            _ => {}
        }
    }
    let mut met = BTreeSet::new();
    for frame in list("frames") {
        let machines = frame
            .get("snapshot")
            .and_then(|s| s.get("machines"))
            .and_then(Json::items);
        if let Some(machines) = machines {
            let machines = machines.map(|m| Machine {
                id: word(m, "machineId"),
                name: word(m, "name"),
                status: word(m, "status"),
                ..Machine::default()
            });
            s.apply(Event::Machines(machines.collect()));
        }
        if let Some(picture) = frame.get("thumb").and_then(|t| picture(t, false))
            && met.insert(picture.session.clone())
        {
            sessions::still(&s, picture);
        }
    }
    s.screen = Screen::Sessions;
    s
}

fn nothing(s: &mut State, known: bool) {
    *s = load("sessions-page");
    s.screens.sessions = sessions::State::default();
    let bots: Vec<_> = s.bots.iter().map(|b: &Bot| b.id.clone()).collect();
    for bot in bots {
        let heard = if known {
            Ok(List {
                sessions: Vec::new(),
                waits: Vec::new(),
                kept: Kept {
                    gigabytes: 5,
                    days: 14,
                },
            })
        } else {
            Err(link::conn::CallError {
                code: "disconnected".into(),
                message: "The workspace can't be reached.".into(),
                fix: Some("It reconnects by itself.".into()),
                reason: None,
            })
        };
        hear(s, Heard::Listed(bot, heard));
    }
}

/// One of today's app's screens by its id's start, in the `nth` state the fixture has it in, its picture as large.
fn open(s: &mut State, id: &str, nth: usize) {
    *s = load("sessions-preview");
    let bytes = super::fixture::read("sessions-preview");
    let all = Json::parse(&bytes).expect("JSON");
    let list = |key: &str| all.get(key).and_then(Json::items).into_iter().flatten();
    let lists = list("calls").filter(|c| word(*c, "tool") == "browser_sessions");
    let mut states: Vec<Session> = Vec::new();
    for call in lists {
        let out = call.get("outcome").and_then(|o| o.get("output"));
        let found = out.and_then(listed).into_iter().flat_map(|l| l.sessions);
        states.extend(found.filter(|x| x.id.starts_with(id)));
    }
    let x = states.swap_remove(nth);
    let (bot, id) = (x.bot.clone(), x.id.clone());
    let own = x.opened_by.clone();
    hear(s, Heard::Session(Box::new(x)));
    if let Some(me) = own.filter(|_| s.me.id.is_empty()) {
        (s.me.id, s.me.name) = (me.id, me.name);
    }
    sessions::show(s, &bot, &id);
    let frames = list("frames").filter_map(|f| f.get("frame"));
    if let Some(frame) = frames.filter(|f| word(*f, "sessionId") == id).last() {
        sessions::still(s, picture(frame, true).expect("a picture"));
        hear(
            s,
            Heard::Live(Live {
                session: id,
                control: Control::Agent,
                width: 0,
                height: 0,
                url: Some(word(frame, "url")),
            }),
        );
    }
}

/// One that is over, its recording read as the workspace has it, at its `step`th page if any.
fn recorded(s: &mut State, id: &str, step: Option<usize>) {
    open(s, id, 0);
    let bytes = super::fixture::read("sessions-preview");
    let all = Json::parse(&bytes).expect("JSON");
    let calls = || all.get("calls").and_then(Json::items).into_iter().flatten();
    let file = |of: &str| {
        let call = calls()
            .filter(|c| word(*c, "tool") == "browser_recording_get")
            .find(|c| {
                let input = c.get("input").expect("an input");
                word(input, "sessionId").starts_with(id) && word(input, "file") == of
            })?;
        link::b64::decode(&word(call.get("outcome")?.get("output")?, "dataB64"))
    };
    sessions::recorded(s, file, step);
}

/// One that is over, whose browser downloaded two files and a long-named one, the first on its way to the chat.
fn downloaded(s: &mut State) {
    recorded(s, "B15686", Some(2));
    let mut all = s.bots.iter().flat_map(|b| s.screens.sessions.of(&b.id));
    let mut x = all
        .find(|x| x.id.starts_with("B15686"))
        .expect("a screen")
        .clone();
    let file = |name: &str, bytes| Download {
        at: x.started,
        bytes,
        name: name.into(),
    };
    x.downloads = vec![
        file("invoice-2041.pdf", 184_320),
        file("orders export (October).csv", 2_411_724),
        file(
            "a-very-long-name-that-the-shop-gave-its-yearly-statement-of-everything-that-was-sold-2026.xlsx",
            48_128,
        ),
    ];
    let id = x.id.clone();
    hear(s, Heard::Session(Box::new(x)));
    let send = Act::SendDownload {
        session: id,
        name: "invoice-2041.pdf".into(),
    };
    hear(s, Heard::Did(Box::new(send), Ok(())));
}

/// New screen over the wall, at a kind.
fn new(s: &mut State, kind: Kind) {
    *s = load("sessions-preview");
    sessions::choosing(s, kind);
}

/// A live one and its performance: `lost` of its 28 frames a second go missing over the last twenty seconds.
fn performance(s: &mut State, lost: u64) {
    open(s, "B68722", 0);
    let perf = Perf {
        sent: 0,
        seq: 0,
        fps: 28,
        kbps: 1_100,
        encoder: "jpeg".into(),
        encode_ms: None,
        cap_fps: None,
        cap_by: None,
        cores: Some(8),
        cpu: Some(34),
        memory: Some(61),
        link: Some(LinkPerf {
            rtt_ms: 24,
            queue_ms: 0,
            kbps: None,
            budget: Some(4_200),
            skipped: 0,
        }),
    };
    let seconds = (0..60u64).map(|i| {
        let made = 26 + i * 7 % 5;
        (made, if i < 40 { made } else { made - lost })
    });
    sessions::measured(s, &perf, seconds);
}

/// A chat with two screens that wait and one that ended before anybody came, its strip open or not.
fn asked(s: &mut State, strip: bool) {
    *s = load("inline-asks");
    s.screen = Screen::Chat;
    sessions::met(s, strip);
}

/// A scene's name begins with its part's: "screens-…".
pub const ALL: &[crate::Scene] = &[
    ("screens-wall", |s| *s = load("sessions-page")),
    ("screens-empty", |s| nothing(s, true)),
    ("screens-failed", |s| nothing(s, false)),
    ("screens-live", |s| open(s, "B68722", 0)),
    ("screens-yours", |s| {
        open(s, "B68722", 1);
        s.features.push("browser_navigate".into());
    }),
    ("screens-asks", |s| open(s, "B9a631", 0)),
    ("screens-back", |s| open(s, "B9a631", 2)),
    ("screens-waits", |s| open(s, "B5e2c4", 0)),
    ("screens-iphone", |s| open(s, "B3c5e7", 0)),
    ("screens-android", |s| open(s, "B2a4c6", 0)),
    ("screens-duo", |s| open(s, "B8d0f2", 1)),
    ("screens-places", |s| {
        open(s, "B3c5e7", 0);
        sessions::place(s);
    }),
    ("screens-saving", |s| open(s, "Bf9fa4", 0)),
    ("screens-replay", |s| recorded(s, "Bda813", None)),
    ("screens-replay-page", |s| recorded(s, "Bda813", Some(5))),
    ("screens-replay-login", |s| recorded(s, "B15686", Some(2))),
    ("screens-replay-steps", |s| recorded(s, "B15686", None)),
    ("screens-replay-phone", |s| recorded(s, "B6e8a0", None)),
    ("screens-downloads", downloaded),
    ("screens-new", |s| new(s, Kind::Browser)),
    ("screens-new-android", |s| new(s, Kind::Android)),
    ("screens-new-iphone", |s| new(s, Kind::Ios)),
    ("screens-new-mac", |s| new(s, Kind::Mac)),
    ("screens-performance", |s| performance(s, 0)),
    ("screens-performance-slow", |s| performance(s, 9)),
    ("screens-chat", |s| asked(s, false)),
    ("screens-strip", |s| asked(s, true)),
    ("screens-lost", |s| open(s, "B4e364", 0)),
];
