//! What the Machines pages show and ask for, and what a refusal leaves.

use std::sync::mpsc::{Receiver, channel};

use link::PROTOCOL;
use link::calls;
use link::calls::admin::Once;
use link::calls::machines::{By, SignIn, told};
use link::calls::settings::{About, Heard as Said};
use link::json::Json;
use link::model::{Command, Conn, Event, Workspace};
use rune::{Env, Key, KeyEvent, Runtime};

use super::*;

const STATUS: &str = r#"{"machines":[
{"machineId":"lab","name":"Lab","status":"online","nodeVersion":"0.9.0","lastSeenAt":"2026-01-01T00:00:00.000Z"},
{"machineId":"rack","name":"Rack","status":"degraded","degradedReason":"the disk is full. Fix: make room.","nodeVersion":"0.9.0","lastSeenAt":"2026-01-01T00:00:00.000Z"},
{"machineId":"mini","name":"Mini","status":"online","agentsMac":true,"nodeVersion":"0.9.0","lastSeenAt":"2026-01-01T00:00:00.000Z"},
{"machineId":"old","name":"Old","status":"offline","nodeVersion":"0.8.0","lastSeenAt":"2026-01-01T00:00:00.000Z"}],
"slots":{"cap":20,"used":4,"queued":0,"perProject":[],"perMachine":[
{"machineId":"lab","auto":14,"cap":6,"maxAgents":6,"running":4,"why":"14 of 16 CPUs"},
{"machineId":"rack","auto":4,"cap":4,"running":0,"why":"4 CPUs"}],"hosted":[{"provider":"acme","limit":10,"running":2}]}}"#;
const ROLES: &str = r#"{"machines":[
{"machineId":"lab","name":"Lab","online":true,"hostsOthers":true,"roles":["agents","sessions"],"maxSessions":8,"maxSessionsWhy":"auto","sessionsLive":2,"antigravityLogin":true,"hosts":[{"host":"browser","ready":true,"detail":"Chrome","idleMinutes":30}]},
{"machineId":"mini","name":"Mini","online":true,"hostsOthers":true,"roles":["sessions"],"maxSessions":1,"maxSessionsWhy":"auto","sessionsLive":0,"mac":{"on":true},"sims":{"max":4},"hosts":[],
"phone":{"on":false,"line":[],"checks":[]}}],
"retention":{"retentionDays":30,"maxGbPerProject":20}}"#;
const CHECKS: &str = r#"{"checkedAt":"2026-01-01T00:00:00.000Z","checks":[
{"id":"lab/claude_login","scope":"machine","machineId":"lab","status":"fail","message":"Lab: Claude isn't logged in.","fix":{"kind":"manual","on":"machine","label":"Log in"}},
{"id":"mini/mac_xcode","scope":"machine","machineId":"mini","status":"ok","message":"Fine."}]}"#;
const HOSTS: &str = r#"{"hosts":[{"machineId":"lab","joined":true,"source":"set_up"}]}"#;
const BOXES: &str = r#"{"boxPubKey":"hlLeW6mod+bgBTbWuOfMEw==","placing":true,"linux":"ours_first","providers":[{"provider":"acme","connected":false,"limit":0}]}"#;
const UPDATE: &str = r#"{"ready":"0.9.1","settings":{"auto":false,"drainMinutes":60,"speed":"steady"}}"#;

mod adding;
mod here;
mod joins;
mod moving;

struct Window {
    /// Boxed: a few of them in one test are more than its thread's stack holds.
    rt: Box<Runtime<App>>,
    sent: Receiver<Command>,
    at: f64,
}

fn hear(s: &mut App, what: What, json: &str) {
    let got = told(what, Json::parse_str(json).ok_or_else(Trouble::default));
    s.apply(Event::Heard(calls::Heard::Machines(got.expect("read"))));
}

/// The page as an admin sees it, or a member; in the cloud, or on a workspace of one's own.
fn window(admin: bool, cloud: bool) -> Window {
    let (link, sent) = channel();
    let mut s = App { link: Some(link), ..App::default() };
    s.apply(Event::Conn(Conn::Live { hub: "https://hub.example".into(), protocol: PROTOCOL }));
    s.apply(Event::Workspaces {
        all: vec![Workspace { id: "w1".into(), name: "acme".into(), ..Workspace::default() }],
        current: "w1".into(),
        me: Default::default(),
    });
    let without = match cloud {
        true => ["sandboxes", "doctor_list", "machine_hosts", "hub_update_status"].map(Into::into).to_vec(),
        false => Vec::new(),
    };
    settings::heard(&mut s, Said::About(About { version: "0.9.0".into(), admin, without }));
    hear(&mut s, What::Status, STATUS);
    hear(&mut s, What::Roles, ROLES);
    if !cloud {
        hear(&mut s, What::Checks, CHECKS);
        hear(&mut s, What::Hosts, HOSTS);
        hear(&mut s, What::Boxes, BOXES);
        hear(&mut s, What::Update, UPDATE);
    }
    let rt = Runtime::new(s, crate::view, (1180.0, 820.0), Env::new(false, 1.0));
    let mut w = Window { rt: Box::new(rt), sent, at: 0.0 };
    settings::show(&mut w.rt.state, Page::Machines);
    w.frames();
    w
}

