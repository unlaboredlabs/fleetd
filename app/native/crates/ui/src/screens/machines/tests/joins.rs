//! A machine that joins by itself: its command, its code, and what is kept of either.

use super::*;
use link::calls::machines::{Code, CodeState, Line};
use link::wire::{Time, Wire};
use std::time::{SystemTime, UNIX_EPOCH};

const MIN: i64 = 60_000;

fn soon(minutes: i64) -> Time {
    Time(SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64 + minutes * MIN)
}

fn line(machine: &str, minutes: i64, at: &str) -> Heard {
    let json = format!(
        r#"{{"line":"curl made-up | CODE=s3cret sh","code":"s3cret","machineId":"{machine}","expiresAt":"2026-01-01T00:00:00Z","hubUrl":"{at}","gitIdentity":"Ada <ada@example.com>"}}"#
    );
    let it = Line::wire(Json::parse_str(&json).unwrap()).expect("a line");
    Heard::Line(Line { until: soon(minutes), ..it })
}

fn code(minutes: i64) -> Heard {
    let json = r#"{"code":"123456","machineId":"mac","expiresAt":"2026-01-01T00:00:00Z","hubUrl":"https://hub.example"}"#;
    let it = Code::wire(Json::parse_str(json).unwrap()).expect("a code");
    Heard::Code(Code { until: soon(minutes), ..it })
}

fn makes(machine: &str, again: bool, mac: bool) -> Act {
    Act::Line { machine: machine.into(), again, mac }
}

fn ways() -> Window {
    let mut w = window(true, false);
    w.click("hub.add-machine");
    w.asked();
    w
}

fn comes(w: &mut Window, id: &str) {
    let more = format!(
        r#"{{"machines":[{{"machineId":"{id}","name":"{id}","status":"online","nodeVersion":"0.9.0","lastSeenAt":"2026-01-01T00:00:00.000Z"}},"#
    );
    hear(&mut w.rt.state, What::Status, &STATUS.replacen(r#"{"machines":["#, &more, 1));
    w.frames();
}

#[test]
fn any_other_machine_joins_with_one_command() {
    let mut w = ways();
    w.click("add.line");
    w.click("add.make");
    assert!(w.shown().contains("Give it a name"));
    w.click("add.name");
    w.types("My Laptop");
    assert!(w.shown().contains("Lower-case letters, digits and dashes, up to 32."));
    for _ in 0..9 {
        w.press(Key::Backspace);
    }
    w.types("lab");
    assert!(w.shown().contains("lab is a machine already: Repair it from the list."));
    w.click("add.make");
    assert_eq!(w.acts(), []);
    w.click("add.name");
    w.types("top");
    w.press(Key::Enter);
    let act = makes("labtop", false, false);
    assert_eq!(w.acts(), std::slice::from_ref(&act));
    assert!(w.off("add.name") && w.off("add.make"));
    w.hears(line("labtop", 10, "http://127.0.0.1:4680"));
    w.done(act, None);
    let words = w.shown();
    for says in ["CODE=s3cret", "The code works once, until", "It joins as labtop, committing as Ada", "Waiting for labtop…", "which no other machine can reach"] {
        assert!(words.contains(says), "{says} in {words}");
    }
    assert!(w.off("add.name") && !w.there("add.make"));
    comes(&mut w, "labtop");
    assert!(w.shown().contains("labtop joined.") && !w.there("add.offer"));
    w.click("add.open");
    assert!(w.shown().contains("Roles & capacity"));
    w.click("settings.back");
    assert!(!w.shown().contains("s3cret"));
}

#[test]
fn a_command_that_ran_out_is_made_anew_and_a_late_one_is_nobodys() {
    let mut w = ways();
    w.click("add.line");
    w.click("add.name");
    w.types("nas");
    w.click("add.make");
    w.hears(line("nas", -1, "https://hub.example"));
    w.done(makes("nas", false, false), None);
    assert!(w.shown().contains("The code expired before the command ran.") && !w.shown().contains("no other machine"));
    w.acts();
    w.click("add.make");
    assert_eq!(w.acts(), [makes("nas", false, false)]);
    w.click("add.back");
    w.hears(line("nas", 10, "https://hub.example"));
    w.click("add.line");
    assert!(!w.shown().contains("s3cret"), "it was for the card that is gone");
    w.done(makes("nas", false, false), Some("Not now."));
    assert!(w.shown().contains("Not now."));
}

#[test]
fn one_that_ssh_doesnt_reach_is_repaired_by_a_command() {
    let mut w = at("rack");
    w.click("machine.repair");
    let act = makes("rack", true, false);
    assert_eq!(w.acts(), std::slice::from_ref(&act));
    assert!(w.shown().contains("Repair Rack") && w.shown().contains("Making the command…") && !w.there("add.name"));
    w.hears(line("rack", 10, "https://hub.example"));
    w.done(act, None);
    assert!(w.shown().contains("rack is online with its old setup."));
    w.hears(Heard::Back("lab".into()));
    assert!(!w.shown().contains("rack joined."));
    w.hears(Heard::Back("rack".into()));
    assert!(w.shown().contains("rack joined."));
    w.click("add.done");
    assert!(!w.shown().contains("s3cret"));
}

const GUIDE: &str = r#"{"steps":[{"id":"mac","title":"A Mac","status":"optional","parts":[
{"title":"Xcode, once","note":"In Terminal.","values":[{"label":"In Terminal","value":"brew made-up","command":true}],"links":[]},
{"title":"Join the Mac","values":[],"links":[]},
{"title":"Allow remote control","values":[],"links":[]},
{"title":"A Mac that runs fleetd already","values":[],"links":[]}]}]}"#;

