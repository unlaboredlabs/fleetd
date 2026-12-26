//! A bot that its model account stops until a person acts: what to do about it, and the way there for who can.

use link::model::{BotId, Stop};
use rune::{Cx, El, Tx};

use super::settings::{Page, pages};
use super::{Place, go};
use crate::State;
use crate::kit::{self, Kind};

/// What stops this bot now.
pub fn of<'a>(s: &'a State, bot: &BotId) -> Option<&'a Stop> {
    s.turns.get(bot)?.notice.as_ref()?.stop.as_ref()
}

/// Whether this person can end it: whose own account it is, else an admin.
pub fn ends(s: &State, stop: &Stop) -> bool {
    stop.person
        .as_ref()
        .map_or_else(|| pages::admin(s), |p| *p == s.me.id)
}

pub fn open(s: &mut State, tx: &mut Tx) {
    go(s, Place::Settings(Page::Models), tx);
}

pub const OPEN: &str = "Open AI & models";

/// The button to where it is ended, for who can.
pub fn way(s: &State, cx: &Cx<State>, key: &'static str, stop: &Stop) -> Option<El> {
    ends(s, stop).then(|| kit::button(cx, key, OPEN, Kind::Link, open).build())
}
