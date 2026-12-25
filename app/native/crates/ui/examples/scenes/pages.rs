//! The window with a workspace behind it that answers Factory and Time from the file `FLEETD_FIXTURE` names, off the
//! window's thread and read anew each time, so that opening them can be timed from outside: `bench/pages.ts`.

use std::sync::OnceLock;
use std::sync::mpsc::{Receiver, channel};

use link::calls::{self, factory::Ask, factory::Heard, factory::Show};
use link::model::{Command, Conn, Event};
use rune::AppHandle;
use ui::State;

use crate::{factory, fixture, time};

pub const ALL: &[crate::Scene] = &[("pages", start)];

/// Set once the window is there.
pub static WINDOW: OnceLock<AppHandle<State>> = OnceLock::new();

fn start(s: &mut State) {
    let name = std::env::var("FLEETD_FIXTURE").expect("a file of today's app's fixtures");
    *s = fixture::load(&name, "storefront");
    s.conn = Conn::Live {
        hub: String::new(),
        protocol: 1,
    };
    let (link, asked) = channel();
    s.link = Some(link);
    let now = s.shell.now.unwrap_or(0);
    std::thread::spawn(move || answer(&name, now, &asked));
}

fn answer(name: &str, now: i64, asked: &Receiver<Command>) {
    let bytes = fixture::read(name);
    let hub = time::Hub::new(&bytes, now);
    let metrics = factory::Hub::new(&bytes);
    for command in asked {
        let heard: Vec<calls::Heard> = match command {
            Command::Ask(calls::Ask::Time(ask)) => {
                let heard = hub.answer(ask).into_iter();
                heard.map(calls::Heard::Time).collect()
            }
            Command::Ask(calls::Ask::Factory(Ask::Probe)) => {
                vec![calls::Heard::Factory(Heard::Has(true))]
            }
            Command::Ask(calls::Ask::Factory(
                Ask::Show(Some(Show { want, .. })) | Ask::Detail(want),
            )) => {
                let heard = metrics.answer(&want).into_iter();
                heard.map(calls::Heard::Factory).collect()
            }
            _ => continue,
        };
        let window = WINDOW.wait();
        for one in heard {
            window.update(move |s: &mut State, tx| s.hear(Event::Heard(one), tx));
        }
    }
}
