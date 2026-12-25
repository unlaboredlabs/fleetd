use super::super::trial::Trial as Desk;
use super::*;

const STATUS: &str = r#"{"machines":[
    {"machineId":"devbox","name":"Devbox","status":"online","nodeVersion":"0.9.4","lastSeenAt":"2026-01-01T00:00:00Z"},
    {"machineId":"hosted","name":"Hosted","status":"odd","nodeVersion":"0.9.4","lastSeenAt":"2026-01-01T00:00:00Z","runner":true}],
    "slots":{"cap":6,"used":1,"queued":0,"perProject":[],"perMachine":[{"machineId":"devbox","auto":6,"cap":4,"maxAgents":4,"running":1,"why":"14 of 16 CPUs"}]}}"#;
const WORKS: &str = r#"{"machineId":"devbox","name":"Devbox","online":true,"roles":["agents","sessions"],"hostsOthers":true,
    "hosts":[{"host":"desktop","ready":false,"off":"missing","detail":"Xvfb isn't installed","fix":"apt install xvfb"}],
    "maxSessions":3,"maxSessionsWhy":"auto: 8 CPUs","sessionsLive":1}"#;

fn going(finished: &str) -> String {
    format!(
        r#"{{"settings":{{"auto":true,"drainMinutes":30}},"run":{{"id":"u1","channel":"stable","to":"0.9.5","startedAt":"2026-01-01T00:00:00Z"{finished},"parts":[
            {{"part":"hub","name":"the hub","from":"0.9.4","state":"downloading"}}]}}}}"#
    )
}

