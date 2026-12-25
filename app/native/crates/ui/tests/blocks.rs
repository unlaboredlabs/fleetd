//! The blocks of a report and of a chat in a real window: read with the pointer and the keys, sorted, switched, copied.

use std::cell::Cell;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, channel};

use link::calls::blocks::{Ask, Heard, Link, Task, TaskState, Way};
use link::calls::{agents, pulls};
use link::json::Json;
use link::model::{Author, Bot, BotId, Command, Event, Message, Part};
use link::wire::Wire;
use rune::{Env, Key, KeyEvent, Mods, Runtime};
use ui::State;
use ui::screens::blocks;

const REPORT: &str = r#"# Orders

```chart
{"type": "bar", "title": "Refunds", "unit": "%", "x": ["Late", "Lost", "Size"], "series": [{"name": "Share", "values": [22, 9, 34]}]}
```

```chart
{"type": "line", "title": "A day", "x": ["2026-10-01", "2026-10-02"], "series": [{"name": "Web", "values": [1204, 1310]}, {"name": "App", "values": [12, 14]}]}
```

```heatmap
{"rows": ["Mon", "Tue"], "columns": ["Early", "Late"], "values": [[1, 2], [3, 4]]}
```

```chart
{"type": "line", "title": "Broken", "x": ["Mon", "Tue"], "series": [{"name": "Web", "values": [412]}]}
```

```checks
[]
```
"#;

fn view(s: &State, cx: &mut rune::Cx<State>) -> rune::El {
    blocks::document(s, cx, "r", &Arc::from(REPORT), cx.window_size().0)
}

fn window() -> Runtime<State> {
    let mut rt = Runtime::new(
        State::default(),
        view,
        (720.0, 1800.0),
        Env::new(false, 1.0),
    );
    settle(&mut rt);
    rt
}

fn settle(rt: &mut Runtime<State>) {
    thread_local!(static NOW: Cell<f64> = const { Cell::new(0.0) });
    for _ in 0..3 {
        NOW.set(NOW.get() + 1.0);
        rt.frame(NOW.get());
    }
}

fn rect(rt: &Runtime<State>, key: &str) -> [f32; 4] {
    rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0
}

fn press(rt: &mut Runtime<State>, key: &str) {
    let [x, y, w, h] = rect(rt, key);
    rt.pointer_down(x + w / 2.0, y + h / 2.0);
    rt.pointer_up(x + w / 2.0, y + h / 2.0);
    settle(rt);
}

fn key(rt: &mut Runtime<State>, key: Key) {
    rt.key(KeyEvent {
        key,
        mods: Mods::default(),
    });
    settle(rt);
}

/// What the readout says.
fn said(rt: &Runtime<State>) -> Option<String> {
    let status = rt
        .elements()
        .into_iter()
        .find(|e| e.role == "status" && !e.exiting);
    status.and_then(|e| e.label)
}

/// A table's words, a line each.
fn lines(rt: &Runtime<State>, table: &str) -> Vec<String> {
    let [x, y, w, h] = rect(rt, table);
    let inside = |r: [f32; 4]| r[0] >= x - 1.0 && r[0] < x + w && r[1] >= y - 1.0 && r[1] < y + h;
    let mut words: Vec<(i32, i32, String)> = rt
        .elements()
        .into_iter()
        .filter(|e| inside(e.rect) && e.opacity > 0.5)
        .filter_map(|e| Some(((e.rect[1] / 8.0) as i32, e.rect[0] as i32, e.text?)))
        .collect();
    words.sort();
    let mut out: Vec<(i32, String)> = Vec::new();
    for (y, _, w) in words {
        match out.last_mut() {
            Some((at, line)) if y - *at <= 1 => *line = format!("{line} {w}"),
            _ => out.push((y, w)),
        }
    }
    out.into_iter().map(|(_, l)| l).collect()
}

/// A bot's message of these blocks, in its chat: the parts of row `m`, from 0.
fn chat(blocks: &str) -> Runtime<State> {
    asked(blocks).0
}

