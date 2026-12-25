//! Move to the cloud: who is offered it, the workspace that is picked, how it goes, and the line over a moved copy.

use link::calls::machines::{Move, Takes, Target};
use link::model::{Bot, BotId};
use link::wire::Time;

use super::*;

const LAB: &str = r#""machines":[{"machineId":"lab","name":"Lab","state":"waiting"}]"#;

fn moves(json: &str) -> Heard {
    let read = link::wire::Wire::wire(Json::parse_str(&format!("{{{json}}}")).unwrap());
    let it: Move = read.unwrap();
    Heard::Move(Box::new(it))
}

fn team(id: &str, takes: Takes) -> Target {
    Target {
        id: id.into(),
        hub: format!("https://{id}.example"),
        name: id.into(),
        address: format!("{id}.example"),
        takes,
        ..Target::default()
    }
}

fn offered(admin: bool, cloud: bool) -> Window {
    let mut w = window(admin, cloud);
    w.rt.state.apply(Event::Cloud { available: true, email: None });
    w.hears(moves(&format!(r#""phase":"idle",{LAB}"#)));
    w
}

/// The sheet, up.
fn sheet() -> Window {
    let mut w = offered(true, false);
    w.click("hub.move.open");
    same(&w.asked()[1..], &[Ask::Near(true), Ask::Targets]);
    assert!(w.shown().contains("Looking for your fleetd cloud workspaces…"));
    w
}

/// The sheet with one that takes it.
fn picking() -> Window {
    let mut w = sheet();
    w.hears(Heard::Targets(vec![team("full", Takes::HasData), team("empty", Takes::Yes)]));
    w
}

/// Everything asked for since last time but what the pages read.
fn sent(w: &Window) -> Vec<Command> {
    w.sent.try_iter().filter(|c| !matches!(c, Command::Ask(_))).collect()
}

/// The same, by their words: neither asks nor commands compare.
fn same<T: std::fmt::Debug>(all: &[T], want: &[T]) {
    assert_eq!(format!("{all:?}"), format!("{want:?}"));
}

fn into(w: &mut Window) -> Vec<String> {
    let all = w.asked().into_iter();
    all.filter_map(|a| if let Ask::MoveInto(to) = a { Some(to) } else { None }).collect()
}

fn with_team(w: &mut Window) {
    with_teams(w, &[("empty", "Acme cloud")]);
}

/// This app has these of the account too, by id and by name.
fn with_teams(w: &mut Window, all: &[(&str, &str)]) {
    let one = |id: &str, name: &str, cloud| {
        let hub = format!("https://{id}.example");
        Workspace { id: id.into(), name: name.into(), hub, cloud, ..Workspace::default() }
    };
    let teams = all.iter().map(|(id, name)| one(id, name, true));
    w.rt.state.apply(Event::Workspaces {
        all: std::iter::once(one("w1", "acme", false)).chain(teams).collect(),
        current: "w1".into(),
        me: Default::default(),
    });
    w.frames();
}

#[test]
fn it_is_offered_on_a_workspace_of_ones_own_to_who_runs_it() {
    assert!(offered(true, false).there("hub.move.open"));
    assert!(!offered(true, true).there("hub.move.open"), "it is in the cloud");
    assert!(!offered(false, false).there("hub.move.open"));
    // An app that can't sign in to fleetd cloud, and a workspace that doesn't serve it.
    let mut w = offered(true, false);
    w.rt.state.apply(Event::Cloud { available: false, email: None });
    w.frames();
    assert!(!w.there("hub.move.open"));
    assert!(!window(true, false).there("hub.move.open"));
}

#[test]
fn whether_it_moved_is_read_wherever_one_is() {
    let mut w = offered(false, false);
    settings::close(&mut w.rt.state);
    w.frames();
    let last = w.asked().into_iter().rev().find_map(|a| if let Ask::Show(all) = a { Some(all) } else { None });
    assert_eq!(last.as_deref(), Some(&[What::Move][..]));
    assert_eq!(w.rt.state.screens.machines.shows, [What::Move]);
    assert!(offered(false, true).rt.state.screens.machines.shows.is_empty(), "the cloud has nothing to move");
}

#[test]
fn one_that_cannot_take_it_says_why_and_the_first_that_can_is_picked() {
    let mut w = sheet();
    let mut full = team("full", Takes::HasData);
    (full.bots, full.people, full.used) = (Some(4), Some(2), Some(Time(0)));
    let mut empty = team("empty", Takes::Yes);
    (empty.bots, empty.people) = (Some(0), Some(1));
    let all = [Takes::Busy, Takes::NotOwner, Takes::SignedOut, Takes::Offline];
    let more = all.into_iter().enumerate().map(|(n, takes)| team(&format!("t{n}"), takes));
    w.hears(Heard::Targets([full, empty].into_iter().chain(more).collect()));
    let words = w.shown();
    for says in [
        "Has bots or data",
        "4 bots · 2 people · Used ",
        "New and empty · Just you",
        "Another move is going in",
        "Only its owner can move into it",
        "Signed out here",
        "Can't reach it now",
        "Made now for this move, named acme",
        "Moves too",
    ] {
        assert!(words.contains(says), "{says} in {words}");
    }
}

#[test]
fn the_arrows_go_over_those_that_can_be_picked() {
    let mut w = picking();
    let on = |w: &Window| w.rt.state.screens.machines.moving.picked();
    assert_eq!(on(&w).as_deref(), Some("empty"));
    assert!(w.off("move.to.full") && !w.off("move.to.empty"));
    w.click("move.to.full");
    assert_eq!(on(&w).as_deref(), Some("empty"));
    w.click("move.new");
    assert_eq!(on(&w), None);
    w.rt.focus_by_role("radio", "A new workspace");
    w.press(Key::Up);
    assert_eq!(on(&w).as_deref(), Some("empty"));
}

#[test]
fn it_goes_into_the_one_picked_once_and_opens_it_at_the_end() {
    let mut w = picking();
    w.click("move.go");
    assert_eq!(into(&mut w), ["https://empty.example"]);
    assert!(w.shown().contains("Starting…") && !w.there("move.go"));
    with_team(&mut w);
    w.hears(moves(&format!(r#""phase":"packing","team":"empty","url":"https://empty.example",{LAB}"#)));
    w.done(Act::MoveInto, None);
    assert!(w.shown().contains("Packing this workspace…") && w.there("move.stop"));
    let says = |w: &mut Window, more: &str, words: &str| {
        w.hears(moves(&format!(r#""team":"empty","url":"https://empty.example",{LAB},{more}"#)));
        assert!(w.shown().contains(words), "{words} in {}", w.shown());
    };
    says(&mut w, r#""phase":"packing","progress":{"step":"rows","done":3,"total":40}"#, "Packing up this workspace… 3 of 40 parts");
    says(&mut w, r#""phase":"packing","progress":{"step":"files","done":1500000,"total":480000000}"#, "Packing files… 1.5 MB of 480 MB");
    says(&mut w, r#""phase":"uploading","bytes":25,"totalBytes":100"#, "Uploading to empty… 25%");
    says(&mut w, r#""phase":"loading","progress":{"step":"staging","done":1,"total":2}"#, "empty is unpacking it… 50%");
    assert!(!w.there("move.stop"), "the cloud takes all of it or nothing");
    says(&mut w, r#""phase":"loading","progress":{"step":"new to us","done":0,"total":0}"#, "empty is loading this workspace…");
    // A machine on its way back is waited for; then the app goes on over there.
    says(&mut w, r#""phase":"done""#, "Moved to empty.");
    assert!(sent(&w).is_empty() && w.there("move.team"));
    w.hears(moves(r#""phase":"done","team":"empty","url":"https://empty.example","machines":[{"machineId":"lab","name":"Lab","state":"joined"}]"#));
    same(&sent(&w), &[Command::Switch("empty".into())]);
    assert!(!w.there("move.team"));
}

#[test]
fn what_was_left_out_is_read_before_the_app_goes_on() {
    let mut w = picking();
    w.click("move.go");
    with_team(&mut w);
    let done = r#""phase":"done","team":"empty","url":"https://empty.example","machines":[],"skipped":["Screen recordings (3 files) stay here."]"#;
    w.hears(moves(done));
    assert!(w.shown().contains("Not moved") && w.shown().contains("Screen recordings (3 files) stay here."));
    assert!(sent(&w).is_empty());
    w.click("move.team");
    same(&sent(&w), &[Command::Switch("empty".into())]);
}

#[test]
fn one_begun_elsewhere_is_followed_but_does_not_take_the_app_along() {
    let mut w = offered(true, false);
    with_team(&mut w);
    w.hears(moves(r#""phase":"uploading","team":"Acme cloud","url":"https://empty.example","machines":[]"#));
    w.asked();
    w.click("hub.move.open");
    same(&w.asked(), &[Ask::Near(true)]); // It goes already: nothing to pick.
    w.hears(moves(r#""phase":"done","team":"Acme cloud","url":"https://empty.example","machines":[]"#));
    assert!(w.shown().contains("Moved to Acme cloud.") && sent(&w).is_empty());
}

#[test]
fn a_sign_in_can_be_stopped_and_leads_to_the_workspaces() {
    let mut w = sheet();
    w.hears(Heard::Targets(Vec::new()));
    assert!(w.shown().contains("Sign in to fleetd cloud to choose"));
    w.click("move.signin");
    same(&sent(&w), &[Command::CloudHere]);
    assert!(w.shown().contains("Continue in your browser…"));
    w.click("move.cancel");
    same(&sent(&w), &[Command::CloudHereCancel]);
    w.hears(Heard::Signed(Err(None)));
    w.click("move.signin");
    w.hears(Heard::Signed(Err(Some(Trouble { message: "The browser didn't open.".into(), ..Trouble::default() }))));
    assert!(w.shown().contains("The browser didn't open."));
    w.click("move.retry");
    // One whose own sign-in ended says that.
    w.hears(Heard::Targets(vec![team("out", Takes::SignedOut)]));
    assert!(w.shown().contains("This app's sign-in to fleetd cloud has ended."));
    w.click("move.signin");
    w.asked();
    w.hears(Heard::Signed(Ok(())));
    same(&w.asked(), &[Ask::Targets]);
    // Closed while the browser has it: that sign-in ends too, and its answer changes nothing.
    w.hears(Heard::Targets(Vec::new()));
    w.click("move.signin");
    sent(&w);
    w.press(Key::Escape);
    same(&sent(&w), &[Command::CloudHereCancel]);
    w.hears(Heard::Signed(Ok(())));
    assert!(w.asked().is_empty() && !w.there("move.cancel"));
}

#[test]
fn a_new_workspace_is_made_once_and_then_moved_into() {
    let mut w = making();
    // Asked of one that answers this app.
    let make = Command::CloudMake { from: "https://full.example".into(), name: "acme".into() };
    same(&sent(&w), &[make]);
    w.hears(Heard::Made(Ok(team("made", Takes::Yes))));
    assert_eq!(into(&mut w), ["https://made.example"]);
}

/// A new one is being made.
fn making() -> Window {
    let mut w = picking();
    w.click("move.new");
    w.click("move.go");
    w
}

#[test]
fn a_making_that_is_refused_moves_nothing() {
    let mut w = making();
    w.asked();
    w.hears(Heard::Made(Err(Trouble { message: "You have three already.".into(), ..Trouble::default() })));
    assert!(w.shown().contains("You have three already.") && into(&mut w).is_empty());
}

#[test]
fn one_made_after_the_sheet_closed_is_not_moved_into() {
    let mut w = making();
    w.press(Key::Escape);
    w.asked();
    w.hears(Heard::Made(Ok(team("made", Takes::Yes))));
    assert!(into(&mut w).is_empty());
}

#[test]
fn a_move_that_failed_is_tried_again_where_it_can_go() {
    let failed = |reason: &str| {
        moves(&format!(
            r#""phase":"failed","team":"empty","url":"https://empty.example","machines":[],"failure":{{"reason":"{reason}","message":"The upload stopped.","fix":"Press Move to start again."}}"#
        ))
    };
    let mut w = picking();
    w.click("move.go");
    w.done(Act::MoveInto, None);
    w.hears(failed("unreachable"));
    assert!(w.shown().contains("The upload stopped.") && w.shown().contains("Press Move to start again."));
    w.asked();
    w.click("move.retry");
    assert_eq!(into(&mut w), ["https://empty.example"]);
    assert!(!w.shown().contains("The upload stopped."), "read already");
    w.done(Act::MoveInto, None);
    w.hears(failed("not_empty"));
    w.asked();
    w.click("move.retry");
    same(&w.asked(), &[Ask::Targets]); // That one can't take it any more.
}

#[test]
fn a_move_the_workspace_never_took_says_why_and_the_choice_is_there_again() {
    let mut w = picking();
    w.click("move.go");
    w.done(Act::MoveInto, Some("Another device is moving it."));
    assert!(w.shown().contains("Another device is moving it."));
    w.asked();
    w.click("move.retry");
    same(&w.asked(), &[Ask::Targets]);
}

#[test]
fn a_stop_that_fails_is_said() {
    let mut w = picking();
    w.click("move.go");
    w.done(Act::MoveInto, None);
    w.hears(moves(r#""phase":"uploading","team":"empty","url":"https://empty.example","machines":[]"#));
    w.asked();
    w.click("move.stop");
    assert_eq!(w.acts(), [Act::MoveStop]);
    assert!(w.off("move.stop") && w.shown().contains("Stopping…"));
    w.done(Act::MoveStop, Some("It is loading already."));
    assert!(w.shown().contains("Not stopped: It is loading already.") && !w.off("move.stop"));
}

#[test]
fn nothing_begins_while_the_workspace_is_away() {
    let mut w = picking();
    let gone = Conn::Offline { hub: "https://hub.example".into(), cloud: false, cause: Default::default(), retry_at: 0 };
    w.rt.state.apply(Event::Conn(gone));
    w.frames();
    assert!(w.off("move.go") && w.there("move.to.empty"));
}

#[test]
fn a_moved_copy_says_which_one_is_live_and_what_undo_and_remove_do() {
    let done = r#""phase":"done","team":"Acme cloud","url":"https://empty.example","machines":[],"skipped":["Screen recordings stay."],"paused":{"team":"Acme cloud"}"#;
    let mut w = offered(true, false);
    settings::close(&mut w.rt.state);
    let id = BotId { machine: "lab".into(), project: "shop".into() };
    w.rt.state.apply(Event::Bots(vec![Bot { id: id.clone(), ..Bot::default() }]));
    w.rt.state.apply(Event::Opened(id));
    w.hears(moves(done));
    let says = "Acme cloud is the live one now. This copy is paused and only keeps Undo and its screen recordings.";
    assert!(w.shown().contains(says), "{}", w.shown());
    let [_, y, _, h] = w.rt.presented("composer").expect("the chat is under the line").0;
    assert!(h > 10.0 && y + h < 820.0, "still in the window: {y} {h}");
    assert!(!w.there("moved.open") && !w.there("moved.remove"), "this app doesn't have the other one");
    with_team(&mut w);
    w.click("moved.open");
    same(&sent(&w), &[Command::Switch("empty".into())]);
    // Nothing happens on the first press of either.
    w.click("moved.remove");
    assert!(w.shown().contains("Undo goes with it") && sent(&w).is_empty());
    w.click("moved.keep");
    w.click("moved.remove");
    w.click("moved.remove.do");
    same(&sent(&w), &[Command::Switch("empty".into()), Command::Remove("w1".into())]);
    w.asked();
    w.click("moved.undo");
    assert!(w.shown().contains("isn't brought back") && w.acts().is_empty());
    w.click("moved.undo.do");
    assert_eq!(w.acts(), [Act::MoveUndo]);
    assert!(w.off("moved.undo"));
    w.done(Act::MoveUndo, Some("The disk is full."));
    assert!(w.shown().contains("Not undone: The disk is full.") && !w.off("moved.undo"));
    w.hears(moves(&format!(r#""phase":"idle",{LAB}"#)));
    assert!(!w.there("banner.moved"));
}

#[test]
fn the_line_is_everyones_and_undo_is_not() {
    let mut w = offered(false, false);
    with_team(&mut w);
    let paused = r#""team":"Acme cloud","url":"https://empty.example","machines":[],"paused":{"team":"Acme cloud"}"#;
    w.hears(moves(&format!(r#""phase":"loading",{paused}"#)));
    assert!(w.shown().contains("Moving this workspace to fleetd cloud (Acme cloud)…") && !w.there("moved.open"));
    w.hears(moves(&format!(r#""phase":"failed",{paused}"#)));
    assert!(w.shown().contains("may not have finished") && w.there("moved.open") && !w.there("moved.undo"));
}

/// Moved into the one at that address, with these in the app: each way there is, and `Remove…`.
fn leads_to_the_live_one(all: &[(&str, &str)], open: &str) {
    let mut w = offered(true, false);
    with_teams(&mut w, all);
    let to = r#""team":"empty","url":"https://empty.example""#;
    w.hears(moves(&format!(r#""phase":"done",{to},"machines":[],"paused":{{"team":"empty"}}"#)));
    w.click("hub.move.open");
    assert!(!w.off("move.team") && w.shown().contains(open), "{open} in {}", w.shown());
    w.click("move.team");
    same(&sent(&w), &[Command::Switch("empty".into())]);
    settings::close(&mut w.rt.state);
    w.frames();
    assert!(w.shown().contains(open), "{open} in {}", w.shown());
    w.click("moved.open");
    same(&sent(&w), &[Command::Switch("empty".into())]);
    w.click("moved.remove");
    w.click("moved.remove.do");
    same(&sent(&w), &[Command::Switch("empty".into()), Command::Remove("w1".into())]);
}

#[test]
fn the_live_one_is_found_when_its_title_is_not_the_name_it_moved_under() {
    leads_to_the_live_one(&[("empty", "Acme Studio")], "Open Acme Studio");
}

#[test]
fn the_live_one_is_found_after_a_rename_when_another_has_its_old_name() {
    leads_to_the_live_one(&[("other", "empty"), ("empty", "Shop")], "Open Shop");
}
