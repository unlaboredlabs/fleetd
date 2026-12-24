use super::super::trial::Trial;
use super::*;

fn a() -> BotId {
    BotId { machine: "devbox".into(), project: "a".into() }
}

const FLEET: &str = r#"{"cursor":1,"attention":[{"type":"x"}],"machines":[],"projects":[
    {"machineId":"devbox","projectId":"a","title":"Shop","workspaceRoot":"/srv/shop","lastActivityAt":"2026-12-01T00:00:00Z","threads":{}}]}"#;
const OF: &str = r#"{"settings":{"title":"Shop","workspaceRoot":"/srv/shop","setup":{},"env":[{"name":"KEY","value":"made-up"}],"machineId":"devbox","projectId":"a"}}"#;

fn memory(text: &str) -> String {
    let mut quoted = String::new();
    crate::json::quote(&mut quoted, text);
    let user = r#"{"scope":"user","cap":9,"chars":0,"text":"","notes":[]}"#;
    format!(r#"{{"user":{user},"files":[{{"scope":"project","cap":99,"chars":1,"notes":[],"text":{quoted}}}]}}"#)
}

fn did(t: &mut Trial<Area>) -> Vec<Result<Done, Trouble>> {
    let said = std::mem::take(&mut t.table.said);
    said.into_iter()
        .filter_map(|h| match h {
            Heard::Did(_, done) => Some(done),
            Heard::Got(..) => None,
        })
        .collect()
}

#[test]
fn what_comes_on_show_is_read_and_read_again_when_it_changed() {
    let mut t = Trial::<Area>::default();
    t.event(r#"{"type":"project.settings"}"#);
    assert!(t.table.calls.is_empty(), "nothing is read that isn't shown");
    t.ask(Ask::Show(vec![Read::Settings(a()), Read::Approvals(a())]));
    let input = t.answer("project_settings_get", OF);
    assert_eq!(input, r#"{"machineId":"devbox","projectId":"a","machine":false}"#);
    t.answer("project_approvals", r#"{"approvals":{"mode":"yolo"},"log":[]}"#);
    assert_eq!(t.table.said.len(), 2);
    t.event(r#"{"type":"project.settings","machineId":"devbox","projectId":"b"}"#);
    assert!(t.table.calls.is_empty(), "another bot's");
    t.event(r#"{"type":"project.settings","machineId":"devbox","projectId":"a"}"#);
    assert_eq!(t.table.calls.len(), 2);
    t.connected(false);
    assert_eq!(t.table.calls.len(), 4, "the link is new, so is every read");
}

#[test]
fn the_last_content_is_there_without_the_link_and_no_variable_is_kept() {
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Show(vec![Read::Fleet, Read::Settings(a()), Read::Purchases(a())]));
    t.answer("fleetd_status", FLEET);
    t.answer("project_settings_get", OF);
    t.answer("project_purchases", r#"{"card":{"ref":"made-up"},"purchases":[]}"#);
    let kept = std::mem::take(&mut t.table.kept);
    let all = format!("{kept:?}");
    assert_eq!(kept.len(), 2);
    assert!(!all.contains("made-up") && !all.contains("attention"), "{all}");

    let mut t = Trial::<Area>::default();
    t.table.kept = kept;
    t.ask(Ask::Show(vec![Read::Fleet, Read::Settings(a())]));
    let [Heard::Got(_, Ok(fleet)), Heard::Got(_, Ok(of))] = &t.table.said[..] else { panic!() };
    assert!(matches!(&**fleet, Got::Fleet(f) if f.bots[0].title == "Shop"));
    assert!(matches!(&**of, Got::Settings(_)));
    t.refuse("fleetd_status", CallError::offline());
    assert!(matches!(t.table.said.last(), Some(Heard::Got(Read::Fleet, Err(why))) if why.code == "offline"));
}

#[test]
fn a_change_is_told_once_it_was_read_again() {
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Show(vec![Read::Fleet, Read::Settings(a()), Read::Computer(a(), None)]));
    t.answer("fleetd_status", FLEET);
    t.answer("project_settings_get", OF);
    t.answer("project_settings_get", OF);
    t.table.said.clear();
    t.ask(Ask::Do(Act::Set(a(), Set::Simple(true))));
    let input = t.answer("project_settings_set", r#"{"settings":{}}"#);
    assert_eq!(input, r#"{"machineId":"devbox","projectId":"a","simpleMode":true}"#);
    assert!(t.table.said.is_empty());
    // The event it made asks for one more, and the page waits for that.
    t.event(r#"{"type":"project.settings","machineId":"devbox","projectId":"a"}"#);
    t.answer("project_settings_get", OF);
    t.answer("project_settings_get", OF);
    t.answer("fleetd_status", FLEET);
    assert_eq!(did(&mut t), []);
    t.answer("fleetd_status", FLEET);
    t.answer("project_settings_get", OF);
    assert_eq!(did(&mut t), [Ok(Done::Done)]);

    t.ask(Ask::Do(Act::Approvals(a(), Asks::Ask)));
    t.refuse("project_approvals_set", CallError::offline());
    assert!(matches!(&did(&mut t)[..], [Err(_)]), "a failure waits for nothing");
}

#[test]
fn leaving_a_page_tells_what_waited_for_it() {
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Show(vec![Read::Approvals(a())]));
    t.ask(Ask::Do(Act::Approvals(a(), Asks::Checker)));
    t.answer("project_approvals_set", "{}");
    assert_eq!(did(&mut t), []);
    t.ask(Ask::Show(Vec::new()));
    assert_eq!(did(&mut t), [Ok(Done::Done)]);
}

#[test]
fn memory_changes_one_after_another_from_what_is_there_now() {
    let mut t = Trial::<Area>::default();
    let file = File { bot: Some(a()), topic: None };
    let line = |raw: &str, text: Option<&str>| {
        let change = Change::Line { at: 0, raw: raw.into(), text: text.map(Into::into) };
        Ask::Do(Act::Memory(file.clone(), change))
    };
    t.ask(line("- one", Some("first")));
    t.ask(line("- two", None));
    assert_eq!(t.table.calls.len(), 1);
    t.answer("memory_get", &memory("- new\n- one\n- two\n"));
    let input = t.answer("memory_set", "{}");
    assert_eq!(input, r#"{"projectRef":{"machineId":"devbox","projectId":"a"},"scope":"project","text":"- new\n- first\n- two\n"}"#);
    t.answer("memory_get", &memory("- new\n- first\n"));
    assert!(t.table.calls.is_empty());
    let done = did(&mut t);
    assert_eq!(done[0], Ok(Done::Done));
    assert!(done[1].as_ref().is_err_and(|e| e.code == "changed" && e.message.starts_with("MEMORY.md changed")));
}

#[test]
fn a_whole_file_never_drops_what_the_lead_added_meanwhile() {
    let mut t = Trial::<Area>::default();
    let whole = |from: &str| {
        let change = Change::Whole { from: from.into(), text: "- mine\n".into() };
        Ask::Do(Act::Memory(File { bot: Some(a()), topic: None }, change))
    };
    t.ask(whole("- one\n"));
    t.answer("memory_get", &memory("- one\n- the lead's\n"));
    assert!(matches!(&did(&mut t)[..], [Err(e)] if e.code == "changed"));
    t.ask(whole("- one\n- the lead's\n"));
    t.answer("memory_get", &memory("- one\n- the lead's\n"));
    assert!(t.answer("memory_set", "{}").contains(r#""text":"- mine\n""#));
    t.ask(whole("anything"));
    t.answer("memory_get", &memory("- mine\n"));
    assert!(t.table.calls.is_empty(), "it reads so already");
}

#[test]
fn a_topic_that_is_gone_comes_back_whole_and_a_persons_own_is_theirs() {
    let mut t = Trial::<Area>::default();
    let topic = |bot| File { bot, topic: Some("deploys".into()) };
    let change = Change::Whole { from: String::new(), text: "- one\n".into() };
    t.ask(Ask::Do(Act::Memory(topic(Some(a())), change)));
    t.answer("memory_get", &memory("- other\n"));
    assert!(t.answer("memory_set", "{}").contains(r#""topic":"deploys""#));

    let change = Change::Line { at: 0, raw: "- one".into(), text: Some("two".into()) };
    t.ask(Ask::Do(Act::Memory(topic(None), change)));
    let own = r#"{"user":{"scope":"user","cap":9,"chars":0,"text":"- one\n","notes":[]},
        "userFiles":[{"scope":"user","topic":"deploys","cap":9,"chars":0,"text":"- zero\n- one\n","notes":[]}]}"#;
    t.answer("memory_get", own);
    let input = t.answer("memory_set", "{}");
    assert_eq!(input, r#"{"scope":"user","topic":"deploys","text":"- zero\n- two\n"}"#);
}

#[test]
fn keeping_all_stops_at_the_first_that_fails() {
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Do(Act::Held(a(), vec!["m1".into(), "m2".into(), "m3".into()], true)));
    t.answer("memory_hold_answer", "{}");
    let input = t.refuse("memory_hold_answer", CallError::offline());
    assert!(input.contains(r#""messageId":"m2","keep":true"#));
    assert!(t.table.calls.is_empty());
    assert!(matches!(&did(&mut t)[..], [Err(_)]));
}

#[test]
fn a_repository_that_is_there_already_is_a_question() {
    let mut t = Trial::<Area>::default();
    let new = |there| NewRepo { from: "acme/web".into(), name: None, there };
    t.ask(Ask::Do(Act::AddRepo(a(), new(None))));
    let there = CallError {
        code: "conflict".into(),
        message: "This machine has acme/web already at /home/ada/web.".into(),
        fix: None,
        reason: Some("same_repo_there".into()),
    };
    t.refuse("project_repo_add", there);
    assert_eq!(did(&mut t), [Ok(Done::There("/home/ada/web".into()))]);
    t.ask(Ask::Do(Act::AddRepo(a(), new(Some(There::Copy)))));
    let input = t.answer("project_repo_add", r#"{"path":"/home/ada/web-2","addId":"x"}"#);
    assert!(input.ends_with(r#""url":"acme/web","copy":true}"#));
}

#[test]
fn an_import_with_no_bot_to_run_in_says_so() {
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Do(Act::Import("I live in Lisbon".into())));
    let none = CallError {
        code: "conflict".into(),
        message: "no live project".into(),
        fix: None,
        reason: Some("no_project".into()),
    };
    t.refuse("memory_import", none);
    assert_eq!(did(&mut t), [Ok(Done::NoBot)]);
}

#[test]
fn a_picture_goes_in_pieces_and_then_becomes_the_bots() {
    let dir = std::env::temp_dir().join(format!("bot-picture-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("cat.png");
    std::fs::write(&path, vec![7; LAST + FIRST + 1]).unwrap();
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Do(Act::Picture(a(), Some(Photo { path, x: 1, y: 2, size: 30 }))));
    t.back();
    let first = t.answer("attachment_part", r#"{"uploadId":"u1","bytes":65535}"#);
    assert!(!first.contains("offset") && !first.contains("uploadId"));
    let second = t.answer("attachment_part", r#"{"uploadId":"u1","bytes":1}"#);
    assert!(second.ends_with(r#""uploadId":"u1","offset":65535}"#));
    let last = t.answer("attachment_put", r#"{"attachmentId":"f1","bytes":1,"sha256":"x"}"#);
    assert!(last.ends_with(r#""uploadId":"u1","name":"cat.png","mime":"image/png"}"#));
    let set = t.answer("project_avatar_set", "{}");
    assert!(set.ends_with(r#""attachmentId":"f1","crop":{"x":1,"y":2,"size":30}}"#));
    assert_eq!(did(&mut t), [Ok(Done::Done)]);
    std::fs::remove_dir_all(dir).unwrap();

    t.ask(Ask::Do(Act::Picture(a(), Some(Photo { path: "/nowhere/cat.png".into(), x: 0, y: 0, size: 1 }))));
    t.back();
    assert!(matches!(&did(&mut t)[..], [Err(e)] if e.message.starts_with("cat.png couldn't be read")));
}

#[test]
fn agents_coming_and_going_are_one_read_in_a_while() {
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Show(vec![Read::Fleet]));
    t.answer("fleetd_status", FLEET);
    for _ in 0..9 {
        t.event(r#"{"type":"task.started"}"#);
    }
    assert!(t.table.calls.is_empty() && t.table.later.len() == 1);
    t.back();
    assert_eq!(t.table.calls.len(), 1);
}

#[test]
fn what_each_change_asks_the_hub() {
    let ask = |act: Act| request(&act).1;
    let of = r#"{"project":{"projectRef":{"machineId":"devbox","projectId":"a"},"#;
    assert_eq!(ask(Act::Agents(a(), Some(3), true)), format!(r#"{of}"maxAgents":3,"pauseExtras":true}}}}"#));
    assert_eq!(ask(Act::Agents(a(), None, false)), format!(r#"{of}"followDefault":true}}}}"#));
    let words = Words { bot: None, id: "lead.start".into(), text: None, base: None, check: false };
    assert_eq!(ask(Act::Prompt(words)), r#"{"id":"lead.start","scope":"global","reset":true}"#);
    let rules = Risks { itself: vec!["docs".into()], person: Vec::new() };
    assert!(ask(Act::Set(a(), Set::Rules(rules))).ends_with(r#""mergeRules":{"itself":["docs"],"person":[]}}"#));
}