/// The same, and what it asks at the other end of the link.
fn asked(blocks: &str) -> (Runtime<State>, Receiver<Command>) {
    let bot = BotId {
        machine: "devbox".into(),
        project: "shop".into(),
    };
    let part = |b: Json| Part {
        block: link::blocks::read(b),
        ..Part::default()
    };
    let parts: Vec<Part> = Json::parse_str(blocks)
        .unwrap()
        .items()
        .unwrap()
        .map(part)
        .collect();
    assert!(parts.iter().all(|p| p.block.is_some()));
    let message = Message {
        id: "m".into(),
        seq: 1,
        author: Author::Lead,
        parts,
        ..Message::default()
    };
    let (link, sent) = channel();
    let mut s = State {
        link: Some(link),
        ..State::default()
    };
    s.apply(Event::Bots(vec![Bot {
        id: bot.clone(),
        title: "Shop".into(),
        ..Bot::default()
    }]));
    s.apply(Event::Opened(bot.clone()));
    s.apply(Event::Page {
        bot,
        messages: vec![message],
        more: false,
    });
    let mut rt = Runtime::new(s, ui::view, (1000.0, 1600.0), Env::new(false, 1.0));
    settle(&mut rt);
    (rt, sent)
}

fn texts(rt: &Runtime<State>) -> Vec<String> {
    rt.elements().into_iter().filter_map(|e| e.text).collect()
}

#[test]
fn a_chats_chart_is_a_reports() {
    let mut rt = chat(
        r#"[{"v":1,"kind":"chart","chart":"bar","title":"Days","x":["Mon","Tue"],"series":[{"name":"Runs","values":[3,4]}]},
        {"v":1,"kind":"chart","x":["a"],"series":[{"name":"n","values":[7]},{"name":"n","values":[8]}]}]"#,
    );
    let [x, y, w, h] = rect(&rt, "m.0/plot");
    rt.pointer_move(x + w * 0.9, y + h / 2.0);
    settle(&mut rt);
    assert_eq!(said(&rt).as_deref(), Some("Tue, 4"));
    rt.pointer_move(1.0, 1.0);
    settle(&mut rt);
    assert!(rt.presented("m.0/said").is_none());
    press(&mut rt, "m.0/view/table");
    assert_eq!(lines(&rt, "m.0/table")[1..], ["Mon 3", "Tue 4"]);

    let all = texts(&rt);
    assert!(
        all.iter()
            .any(|t| t == "Couldn't draw this chart: two series are named \"n\"."),
        "{all:#?}"
    );
    assert_eq!(
        lines(&rt, "m.1/table").last().map(String::as_str),
        Some("a 7 8")
    );
}

#[test]
fn a_chats_table_fills_its_card_and_copies_as_cells() {
    let mut rt = chat(
        r#"[{"v":1,"kind":"table","columns":["Check","Runs"],"rows":[["unit","1,204"],["e2e","212"]]}]"#,
    );
    let [x, y, w, h] = rect(&rt, "m.0/table");
    let of = |rt: &Runtime<State>, s: &str| {
        rt.elements()
            .into_iter()
            .find(|e| e.text.as_deref() == Some(s))
            .unwrap()
            .rect
    };
    let last = of(&rt, "212");
    assert!(
        (last[0] + last[2] - (x + w - 12.0)).abs() < 1.5,
        "a number stands at the end of its column"
    );
    rt.pointer_down(x + 1.0, y + h * 0.5);
    rt.pointer_move(x + w / 2.0, y + h * 0.7);
    rt.pointer_move(x + w - 1.0, y + h * 0.85);
    rt.pointer_up(x + w - 1.0, y + h * 0.85);
    settle(&mut rt);
    assert_eq!(rt.selected_text().as_deref(), Some("unit\t1,204\ne2e\t212"));
}

