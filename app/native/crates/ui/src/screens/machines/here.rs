//! This computer, the first way in: what it is to the workspace already, else it is made one of its machines from here.

use link::calls::machines::{Act, Ask, From, HERE, Here, Holds, Run, StepState, Step};
use rune::{Cx, El, Tx};

use super::adding::{View, has_hosts};
use super::{act, busy};
use crate::State as App;
use crate::kit::{self, Kind};
use crate::screens::settings::parts::{live, setting};

/// What the button does.
#[derive(Clone)]
enum Way {
    /// The workspace runs on it: it sets up its own.
    Own,
    Join(String),
}

/// What it is, and what can be done about that; none: not known yet.
fn is(s: &App) -> Option<(String, Option<(&'static str, Way)>)> {
    let mine = &s.screens.machines;
    let Here { own, holds, id } = mine.adds.here.as_ref()?;
    let all = &mine.status.last.as_ref()?.machines;
    let known = |id: &str| all.iter().any(|m| m.id == id);
    let label = |joined| if joined { "Repair" } else { "Add this computer" };
    let again = |id: &str| format!("{id} is a machine of this workspace already: adding it again repairs it.");
    if *own {
        let hosts = match has_hosts(s) {
            true => mine.hosts.last.as_deref()?,
            false => &[],
        };
        let Some(host) = hosts.iter().find(|h| h.from == From::Itself) else {
            return Some(("This computer runs the workspace.".into(), None));
        };
        let line = match host.joined {
            true => again(&host.machine),
            false => format!("{}, the workspace's own computer.", host.machine),
        };
        return Some((line, Some((label(host.joined), Way::Own))));
    }
    let line = match holds {
        Holds::Workspace => "This computer runs a different workspace, so it can't join this workspace too.".into(),
        Holds::Machine { id, .. } if known(id) => format!("This computer is already part of the workspace as {id}."),
        Holds::Machine { id, of } if of.is_empty() => format!("This computer is already part of another workspace as {id}."),
        Holds::Machine { id, of } => format!("This computer is already part of another workspace ({of}) as {id}."),
        Holds::Nothing if id.is_empty() => "Its name has no letter or number to call a machine by. Join it with the command for any other machine.".into(),
        Holds::Nothing => {
            let line = match known(id) {
                true => again(id),
                false => format!("{id}: installs fleetd here and joins the workspace."),
            };
            return Some((line, Some((label(known(id)), Way::Join(id.clone())))));
        }
    };
    Some((line, None))
}

pub(super) fn row(s: &App, cx: &Cx<App>) -> El {
    let row = setting(cx, "This computer");
    let (line, way) = is(s).unwrap_or(("Looking at this computer…".into(), None));
    let row = row.line(line);
    let Some((label, way)) = way else { return row.into() };
    let able = live(s) && !busy(s, |a| matches!(a, Act::Add(_)));
    let go = move |s: &mut App, _: &mut Tx| match way.clone() {
        Way::Own => act(s, Act::Add(None)),
        Way::Join(id) => join(s, id),
    };
    row.control(kit::button(cx, "add.here", label, Kind::Secondary, go).disabled(!able)).into()
}

pub(super) fn join(s: &mut App, id: String) {
    s.send(Ask::Join(id).into());
}

/// Its join, at each step. One that just began is what the person asked for here.
pub(super) fn goes(s: &mut App, run: Run) {
    let mine = &mut s.screens.machines;
    let adds = &mut mine.adds;
    let all = adds.runs.get_or_insert_default();
    all.retain(|r| r.id != HERE);
    let begins = run.steps.first().is_some_and(|s| s.state == StepState::Running);
    all.insert(0, run);
    let asked = match &adds.view {
        Some(View::Run(id)) => id == HERE,
        view => *view == Some(View::Choose),
    };
    if begins && asked {
        adds.left.retain(|id| id != HERE);
        adds.goes(Some(View::Run(HERE.into())));
    } else if mine.open.is_none() {
        adds.follow();
    }
}

/// The last step is the workspace's to see.
pub(super) fn waits(run: &Run, online: bool) -> Step {
    let state = match run.steps.iter().all(|s| s.state == StepState::Done) {
        false => StepState::Planned,
        true if online => StepState::Done,
        true => StepState::Running,
    };
    Step { title: format!("wait until {} is online", run.machine), state, command: None, output: None }
}