fn at(machine: &str) -> Window {
    let mut w = window(true, false);
    w.click(&format!("machine.{machine}"));
    w.asked();
    w
}

impl Window {
    fn frames(&mut self) {
        self.rt.invalidate();
        for _ in 0..5 {
            self.at += 0.1;
            let now = self.at;
            self.rt.update_if(|s, tx| crate::poll(s, now, tx));
            self.rt.frame(now);
        }
    }
    fn there(&self, key: &str) -> bool {
        self.rt.presented(key).is_some()
    }
    /// Down the page to it first, as a person does.
    fn click(&mut self, key: &str) {
        for _ in 0..30 {
            let place = self.rt.presented(key);
            let [x, y, w, h] = place.unwrap_or_else(|| panic!("no {key}")).0;
            let (x, y) = (x + w / 2.0, y + h / 2.0);
            if y < 760.0 {
                self.rt.pointer_down(x, y);
                self.rt.pointer_up(x, y);
                self.frames();
                return;
            }
            self.rt.wheel(700.0, 400.0, -100.0);
            self.frames();
        }
        panic!("{key} is never on show");
    }
    fn types(&mut self, words: &str) {
        self.rt.paste(words);
        self.frames();
    }
    fn press(&mut self, key: Key) {
        self.rt.key(KeyEvent { key, mods: Default::default() });
        self.frames();
    }
    fn focus(&mut self, key: &str) {
        self.rt.update_if(|_, tx| {
            tx.focus(key, true);
            true
        });
        self.frames();
    }
    fn menu(&self) -> Vec<String> {
        let all = self.rt.elements().into_iter();
        let line = |e: &rune::ElementInfo| e.role.starts_with("menuitem") && !e.exiting;
        all.filter(line).filter_map(|e| e.label).collect()
    }
    fn shown(&self) -> String {
        let words = |e: rune::ElementInfo| format!("{:?} {:?}\n", e.accessible_name, e.text);
        self.rt.elements().into_iter().map(words).collect()
    }
    fn off(&self, key: &str) -> bool {
        let all = self.rt.elements();
        let one = all.iter().find(|e| e.key.as_deref() == Some(key));
        one.unwrap_or_else(|| panic!("no {key}")).disabled
    }
    fn asked(&mut self) -> Vec<Ask> {
        let all = self.sent.try_iter();
        all.filter_map(|c| match c {
            Command::Ask(calls::Ask::Machines(ask)) => Some(ask),
            _ => None,
        })
        .collect()
    }
    /// The changes asked for since last time.
    fn acts(&mut self) -> Vec<Act> {
        let acts = self.asked().into_iter().filter_map(|a| match a {
            Ask::Do(act) => Some(act),
            _ => None,
        });
        acts.collect()
    }
    fn hears(&mut self, it: Heard) {
        heard(&mut self.rt.state, it);
        self.frames();
    }
    fn done(&mut self, act: Act, why: Option<&str>) {
        let how = match why {
            None => Ok(None),
            Some(why) => Err(Trouble { message: why.into(), ..Trouble::default() }),
        };
        self.hears(Heard::Done(act, how));
    }
    fn waits(&mut self, seconds: f64) {
        self.at += seconds;
        self.frames();
    }
}

fn agents(most: Option<u64>) -> Act {
    Act::Agents { machine: "lab".into(), most }
}

#[test]
fn a_member_has_no_machines_page() {
    for cloud in [true, false] {
        let mut w = window(false, cloud);
        assert_eq!(w.rt.state.screens.settings.page, Page::General);
        assert!(!w.there("page.Machines"));
        let read = |a: &Ask| !matches!(a, Ask::Show(all) if all.iter().all(|w| *w == What::Move));
        assert!(!w.asked().iter().any(read), "nothing of its pages is read for them");
    }
}

