//! The screens as a person meets them, through the real window.

use std::sync::mpsc::{Receiver, channel};

use link::calls::screens::{
    Act, Ask, Asked, Button, Control, Count, Download, EndedAsking, File, Heard, Host, Input, Kept, Kind, List, Live, New, Picture, Press, Recorded, Session,
    State as Runs, Wait,
};
use link::conn::CallError;
use link::model::{Bot, BotId, Command, Event};
use link::shapes::PersonRef;
use link::json::Json;
use link::wire::{Time, Wire};
use rune::{Cx, Env, Key, KeyEvent, Mods, PhysicalInput, PhysicalKeyCode, PointerButton, Runtime, col, row, ClipboardContent};

use super::tape::tests::{ACTIONS, DOM};
use super::{State, Where, hands, replay, heard, show, still};
use crate::State as App;
use crate::screens::{Part, Place, Screen};

pub(super) fn session(id: &str) -> Session {
    Session {
        id: id.into(),
        bot: BotId {
            machine: "devbox".into(),
            project: "shop".into(),
        },
        thread: format!("screen-{id}"),
        task: None,
        // As the hub sends it.
        kind: Some(link::calls::screens::Kind::Browser),
        model: None,
        phone: false,
        machine: None,
        purpose: "Check the checkout".into(),
        state: Runs::Live,
        control: Control::Agent,
        started: Time(1_000),
        ended: None,
        closes: None,
        wants: None,
        asked: None,
        ended_asking: None,
        opened_by: None,
        step: None,
        note: None,
        logins: None,
        downloads: Vec::new(),
        files: Vec::new(),
        controls: Vec::new(),
        turned: None,
        fold: None,
        folds: Vec::new(),
        appearance: None,
        text_size: None,
    }
}

struct Window {
    rt: Runtime<App>,
    sent: Receiver<Command>,
    at: f64,
}

/// A page's picture, 960 by 600, of one colour.
fn picture(id: &str) -> Picture {
    let jpeg = include_bytes!("page.jpg").to_vec();
    Picture {
        session: id.into(),
        watched: true,
        jpeg,
        count: Count::default(),
    }
}

fn window(x: Session) -> Window {
    let (link, sent) = channel();
    let mut s = App {
        link: Some(link),
        ..App::default()
    };
    s.apply(Event::Features(vec!["browser_sessions".into(), "browser_navigate".into()]));
    let (bot, id) = (x.bot.clone(), x.id.clone());
    s.apply(Event::Bots(vec![Bot {
        id: bot.clone(),
        title: "Shop".into(),
        ..Bot::default()
    }]));
    let list = List {
        sessions: vec![x],
        waits: Vec::new(),
        kept: Kept { gigabytes: 5, days: 14 },
    };
    heard(&mut s, Heard::Listed(bot.clone(), Ok(list)));
    show(&mut s, &bot, &id);
    still(&s, picture(&id));
    let view = |s: &App, cx: &mut Cx<App>| {
        let menu = crate::kit::menu::layer(s, cx);
        col().w_full().h_full().child(super::view(s, cx)).children(menu)
    };
    let mut rt = Runtime::new(s, view, (1180.0, 780.0), Env::new(true, 1.0));
    rt.window_focus(true);
    let mut w = Window { rt, sent, at: 0.0 };
    // Until the picture has grown into its place.
    (0..20).for_each(|_| w.frames());
    w.told();
    w
}

fn mine(mut x: Session) -> Session {
    x.control = Control::Human;
    x
}

fn iphone() -> Session {
    let mut x = mine(session("S1"));
    (x.kind, x.model) = (Some(Kind::Ios), Some("iPhone 17".into()));
    x.controls = vec![Press::Home, Press::TextSize, Press::Location, Press::Lock];
    x
}

impl Window {
    fn frames(&mut self) {
        for _ in 0..4 {
            let now = self.at;
            self.rt.update_if(|s, tx| State::tick(s, now, tx));
            self.rt.frame(now);
            self.at += 0.02;
        }
    }

    fn place(&self, key: &str) -> [f32; 4] {
        self.rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0
    }

    fn there(&self, key: &str) -> bool {
        self.rt.presented(key).is_some()
    }

    fn press(&mut self, key: &str) {
        let [x, y, w, h] = self.place(key);
        self.rt.pointer_down(x + w / 2.0, y + h / 2.0);
        self.rt.pointer_up(x + w / 2.0, y + h / 2.0);
        self.frames();
    }

    fn key(&mut self, key: PhysicalKeyCode, text: Option<&str>, mods: Mods, pressed: bool) {
        self.rt.physical_input(PhysicalInput::Key {
            key,
            mods,
            pressed,
            repeat: false,
            text: text.map(Into::into),
            consumed_mods: Mods::default(),
        });
    }

    /// What went to the link since the last look.
    fn told(&self) -> Vec<Ask> {
        let asks = self.sent.try_iter().filter_map(|c| match c {
            Command::Ask(link::calls::Ask::Screens(ask)) => Some(ask),
            _ => None,
        });
        asks.collect()
    }

    fn hands(&mut self) -> Vec<Input> {
        self.frames();
        let all = self.told().into_iter().filter_map(|a| match a {
            Ask::Input(_, input) => Some(input),
            _ => None,
        });
        all.collect()
    }

    fn acts(&self) -> Vec<Act> {
        let all = self.told().into_iter().filter_map(|a| match a {
            Ask::Do(act) => Some(act),
            _ => None,
        });
        all.collect()
    }
}

#[test]
fn a_page_takes_no_hands_until_it_is_a_persons() {
    let mut w = window(session("S1"));
    assert!(!w.there(hands::PAGE));
    w.press("screen.take");
    assert_eq!(w.acts(), [Act::Take("S1".into())]);
    // Twice is once.
    w.press("screen.take");
    assert_eq!(w.acts(), []);
    heard(&mut w.rt.state, Heard::Session(Box::new(mine(session("S1")))));
    w.rt.invalidate();
    w.frames();
    assert!(w.there(hands::PAGE) && !w.there("screen.take"));
    // The keys are the page's at once, with no click first.
    w.told();
    w.key(PhysicalKeyCode::KeyA, Some("a"), Mods::default(), true);
    assert_eq!(w.hands().len(), 1);
}

