//! Every state of the interface with made-up data, for pictures and scripts without a window:
//! `cargo run -p ui --example scenes -- --scene parts --size 1000x700 --scale 2 --snap parts.png [--theme dark]`

mod getting_in;
mod parts;

use rune::{App, AppSpec, Cx, El};
use ui::State;
use ui::screens::updates::Step;

fn view(s: &State, cx: &mut Cx<State>) -> El {
    match parts::ON.get() {
        "" => ui::view(s, cx),
        part => ui::over(s, cx, |s, cx| parts::view(part, s, cx)),
    }
}

const OFFLINE: &str = "Couldn't reach the update server. It tries again by itself.";

/// The newest is in, one is ready after a build that didn't start, or the server can't be reached.
fn updates(s: &mut State, step: Step) {
    s.screen = ui::screens::Screen::Updates;
    s.screens.updates.version = "0.1.1".into();
    s.screens.updates.back_from = matches!(step, Step::Ready(_)).then(|| "0.1.2".into());
    s.screens.updates.step = step;
}

const PARTS: &[(&str, fn(&mut State))] = &[
    ("parts", |_| parts::ON.set("parts")),
    ("menu", parts::menu),
    ("page", |_| parts::ON.set("menu")),
    ("dialog", |_| parts::ON.set("dialog")),
    ("updates", |s| updates(s, Step::Current)),
    ("updates-ready", |s| updates(s, Step::Ready("0.1.3".into()))),
    ("updates-failed", |s| {
        updates(s, Step::Failed(OFFLINE.into()))
    }),
];

fn main() {
    App::new(AppSpec {
        fonts: ui::FONTS,
        families: ui::FAMILIES,
        poll: Some(ui::poll),
        scenes: [PARTS, getting_in::ALL].concat().leak(),
        ..AppSpec::new("scenes", (1400.0, 900.0), State::default, view)
    })
    .run();
}
