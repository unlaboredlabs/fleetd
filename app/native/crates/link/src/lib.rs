//! The connection to a workspace: sign-in, keys, the local store. No user interface and no Rune here.
//!
//! The app starts it once with [`start`]; from then on it takes [`Command`]s and answers with [`Event`]s.

#![forbid(unsafe_code)]

pub mod calls;
pub mod model;

use std::path::{Path, PathBuf};
use std::sync::mpsc::Receiver;

pub use model::{Command, Event};

/// What the last run left, for the first frame: the bots, the chat that was open and its newest page. It is read on the
/// window's thread before anything is drawn, so it reads only that and touches no network.
pub fn stored(_dir: &Path) -> Vec<Event> {
    Vec::new()
}

/// Starts the link on threads of its own, keeping its files in `dir`. It answers `commands`, those already waiting
/// included, and calls `emit` from its threads. Called once, after the first frame.
pub fn start(dir: PathBuf, commands: Receiver<Command>, emit: impl Fn(Event) + Send + 'static) {
    let _ = std::thread::Builder::new()
        .name("link".into())
        .spawn(move || run(dir, commands, emit));
}

fn run(_dir: PathBuf, commands: Receiver<Command>, emit: impl Fn(Event)) {
    emit(Event::Conn(model::Conn::SignedOut));
    for _command in commands {}
}