#[test]
fn a_click_lands_where_it_was_made_with_its_button() {
    let mut w = window(mine(session("S1")));
    let [x, y, width, height] = w.place(hands::PAGE);
    w.hands();
    let at = (x + width / 4.0, y + height / 2.0);
    for (made, button) in [
        (PointerButton::Primary, Button::Left),
        (PointerButton::Secondary, Button::Right),
        (PointerButton::Middle, Button::Middle),
    ] {
        w.rt.button_down(at.0, at.1, made);
        w.rt.button_up(at.0, at.1, made);
        let press = |down| Input::Press {
            down,
            x: 240,
            y: 300,
            button,
            clicks: 1,
            mods: 0,
        };
        let presses: Vec<_> = w.hands().into_iter().filter(|i| matches!(i, Input::Press { .. })).collect();
        assert_eq!(presses, [press(true), press(false)], "{made:?}");
        w.at += 2.0;
        w.frames();
    }
}

#[test]
fn a_wheel_scrolls_the_page_the_way_it_turned() {
    let mut w = window(mine(session("S1")));
    let [x, y, width, height] = w.place(hands::PAGE);
    w.hands();
    w.rt.wheel_xy(x + width / 2.0, y + height / 2.0, 0.0, -30.0);
    let all = w.hands();
    let turned: f32 = all.iter().map(|i| if let Input::Wheel { dy, .. } = i { *dy } else { 0.0 }).sum();
    assert_eq!(turned, 30.0, "{all:?}");
}

#[test]
fn no_key_stays_down_once_the_window_or_the_page_is_left() {
    let mut w = window(mine(session("S1")));
    w.hands();
    w.key(PhysicalKeyCode::ShiftLeft, None, Mods::default(), true);
    w.key(PhysicalKeyCode::KeyA, Some("A"), SHIFT, true);
    w.hands();
    w.rt.physical_input(PhysicalInput::FocusLost);
    let up: Vec<_> = w.hands().into_iter().filter(|i| matches!(i, Input::Key { down: false, .. })).collect();
    assert_eq!(up.len(), 2, "{up:?}");

    // A Mac says nothing when a key held with ⌘ comes up.
    let logo = Mods { logo: true, ..Mods::default() };
    w.key(PhysicalKeyCode::KeyB, None, logo, true);
    w.hands();
    w.rt.physical_input(PhysicalInput::Modifiers(Mods::default()));
    let up = w.hands();
    assert!(matches!(&up[..], [Input::Key { down: false, code, .. }] if code == "KeyB"), "{up:?}");
}

const SHIFT: Mods = Mods {
    shift: true,
    ctrl: false,
    alt: false,
    logo: false,
    cmd: false,
};

#[test]
fn handing_back_lets_go_first_and_never_reaches_the_page_as_a_key() {
    let mut w = window(mine(session("S1")));
    w.key(PhysicalKeyCode::KeyA, Some("a"), Mods::default(), true);
    w.told();
    w.press("screen.give");
    let told = w.told();
    let up = told.iter().position(|a| matches!(a, Ask::Input(_, Input::Key { down: false, .. })));
    let back = told.iter().position(|a| a_do(a) == Some(Act::HandBack("S1".into())));
    assert!(up.is_some() && up < back, "{told:?}");

    let held = if cfg!(target_os = "macos") {
        Mods { logo: true, ..SHIFT }
    } else {
        Mods { ctrl: true, ..SHIFT }
    };
    w.key(PhysicalKeyCode::Enter, None, held, true);
    assert_eq!(w.hands(), []);
}

fn a_do(ask: &Ask) -> Option<Act> {
    if let Ask::Do(act) = ask { Some(act.clone()) } else { None }
}

#[test]
fn an_address_goes_with_enter_and_escape_brings_the_pages_own_back() {
    let mut w = window(mine(session("S1")));
    let live = Live {
        session: "S1".into(),
        control: Control::Human,
        width: 960,
        height: 600,
        url: Some("https://shop.example.com/".into()),
    };
    heard(&mut w.rt.state, Heard::Live(live));
    w.rt.invalidate();
    w.frames();
    w.press("screen.address");
    w.hands();
    let typed = |w: &mut Window, words: &str| {
        w.rt.paste(words);
        w.frames();
    };
    typed(&mut w, "example.org");
    let here = |w: &Window| w.rt.state.screens.sessions.here.address.text.clone();
    assert_eq!(here(&w), "example.org", "the whole of it was chosen");
    let key = |key| KeyEvent {
        key,
        mods: Mods::default(),
    };
    w.rt.key(key(Key::Escape));
    w.frames();
    assert_eq!((here(&w).as_str(), w.hands()), ("https://shop.example.com/", vec![]));
    w.press("screen.address");
    typed(&mut w, "localhost:3000");
    w.rt.key(key(Key::Enter));
    w.frames();
    let went = w.hands();
    assert!(went.contains(&Input::Go("http://localhost:3000".into())), "{went:?}");
}

#[test]
fn what_comes_late_of_the_screen_before_says_nothing_of_this_one() {
    let mut w = window(mine(session("S1")));
    let live = |session: &str, url: &str| {
        Heard::Live(Live {
            session: session.into(),
            control: Control::Human,
            width: 960,
            height: 600,
            url: Some(url.into()),
        })
    };
    heard(&mut w.rt.state, live("S1", "https://shop.example.com/"));
    heard(&mut w.rt.state, live("S0", "https://before.example.com/"));
    heard(&mut w.rt.state, Heard::Away { session: "S0".into(), machine: "lab".into() });
    let me = &w.rt.state.screens.sessions;
    assert_eq!(me.here.address.text, "https://shop.example.com/");
    assert!(me.live.as_ref().is_some_and(|l| l.session == "S1") && me.away.is_none());
    heard(&mut w.rt.state, Heard::Away { session: "S1".into(), machine: "lab".into() });
    assert_eq!(w.rt.state.screens.sessions.away.as_deref(), Some("lab"));
}

