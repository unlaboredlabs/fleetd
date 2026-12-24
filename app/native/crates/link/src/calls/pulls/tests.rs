use super::*;
use crate::calls::trial::Trial;

fn bot() -> BotId {
    BotId {
        machine: "m1".into(),
        project: "p1".into(),
    }
}

fn pull() -> Pull {
    Pull {
        repo: "acme/shop".into(),
        number: 7,
    }
}

fn tools(t: &Trial<Area>) -> Vec<&str> {
    t.table.calls.iter().map(|c| c.0.as_str()).collect()
}

/// Answers all that waits with nothing in it.
fn settle(t: &mut Trial<Area>) {
    while let Some((tool, ..)) = t.table.calls.first() {
        let tool = tool.clone();
        t.refuse(&tool, CallError::offline());
    }
    t.area.lost = false;
    t.table.said.clear();
}

#[test]
fn a_diffs_lines_share_one_text() {
    let mut t = Trial::<Area>::default();
    let path = "src/tax \"new\".ts";
    t.ask(Ask::Read(Read::Diff(pull(), path.into(), 200)));
    let input = t.answer(
        "pr_diff",
        r#"{"total":204,"lines":[
        {"kind":"hunk","old":10,"new":12,"text":"fn total()"},
        {"kind":"context","old":10,"new":12,"text":""},
        {"kind":"del","old":11,"text":"é"},
        {"kind":"add","new":13,"text":"let a = 1;","cut":true}]}"#,
    );
    assert_eq!(
        input,
        r#"{"repo":"acme/shop","number":7,"path":"src/tax \"new\".ts","offset":200,"limit":200}"#
    );
    let [Heard::Diff(_, _, 200, Ok(diff))] = &t.table.said[..] else {
        panic!("{:?}", t.table.said)
    };
    let page = &diff.page;
    let read: Vec<_> = (0..4)
        .map(|i| (page.lines[i].kind, page.words(i)))
        .collect();
    assert_eq!(
        read,
        [
            (Kind::Hunk, "fn total()"),
            (Kind::Same, ""),
            (Kind::Removed, "é"),
            (Kind::Added, "let a = 1;")
        ]
    );
    let last = page.lines[3];
    assert_eq!((last.old, last.new, last.cut), (0, 13, true));
}

