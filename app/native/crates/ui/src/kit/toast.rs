//! One line at the window's lower right that says what just happened, and goes by itself.
//!
//! ```ignore
//! s.toast = Some(
//!     Toast::new("Deleted “Ship the beta”", "")
//!         .action("Undo", move |s, tx| undo(s, &id, tx))
//!         .gone(move |s, _| s.send(remove(&other))),
//! );
//! ```

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use rune::{Cx, El, FileDialogError, Spring, Tx, col, row, text};

use super::avatar::dot;
use crate::State;
use crate::screens::{self, Screen};
use crate::theme::{self, Weight, radius};

type Run = Rc<dyn Fn(&mut State, &mut Tx)>;

#[derive(Clone, Copy, PartialEq)]
enum Tone {
    Plain,
    Good,
    Bad,
}

pub struct Toast {
    id: u64,
    title: String,
    more: String,
    tone: Tone,
    action: Option<(String, Run)>,
    gone: Option<Run>,
    /// How long it still stays.
    left: f64,
    /// As each window has it: the app's own, then the screen's.
    windows: [Window; 2],
    pointed: bool,
    focused: bool,
}

/// Every window has a clock of its own, so each takes off only the time it was itself in front.
struct Window {
    /// Since when its time runs, on this window's clock; `None` while it is held.
    since: Option<f64>,
    /// In the background, or it hasn't shown it yet. The view knows, and the view can't change the state.
    away: Cell<bool>,
}

fn index(window: Option<&str>) -> usize {
    usize::from(window == Some(screens::sessions::WINDOW))
}

const STAYS: f64 = 6.0;
const STAYS_WITH_ACTION: f64 = 8.0;
/// The composer's room at the chat's end, with one line in it.
const COMPOSER: f32 = 76.0;

thread_local! {
    /// What the toasts that went unused still have to run. A newer one is put in the place of an older by a plain
    /// `s.toast = Some(…)`, so the older one says so itself as it is dropped.
    static UNUSED: RefCell<Vec<Run>> = const { RefCell::new(Vec::new()) };
}

impl Drop for Toast {
    fn drop(&mut self) {
        if let Some(gone) = self.gone.take() {
            UNUSED.with_borrow_mut(|all| all.push(gone));
        }
    }
}

impl Toast {
    pub fn title(&self) -> &str {
        &self.title
    }

    /// Whether something is to happen once it is gone: an Undo, of the workspace it was made in.
    pub(crate) fn waits(&self) -> bool {
        self.gone.is_some()
    }

    pub fn new(title: impl Into<String>, more: impl Into<String>) -> Toast {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        Toast {
            id: NEXT.fetch_add(1, Ordering::Relaxed),
            title: title.into(),
            more: more.into(),
            tone: Tone::Plain,
            action: None,
            gone: None,
            left: STAYS,
            windows: [(); 2].map(|()| Window {
                since: None,
                away: Cell::new(true),
            }),
            pointed: false,
            focused: false,
        }
    }

    /// It worked: a green dot.
    pub fn good(mut self) -> Self {
        self.tone = Tone::Good;
        self
    }

    /// It didn't: a red one.
    pub fn bad(mut self) -> Self {
        self.tone = Tone::Bad;
        self
    }

    /// One thing to do about it, by its verb. The toast then stays 8 seconds rather than 6, and goes once it is pressed.
    pub fn action(
        mut self,
        verb: impl Into<String>,
        run: impl Fn(&mut State, &mut Tx) + 'static,
    ) -> Self {
        self.action = Some((verb.into(), Rc::new(run)));
        self.left = STAYS_WITH_ACTION;
        self
    }

    /// In seconds; they stand still while the pointer or the focus is on it and while the window is in the background.
    pub fn stays(mut self, seconds: f64) -> Self {
        self.left = seconds;
        self
    }

    /// Runs once when it goes without its action: its time is over, it was closed, or a newer one took its place.
    pub fn gone(mut self, run: impl Fn(&mut State, &mut Tx) + 'static) -> Self {
        self.gone = Some(Rc::new(run));
        self
    }
}

/// What the computer's file window gave, if anything: one that couldn't open says so, not nothing at all.
pub fn chosen<T>(s: &mut State, got: Result<Option<T>, FileDialogError>) -> Option<T> {
    got.unwrap_or_else(|why| {
        s.toast = Some(Toast::new("Couldn’t open the file window", why.to_string()).bad());
        None
    })
}

fn unused(s: &mut State, tx: &mut Tx) -> bool {
    let all = UNUSED.take();
    for run in &all {
        run(s, tx);
    }
    !all.is_empty()
}

fn close(s: &mut State, tx: &mut Tx) {
    s.toast = None;
    unused(s, tx);
}

fn act(s: &mut State, tx: &mut Tx) {
    let Some(mut toast) = s.toast.take() else {
        return;
    };
    toast.gone = None;
    if let Some((_, run)) = toast.action.take() {
        run(s, tx);
    }
}

fn soon(tx: &mut Tx) {
    tx.wake_after_key(crate::wake::TOAST, Duration::ZERO);
}