#[test]
fn a_phone_is_pressed_looked_closer_at_and_then_takes_hands_again() {
    let mut w = window(iphone());
    w.press("phone.home");
    let home = Act::Press {
        session: "S1".into(),
        press: Press::Home,
        value: None,
    };
    assert_eq!(w.acts(), [home]);
    let before = w.place(hands::PAGE);
    w.press("phone.inspect");
    assert!(!w.there(hands::PAGE), "while one looks, no finger lands");
    w.press("phone.in");
    w.press("phone.in");
    w.hands();
    w.press("phone.glass");
    assert_eq!(w.hands(), []);
    w.press("phone.inspect");
    let after = w.place(hands::PAGE);
    assert!(after[2] > before[2] * 1.5, "it stays as close as one looked: {before:?} {after:?}");
    // The same point of it, though it is drawn larger.
    w.press(hands::PAGE);
    let middle = |i: &Input| matches!(i, Input::Press { x, y, .. } if (*x - 480).abs() < 2 && (*y - 300).abs() < 2);
    assert!(w.hands().iter().any(middle));
}

#[test]
fn a_paste_types_this_computers_clipboard() {
    let mut w = window(mine(session("S1")));
    let held = if cfg!(target_os = "macos") {
        Mods { logo: true, shift: false, ..SHIFT }
    } else {
        Mods { ctrl: true, shift: false, ..SHIFT }
    };
    w.key(PhysicalKeyCode::KeyV, Some("v"), held, true);
    w.frames();
    for ask in w.rt.take_clipboard_read_requests() {
        w.rt.complete_clipboard_read(ask.id, ClipboardContent::new("142857"));
    }
    assert_eq!(w.hands(), [Input::Text("142857".into())]);
}

#[test]
fn the_search_offers_what_can_be_done_with_the_open_one() {
    let offered = |x: Session| -> Vec<String> {
        let w = window(x);
        State::offers(&w.rt.state).into_iter().map(|o| o.title).collect()
    };
    let counts = "Show or hide the screen’s performance";
    assert_eq!(offered(session("S1")), [counts]);
    assert_eq!(offered(mine(session("S1"))), ["Hand back the page", counts]);
    let mut own = mine(session("S1"));
    own.opened_by = Some(PersonRef { id: "ada".into(), name: "Ada".into() });
    assert_eq!(offered(own), ["End this screen", counts]);
}

#[test]
fn one_that_asks_is_taken_from_where_it_says_why() {
    let mut x = session("S1");
    x.wants = Some("Enter the code, then hand back.".into());
    let mut w = window(x);
    w.press("screen.take");
    assert_eq!(w.acts(), [Act::Take("S1".into())]);
}

#[test]
fn what_failed_says_so_and_can_be_tried_again() {
    let mut w = window(session("S1"));
    w.press("screen.take");
    let why = CallError::offline();
    let act = Box::new(Act::Take("S1".into()));
    heard(&mut w.rt.state, Heard::Did(act, Err(why)));
    w.rt.invalidate();
    w.frames();
    w.told();
    w.press("screen.take");
    assert_eq!(w.acts(), [Act::Take("S1".into())]);
}

#[test]
fn a_screen_that_is_gone_says_so() {
    let mut w = window(session("S1"));
    let bot = session("S1").bot;
    show(&mut w.rt.state, &bot, "S9");
    w.rt.invalidate();
    w.frames();
    assert!(w.there("screen.missing"));
    w.press("screen.missing");
    assert!(w.rt.state.screens.sessions.open.is_none());
}

/// One that is over after ten seconds, with what was done on it and its pages.
fn ended() -> Session {
    let mut x = session("S1");
    x.state = Runs::Recorded;
    x.ended = Some(Time(11_000));
    let file = |file| Recorded { file, bytes: 900 };
    x.files = vec![file(File::Actions), file(File::Dom)];
    x
}

impl Window {
    /// The workspace gives what it has of the recording.
    fn reads(&mut self) {
        for (file, all) in [(File::Actions, ACTIONS), (File::Dom, DOM)] {
            let piece = Heard::Piece {
                session: "S1".into(),
                file,
                at: 0,
                total: all.len() as u64,
                bytes: all.into(),
            };
            heard(&mut self.rt.state, piece);
        }
        self.settles();
    }

    fn settles(&mut self) {
        replay::settle(&mut self.rt.state);
        self.rt.invalidate();
        self.frames();
    }

    fn replay(&self) -> &replay::Replay {
        self.rt.state.screens.sessions.replay.as_ref().expect("a recording")
    }

    fn tap(&mut self, key: Key) {
        self.rt.key(KeyEvent {
            key,
            mods: Mods::default(),
        });
        self.frames();
    }
}

#[test]
fn one_that_is_over_asks_for_its_recording_once_and_stops_when_left() {
    let mut w = window(session("S1"));
    let bot = session("S1").bot;
    heard(&mut w.rt.state, Heard::Session(Box::new(ended())));
    w.frames();
    let reads = w.told().into_iter().filter_map(|a| match a {
        Ask::Read { file, from: 0, whole: true, .. } => Some(file),
        _ => None,
    });
    assert_eq!(reads.collect::<Vec<_>>(), [File::Actions, File::Dom]);
    show(&mut w.rt.state, &bot, "S9");
    w.frames();
    let stops = w.told().into_iter().filter_map(|a| match a {
        Ask::Stop { file, .. } => Some(file),
        _ => None,
    });
    assert_eq!(stops.collect::<Vec<_>>(), [File::Actions, File::Dom]);
    assert!(w.rt.state.screens.sessions.replay.is_none());
}

