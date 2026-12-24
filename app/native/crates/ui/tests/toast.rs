//! The toast's time, and what it runs as it goes.

use rune::{Env, Runtime};
use ui::kit::Toast;
use ui::{State, view};

fn window(toast: Toast) -> Runtime<State> {
    let s = State {
        toast: Some(toast),
        ..State::default()
    };
    let mut rt = Runtime::new(s, view, (1000.0, 700.0), Env::new(false, 1.0));
    rt.window_focus(true);
    pass(&mut rt, 0.0, 1.0);
    rt
}

fn pass(rt: &mut Runtime<State>, from: f64, to: f64) {
    let mut now = from;
    while now <= to {
        rt.update_if(|s, tx| ui::poll(s, now, tx));
        rt.frame(now);
        now += 0.25;
    }
}

/// What ran is written into the workspace's id: any place in the state does.
fn undo() -> Toast {
    Toast::new("Deleted “Ship the beta”", "")
        .action("Undo", |s, _| s.workspace.push_str("undone "))
        .gone(|s, _| s.workspace.push_str("gone "))
}

fn middle(rt: &Runtime<State>, key: &str) -> (f32, f32) {
    let [x, y, w, h] = rt.presented(key).expect(key).0;
    (x + w / 2.0, y + h / 2.0)
}

fn press(rt: &mut Runtime<State>, key: &str) {
    let (x, y) = middle(rt, key);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
}

#[test]
fn one_goes_after_six_seconds_and_one_with_an_action_after_eight() {
    let mut rt = window(Toast::new("Saved", ""));
    pass(&mut rt, 1.0, 5.5);
    assert!(rt.state.toast.is_some());
    pass(&mut rt, 5.5, 6.75);
    assert!(rt.state.toast.is_none());

    let mut rt = window(undo());
    pass(&mut rt, 1.0, 7.5);
    assert_eq!(rt.state.workspace, "");
    pass(&mut rt, 7.5, 9.0);
    assert!(rt.state.toast.is_none());
    assert_eq!(rt.state.workspace, "gone ");
}

#[test]
fn its_action_runs_and_nothing_else() {
    let mut rt = window(undo());
    press(&mut rt, "toast.act");
    pass(&mut rt, 1.0, 20.0);
    assert!(rt.state.toast.is_none());
    assert_eq!(rt.state.workspace, "undone ");
}

#[test]
fn closed_or_replaced_it_went_unused() {
    let mut rt = window(undo());
    press(&mut rt, "toast.close");
    pass(&mut rt, 1.0, 2.0);
    assert_eq!(rt.state.workspace, "gone ");

    let mut rt = window(undo());
    rt.state.toast = Some(Toast::new("Something else", ""));
    rt.invalidate();
    pass(&mut rt, 1.0, 2.0);
    assert!(rt.state.toast.is_some());
    assert_eq!(rt.state.workspace, "gone ");
}

#[test]
fn it_waits_while_the_pointer_is_on_it_or_the_window_is_away() {
    let mut rt = window(undo());
    let (x, y) = middle(&rt, "toast.act");
    rt.pointer_move(x, y);
    pass(&mut rt, 1.0, 30.0);
    assert!(rt.state.toast.is_some());
    rt.pointer_move(10.0, 10.0);
    // One of its eight seconds had gone.
    pass(&mut rt, 30.0, 36.0);
    assert!(rt.state.toast.is_some());
    rt.window_focus(false);
    pass(&mut rt, 36.0, 60.0);
    assert!(rt.state.toast.is_some());
    rt.window_focus(true);
    pass(&mut rt, 60.0, 62.0);
    assert!(rt.state.toast.is_none());
    assert_eq!(rt.state.workspace, "gone ");
}
