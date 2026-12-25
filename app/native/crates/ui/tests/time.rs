//! Where the time went, as a person looks at it: the figures come, are compared, and lead to the steps behind them.

use std::sync::Arc;
use std::sync::mpsc::{Receiver, channel};

use link::calls::settings::{About, Heard as Told};
use link::calls::time::{Ask, Figures, Findings, Heard, List, Scope, Show, Step, Steps, Whole};
use link::calls::{self};
use link::conn::CallError;
use link::json::Json;
use link::model::{Command, Conn, Event, Machine};
use link::wire::Wire;
use rune::{Env, Key, KeyEvent, Mods, Runtime};
use ui::State;
use ui::screens::Screen;
use ui::screens::time as page;

/// 2026-10-19, 12:00 UTC.
const NOW: i64 = 1_792_411_200_000;
const MINUTE: i64 = 60_000;

fn read<T: Wire>(text: &str) -> T {
    T::wire(Json::parse(text.as_bytes()).expect("json")).expect("an answer")
}

/// `minutes` of commands, and as many of waiting on the person.
fn figures(minutes: i64) -> Figures {
    let ms = minutes * MINUTE;
    let kinds = |cat: &str, kind: &str| {
        format!(r#"{{"cat":"{cat}","ms":{ms},"kinds":[{{"kind":"{kind}","ms":{ms},"n":3}}]}}"#)
    };
    read(&format!(
        r#"{{"agentMs":{},"wallMs":{ms},"byCategory":[{},{}],"ciChecks":[],"byProfile":[],
        "repeated":[],"topCommands":[],"humanWait":{{"n":3,"totalMs":{ms}}},"coverage":{{"complete":true,"gaps":[]}},
        "retentionDays":90,"storedBytes":0}}"#,
        2 * ms,
        kinds("tools", "tool.bash"),
        kinds("human", "wait.request"),
    ))
}

fn step(id: u64, minute: i64) -> Step {
    let start = NOW - 60 * MINUTE + minute * MINUTE;
    read(&format!(
        r#"{{"id":{id},"kind":"tool.bash","cat":"tools","lane":"task:{id}","startMs":{start},"endMs":{},
        "status":"ok","label":"bun test","machineId":"devbox","threadId":"t","itemId":"i{id}"}}"#,
        start + MINUTE
    ))
}

struct Window {
    rt: Runtime<State>,
    sent: Receiver<Command>,
    at: f64,
}

impl Window {
    fn new() -> Window {
        Window::picked("{}")
    }

    /// Opened with these filters kept from before.
    fn picked(filters: &str) -> Window {
        let (link, sent) = channel();
        let mut s = State {
            link: Some(link),
            conn: Conn::Live {
                hub: String::new(),
                protocol: 1,
            },
            ..State::default()
        };
        s.shell.now = Some(NOW);
        s.shell.keep("time.filters", filters);
        s.turn(Screen::Time);
        let rt = Runtime::new(s, ui::view, (1300.0, 900.0), Env::new(false, 1.0));
        Window { rt, sent, at: 0.0 }
    }

    fn asked(&self) -> Vec<Ask> {
        let ask = |c| match c {
            Command::Ask(calls::Ask::Time(ask)) => Some(ask),
            _ => None,
        };
        self.sent.try_iter().filter_map(ask).collect()
    }

    fn show(&self) -> Show {
        let last = self.asked().into_iter().rev().find_map(|a| match a {
            Ask::Show(show) => show,
            _ => None,
        });
        last.expect("the page asks for what it shows")
    }

    fn hear(&mut self, heard: Heard) {
        let heard = calls::Heard::Time(heard);
        self.rt.update(|s, _| s.apply(Event::Heard(heard)));
        self.later();
    }

    fn later(&mut self) {
        for _ in 0..4 {
            self.at += 0.25;
            let now = self.at;
            self.rt.update(|s, tx| {
                ui::poll(s, now, tx);
            });
            self.rt.frame(now);
        }
    }

    fn at(&self, key: &str) -> Option<[f32; 4]> {
        self.rt.presented(key).map(|p| p.0)
    }