#[test]
fn a_recording_is_gone_through_by_its_steps_its_bar_and_the_keys() {
    let mut w = window(ended());
    w.reads();
    assert_eq!(w.replay().length, 10_000.0);
    assert_eq!((w.replay().step(), w.replay().url()), (Some(0), None));

    w.press("step.2");
    assert_eq!((w.replay().at, w.replay().url()), (2_000.0, Some("https://shop.example.com/")));

    let [x, y, wide, high] = w.place("replay.scrub");
    w.rt.pointer_down(x + wide / 2.0, y + high / 2.0);
    w.rt.pointer_up(x + wide / 2.0, y + high / 2.0);
    w.frames();
    assert!((w.replay().at - 5_000.0).abs() < 50.0);
    assert_eq!(w.replay().note(), "You had the page");

    let was = w.replay().at;
    w.tap(Key::Right);
    assert_eq!(w.replay().at, was + 1_000.0);
    w.tap(Key::End);
    assert_eq!(w.replay().at, 10_000.0);
    assert_eq!((w.replay().url(), w.replay().note()), (Some("https://shop.example.com/cart"), "Recording".into()));
}

#[test]
fn space_plays_a_recording_on_and_from_its_start_once_it_is_over() {
    let mut w = window(ended());
    w.reads();
    w.press("replay.speed.4");
    w.press("replay.scrub");
    w.tap(Key::End);
    w.tap(Key::Text(" ".into()));
    assert!(w.replay().at < 10_000.0, "it starts over");
    let from = w.replay().at;
    std::thread::sleep(std::time::Duration::from_millis(120));
    w.frames();
    assert!(w.replay().at >= from + 400.0);
    w.tap(Key::Text(" ".into()));
    let stands = w.replay().at;
    std::thread::sleep(std::time::Duration::from_millis(120));
    w.frames();
    assert_eq!(w.replay().at, stands);
}

#[test]
fn a_page_is_read_in_the_lists_place_and_escape_brings_the_list_back() {
    let mut w = window(ended());
    w.reads();
    w.press("page.2");
    w.settles();
    assert_eq!((w.replay().page, w.replay().at), (Some(2), 2_000.0));
    assert_eq!(w.replay().note(), "The page at 0:02");
    assert!(w.there("target") && !w.there("step.2"));
    w.tap(Key::Escape);
    assert!(w.replay().page.is_none() && w.there("step.2"));
}

#[test]
fn steps_that_cant_be_read_say_so_and_are_asked_for_again() {
    let mut w = window(ended());
    let why = Heard::Unread {
        session: "S1".into(),
        file: File::Actions,
        why: CallError::offline(),
    };
    heard(&mut w.rt.state, why);
    w.settles();
    w.told();
    w.press("replay.again.actions");
    assert!(matches!(&w.told()[..], [Ask::Read { file: File::Actions, from: 0, .. }]));
    w.reads();
    assert!(!w.there("replay.again.actions") && w.there("step.5"));
}

#[test]
fn a_video_that_cant_be_read_leaves_the_steps_to_go_through_and_comes_back() {
    let mut x = ended();
    let video = Recorded { file: File::Video, bytes: 900 };
    x.files.push(video);
    let mut w = window(x);
    w.reads();
    assert!(w.replay().broken.is_none() && !w.there("step.2"), "the video leads, its steps are folded");
    let why = Heard::Unread {
        session: "S1".into(),
        file: File::Video,
        why: CallError::offline(),
    };
    heard(&mut w.rt.state, why);
    w.settles();
    assert_eq!(w.replay().broken, Some("Its video isn’t here."));
    w.press("step.2");
    assert_eq!(w.replay().at, 2_000.0);
    w.told();
    w.press("replay.again.video");
    assert!(matches!(&w.told()[..], [Ask::Read { file: File::Video, from: 0, .. }]));
    assert!(w.replay().broken.is_none() && !w.there("replay.again.video"));
}

/// The whole window, a chat open in it.
fn chat(size: (f32, f32)) -> Runtime<App> {
    app(size, vec![session("S1")]).0
}

fn app(size: (f32, f32), sessions: Vec<Session>) -> (Runtime<App>, Receiver<Command>) {
    let bot = session("S1").bot;
    let (link, sent) = channel();
    let mut s = App {
        known: true,
        link: Some(link),
        ..App::default()
    };
    s.apply(Event::Features(vec!["browser_sessions".into(), "screen_open".into()]));
    s.apply(Event::Bots(vec![Bot {
        id: bot.clone(),
        title: "Shop".into(),
        ..Bot::default()
    }]));
    listed(&mut s, sessions, Vec::new());
    s.open_chat(bot, None);
    let mut rt = Runtime::new(s, crate::view, size, Env::new(true, 1.0));
    rt.window_focus(true);
    pass(&mut rt, 0.0);
    (rt, sent)
}

fn listed(s: &mut App, sessions: Vec<Session>, waits: Vec<Wait>) {
    let list = List {
        sessions,
        waits,
        kept: Kept { gigabytes: 5, days: 14 },
    };
    heard(s, Heard::Listed(session("S1").bot, Ok(list)));
}

fn pass(rt: &mut Runtime<App>, from: f64) {
    for i in 0..5 {
        let now = from + 0.1 * f64::from(i);
        rt.update_if(|s, tx| crate::poll(s, now, tx));
        rt.frame(now);
    }
}

#[test]
fn a_screen_opens_beside_its_chat_where_there_is_room_and_as_a_page_where_not() {
    let place = || Place::Live(session("S1").bot, "S1".into());
    let mut rt = chat((1400.0, 900.0));
    rt.update(|s, tx| crate::screens::go(s, place(), tx));
    pass(&mut rt, 1.0);
    let panel = rt.presented("panel").expect("the panel").0;
    let screen = rt.presented("screen.back").expect("the screen").0;
    assert!(screen[0] >= panel[0] && panel[2] >= 480.0);
    assert_eq!(rt.state.screen, Screen::Chat);

    let mut rt = chat((1000.0, 700.0));
    rt.update(|s, tx| crate::screens::go(s, place(), tx));
    pass(&mut rt, 1.0);
    assert_eq!(rt.state.screen, Screen::Sessions);
    assert!(rt.presented("panel").is_none() && rt.presented("screen.back").is_some());
}

/// New screen's dialog, open over the chat.
struct Dialog {
    rt: Runtime<App>,
    sent: Receiver<Command>,
    at: f64,
}

