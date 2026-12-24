//! This computer as a machine: what its row says and does, and its join followed to the end.

use link::calls::machines::{HERE, Here, Holds, How, Run};

use super::*;

fn here(holds: Holds, id: &str) -> Heard {
    Heard::Here(Here { own: false, holds, id: id.into() })
}

/// A join with this many steps behind it, of two.
fn run(done: usize, state: How) -> Heard {
    let step = |at: usize| {
        let state = match (at == done, &state) {
            (false, _) if at < done => "done",
            (true, How::Failed) => "failed",
            (true, _) => "running",
            _ => "planned",
        };
        format!(r#"{{"title":"step {at}","state":"{state}"}}"#)
    };
    let json = format!(
        r#"{{"runId":"{HERE}","machineId":"laptop","state":"running","steps":[{},{}],"notes":[],"loggedIn":false,"startedAt":"2026-01-01T00:00:00.000Z"}}"#,
        step(0),
        step(1)
    );
    let run: Run = link::wire::Wire::wire(Json::parse_str(&json).unwrap()).unwrap();
    let message = (state == How::Failed).then(|| "fleetd init --join stopped (exit 3).".into());
    Heard::Run(Run { state, message, ..run })
}

fn choosing(cloud: bool) -> Window {
    let mut w = window(true, cloud);
    w.click("hub.add-machine");
    w
}

/// What the row's button asked for.
fn joins(w: &mut Window) -> Vec<String> {
    let all = w.asked().into_iter();
    all.filter_map(|a| if let Ask::Join(id) = a { Some(id) } else { None }).collect()
}

fn online(w: &mut Window) {
    let more = r#"{"machineId":"laptop","name":"laptop","status":"online","nodeVersion":"0.9.0","lastSeenAt":"2026-01-01T00:00:00.000Z"},{"machineId":"old""#;
    hear(&mut w.rt.state, What::Status, &STATUS.replace(r#"{"machineId":"old""#, more));
    w.frames();
}

#[test]
fn this_computer_joins_and_is_followed_until_it_is_online() {
    for cloud in [false, true] {
        let mut w = choosing(cloud);
        assert!(w.rt.state.screens.machines.shows.contains(&What::Here));
        assert!(w.shown().contains("Looking at this computer…") && !w.there("add.here"));
        w.hears(here(Holds::Nothing, "laptop"));
        assert!(w.shown().contains("laptop: installs fleetd here and joins the workspace."));
        w.asked();
        w.click("add.here");
        assert_eq!(joins(&mut w), ["laptop"]);
        w.hears(run(0, How::Running));
        let words = w.shown();
        assert!(words.contains("laptop, this computer") && words.contains("Adding laptop."), "{words}");
        // It goes on while another page is up, and is back on show with this one.
        w.click("machine.lab");
        w.hears(run(1, How::Running));
        assert!(!w.shown().contains("laptop, this computer"));
        w.click("settings.back");
        assert!(w.shown().contains("Adding laptop."));
        w.hears(run(2, How::Done));
        assert!(w.shown().contains("waiting for it to come online") && w.shown().contains("Wait until laptop is online"));
        online(&mut w);
        assert!(w.shown().contains("laptop is online.") && w.there("add.open"));
        w.click("add.done");
        assert!(!w.shown().contains("laptop, this computer"));
    }
}

#[test]
fn a_join_that_failed_is_tried_again_and_stays_away_once_left() {
    let mut w = choosing(false);
    w.hears(here(Holds::Nothing, "laptop"));
    w.hears(run(0, How::Running));
    w.hears(run(1, How::Failed));
    assert!(w.shown().contains("Couldn't add laptop.") && w.shown().contains("(exit 3)"));
    w.asked();
    w.click("add.retry");
    assert_eq!(joins(&mut w), ["laptop"]);
    w.hears(run(0, How::Running));
    w.hears(run(1, How::Failed));
    w.click("add.back");
    assert!(w.there("add.here"));
    w.click("add.close");
    hear(&mut w.rt.state, What::Runs, r#"{"runs":[]}"#);
    w.frames();
    assert!(!w.there("add.retry") && !w.there("add.close"));
    // Nor does a step take the place of what was opened meanwhile.
    w.click("hub.add-machine");
    w.hears(run(1, How::Running));
    assert!(w.there("add.here"));
}

#[test]
fn a_computer_with_a_part_in_a_workspace_already_says_which() {
    let mut w = choosing(false);
    let machine = |id: &str, of: &str| Holds::Machine { id: id.into(), of: of.into() };
    for (holds, id, says) in [
        (Holds::Workspace, "laptop", "This computer runs a different workspace"),
        (machine("lab", "https://hub.example"), "laptop", "This computer is already part of the workspace as lab."),
        (machine("desk", ""), "laptop", "This computer is already part of another workspace as desk."),
        (machine("desk", "https://x.example"), "laptop", "This computer is already part of another workspace (https://x.example) as desk."),
        (Holds::Nothing, "", "Its name has no letter or number"),
    ] {
        w.hears(here(holds, id));
        assert!(w.shown().contains(says), "{says} in {}", w.shown());
        assert!(!w.there("add.here"));
    }
    w.hears(here(Holds::Nothing, "old"));
    assert!(w.shown().contains("old is a machine of this workspace already: adding it again repairs it."));
}

#[test]
fn the_workspaces_own_computer_is_set_up_by_the_workspace() {
    let mut w = choosing(false);
    let own = Here { own: true, holds: Holds::Workspace, id: "laptop".into() };
    w.hears(Heard::Here(own));
    assert!(w.shown().contains("This computer runs the workspace.") && !w.there("add.here"));
    hear(&mut w.rt.state, What::Hosts, r#"{"hosts":[{"machineId":"home","joined":false,"source":"hub"}]}"#);
    w.frames();
    assert!(w.shown().contains("home, the workspace's own computer."));
    w.asked();
    w.click("add.here");
    assert_eq!(w.acts(), [Act::Add(None)]);
    assert!(w.off("add.here"));
    let why = Trouble { message: "Only admins add machines.".into(), ..Trouble::default() };
    w.hears(Heard::Done(Act::Add(None), Err(why)));
    assert!(w.shown().contains("Only admins add machines.") && !w.off("add.here"));
}

#[test]
fn nothing_joins_while_the_workspace_is_away() {
    let mut w = choosing(false);
    w.hears(here(Holds::Nothing, "laptop"));
    w.hears(run(0, How::Running));
    w.hears(run(0, How::Failed));
    let off = Conn::Offline { hub: "https://hub.example".into(), cloud: false, cause: Default::default(), retry_at: 0 };
    w.rt.state.apply(Event::Conn(off));
    w.frames();
    assert!(w.off("add.retry"));
}
