//! The screens as a person meets them, through the real window.

use std::sync::mpsc::{Receiver, channel};

use link::calls::screens::{
    Act, Ask, Button, Control, Heard, Input, Kept, Kind, List, Live, Picture, Press, Session, State as Runs,
};
use link::conn::CallError;
use link::model::{Bot, BotId, Command, Event};
use link::shapes::PersonRef;
use link::wire::Time;
use rune::{Cx, Env, Key, KeyEvent, Mods, PhysicalInput, PhysicalKeyCode, PointerButton, Runtime, col, ClipboardContent};

use super::{State, hands, heard, show, still};
use crate::State as App;
use crate::screens::Part;

pub(super) fn session(id: &str) -> Session {
    Session {
        id: id.into(),
        bot: BotId {
            machine: "devbox".into(),
            project: "shop".into(),
        },
        thread: format!("screen-{id}"),
        task: None,
        kind: None,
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
    assert_eq!(offered(session("S1")), [""; 0]);
    assert_eq!(offered(mine(session("S1"))), ["Hand back the page"]);
    let mut own = mine(session("S1"));
    own.opened_by = Some(PersonRef { id: "ada".into(), name: "Ada".into() });
    assert_eq!(offered(own), ["End this screen"]);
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