const HOSTS: &str = r#"[
    {"machineId":"devbox","name":"devbox","online":true,"hostsOthers":true,"roles":["agents","sessions"],"maxSessions":3,
     "sessionsLive":1,"maxSessionsWhy":"set","hosts":[
        {"host":"browser","ready":true,"detail":"Chrome","idleMinutes":30},
        {"host":"android","ready":false,"detail":"","off":"missing","fix":"Install the emulator"}]},
    {"machineId":"mini","name":"Studio","online":true,"hostsOthers":true,"roles":["agents","sessions"],"maxSessions":3,
     "sessionsLive":3,"maxSessionsWhy":"set","mac":{"on":true,"ready":true},"hosts":[
        {"host":"ios","ready":true,"detail":"","sims":{"live":3,"max":3,"models":[{"id":"17","name":"iPhone 17",
         "family":"iphone","runtimes":[{"id":"r2","name":"iOS 26.2"}]}]}}]}]"#;

fn new_screen(sessions: Vec<Session>) -> Dialog {
    let (rt, sent) = app((1400.0, 900.0), sessions);
    let mut d = Dialog { rt, sent, at: 1.0 };
    d.rt.update(|s, _| super::new::open(s));
    d.pass();
    let hosts = Vec::<Host>::wire(Json::parse_str(HOSTS).unwrap()).unwrap();
    d.hears(Heard::Hosts(Ok(hosts)));
    d
}

impl Dialog {
    fn pass(&mut self) {
        pass(&mut self.rt, self.at);
        self.at += 0.5;
    }

    fn hears(&mut self, what: Heard) {
        heard(&mut self.rt.state, what);
        self.rt.invalidate();
        self.pass();
    }

    fn press(&mut self, key: &str) {
        let [x, y, w, h] = self.rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0;
        self.rt.pointer_down(x + w / 2.0, y + h / 2.0);
        self.rt.pointer_up(x + w / 2.0, y + h / 2.0);
        self.pass();
    }

    fn opens(&self) -> Vec<New> {
        let asks = self.sent.try_iter().filter_map(|c| match c {
            Command::Ask(link::calls::Ask::Screens(Ask::Do(Act::Open(new)))) => Some(new),
            _ => None,
        });
        asks.collect()
    }

    fn there(&self) -> bool {
        self.rt.presented("screen.cancel").is_some() || self.rt.presented("screen.close").is_some()
    }
}

#[test]
fn a_new_screen_opens_on_its_computer_and_then_shows() {
    let mut d = new_screen(vec![session("S1")]);
    d.press("screen.go");
    let opens = d.opens();
    let [new] = &opens[..] else { panic!("{opens:?}") };
    assert_eq!((new.machine.as_str(), &new.kind, new.waits, &new.pr), ("devbox", &Kind::Browser, false, &None));
    // Pressed again while it opens, it is still one.
    d.press("screen.go");
    assert_eq!(d.opens(), []);
    d.hears(Heard::Did(Box::new(Act::Open(new.clone())), Ok(())));
    assert!(d.there());
    // The list says it a moment after the answer does.
    let mut own = mine(session("S2"));
    own.opened_by = Some(PersonRef { id: "ada".into(), name: "Ada".into() });
    listed(&mut d.rt.state, vec![own, session("S1")], Vec::new());
    d.pass();
    assert!(!d.there());
    let open = d.rt.state.screens.sessions.open.as_ref().expect("the new one");
    assert_eq!((open.session.as_str(), open.at), ("S2", Where::Beside));
}

#[test]
fn a_new_screen_that_didnt_open_says_why_and_can_be_tried_again() {
    let mut d = new_screen(Vec::new());
    d.press("screen.go");
    let new = d.opens().remove(0);
    d.hears(Heard::Did(Box::new(Act::Open(new)), Err(CallError::offline())));
    assert!(d.there() && d.rt.state.toast.is_none());
    d.press("screen.go");
    assert_eq!(d.opens().len(), 1);
    // Closed meanwhile, what goes wrong is said where the person is.
    d.press("screen.cancel");
    let new = New { bot: session("S1").bot, machine: "devbox".into(), kind: Kind::Browser, sim: None, pr: None, waits: false };
    d.hears(Heard::Did(Box::new(Act::Open(new)), Err(CallError::offline())));
    assert!(!d.there() && d.rt.state.toast.is_some());
}

#[test]
fn a_kind_no_computer_can_open_says_why_and_opens_nothing() {
    let mut d = new_screen(Vec::new());
    d.press("screen.kind/android");
    d.press("screen.go");
    assert_eq!(d.opens(), []);
    assert!(d.there());
}

#[test]
fn an_iphone_waits_for_a_place_and_is_followed_until_it_is_theirs() {
    let mut d = new_screen(Vec::new());
    d.press("screen.kind/ios");
    d.press("screen.go");
    let new = d.opens().remove(0);
    assert!(new.waits);
    assert_eq!(new.sim, Some(("17".into(), Some("r2".into()))));
    d.hears(Heard::Did(Box::new(Act::Open(new)), Ok(())));
    let wait = |stage: &str| {
        let json = format!(
            r#"{{"waitId":"W1","projectRef":{{"machineId":"devbox","projectId":"shop"}},"kind":"ios","threadId":"T9",
                "machineId":"mini","ahead":1,"stage":"{stage}","since":"2026-10-19T09:00:00Z"}}"#
        );
        Wait::wire(Json::parse_str(&json).unwrap()).expect("a wait")
    };
    listed(&mut d.rt.state, Vec::new(), vec![wait("waiting")]);
    d.pass();
    assert!(d.rt.presented("screen.close").is_some(), "it is followed in the dialog");
    // It is on: the dialog gives way to it.
    let mut x = mine(session("S9"));
    (x.kind, x.thread) = (Some(Kind::Ios), "T9".into());
    listed(&mut d.rt.state, vec![x], Vec::new());
    d.pass();
    assert!(!d.there());
    assert_eq!(d.rt.state.screens.sessions.open.as_ref().map(|o| o.session.as_str()), Some("S9"));
}

