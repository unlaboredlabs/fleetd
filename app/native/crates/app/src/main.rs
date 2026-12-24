//! The program: windows, menus, wiring.

#![forbid(unsafe_code)]

use rune::AppSpec;
use ui::State;

fn main() {
    rune::run(AppSpec::new(
        "fleetd native",
        (1180.0, 780.0),
        State::default,
        ui::view,
    ));
}