pub(crate) fn tick(s: &mut State, now: f64, tx: &mut Tx) -> bool {
    let ran = unused(s, tx);
    let Some(toast) = &mut s.toast else {
        return ran;
    };
    let window = &mut toast.windows[index(tx.window_key())];
    if let Some(since) = window.since.take() {
        toast.left -= now - since;
    }
    if toast.pointed || toast.focused || window.away.get() {
        tx.cancel_wake(crate::wake::TOAST);
        return ran;
    }
    if toast.left <= 0.0 {
        close(s, tx);
        return true;
    }
    window.since = Some(now);
    tx.wake_after_key(crate::wake::TOAST, Duration::from_secs_f64(toast.left));
    ran
}

/// The screen's window opens anew, and its clock starts again.
pub(crate) fn opens(s: &mut State) {
    if let Some(toast) = &mut s.toast {
        toast.windows[1].since = None;
    }
}

/// It waits for whoever is at another window.
pub(crate) fn front(s: &mut State, on: bool, tx: &mut Tx) {
    if let Some(toast) = &s.toast {
        toast.windows[index(tx.window_key())].away.set(!on);
        soon(tx);
    }
}

pub(crate) fn layer(s: &State, cx: &mut Cx<State>) -> Option<El> {
    let toast = s.toast.as_ref()?;
    toast.windows[index(cx.window_key())]
        .away
        .set(!cx.window_focused());
    let t = theme::of(cx);
    let (w, h) = cx.window_size();
    let mut words = col().grow(1.0).min_w(0.0).gap(2.0).child(
        text(toast.title.clone())
            .wrap()
            .font(theme::md().strong())
            .color(t.text),
    );
    if !toast.more.is_empty() {
        words = words.child(
            text(toast.more.clone())
                .wrap()
                .font(theme::md())
                .color(t.quiet),
        );
    }
    // A button is taller than the title's line of 20, and stands in its middle.
    let mut buttons = row().gap(4.0).mt(-4.0).mb(-4.0);
    if let Some((verb, _)) = &toast.action {
        let verb = verb.clone();
        buttons = buttons
            .child(super::button(cx, "toast.act", verb, super::Kind::Secondary, act).build());
    }
    let cross = super::icon_button(cx, "toast.close", &crate::icons::X, "Dismiss", 28.0, close);
    let color = match toast.tone {
        Tone::Plain => t.quiet,
        Tone::Good => t.success,
        Tone::Bad => t.danger,
    };
    let mut leaves = theme::pop(cx.is_reduced_motion());
    leaves.springs.exit = Spring::from_response(0.1, 1.0);
    let card = row()
        .key(format!("toast.{}", toast.id))
        .role(if toast.tone == Tone::Bad {
            "alert"
        } else {
            "status"
        })
        .label(format!("{}. {}", toast.title, toast.more))
        .w(380.0_f32.min(w - 32.0))
        .items_start()
        .gap(12.0)
        .padding(12.0)
        .radius(radius::ROW)
        .fill(t.raised)
        .hit()
        // An open dialog, or Settings, takes the pointer from all around it, but not from this.
        .modal_exempt(true)
        .on_hover_change(|s: &mut State, on, tx: &mut Tx| {
            if let Some(toast) = &mut s.toast {
                toast.pointed = on;
            }
            soon(tx);
        })
        .on_focus_within_change(|s: &mut State, on, tx: &mut Tx| {
            if let Some(toast) = &mut s.toast {
                toast.focused = on;
            }
            soon(tx);
        })
        .on_mount_any(soon)
        .child(row().h(20.0).items_center().child(dot(color, 6.0)))
        .child(words)
        .child(buttons.child(cross))
        .transition(leaves);
    // Over the composer, never on its Send and Stop.
    let chat = s.open.is_some() && screens::shown(s) == Screen::Chat;
    Some(
        col()
            .key("toasts")
            .absolute(0.0, 0.0)
            .w(w)
            .h(h)
            .padding(16.0)
            .pb(if chat { COMPOSER } else { 16.0 })
            .items_end()
            .justify_end()
            .child(t.menu_lift(card)),
    )
}

#[cfg(test)]
mod tests {
    use rune::{Env, Runtime};

    use super::*;
    use crate::kit::{Dialog, dialog};

    /// A dialog over the page; closed, the bots go by name.
    fn view(s: &State, cx: &mut Cx<State>) -> El {
        crate::over(s, cx, |_, cx| {
            let d = Dialog {
                title: "Rename".into(),
                words: None,
                body: Vec::new(),
                foot: Vec::new(),
                width: 360.0,
            };
            dialog(cx, "rename", d, |s: &mut State| s.shell.by_name = true)
        })
    }

    #[test]
    fn it_can_be_held_and_pressed_over_an_open_dialog_which_stays() {
        let s = State {
            toast: Some(Toast::new("Deleted", "").action("Undo", |s, _| s.open = None)),
            ..State::default()
        };
        let mut rt = Runtime::new(s, view, (900.0, 600.0), Env::new(false, 1.0));
        let frames = |rt: &mut Runtime<State>, from: f64| {
            for i in 1..5 {
                rt.frame(from + f64::from(i) * 0.1);
            }
        };
        frames(&mut rt, 0.0);
        let [x, y, w, h] = rt.presented("toast.act").unwrap().0;
        let (x, y) = (x + w / 2.0, y + h / 2.0);
        rt.pointer_move(x, y);
        frames(&mut rt, 1.0);
        assert!(rt.state.toast.as_ref().unwrap().pointed);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        frames(&mut rt, 2.0);
        assert!(rt.state.toast.is_none() && !rt.state.shell.by_name);
        assert!(rt.presented("rename").is_some());
    }
}