#[test]
fn one_that_failed_to_start_goes_with_the_dialog_that_said_so() {
    let mut d = new_screen(Vec::new());
    d.press("screen.kind/ios");
    d.press("screen.go");
    let new = d.opens().remove(0);
    d.hears(Heard::Did(Box::new(Act::Open(new)), Ok(())));
    let json = r#"{"waitId":"W1","projectRef":{"machineId":"devbox","projectId":"shop"},"kind":"ios","threadId":"T9",
        "machineId":"mini","ahead":0,"stage":"failed","error":"No room","since":"2026-10-19T09:00:00Z"}"#;
    listed(&mut d.rt.state, Vec::new(), vec![Wait::wire(Json::parse_str(json).unwrap()).expect("a wait")]);
    d.pass();
    d.rt.key(KeyEvent { key: Key::Escape, mods: Mods::default() });
    d.pass();
    assert!(!d.there());
    let gave = d.sent.try_iter().any(|c| {
        matches!(c, Command::Ask(link::calls::Ask::Screens(Ask::Do(Act::GiveUp(id)))) if id == "W1")
    });
    assert!(gave);
}

#[test]
fn the_measures_show_beside_the_screen_and_only_then_are_taken() {
    let mut w = window(session("S1"));
    let before = w.place("screen.stage");
    assert!(w.rt.state.screens.sessions.feed.second().is_none());
    w.press("screen.performance");
    w.frames();
    let (stage, panel) = (w.place("screen.stage"), w.place("performance"));
    assert!(stage[0] + stage[2] <= panel[0] && stage[2] < before[2], "{stage:?} {panel:?}");
    assert!(w.rt.state.screens.sessions.feed.second().is_some());
    // Narrow, it goes under the screen.
    w.rt.set_viewport((680.0, 700.0), 1.0);
    (0..10).for_each(|_| w.frames());
    let (stage, panel) = (w.place("screen.stage"), w.place("performance"));
    assert!(stage[1] + stage[3] <= panel[1] && panel[3] <= 700.0 * 0.38 + 1.0, "{stage:?} {panel:?}");
    w.press("performance.hide");
    assert!(!w.there("performance") && w.rt.state.screens.sessions.feed.second().is_none());
}

#[test]
fn beside_a_chat_the_measures_go_by_the_panels_own_width() {
    let mut rt = chat((1200.0, 800.0));
    rt.update(|s, tx| crate::screens::go(s, Place::Live(session("S1").bot, "S1".into()), tx));
    rt.update(|s, _| super::gauge::turn(s));
    pass(&mut rt, 1.0);
    let at = |key: &str| rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0;
    let (panel, stage, measures) = (at("panel"), at("screen.stage"), at("performance"));
    assert!(panel[2] < 720.0 && stage[1] + stage[3] <= measures[1], "{panel:?} {stage:?} {measures:?}");
    assert!((measures[2] - panel[2]).abs() <= 2.0);
}

fn wanting(id: &str, at: i64) -> Session {
    let mut x = session(id);
    x.wants = Some("The shop shows a captcha.".into());
    x.asked = Some(Asked { at: Time(at), reason: "The shop shows a captcha.".into() });
    x
}

/// The open chat's cards one over the other, and the pill's band, as the chat places them.
fn asking(sessions: Vec<Session>) -> (Runtime<App>, Receiver<Command>) {
    let (rt, sent) = app((1400.0, 900.0), sessions);
    let view = |s: &App, cx: &mut Cx<App>| {
        let cards: Vec<_> = super::asks(s).iter().filter_map(|a| super::ask(s, &a.session, cx)).collect();
        let band = row().w(600.0).h(36.0).children(super::live(s, cx));
        col().w_full().h_full().child(col().w(600.0).grow(1.0).children(cards)).child(band)
    };
    let mut rt = Runtime::new(rt.state, view, (1400.0, 900.0), Env::new(true, 1.0));
    rt.window_focus(true);
    pass(&mut rt, 1.0);
    (rt, sent)
}

fn click(rt: &mut Runtime<App>, key: &str, from: f64) {
    let [x, y, w, h] = rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0;
    let at = (x + w / 2.0, y + h / 2.0);
    rt.pointer_down(at.0, at.1);
    rt.pointer_up(at.0, at.1);
    pass(rt, from);
}

fn asked(rt: &Runtime<App>) -> Vec<String> {
    super::asks(&rt.state).into_iter().map(|a| a.session).collect()
}

fn acts(sent: &Receiver<Command>) -> Vec<Act> {
    let calls = sent.try_iter().filter_map(|c| match c {
        Command::Ask(link::calls::Ask::Screens(ask)) => a_do(&ask),
        _ => None,
    });
    calls.collect()
}

#[test]
fn a_card_stands_where_its_screen_asked_and_stays_until_the_chat_is_opened_again() {
    let mut over = wanting("S3", 3_000);
    (over.state, over.wants) = (Runs::Expired, None);
    over.ended_asking = Some(EndedAsking { at: Time(4_000), again: None });
    let all = vec![over, session("S4"), wanting("S2", 5_000), wanting("S1", 2_000)];
    let (mut rt, _sent) = asking(all.clone());
    assert_eq!(asked(&rt), ["S1", "S3", "S2"]);
    assert!(rt.presented("ask.S1.take").is_some() && rt.presented("ask.S3.again").is_some());

    // Taken over by somebody, and asked for again: both cards stay, without a button.
    let mut later = all;
    (later[3].control, later[3].wants) = (Control::Human, None);
    later[0].ended_asking = Some(EndedAsking { at: Time(4_000), again: Some(Time(6_000)) });
    rt.update(|s, _| listed(s, later, Vec::new()));
    pass(&mut rt, 2.0);
    assert_eq!(asked(&rt), ["S1", "S3", "S2"]);
    assert!(rt.presented("ask.S1.take").is_none() && rt.presented("ask.S3.again").is_none());

    // A new ask of the same screen is another card, under what was said since.
    rt.update(|s, tx| crate::screens::go(s, Place::Screens, tx));
    pass(&mut rt, 3.0);
    rt.update(|s, _| s.screen = Screen::Chat);
    pass(&mut rt, 4.0);
    assert_eq!(asked(&rt), ["S2"]);
}

