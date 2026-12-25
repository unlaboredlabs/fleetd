//! Adding a machine: the ways in, what stands in for an answer that is late, and how a run is followed and left.

use super::*;
use link::json::Json;

const FOUND: &str = r#"{"hosts":[{"machineId":"lab","joined":true,"source":"hub"},
{"machineId":"old","host":"old.lan","joined":true,"source":"set_up"},
{"machineId":"nas","host":"nas.lan","joined":false,"source":"ssh_config"}]}"#;

fn step(title: &str, state: &str, more: &str) -> String {
    format!(r#"{{"title":"{title}","state":"{state}"{more}}}"#)
}

fn runs(id: &str, state: &str, more: &str) -> String {
    let steps = [
        step("install fleetd", "done", r#","output":"0.9.0","command":"curl made-up""#),
        step("join the workspace", state, r#","command":"fleetd join made-up","output":"no room\nleft""#),
    ];
    let steps = steps.join(",");
    format!(
        r#"{{"runs":[{{"runId":"{id}","machineId":"nas","host":"nas.lan","state":"{state}","steps":[{steps}],"notes":[],"loggedIn":true,"startedAt":"2026-01-01T00:00:00.000Z"{more}}}]}}"#
    )
}

fn plan(json: &str) -> Heard {
    let got = Json::parse_str(json).unwrap();
    Heard::Plan(link::wire::Wire::wire(got).expect("a plan"))
}

const PLAN: &str = r#"{"machineId":"nas","host":"nas.lan","platform":"Linux x86_64","joined":false,
"steps":[{"title":"install fleetd","state":"planned","command":"curl made-up"}],"notes":["Claude Code isn't there: it is installed too."]}"#;

/// The list with the ways in open, among the machines the workspace reaches.
fn among() -> Window {
    let mut w = window(true, false);
    w.click("hub.add-machine");
    assert!(w.off("hub.add-machine"), "it is open");
    hear(&mut w.rt.state, What::Hosts, FOUND);
    w.click("add.hosts");
    w.asked();
    w
}

fn nas() -> Option<String> {
    Some("nas.lan".into())
}

#[test]
fn a_machine_is_planned_then_added_and_followed_until_it_is_online() {
    let mut w = among();
    let words = w.shown();
    assert!(words.contains("nas.lan · ~/.ssh/config") && words.contains("old.lan · set up from this workspace · a machine already"));
    w.click("add.plan.nas");
    assert_eq!(w.acts(), [Act::Plan(nas())]);
    assert!(w.shown().contains("Reading nas over SSH") && w.off("add.go"));
    // Of a machine that was looked at before.
    w.hears(plan(&PLAN.replace("nas", "old")));
    assert!(w.off("add.go"));
    w.hears(plan(PLAN));
    w.done(Act::Plan(nas()), None);
    let words = w.shown();
    assert!(words.contains("Linux x86_64 · nas.lan · ~/.ssh/config. Nothing has changed on it yet."), "{words}");
    assert!(words.contains("Install fleetd") && !words.contains("curl made-up"));
    w.click("add.commands");
    assert!(w.shown().contains("curl made-up"));

    w.click("add.go");
    assert_eq!(w.acts(), [Act::Add(nas())]);
    assert!(w.off("add.go"));
    let Some(Heard::Runs(mut all)) = told(What::Runs, Ok(Json::parse_str(&runs("r1", "running", "")).unwrap())) else { panic!() };
    w.hears(Heard::Run(all.remove(0)));
    w.done(Act::Add(nas()), None);
    assert!(w.shown().contains("Adding nas. You can leave this page"));
    assert!(!w.there("add.back"), "it goes on by itself");
    hear(&mut w.rt.state, What::Runs, &runs("r1", "done", ""));
    w.frames();
    assert!(w.shown().contains("waiting for it to come online") && !w.there("add.open"));
    let joined = STATUS.replace(r#"{"machineId":"old""#, r#"{"machineId":"nas","name":"nas","status":"online","nodeVersion":"0.9.0","lastSeenAt":"2026-01-01T00:00:00.000Z"},{"machineId":"old""#);
    hear(&mut w.rt.state, What::Status, &joined);
    w.frames();
    assert!(w.shown().contains("nas is online."));
    w.click("add.open");
    assert!(w.there("settings.back") && !w.there("add.done"));
}

#[test]
fn a_run_that_starts_late_leaves_another_machines_plan_open() {
    let mut w = among();
    w.click("add.plan.nas");
    w.hears(plan(PLAN));
    let Some(Heard::Runs(mut all)) = told(What::Runs, Ok(Json::parse_str(&runs("r1", "running", "").replace("nas", "old")).unwrap())) else { panic!() };
    w.hears(Heard::Run(all.remove(0)));
    assert!(w.there("add.go") && !w.shown().contains("Adding old"));
}

#[test]
fn a_run_that_goes_on_shows_by_itself_and_one_that_failed_until_it_is_left() {
    let mut w = window(true, false);
    hear(&mut w.rt.state, What::Runs, &runs("r1", "running", ""));
    w.frames();
    assert!(w.shown().contains("Adding nas."));
    let more = r#","message":"no room left on the disk:","fix":"Make room, then run `fleetd up`""#;
    hear(&mut w.rt.state, What::Runs, &runs("r1", "failed", more));
    w.frames();
    let words = w.shown();
    for says in ["Couldn't add nas.", "No room left on the disk", "fleetd join made-up", "no room\\nleft"] {
        assert!(words.contains(says), "{says} in {words}");
    }
    assert!(!words.contains("curl made-up"), "only the failed one's command");
    w.click("add.retry");
    assert_eq!(w.acts(), [Act::Add(nas())]);
    w.done(Act::Add(nas()), Some("Another is on its way."));
    assert!(w.shown().contains("Another is on its way."));
    w.click("add.back");
    assert!(!w.there("add.retry"));
    hear(&mut w.rt.state, What::Runs, &runs("r1", "failed", more));
    w.frames();
    assert!(!w.there("add.retry"), "it was left");
    hear(&mut w.rt.state, What::Runs, &runs("r2", "failed", more));
    w.frames();
    assert!(w.there("add.retry"), "another one");
}

#[test]
fn a_machine_that_ssh_cant_reach_says_what_to_run_and_where() {
    let mut w = among();
    w.click("add.plan.nas");
    w.acts();
    w.done(Act::Plan(nas()), Some("ssh nas.lan failed (exit 255): Permission denied (publickey)."));
    let words = w.shown();
    assert!(words.contains("Run on lab:") && words.contains("ssh-copy-id nas.lan"), "{words}");
    w.click("add.again");
    assert_eq!(w.acts(), [Act::Plan(nas())]);
    assert!(!w.shown().contains("ssh-copy-id"));
    // One step back at a time.
    w.click("add.back");
    assert!(w.there("add.plan.nas"));
    w.click("add.back");
    assert!(w.there("add.hosts"));
    w.click("add.close");
    assert!(!w.there("add.hosts") && !w.off("hub.add-machine"));
}

#[test]
fn a_machine_the_workspace_reaches_is_repaired_from_its_page() {
    let mut w = window(true, false);
    hear(&mut w.rt.state, What::Hosts, FOUND);
    w.click("machine.lab");
    assert!(!w.there("machine.repair"), "it is online");
    w.click("settings.back");
    w.click("machine.old");
    w.asked();
    w.click("machine.repair");
    assert_eq!(w.acts(), [Act::Plan(Some("old.lan".into()))]);
    assert!(w.shown().contains("Repair old") && w.off("machine.repair"));
    w.click("add.back");
    assert!(!w.there("add.back") && !w.off("machine.repair"));
}
