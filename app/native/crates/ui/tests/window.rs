//! What moves the window. A Mac's has no title bar, so the top of each page does; elsewhere the system's bar does it.

use link::model::{Bot, BotId, Conn, Event, Message};
use rune::{Env, Runtime, TitlebarAction};
use ui::State;
use ui::screens::Screen;

const MOVES: Option<TitlebarAction> = if cfg!(target_os = "macos") {
    Some(TitlebarAction::Drag)
} else {
    None
};

fn window(s: State) -> Runtime<State> {
    let mut rt = Runtime::new(s, ui::view, (1000.0, 700.0), Env::new(false, 1.0));
    rt.frame(0.0);
    rt.frame(1.0);
    rt
}

fn dragged(rt: &mut Runtime<State>, x: f32, y: f32) -> Option<TitlebarAction> {
    rt.pointer_down(x, y);
    rt.pointer_move(x + 40.0, y + 40.0);
    let action = rt.take_titlebar_action();
    rt.pointer_up(x + 40.0, y + 40.0);
    rt.frame(2.0);
    action
}

fn with_a_bot() -> (State, BotId) {
    let id = BotId {
        machine: "devbox".into(),
        project: "a".into(),
    };
    let mut s = State::default();
    s.apply(Event::Bots(vec![Bot {
        id: id.clone(),
        title: "Bot a".into(),
        ..Bot::default()
    }]));
    (s, id)
}

#[test]
fn the_top_of_a_chat_moves_it_but_no_button_there_and_no_message() {
    let (mut s, id) = with_a_bot();
    s.apply(Event::Opened(id.clone()));
    s.apply(Event::Page {
        bot: id,
        messages: vec![Message {
            id: "m1".into(),
            text: "word ".repeat(3000),
            ..Message::default()
        }],
        more: false,
    });
    let mut rt = window(s);
    assert_eq!(dragged(&mut rt, 600.0, 20.0), MOVES);
    assert_eq!(dragged(&mut rt, 600.0, 300.0), None);
    // So does the strip over the panel beside it, round its tabs.
    assert_eq!(dragged(&mut rt, 850.0, 5.0), MOVES);
    // The bot's name there is a button, and stays one.
    let [x, y, w, h] = rt.presented("chat.bot").expect("no bot's name").0;
    assert_eq!(dragged(&mut rt, x + w / 2.0, y + h / 2.0), None);
    // The messages under it still scroll from there.
    let at = |rt: &Runtime<State>| rt.presented("say.m1.0").expect("no message").0[1];
    let before = at(&rt);
    rt.wheel(600.0, 20.0, 200.0);
    rt.frame(3.0);
    rt.frame(4.0);
    assert_ne!(at(&rt), before);
}

#[test]
fn the_top_of_every_other_screen_moves_it_with_the_sidebar_or_without() {
    for screen in [
        Screen::Chat, // with no bot open
        Screen::Updates,
        Screen::Factory,
        Screen::Sessions,
    ] {
        for closed in [false, true] {
            let (mut s, _) = with_a_bot();
            s.screen = screen;
            s.shell.close(closed);
            let mut rt = window(s);
            let at = dragged(&mut rt, 800.0, 10.0);
            assert_eq!(at, MOVES, "{screen:?}, sidebar closed: {closed}");
            assert_eq!(dragged(&mut rt, 950.0, 300.0), None);
        }
    }
}

#[test]
fn the_top_of_the_pages_before_a_workspace_moves_it_and_a_button_there_stays_one() {
    let mut s = State::default();
    s.apply(Event::Conn(Conn::SignedOut { note: None }));
    let mut rt = window(s);
    assert_eq!(dragged(&mut rt, 500.0, 10.0), MOVES);
    assert_eq!(dragged(&mut rt, 20.0, 300.0), None);

    rt.state.screen = Screen::Updates;
    rt.invalidate();
    rt.frame(3.0);
    rt.frame(4.0);
    assert_eq!(dragged(&mut rt, 500.0, 10.0), MOVES);
    let [x, y, w, _] = rt.presented("updates.back").expect("no Back").0;
    assert_eq!(dragged(&mut rt, x + w / 2.0, y + 2.0), None);
}

#[test]
fn a_narrow_window_puts_the_list_away_until_it_is_asked_for() {
    let (s, _) = with_a_bot();
    let mut rt = window(s);
    let mut at = 2.0;
    let mut shown = |rt: &mut Runtime<State>, wide: f32| {
        rt.set_viewport((wide, 700.0), 1.0);
        at += 1.0;
        rt.frame(at);
        rt.state.shell.room() > 0.0
    };
    assert!(shown(&mut rt, 1000.0));
    assert!(!shown(&mut rt, 999.0));
    // Asked for there, it stays; narrowed anew, it is away again.
    rt.state.shell.close(false);
    rt.invalidate();
    assert!(shown(&mut rt, 900.0));
    assert!(shown(&mut rt, 1200.0));
    assert!(!shown(&mut rt, 900.0));
    // A wide window has it as it was left there.
    assert!(shown(&mut rt, 1200.0));
    rt.state.shell.close(true);
    assert!(!shown(&mut rt, 900.0));
    assert!(!shown(&mut rt, 1200.0));
}

#[test]
fn nothing_on_the_page_moves_under_settings() {
    let (mut s, id) = with_a_bot();
    s.apply(Event::Bots(vec![Bot {
        id,
        title: "Bot a".into(),
        working: true,
        ..Bot::default()
    }]));
    let mut rt = window(s);
    rt.window_focus(true);
    let mut now = 1.0;
    // How soon it wants to wake again, once all motion is over: the soonest of half a second.
    let mut rests = |rt: &mut Runtime<State>| {
        let mut soonest = f64::MAX;
        for frame in 0..90 {
            now += 1.0 / 60.0;
            rt.update_if(|s, tx| ui::poll(s, now, tx));
            rt.frame(now);
            if let Some(due) = rt.wake_deadline().filter(|_| frame >= 60) {
                soonest = soonest.min(due - now);
            }
        }
        soonest
    };
    assert!(rests(&mut rt) < 1.0);
    rt.update(|s, tx| {
        ui::commands::run(s, ui::commands::Command::Settings, tx);
    });
    assert!(rests(&mut rt) > 1.0);
    rt.key(rune::KeyEvent {
        key: rune::Key::Escape,
        mods: Default::default(),
    });
    assert!(rests(&mut rt) < 1.0);
}