#[test]
fn each_card_says_what_it_stands_for() {
    let rt = chat(
        r#"[{"v":1,"kind":"checklist","items":[{"text":"One","done":true},{"text":"Two","done":false}]},
        {"v":1,"kind":"diff","pr":{"repo":"acme/shop","number":4}},
        {"v":1,"kind":"preview","name":"a1","port":5173}]"#,
    );
    let all = texts(&rt);
    for says in [
        "Checklist",
        "1 of 2 done",
        "Pull request 4",
        "acme/shop #4",
        "Preview of port 5173",
        "Port 5173",
    ] {
        assert!(all.iter().any(|t| t == says), "{says}: {all:#?}");
    }
}

#[test]
fn the_pointer_reads_a_chart_and_lets_go_of_it() {
    let mut rt = window();
    let [x, y, w, h] = rect(&rt, "r.1./plot");
    rt.pointer_move(x + w * 0.9, y + h / 2.0);
    settle(&mut rt);
    assert_eq!(said(&rt).as_deref(), Some("Size, 34%"));
    assert!(rt.presented("r.1./said").is_some());
    rt.pointer_move(x + w * 0.9, y + h + 60.0);
    settle(&mut rt);
    assert_eq!(said(&rt), None);
}

#[test]
fn the_keys_read_a_chart_and_a_heatmap() {
    let mut rt = window();
    rt.update(|_, tx| tx.focus("r.2./plot", true));
    settle(&mut rt);
    let day = said(&rt).expect("the last day");
    assert!(day.contains("Web 1,310") && day.contains("App 14"), "{day}");
    key(&mut rt, Key::Left);
    assert!(said(&rt).unwrap().contains("Web 1,204"));
    key(&mut rt, Key::Escape);
    assert_eq!(said(&rt), None);

    rt.update(|_, tx| tx.focus("r.3./plot", true));
    settle(&mut rt);
    assert_eq!(said(&rt).as_deref(), Some("Mon · Early, 1"));
    key(&mut rt, Key::Down);
    key(&mut rt, Key::End);
    assert_eq!(said(&rt).as_deref(), Some("Tue · Late, 4"));
}

#[test]
fn a_chart_turns_into_its_table_which_sorts_and_copies() {
    let mut rt = window();
    press(&mut rt, "r.1./view/table");
    assert!(rt.presented("r.1./plot").is_none());
    let table = "r.1./table";
    assert_eq!(lines(&rt, table)[1..], ["Late 22%", "Lost 9%", "Size 34%"]);
    press(&mut rt, "r.1./by1");
    assert_eq!(lines(&rt, table)[1..], ["Size 34%", "Late 22%", "Lost 9%"]);
    press(&mut rt, "r.1./by1");
    assert_eq!(lines(&rt, table)[1..], ["Lost 9%", "Late 22%", "Size 34%"]);
    press(&mut rt, "r.1./by1");
    assert_eq!(lines(&rt, table)[1..], ["Late 22%", "Lost 9%", "Size 34%"]);

    // From the first cell to the last, as a sheet takes it.
    let [x, y, w, h] = rect(&rt, table);
    let line = h / 4.0;
    rt.pointer_down(x + 1.0, y + line * 1.5);
    rt.pointer_move(x + w / 2.0, y + line * 2.5);
    rt.pointer_move(x + w - 1.0, y + line * 3.5);
    rt.pointer_up(x + w - 1.0, y + line * 3.5);
    settle(&mut rt);
    assert_eq!(
        rt.selected_text().as_deref(),
        Some("Late\t22%\nLost\t9%\nSize\t34%")
    );

    press(&mut rt, "r.1./view/chart");
    assert!(rt.presented("r.1./plot").is_some());
}

#[test]
fn a_broken_block_says_why_over_what_it_held() {
    let rt = window();
    let texts: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).collect();
    let has = |s: &str| texts.iter().any(|t| t.contains(s));
    assert!(
        has("Couldn't draw this chart: series \"Web\" has 1 value for 2 x labels."),
        "{texts:#?}"
    );
    assert!(has("412"));
    assert!(has("Couldn't draw these checks: items is empty."));
}

/// What the cards asked of the workspace.
fn wants(sent: &Receiver<Command>) -> Vec<Ask> {
    let area = |c| match c {
        Command::Ask(link::calls::Ask::Blocks(ask)) => Some(ask),
        _ => None,
    };
    sent.try_iter().filter_map(area).collect()
}