#[test]
fn a_screen_is_taken_from_its_card_and_an_agent_asked_again() {
    let mut over = wanting("S3", 3_000);
    (over.state, over.wants) = (Runs::Expired, None);
    over.ended_asking = Some(EndedAsking { at: Time(4_000), again: None });
    let (mut rt, sent) = asking(vec![wanting("S1", 2_000), over]);
    sent.try_iter().for_each(drop);
    click(&mut rt, "ask.S3.again", 5.0);
    assert_eq!(acts(&sent), [Act::AskAgain("S3".into())]);
    click(&mut rt, "ask.S1.take", 6.0);
    assert_eq!(acts(&sent), [Act::Take("S1".into())]);
    // It opens for the person who took it, beside the chat.
    assert_eq!(rt.state.screens.sessions.open.as_ref().map(|o| o.session.as_str()), Some("S1"));
    assert_eq!(rt.state.screen, Screen::Chat);
}

#[test]
fn the_live_ones_show_in_a_strip_over_the_message_box() {
    let (mut rt, sent) = asking(vec![session("S1"), wanting("S2", 5_000)]);
    assert!(rt.presented("screens.strip").is_none());
    click(&mut rt, "screens.live", 7.0);
    // Who waits comes first; only it can be taken here.
    let x = |key: &str| rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0[0];
    assert!(x("strip.S2") < x("strip.S1"));
    assert!(rt.presented("strip.S1.take").is_none());
    rt.key(KeyEvent { key: Key::Escape, mods: Mods::default() });
    pass(&mut rt, 10.0);
    assert!(!rt.state.screens.sessions.held.strip);

    click(&mut rt, "screens.live", 8.0);
    sent.try_iter().for_each(drop);
    click(&mut rt, "strip.S1", 9.0);
    assert!(acts(&sent).is_empty() && !rt.state.screens.sessions.held.strip);
    assert_eq!(rt.state.screens.sessions.open.as_ref().map(|o| o.session.as_str()), Some("S1"));

    // Nothing live, no pill.
    rt.update(|s, _| listed(s, Vec::new(), Vec::new()));
    pass(&mut rt, 20.0);
    assert!(rt.presented("screens.live").is_none());
}

#[test]
fn what_was_downloaded_is_sent_to_the_chat_once() {
    let mut x = ended();
    let file = |name: &str| Download { at: Time(2_000), bytes: 4_200, name: name.into() };
    x.downloads = vec![file("invoice.pdf"), file("export.csv")];
    let bot = x.bot.clone();
    let mut w = window(x);
    // A day after its end its computer has none of them any more.
    assert!(!w.there("download.invoice.pdf"));
    w.rt.state.shell.now = Some(20_000);
    w.rt.invalidate();
    w.frames();
    w.press("download.invoice.pdf");
    let send = Act::SendDownload { session: "S1".into(), name: "invoice.pdf".into() };
    assert_eq!(w.acts(), std::slice::from_ref(&send));
    w.press("download.invoice.pdf");
    assert!(w.acts().is_empty(), "one on its way isn't sent again");

    let why = CallError { code: "gone".into(), message: "The computer is off.".into(), fix: None, reason: None };
    heard(&mut w.rt.state, Heard::Did(Box::new(send.clone()), Err(why)));
    assert!(w.rt.state.toast.is_some());
    w.rt.invalidate();
    w.frames();
    w.press("download.invoice.pdf");
    assert_eq!(w.acts(), std::slice::from_ref(&send));
    heard(&mut w.rt.state, Heard::Did(Box::new(send), Ok(())));
    w.rt.invalidate();
    w.frames();
    w.press("download.invoice.pdf");
    assert!(w.acts().is_empty(), "nor one that went");

    // Its chat has it: it leaves the list.
    let there = link::model::File { name: "invoice.pdf".into(), ..Default::default() };
    let s = &mut w.rt.state;
    s.open = Some(bot);
    s.messages = vec![link::model::Message { at: 15_000, files: vec![there], ..Default::default() }];
    w.rt.invalidate();
    w.frames();
    assert!(!w.there("download.invoice.pdf") && w.there("download.export.csv"));
}

#[test]
fn a_screen_moves_to_a_window_of_its_own_and_the_next_one_opens_there() {
    let (mut rt, sent) = app((1400.0, 900.0), vec![session("S1"), session("S2")]);
    let none = link::calls::agents::Heard::Agents { of: None, rows: Vec::new(), old: false, ahead: 0 };
    rt.state.apply(Event::Heard(link::calls::Heard::Agents(none)));
    rt.update(|s, tx| crate::screens::go(s, Place::Live(session("S1").bot, "S1".into()), tx));
    pass(&mut rt, 1.0);
    acts(&sent);
    let at = "https://shop.example.com/";
    let live = Live { session: "S1".into(), control: Control::Agent, width: 960, height: 600, url: Some(at.into()) };
    heard(&mut rt.state, Heard::Live(live));
    click(&mut rt, "screen.window", 2.0);
    assert_eq!(rt.state.screens.sessions.here.address.text, at, "its address goes with it");
    assert_eq!(acts(&sent), [Act::Take("S1".into())], "it is moved to be used");
    // The app's own window has its list again, and the screen goes on being watched.
    assert!(rt.presented("screen.stage").is_none(), "it left the app's own window");
    assert!(rt.presented("screens.row.S1").is_some(), "the list is there again");
    assert_eq!(rt.state.screens.sessions.sent.watch.as_deref(), Some("S1"));

    let mut s = rt.state;
    heard(&mut s, Heard::Session(Box::new(mine(session("S1")))));
    let mut own = Runtime::new(s, super::own::view, (1180.0, 820.0), Env::new(true, 1.0));
    own.set_window_key(Some("screen"));
    own.window_focus(true);
    let pass = |rt: &mut Runtime<App>, from: f64| {
        for i in 0..5 {
            let now = from + 0.1 * f64::from(i);
            rt.update_if(|s, tx| State::tick(s, now, tx));
            rt.frame(now);
        }
    };
    still(&own.state, picture("S1"));
    pass(&mut own, 3.0);
    assert!(own.presented("screen.stage").is_some() && own.presented("screen.back").is_none());
    assert!(own.presented("screen.window").is_none() && own.presented("screen.give").is_some());

    // Another opened from its row takes its place there, and the page is the same for the app's own window.
    own.update(|s, _| s.screens.sessions.open(&session("S2").bot, "S2", Where::Beside));
    pass(&mut own, 4.0);
    assert!(super::own::out(&own.state));
    assert_eq!(own.state.screens.sessions.sent.watch.as_deref(), Some("S2"));
}