#[test]
fn the_list_says_how_each_stands_and_reads_only_what_the_workspace_has() {
    let mut w = window(true, false);
    let words = w.shown();
    for says in ["The disk is full", "Claude isn't logged in", "Agents' Mac", "Offline since", "Update available"] {
        assert!(words.contains(says), "{says} in {words}");
    }
    // Machines being added are followed wherever they can be, and whether it moved.
    let of = |w: &mut Window| match &w.asked()[..] {
        [Ask::Show(what)] => what.iter().copied().filter(|w| !matches!(w, What::Runs | What::Move)).collect::<Vec<_>>(),
        other => panic!("{other:?}"),
    };
    let all = [What::Status, What::Roles, What::Checks, What::Hosts, What::Setup, What::Boxes, What::Update];
    assert_eq!(of(&mut w), all);
    let mut w = window(true, true);
    assert_eq!(of(&mut w), [What::Status, What::Roles, What::Boxes]);
    assert!(w.shown().contains("4 agents · 2 screens"), "no checks there, so no sign-in to say");
    assert!(!w.there("updates.status") && !w.shown().contains("Where the workspace listens"), "fleetd runs those itself");
}

#[test]
fn a_workspace_without_a_machine_offers_to_add_one() {
    let mut w = window(true, false);
    hear(&mut w.rt.state, What::Status, r#"{"machines":[]}"#);
    w.frames();
    assert!(w.shown().contains("No machines yet"));
    let all = w.rt.elements();
    let adds = all.iter().filter(|e| e.key.as_deref() == Some("hub.add-machine"));
    assert_eq!(adds.count(), 1, "in the empty list, not twice");
}

#[test]
fn a_page_opens_and_goes_back_by_the_keys() {
    let mut w = window(true, false);
    w.click("machine.rack");
    assert!(w.shown().contains("Roles & capacity"));
    w.click("settings.back");
    assert!(w.there("machine.rack"));
}

#[test]
fn the_most_agents_of_all_bots_is_a_whole_number() {
    let mut w = window(true, false);
    assert!(w.off("hub.cap.save"), "as it is set");
    w.click("hub.cap");
    for _ in 0..4 {
        w.press(Key::Backspace);
    }
    w.types("0");
    assert!(w.off("hub.cap.save") && w.shown().contains("Type a whole number from 1 to 1000."));
    w.types("12");
    w.click("hub.cap.save");
    assert_eq!(w.acts(), [Act::Cap(12)]);
    w.done(Act::Cap(12), Some("Not now."));
    assert!(w.shown().contains("Not changed. Not now."));
    assert!(!w.off("hub.cap.save"), "what was typed stays, to be tried again");
}

/// Fixed: with no machine, a bot's number went only as far as fleetd's computers fit.
#[test]
fn with_no_machine_a_bot_may_go_as_far_as_with_one() {
    let mut w = window(true, true);
    let mut says = |slots: &str| {
        let status = format!(r#"{{"machines":[],"slots":{{"used":0,"queued":0,{slots}}}}}"#);
        hear(&mut w.rt.state, What::Status, &status);
        w.frames();
        w.shown()
    };
    assert!(says(r#""cap":10,"perMachine":[]"#).contains("goes up to 64"));
    assert!(says(r#""cap":100,"perMachine":[]"#).contains("goes up to 100"));
    assert!(says(r#""cap":10,"fleetCap":30,"perMachine":[]"#).contains("at most 30 agents."));
    assert!(says(r#""cap":10"#).contains("goes up to 10"), "a hub that knows no machine's own number");
}

#[test]
fn agents_at_once_by_the_keys_is_one_change_that_can_be_undone() {
    let mut w = at("lab");
    w.focus("agents.slide");
    w.press(Key::Left);
    w.press(Key::Left);
    assert_eq!(w.acts(), [], "while the keys go on");
    w.waits(1.0);
    assert_eq!(w.acts(), [agents(Some(4))]);
    let mut slots = w.rt.state.screens.machines.slots().unwrap().clone();
    let seat = &mut slots.machines.as_mut().unwrap()[0];
    (seat.set, seat.cap) = (Some(4), 4);
    w.hears(Heard::Slots(slots));
    w.done(agents(Some(4)), None);
    w.click("agents.undo");
    assert_eq!(w.acts(), [agents(Some(6))]);
    w.done(agents(Some(6)), Some("The workspace is busy."));
    assert!(w.shown().contains("The workspace is busy."));
    w.click("agents.auto");
    assert_eq!(w.acts(), [agents(None)], "back to what fits");
}

#[test]
fn leaving_the_page_makes_the_change_the_keys_chose() {
    let mut w = at("lab");
    w.focus("agents.slide");
    w.press(Key::Right);
    w.click("settings.back");
    assert_eq!(w.acts(), [agents(Some(7))]);
}

#[test]
fn what_a_machine_is_for() {
    let mut w = at("lab");
    w.click("machine.for.Screens");
    let act = Act::Uses { machine: "lab".into(), agents: false, screens: true };
    assert!(w.acts().contains(&act));
    w.done(act, Some("Its agents still run."));
    assert!(w.shown().contains("Not changed: Its agents still run."));
}

#[test]
fn a_mac_for_agents_has_its_own_switch_and_phone() {
    let mut w = at("mini");
    assert!(!w.there("agents.slide") && !w.there("machine.for.Agents"), "it runs none itself");
    w.click("mac.agents.switch");
    assert_eq!(w.acts(), [Act::Mac { machine: "mini".into(), on: false }]);
    w.click("phone.agents.switch");
    assert_eq!(w.acts(), [Act::Phone { machine: "mini".into(), on: true }]);
}

#[test]
fn a_macs_setup_shows_its_own_checks_where_the_workspace_runs_none() {
    let mut w = window(true, true);
    w.click("machine.mini");
    assert!(w.shown().contains("Waiting for this Mac's first checks"));
    let fix = link::calls::machines::Fix { label: "Accept it".into(), command: Some("sudo xcodebuild -license".into()), on: None };
    let check = Check {
        id: "mini/mac_xcode".into(),
        on: link::calls::machines::On::Machine,
        machine: Some("mini".into()),
        status: link::calls::machines::Level::Warn,
        message: "Its license isn't accepted.".into(),
        fix: Some(fix),
    };
    w.hears(Heard::Macs(vec![("mini".into(), vec![check])]));
    assert!(w.there("mac.xcode.copy") && !w.shown().contains("Waiting for this Mac's first checks"));
}

#[test]
fn the_live_feed_is_on_while_a_page_of_machines_is() {
    let mut w = window(true, false);
    let feeds = |w: &mut Window| {
        let of = |c| match c {
            Command::Ask(calls::Ask::Agents(agents::Ask::Feed(on))) => Some(on),
            _ => None,
        };
        w.sent.try_iter().filter_map(of).collect::<Vec<_>>()
    };
    assert_eq!(feeds(&mut w), [true], "with no bot's chat behind it");
    w.click("machine.rack");
    assert!(feeds(&mut w).is_empty());
    settings::show(&mut w.rt.state, Page::General);
    w.frames();
    assert_eq!(feeds(&mut w), [false]);
}

#[test]
fn a_page_whose_checks_are_missing_has_them_made_once() {
    let mut w = window(true, false);
    w.asked();
    w.click("machine.rack");
    assert_eq!(w.acts(), [Act::Check]);
    w.done(Act::Check, None);
    w.waits(5.0);
    assert_eq!(w.acts(), []);
    assert_eq!(at("lab").acts(), [], "its checks are known");
}

#[test]
fn a_sign_ins_code_goes_back_sealed_and_isnt_kept() {
    let mut w = at("lab");
    w.click("sign.claude");
    let starts = w.asked();
    assert!(matches!(&starts[..], [Ask::SignIn { by: By::Claude, code: None, .. }]), "{starts:?}");
    let act = |ends| Act::SignIn { machine: "lab".into(), by: By::Claude, ends };
    let url = Some(Once("https://login.example/start".into()));
    let page = SignIn { machine: "lab".into(), by: By::Claude, url, done: None, message: String::new() };
    w.hears(Heard::SignIn(page));
    w.done(act(false), None);
    assert!(w.off("sign.claude.send"), "nothing typed yet");
    w.click("sign.claude.code");
    w.types("made-up-code");
    w.click("sign.claude.send");
    let asked = w.asked();
    assert!(matches!(&asked[..], [Ask::SignIn { code: Some(_), .. }]));
    assert!(!format!("{asked:?}").contains("made-up"), "{asked:?}");
    assert_eq!(w.rt.state.screens.machines.busy, [act(true)]);
    assert!(!w.shown().contains("made-up"));
    w.done(act(true), Some("That code is spent."));
    assert!(w.shown().contains("That code is spent.") && w.there("sign.claude"), "it starts again");
}

#[test]
fn a_sign_in_that_fails_on_another_machine_leaves_this_ones_alone() {
    let mut w = at("lab");
    w.click("sign.claude");
    let act = |machine: &str| Act::SignIn { machine: machine.into(), by: By::Claude, ends: false };
    let url = Some(Once("https://login.example/start".into()));
    w.hears(Heard::SignIn(SignIn { machine: "lab".into(), by: By::Claude, url, done: None, message: String::new() }));
    w.done(act("lab"), None);
    w.click("sign.claude.code");
    w.types("made-up-code");
    w.done(act("old"), Some("That code is spent."));
    assert!(!w.off("sign.claude.send"), "what is typed is still there to send");
}

#[test]
fn a_change_on_another_machine_neither_disables_nor_errors_this_ones_idle_row() {
    let mut w = at("mini");
    let sign = Act::SignIn { machine: "mini".into(), by: By::Google, ends: false };
    let agents = Act::Agents { machine: "mini".into(), most: Some(2) };
    w.rt.state.screens.machines.busy = vec![sign.clone(), agents.clone()];
    w.click("settings.back");
    w.click("machine.lab");
    assert!(!w.off("sign.google") && !w.off("agents.auto"), "mini's are on their way, not lab's");
    w.done(sign, Some("Mini didn't sign in."));
    w.done(agents, Some("Mini keeps its number."));
    let shown = w.shown();
    assert!(!shown.contains("Mini didn't sign in.") && !shown.contains("Mini keeps its number."), "{shown}");
}

#[test]
fn a_providers_key_is_dots_and_goes_sealed() {
    let mut w = window(true, false);
    w.asked();
    w.click("connect.acme");
    w.types("made-up-key");
    let shows = w.shown();
    assert!(!shows.contains("made-up"), "{}", shows.lines().filter(|l| l.contains("made")).collect::<String>());
    assert_eq!(w.rt.state.screens.machines.connects.typed(), "made-up-key".len());
    w.click("provider.connect");
    let asked = w.asked();
    assert!(matches!(&asked[..], [Ask::Connect { provider, .. }] if provider == "acme"), "{asked:?}");
    assert!(!format!("{asked:?}").contains("made-up"));
    w.done(Act::Connect("acme".into()), Some("The key doesn't work."));
    assert!(w.shown().contains("The key doesn't work.") && w.there("provider.key"));
    w.click("provider.cancel");
    assert!(!w.rt.state.screens.machines.connects.asks("acme") && w.there("connect.acme"));
}

#[test]
fn taking_one_out_says_what_it_undoes_and_asks_again_when_it_must() {
    let mut w = at("lab");
    w.click("machine.remove.ask");
    assert!(w.shown().contains("stops and uninstalls fleetd on Lab"), "it was set up from here");
    w.click("machine.remove.do");
    let act = |force| Act::Remove { machine: "lab".into(), force };
    assert_eq!(w.acts(), [act(false)]);
    let why = Trouble { code: "invalid".into(), message: "It is being set up.".into(), ..Trouble::default() };
    w.hears(Heard::Done(act(false), Err(why)));
    assert!(w.shown().contains("It is being set up."));
    w.click("machine.remove.do");
    assert_eq!(w.acts(), [act(true)]);
    w.hears(Heard::Done(act(true), Ok(Some("Stop fleetd there by hand.".into()))));
    assert!(w.shown().contains("Stop fleetd there by hand."));
    let left = STATUS.replace(r#""machineId":"lab","name":"Lab""#, r#""machineId":"new","name":"New""#);
    hear(&mut w.rt.state, What::Status, &left);
    w.frames();
    assert!(w.there("machine.new") && !w.there("machine.lab"), "back on the list");
}

#[test]
fn updates_have_one_button_and_their_switches() {
    let mut w = window(true, false);
    w.asked();
    w.click("updates.act");
    assert_eq!(w.acts(), [Act::Update { over: false }]);
    w.click("hub.auto_update.switch");
    assert_eq!(w.acts(), [Act::Auto(true)]);
    w.done(Act::Auto(true), Some("Not now."));
    assert!(w.shown().contains("Automatic updates didn't change"));
}

#[test]
fn how_long_recordings_are_kept_is_picked_from_a_list() {
    let mut w = window(true, false);
    w.asked();
    w.click("recordings.days");
    let menu = w.menu();
    assert_eq!(menu[0..3], ["7 days", "14 days", "30 days"]);
    w.click("menu-0");
    let kept = link::calls::machines::Recordings { days: 7, gb: 20.0 };
    assert_eq!(w.acts(), [Act::Keep(kept)]);
}

#[test]
fn another_workspace_starts_afresh() {
    let mut w = at("lab");
    crate::screens::moved(&mut w.rt.state);
    let mine = &w.rt.state.screens.machines;
    assert!(mine.open.is_none() && mine.status.last.is_none() && mine.busy.is_empty());
}