fn hears(rt: &mut Runtime<State>, heard: Heard) {
    let heard = Event::Heard(link::calls::Heard::Blocks(heard));
    rt.update(move |s, _| s.apply(heard.clone()));
    settle(rt);
}

fn shows(rt: &Runtime<State>, says: &str) {
    let all = texts(rt);
    assert!(all.iter().any(|t| t == says), "{says}: {all:#?}");
}

#[test]
fn an_agents_card_follows_its_task() {
    let (mut rt, sent) = asked(r#"[{"v":1,"kind":"agent","taskId":"a"}]"#);
    assert!(matches!(&wants(&sent)[..], [Ask::Task(id)] if id == "a"));
    shows(&rt, "An agent");
    for (state, says) in [
        (TaskState::Running, "Running."),
        (TaskState::Failed, "Failed."),
    ] {
        let title = "Read the zone".into();
        hears(
            &mut rt,
            Heard::Task("a".into(), Ok(Some(Task { title, state }))),
        );
        shows(&rt, "Read the zone");
        shows(&rt, says);
    }
    hears(&mut rt, Heard::Task("a".into(), Ok(None)));
    shows(&rt, "It’s no longer in this workspace.");
}

#[test]
fn an_agent_at_work_shows_its_row_until_it_is_over() {
    let agents = |state: &str| {
        let lane = |id: &str, status: &str| {
            format!(
                r#"{{"laneId":"{id}","taskId":"{id}","role":"implementer","title":"Agent {id}","status":"{status}",
                "threadRef":{{"machineId":"devbox","threadId":"t-{id}"}},"projectTitle":"Shop",
                "projectRef":{{"machineId":"devbox","projectId":"shop"}}}}"#
            )
        };
        let all = format!(
            r#"{{"agents":[{},{}],"at":"2026-12-11T10:00:00.000Z"}}"#,
            lane("a", state),
            lane("b", "done")
        );
        let rows = agents::AgentsIn::wire(Json::parse_str(&all).unwrap())
            .unwrap()
            .agents;
        let heard = agents::Heard::Agents {
            of: None,
            rows,
            old: false,
            ahead: 0,
        };
        Event::Heard(link::calls::Heard::Agents(heard))
    };
    let (mut rt, sent) = asked(
        r#"[{"v":1,"kind":"agent","taskId":"a"},{"v":1,"kind":"agent","threadRef":{"machineId":"devbox","threadId":"t-b"}},
        {"v":1,"kind":"agent","threadRef":{"machineId":"devbox","threadId":"t-c"}}]"#,
    );
    wants(&sent);
    for state in ["queued", "waiting"] {
        rt.update(|s, _| s.apply(agents(state)));
        settle(&mut rt);
        let all = texts(&rt);
        let there = all.iter().filter(|t| *t == "Agent a").count();
        assert_eq!(there, 2, "in the chat and in the panel: {all:#?}");
        shows(
            &rt,
            if state == "queued" {
                "waiting to start"
            } else {
                "waiting on you"
            },
        );
        shows(&rt, "Agent b");
        shows(&rt, "Finished.");
        shows(&rt, "Not running now.");
    }
    assert!(
        wants(&sent).is_empty(),
        "nothing to ask while the list has it"
    );
    rt.update(|s, _| s.apply(agents("done")));
    settle(&mut rt);
    assert!(!texts(&rt).iter().any(|t| t == "Agent a"));
    assert!(
        matches!(&wants(&sent)[..], [Ask::Task(id)] if id == "a"),
        "how it ended is read"
    );
}

