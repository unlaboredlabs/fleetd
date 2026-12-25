//! Factory as a person uses it: the figures come, a day is looked into, the list of merges is sorted, opened and copied.

use std::sync::Arc;
use std::sync::mpsc::{Receiver, channel};

use link::calls::factory::{Ask, Figures, Heard, Want};
use link::calls::{self};
use link::conn::CallError;
use link::json::Json;
use link::model::{Command, Conn, Event};
use link::wire::Wire;
use rune::{Env, Key, KeyEvent, Mods, Runtime};
use ui::State;
use ui::screens::Screen;

/// 2026-10-19, 12:00 UTC.
const NOW: i64 = 1_792_411_200_000;

/// A week of `n` merges, the first the newest; every one took a minute longer than the one before it.
fn figures(n: usize) -> Figures {
    figures_at(n, n, 0)
}

/// The same `minute` minutes later, with `n` of the last day's `total` merges in the list.
fn figures_at(n: usize, total: usize, minute: usize) -> Figures {
    let days: Vec<String> = (13..=19)
        .map(|d| {
            format!(
                r#"{{"day":"2026-10-{d}","human":[],"notCounted":[],
                "merged":{{"train":{},"fleetdByHand":0,"outside":0,"direct":0}}}}"#,
                if d == 19 { total } else { 0 }
            )
        })
        .collect();
    let merges: Vec<String> = (0..n)
        .map(|i| {
            format!(
                r#"{{"mergedAt":"2026-10-19T11:{:02}:{:02}Z","repo":"github.com/acme/web","prNumber":{},"route":"train",
                "title":"Change {i}","orderToMergedMs":{},"touches":0}}"#,
                59 - i / 60,
                59 - i % 60,
                i + 1,
                (i as i64 + 1) * 60_000,
            )
        })
        .collect();
    let text = format!(
        r#"{{"since":"2026-10-13T00:00:00Z","until":"2026-10-19T12:{minute:02}:00Z","days":[{}],"merges":[{}],"mergesTotal":{total},
        "coverage":{{"repos":[],"stale":[],"invisible":["Work in another editor."]}},"tiles":{{
        "merged":{{"n":{total},"perDay":1,"byRoute":{{"train":{n},"fleetdByHand":0,"outside":0,"direct":0}},"spark":[]}},
        "orderToMerged":{{"n":{n},"fromOpened":0,"noOrder":0,"spark":[]}},
        "human":{{"totalMs":60000,"lowMs":30000,"prs":{n},"outsideTotalMs":0,"outsidePrs":0,"spark":[]}},
        "throughFleetd":{{"n":{n},"lines":[],"spark":[]}}}}}}"#,
        days.join(","),
        merges.join(",")
    );
    Figures::wire(Json::parse(text.as_bytes()).expect("json")).expect("figures")
}

struct Window {
    rt: Runtime<State>,
    sent: Receiver<Command>,
    at: f64,
    want: Want,
}

impl Window {
    fn new(n: usize) -> Window {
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
        s.turn(Screen::Factory);
        let shown = sent.try_iter().find_map(|c| match c {
            Command::Ask(calls::Ask::Factory(Ask::Show(Some(show)))) => Some(show.want),
            _ => None,
        });
        // Tall, so that the list stands in the window without scrolling to it.
        let rt = Runtime::new(s, ui::view, (1300.0, 2000.0), Env::new(false, 1.0));
        let mut w = Window {
            rt,
            sent,
            at: 0.0,
            want: shown.expect("the page asks for what it shows"),
        };
        w.hear(Ok(Arc::new(figures(n))));
        w
    }

    fn hear(&mut self, answer: Result<Arc<Figures>, CallError>) {
        let heard = calls::Heard::Factory(Heard::Figures(self.want.clone(), answer));
        self.rt.update(|s, _| s.apply(Event::Heard(heard)));
        self.later();
    }

    /// What was asked for a column alone, since the last time this was asked.
    fn detail(&self) -> Option<Want> {
        let mut asked = self.sent.try_iter().filter_map(|c| match c {
            Command::Ask(calls::Ask::Factory(Ask::Detail(want))) => Some(want),
            _ => None,
        });
        let first = asked.next();
        assert!(asked.next().is_none(), "asked once");
        first
    }

