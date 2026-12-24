//! What every bot gets: its skills, and what fleetd itself tells its agents.

use link::calls::bots::Read;
use rune::{Cx, col};

use super::super::automations::skills;
use super::super::settings::parts::{Leaf, entry, leaf, list, note, plain_card};
use super::super::settings;
use super::prompts;
use crate::State as App;

pub(super) fn reads(s: &App, out: &mut Vec<Read>) {
    // A member's page has nothing to read.
    if settings::admin(s) {
        prompts::reads(s, None, out);
    }
}

pub(super) fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    if !settings::admin(s) {
        let words = "Only the workspace's owners and admins change what every bot gets.";
        return leaf().child(plain_card(cx).child(note(cx, words)));
    }
    if let Some(leaf) = skills::opened(s, cx) {
        return leaf;
    }
    if let Some(leaf) = prompts::of_every(s, cx, "Bot defaults") {
        return leaf;
    }
    let row = entry(cx, prompts::ALL, "Built-in prompts").hint("What fleetd itself tells every bot's agents.");
    let row = match prompts::edits(s, None) {
        0 => row,
        n => row.meta(format!("{n} edited")),
    };
    // The search knows the skills of every bot by a name of their own.
    let skills = col().w_full().key("hub.tools").children(skills::every_bot(s, cx));
    let rows = [row.opens(prompts::open_all).into()];
    leaf().child(skills).child(plain_card(cx).child(list("What else every bot gets", rows)))
}