#[test]
fn a_mac_joins_with_six_digits_or_in_its_terminal() {
    let mut w = ways();
    w.click("add.mac");
    let act = Act::Code { at: Some("https://hub.example".into()) };
    let asked = w.asked();
    assert!(asked.iter().any(|a| matches!(a, Ask::Do(it) if *it == act)));
    assert!(asked.iter().any(|a| matches!(a, Ask::Show(what) if what.contains(&What::Code))));
    assert!(w.shown().contains("Making a code…"));
    w.hears(code(10));
    w.done(act.clone(), None);
    let words = w.shown();
    assert!(words.contains("123 456") && words.contains("Waiting for the Mac…") && !w.there("add.code.new"));
    w.hears(Heard::CodeIs(Some(CodeState::Used)));
    assert!(w.shown().contains("is joining as mac") && w.there("add.code.new"));
    w.hears(Heard::CodeIs(Some(CodeState::Closed)));
    assert!(w.shown().contains("Ten wrong codes") && !w.shown().contains("123 456"));
    w.click("add.code.new");
    assert_eq!(w.acts(), std::slice::from_ref(&act));
    w.hears(code(-16));
    w.done(act, None);
    assert!(w.shown().contains("This code expired"));
    w.hears(Heard::CodeIs(Some(CodeState::Used)));
    assert!(w.shown().contains("took the code but mac never joined"));

    hear(&mut w.rt.state, What::Setup, GUIDE);
    w.click("add.terminal");
    let words = w.shown();
    assert!(words.contains("Xcode, once") && words.contains("brew made-up") && !words.contains("Allow remote control"));
    w.click("add.make");
    let act = makes("mac", false, true);
    assert_eq!(w.acts(), std::slice::from_ref(&act));
    w.hears(line("mac", 10, "https://hub.example"));
    w.done(act, None);
    let words = w.shown();
    assert!(words.contains("Allow remote control") && !words.contains("Join the Mac"));
    assert!(!words.contains("A Mac that runs fleetd already"), "it replaces none");
    comes(&mut w, "mac");
    assert!(w.shown().contains("Open Mac setup"));
}

#[test]
fn the_agents_mac_is_repaired_as_one() {
    let mut w = window(true, false);
    hear(&mut w.rt.state, What::Status, &STATUS.replace(r#""name":"Mini","status":"online""#, r#""name":"Mini","status":"offline""#));
    w.frames();
    w.click("machine.mini");
    w.asked();
    w.click("machine.repair");
    let asked = w.asked();
    let mac = makes("mini", true, true);
    assert!(asked.iter().any(|a| matches!(a, Ask::Do(it) if *it == mac)));
    assert!(asked.iter().any(|a| matches!(a, Ask::Show(what) if what.contains(&What::Setup))), "its guide");
    w.hears(line("mini", 10, "https://hub.example"));
    comes(&mut w, "mini");
    assert!(w.shown().contains("mini joined.") && !w.there("add.open"), "its page is this one");
}

#[test]
fn a_joined_machine_is_offered_the_agents_that_run_on_fleetds_computers() {
    let mut w = window(true, true);
    let boxes = |linux: &str| {
        format!(r#"{{"boxPubKey":"hlLeW6mod+bgBTbWuOfMEw==","provided":true,"placing":true,"linux":"{linux}","providers":[{{"provider":"acme","connected":true,"limit":10}}]}}"#)
    };
    hear(&mut w.rt.state, What::Boxes, &boxes("acme"));
    w.click("hub.add-machine");
    assert!(w.shown().contains("Another machine") && !w.there("add.hosts"));
    w.click("add.line");
    w.click("add.name");
    w.types("nas");
    w.press(Key::Enter);
    w.hears(line("nas", 10, "https://hub.example"));
    w.done(makes("nas", false, false), None);
    comes(&mut w, "nas");
    w.asked();
    w.click("add.offer");
    let act = Act::Where("ours_first".into());
    assert_eq!(w.acts(), std::slice::from_ref(&act));
    w.done(act.clone(), Some("Not now."));
    assert!(w.shown().contains("Not changed: Not now."));
    w.click("add.offer");
    hear(&mut w.rt.state, What::Boxes, &boxes("ours_first"));
    w.done(act, None);
    assert!(w.shown().contains("Agents run on nas first now, then on fleetd's computers."));
}

#[test]
fn a_command_or_a_code_is_in_no_log() {
    for it in [line("nas", 1, "https://hub.example"), code(1)] {
        let said = format!("{it:?}");
        assert!(!said.contains("s3cret") && !said.contains("123456"), "{said}");
    }
}
