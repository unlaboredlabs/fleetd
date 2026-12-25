//! A chat's picture seen large: what it asks for, how it zooms and steps, and how it is copied, saved and put away.

use std::sync::mpsc::{Receiver, channel};

use link::calls;
use link::calls::files::{Ask, Heard, To, Trouble, look};
use link::model::{Bot, BotId, Command, Event, Image, Message};
use rune::{Env, Key, KeyEvent, Mods, Runtime, WheelEvent};
use ui::State;
use ui::screens::{chat::viewer, files};

type Window = (Runtime<State>, Receiver<Command>);

fn bot() -> BotId {
    BotId {
        machine: "devbox".into(),
        project: "shop".into(),
    }
}

fn image(id: &str, width: u32, height: u32) -> Image {
    Image {
        attachment: id.into(),
        name: format!("{id}.jpg"),
        width,
        height,
    }
}

fn page() -> Vec<u8> {
    std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/page.jpg")).expect("the picture")
}

/// A chat of these messages' pictures, each one's preview here.
fn window(messages: &[&[Image]]) -> Window {
    let (link, asked) = channel();
    let mut s = State {
        link: Some(link),
        ..State::default()
    };
    s.apply(Event::Bots(vec![Bot {
        id: bot(),
        title: "Shop".into(),
        ..Bot::default()
    }]));
    s.apply(Event::Opened(bot()));
    let messages = messages.iter().enumerate().map(|(i, images)| Message {
        id: format!("m{i}"),
        seq: i as u64 + 1,
        images: images.to_vec(),
        ..Message::default()
    });
    s.apply(Event::Page {
        bot: bot(),
        messages: messages.collect(),
        more: false,
    });
    for image in s
        .messages
        .iter()
        .flat_map(|m| m.images.clone())
        .collect::<Vec<_>>()
    {
        s.apply(Event::Image {
            attachment: image.attachment,
            bytes: page(),
        });
    }
    s.screens.chat.pictures.wait();
    let mut rt = Runtime::new(s, ui::view, (1000.0, 700.0), Env::new(false, 1.0));
    frames(&mut rt);
    while asked.try_recv().is_ok() {}
    (rt, asked)
}

/// Long enough for a glide to be over.
fn frames(rt: &mut Runtime<State>) {
    thread_local!(static AT: std::cell::Cell<f64> = const { std::cell::Cell::new(0.0) });
    for _ in 0..60 {
        AT.set(AT.get() + 1.0 / 60.0);
        let now = AT.get();
        rt.update_if(|s, tx| ui::poll(s, now, tx));
        rt.frame(now);
    }
}

fn change(rt: &mut Runtime<State>, f: impl FnOnce(&mut State)) {
    f(&mut rt.state);
    rt.invalidate();
    frames(rt);
}

fn open(rt: &mut Runtime<State>, id: &str) {
    change(rt, |s| viewer::open(s, id));
}

fn at(rt: &Runtime<State>, key: &str) -> [f32; 4] {
    rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0
}

fn click(rt: &mut Runtime<State>, x: f32, y: f32) {
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    frames(rt);
}

fn press(rt: &mut Runtime<State>, key: &str) {
    let [x, y, w, h] = at(rt, key);
    click(rt, x + w / 2.0, y + h / 2.0);
}

fn key(rt: &mut Runtime<State>, key: Key) {
    rt.key(KeyEvent {
        key,
        mods: Mods::default(),
    });
    frames(rt);
}

fn asks(asked: &Receiver<Command>) -> Vec<Ask> {
    let files = |c| match c {
        Command::Ask(calls::Ask::Files(ask)) => Some(ask),
        _ => None,
    };
    asked.try_iter().filter_map(files).collect()
}

/// The link's answer: the picture's own file.
fn original(rt: &mut Runtime<State>, id: &str) {
    let got = Ok(look("a.jpg", "image/jpeg", page(), 0).expect("a picture"));
    change(rt, |s| {
        files::heard(
            s,
            Heard::Looked {
                file: id.into(),
                got,
            },
        );
        files::picture::wait(s);
    });
}

#[test]
fn the_original_is_read_only_where_the_preview_is_smaller_and_goes_with_the_viewer() {
    let (mut rt, asked) = window(&[&[image("a", 1440, 900)], &[image("b", 300, 200)]]);
    open(&mut rt, "a");
    assert!(matches!(&asks(&asked)[..], [Ask::Look { file, .. }] if file == "a"));
    original(&mut rt, "a");
    key(&mut rt, Key::Right);
    assert!(matches!(&asks(&asked)[..], [Ask::Close(file)] if file == "a"));
    key(&mut rt, Key::Escape);
    assert!(rt.presented("viewer").is_none());
    asks(&asked);
    open(&mut rt, "b");
    assert!(asks(&asked).is_empty(), "the preview is the picture itself");
}

