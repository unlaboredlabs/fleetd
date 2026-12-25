use std::sync::Mutex;

use super::super::trial::Trial;
use super::*;

fn bot(project: &str) -> BotId {
    BotId {
        machine: "devbox".into(),
        project: project.into(),
    }
}

/// A sink, and what went in.
fn sink() -> (Sink, Arc<Mutex<Vec<Picture>>>) {
    let had = Arc::new(Mutex::new(Vec::new()));
    let into = had.clone();
    (Sink(Arc::new(move |p| into.lock().unwrap().push(p))), had)
}

fn listed(task: &str) -> String {
    format!(
        r#"{{"retention":{{"maxGbPerProject":5,"retentionDays":30}},"sessions":[{{
            "sessionId":"B1","projectRef":{{"machineId":"devbox","projectId":"shop"}},"threadId":"t1","taskId":"{task}",
            "purpose":"Check the shop","state":"live","control":"agent","startedAt":"2026-12-24T10:00:00Z",
            "kind":"visor","controls":["shake","juggle"],
            "step":{{"seq":3,"at":"2026-12-24T10:00:04Z","offsetMs":4000,"durationMs":20,"tool":"agent-browser",
                "args":{{"command":"agent-browser open https://shop.example"}},"ok":true}}}}],
        "waits":[{{"waitId":"W1","projectRef":{{"machineId":"devbox","projectId":"shop"}},"kind":"ios","machineId":"mac",
            "since":"2026-12-24T10:00:00Z","ahead":2,"stage":"waiting"}}]}}"#
    )
}

fn frame(session: &str, link: u64, seq: u64, more: &str) -> String {
    format!(
        r#"{{"t":"browser_frame","sessionId":"{session}","link":{link},"seq":{seq},"control":"agent","width":1280,
            "height":800,"url":"https://shop.example/","jpegB64":"/9j/"{more}}}"#
    )
}