#[test]
fn a_stopped_page_starts_again_from_its_card() {
    let (mut rt, sent) = asked(
        r#"[{"v":1,"kind":"preview","name":"a1","label":"The cart"},{"v":1,"kind":"preview","name":"b1","port":80}]"#,
    );
    assert!(matches!(wants(&sent)[..], [Ask::Links, Ask::Links]));
    let link = Link {
        name: "a1".into(),
        port: 3000,
        machine: "devbox".into(),
        label: None,
        until: Default::default(),
    };
    hears(&mut rt, Heard::Links(vec![link]));
    shows(&rt, "This link has ended");
    press(&mut rt, "m.1.open");
    assert!(wants(&sent).is_empty(), "one that ended doesn't open");

    press(&mut rt, "m.0.open");
    assert!(matches!(&wants(&sent)[..], [Ask::Open { name, restart: false }] if name == "a1"));
    shows(&rt, "Opening…");
    let stopped = |why: Option<&str>| Way::Stopped {
        restartable: true,
        why: why.map(String::from),
    };
    hears(&mut rt, Heard::Opened("a1".into(), Ok(stopped(None))));
    shows(&rt, "Preview stopped");
    press(&mut rt, "m.0.open");
    assert!(matches!(
        &wants(&sent)[..],
        [Ask::Open { restart: true, .. }]
    ));
    shows(&rt, "Restarting…");
    hears(
        &mut rt,
        Heard::Opened("a1".into(), Ok(stopped(Some("Its port stayed shut.")))),
    );
    shows(&rt, "Its port stayed shut.");
}

#[test]
fn a_changes_lines_show_from_the_first_and_copy_without_their_numbers() {
    let added: String = (1..=40).map(|n| format!("+line {n}\\n")).collect();
    let mut rt = chat(&format!(
        r#"[{{"v":1,"kind":"diff","title":"Two","files":[
        {{"path":"a.txt","hunks":["@@ -3,2 +3,2 @@ top\n one\n-two\n+2\n"]}},
        {{"path":"b.txt","hunks":["@@ -0,0 +1,40 @@\n{added}"]}}]}}]"#
    ));
    for says in [
        "Two",
        "a.txt",
        "Line 3 · top",
        "added",
        "+40",
        "line 23",
        "Show all 41 lines",
    ] {
        shows(&rt, says);
    }
    let has = |rt: &Runtime<State>, says: &str| texts(rt).iter().any(|t| t == says);
    assert!(!has(&rt, "line 24"));
    // From the first file's hunk to its last line: the lines, and none of the numbers beside them.
    let of = |says: &str| {
        let mut all = rt.elements().into_iter();
        all.find(|e| e.text.as_deref() == Some(says)).unwrap().rect
    };
    let (one, two) = (of("one"), of("two"));
    rt.pointer_down(one[0] + 1.0, one[1] + one[3] / 2.0);
    rt.pointer_move(two[0] + 5.0, two[1]);
    rt.pointer_move(two[0] + two[2] + 4.0, two[1] + two[3] / 2.0);
    rt.pointer_up(two[0] + two[2] + 4.0, two[1] + two[3] / 2.0);
    settle(&mut rt);
    assert_eq!(rt.selected_text().as_deref(), Some("one\ntwo"));

    press(&mut rt, "m.0.1/all");
    assert!(has(&rt, "line 40") && !has(&rt, "Show all 41 lines"));
    press(&mut rt, "m.0.0/shut");
    assert!(!has(&rt, "Line 3 · top"));
}

