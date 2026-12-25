use super::*;
use crate::calls::trial::Trial;

type T = Trial<Area>;

fn bot() -> BotId {
    BotId {
        machine: "m".into(),
        project: "p".into(),
    }
}

fn agent(id: &str, status: &str) -> String {
    format!(
        r#"{{"laneId":"{id}","taskId":"{id}","title":"{id}","role":"implementer","status":"{status}","statusReason":"why",
        "threadRef":{{"machineId":"m","threadId":"t-{id}"}},"projectRef":{{"machineId":"m","projectId":"p"}},"projectTitle":"P"}}"#
    )
}

fn list(all: &[String]) -> String {
    format!(r#"{{"agents":[{}],"at":"2026-01-01T00:00:00Z"}}"#, all.join(","))
}

/// The agents of what was said last, and how each stands.
fn said(t: &mut T) -> Vec<(String, Status)> {
    let agents = |h| match h {
        Heard::Agents { rows, .. } => Some(rows),
        _ => None,
    };
    let rows = t.table.said.drain(..).rev().find_map(agents).unwrap();
    rows.into_iter()
        .map(|a| (a.lane.id, a.lane.status))
        .collect()
}

fn showing() -> T {
    let mut t = T::default();
    t.ask(Ask::Show(Some((bot(), false))));
    t.answer("agents_list", &list(&[agent("a", "working"), agent("b", "queued")]));
    t.answer("orders_board", r#"{"orders":[]}"#);
    t
}

#[test]
fn nothing_is_read_or_fed_that_is_not_on_show() {
    let mut t = T::default();
    t.connected(false);
    t.event(r#"{"type":"task.started","data":{}}"#);
    assert!(t.table.calls.is_empty() && t.table.sent.is_empty() && t.table.later.is_empty());
    let mut t = showing();
    assert_eq!(t.table.sent, [r#"{"t":"live","board":true}"#]);
    t.ask(Ask::Show(None));
    assert_eq!(t.table.sent.last().unwrap(), r#"{"t":"live","board":false}"#);
    t.event(r#"{"type":"task.started","data":{}}"#);
    assert!(t.table.calls.is_empty() && t.table.later.is_empty());
}

#[test]
fn another_page_has_the_feed_without_a_bot_on_show() {
    const ON: &str = r#"{"t":"live","board":true}"#;
    const OFF: &str = r#"{"t":"live","board":false}"#;
    let mut t = T::default();
    t.ask(Ask::Feed(true));
    t.connected(false);
    assert_eq!(t.table.sent, [ON, ON], "and after each reconnect");
    assert!(t.table.calls.is_empty());
    t.ask(Ask::Show(Some((bot(), false))));
    t.ask(Ask::Show(None));
    assert_eq!(t.table.sent.last().unwrap(), ON, "the page still follows it");
    t.ask(Ask::Feed(false));
    assert_eq!(t.table.sent.last().unwrap(), OFF);
    let mut t = showing();
    t.ask(Ask::Feed(true));
    t.ask(Ask::Feed(false));
    assert!(t.table.sent.iter().all(|it| it == ON), "the bot on show still follows it");
}

#[test]
fn the_feed_speaks_over_the_list_until_an_agent_is_over() {
    let mut t = showing();
    assert_eq!(said(&mut t)[0].1, Status::Working);
    let feed = r#"{"t":"live","at":"2026-01-01T00:00:00Z","full":true,"lanes":[
        {"laneId":"a","status":"done"},{"laneId":"b","status":"working","activity":{"since":"2026-01-01T00:00:00Z","activity":{"kind":"edit","path":"x.rs"}}},
        {"laneId":"lead:m/p","status":"working"},{"laneId":"elsewhere","status":"working"}]}"#;
    t.frame(feed);
    let Some(Heard::Agents { rows, ahead, .. }) = t.table.said.last() else {
        panic!()
    };
    let b = &rows[1].lane;
    assert_eq!(b.reason, None, "a reason goes with the state it was for");
    let doing = b.live.as_ref().and_then(|l| l.now.as_ref()).unwrap();
    assert_eq!(doing.activity.path.as_deref(), Some("x.rs"));
    assert!(rows[0].lane.ended.is_some() && *ahead < -2000);
    let all = said(&mut t);
    assert_eq!(all.len(), 3, "the lead, known by the feed alone: {all:?}");
    // The same again is nothing new.
    t.frame(&feed.replace("true,\"lanes", "false,\"lanes"));
    assert_eq!(t.table.said, []);
    // Over in the list: a late frame doesn't bring it back.
    t.ask(Ask::Again);
    t.answer("agents_list", &list(&[agent("a", "cancelled")]));
    t.frame(r#"{"t":"live","at":"2026-01-01T00:00:00Z","full":false,"lanes":[{"laneId":"a","status":"working"}]}"#);
    assert_eq!(said(&mut t)[0].1, Status::Cancelled);
}

#[test]
fn a_burst_is_one_read_and_another_bot_none() {
    let mut t = showing();
    t.event(r#"{"type":"task.started","machineId":"m","projectId":"q","data":{}}"#);
    assert!(t.table.later.is_empty());
    for _ in 0..5 {
        t.event(r#"{"type":"task.started","machineId":"m","projectId":"p","data":{}}"#);
    }
    assert_eq!(t.table.later.len(), 2, "the list and the board");
    t.back();
    t.table.said.clear();
    t.answer("agents_list", &list(&[agent("a", "working"), agent("b", "queued")]));
    assert_eq!(t.table.said, [], "read again, and the same");
    // With every bot on show, another bot's counts too.
    t.ask(Ask::Show(Some((bot(), true))));
    assert_eq!(t.answer("agents_list", &list(&[])), "{}");
}

#[test]
fn what_agents_wrote_is_counted_while_the_count_shows() {
    let mut t = showing();
    t.event(r#"{"type":"agent.messaged","machineId":"m","projectId":"p","data":{}}"#);
    assert!(t.table.later.is_empty(), "nobody looks");
    t.ask(Ask::Letters(true));
    let asked = t.answer("agent_messages", r#"{"messages":[],"total":8}"#);
    assert_eq!(asked, r#"{"projectRef":{"machineId":"m","projectId":"p"},"limit":1}"#);
    assert_eq!(t.table.said.pop(), Some(Heard::Letters(bot(), 8)));
    t.event(r#"{"type":"agent.messaged","machineId":"m","projectId":"p","data":{}}"#);
    assert_eq!(t.table.later.len(), 1);
}

#[test]
fn pins_are_read_while_the_chat_shows_and_kept_for_the_next_start() {
    let one = |id: &str| {
        format!(
            r#"{{"pins":[{{"messageId":"{id}","author":"lead","text":"Ship on Friday","createdAt":"2026-01-01T00:00:00Z","pinnedAt":"2026-01-02T00:00:00Z","pinnedBy":{{"personId":"ada","name":"Ada"}},"seq":4}}]}}"#
        )
    };
    let said = |t: &mut T| match t.table.said.pop() {
        Some(Heard::Pins(of, Ok(pins))) if of == bot() => {
            pins.into_iter().map(|p| p.message).collect::<Vec<_>>()
        }
        other => panic!("{other:?}"),
    };
    let mut t = showing();
    let changed = r#"{"type":"chat.message_pins","machineId":"m","projectId":"p","data":{}}"#;
    t.event(changed);
    assert!(t.table.later.is_empty() && t.table.calls.is_empty(), "an older hub has none");
    t.ask(Ask::Pins(true));
    let asked = t.answer("chat_message_pins", &one("m1"));
    assert_eq!(asked, r#"{"projectRef":{"machineId":"m","projectId":"p"}}"#);
    assert_eq!(said(&mut t), ["m1"]);
    t.ask(Ask::Pin { bot: bot(), message: "m2".into(), pinned: true });
    let asked = t.answer("chat_message_pin", &one("m2"));
    assert!(asked.ends_with(r#","messageId":"m2","pinned":true}"#));
    assert_eq!(said(&mut t), ["m2"]);
    // Somebody else changed it back: what the read before said is new again.
    t.event(changed);
    t.back();
    t.answer("chat_message_pins", &one("m1"));
    assert_eq!(said(&mut t), ["m1"]);
    t.ask(Ask::Pin { bot: bot(), message: "m3".into(), pinned: true });
    let why = CallError {
        code: "conflict".into(),
        message: "This chat already has 50 pinned messages.".into(),
        fix: None,
        reason: None,
    };
    t.refuse("chat_message_pin", why.clone());
    assert_eq!(t.table.said.pop(), Some(Heard::NotPinned { pinned: true, why }));
    // Pinned here, answered with another bot on show: that one's pins stay on screen and in the store.
    t.ask(Ask::Pin { bot: bot(), message: "m4".into(), pinned: true });
    let other = BotId { machine: "m".into(), project: "q".into() };
    t.ask(Ask::Show(Some((other, false))));
    t.answer("chat_message_pins", &one("n1"));
    let kept = t.table.kept.clone();
    t.table.said.clear();
    t.answer("chat_message_pin", &one("m4"));
    assert_eq!(t.table.said, []);
    assert_eq!(t.table.kept, kept);
    t.ask(Ask::Show(Some((bot(), false))));
    t.answer("chat_message_pins", &one("m1"));
    assert_eq!(said(&mut t), ["m1"]);
    // The next start shows them before the hub answers.
    let kept = std::mem::take(&mut t.table.kept);
    let mut t = T::default();
    t.table.kept = kept;
    t.ask(Ask::Show(Some((bot(), false))));
    t.ask(Ask::Pins(true));
    assert_eq!(said(&mut t), ["m1"]);
}

#[test]
fn a_simple_bots_page_reads_what_waits_and_what_is_coming_up() {
    let message = |id: &str, seq: u64, more: &str| {
        format!(
            r#"{{"messageId":"{id}","seq":{seq},"author":"lead","state":"final","createdAt":"2026-01-01T00:00:00Z",{more}}}"#
        )
    };
    let page = |all: &[String], more: bool| {
        format!(
            r#"{{"messages":[{}],"moreBefore":{more},"moreAfter":false,"state":{{"projectRef":{{"machineId":"m","projectId":"p"}},"lastSeq":9}}}}"#,
            all.join(",")
        )
    };
    let asks = message(
        "m7",
        7,
        r#""for":{"personId":"ada","name":"Ada"},"text":"Two things. Which seat? Fine.","parts":[{"start":0,"end":11,"reply":"info"},{"start":12,"end":23,"reply":"ask"},{"start":24,"end":29}]"#,
    );
    let import = message("m3", 3, r#""text":"","vaultImport":{"state":"open"}"#);
    let over = message("m2", 2, r#""text":"","vaultImport":{"state":"done"}"#);
    let words = |t: &mut T| match t.table.said.pop() {
        Some(Heard::Waiting(of, Ok(all))) if of == bot() => all,
        other => panic!("{other:?}"),
    };
    let mut t = showing();
    let event = |kind: &str| format!(r#"{{"type":"{kind}","machineId":"m","projectId":"p","data":{{}}}}"#);
    t.event(&event("chat.message"));
    t.event(&event("automation.changed"));
    assert!(t.table.later.is_empty() && t.table.calls.is_empty(), "only for a simple bot");
    t.table.said.clear();
    t.ask(Ask::Simple(true));
    let asked = t.answer("chat_history", &page(std::slice::from_ref(&asks), true));
    assert_eq!(asked, r#"{"projectRef":{"machineId":"m","projectId":"p"},"waiting":true,"limit":100}"#);
    assert!(t.table.said.is_empty(), "not before all of them are here");
    let asked = t.answer("chat_history", &page(&[over, import], false));
    assert!(asked.ends_with(r#""before":7}"#));
    let all = words(&mut t);
    assert_eq!(all.iter().map(|w| &*w.message).collect::<Vec<_>>(), ["m3", "m7"]);
    assert_eq!((&all[0].what, all[1].whom.as_deref()), (&What::Import, Some("ada")));
    let What::Says(parts) = &all[1].what else { panic!("{all:?}") };
    let parts: Vec<_> = parts.iter().map(|(p, asks)| (&*p.text, *asks)).collect();
    assert_eq!(parts, [("Two things.", Some(false)), ("Which seat?", Some(true)), ("Fine.", None)]);
    t.answer(
        "automation_list",
        r#"{"automations":[{"automationId":"a1","name":"Bins","prompt":"Bins out","nextRunAt":"2026-01-02T18:00:00Z"}]}"#,
    );
    assert!(matches!(t.table.said.pop(), Some(Heard::Coming(_, Ok(all))) if all[0].name == "Bins"));
    // The same again is nothing new; a question put away is gone with the next read.
    t.event(&event("chat.waiting"));
    t.back();
    t.answer("chat_history", &page(std::slice::from_ref(&asks), true));
    let asked = Ask::Dismiss { bot: bot(), message: "m7".into(), part: 1 };
    t.ask(asked);
    let gone = r#"{"projectRef":{"machineId":"m","projectId":"p"},"messageId":"m7","part":1}"#;
    assert_eq!(t.answer("chat_ask_dismiss", r#"{"ok":true}"#), gone);
    // The next start shows what waited then.
    let kept = std::mem::take(&mut t.table.kept);
    let mut t = T::default();
    t.table.kept = kept;
    t.ask(Ask::Show(Some((bot(), false))));
    t.ask(Ask::Simple(true));
    assert_eq!(words(&mut t).len(), 2);
}

#[test]
fn an_agents_page_reads_only_what_is_about_it() {
    let mut t = showing();
    let thread = Thread {
        machine: "m".into(),
        id: "t-a".into(),
    };
    let page = |thread| Page::Agent {
        task: Some("T-a".into()),
        order: Some("W-1".into()),
        thread,
    };
    t.ask(Ask::Open(Some(page(None))));
    assert_eq!(t.table.calls.len(), 2, "no thread, no steps");
    t.ask(Ask::Open(Some(page(Some(thread.clone())))));
    assert_eq!(t.table.calls.len(), 3, "only what is new is read");
    t.table.said.clear();
    let steps = r#"{"steps":[{"kind":"message","id":"1","at":"2026-01-01T00:00:00Z","role":"assistant","text":"hi"},
        {"kind":"action","id":"2","at":"2026-01-01T00:00:00Z","action":{"at":"2026-01-01T00:00:00Z","kind":"command","summary":"ls","status":"failed","failed":true,"exitCode":2}}],
        "before":"c","running":true}"#;
    let asked = t.answer("agent_work", steps);
    assert_eq!(asked, r#"{"machineId":"m","threadId":"t-a","limit":40}"#);
    let Some(Heard::Work { work: Ok(work), .. }) = t.table.said.pop() else {
        panic!()
    };
    assert_eq!(work.steps[1].action.as_ref().unwrap().exit, Some(2));
    let before = work.before.unwrap();
    t.ask(Ask::Older { thread, before });
    assert!(t.answer("agent_work", steps).contains(r#""before":"c""#));
    let more = |t: &T| t.table.later.len();
    let was = more(&t);
    t.event(r#"{"type":"thread.item","projectId":"p","threadId":"t-b","data":{}}"#);
    assert_eq!(more(&t), was);
    t.event(r#"{"type":"thread.item","projectId":"p","threadId":"t-a","data":{}}"#);
    assert_eq!(more(&t), was + 1);
    // Its answer comes once another page is on show.
    t.table.said.clear();
    t.ask(Ask::Open(None));
    t.answer("task_get", r#"{"task":{}}"#);
    t.answer("order_get", "{}");
    assert_eq!(t.table.said, []);
}

#[test]
fn a_retry_that_finds_the_same_as_before_says_so() {
    let mut t = showing();
    let same = list(&[agent("a", "working"), agent("b", "queued")]);
    let order = r#"{"order":{"workstreamId":"W-1","projectRef":{"machineId":"m","projectId":"p"},"title":"One","state":"open","phase":"running",
        "lanes":[],"prs":[],"settled":0,"total":1,"needsYou":0},"doneLanes":[],"steers":[]}"#;
    t.ask(Ask::Open(Some(Page::Order("W-1".into()))));
    t.answer("order_get", order);
    assert!(matches!(t.table.said.last(), Some(Heard::Order(_, Ok(_)))));
    t.ask(Ask::Again);
    t.refuse("agents_list", CallError::offline());
    t.refuse("order_get", CallError::offline());
    let failed = |h: &Heard| matches!(h, Heard::NoAgents(..) | Heard::Order(_, Err(_)));
    assert_eq!(t.table.said.iter().filter(|h| failed(h)).count(), 2);
    t.table.said.clear();
    t.ask(Ask::Again);
    t.answer("agents_list", &same);
    t.answer("order_get", order);
    assert!(matches!(&t.table.said[..], [Heard::Agents { rows, .. }, Heard::Order(_, Ok(_))] if rows.len() == 2));
    // Nothing new, nothing said.
    t.table.said.clear();
    t.ask(Ask::Again);
    t.answer("agents_list", &same);
    t.answer("order_get", order);
    assert_eq!(t.table.said, []);
}

#[test]
fn a_steer_is_sent_once_and_its_refusal_said() {
    let mut t = showing();
    t.table.said.clear();
    t.ask(Ask::Steer {
        task: "T-a".into(),
        text: "a \"word\"".into(),
        now: true,
        request: "r".into(),
    });
    let asked = t.refuse("steer_send", CallError::offline());
    assert_eq!(
        asked,
        r#"{"target":{"taskId":"T-a"},"text":"a \"word\"","mode":"now","clientRequestId":"r"}"#
    );
    assert!(matches!(&t.table.said[..], [Heard::Steered(r, Err(_))] if r == "r"));
    t.ask(Ask::Stop("T-a".into()));
    t.refuse("task_stop", CallError::offline());
    assert!(matches!(t.table.said.last(), Some(Heard::Stopped(_, Some(_)))));
}

#[test]
fn the_last_list_shows_before_the_link_is_up() {
    let mut t = showing();
    let kept = std::mem::take(&mut t.table.kept);
    assert_eq!(kept.len(), 1);
    let mut t = T::default();
    t.table.kept = kept;
    t.ask(Ask::Show(Some((bot(), false))));
    assert!(matches!(&t.table.said[..], [Heard::Agents { old: true, rows, .. }] if rows.len() == 2));
    t.refuse("agents_list", CallError::offline());
    t.connected(false);
    t.answer("agents_list", &list(&[]));
    assert!(matches!(t.table.said.last(), Some(Heard::Agents { old: false, rows, .. }) if rows.is_empty()));
}

#[test]
fn a_leads_lane_is_named_as_the_hub_names_it() {
    assert_eq!(lead_id(&bot()), "lead:m/p");
    let long = BotId {
        machine: "é".repeat(40),
        project: "🙂".repeat(30),
    };
    assert_eq!(lead_id(&long).encode_utf16().count(), 80);
}

#[test]
fn the_bots_own_steps_are_read_while_their_panel_is_open() {
    let mut t = T::default();
    t.ask(Ask::Show(Some((bot(), false))));
    t.ask(Ask::Turn(true));
    assert_eq!(t.table.calls.len(), 2, "where its work is read from isn't known yet");
    t.answer("agents_list", &list(&[agent("lead:m/p", "working")]));
    let steps = |status: &str| {
        let one = |id: &str, status: &str| {
            let action = format!(r#"{{"kind":"command","summary":"ls","status":"{status}","failed":false}}"#);
            format!(r#"{{"kind":"action","id":"{id}","at":"2026-01-01T00:00:00Z","action":{action}}}"#)
        };
        format!(r#"{{"steps":[{},{}],"running":true}}"#, one("s1", status), one("s2", "running"))
    };
    let asked = t.answer("agent_work", &steps("done"));
    assert_eq!(asked, r#"{"machineId":"m","threadId":"t-lead:m/p","limit":40}"#);
    assert!(matches!(t.table.said.last(), Some(Heard::Turn(b, Ok(s))) if *b == bot() && s.len() == 2));
    t.table.later.clear();
    t.event(r#"{"type":"thread.item","projectId":"p","threadId":"t-lead:m/p","data":{}}"#);
    assert_eq!(t.table.later.len(), 1, "a new step");
    t.back();
    t.answer("agent_work", &steps("running"));
    assert_eq!(t.table.later.len(), 1, "two at once are looked at again");
    t.ask(Ask::Turn(false));
    t.back();
    assert!(!t.table.calls.iter().any(|c| c.0 == "agent_work"));
}