#[test]
fn only_the_lists_on_show_are_read_and_again_when_they_change() {
    let mut t = Trial::<Area>::default();
    let changed = |bot: &str| {
        format!(
            r#"{{"type":"browser.session","data":{{"projectRef":{{"machineId":"devbox","projectId":"{bot}"}},"sessionId":"B1","state":"live","control":"agent"}}}}"#
        )
    };
    t.event(&changed("shop"));
    assert!(t.table.calls.is_empty());
    let bots = vec![bot("shop"), bot("docs")];
    t.ask(Ask::Lists { bots, steps: true });
    let calls: Vec<_> = t.table.calls.iter().map(|c| c.0.as_str()).collect();
    assert_eq!(calls, ["browser_sessions", "browser_sessions", "agents_list"]);
    t.event(&changed("shop"));
    t.answer("agents_list", r#"{"agents":[{"laneId":"l","taskId":"T1","title":"Checkout","role":"write","threadRef":{"threadId":"t1"}}]}"#);
    let input = t.answer("browser_sessions", &listed("T1"));
    assert_eq!(input, r#"{"projectRef":{"machineId":"devbox","projectId":"shop"}}"#);
    let Heard::Listed(_, Ok(list)) = &t.table.said[1] else {
        panic!("{:?}", t.table.said)
    };
    let screen = &list.sessions[0];
    assert_eq!(screen.kind.as_ref().unwrap().as_str(), "visor");
    assert_eq!(screen.step.as_ref().unwrap().offset, 4000);
    assert_eq!(list.waits[0].stage, Some(Stage::Waiting));
    // What changed while it was read, and the agents once more for a task they didn't have.
    let calls: Vec<_> = t.table.calls.iter().map(|c| c.0.as_str()).collect();
    assert_eq!(calls, ["browser_sessions", "browser_sessions", "agents_list"]);
    t.refuse("browser_sessions", CallError::offline());
    t.answer("browser_sessions", &listed("T1"));
    assert_eq!(t.table.calls.len(), 1);
    // What the agents do has no event of its own.
    t.back();
    assert_eq!(t.table.calls.len(), 3);
    t.ask(Ask::Lists { bots: vec![], steps: false });
    t.back();
    assert!(t.table.later.is_empty());
}

#[test]
fn one_screen_is_watched_and_every_picture_of_it_said_to_have_come() {
    let mut t = Trial::<Area>::default();
    let (to, had) = sink();
    t.ask(Ask::Watch(Some(("B1".into(), to.clone())), true));
    assert_eq!(t.table.sent, [r#"{"t":"browser_watch","session":"B1","acks":true}"#]);
    t.frame(&frame("B1", 7, 4, ""));
    t.frame(&frame("B1", 7, 3, ""));
    t.frame(&frame("B0", 7, 9, ""));
    // Its computer linked again, and counts anew.
    t.frame(&frame("B1", 8, 1, ""));
    let acks: Vec<_> = t.table.sent.drain(..).skip(1).collect();
    assert_eq!(acks.len(), 3, "none for the screen that isn't watched");
    assert_eq!(acks[0], r#"{"t":"browser_frame_ack","seq":4}"#);
    assert_eq!(had.lock().unwrap().len(), 2);
    assert_eq!(had.lock().unwrap()[0].jpeg, [0xff, 0xd8, 0xff]);
    // The window hears of the screen once, and again only when something about it is new.
    assert_eq!(t.table.said.len(), 1);
    t.frame(r#"{"t":"browser_waiting","sessionId":"B1","machineId":"devbox"}"#);
    t.frame(&frame("B1", 8, 2, r#","perf":{"sent":1766570000000,"seq":2,"madeFps":30,"madeKbps":900,"encoder":"jpeg"}"#));
    assert!(matches!(
        &t.table.said[1..],
        [Heard::Away { .. }, Heard::Live(_)]
    ));
    // Its numbers and what was measured go with the picture they were taken at.
    let last = had.lock().unwrap().last().unwrap().count.clone();
    assert_eq!((last.link, last.seq, last.perf.map(|p| p.fps)), (8, 2, Some(30)));
    // After a drop it is asked for again, and what comes is new whatever its number.
    t.connected(true);
    assert_eq!(t.table.sent.len(), 2);
    t.frame(&frame("B1", 8, 1, ""));
    assert_eq!(had.lock().unwrap().len(), 4);
    t.ask(Ask::Watch(None, true));
    assert_eq!(t.table.sent.last().unwrap(), r#"{"t":"browser_watch"}"#);
    t.frame(&frame("B1", 8, 3, ""));
    assert_eq!(had.lock().unwrap().len(), 4);
}

#[test]
fn small_pictures_come_while_they_show() {
    let mut t = Trial::<Area>::default();
    let (to, had) = sink();
    let thumb = r#"{"t":"screen_thumb","sessionId":"B1","jpegB64":"/9j/","width":480,"height":300,"at":"2026-12-24T10:00:00Z"}"#;
    t.frame(thumb);
    t.ask(Ask::Thumbs(Some(to.clone())));
    t.ask(Ask::Thumbs(Some(to)));
    t.frame(thumb);
    t.connected(false);
    t.ask(Ask::Thumbs(None));
    t.frame(thumb);
    assert_eq!(had.lock().unwrap().len(), 1);
    let on = r#"{"t":"screen_thumbs","on":true}"#;
    assert_eq!(t.table.sent, [on, on, r#"{"t":"screen_thumbs","on":false}"#]);
}

#[test]
fn hands_go_out_as_the_hub_takes_them() {
    let mut t = Trial::<Area>::default();
    let mut sent = |input| {
        t.ask(Ask::Input("B1".into(), input));
        let frame = t.table.sent.pop().unwrap();
        let input = frame.strip_prefix(r#"{"t":"browser_input","session":"B1","input":"#);
        input.unwrap().strip_suffix('}').unwrap().to_owned()
    };
    let (x, y) = (640, 400);
    assert_eq!(
        sent(Input::Move { x, y, button: None, mods: 0 }),
        r#"{"kind":"mouse","action":"moved","x":640,"y":400}"#
    );
    assert_eq!(
        sent(Input::Press { down: true, x, y, button: Button::Left, clicks: 2, mods: 8 }),
        r#"{"kind":"mouse","action":"pressed","x":640,"y":400,"modifiers":8,"button":"left","clickCount":2}"#
    );
    assert_eq!(
        sent(Input::Wheel { x, y, dx: 0.0, dy: -12.5, mods: 0 }),
        r#"{"kind":"mouse","action":"wheel","x":640,"y":400,"deltaX":0,"deltaY":-12.5}"#
    );
    let key = Input::Key {
        down: true,
        key: "a".into(),
        code: "KeyA".into(),
        mods: 0,
        text: Some("a".into()),
    };
    assert_eq!(sent(key), r#"{"kind":"key","action":"down","key":"a","code":"KeyA","text":"a"}"#);
    let text = sent(Input::Text("é".repeat(TEXT_LONG)));
    assert_eq!(text.chars().filter(|c| *c == 'é').count(), 10_000);
    assert_eq!(sent(Input::Reload), r#"{"kind":"reload"}"#);
}
const TEXT_LONG: usize = 10_050;

#[test]
fn what_a_person_does_is_answered_with_how_it_went() {
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Do(Act::Take("B1".into())));
    assert_eq!(
        t.refuse("browser_control", CallError::offline()),
        r#"{"sessionId":"B1","control":"human"}"#
    );
    assert_eq!(t.table.said.remove(0), Heard::Did(Box::new(Act::Take("B1".into())), Err(CallError::offline())));
    let shot = Act::Press { session: "B1".into(), press: Press::Screenshot, value: None };
    t.ask(Ask::Do(shot.clone()));
    t.answer("screen_control", r#"{"screenshot":{"dataB64":"/9j/","mime":"image/jpeg","width":3,"height":4}}"#);
    assert!(matches!(&t.table.said[..], [Heard::Shot { .. }, Heard::Did(did, Ok(()))] if **did == shot));
    let new = New {
        bot: bot("shop"),
        machine: "mac".into(),
        kind: Kind::Ios,
        sim: Some(("iPhone-17".into(), None)),
        pr: Some(("acme/shop".into(), 7)),
        waits: true,
    };
    t.ask(Ask::Do(Act::Open(new)));
    assert_eq!(
        t.refuse("screen_open", CallError::offline()),
        r#"{"projectRef":{"machineId":"devbox","projectId":"shop"},"machineId":"mac","kind":"ios","wait":true,"pr":{"repo":"acme/shop","number":7},"sim":{"model":"iPhone-17"}}"#
    );
}

#[test]
fn a_recording_comes_whole_whatever_its_pieces() {
    const KIB: usize = 1024;
    let file: Vec<u8> = (0..1400 * KIB).map(|i| (i % 251) as u8).collect();
    let mut t = Trial::<Area>::default();
    let ask = |from, whole| Ask::Read { session: "B1".into(), file: File::Mp4, from, whole };
    // Its first piece alone, for a picture; the rest once it plays.
    t.ask(ask(0, false));
    t.ask(ask(0, true));
    assert_eq!(t.table.calls.len(), 1);
    let mut asked = 0;
    let mut missed = false;
    while let Some((_, input, tag)) = (!t.table.calls.is_empty()).then(|| t.table.calls.remove(0)) {
        assert!(t.table.calls.len() < 2);
        asked += 1;
        let at = Json::parse_str(&input).unwrap().get("offset").unwrap().u64().unwrap() as usize;
        // The third doesn't come at first.
        if asked == 3 && !std::mem::replace(&mut missed, true) {
            t.table.calls.insert(0, ("browser_recording_get".into(), input, tag));
            t.refuse("browser_recording_get", CallError::offline());
            t.back();
            continue;
        }
        // The hub's own pieces end elsewhere than those asked for.
        let end = (at + 512 * KIB).min(file.len()).min((at / (300 * KIB) + 1) * 300 * KIB);
        let data = b64::standard(&file[at..end]);
        t.table.calls.insert(0, ("browser_recording_get".into(), input, tag));
        t.answer("browser_recording_get", &format!(r#"{{"dataB64":"{data}","bytes":{},"offset":{at},"done":false}}"#, file.len()));
    }
    let mut got = vec![0; file.len()];
    let mut bytes_in = 0;
    for heard in &t.table.said {
        let Heard::Piece { at, total, bytes, .. } = heard else {
            panic!("{heard:?}")
        };
        assert_eq!(*total, file.len() as u64);
        got[*at as usize..][..bytes.len()].copy_from_slice(bytes);
        bytes_in += bytes.len();
    }
    assert!(got == file && bytes_in == file.len());
}

#[test]
fn a_recording_that_cant_be_read_says_so_and_goes_on_from_there() {
    let mut t = Trial::<Area>::default();
    let ask = |from| Ask::Read { session: "B1".into(), file: File::Video, from, whole: true };
    t.ask(ask(0));
    for _ in 0..2 {
        t.refuse("browser_recording_get", CallError::offline());
        t.back();
    }
    t.refuse("browser_recording_get", CallError::offline());
    assert!(matches!(&t.table.said[..], [Heard::Unread { .. }]));
    t.ask(ask(9));
    assert_eq!(t.table.calls[0].1, r#"{"sessionId":"B1","file":"video","offset":9}"#);
    t.ask(Ask::Stop { session: "B1".into(), file: File::Video });
    t.answer("browser_recording_get", r#"{"dataB64":"","bytes":9,"offset":9}"#);
    assert_eq!(t.table.said.len(), 1);
}

#[test]
fn a_start_without_the_hub_shows_what_was_there_last() {
    let mut t = Trial::<Area>::default();
    let show = |t: &mut Trial<Area>| {
        let bots = vec![bot("shop")];
        t.ask(Ask::Lists { bots, steps: false });
    };
    show(&mut t);
    t.answer("browser_sessions", &listed("T1"));
    let mut later = Trial::<Area>::default();
    later.table.kept = std::mem::take(&mut t.table.kept);
    show(&mut later);
    let Heard::Listed(of, Ok(list)) = &later.table.said[0] else {
        panic!("{:?}", later.table.said)
    };
    assert_eq!((of, list.sessions[0].id.as_str(), list.waits.len()), (&bot("shop"), "B1", 1));
}

#[test]
fn a_new_screens_choices_are_read_of_the_bot_and_the_workspace() {
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Hosts);
    t.answer(
        "machine_roles",
        r#"{"machines":[{"machineId":"devbox","name":"devbox","online":true,"roles":["sessions"],"hostsOthers":true,
            "maxSessions":3,"sessionsLive":1,"hosts":[{"host":"browser","ready":true,"detail":"","idleMinutes":30},
            {"host":"visor","ready":true,"detail":""}]}]}"#,
    );
    let Some(Heard::Hosts(Ok(hosts))) = t.table.said.last() else {
        panic!("{:?}", t.table.said)
    };
    assert_eq!((hosts[0].most, hosts[0].kinds[0].idle, hosts[0].kinds.len()), (3, Some(30), 2));
    t.ask(Ask::Builds(bot("shop")));
    let input = t.answer("pr_list", r#"{"at":"2026-12-24T10:00:00Z","prs":[]}"#);
    assert_eq!(input, r#"{"projectRef":{"machineId":"devbox","projectId":"shop"}}"#);
    assert!(matches!(t.table.said.last(), Some(Heard::Builds(of, Ok(_))) if *of == bot("shop")));
    t.ask(Ask::Builds(bot("shop")));
    t.refuse("pr_list", CallError::offline());
    assert!(matches!(t.table.said.last(), Some(Heard::Builds(_, Err(_)))));
    // Those who can set a computer up, by name; without an answer nothing is said.
    t.ask(Ask::Admins);
    let person = |id: &str, role: &str| {
        format!(r#"{{"personId":"{id}","name":"{id}","role":"{role}"}}"#)
    };
    let all = [person("Ada", "owner"), person("Ben", "member"), person("Cleo", "admin")].join(",");
    t.answer("people_list", &format!(r#"{{"people":[{all}],"devices":[],"invites":[]}}"#));
    assert!(matches!(t.table.said.last(), Some(Heard::Admins(names)) if *names == ["Ada", "Cleo"]));
    let said = t.table.said.len();
    t.ask(Ask::Admins);
    t.refuse("people_list", CallError::offline());
    assert_eq!(t.table.said.len(), said);
}

#[test]
fn a_macs_phone_is_read_whole_and_taken_by_its_mac() {
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Hosts);
    t.answer(
        "machine_roles",
        r#"{"machines":[{"machineId":"den","name":"Den","online":true,"roles":[],"hostsOthers":false,"maxSessions":1,
            "sessionsLive":0,"hosts":[],"phone":{"on":true,"name":"Ada's iPhone","connection":"satellite","checks":[
            {"id":"signing","label":"Signs apps","ok":false,"fix":"Add an account."}],"holder":{"title":"Pay",
            "since":"2026-10-19T09:00:00Z","sessionId":"B1"},"line":[{"title":"Ada","you":true,"person":true}]}}]}"#,
    );
    let Some(Heard::Hosts(Ok(hosts))) = t.table.said.last() else {
        panic!("{:?}", t.table.said)
    };
    let phone = hosts[0].phone.as_ref().unwrap();
    // A connection that this build doesn't know is still one.
    assert_eq!(phone.connection.as_deref(), Some("satellite"));
    assert_eq!(phone.checks[0].fix.as_deref(), Some("Add an account."));
    assert_eq!(phone.holder.as_ref().unwrap().session.as_deref(), Some("B1"));
    assert_eq!(phone.line[0].you, Some(true));

    t.ask(Ask::Phone("den".into(), Lend::HandBack));
    let input = t.answer("phone_set", r#"{"next":"Handed back.","phone":{"on":true,"checks":[],"line":[]}}"#);
    assert_eq!(input, r#"{"machineId":"den","act":"hand_back"}"#);
    let Some(Heard::Phone(mac, Ok(lent))) = t.table.said.last() else {
        panic!("{:?}", t.table.said)
    };
    assert_eq!((&**mac, &*lent.next), ("den", "Handed back."));
    assert!(lent.phone.as_ref().is_some_and(|p| p.holder.is_none()));
    t.ask(Ask::Phone("den".into(), Lend::End));
    t.refuse("phone_set", CallError::offline());
    assert!(matches!(t.table.said.last(), Some(Heard::Phone(_, Err(_)))));
}