    /// Where these words stand.
    fn words(&self, words: &str) -> Option<[f32; 4]> {
        let all = self.rt.elements().into_iter();
        let mut said = all.filter(|e| e.text.as_ref().is_some_and(|t| t.contains(words)));
        said.next().map(|e| e.rect)
    }

    fn press(&mut self, key: &str) {
        let (x, y) = self.along(key, 0.5);
        self.rt.pointer_down(x, y);
        self.rt.pointer_up(x, y);
        self.later();
    }

    /// The point this far along something.
    fn along(&self, key: &str, share: f32) -> (f32, f32) {
        let [x, y, w, h] = self.at(key).unwrap_or_else(|| panic!("{key} is there"));
        (x + w * share, y + h / 2.0)
    }

    fn key(&mut self, key: Key) {
        let mods = Mods::default();
        self.rt.key(KeyEvent { key, mods });
        self.later();
    }

    fn on_work() -> Window {
        Window::on_work_with("{}")
    }

    /// On one piece of work, whose three commands ran in the first, the middle and the last of its 90 minutes.
    fn on_work_with(filters: &str) -> Window {
        let mut w = Window::picked(filters);
        w.rt.update(|s, _| page::of_order(s, Some("order".into())));
        w.later();
        let want = w.show().want;
        w.hear(Heard::Figures(want, Ok(Arc::new(figures(30)))));
        assert!(w.at(COMMANDS).is_none(), "work opens on its timeline");
        w.hear(steps(vec![long(1, 0), long(2, 40), long(3, 80)], true));
        w.asked();
        w
    }
}

/// Figures of one piece of work: the second of its commands alone was on the critical path; steps are kept from `since`.
fn with_path(since: i64) -> Figures {
    let mut f = figures(30);
    let start = long(1, 0).start;
    f.path = Some(read(&format!(
        r#"{{"startMs":{start},"endMs":{},"nothingRunningMs":0,"offPathMs":0,"segmentsTruncated":false,
        "totals":[{{"cat":"tools","ms":600000,"kinds":[{{"kind":"tool.bash","ms":600000,"n":1}}]}}],
        "segments":[{{"cat":"tools","kind":"tool.bash","spanId":2,"startMs":{},"endMs":{}}}]}}"#,
        start + 90 * MINUTE,
        start + 40 * MINUTE,
        start + 50 * MINUTE,
    )));
    f.coverage.since = Some(link::wire::Time(since));
    f
}

/// Ten minutes from `minute` on.
fn long(id: u64, minute: i64) -> Step {
    let mut step = step(id, minute - 60);
    (step.lane, step.end) = ("task:1".into(), Some(step.start + 10 * MINUTE));
    step
}

