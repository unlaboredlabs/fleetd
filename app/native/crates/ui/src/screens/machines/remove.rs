//! Taking a machine out of the workspace: what that undoes is said first.

use link::calls::machines::{Act, From};
use rune::{Cx, El};

use super::{act, busy, shut};
use crate::State as App;
use crate::kit::{self, Dialog, Kind, Toast};
use crate::screens::settings::cloud;
use crate::screens::settings::parts::{Tone, live, notice, said};

fn removes(a: &Act) -> bool {
    matches!(a, Act::Remove { .. })
}

/// What becomes of it, before it is done.
fn undoes(s: &App, id: &str, name: &str) -> String {
    if cloud(s) {
        return format!(
            "fleetd cuts off {name}'s access and forgets it. Leads running there carry on on another machine or fleetd's computers with their chats, memory and orders; their folders stay on {name}. It joined on its own, so stop fleetd on it by hand."
        );
    }
    let hosts = s.screens.machines.hosts.last.as_deref().unwrap_or_default();
    let ours = |from: &From| matches!(from, From::SetUp | From::Itself);
    if hosts.iter().any(|h| h.machine == id && ours(&h.from)) {
        return format!(
            "The workspace stops and uninstalls fleetd on {name}, then cuts off its access. Its agents stop, and leads running there carry on on another machine with their chats, memory, skills, files and orders; its repos and working copies stay on it."
        );
    }
    format!(
        "The workspace cuts off {name}'s access and forgets it. Leads running there carry on on another machine with their chats, memory, skills, files and orders. It joined on its own, so stop fleetd on it by hand."
    )
}

pub(super) fn dialog(s: &App, cx: &Cx<App>) -> Option<El> {
    let mine = &s.screens.machines;
    let (id, name) = mine.open.as_ref()?;
    let going = busy(s, removes);
    let why = mine.failed.iter().find(|(a, _)| removes(a));
    // It is being set up right now: the workspace says what taking it out anyway does.
    let force = why.is_some_and(|(a, why)| why.code == "invalid" && !matches!(a, Act::Remove { force: true, .. }));
    let words = why.map(|(_, why)| {
        let words = if force { why.message.clone() } else { format!("Not removed: {}", said(why)) };
        notice(cx, Tone::Danger, words, None)
    });
    let close = |s: &mut App| {
        if !busy(s, removes) {
            s.screens.machines.removing = false;
            s.screens.machines.failed.retain(|(a, _)| !removes(a));
        }
    };
    let label = match (going, force) {
        (true, _) => "Removing…".into(),
        (_, true) => "Remove anyway".into(),
        _ => format!("Remove {name}"),
    };
    let machine = id.clone();
    let press = move |s: &mut App| act(s, Act::Remove { machine: machine.clone(), force });
    let press = kit::button(cx, "machine.remove.do", label, Kind::Danger, press).busy(going);
    let foot = vec![
        kit::button(cx, "machine.remove.cancel", "Cancel", Kind::Quiet, close).disabled(going).build(),
        press.disabled(going || !live(s)).build(),
    ];
    let about = Dialog {
        title: format!("Remove {name}?"),
        words: Some(undoes(s, id, name)),
        body: words.into_iter().collect(),
        foot,
        width: 460.0,
    };
    Some(kit::dialog(cx, "machine.remove", about, close))
}

/// It is out. `left`: what couldn't be undone on the machine itself.
pub(super) fn done(s: &mut App, machine: &str, left: Option<String>) {
    let mine = &mut s.screens.machines;
    let name = match &mine.open {
        Some((id, name)) if id == machine => name.clone(),
        _ => machine.into(),
    };
    if mine.on() == Some(machine) {
        mine.removing = false;
        mine.removed = true;
        if mine.computer(machine).is_none() {
            shut(s);
        }
    }
    let title = format!("Removed {name}");
    s.toast = Some(match left {
        Some(left) => Toast::new(title, left),
        None => Toast::new(title, "It can't connect to the workspace any more.").good(),
    });
}
