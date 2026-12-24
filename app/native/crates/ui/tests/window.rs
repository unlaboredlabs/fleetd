//! What moves the window. A Mac's has no title bar, so the top of each page does; elsewhere the system's bar does it.

use link::model::{Bot, BotId, Conn, Event};
use rune::{Env, Runtime, TitlebarAction};
use ui::State;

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

#[test]
fn the_top_of_a_chat_moves_it_but_no_button_there_and_no_message() {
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
    s.apply(Event::Opened(id));
    let mut rt = window(s);
    assert_eq!(dragged(&mut rt, 800.0, 20.0), MOVES);
    assert_eq!(dragged(&mut rt, 800.0, 300.0), None);
    // The bot's name there is a button, and stays one.
    let [x, y, w, h] = rt.presented("chat.bot").expect("no bot's name").0;
    assert_eq!(dragged(&mut rt, x + w / 2.0, y + h / 2.0), None);
}

#[test]
fn the_top_of_the_sign_in_page_moves_it() {
    let mut s = State::default();
    s.apply(Event::Conn(Conn::SignedOut { note: None }));
    let mut rt = window(s);
    assert_eq!(dragged(&mut rt, 500.0, 10.0), MOVES);
    assert_eq!(dragged(&mut rt, 20.0, 300.0), None);
}
