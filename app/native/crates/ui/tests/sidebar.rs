//! The list of bots under a hand: what is taken comes along, what gives way glides, and a drop does what it showed.

use link::model::{Bot, BotId, Event, Section};
use rune::{Env, Runtime};
use ui::State;

fn id(p: &str) -> BotId {
    BotId {
        machine: "devbox".into(),
        project: p.into(),
    }
}

fn window() -> Runtime<State> {
    let mut s = State::default();
    let bots = ["a", "b", "c", "d"].iter().enumerate().map(|(i, p)| Bot {
        id: id(p),
        title: format!("Bot {p}"),
        at: 100 - i as i64,
        ..Bot::default()
    });
    s.apply(Event::Bots(bots.collect()));
    s.apply(Event::Sections(vec![Section {
        id: "one".into(),
        name: "One".into(),
        bots: vec![id("c")],
    }]));
    s.apply(Event::Opened(id("a")));
    let mut rt = Runtime::new(s, ui::view, (1000.0, 700.0), Env::new(false, 1.0));
    rt.frame(0.0);
    rt.frame(1.0);
    rt
}

fn y(rt: &Runtime<State>, key: &str) -> f32 {
    rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0[1]
}

#[test]
fn a_row_is_pressed_or_dragged_never_both() {
    let mut rt = window();
    let at = y(&rt, "row.devbox/b") + 25.0;
    rt.pointer_down(100.0, at);
    rt.pointer_up(100.0, at);
    rt.frame(0.016);
    assert_eq!(rt.state.open, Some(id("b")));

    // Taken by the hand it follows, and lands in the section it is let go over; it isn't opened.
    let at = y(&rt, "row.devbox/d") + 25.0;
    let to = y(&rt, "row.devbox/c") + 25.0;
    rt.pointer_down(100.0, at);
    rt.pointer_move(100.0, at + 30.0);
    rt.frame(0.016);
    assert!((y(&rt, "row.devbox/d") - (at + 5.0)).abs() < 1.5);
    rt.pointer_move(100.0, to);
    rt.frame(0.016);
    rt.pointer_up(100.0, to);
    rt.frame(0.016);
    assert_eq!(rt.state.open, Some(id("b")));
    assert_eq!(rt.state.sections[0].bots, [id("c"), id("d")]);
}

#[test]
fn a_row_with_news_glides_to_its_new_place() {
    let mut rt = window();
    let (top, was) = (y(&rt, "row.devbox/a"), y(&rt, "row.devbox/d"));
    let mut bots = rt.state.bots.clone();
    bots[3].at = 200;
    rt.state.apply(Event::Bots(bots));
    rt.invalidate();
    rt.frame(0.016);
    rt.frame(0.05);
    let now = y(&rt, "row.devbox/d");
    assert!(now < was && now > top, "{top} < {now} < {was}");
    rt.frame(1.0);
    rt.frame(1.0);
    assert!((y(&rt, "row.devbox/d") - top).abs() < 0.5);
}
