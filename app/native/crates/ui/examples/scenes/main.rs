//! Every state of the interface with made-up data, for pictures and scripts without a window:
//! `cargo run -p ui --example scenes -- --scene parts --size 1000x700 --scale 2 --snap parts.png [--theme dark]`

mod automations;
mod blocks;
mod cards;
mod connections;
mod factory;
mod files;
mod find;
mod fixture;
mod getting_in;
mod models;
mod newbot;
mod pages;
mod panel;
mod parts;
mod plan;
mod pulls;
mod screens;
mod settings;
mod setup;
mod skills;
mod start;
mod time;
mod vault;

use rune::{App, AppSpec, Cx, El};
use ui::State;
use ui::commands;
use ui::screens::updates::Step;

fn view(s: &State, cx: &mut Cx<State>) -> El {
    match parts::ON.get() {
        "" => ui::view(s, cx),
        "cards" => ui::over(s, cx, cards::view),
        "files" => ui::over(s, cx, files::view),
        "pulls" => ui::over(s, cx, pulls::view),
        "report" => ui::over(s, cx, blocks::report),
        "plan" => ui::over(s, cx, plan::view),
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

fn poll(s: &mut State, now: f64, tx: &mut rune::Tx) -> bool {
    fixture::poll(s, now, tx)
        | models::poll(s, now, tx)
        | ui::poll(s, now, tx)
        | vault::poll(s, tx)
        | find::poll(s, tx)
        | settings::admin::poll(s)
        | panel::poll(s, tx)
}

/// A picture's name, and what makes the state it shows.
pub type Scene = (&'static str, fn(&mut State));

const PARTS: &[Scene] = &[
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
    if ::pages::first() {
        return;
    }
    rune::text::set_pretty_wrap(true);
    let (age, main_at) = (rune::process_age(), std::time::Instant::now());
    let app = App::new(AppSpec {
        fonts: ui::FONTS,
        families: ui::FAMILIES,
        poll: Some(poll),
        // As the app does it.
        on_key: Some(|s, event, tx| {
            commands::pressed(event, tx.physical_key())
                .is_some_and(|entry| commands::run(s, entry.command, tx))
        }),
        scenes: [
            PARTS,
            getting_in::ALL,
            fixture::ALL,
            blocks::ALL,
            cards::ALL,
            panel::ALL,
            pulls::ALL,
            plan::ALL,
            files::ALL,
            find::ALL,
            newbot::ALL,
            automations::ALL,
            skills::ALL,
            settings::ALL,
            start::ALL,
            models::ALL,
            connections::ALL,
            factory::ALL,
            time::ALL,
            vault::ALL,
            pages::ALL,
            screens::ALL,
            setup::ALL,
        ]
        .concat()
        .leak(),
        ..AppSpec::new("scenes", (1400.0, 900.0), State::default, view)
    })
    .settle_ready(
        std::time::Duration::from_secs(20),
        ui::screens::files::settled,
    );
    pages::WINDOW.set(app.handle()).ok();
    app.on_ready(move |_| {
        // As the bench's own window: the first frames, for a system nothing can watch from outside.
        if std::env::var_os("BENCH_MARKS").is_none() {
            return;
        }
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(1));
            for (name, at) in rune::marks::marks() {
                let age = age.unwrap_or_default() + at.saturating_duration_since(main_at);
                println!("mark {name} {:.1}", age.as_secs_f64() * 1000.0);
            }
            println!("marks done");
        });
    })
    .run();
}
