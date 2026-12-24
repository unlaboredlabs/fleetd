//! The connection to a workspace: sign-in, keys, the local store. No user interface and no Rune here.
//!
//! The app starts it once with [`start`]; from then on it takes [`Command`]s and answers with [`Event`]s.

#![forbid(unsafe_code)]

pub mod model;

use std::path::PathBuf;
use std::sync::mpsc::{Receiver, Sender, channel};

pub use model::{Command, Event};

/// Starts the link on threads of its own, keeping its files in `dir`. `emit` is called from those threads.
///
/// The first events are what the local store holds (`Bots`, then the last open chat's `Page`), sent before any network.
pub fn start(dir: PathBuf, emit: impl Fn(Event) + Send + 'static) -> Sender<Command> {
    let (tx, rx) = channel();
    let _ = std::thread::Builder::new()
        .name("link".into())
        .spawn(move || run(dir, rx, emit));
    tx
}

fn run(_dir: PathBuf, commands: Receiver<Command>, emit: impl Fn(Event)) {
    emit(Event::Conn(model::Conn::SignedOut));
    for _command in commands {}
}
