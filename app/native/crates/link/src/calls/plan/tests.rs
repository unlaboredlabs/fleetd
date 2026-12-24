use super::*;
use crate::calls::trial::Trial;
use crate::conn::CallError;

fn bot(name: &str) -> BotId {
    BotId {
        machine: "m".into(),
        project: name.into(),
    }
}

fn show(name: &str) -> Show {
    Show {
        bot: bot(name),
        asks: false,
        decisions: false,
        history: None,
        letters: None,
        names: true,
    }
}

fn event(seq: u64, kind: &str, more: &str) -> String {
    format!(
        r#"{{"seq":{seq},"at":"2026-12-24T08:00:00Z","type":"{kind}","summary":"x: y","machineId":"m","projectId":"p"{more}}}"#
    )
}

fn list(items: &[(u64, &str)]) -> String {
    let items: Vec<_> = items
        .iter()
        .map(|(id, text)| {
            format!(r#"{{"id":{id},"text":"{text}","state":"todo","updatedAt":"2026-12-24T08:00:00Z"}}"#)
        })
        .collect();
    format!(r#"{{"items":[{}]}}"#, items.join(","))
}

fn ids(heard: &Heard) -> Vec<u64> {
    match heard {
        Heard::List(_, Ok(list)) | Heard::Removed(_, _, Ok(list)) => {
            list.items.iter().map(|i| i.id).collect()
        }
        other => panic!("{other:?}"),
    }
}

fn waiting(t: &Trial<Area>) -> Vec<&str> {
    t.table.calls.iter().map(|c| &*c.0).collect()
}

#[test]
fn what_is_on_show_is_read_and_read_again_when_it_changed() {
    let mut t = Trial::<Area>::default();
    t.event(&event(1, "checklist.changed", ""));
    assert!(waiting(&t).is_empty());
    t.ask(Ask::Show(Some(show("p"))));
    assert_eq!(waiting(&t), ["checklist_get"]);
    t.ask(Ask::Show(Some(Show {
        asks: true,
        ..show("p")
    })));
    assert_eq!(waiting(&t), ["checklist_get", "project_asks"]);
    // The list changes while its read is on its way, and another bot's list too.
    t.event(&event(2, "checklist.changed", ""));
    let other = r#"{"seq":3,"type":"checklist.changed","machineId":"m","projectId":"q"}"#;
    t.event(other);
    t.answer("checklist_get", &list(&[(1, "Ask T7")]));
    assert_eq!(waiting(&t), ["project_asks", "names_get", "checklist_get"]);
    t.answer("checklist_get", &list(&[(1, "Ask T7")]));
    assert!(!waiting(&t).contains(&"checklist_get"));
    // One name is asked for once.
    let asked = t.answer("names_get", r#"{"names":[{"id":"T7","title":"Fix it"}]}"#);
    assert_eq!(asked, r#"{"ids":["T7"]}"#);
    let name = ("T7".to_owned(), "Fix it".to_owned());
    assert_eq!(t.table.said.last(), Some(&Heard::Names(vec![name])));
    // Orders of any bot, a second after the first of them stirs.
    t.event(&event(4, "workstream.updated", ""));
    t.event(&event(5, "workstream.updated", ""));
    assert_eq!(t.table.later.len(), 1);
    // After a drop everything is read anew, and a late answer ends no newer read.
    t.connected(false);
    assert_eq!(waiting(&t), ["project_asks", "checklist_get", "project_asks"]);
    t.refuse("project_asks", CallError::offline());
    t.event(&event(6, "checklist.changed", ""));
    assert_eq!(waiting(&t), ["checklist_get", "project_asks"]);
}

#[test]
fn a_to_do_taken_off_stays_off_until_it_is_put_back() {
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Show(Some(show("p"))));
    t.ask(Ask::Hide(bot("p"), vec![1, 2]));
    let all = list(&[(1, "a"), (2, "b"), (3, "c")]);
    t.answer("checklist_get", &all);
    assert_eq!(ids(t.table.said.last().unwrap()), [3]);
    t.ask(Ask::Keep(bot("p"), vec![2]));
    t.event(&event(1, "checklist.changed", ""));
    t.answer("checklist_get", &all);
    assert_eq!(ids(t.table.said.last().unwrap()), [2, 3]);
    t.ask(Ask::Remove(bot("p"), vec![1]));
    let input = t.answer("checklist_remove", &list(&[(2, "b"), (3, "c")]));
    assert!(input.ends_with(r#""ids":[1]}"#), "{input}");
    assert_eq!(ids(t.table.said.last().unwrap()), [2, 3]);
    // Refused, it is back.
    t.ask(Ask::Hide(bot("p"), vec![3]));
    t.ask(Ask::Remove(bot("p"), vec![3]));
    t.refuse("checklist_remove", refused());
    t.event(&event(2, "checklist.changed", ""));
    t.answer("checklist_get", &list(&[(3, "c")]));
    assert_eq!(ids(t.table.said.last().unwrap()), [3]);
}

fn refused() -> CallError {
    CallError {
        code: "forbidden".into(),
        ..CallError::offline()
    }
}

#[test]
fn the_next_start_shows_the_last_content_and_takes_off_what_was_left() {
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Show(Some(show("p"))));
    t.answer("checklist_get", &list(&[(1, "T7"), (2, "b"), (3, "c")]));
    t.answer("names_get", r#"{"names":[{"id":"T7","title":"Fix it"}]}"#);
    // One is closed over, the other couldn't be said.
    t.ask(Ask::Hide(bot("p"), vec![2]));
    t.ask(Ask::Hide(bot("p"), vec![3]));
    t.ask(Ask::Remove(bot("p"), vec![3]));
    t.refuse("checklist_remove", CallError::offline());

    let mut next = Trial::<Area>::default();
    next.table.kept = t.table.kept;
    next.ask(Ask::Show(Some(show("p"))));
    let name = ("T7".to_owned(), "Fix it".to_owned());
    assert_eq!(next.table.said[0], Heard::Names(vec![name]));
    assert_eq!(ids(next.table.said.last().unwrap()), [1]);
    next.refuse("checklist_get", CallError::offline());
    next.connected(false);
    for id in [2, 3] {
        let input = next.answer("checklist_remove", &list(&[(1, "T7")]));
        assert!(input.ends_with(&format!(r#""ids":[{id}]}}"#)), "{input}");
    }
    assert!(!next.table.kept.contains_key(REMOVING));
}

#[test]
fn history_is_read_once_and_goes_on_by_itself() {
    let mut t = Trial::<Area>::default();
    let merged = |seq| event(seq, "pr.merged", r#","data":{"prNumber":3}"#);
    t.event(&merged(4));
    let history = History {
        only: Some(feed::Kind::Merges),
        types: vec!["pr.merged"],
    };
    let on = Show {
        history: Some(history),
        ..show("p")
    };
    t.ask(Ask::Show(Some(on)));
    assert!(t.table.said.contains(&Heard::News(bot("p"), vec![4])));
    // An event it doesn't show still says where the next page starts.
    let page = format!(
        r#"{{"events":[{},{}],"more":true}}"#,
        merged(4),
        event(2, "key.paired", r#","data":{"web":true}"#)
    );
    let input = t.answer("events_list", &page);
    assert!(input.contains(r#""types":["pr.merged"],"hubWide":false,"limit":50"#));
    let Some(Heard::History { got, last, .. }) = t.table.said.last() else {
        panic!()
    };
    let (lines, more) = got.as_ref().unwrap();
    assert_eq!((lines.len(), *more, *last), (1, true, Some(2)));
    t.ask(Ask::Before(2));
    let input = t.answer("events_list", r#"{"events":[],"more":false}"#);
    assert!(input.ends_with(r#""before":2}"#));
    t.event(&merged(5));
    assert!(matches!(t.table.said.last(), Some(Heard::Line(_, l)) if l.seq == 5));
    assert!(!waiting(&t).contains(&"events_list"));
    // A drop that lost nothing reads nothing of it again.
    t.connected(true);
    assert!(!waiting(&t).contains(&"events_list"));
    t.connected(false);
    assert!(waiting(&t).contains(&"events_list"));
}

#[test]
fn a_rule_is_undone_and_its_change_read_again() {
    let mut t = Trial::<Area>::default();
    let history = History {
        only: None,
        types: vec!["chat.activity"],
    };
    t.ask(Ask::Show(Some(Show {
        history: Some(history),
        ..show("p")
    })));
    let change = r#","data":{"kind":"memory_refreshed","memoryId":"M9","label":"Tidied"}"#;
    t.event(&event(1, "chat.activity", change));
    let read = |undone| {
        format!(
            r#"{{"changes":[{{"messageId":"M9","memoryRefreshed":{{"items":[{{"text":"a","scope":"project","undone":{undone}}}]}}}}]}}"#
        )
    };
    t.answer("memory_get", &read(false));
    let undone = |t: &Trial<Area>| match t.table.said.last() {
        Some(Heard::Changes(_, all)) => all[0].undone(),
        other => panic!("{other:?}"),
    };
    assert!(!undone(&t));
    let undo = feed::Undo {
        id: "M9".into(),
        of: feed::Undoes::Refreshed,
    };
    t.ask(Ask::Undo(bot("p"), undo, Some(0)));
    let input = t.answer("memory_undo", "{}");
    assert!(input.ends_with(r#""messageId":"M9","item":0}"#), "{input}");
    t.answer("memory_get", &read(true));
    assert!(undone(&t));
}

#[test]
fn what_the_workspace_did_not_take_as_seen_waits_again() {
    let mut t = Trial::<Area>::default();
    let look = Look {
        message: "m7".into(),
        at: 0,
        reason: String::new(),
    };
    let ask = |aside| Ask::Look {
        bot: bot("p"),
        look: look.clone(),
        aside,
    };
    t.ask(ask(false));
    let input = t.answer("chat_nudge_clear", "{}");
    assert!(input.ends_with(r#""messageId":"m7"}"#), "{input}");
    t.ask(ask(true));
    let input = t.answer("chat_nudge_clear", "{}");
    assert!(input.ends_with(r#""messageId":"m7","dismissed":true}"#), "{input}");
    assert!(t.table.said.is_empty());
    t.ask(ask(false));
    t.refuse("chat_nudge_clear", CallError::offline());
    assert!(matches!(t.table.said.last(), Some(Heard::Unseen(l)) if *l == look));
}

#[test]
fn a_to_dos_agent_is_asked_for_by_name() {
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Show(Some(show("p"))));
    let linked = r#"{"items":[{"id":1,"text":"Dates","state":"doing","link":{"taskId":"T9"}}]}"#;
    t.answer("checklist_get", linked);
    let asked = t.answer("names_get", r#"{"names":[{"id":"T9","title":"Fix the dates"}]}"#);
    assert_eq!(asked, r#"{"ids":["T9"]}"#);
}

#[test]
fn a_title_that_comes_with_a_message_is_a_name() {
    let mut t = Trial::<Area>::default();
    let on = Show { letters: Some(None), ..show("p") };
    t.ask(Ask::Show(Some(on.clone())));
    let page = r#"{"messages":[{"id":"M1","from":{"taskId":"T1","title":"Fix it"},"text":"hi","sentAt":"2026-12-24T08:00:00Z",
        "to":[{"taskId":"T2","title":"Test it","outcome":"queued"},{"taskId":"T3","outcome":"queued"}]}],"more":false,"total":1}"#;
    t.answer("agent_messages", page);
    let names = |t: &Trial<Area>| -> Vec<(String, String)> {
        let said = t.table.said.iter().filter_map(|h| match h {
            Heard::Names(names) => Some(names.clone()),
            _ => None,
        });
        said.flatten().collect()
    };
    let known = [("T1", "Fix it"), ("T2", "Test it")].map(|(id, title)| (id.to_owned(), title.to_owned()));
    let mut said = names(&t);
    said.sort();
    assert_eq!(said, known);
    // Only the one without a title is asked for, and the next start knows the others.
    assert_eq!(t.answer("names_get", r#"{"names":[]}"#), r#"{"ids":["T3"]}"#);
    let mut next = Trial::<Area>::default();
    next.table.kept = std::mem::take(&mut t.table.kept);
    next.ask(Ask::Show(Some(on)));
    assert_eq!(names(&next), known);
    // Read again, they are nothing new.
    t.event(&event(2, "agent.messaged", ""));
    t.answer("agent_messages", page);
    assert_eq!(names(&t).len(), 2);
}

#[test]
fn history_that_was_never_read_is_read_when_the_link_is_back() {
    let on = |only| Show {
        history: Some(History { only, types: vec!["pr.merged"] }),
        ..show("p")
    };
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Show(Some(on(None))));
    t.refuse("events_list", CallError::offline());
    t.connected(true);
    t.answer("events_list", r#"{"events":[],"more":false}"#);
    // It was read now, and goes on by itself.
    t.connected(true);
    assert!(!waiting(&t).contains(&"events_list"));
    // Another kind, picked while the link was down, wasn't.
    t.ask(Ask::Show(Some(on(Some(feed::Kind::Merges)))));
    t.refuse("events_list", CallError::offline());
    t.connected(true);
    assert!(waiting(&t).contains(&"events_list"));
    t.answer("events_list", r#"{"events":[],"more":false}"#);
    // What a drop lost has to be read, also when the link went again meanwhile.
    t.connected(false);
    t.refuse("events_list", CallError::offline());
    t.connected(true);
    assert!(waiting(&t).contains(&"events_list"));
}

#[test]
fn everyone_in_a_folded_run_of_messages_is_asked_for_by_name() {
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Show(Some(Show {
        history: Some(History { only: None, types: vec!["agent.messaged"] }),
        ..show("p")
    })));
    let dm = r#"{"events":[{"seq":1,"type":"agent.messaged","at":"2026-12-24T08:00:00Z","machineId":"m","projectId":"p",
        "data":{"from":"T1","messageId":"M1","text":"hi","to":[{"taskId":"T2","outcome":"queued"},{"taskId":"T3","outcome":"queued"}]}}],"more":false}"#;
    t.answer("events_list", dm);
    // The line itself says "T1 → T2 +1"; the run over several of them says all three.
    assert_eq!(t.answer("names_get", r#"{"names":[]}"#), r#"{"ids":["T1","T2","T3"]}"#);
}

#[test]
fn a_decision_and_a_file_are_ours_once_the_bot_has_them() {
    let owned = |t: &Trial<Area>| -> Vec<(String, Option<String>)> {
        let said = t.table.said.iter().filter_map(|h| match h {
            Heard::Owned(_, all) => Some(all.clone()),
            _ => None,
        });
        said.flatten().map(|(id, file)| (id, file.map(|f| f.name))).collect()
    };
    let decisions = |ids: &[&str]| {
        let one = |id: &&str| {
            format!(
                r#"{{"decisionId":"{id}","key":"k","value":"v","source":"lead","state":"active","at":"2026-12-24T08:00:00Z","scope":{{"kind":"project"}}}}"#
            )
        };
        let all: Vec<_> = ids.iter().map(one).collect();
        format!(r#"{{"decisions":[{}],"orders":[],"truncated":false}}"#, all.join(","))
    };
    let mut t = Trial::<Area>::default();
    let ids = ["D1", "D5", "F2", "F12"].map(String::from).to_vec();
    t.ask(Ask::Own(bot("p"), ids.clone()));
    let asked = t.answer("attachment_get", r#"{"name":"totals.csv","mime":"text/csv","bytes":9,"offset":0,"dataB64":"YQ=="}"#);
    assert!(asked.contains(r#""attachmentId":"F2""#) && asked.contains(r#""length":1"#), "{asked}");
    t.refuse("attachment_get", CallError { code: "not_found".into(), ..CallError::offline() });
    t.answer("decisions_list", &decisions(&["D5"]));
    assert_eq!(owned(&t), [("F2".into(), Some("totals.csv".into())), ("D5".into(), None)]);
    // Asked again, nothing is read again. One recorded later is found then.
    t.ask(Ask::Own(bot("p"), ids));
    assert!(waiting(&t).is_empty());
    t.event(&event(1, "decision.recorded", ""));
    t.answer("decisions_list", &decisions(&["D1", "D5"]));
    assert_eq!(owned(&t).last(), Some(&("D1".into(), None)));
}
