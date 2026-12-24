//! Every state of the interface with made-up data, for pictures and scripts without a window:
//! `cargo run -p ui --example scenes -- --scene parts --size 1000x700 --scale 2 --snap parts.png [--theme dark]`

mod getting_in;
mod parts;

use rune::{App, AppSpec, Cx, El};
use ui::State;

fn view(s: &State, cx: &mut Cx<State>) -> El {
    if parts::ON.with(std::cell::Cell::get) {
        return parts::view(cx);
    }
    ui::view(s, cx)
}

fn main() {
    App::new(AppSpec {
        fonts: ui::FONTS,
        families: ui::FAMILIES,
        poll: Some(ui::poll),
        scenes: [&[("parts", (|_| parts::ON.set(true)) as fn(&mut State))], getting_in::ALL].concat().leak(),
        ..AppSpec::new("scenes", (1400.0, 900.0), State::default, view)
    })
    .run();
}