#[test]
fn the_steps_follow_a_recording_in_the_window_it_is_in() {
    let mut w = window(ended());
    w.reads();
    let mut own = Runtime::new(std::mem::take(&mut w.rt.state), super::own::view, (1180.0, 200.0), Env::new(true, 1.0));
    own.set_window_key(Some("screen"));
    own.window_focus(true);
    own.state.screens.sessions.open.as_mut().unwrap().at = Where::Window;
    let pass = |rt: &mut Runtime<App>, from: f64| {
        for i in 0..10 {
            let now = from + 0.1 * f64::from(i);
            rt.update_if(|s, tx| State::tick(s, now, tx));
            rt.frame(now);
        }
    };
    pass(&mut own, 1.0);
    let sees = |rt: &Runtime<App>| rt.presented("step.5").is_some_and(|([_, y, _, high], ..)| y + high <= 200.0);
    assert!(!sees(&own), "the last step is further down");
    // The app's own window looks first.
    own.state.screens.sessions.replay.as_mut().unwrap().at = 10_000.0;
    w.rt.state = std::mem::take(&mut own.state);
    pass(&mut w.rt, 2.0);
    own.state = std::mem::take(&mut w.rt.state);
    own.invalidate();
    pass(&mut own, 3.0);
    assert!(sees(&own));
}

/// The app's window, open for half a minute, and the screen's own, just opened: one state, and a clock for each.
struct Two {
    /// The state is in the one looked at last.
    main: Box<Runtime<App>>,
    own: Box<Runtime<App>>,
    at: f64,
}

impl Two {
    fn new() -> (Two, Receiver<Command>) {
        let (mut main, sent) = app((1400.0, 900.0), vec![session("S1")]);
        main.update(|s, tx| crate::screens::go(s, Place::Live(session("S1").bot, "S1".into()), tx));
        pass(&mut main, 1.0);
        click(&mut main, "screen.window", 2.0);
        let mut own = Runtime::new(App::default(), super::own::view, (1180.0, 820.0), Env::new(true, 1.0));
        own.set_window_key(Some("screen"));
        let mut two = Two { main: Box::new(main), own: Box::new(own), at: 0.0 };
        two.front(true);
        acts(&sent);
        (two, sent)
    }

    /// Runs `f` with the state in the screen's window.
    fn in_own<R>(&mut self, f: impl FnOnce(&mut Runtime<App>) -> R) -> R {
        std::mem::swap(&mut self.main.state, &mut self.own.state);
        self.own.invalidate();
        let r = f(&mut self.own);
        std::mem::swap(&mut self.main.state, &mut self.own.state);
        self.main.invalidate();
        r
    }

    /// Goes to one of them.
    fn front(&mut self, own: bool) {
        self.lasts(0.2);
        self.main.window_focus(!own);
        self.in_own(|rt| rt.window_focus(own));
        self.lasts(0.2);
    }

    fn lasts(&mut self, seconds: f64) {
        let until = self.at + seconds;
        while self.at < until {
            self.at += 0.1;
            let at = self.at;
            self.in_own(|rt| {
                rt.update_if(|s, tx| super::own::poll(s, at, tx));
                rt.frame(at);
            });
            self.main.update_if(|s, tx| crate::poll(s, 30.0 + at, tx));
            self.main.frame(30.0 + at);
        }
    }
}

#[test]
fn a_toast_stays_its_time_in_the_screens_own_window() {
    let (mut two, _sent) = Two::new();
    two.main.state.toast = Some(crate::kit::Toast::new("Couldn’t save it", "").bad());
    two.lasts(5.0);
    assert!(two.main.state.toast.is_some(), "it can be read where it came up");
    two.lasts(2.0);
    assert!(two.main.state.toast.is_none());
}

#[test]
fn a_toast_seen_in_both_windows_goes_after_its_time_and_does_what_it_held_back() {
    let (mut two, _sent) = Two::new();
    let toast = crate::kit::Toast::new("Deleted", "").action("Undo", |_, _| ()).gone(|s, _| s.shell.by_name = true);
    two.main.state.toast = Some(toast);
    two.lasts(3.0);
    two.front(false);
    two.lasts(3.0);
    assert!(two.main.state.toast.is_some());
    two.lasts(3.0);
    assert!(two.main.state.toast.is_none() && two.main.state.shell.by_name);
}

#[test]
fn a_new_screen_is_waited_for_by_one_clock_while_another_has_its_window() {
    let (mut two, sent) = Two::new();
    two.main.state.screens.sessions.hosts = None;
    two.front(false);
    two.main.update(|s, _| super::new::open(s));
    two.lasts(0.5);
    heard(&mut two.main.state, Heard::Hosts(Ok(Vec::<Host>::wire(Json::parse_str(HOSTS).unwrap()).unwrap())));
    two.main.invalidate();
    two.lasts(0.5);
    let at = 30.0 + two.at;
    let [x, y, w, h] = two.main.presented("screen.go").expect("its button").0;
    two.main.pointer_down(x + w / 2.0, y + h / 2.0);
    two.main.pointer_up(x + w / 2.0, y + h / 2.0);
    two.main.frame(at);
    two.lasts(0.5);
    let opens = acts(&sent);
    let [Act::Open(new)] = &opens[..] else { panic!("{opens:?}") };
    heard(&mut two.main.state, Heard::Did(Box::new(Act::Open(new.clone())), Ok(())));
    two.main.invalidate();
    two.lasts(10.0);
    let waits = |two: &Two| two.main.state.screens.sessions.new.is_some();
    assert!(waits(&two), "the list may still say it");
    two.lasts(6.0);
    assert!(!waits(&two), "it didn't, in its fifteen seconds");
}
