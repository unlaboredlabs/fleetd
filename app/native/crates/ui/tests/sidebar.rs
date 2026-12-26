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

#[test]
fn an_update_that_is_ready_marks_you_and_your_menu_takes_it() {
    use std::sync::{Arc, Mutex};
    use ui::screens::updates::{Ask, Step};
    let mut rt = window();
    let asked = Arc::new(Mutex::new(Vec::new()));
    let to = asked.clone();
    rt.state.screens.updates.act = Some(Arc::new(move |ask| to.lock().unwrap().push(ask)));
    assert!(rt.presented("you.update").is_none());

    rt.state.screens.updates.step = Step::Ready("0.1.12".into());
    rt.invalidate();
    rt.frame(1.1);
    let mut now = 1.1;
    let mut press = |rt: &mut Runtime<State>, [x, y, w, h]: [f32; 4]| {
        rt.pointer_down(x + w / 2.0, y + h / 2.0);
        rt.pointer_up(x + w / 2.0, y + h / 2.0);
        for _ in 0..4 {
            now += 0.2;
            rt.frame(now);
        }
    };
    let you = rt.presented("you").unwrap().0;
    let mark = rt.presented("you.update").unwrap().0;
    assert!(mark[0] > you[0] && mark[0] + mark[2] <= you[0] + you[2]);
    press(&mut rt, you);
    let all = rt.elements();
    let update = all
        .iter()
        .find(|e| e.text.as_deref() == Some("Update to 0.1.12"));
    let update = update.expect("no row for it").rect;
    press(&mut rt, update);
    assert_eq!(*asked.lock().unwrap(), [Ask::Restart]);
}

#[test]
fn everything_grows_with_the_text_and_stays_in_the_window() {
    let mut rt = window();
    rt.set_viewport((1500.0, 700.0), 1.0);
    rt.frame(1.05);
    let was = rt.presented("you").unwrap().0;
    rt.state.shell.size = 1.5;
    rt.invalidate();
    rt.frame(1.1);
    rt.frame(3.0);
    let now = rt.presented("you").unwrap().0;
    // Places are in the page's own points: the same button, in a window that holds fewer of them.
    assert_eq!(now[2..], was[2..]);
    assert!(
        (700.0 / 1.5 - now[1] - (700.0 - was[1])).abs() < 0.5,
        "{was:?} {now:?}"
    );
}