#[test]
fn a_pull_requests_card_says_where_it_stands() {
    let (mut rt, sent) =
        asked(r#"[{"v":1,"kind":"pr","repo":"acme/shop","number":4,"title":"As told"}]"#);
    let pull = pulls::Pull {
        repo: "acme/shop".into(),
        number: 4,
    };
    let asks = |c: Command| matches!(c, Command::Ask(link::calls::Ask::Pulls(pulls::Ask::Cards(all))) if all == [pull.clone()]);
    assert!(sent.try_iter().any(asks), "it asks as it shows");
    shows(&rt, "As told");
    shows(&rt, "Reading the PR…");

    let mut hears = |more: &str| {
        let one = format!(
            r#"{{"pr":{{"repo":"acme/shop","number":4,"url":"https://github.com/acme/shop/pull/4","title":"As it is","state":"open",
            "author":{{"role":"implementer"}},"createdAt":"2026-12-11T10:00:00.000Z","updatedAt":"2026-12-11T10:05:00.000Z",
            "review":{{"state":"pending","done":0,"needed":1}},{more}}},
            "body":"","checks":[],"reviews":[],"history":[],"additions":1280,"deletions":4}}"#
        );
        let one = pulls::One::wire(Json::parse_str(&one).unwrap()).unwrap();
        let heard = pulls::Heard::One(pull.clone(), Ok(Box::new(one)));
        let heard = Event::Heard(link::calls::Heard::Pulls(heard));
        rt.update(move |s, _| s.apply(heard.clone()));
        settle(&mut rt);
        texts(&rt)
    };
    let failed = hears(
        r#""queue":{"changeId":"X1","state":"ci_failed","length":1},"checks":{"state":"failed","failed":2,"passed":5,"pending":0}"#,
    );
    let of = |all: &[String], says: &str| all.iter().filter(|t| t.contains(says)).count();
    for says in ["As it is", "acme/shop #4", "+1.2k", "−4"] {
        assert_eq!(of(&failed, says), 1, "{says}: {failed:#?}");
    }
    assert_eq!(of(&failed, "failed"), 1, "said once: {failed:#?}");

    let needs = hears(
        r#""council":{"verdict":"needs-you","current":true,"line":"","short":"3 rounds","round":3,"rounds":3,"lanes":[],"findings":[],
        "ask":{"limit":"rounds","why":"","revision":"r1","choices":[]}},"checks":{"state":"passed","failed":0,"passed":7,"pending":0}"#,
    );
    let at = |says: &str| needs.iter().position(|t| t.contains(says));
    let (you, checks) = (at("3 rounds"), at("passed"));
    assert!(
        you.is_some() && you < checks,
        "what waits for you leads: {needs:#?}"
    );
}

#[test]
fn a_question_is_put_away_once_and_comes_back_when_that_failed() {
    let (mut rt, sent) = asked(
        r#"[{"v":1,"kind":"ask","question":"Which one?","options":["The first","The second"]}]"#,
    );
    let told = || {
        let all = sent.try_iter().filter_map(|c| match c {
            Command::Ask(link::calls::Ask::Agents(agents::Ask::Dismiss {
                message, part, ..
            })) => Some(format!("away {message} {part}")),
            Command::Send { say, .. } => Some(say.text),
            _ => None,
        });
        all.collect::<Vec<_>>()
    };
    press(&mut rt, "m.0.off");
    press(&mut rt, "m.0.off");
    press(&mut rt, "m.0.1");
    assert_eq!(told(), ["away m 0"], "and no answer to one on its way out");
    let why = link::conn::CallError {
        code: "offline".into(),
        message: "No connection".into(),
        fix: None,
        reason: None,
    };
    let heard = link::calls::Heard::Agents(agents::Heard::NotDismissed(why));
    rt.update(move |s, _| s.apply(Event::Heard(heard.clone())));
    settle(&mut rt);
    press(&mut rt, "m.0.1");
    assert_eq!(told(), ["The second"]);
}

/// A table of words wraps them and stays in the page; one of many columns keeps them whole and scrolls to its last.
#[test]
fn a_table_too_wide_for_the_page_scrolls_and_one_of_words_wraps() {
    fn view(s: &State, cx: &mut rune::Cx<State>) -> rune::El {
        let row = |cell: &str, n| format!("|{}\n", format!(" {cell} |").repeat(n));
        let table = |cell: &str, n| row("Memory", n) + &row("---", n) + &row(cell, n);
        let long =
            "A sentence that alone is longer than half of this page is wide, twice over and more.";
        let words = table(long, 2) + "\n" + &table("1,024.5 MB", 12);
        blocks::document(s, cx, "t", &words.into(), 500.0)
    }
    let mut rt = Runtime::new(State::default(), view, (500.0, 600.0), Env::new(false, 1.0));
    settle(&mut rt);
    let most = ["t.0.", "t.1."].map(|key| rt.scroll_max_f64(key).expect(key).0);
    assert!(most[0] == 0.0 && most[1] > 100.0, "{most:?}");
}