#[test]
fn the_train_is_told_once_all_of_it_is_read() {
    let change = |state: &str, at: &str| {
        format!(
            r#"{{"changes":[{{"changeId":"X1","repo":"acme/shop","prNumber":7,"branch":"b","state":"{state}","createdAt":"2026-12-01T00:00:00Z","updatedAt":"{at}"}}]}}"#
        )
    };
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Read(Read::Train(bot())));
    assert_eq!(tools(&t), ["changes_list"; 3]);
    // It moved on between two of the reads.
    t.answer("changes_list", &change("rebasing", "2026-12-01T00:01:00Z"));
    t.answer("changes_list", &change("ci", "2026-12-01T00:02:00Z"));
    assert!(t.table.said.is_empty());
    t.answer("changes_list", r#"{"changes":[]}"#);
    let [Heard::Train(_, Ok(all))] = &t.table.said[..] else {
        panic!("{:?}", t.table.said)
    };
    assert_eq!((all.len(), all[0].state.as_str()), (1, "ci"));

    t.ask(Ask::Read(Read::Train(bot())));
    t.answer("changes_list", r#"{"changes":[]}"#);
    t.refuse("changes_list", CallError::offline());
    t.answer("changes_list", r#"{"changes":[]}"#);
    let Some(Heard::Train(_, Err(why))) = t.table.said.last() else {
        panic!("{:?}", t.table.said)
    };
    assert_eq!(
        why,
        "Not connected to the workspace. Wait for the connection to come back."
    );
}

#[test]
fn a_train_is_its_own_bots_when_the_person_went_on_meanwhile() {
    let mut t = Trial::<Area>::default();
    let mut other = bot();
    other.project = "p2".into();
    t.ask(Ask::Read(Read::Train(bot())));
    t.ask(Ask::Read(Read::Train(other.clone())));
    t.refuse("changes_list", CallError::offline());
    let nothing = r#"{"changes":[]}"#;
    (0..2).for_each(|_| drop(t.answer("changes_list", nothing)));
    let one = r#"{"changes":[{"changeId":"X1","repo":"acme/shop","prNumber":7,"branch":"b","state":"ci","createdAt":"2026-12-01T00:00:00Z","updatedAt":"2026-12-01T00:00:00Z"}]}"#;
    t.answer("changes_list", one);
    (0..2).for_each(|_| drop(t.answer("changes_list", nothing)));
    let [Heard::Train(first, Err(_)), Heard::Train(second, Ok(all))] = &t.table.said[..] else {
        panic!("{:?}", t.table.said)
    };
    assert_eq!((first, second, all.len()), (&bot(), &other, 1));
}

#[test]
fn what_a_person_does_goes_out_as_today() {
    let mut t = Trial::<Area>::default();
    let mut act = |tool, act| {
        t.ask(Ask::Act(pull(), act));
        t.answer(tool, "{}")
    };
    assert_eq!(
        act("pr_priority", Act::Urgent(true)),
        r#"{"repo":"acme/shop","number":7,"urgent":true}"#
    );
    let choose = Act::Choose {
        choice: "round".into(),
        revision: Some("r2".into()),
    };
    assert_eq!(
        act("review_choose", choose),
        r#"{"repo":"acme/shop","number":7,"choice":"round","revision":"r2"}"#
    );
    let slot = Slot {
        model: "claude-opus-5-6".into(),
        effort: "high".into(),
    };
    let amend = Act::Reviewers {
        head: "abc".into(),
        revision: "r2".into(),
        reviewers: vec![slot],
    };
    assert_eq!(
        act("review_amend", amend),
        r#"{"repo":"acme/shop","number":7,"headSha":"abc","revision":"r2","reviewers":[{"model":"claude-opus-5-6","effort":"high"}],"confirm":true}"#
    );
}

#[test]
fn only_what_is_on_show_and_moved_is_read_again() {
    let mut t = Trial::<Area>::default();
    let event = |kind: &str, project: &str| {
        format!(r#"{{"type":"{kind}","machineId":"m1","projectId":"{project}","data":{{}}}}"#)
    };
    t.event(&event("pr.updated", "p1"));
    assert!(tools(&t).is_empty(), "nothing is on show");

    t.ask(Ask::Watch(Some(bot())));
    let whole = ["pr_list", "changes_list", "changes_list", "changes_list"];
    assert_eq!(tools(&t), whole);
    settle(&mut t);
    t.event(&event("pr.updated", "p2"));
    t.event(&event("chat.message", "p1"));
    assert!(tools(&t).is_empty(), "another bot's, and no pull request's");

    // The first is read at once, the burst after it once more.
    for _ in 0..3 {
        t.event(&event("task.updated", "p1"));
    }
    assert_eq!(tools(&t), ["pr_list"]);
    settle(&mut t);
    t.back();
    assert_eq!(tools(&t), ["pr_list"]);
    settle(&mut t);
    t.back();
    assert!(tools(&t).is_empty() && t.table.later.is_empty(), "it rests");

    t.ask(Ask::Watch(None));
    // Rested on, then opened: it is on its way already.
    t.ask(Ask::Read(Read::One(pull())));
    t.ask(Ask::Open(Some((bot(), pull())), false));
    assert_eq!(tools(&t), ["pr_get", "agents_list"]);
    settle(&mut t);
    assert!(tools(&t).is_empty());
    t.ask(Ask::Open(Some((bot(), pull())), true));
    assert_eq!(tools(&t), ["pr_files"]);
    settle(&mut t);
    t.event(&event("change.state", "p1"));
    assert_eq!(tools(&t), ["pr_get", "agents_list", "pr_files"]);

    // Asked for while the link was down: read once it is up, though the events go on where they were.
    settle(&mut t);
    t.ask(Ask::Read(Read::One(pull())));
    t.refuse("pr_get", CallError::offline());
    t.connected(true);
    assert_eq!(tools(&t), ["pr_get", "agents_list", "pr_files"]);
    settle(&mut t);
    t.connected(true);
    assert!(tools(&t).is_empty());
}

#[test]
fn a_card_elsewhere_is_read_once_and_again_when_a_pull_request_moved() {
    let mut t = Trial::<Area>::default();
    let event = |kind: &str| format!(r#"{{"type":"{kind}","machineId":"m1","projectId":"p1","data":{}}}"#, "{}");
    t.ask(Ask::Cards(vec![pull()]));
    t.ask(Ask::Cards(vec![pull(), Pull { number: 8, ..pull() }]));
    assert_eq!(tools(&t), ["pr_get", "pr_get"]);
    settle(&mut t);
    t.event(&event("task.updated"));
    assert!(tools(&t).is_empty(), "an agent said something");
    t.event(&event("change.state"));
    assert_eq!(tools(&t), ["pr_get", "pr_get"]);
    settle(&mut t);
    t.ask(Ask::Act(pull(), Act::Urgent(true)));
    t.answer("pr_priority", "{}");
    assert_eq!(tools(&t), ["pr_get"], "only the one it was done to");
}