fn steps(steps: Vec<Step>, whole: bool) -> Heard {
    let coverage = read(r#"{"complete":true,"gaps":[]}"#);
    let read = NOW;
    Heard::Steps(
        "order".into(),
        Ok(Steps {
            steps,
            whole,
            coverage,
            read,
        }),
    )
}

fn sent(steps: Vec<Step>) -> Arc<List> {
    Arc::new(List {
        steps,
        ..List::default()
    })
}

fn findings(found: &str) -> Arc<Findings> {
    Arc::new(read(&format!(r#"{{"insights":{found}}}"#)))
}

const COMMANDS: &str = "time.part/Commands";
/// Everything a person sees after a press is where it stays, one frame later.
#[test]
fn a_press_shows_the_next_page_at_once() {
    let mut w = Window::new();
    let show = w.show();
    w.hear(Heard::Figures(show.want, Ok(Arc::new(figures(30)))));
    for (press, seen, gone) in [
        ("factory.tabs/Output", "factory.range", COMMANDS),
        ("factory.tabs/Agent time", COMMANDS, "factory.range"),
        ("time.tab/Insights", "time.tab/Insights", COMMANDS),
    ] {
        let (x, y) = w.along(press, 0.5);
        w.rt.pointer_down(x, y);
        w.rt.pointer_up(x, y);
        w.rt.frame(0.01);
        w.rt.frame(0.01);
        let first = w.at(seen);
        assert!(first.is_some(), "{seen} after {press}");
        assert!(w.at(gone).is_none(), "{gone} goes at once with {press}");
        w.later();
        assert_eq!(first, w.at(seen), "{press} moves nothing");
    }
}

const LANE: &str = "time.track/0";

#[test]
fn a_part_leads_to_its_steps_in_the_order_they_happened() {
    let mut w = Window::new();
    let show = w.show();
    assert_eq!(show.want.scope, Scope::All);
    assert_eq!(
        show.want.until.unwrap_or(NOW) - show.want.since,
        7 * 24 * 60 * MINUTE
    );
    w.later();
    assert!(w.at(COMMANDS).is_none(), "nothing is known yet");
    w.hear(Heard::Figures(show.want, Ok(Arc::new(figures(30)))));
    w.press(COMMANDS);
    let (want, pick) = match w.asked().pop() {
        Some(Ask::List(want, pick)) => (want, pick),
        other => panic!("the steps are asked for: {other:?}"),
    };
    assert_eq!(pick.kinds, ["tool.bash", "git"]);
    let steps = vec![step(1, 20), step(2, 5), step(3, 40)];
    w.hear(Heard::List(want, pick, Ok(sent(steps))));
    let y = |id: u64| w.at(&format!("time.step/{id}")).expect("a step")[1];
    assert!(y(2) < y(1) && y(1) < y(3));
    w.key(Key::Escape);
    assert!(w.at("time.step/1").is_none(), "Esc closes the list");
}

#[test]
fn the_last_figures_stay_while_the_next_come_or_do_not() {
    let mut w = Window::new();
    let show = w.show();
    w.hear(Heard::Figures(show.want, Ok(Arc::new(figures(30)))));
    let alone = w.at(COMMANDS).expect("the part");
    w.press("time.compare");
    let next = w.show();
    let before = next.before.expect("the period before is asked for");
    assert_eq!(before.1, next.want.since);
    assert!(w.at(COMMANDS).is_some(), "the figures don't go away for it");
    let was = next.want.over(before);
    w.hear(Heard::Figures(was, Err(CallError::offline())));
    w.hear(Heard::Figures(next.want.clone(), Err(CallError::offline())));
    assert_eq!(w.at(COMMANDS).map(|r| r[1]), Some(alone[1]));
    assert!(w.at("time.reread").is_some(), "and it can be tried again");
}

#[test]
fn choosing_a_piece_of_work_asks_for_it_alone() {
    let mut w = Window::new();
    w.show();
    w.rt.update(|s, _| page::of_order(s, Some("order".into())));
    assert_eq!(w.show().want.scope, Scope::Order("order".into()));
    w.rt.update(|s, _| page::of_order(s, None));
    assert_eq!(w.show().want.scope, Scope::All);
    w.rt.update(|s, _| s.turn(Screen::Chat));
    assert!(
        w.asked().iter().any(|a| matches!(a, Ask::Show(None))),
        "a page left is read no more"
    );
}

#[test]
fn the_page_opens_by_its_own_command_and_no_other() {
    use ui::commands::{Command as Named, run};
    let mut w = Window::new();
    w.rt.update(|s, _| s.turn(Screen::Chat));
    w.rt.update(|s, tx| {
        run(s, Named::Find, tx);
    });
    assert!(w.rt.state.screen == Screen::Chat);
    w.rt.update(|s, tx| {
        run(s, Named::AgentTime, tx);
    });
    assert!(w.rt.state.screen == Screen::Time);
}

#[test]
fn a_bar_says_what_it_is_and_leads_to_its_transcript() {
    let mut w = Window::on_work();
    let (x, y) = w.along(LANE, 0.5);
    w.rt.pointer_move(x, y);
    w.later();
    assert!(w.at("time.card").is_some());
    let (off, _) = w.along(LANE, 0.3);
    w.rt.pointer_move(off, y);
    w.later();
    assert!(w.at("time.card").is_none(), "nothing ran there");
    w.press(LANE);
    match w.asked().pop() {
        Some(Ask::Around(at)) => assert_eq!(at.item, "i2"),
        other => panic!("the transcript is asked for: {other:?}"),
    }
}

#[test]
fn a_drag_looks_closer_and_esc_goes_back_out() {
    let mut w = Window::on_work();
    let ((a, y), (b, _)) = (w.along(LANE, 0.3), w.along(LANE, 0.7));
    w.rt.pointer_down(a, y);
    w.rt.pointer_move(b, y);
    w.rt.pointer_up(b, y);
    w.later();
    assert!(w.at("time.whole").is_some(), "a closer look");
    assert!(w.asked().is_empty(), "a drag isn't a press");
    // The first step's place is empty now: the one in the middle has more than the row to itself.
    let (x, y) = w.along(LANE, 0.05);
    w.rt.pointer_move(x, y);
    w.later();
    assert!(w.at("time.card").is_none());
    w.key(Key::Escape);
    assert!(w.at("time.whole").is_none());
}

#[test]
fn a_part_of_one_piece_of_work_is_lit_where_it_ran() {
    let mut w = Window::on_work();
    w.press("time.tab/Breakdown");
    w.press(COMMANDS);
    assert!(w.at(LANE).is_some() && w.at("time.lit.clear").is_some());
    w.press("time.lit.list");
    assert!(w.at("time.step/1").is_some());
    assert!(w.asked().is_empty(), "they are all here already");
    w.key(Key::Escape);
    assert!(
        w.at("time.lit.clear").is_some(),
        "Esc closes the list alone"
    );
    w.key(Key::Escape);
    assert!(w.at("time.lit.clear").is_none() && w.at(LANE).is_some());
}

#[test]
fn the_timeline_stays_when_its_next_steps_fail_and_goes_with_its_work() {
    let mut w = Window::on_work();
    let failed = Heard::Steps("order".into(), Err(CallError::offline()));
    w.hear(failed);
    assert!(w.at(LANE).is_some());
    let other = Heard::Steps("another".into(), Err(CallError::offline()));
    w.hear(other);
    assert!(w.at(LANE).is_some());
    // A step that went on takes its own place; it isn't a second one.
    w.hear(steps(vec![long(3, 95)], true));
    assert!(w.at(LANE).is_some() && w.at("time.track/1").is_none());
    w.rt.update(|s, _| page::of_order(s, None));
    w.later();
    assert!(w.at(LANE).is_none());
}

#[test]
fn a_lane_is_looked_at_by_its_name_in_the_smallest_window_too() {
    let mut w = Window::on_work();
    w.rt.set_viewport((900.0, 560.0), 1.0);
    w.later();
    let [x, _, width, _] = w.at(LANE).expect("the lane");
    assert!(width > 200.0 && x + width <= 900.0);
    w.rt.update(|_, tx| {
        tx.focus("time.lane/task:1", true);
    });
    w.later();
    assert!(w.at("time.card").is_some(), "the focus reads it as well");
}

#[test]
fn steps_that_come_after_their_work_was_left_are_there_when_it_opens_again() {
    let mut w = Window::on_work();
    w.rt.update(|s, _| page::of_order(s, None));
    w.hear(steps(vec![long(4, 60)], true));
    w.rt.update(|s, _| page::of_order(s, Some("order".into())));
    w.later();
    assert!(w.at(LANE).is_some(), "its steps aren't sent again");
    w.press("time.tab/Breakdown");
    w.press(COMMANDS);
    w.press("time.lit.list");
    for id in 1..=4 {
        assert!(w.at(&format!("time.step/{id}")).is_some(), "step {id}");
    }
}

#[test]
fn a_part_of_the_critical_path_leads_to_the_paths_own_steps() {
    let mut w = Window::on_work();
    let scope = Scope::Order("order".into());
    w.rt.update(|s, _| page::of_order(s, Some("order".into())));
    let want = w.show().want;
    assert_eq!(want.scope, scope);
    w.hear(Heard::Figures(want, Ok(Arc::new(with_path(0)))));
    w.press("time.tab/Breakdown");
    w.press("time.path/Commands");
    w.press("time.lit.list");
    assert!(w.at("time.step/2").is_some());
    assert!(w.at("time.step/1").is_none() && w.at("time.step/3").is_none());
}

#[test]
fn work_begun_after_the_oldest_kept_step_misses_none() {
    let start = long(1, 0).start;
    for (since, missing) in [(start - MINUTE, false), (start + MINUTE, true)] {
        let mut w = Window::on_work();
        w.rt.update(|s, _| page::of_order(s, Some("order".into())));
        let want = w.show().want;
        w.hear(Heard::Figures(want, Ok(Arc::new(with_path(since)))));
        w.press("time.tab/Breakdown");
        assert_eq!(w.at("time.missing").is_some(), missing);
    }
}

#[test]
fn what_was_lit_or_open_goes_with_its_work() {
    let mut w = Window::on_work();
    w.press("time.tab/Breakdown");
    w.press(COMMANDS);
    w.press("time.lit.list");
    w.rt.update(|s, _| page::of_order(s, None));
    w.later();
    assert!(w.at("time.step/1").is_none(), "the list");
    w.rt.update(|s, _| page::of_order(s, Some("order".into())));
    w.later();
    assert!(w.at(LANE).is_some() && w.at("time.lit.clear").is_none());
}

#[test]
fn findings_that_cannot_be_read_anew_say_so() {
    let mut w = Window::new();
    let show = w.show();
    w.hear(Heard::Figures(show.want, Ok(Arc::new(figures(30)))));
    w.press("time.tab/Insights");
    let show = w.show();
    let found = |answer| Heard::Findings(show.want.clone(), show.before, answer);
    w.hear(found(Ok(findings("[]"))));
    assert!(w.at("time.reread").is_none());
    w.hear(found(Err(CallError::offline())));
    assert!(w.at("time.reread").is_some());
}

#[test]
fn no_machine_is_picked_on_a_bot_or_a_piece_of_work() {
    let bot = r#"{"machine":"devbox","project":{"machineId":"m","projectId":"p"}}"#;
    let on_bot = || Window::picked(bot);
    let on_work = || Window::on_work_with(r#"{"machine":"devbox"}"#);
    // One window at a time: several are more than a test's stack holds.
    for open in [&on_bot as &dyn Fn() -> Window, &on_work] {
        let mut w = open();
        w.later();
        let [x, y, ..] = w.words("All machines").expect("it narrows to none");
        w.rt.pointer_down(x + 4.0, y + 4.0);
        w.rt.pointer_up(x + 4.0, y + 4.0);
        w.later();
        assert!(w.rt.state.menu.is_none(), "and can't be picked");
    }
}

#[test]
fn a_machine_picked_narrows_all_work_to_it() {
    let mut on_all = Window::picked(r#"{"machine":"devbox"}"#);
    assert_eq!(on_all.show().want.scope, Scope::Machine("devbox".into()));
    on_all.later();
    assert!(on_all.words("devbox").is_some());
    on_all.press("time.machine");
    assert!(on_all.rt.state.menu.is_some());
}

#[test]
fn a_cloud_workspace_offers_only_machines_that_are_someones() {
    let mut w = Window::new();
    let about = About {
        without: vec!["a call".into()],
        ..About::default()
    };
    let hosted = Machine {
        id: "hosted".into(),
        ..Machine::default()
    };
    w.rt.update(|s, _| {
        s.apply(Event::Heard(calls::Heard::Settings(Told::About(about))));
        (s.known, s.machines) = (true, vec![hosted]);
    });
    w.later();
    assert!(w.at("time.role").is_some() && w.at("time.machine").is_none());
    let own = Machine {
        id: "devbox".into(),
        ..Machine::default()
    };
    w.rt.update(|s, _| s.machines.push(own));
    w.later();
    w.press("time.machine");
    assert!(w.words("fleetd’s computers").is_some());
}

#[test]
fn a_workspace_that_cannot_narrow_to_a_role_is_said_to_show_every_one() {
    let mut w = Window::picked(r#"{"role":"reviewer"}"#);
    let show = w.show();
    w.hear(Heard::Figures(show.want, Ok(Arc::new(figures(30)))));
    w.press("time.tab/Insights");
    let show = w.show();
    let one = r#"{"rule":"slow_commands","message":"Slow","numbers":[],"spanIds":[7]}"#;
    for (role, every) in [("", true), (r#","role":"reviewer""#, false)] {
        let found = read(&format!(r#"{{"insights":[{one}]{role}}}"#));
        let heard = Heard::Findings(show.want.clone(), show.before, Ok(Arc::new(found)));
        w.hear(heard);
        assert_eq!(w.words("They cover every role").is_some(), every);
    }
    w.press("time.tab/Breakdown");
    w.press(COMMANDS);
    let Some(Ask::List(want, pick)) = w.asked().pop() else {
        panic!("the steps are asked for")
    };
    let list = List {
        steps: vec![step(1, 20)],
        every_role: true,
        ..List::default()
    };
    w.hear(Heard::List(want, pick, Ok(Arc::new(list))));
    assert!(w.words("1 step. They cover every role").is_some());
}

#[test]
fn a_command_or_a_check_is_asked_for_by_its_name() {
    let mut w = Window::new();
    let show = w.show();
    let mut f = figures(30);
    f.commands = vec![read(
        r#"{"label":"bun test","n":2,"totalMs":9000,"p50Ms":4000,"maxMs":5000,"failed":0}"#,
    )];
    f.checks = vec![read(
        r#"{"name":"site","n":2,"totalMs":9000,"p50Ms":4000,"maxMs":5000,"criticalExcessMs":0}"#,
    )];
    w.hear(Heard::Figures(show.want, Ok(Arc::new(f))));
    for (row, label, check) in [
        ("time.command/0", Some("bun test"), None),
        ("time.check/0", None, Some("site")),
    ] {
        w.rt.update(|_, tx| tx.focus(row, true));
        w.later();
        w.key(Key::Enter);
        let Some(Ask::List(_, pick)) = w.asked().pop() else {
            panic!("{row} lists its steps")
        };
        assert_eq!(
            (pick.label.as_deref(), pick.check.as_deref()),
            (label, check)
        );
        w.key(Key::Escape);
    }
}

#[test]
fn what_was_found_in_the_period_before_leads_to_its_steps_there() {
    let mut w = Window::picked(r#"{"compare":true}"#);
    let show = w.show();
    w.hear(Heard::Figures(show.want, Ok(Arc::new(figures(30)))));
    w.press("time.tab/Insights");
    let show = w.show();
    let before = show.before.expect("compared");
    let found = findings(
        r#"[{"rule":"slow_commands","message":"Slow then","numbers":[],"firedIn":"compare","spanIds":[7]},
        {"rule":"slow_commands","message":"Slow now","numbers":[],"firedIn":"current","spanIds":[8]}]"#,
    );
    w.hear(Heard::Findings(show.want.clone(), show.before, Ok(found)));
    for (i, id, want) in [(0, 7, show.want.over(before)), (1, 8, show.want)] {
        w.press(&format!("time.finding/{i}"));
        let Some(Ask::List(asked, pick)) = w.asked().pop() else {
            panic!("its steps are listed")
        };
        assert_eq!((asked, pick.ids), (want, vec![id]));
        w.key(Key::Escape);
    }
}

#[test]
fn a_part_lights_the_steps_of_the_role_picked() {
    let mut w = Window::on_work_with(r#"{"role":"reviewer"}"#);
    let lane = |id: &str, role: &str| {
        format!(
            r#"{{"laneId":"{id}","title":"","role":"{role}","threadRef":{{"machineId":"devbox","threadId":"{id}"}}}}"#
        )
    };
    let whole: Whole = read(&format!(
        r#"{{"order":{{"workstreamId":"order","title":"","projectRef":{{"machineId":"m","projectId":"p"}},
        "lanes":[{},{}],"prs":[]}},"doneLanes":[]}}"#,
        lane("t", "writer"),
        lane("r", "reviewer"),
    ));
    w.hear(Heard::Order(Arc::new(whole)));
    let mut theirs = long(2, 40);
    theirs.thread = Some("r".into());
    w.hear(steps(vec![theirs], true));
    w.press("time.tab/Breakdown");
    w.press(COMMANDS);
    w.press("time.lit.list");
    assert!(w.at("time.step/2").is_some());
    assert!(w.at("time.step/1").is_none() && w.at("time.step/3").is_none());
}
