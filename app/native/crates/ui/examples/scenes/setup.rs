//! The window with a workspace behind it that answers Automations and Skills from the file `FLEETD_FIXTURE` names, off the
//! window's thread and read anew each time, so that opening them can be timed from outside: `bench/setup.ts`.

use std::sync::mpsc::{Receiver, channel};

use link::calls::settings::{About, Heard as Settings};
use link::calls::{Ask, Heard, automations as made, skills as taught};
use link::model::{Command, Conn, Event};
use ui::State;

use crate::{automations, fixture, pages::WINDOW, skills};

pub const ALL: &[crate::Scene] = &[("setup", start)];

fn start(s: &mut State) {
    let name = std::env::var("FLEETD_FIXTURE").expect("a file of today's app's fixtures");
    *s = fixture::load(&name, "storefront");
    s.conn = Conn::Live {
        hub: String::new(),
        protocol: 1,
    };
    // As today's app has it with made-up data: everything can be changed.
    let about = About {
        version: "0.9.4".into(),
        admin: true,
        without: Vec::new(),
    };
    s.apply(Event::Heard(Heard::Settings(Settings::About(about))));
    let (link, asked) = channel();
    s.link = Some(link);
    std::thread::spawn(move || answer(&name, &asked));
}

fn answer(name: &str, asked: &Receiver<Command>) {
    for command in asked {
        let heard = match command {
            Command::Ask(Ask::Automations(made::Ask::Show(Some(bot)))) => {
                let list = Ok(automations::read(name));
                Heard::Automations(made::Heard::List { bot, list })
            }
            Command::Ask(Ask::Skills(taught::Ask::Show(place))) => {
                let list = Ok(skills::read(name));
                Heard::Skills(taught::Heard::List { place, list })
            }
            Command::Ask(Ask::Skills(taught::Ask::Read(place, of))) => {
                let text = Ok(skills::now(&of.name));
                Heard::Skills(taught::Heard::Text { place, of, text })
            }
            _ => continue,
        };
        let hear = move |s: &mut State, tx: &mut rune::Tx| s.hear(Event::Heard(heard), tx);
        WINDOW.wait().update(hear);
    }
}
