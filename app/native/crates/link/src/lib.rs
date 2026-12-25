//! The connection to a workspace: sign-in, keys, the local store. No user interface and no Rune here.
//!
//! The app starts it once with [`start`]; from then on it takes [`Command`]s and answers with [`Event`]s.

#![forbid(unsafe_code)]

pub mod address;
mod app;
pub mod b64;
pub mod blocks;
pub mod book;
pub mod calls;
pub mod chat;
pub mod cloud;
pub mod conn;
pub mod files;
pub mod http;
pub mod json;
#[cfg(not(target_os = "macos"))]
mod keyring;
pub mod keys;
mod leave;
pub mod model;
pub mod net;
pub mod outbox;
pub mod pair;
pub mod row;
pub mod said;
pub mod seal;
pub mod shapes;
pub mod space;
pub mod store;
pub mod terminal;
pub mod wire;
pub mod words;
pub mod ws;

use std::path::{Path, PathBuf};
use std::sync::mpsc::Receiver;

pub use model::{Command, Event};

/// The version of the hub's app protocol this build speaks (`PROTOCOL_VERSION` in today's contracts).
pub const PROTOCOL: u32 = 1;

/// What the last run left, for the first frame: the bots, the chat that was open and its newest page. It is read on the
/// window's thread before anything is drawn, so it reads only that and touches no network.
pub fn stored(dir: &Path) -> Vec<Event> {
    app::stored(dir)
}

/// Starts the link on threads of its own, keeping its files in `dir`. It answers `commands`, those already waiting
/// included, and calls `emit` from its threads. Called once, after the first frame.
pub fn start(dir: PathBuf, commands: Receiver<Command>, emit: impl Fn(Event) + Send + 'static) {
    let _ = std::thread::Builder::new()
        .name("link".into())
        .spawn(move || app::run(dir, commands, emit));
}

/// Bytes over the network since the start: received, sent.
pub fn bytes() -> (u64, u64) {
    let [got, sent] = &app::BYTES;
    (
        got.load(std::sync::atomic::Ordering::Relaxed),
        sent.load(std::sync::atomic::Ordering::Relaxed),
    )
}
