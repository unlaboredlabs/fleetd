//! What today's app is held to by its `prs/*.test.ts(x)`, held here: the words, the order of the list, and the page
//! under a hand, over answers as the hub writes them.

use std::sync::atomic::{AtomicU32, Ordering::Relaxed};
use std::sync::mpsc::{Receiver, channel};

use link::calls::pulls::{Act, Ask, Changes, Diff, Files, Heard, List, One, Pull, Read, Row, Slot};
use link::json::Json;
use link::model::{Bot, BotId, Command, Conn, Event};
use link::wire::Wire;
use rune::{Cx, El, Env, Key, KeyEvent, Runtime, Tx, el, row};

use super::model::{Item, checks, items, meta, moving};
use super::words::{self, Tone};
use crate::State as App;
use crate::screens::{self, Place, panel::Tab};

fn of<T: Wire>(json: &str) -> T {
    let json = Json::parse_str(json).unwrap_or_else(|| panic!("not JSON: {json}"));
    T::wire(json).unwrap_or_else(|| panic!("not its shape: {}", json.raw()))
}

/// Number 233 of the shop; what is said here comes first and so wins.
fn row_json(over: &str) -> String {
    let comma = if over.is_empty() { "" } else { "," };
    let had = |name: &str| match name {
        // Others inside have one too: its own is said first.
        "state" => over.starts_with("\"state\""),
        _ => over.contains(&format!("\"{name}\":")),
    };
    let rest = [
        ("state", r#""open""#),
        ("review", r#"{"state":"pending","done":0,"needed":1}"#),
        ("repo", r#""acme/storefront""#),
        ("number", "233"),
        ("url", r#""https://github.com/acme/storefront/pull/233""#),
        ("title", r#""Stop charging twice on retry""#),
        ("author", r#"{"role":"implementer"}"#),
        ("createdAt", r#""2026-12-11T10:00:00.000Z""#),
        ("updatedAt", r#""2026-12-11T10:05:00.000Z""#),
    ];
    let rest = rest.iter().filter(|(name, _)| !had(name));
    let rest: Vec<_> = rest.map(|(name, v)| format!("\"{name}\":{v}")).collect();
    format!("{{{over}{comma}{}}}", rest.join(","))
}

fn a_row(over: &str) -> Row {
    of(&row_json(over))
}

const APPROVED: &str = r#""council":{"verdict":"approved","current":true,"line":"Approved by all three.","short":"Approved by 3","round":2,"rounds":3,"lanes":[{"company":"OpenAI","model":"Astra","verdict":"approved"}],"findings":[]}"#;
const REVIEWING: &str = r#""council":{"verdict":"reviewing","current":true,"line":"","short":"Reviewing","round":1,"rounds":3,"lanes":[{"company":"OpenAI","model":"Astra","verdict":"reviewing"}],"findings":[]}"#;
const STOPPED: &str = r#""council":{"verdict":"needs-you","current":true,"line":"Review reached 3 rounds.","short":"3 rounds","round":3,"rounds":3,"lanes":[],"findings":[],"ask":{"limit":"rounds","why":"Back after two fixes.","revision":"r1","choices":[{"id":"merge","label":"Merge as is"},{"id":"round","label":"One more round"}]}}"#;

fn queue(state: &str) -> String {
    format!(r#""queue":{{"changeId":"X1","state":"{state}","length":1}}"#)
}

#[test]
fn a_head_without_checks_yet_isnt_said_to_be_checked() {
    let word = |checks: &str| words::stands(&a_row(&format!("{}{checks}", queue("ci")))).word;
    let none = r#","checks":{"state":"none","failed":0,"passed":0,"pending":0}"#;
    let some = r#","checks":{"state":"pending","failed":0,"passed":0,"pending":1}"#;
    assert_eq!(word(none), "preparing to merge");
    assert_eq!(word(some), "final checks");
    assert_eq!(word(""), "final checks");
}

#[test]
fn githubs_decision_stands_beside_the_new_rounds_progress() {
    let says = |over: &str, github: &str| {
        let review = format!(r#""review":{{"state":"pending","done":0,"needed":1,"github":"{github}"}}"#);
        words::reviews(&a_row(&format!("{over},{review}")), Some(&[])).expect("some words")
    };
    let on = format!("{},{REVIEWING}", queue("reviewing"));
    let said = says(&on, "approved");
    assert_eq!(said.text, "0 of 1 reported · Approved on GitHub");
    assert_eq!(said.tone, Tone::Working);
    let said = says(&on, "pending").text;
    assert_eq!(said, "0 of 1 reported · Review required on GitHub");
    let landed = format!(r#""state":"merged",{}"#, queue("merged"));
    assert_eq!(says(&landed, "approved").text, "Approved on GitHub");
}

#[test]
fn one_that_lost_its_way_needs_a_look_however_green_it_is() {
    let why = "Recovery needed: checked on screens: step 2 failed twice";
    let r = a_row(&format!(
        r#""queue":{{"changeId":"X1","state":"reviewing","length":1,"reason":"{why}"}},{APPROVED},"review":{{"state":"approved","done":1,"needed":1}},"checks":{{"state":"passing","failed":0,"passed":1,"pending":0}}"#
    ));
    let all = items(std::slice::from_ref(&r), &[], false, false);
    assert_eq!(all, [Item::Group("Needs a look", 1), Item::Row(0)]);
    let m = meta(&r);
    assert_eq!((m.stands.tone, &*m.stands.sentence), (Tone::Failed, why));
}

#[test]
fn what_landed_is_merged_whatever_is_left_of_its_review() {
    let row = |state: &str| {
        a_row(&format!(r#""state":"{state}",{},{STOPPED}"#, queue("merged")))
    };
    // An older hub's word of the train is no proof that one opened again has landed.
    assert_eq!(words::stands(&row("open")).word, "open");
    for state in ["merged", "closed"] {
        let r = row(state);
        assert_eq!(words::stands(&r).word, "merged");
        let review = words::reviews(&r, None);
        assert!(review.is_none_or(|h| h.tone != Tone::NeedsYou));
        let all = items(&[r], &[], false, false);
        assert_eq!(all, [Item::Nothing, Item::Fold("Merged", 1)]);
    }
    let closed = a_row(&format!(r#""state":"closed",{STOPPED}"#));
    assert_eq!(words::stands(&closed).word, "closed");
}

#[test]
fn the_list_goes_by_who_acts_next_and_the_line_by_the_trains_order() {
    let at = |n: u32, more: &str| {
        let json = row_json(more).replace(r#""number":233"#, &format!(r#""number":{n}"#));
        of::<Row>(&json)
    };
    let queued = |n, place| {
        let q = format!(r#""queue":{{"changeId":"X","state":"queued","length":3,"position":{place}}}"#);
        at(n, &q)
    };
    let rows = [
        at(1, r#""state":"closed""#),
        queued(2, 2),
        at(3, ""),
        queued(4, 1),
        at(5, r#""checks":{"state":"failing","failed":1,"passed":3,"pending":0}"#),
        at(6, &queue("ci")),
        at(7, r#""state":"merged""#),
    ];
    let change = r#"{"changes":[{"changeId":"X6","repo":"Acme/Storefront","prNumber":6,"branch":"six","state":"ci","createdAt":"2026-12-11T10:00:00Z","updatedAt":"2026-12-11T10:00:00Z","lastError":"passed, waiting up to 4 minutes for the one behind it"}]}"#;
    let cards = moving(&of::<Changes>(change).changes, &rows);
    assert_eq!(cards[0].members[0].title, "Stop charging twice on retry");
    assert_eq!(cards[0].word(), "CI passed");
    let all = items(&rows, &cards, true, true);
    let want = [
        Item::Group("Needs a look", 1),
        Item::Row(4),
        Item::Group("Merging now", 0),
        Item::Card(0),
        Item::Group("In line", 2),
        Item::Row(3),
        Item::Row(1),
        Item::Group("Open", 1),
        Item::Row(2),
        Item::Fold("Merged and closed", 2),
        Item::Row(0),
        Item::Row(6),
        Item::More,
    ];
    assert_eq!(all, want);
    assert_eq!(items(&[], &[], false, false), []);
}

#[test]
fn a_card_shows_every_check_that_fails_or_runs_and_a_few_that_passed() {
    let check = |i: usize, state: &str| format!(r#"{{"name":"check {i:02}","state":"{state}"}}"#);
    let all: Vec<_> = (0..12)
        .map(|i| check(i, if i > 3 { "pending" } else { "passing" }))
        .chain([check(12, "failing")])
        .collect();
    let one: One = of(&one_json("", &format!(r#""checks":[{}]"#, all.join(","))));
    let (shown, more) = checks(&one.checks);
    assert_eq!((shown.len(), more), (9, 4));
    assert_eq!(shown[0].1.tone, Tone::Failed);
    let (shown, more) = checks(&one.checks[..4]);
    assert_eq!((shown.len(), more), (4, 0));
}

// The page.

fn one_json(over: &str, rest: &str) -> String {
    let checks = if rest.contains("\"checks\":") { "" } else { r#","checks":[]"# };
    let comma = if rest.is_empty() { "" } else { "," };
    format!(
        r#"{{"pr":{},"body":"Retries once.","history":[],"reviews":[]{checks}{comma}{rest}}}"#,
        row_json(over)
    )
}

const ASSIGNED: &str = r#""reviewAssignment":{"revision":"first","headSha":"abc","reviewers":[{"model":"private/archived","effort":"max"},{"model":"gpt-6.3-astra","effort":"high"}],"models":[{"id":"gpt-6.3-astra","name":"Astra","company":"openai","defaultEffort":"medium","efforts":["medium","high"]},{"id":"grok-custom","name":"Grok custom","company":"xai","defaultEffort":"high","efforts":[]}]}"#;

fn bot() -> BotId {
    BotId {
        machine: "devbox".into(),
        project: "shop".into(),
    }
}

fn pull() -> Pull {
    Pull {
        repo: "acme/storefront".into(),
        number: 233,
    }
}

fn hear(s: &mut App, h: Heard) {
    s.apply(Event::Heard(link::calls::Heard::Pulls(h)));
}

/// The tab alone in its window, connected, with this list.
fn window(rows: &[String]) -> (Runtime<App>, Receiver<Command>) {
    let (link, sent) = channel();
    let mut s = App {
        link: Some(link),
        ..App::default()
    };
    s.apply(Event::Conn(Conn::Live {
        hub: "https://hub.example".into(),
        protocol: 1,
    }));
    s.apply(Event::Bots(vec![Bot {
        id: bot(),
        title: "Shop".into(),
        ..Bot::default()
    }]));
    s.apply(Event::Opened(bot()));
    screens::tab(&mut s, Some(Tab::Shipping));
    let list = format!(r#"{{"at":"2026-12-11T10:05:00Z","prs":[{}]}}"#, rows.join(","));
    hear(&mut s, Heard::List(bot(), None, Ok(of::<List>(&list))));
    let view = |s: &App, cx: &mut Cx<App>| -> El {
        cx.press_on_return();
        let (tab, over) = (super::tab(s, cx), super::reviewers::layer(s, cx));
        el().w_full()
            .h_full()
            .child(row().w_full().h_full().child(tab))
            .children(over)
    };
    let mut rt = Runtime::new(s, view, (770.0, 844.0), Env::new(false, 1.0));
    draw(&mut rt);
    (rt, sent)
}

fn draw(rt: &mut Runtime<App>) {
    // One clock for all windows here: it only ever goes on.
    static NOW: AtomicU32 = AtomicU32::new(0);
    let at = f64::from(NOW.fetch_add(1, Relaxed));
    rt.invalidate();
    rt.frame(at);
    rt.frame(at + 0.5);
}

fn open(rt: &mut Runtime<App>) {
    let to = Place::Pull(bot(), pull().repo, 233);
    screens::go(&mut rt.state, to, &mut Tx::default());
    draw(rt);
}

fn press(rt: &mut Runtime<App>, key: &str) {
    let [x, y, w, h] = rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0;
    rt.pointer_down(x + w / 2.0, y + h / 2.0);
    rt.pointer_up(x + w / 2.0, y + h / 2.0);
    draw(rt);
}

fn asked(sent: &Receiver<Command>) -> Vec<Ask> {
    let mine = |c| match c {
        Command::Ask(link::calls::Ask::Pulls(a)) => Some(a),
        _ => None,
    };
    sent.try_iter().filter_map(mine).collect()
}

fn acts(sent: &Receiver<Command>) -> Vec<Act> {
    let act = |a| match a {
        Ask::Act(p, act) if p == pull() => Some(act),
        _ => None,
    };
    asked(sent).into_iter().filter_map(act).collect()
}

#[test]
fn arrows_go_from_row_to_row_and_enter_opens_the_one_they_are_on() {
    let (mut rt, _sent) = window(&[row_json(""), row_json(r#""number":234"#), row_json(r#""number":235"#)]);
    for key in [Key::Tab, Key::Down, Key::Down, Key::Up, Key::Enter] {
        rt.key(KeyEvent {
            key,
            mods: Default::default(),
        });
        draw(&mut rt);
    }
    let next = super::Name::Known(Pull {
        number: 234,
        ..pull()
    });
    assert_eq!(rt.state.screens.pulls.bots[&bot()].route.open, Some(next));
}

#[test]
fn a_card_that_is_gone_asks_for_no_more_frames() {
    let (mut rt, _sent) = window(&[row_json("")]);
    let change = r#"{"changes":[{"changeId":"X1","repo":"acme/storefront","prNumber":233,"branch":"b","state":"ci","createdAt":"2026-12-01T00:00:00Z","updatedAt":"2026-12-01T00:00:00Z"}]}"#;
    let train = |rt: &mut Runtime<App>, state: &str| {
        let change = of::<Changes>(&change.replace("\"ci\"", &format!("\"{state}\"")));
        hear(&mut rt.state, Heard::Train(bot(), Ok(change.changes)));
        draw(rt);
    };
    rt.window_focus(true);
    train(&mut rt, "ci");
    let wakes = |s: &App| {
        let mut tx = Tx::default();
        s.screens.pulls.band.tick(0.0, &mut tx);
        tx.has_arming_wakes()
    };
    assert!(wakes(&rt.state), "CI's band moves while it is in sight");
    // Its page takes the list's place.
    open(&mut rt);
    assert!(!wakes(&rt.state));
    super::open(&mut rt.state, None, &mut Tx::default());
    draw(&mut rt);
    assert!(wakes(&rt.state), "and again once it is back");
    // CI is done: the card stays, without its band.
    train(&mut rt, "merging");
    assert!(!wakes(&rt.state));
    train(&mut rt, "ci");
    assert!(wakes(&rt.state));
}

#[test]
fn others_that_are_read_dont_push_out_the_changes_on_show() {
    let (mut rt, _sent) = window(&[row_json("")]);
    open(&mut rt);
    let s = &mut rt.state;
    let files = r#"{"files":[{"path":"a.rs","status":"modified","additions":1,"deletions":0}],"total":1}"#;
    hear(s, Heard::Files(pull(), 0, Ok(of::<Files>(files))));
    for number in 1000..1040 {
        let other = Pull { number, ..pull() };
        hear(s, Heard::Files(other.clone(), 0, Ok(of::<Files>(files))));
        hear(s, Heard::One(other, Err("no".into())));
    }
    let with: Vec<_> = (s.screens.pulls.kept.iter())
        .filter(|k| k.1.has_changes())
        .map(|k| k.0.number)
        .collect();
    assert_eq!(with, [233, 1036, 1037, 1038, 1039]);
}

#[test]
fn what_merges_now_keeps_its_time_inside_the_narrowest_panel() {
    let (mut rt, _sent) = window(&[row_json(""), row_json(r#""number":234"#)]);
    let change = |n: u32| {
        format!(
            r#"{{"changeId":"X{n}","repo":"acme/storefront","prNumber":{n},"branch":"b","state":"ci","createdAt":"2026-12-11T10:00:00Z","updatedAt":"2026-12-11T10:00:00Z"}}"#
        )
    };
    let train = format!(r#"{{"changes":[{},{}]}}"#, change(233), change(234));
    hear(&mut rt.state, Heard::Train(bot(), Ok(of::<Changes>(&train).changes)));
    let mut since = |width: f32| {
        rt.set_viewport((width, 844.0), 1.0);
        draw(&mut rt);
        let name = |part: &str| format!("moving.acme/storefront#233.{part}");
        let at = |part: &str| rt.presented(&name(part)).expect("its part").0;
        let ([_, stage, ..], [x, y, w, _]) = (at("stage"), at("since"));
        assert!(x >= 0.0 && x + w <= width, "{x} and {w} in {width}");
        y - stage
    };
    assert!(since(420.0) < 8.0, "on the stage's own line where it has the room");
    assert!(since(290.0) > 8.0, "else below it");
}

#[test]
fn a_person_marks_it_urgent_and_a_refusal_says_why() {
    let queued = queue("queued");
    let (mut rt, sent) = window(&[row_json(&queued)]);
    open(&mut rt);
    hear(&mut rt.state, Heard::One(pull(), Ok(Box::new(of(&one_json(&queued, ""))))));
    draw(&mut rt);
    press(&mut rt, "pull.urgent");
    // Pressed twice it is said once.
    press(&mut rt, "pull.urgent");
    assert_eq!(acts(&sent), [Act::Urgent(true)]);
    let why = "Only a person can do that. Ask one.";
    hear(&mut rt.state, Heard::Did(pull(), Act::Urgent(true), Err(why.into())));
    assert!(rt.state.toast.is_some());
    draw(&mut rt);
    press(&mut rt, "pull.urgent");
    assert_eq!(acts(&sent), [Act::Urgent(true)]);
    hear(&mut rt.state, Heard::Did(pull(), Act::Urgent(true), Ok(())));
    let urgent = format!(r#""urgent":true,{queued}"#);
    hear(&mut rt.state, Heard::One(pull(), Ok(Box::new(of(&one_json(&urgent, ""))))));
    draw(&mut rt);
    press(&mut rt, "pull.urgent");
    assert_eq!(acts(&sent), [Act::Urgent(false)]);
}

#[test]
fn a_review_that_stopped_takes_one_answer() {
    let (mut rt, sent) = window(&[row_json(STOPPED)]);
    open(&mut rt);
    hear(&mut rt.state, Heard::One(pull(), Ok(Box::new(of(&one_json(STOPPED, ""))))));
    draw(&mut rt);
    press(&mut rt, "pull.choice.round");
    press(&mut rt, "pull.choice.merge");
    let round = Act::Choose {
        choice: "round".into(),
        revision: Some("r1".into()),
    };
    assert_eq!(acts(&sent), std::slice::from_ref(&round));
    // Refused, the choices are there again.
    hear(&mut rt.state, Heard::Did(pull(), round, Err("no".into())));
    draw(&mut rt);
    press(&mut rt, "pull.choice.merge");
    assert_eq!(acts(&sent).len(), 1);
}

#[test]
fn other_reviewers_are_asked_for_as_they_stand_and_only_of_what_was_seen() {
    let (mut rt, sent) = window(&[row_json(REVIEWING)]);
    open(&mut rt);
    let read = |assigned: &str| Heard::One(pull(), Ok(Box::new(of(&one_json(REVIEWING, assigned)))));
    hear(&mut rt.state, read(ASSIGNED));
    draw(&mut rt);
    let problem = |rt: &Runtime<App>| {
        let p = &rt.state.screens.pulls;
        let now = p.kept(&pull()).and_then(|k| k.one.as_ref()?.assigned.as_ref());
        p.amend.as_ref().expect("no dialog").problem(now.expect("no reviewers"), true)
    };
    press(&mut rt, "pull.reviewers");
    hear(&mut rt.state, read(ASSIGNED));
    draw(&mut rt);
    let says = "Replace or remove unavailable reviewers.";
    assert_eq!(problem(&rt).as_deref(), Some(says));
    press(&mut rt, "pull.reviewer.0.remove");
    assert_eq!(problem(&rt), None);
    // The last one can't go.
    assert!(rt.presented("pull.reviewer.0.remove").is_none());
    press(&mut rt, "pull.reviewers.cancel");
    assert_eq!(acts(&sent), []);

    press(&mut rt, "pull.reviewers");
    hear(&mut rt.state, read(ASSIGNED));
    draw(&mut rt);
    press(&mut rt, "pull.reviewer.0.remove");
    press(&mut rt, "pull.reviewers.go");
    let astra = Slot {
        model: "gpt-6.3-astra".into(),
        effort: "high".into(),
    };
    let want = Act::Reviewers {
        head: "abc".into(),
        revision: "first".into(),
        reviewers: vec![astra],
    };
    assert_eq!(acts(&sent), std::slice::from_ref(&want));
    hear(&mut rt.state, Heard::Did(pull(), want, Ok(())));
    draw(&mut rt);
    assert!(rt.presented("pull.reviewers.go").is_none());

    // Somebody else was faster: what was meant for the reviewers before isn't sent.
    press(&mut rt, "pull.reviewers");
    hear(&mut rt.state, read(&ASSIGNED.replace("first", "second")));
    draw(&mut rt);
    let says = "This change has been updated. Reopen to see the latest reviewers.";
    assert_eq!(problem(&rt).as_deref(), Some(says));
    press(&mut rt, "pull.reviewers.go");
    assert_eq!(acts(&sent), []);
}

#[test]
fn it_shows_what_the_list_knows_then_the_rest_and_its_changes_without_a_wait() {
    let (mut rt, sent) = window(&[row_json("")]);
    open(&mut rt);
    assert!(rt.presented("pull.page.acme/storefront#233").is_some());
    assert!(asked(&sent).contains(&Ask::Open(Some((bot(), pull())), false)));
    hear(&mut rt.state, Heard::One(pull(), Err("no".into())));
    draw(&mut rt);
    press(&mut rt, "pull.retry");
    assert_eq!(asked(&sent), [Ask::Read(Read::One(pull()))]);

    hear(&mut rt.state, Heard::One(pull(), Ok(Box::new(of(&one_json("", ""))))));
    assert_eq!(asked(&sent), [Ask::Read(Read::Files(pull(), 0))]);
    let files = r#"{"headSha":"abc","total":2,"files":[{"path":"logo.png","status":"modified","additions":0,"deletions":0},{"path":"src/pay.ts","status":"modified","additions":1,"deletions":0,"diffLines":2}]}"#;
    hear(&mut rt.state, Heard::Files(pull(), 0, Ok(of::<Files>(files))));
    let lines = Read::Diff(pull(), "src/pay.ts".into(), 0);
    assert_eq!(asked(&sent), [Ask::Read(lines)]);
    let diff = r#"{"headSha":"abc","total":2,"lines":[{"kind":"hunk","old":1,"new":1,"text":""},{"kind":"add","new":1,"text":"const paid = true;"}]}"#;
    let diff = || Ok(of::<Diff>(diff));
    hear(&mut rt.state, Heard::Diff(pull(), "src/pay.ts".into(), 0, diff()));
    press(&mut rt, "pull.changes");
    // A file with nothing to show, then one with its two lines.
    for key in ["pd.0", "pd.1", "pd.1.1"] {
        assert!(rt.presented(key).is_some(), "no {key}");
    }
    assert!(<super::State as screens::Part>::wide(&rt.state, Tab::Shipping));
    assert_eq!(asked(&sent), [Ask::Open(Some((bot(), pull())), true)]);
    // Back goes a step at a time.
    let mut back = || {
        let went = <super::State as screens::Part>::back(&mut rt.state, Tab::Shipping, &mut Tx::default());
        (went, <super::State as screens::Part>::wide(&rt.state, Tab::Shipping))
    };
    assert_eq!([back(), back(), back()], [(true, false), (true, false), (false, false)]);
}

#[test]
fn one_files_lines_show_in_a_page_of_somebody_elses() {
    let (link, sent) = channel();
    let mut s = App {
        link: Some(link),
        ..App::default()
    };
    s.apply(Event::Conn(Conn::Live {
        hub: "https://hub.example".into(),
        protocol: 1,
    }));
    let view = |s: &App, cx: &mut Cx<App>| {
        let diff = super::diff(s, cx, "acme/storefront", 233, "src/pay.ts");
        rune::col().w_full().child(diff)
    };
    let mut rt = Runtime::new(s, view, (420.0, 400.0), Env::new(false, 1.0));
    draw(&mut rt);
    let first = || Ask::Read(Read::Diff(pull(), "src/pay.ts".into(), 0));
    assert_eq!(asked(&sent), [first()], "drawn, it reads its lines once");
    let heard = |answer| Heard::Diff(pull(), "src/pay.ts".into(), 0, answer);
    hear(&mut rt.state, heard(Err("no".into())));
    draw(&mut rt);
    press(&mut rt, "diff.retry.src/pay.ts");
    assert_eq!(asked(&sent), [first()]);
    let diff = r#"{"headSha":"abc","total":1,"lines":[{"kind":"add","new":1,"text":"const paid = true;"},{"kind":"add","new":2,"text":"    LONG"},{"kind":"context","new":3,"text":"}"}]}"#;
    // Longer than the room after its indent, and shorter than two lines of it.
    let long = "word".repeat(12);
    let diff = diff.replace("\"total\":1", "\"total\":3").replace("LONG", &long);
    hear(&mut rt.state, heard(Ok(of::<Diff>(&diff))));
    draw(&mut rt);
    assert!(rt.presented("diff.retry.src/pay.ts").is_none());
    assert_eq!(asked(&sent), []);
    let [x, y, w, h] = rt.presented("diff.rows").expect("its lines").0;
    assert_eq!(h, 4.0 * 18.0, "a long word starts on the line of its indent");
    rt.pointer_down(x + 100.0, y + 4.0);
    rt.pointer_move(x + w - 4.0, y + h - 4.0);
    rt.pointer_up(x + w - 4.0, y + h - 4.0);
    let copied = rt.selected_text().unwrap_or_default();
    assert!(copied.ends_with(&format!(";\n    {long}\n}}")), "a copy has its indent: {copied}");
}

#[test]
fn a_card_in_a_chat_reads_through_the_same_door() {
    let (mut rt, sent) = window(&[]);
    asked(&sent);
    let s = &mut rt.state;
    let repo = pull().repo;
    super::want(s, &repo, 233);
    super::want(s, &repo, 233);
    assert_eq!(asked(&sent), [Ask::Cards(vec![pull()])]);
    assert!(super::known(s, &repo, 233).is_none());
    hear(s, Heard::One(pull(), Err("no".into())));
    assert_eq!(super::known(s, &repo, 233).map(|k| k.is_err()), Some(true));
    hear(s, Heard::One(pull(), Ok(Box::new(of(&one_json("", ""))))));
    let title = super::known(s, &repo, 233).and_then(|k| Some(k.ok()?.row.title.as_str()));
    assert_eq!(title, Some("Stop charging twice on retry"));
    // As many as a chat shows at once are kept true, not each it ever showed.
    (0..60).for_each(|n| super::want(s, &repo, n));
    assert_eq!(s.screens.pulls.cards.len(), super::CARDS);
    <super::State as screens::Part>::bot(s);
    assert_eq!(asked(&sent).last(), Some(&Ask::Cards(Vec::new())));
}

#[test]
fn cards_that_are_read_push_out_neither_each_other_nor_the_changes_on_show() {
    let (mut rt, _sent) = window(&[]);
    let s = &mut rt.state;
    let repo = pull().repo;
    s.screens.pulls.opened.0 = Some((bot(), pull()));
    let files = r#"{"files":[{"path":"a.rs","status":"modified","additions":1,"deletions":0}],"total":1}"#;
    hear(s, Heard::Files(pull(), 0, Ok(of::<Files>(files))));
    let cards = super::CARDS as u32;
    (0..cards).for_each(|n| super::want(s, &repo, n));
    for number in (0..cards).chain(1000..1040) {
        let repo = repo.clone();
        hear(s, Heard::One(Pull { repo, number }, Err("no".into())));
    }
    assert!((0..cards).all(|n| super::known(s, &repo, n).is_some()));
    let kept = &s.screens.pulls.kept;
    assert_eq!(kept.len(), super::KEEP);
    let open = kept.iter().find(|k| k.0 == pull()).expect("the open one");
    assert_eq!(open.1.changes.files.len(), 1);
}

#[test]
fn a_lone_cards_checks_are_read_when_its_tab_comes_after_it() {
    let (mut rt, sent) = window(&[row_json("")]);
    let s = &mut rt.state;
    screens::tab(s, Some(Tab::Agents));
    let change = r#"{"changes":[{"changeId":"X1","repo":"acme/storefront","prNumber":233,"branch":"b","state":"ci","createdAt":"2026-12-01T00:00:00Z","updatedAt":"2026-12-01T00:00:00Z"}]}"#;
    hear(s, Heard::Train(bot(), Ok(of::<Changes>(change).changes)));
    asked(&sent);
    screens::tab(s, Some(Tab::Shipping));
    assert_eq!(asked(&sent), [Ask::Read(Read::One(pull()))]);
}

#[test]
fn a_page_shows_who_is_at_work_on_it_and_nobody_who_is_done() {
    use link::calls::agents::{self, AgentsIn};
    let (mut rt, sent) = window(&[row_json("")]);
    open(&mut rt);
    let one = |id: &str, status: &str, number: u32| {
        format!(
            r#"{{"laneId":"{id}","title":"{id}","role":"review","status":"{status}","projectRef":{{"machineId":"{}","projectId":"{}"}},"projectTitle":"Shop","pr":{{"repo":"Acme/Storefront","number":{number},"state":"open","url":"https://github.com/acme/storefront/pull/{number}"}}}}"#,
            bot().machine,
            bot().project
        )
    };
    let rows = [one("on", "working", 233), one("done", "done", 233), one("other", "working", 234)];
    let rows = of::<AgentsIn>(&format!(r#"{{"agents":[{}]}}"#, rows.join(","))).agents;
    assert_eq!(rows.len(), 3);
    asked(&sent);
    let all = agents::Heard::Agents {
        of: None,
        rows,
        old: false,
        ahead: 0,
    };
    rt.state.apply(Event::Heard(link::calls::Heard::Agents(all)));
    draw(&mut rt);
    let shown = ["on", "done", "other"].map(|id| rt.presented(&format!("a.{id}")).is_some());
    assert_eq!(shown, [true, false, false]);
    assert_eq!(asked(&sent), [], "the panel's own list, not a read more");
}
