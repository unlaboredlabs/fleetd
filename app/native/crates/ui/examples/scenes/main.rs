//! Every state of the interface with made-up data, for pictures and scripts without a window:
//! `cargo run -p ui --example scenes -- --scene parts --size 1000x700 --scale 2 --snap parts.png [--theme dark]`

mod parts;

use rune::{App, AppSpec, Cx, El};
use ui::State;

fn view(s: &State, cx: &mut Cx<State>) -> El {
    match parts::ON.get() {
        "" => ui::view(s, cx),
        part => ui::over(s, cx, |s, cx| parts::view(part, s, cx)),
    }
}

fn main() {
    App::new(AppSpec {
        fonts: ui::FONTS,
        families: ui::FAMILIES,
        poll: Some(ui::poll),
        scenes: &[
            ("parts", |_| parts::ON.set("parts")),
            ("menu", parts::menu),
            ("page", |_| parts::ON.set("menu")),
            ("dialog", |_| parts::ON.set("dialog")),
        ],
        ..AppSpec::new("scenes", (1400.0, 900.0), State::default, view)
    })
    .run();
}