#[test]
fn a_press_zooms_in_there_and_another_fits_it_again() {
    let (mut rt, _asked) = window(&[&[image("a", 1440, 900)]]);
    open(&mut rt, "a");
    let fit = at(&rt, "viewer.0");
    let (x, y) = (fit[0] + 100.0, fit[1] + 60.0);
    click(&mut rt, x, y);
    let near = at(&rt, "viewer.0");
    assert!((near[2] / fit[2] - 2.5).abs() < 0.01, "{near:?}");
    // What was pressed is still under the pointer.
    assert!(
        (x - near[0] - 250.0).abs() < 1.0 && (y - near[1] - 150.0).abs() < 1.0,
        "{near:?}"
    );
    rt.pointer_down(500.0, 300.0);
    rt.pointer_move(460.0, 270.0);
    rt.pointer_up(460.0, 270.0);
    frames(&mut rt);
    let moved = at(&rt, "viewer.0");
    assert_eq!(moved[2], near[2], "a drag isn't a press");
    assert!((moved[0] - near[0] + 40.0).abs() < 1.0 && (moved[1] - near[1] + 30.0).abs() < 1.0);
    click(&mut rt, 500.0, 300.0);
    assert_eq!(at(&rt, "viewer.0"), fit);
    click(&mut rt, 20.0, 600.0);
    assert!(
        rt.presented("viewer").is_none(),
        "a press beside it closes it"
    );
}

#[test]
fn the_keys_and_the_wheel_zoom_and_another_picture_fits() {
    let (mut rt, _asked) = window(&[&[image("a", 1440, 900)], &[image("b", 1440, 900)]]);
    open(&mut rt, "b");
    let fit = at(&rt, "viewer.1")[2];
    key(&mut rt, Key::Text("+".into()));
    assert!((at(&rt, "viewer.1")[2] / fit - 1.5).abs() < 0.01);
    key(&mut rt, Key::Text("0".into()));
    assert_eq!(at(&rt, "viewer.1")[2], fit);
    press(&mut rt, "viewer.in");
    press(&mut rt, "viewer.in");
    assert!((at(&rt, "viewer.1")[2] / fit - 2.25).abs() < 0.01);
    let before = at(&rt, "viewer.1");
    rt.wheel_event(WheelEvent::new(0.0, 30.0).at(500.0, 300.0));
    frames(&mut rt);
    let after = at(&rt, "viewer.1");
    assert!(
        (after[1] - before[1] - 30.0).abs() < 1.0,
        "the wheel moves it: {before:?} {after:?}"
    );
    key(&mut rt, Key::Left);
    assert_eq!(at(&rt, "viewer.0")[2], fit);
    assert!(
        rt.presented("viewer.before").is_none(),
        "there is none before the first"
    );
}

#[test]
fn it_is_copied_once_its_original_is_here() {
    let (mut rt, asked) = window(&[&[image("a", 1440, 900)]]);
    change(&mut rt, |s| {
        let image = s.messages[0].images[0].clone();
        files::picture::copy(s, &bot(), &image);
    });
    assert!(matches!(&asks(&asked)[..], [Ask::Look { file, .. }] if file == "a"));
    assert!(rt.take_copy_request().is_none());
    original(&mut rt, "a");
    let copied = rt.take_copy_request().expect("the picture");
    assert!(rt.complete_copy(copied.id().expect("one that is heard of"), Ok(())));
    frames(&mut rt);
    assert!(rt.presented("toasts").is_some());
    assert!(
        matches!(&asks(&asked)[..], [Ask::Close(file)] if file == "a"),
        "nothing needs it now"
    );
}

#[test]
fn a_copy_that_cant_be_read_says_why_and_the_preview_stays_in_the_viewer() {
    let (mut rt, asked) = window(&[&[image("a", 1440, 900)]]);
    open(&mut rt, "a");
    press(&mut rt, "viewer.copy");
    let got = Err(Trouble::Says("It is gone.".into()));
    change(&mut rt, |s| {
        files::heard(
            s,
            Heard::Looked {
                file: "a".into(),
                got,
            },
        )
    });
    assert!(rt.state.toast.is_some());
    assert!(rt.presented("viewer.0").is_some());
    asks(&asked);
    press(&mut rt, "viewer.save");
    assert!(matches!(
        &asks(&asked)[..],
        [Ask::Take {
            to: To::Downloads,
            ..
        }]
    ));
}

#[test]
fn an_original_that_didnt_come_is_asked_for_again_by_copy() {
    let (mut rt, asked) = window(&[&[image("a", 1440, 900)]]);
    let lost = |rt: &mut Runtime<State>| {
        let (file, got) = (
            "a".into(),
            Err(Trouble::Says("The workspace is busy.".into())),
        );
        change(rt, |s| files::heard(s, Heard::Looked { file, got }));
    };
    open(&mut rt, "a");
    lost(&mut rt);
    assert!(rt.state.toast.is_none(), "the viewer has the preview");
    asks(&asked);
    for _ in 0..2 {
        press(&mut rt, "viewer.copy");
        assert!(matches!(&asks(&asked)[..], [Ask::Look { file, .. }] if file == "a"));
        lost(&mut rt);
        assert!(rt.state.toast.take().is_some(), "it says why");
    }
    press(&mut rt, "viewer.copy");
    original(&mut rt, "a");
    assert!(rt.take_copy_request().is_some());
}

#[test]
fn a_picture_in_the_chat_is_saved_and_has_its_menu() {
    let (mut rt, asked) = window(&[&[image("a", 1440, 900)]]);
    press(&mut rt, "picture.a.save");
    assert!(
        matches!(&asks(&asked)[..], [Ask::Take { to: To::Downloads, name, .. }] if name == "a.jpg")
    );
    assert!(
        rt.presented("viewer").is_none(),
        "saving it doesn't open it"
    );
    let [x, y, ..] = at(&rt, "picture.a");
    rt.secondary_down(x + 40.0, y + 40.0);
    rt.secondary_up(x + 40.0, y + 40.0);
    frames(&mut rt);
    assert!(rt.state.menu.is_some());
}
