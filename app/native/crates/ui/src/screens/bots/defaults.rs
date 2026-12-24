//! What every bot gets: its skills, and what fleetd itself tells its agents.

use link::calls::bots::Read;
use rune::{Cx, El};

use super::super::settings::parts::{Leaf, entry, leaf, list, note, plain_card};
use super::super::settings::{self, Page};
use super::prompts;
use crate::State as App;

pub(super) fn reads(s: &App, out: &mut Vec<Read>) {
    // A member's page has nothing to read.
    if settings::admin(s) {
        prompts::reads(s, None, out);
    }
}

pub(super) fn page(s: &App, cx: &Cx<App>) -> Leaf {
    if !settings::admin(s) {
        let words = "Only the workspace's owners and admins change what every bot gets.";
        return leaf().child(plain_card(cx).child(note(cx, words)));
    }
    if let Some(leaf) = prompts::of_every(s, cx, "Bot defaults") {
        return leaf;
    }
    let row = entry(cx, prompts::ALL, "Built-in prompts").hint("What fleetd itself tells every bot's agents.");
    let row = match prompts::edits(s, None) {
        0 => row,
        n => row.meta(format!("{n} edited")),
    };
    let skills = entry(cx, "hub.tools", "Skills").hint("How to do a kind of work, for the agents of every bot.");
    let rows: [El; 2] = [
        skills.opens(|s: &mut App| settings::show(s, Page::Skills)).into(),
        row.opens(prompts::open_all).into(),
    ];
    leaf().child(plain_card(cx).child(list("What every bot gets", rows)))
}