    fn hear_detail(&mut self, want: Want, figures: Figures) {
        let heard = calls::Heard::Factory(Heard::Figures(want, Ok(Arc::new(figures))));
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

    fn press(&mut self, key: &str) {
        let [x, y, w, h] = self.at(key).unwrap_or_else(|| panic!("{key} is there"));
        let (x, y) = (x + w / 2.0, y + h / 2.0);
        self.rt.pointer_down(x, y);
        self.rt.pointer_up(x, y);
        self.later();
    }

    fn key(&mut self, key: Key) {
        let mods = Mods::default();
        self.rt.key(KeyEvent { key, mods });
        self.later();
    }

    fn row(&self, n: usize) -> Option<[f32; 4]> {
        self.at(&format!("list/github.com/acme/web#{n}"))
    }
}

#[test]
fn the_list_holds_every_merge_but_draws_only_those_near() {
    let mut w = Window::new(900);
    let (first, second) = (w.row(1).expect("the newest"), w.row(2).expect("the next"));
    assert!(first[1] < second[1]);
    assert!(w.row(900).is_none(), "far down, so not drawn");
    w.press("factory.sort/Order to merge");
    w.press("factory.sort/Order to merge");
    assert!(w.row(900).is_some(), "the longest first");
    assert!(w.row(1).is_none());
}

#[test]
fn a_row_opens_with_its_times_and_the_rest_move_down() {
    let mut w = Window::new(5);
    let before = w.row(2).unwrap()[1];
    w.press("list/github.com/acme/web#1/name");
    let open = w.row(2).unwrap()[1];
    assert!(open > before + 20.0, "{open} after {before}");
    w.press("list/github.com/acme/web#1/name");
    assert_eq!(w.row(2).unwrap()[1], before);
}

#[test]
fn copying_says_so() {
    let mut w = Window::new(5);
    w.press("factory.list.copy");
    assert!(w.rt.state.toast.is_some());
}

#[test]
fn figures_that_cannot_be_read_anew_stay() {
    let mut w = Window::new(5);
    w.hear(Err(CallError {
        code: "timeout".into(),
        message: String::new(),
        fix: None,
        reason: None,
    }));
    assert!(w.row(1).is_some());
}

#[test]
fn leaving_ends_the_reading() {
    let mut w = Window::new(1);
    w.rt.update(|s, _| s.turn(Screen::Chat));
    let left = |c| matches!(c, Command::Ask(calls::Ask::Factory(Ask::Show(None))));
    assert!(w.sent.try_iter().any(left));
}

#[test]
fn a_day_is_picked_by_key() {
    let mut w = Window::new(5);
    w.rt.update(|_, tx| tx.focus("factory.lead", true));
    w.later();
    w.key(Key::End);
    w.key(Key::Enter);
    assert!(w.at("factory.list.all").is_some(), "only that day's merges");
    w.press("factory.list.all");
    assert!(w.at("factory.list.all").is_none());
}

#[test]
fn agent_time_is_offered_only_where_it_is_built() {
    let w = Window::new(1);
    let built = ui::screens::has(&ui::screens::Place::Time(None));
    assert_eq!(w.at("factory.tabs/Agent time").is_some(), built);
}

#[test]
fn a_day_is_let_go_of_by_the_same_press_in_place() {
    let mut w = Window::new(5);
    let picked = |w: &Window| w.at("factory.list.all").is_some();
    w.rt.update(|_, tx| tx.focus("factory.lead", true));
    w.later();
    w.key(Key::End);
    for on in [true, false, true] {
        w.key(Key::Enter);
        assert_eq!(picked(&w), on, "by key");
    }
    let mut w = Window::new(5);
    let [x, y, wide, high] = w.at("factory.lead").expect("the chart");
    let (x, y) = (x + wide - 60.0, y + high / 2.0);
    w.rt.pointer_move(x, y);
    w.later();
    for on in [true, false, true] {
        w.rt.pointer_down(x, y);
        w.rt.pointer_up(x, y);
        w.later();
        assert_eq!(picked(&w), on, "by pointer");
        // The same days read anew don't take the day from under the pointer.
        w.hear(Ok(Arc::new(figures(5))));
    }
}

#[test]
fn a_picked_day_follows_the_figures_read_anew() {
    let mut w = Window::new(5);
    w.rt.update(|_, tx| tx.focus("factory.lead", true));
    w.later();
    w.key(Key::End);
    w.key(Key::Enter);
    assert_eq!(w.detail(), None, "all of the day came with the answer");
    // More merged than the answer lists.
    w.hear(Ok(Arc::new(figures_at(5, 8, 1))));
    let first = w.detail().expect("the day is asked for by itself");
    w.hear_detail(first.clone(), figures(8));
    assert!(w.row(8).is_some());
    w.hear(Ok(Arc::new(figures_at(5, 9, 2))));
    let next = w.detail().expect("and again as it goes on");
    assert!(next.until > first.until);
    assert!(w.row(8).is_some(), "what it showed stands meanwhile");
    w.hear_detail(next, figures(9));
    assert!(w.row(9).is_some());
}

#[test]
fn a_dialog_goes_with_its_screen() {
    let mut w = Window::new(5);
    w.press("factory.lead.about");
    assert!(w.at("factory.about").is_some());
    w.rt.update(|s, _| s.turn(Screen::Chat));
    w.later();
    assert!(w.at("factory.about").is_none(), "not over the next screen");
    w.rt.update(|s, _| s.turn(Screen::Factory));
    w.later();
    assert!(w.at("factory.about").is_none(), "nor back with its own");
}