#[test]
fn a_moments_agents_are_one_more_read() {
    let mut t = Desk::<Area>::default();
    t.connected(false);
    t.event(r#"{"type":"task.started"}"#);
    assert!(t.table.calls.is_empty() && t.table.later.is_empty(), "nothing is read that isn't shown");
    t.ask(Ask::Show(vec![What::Status, What::Roles]));
    t.answer("fleetd_status", STATUS);
    let Some(Heard::Status(Ok(it))) = t.table.said.pop() else { panic!() };
    assert_eq!(it.machines[1].status.as_str(), "odd", "a status to come");
    assert_eq!(it.slots.and_then(|s| s.of("devbox").map(|s| s.set)), Some(Some(4)));
    t.answer("machine_roles", &format!(r#"{{"machines":[{WORKS}]}}"#));
    let Some(Heard::Roles(Ok(it))) = t.table.said.pop() else { panic!() };
    assert!(it.machines[0].agents() && it.machines[0].screens() && it.kept.is_none());
    for kind in ["task.started", "thread.completed", "lead.started", "thread.delta"] {
        t.event(&format!(r#"{{"type":"{kind}"}}"#));
    }
    assert_eq!(t.table.later.len(), 1);
    t.back();
    assert_eq!(t.table.calls.len(), 1);
    t.frame(r#"{"t":"live","lanes":[],"slots":{"cap":9}}"#);
    assert!(matches!(t.table.said.pop(), Some(Heard::Slots(s)) if s.cap == 9));
}

#[test]
fn a_change_is_the_workspaces_own_answer() {
    let mut t = Desk::<Area>::default();
    let machine = || String::from("devbox");
    t.ask(Ask::Do(Act::Agents { machine: machine(), most: Some(4) }));
    let input = t.answer("cap_set", r#"{"slots":{"cap":4}}"#);
    assert_eq!(input, r#"{"machine":{"machineId":"devbox","maxAgents":4}}"#);
    assert!(matches!(&t.table.said[..], [Heard::Slots(_), Heard::Done(Act::Agents { .. }, Ok(None))]));
    t.table.said.clear();

    t.ask(Ask::Do(Act::Agents { machine: machine(), most: None }));
    let input = t.refuse("cap_set", CallError::offline());
    assert_eq!(input, r#"{"machine":{"machineId":"devbox","auto":true}}"#);
    assert!(matches!(t.table.said.pop(), Some(Heard::Done(_, Err(_)))));

    t.ask(Ask::Do(Act::Uses { machine: machine(), agents: false, screens: true }));
    let input = t.answer("machine_roles_set", &format!(r#"{{"machine":{WORKS},"next":"Two agents finish first."}}"#));
    assert_eq!(input, r#"{"machineId":"devbox","roles":["sessions"]}"#);
    let how = Ok(Some("Two agents finish first.".into()));
    assert!(matches!(t.table.said.pop(), Some(Heard::Done(_, it)) if it == how));
    assert!(matches!(t.table.said.pop(), Some(Heard::Role(_))));

    t.ask(Ask::Do(Act::Keep(Recordings { days: 30, gb: 2.5 })));
    let input = t.answer("browser_retention_set", r#"{"retention":{"retentionDays":30,"maxGbPerProject":2.5}}"#);
    assert_eq!(input, r#"{"retentionDays":30,"maxGbPerProject":2.5}"#);
}

#[test]
fn an_update_is_followed_to_its_end() {
    let mut t = Desk::<Area>::default();
    t.ask(Ask::Show(vec![What::Update]));
    t.answer("hub_update_status", "{}");
    assert!(t.table.later.is_empty());
    t.ask(Ask::Do(Act::Update { over: false }));
    assert_eq!(t.answer("hub_update", &going("")), "{}");
    t.back();
    t.answer("hub_update_status", &going(""));
    assert_eq!(t.table.later.len(), 1, "read again soon, once");
    t.back();
    // The workspace starts on its new build: nothing answers, and it goes on when it is back.
    t.refuse("hub_update_status", CallError::offline());
    assert!(t.table.later.is_empty());
    t.connected(false);
    t.answer("hub_update_status", &going(r#","finishedAt":"2026-01-01T00:01:00Z""#));
    assert!(t.table.later.is_empty() && t.table.calls.is_empty());
}

#[test]
fn what_a_removal_left_behind_is_said() {
    let mut t = Desk::<Area>::default();
    let act = Act::Remove { machine: "devbox".into(), force: true };
    t.ask(Ask::Do(act.clone()));
    let input = t.answer(
        "machine_remove",
        r#"{"machineId":"devbox","revoked":true,"steps":[{"title":"stop fleetd","state":"done"},{"title":"delete its files","state":"failed"}]}"#,
    );
    assert_eq!(input, r#"{"machineId":"devbox","force":true}"#);
    let left = "delete its files failed: run it on devbox by hand.".to_string();
    assert_eq!(t.table.said.pop(), Some(Heard::Done(act, Ok(Some(left)))));
}

#[test]
fn a_machine_is_added_and_its_steps_come() {
    let mut t = Desk::<Area>::default();
    t.ask(Ask::Show(vec![What::Runs, What::Hosts]));
    t.answer("machine_add_status", r#"{"runs":[]}"#);
    t.answer("machine_hosts", r#"{"hosts":[{"machineId":"builder","host":"builder.example","joined":false,"source":"ssh_config"}]}"#);
    assert!(matches!(t.table.said.pop(), Some(Heard::Hosts(Ok(all))) if all[0].from == From::Config));
    t.ask(Ask::Do(Act::Plan(None)));
    let plan = r#"{"machineId":"devbox","platform":"linux-x64","joined":false,"steps":[{"title":"install fleetd","state":"planned"}],"notes":[]}"#;
    assert_eq!(t.answer("machine_add_plan", plan), r#"{"local":true}"#);
    t.ask(Ask::Do(Act::Add(Some("builder.example".into()))));
    let run = r#"{"runId":"r1","machineId":"builder","state":"running","startedAt":"2026-01-01T00:00:00Z","steps":[],"notes":[]}"#;
    let input = t.answer("machine_add", &format!(r#"{{"run":{run}}}"#));
    assert_eq!(input, r#"{"host":"builder.example"}"#);
    t.answer("machine_add_status", &format!(r#"{{"runs":[{run}]}}"#));
    t.event(r#"{"type":"machine_add.step"}"#);
    assert_eq!(t.table.calls.len(), 1);
}

#[test]
fn a_machine_that_joined_is_no_longer_one_to_add() {
    let hosts = |joined: bool, source: &str| {
        format!(r#"{{"hosts":[{{"machineId":"builder","host":"builder.example","joined":{joined},"source":"{source}"}}]}}"#)
    };
    let step = |state: &str| format!(r#"{{"type":"machine_add.step","data":{{"runId":"r1","machineId":"builder","state":"{state}"}}}}"#);
    let mut t = Desk::<Area>::default();
    t.ask(Ask::Show(vec![What::Hosts]));
    t.answer("machine_hosts", &hosts(false, "ssh_config"));
    t.event(&step("running"));
    assert!(t.table.calls.is_empty(), "not at each step");
    t.event(r#"{"type":"machine.online","machineId":"builder"}"#);
    t.answer("machine_hosts", &hosts(true, "set_up"));
    assert!(matches!(t.table.said.pop(), Some(Heard::Hosts(Ok(all))) if all[0].joined && all[0].from == From::SetUp));
    // One that was online all along: only the run's end says so.
    t.event(&step("done"));
    t.answer("machine_hosts", &hosts(true, "set_up"));
}

const KEY: &str = "sk-made-up-0123456789";

#[test]
fn a_providers_key_leaves_only_sealed() {
    let mut t = Desk::<Area>::default();
    let ask = |key: &str| Ask::Connect {
        to: crate::b64::standard(&[9; 32]),
        provider: "acme".into(),
        key: Secret::new(key),
    };
    assert!(!format!("{:?}", ask(KEY)).contains(KEY));
    t.ask(ask(" "));
    assert!(t.table.calls.is_empty());
    assert!(matches!(t.table.said.pop(), Some(Heard::Done(Act::Connect(_), Err(_)))));
    t.ask(ask(KEY));
    let boxes = r#"{"boxPubKey":"a","placing":true,"providers":[]}"#;
    let input = t.answer("sandbox_connect", boxes);
    assert!(input.starts_with(r#"{"provider":"acme","sealed":""#) && !input.contains(KEY));
    assert!(t.table.kept.is_empty() && !format!("{:?}", t.table.said).contains(KEY));
}

#[test]
fn a_sign_in_starts_and_ends_with_its_code() {
    let mut t = Desk::<Area>::default();
    let ask = |code: Option<&str>| Ask::SignIn {
        machine: "devbox".into(),
        by: By::Google,
        code: code.map(Secret::new),
    };
    t.ask(ask(None));
    let input = t.answer(
        "machine_antigravity_login",
        r#"{"machineId":"devbox","message":"Sign in.","loginUrl":"file:///etc/passwd"}"#,
    );
    assert_eq!(input, r#"{"machineId":"devbox"}"#);
    let said = |t: &Desk<Area>| match &t.table.said[0] {
        Heard::SignIn(it) => it.clone(),
        other => panic!("{other:?}"),
    };
    assert!(said(&t).url.is_none(), "only a page is opened");
    t.table.said.clear();
    let ends = ask(Some(" c0de#1 "));
    assert!(!format!("{ends:?}").contains("c0de"));
    t.ask(ends);
    let input = t.answer(
        "machine_antigravity_login",
        r#"{"machineId":"devbox","message":"Signed in.","signedIn":"Google AI Pro"}"#,
    );
    assert_eq!(input, r#"{"machineId":"devbox","code":"c0de#1"}"#);
    assert_eq!(said(&t).done.as_deref(), Some("Google AI Pro"));
    assert!(!format!("{:?}", t.table.said).contains("c0de"));
}

#[test]
fn a_macs_code_is_asked_after_while_it_shows() {
    let mut t = Desk::<Area>::default();
    t.ask(Ask::Show(vec![What::Code, What::Status]));
    assert_eq!(t.table.calls.len(), 1, "no code yet");
    t.ask(Ask::Do(Act::Code { at: None }));
    t.answer(
        "mac_code_create",
        r#"{"code":"123456","machineId":"mac","expiresAt":"2026-01-01T00:10:00Z"}"#,
    );
    assert!(!format!("{:?}", t.table.said).contains("123456"));
    assert_eq!(t.answer("mac_code_status", r#"{"state":"used"}"#), r#"{"code":"123456"}"#);
    assert_eq!(t.table.said.pop(), Some(Heard::CodeIs(Some(CodeState::Used))));
    t.back();
    assert_eq!(t.table.calls.len(), 2);
    t.event(r#"{"type":"machine.online","machineId":"mac"}"#);
    assert_eq!(t.table.said.pop(), Some(Heard::Back("mac".into())));
    t.answer("mac_code_status", "{}");
    while !t.table.later.is_empty() {
        t.back();
    }
    t.answer("mac_code_status", r#"{"state":"closed"}"#);
    assert!(t.table.later.is_empty(), "nothing more can come of it");
    t.ask(Ask::Show(Vec::new()));
    t.table.calls.clear();
    while !t.table.later.is_empty() {
        t.back();
    }
    assert!(t.table.calls.is_empty());

    t.ask(Ask::Do(Act::Line { machine: "mac".into(), again: true, mac: true }));
    let line = r#"{"line":"curl made-up | sh","code":"c","hubUrl":"https://devbox.example","expiresAt":"2026-01-01T00:10:00Z"}"#;
    assert_eq!(t.answer("machine_join", line), r#"{"machineId":"mac","rejoin":true,"mac":true}"#);
    assert!(matches!(&t.table.said[..], [.., Heard::Line(it), _] if it.line.0.starts_with("curl")));
    assert!(!format!("{:?}", t.table.said).contains("curl"));
}

#[test]
fn a_replaced_codes_answer_says_nothing_of_the_new_one() {
    let mut t = Desk::<Area>::default();
    let code = |digits: &str| format!(r#"{{"code":"{digits}","machineId":"mac","expiresAt":"2026-01-01T00:10:00Z"}}"#);
    t.ask(Ask::Show(vec![What::Code]));
    for digits in ["123456", "654321"] {
        t.ask(Ask::Do(Act::Code { at: None }));
        t.answer("mac_code_create", &code(digits));
    }
    t.table.said.clear();
    assert_eq!(t.answer("mac_code_status", r#"{"state":"revoked"}"#), r#"{"code":"123456"}"#);
    assert!(t.table.said.is_empty() && t.table.later.is_empty(), "{:?}", t.table.said);
    assert_eq!(t.answer("mac_code_status", r#"{"state":"open"}"#), r#"{"code":"654321"}"#);
    assert_eq!(t.table.said, [Heard::CodeIs(Some(CodeState::Open))]);
    t.back();
    assert_eq!(t.table.calls.len(), 1, "and it is asked after again");
}

#[test]
fn a_machine_that_started_again_without_being_missed_is_back() {
    let mut t = Desk::<Area>::default();
    let live = |at: &str| format!(r#"{{"t":"live","lanes":[],"machines":[{{"machineId":"devbox","linkedSince":"{at}"}},{{"machineId":"lab"}}]}}"#);
    t.frame(&live("2026-01-01T00:00:00Z"));
    t.ask(Ask::Show(vec![What::Status]));
    t.frame(&live("2026-01-01T00:00:00Z"));
    assert!(t.table.said.is_empty(), "as it was");
    t.frame(&live("2026-01-01T00:05:00Z"));
    assert_eq!(t.table.said, [Heard::Back("devbox".into())]);
}

fn moves(phase: &str, more: &str) -> String {
    format!(r#"{{"move":{{"phase":"{phase}","machines":[]{more}}}}}"#)
}

#[test]
fn a_move_is_read_each_second_in_its_sheet_and_seldom_while_there_is_none() {
    let mut t = Desk::<Area>::default();
    let waits = |t: &Desk<Area>| t.table.later.last().unwrap().0.as_secs();
    t.ask(Ask::Show(vec![What::Move]));
    t.answer("hub_move_status", &moves("idle", ""));
    assert_eq!(waits(&t), 300);
    t.ask(Ask::Show(vec![What::Status, What::Move]));
    t.ask(Ask::Near(true));
    t.answer("hub_move_status", &moves("idle", ""));
    assert_eq!(waits(&t), 1);
    t.ask(Ask::Near(false));
    t.answer("hub_move_status", &moves("uploading", r#","bytes":5,"totalBytes":10"#));
    assert_eq!(waits(&t), 30);
}

fn hands(t: &mut Desk<Area>, input: &str) {
    t.table.later.push((Duration::ZERO, Tag::Hand(Ok(Secret::new(input)))));
    t.back();
}

#[test]
fn the_key_goes_from_its_reading_into_the_one_call_and_nowhere_else() {
    let mut t = Desk::<Area>::default();
    hands(&mut t, r#"{"key":"made-up"}"#);
    let input = t.answer("hub_move_start", &moves("packing", r#","team":"Acme""#));
    assert_eq!(input, r#"{"key":"made-up"}"#);
    let said = format!("{:?}{:?}", t.table.said, t.table.kept);
    assert!(said.contains("Packing") && !said.contains("made-up"), "{said}");
    assert!(!format!("{:?}", Ask::MoveInto("https://acme.fleetd.dev".into())).contains("made-up"));

    // Refused, it is the person's to press again.
    hands(&mut t, "{}");
    t.refuse("hub_move_start", CallError::offline());
    t.connected(false);
    t.connected(true);
    assert!(t.table.calls.iter().all(|c| c.0 != "hub_move_start"));
}

#[test]
fn an_agents_macs_own_checks_come_with_the_feed() {
    let mut t = Desk::<Area>::default();
    let live = r#"{"t":"live","lanes":[],"machines":[{"machineId":"devbox","load":{"cpus":8}},{"machineId":"mini","load":{"mac":{"checks":[
        {"id":"xcode","state":"warn","message":"Its license isn't accepted.","fix":"Accept it","command":"sudo xcodebuild -license"}]}}}]}"#;
    t.frame(live);
    assert!(t.table.said.is_empty(), "nothing is told that isn't shown");
    t.ask(Ask::Show(vec![What::Status]));
    t.frame(live);
    t.frame(live);
    let [Heard::Macs(macs)] = &t.table.said[..] else { panic!("once: {:?}", t.table.said) };
    let [(machine, checks)] = &macs[..] else { panic!("{macs:?}") };
    let it = &checks[0];
    assert_eq!((&**machine, &*it.id, &it.status), ("mini", "mini/mac_xcode", &Level::Warn));
    assert_eq!(it.fix.as_ref().and_then(|f| f.command.as_deref()), Some("sudo xcodebuild -license"));
}
