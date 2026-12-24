//! Which version this is, and what the updater is doing about the next one.

use std::sync::Arc;

use rune::{Cx, El, col, text};

/// What a person asks of the updater.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Ask {
    Check,
    Restart,
}

/// What the updater is at. The app sets it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Step {
    #[default]
    Checking,
    /// This is the newest.
    Current,
    /// A version, and how much of it is here, in percent.
    Downloading(String, u8),
    /// This version goes in at the next start.
    Ready(String),
    /// What went wrong, in a sentence.
    Failed(String),
    /// This copy can't update itself, and why.
    Fixed(&'static str),
}

#[derive(Default)]
pub struct State {
    pub version: String,
    pub step: Step,
    /// This version was tried and didn't work here, so the one before it came back.
    pub back_from: Option<String>,
    /// To the updater; `None` in tests and scenes.
    pub act: Option<Arc<dyn Fn(Ask) + Send + Sync>>,
}

impl State {
    pub fn ask(&self, ask: Ask) {
        if let Some(act) = &self.act {
            act(ask);
        }
    }

    /// What there is to say, and the button under it.
    fn words(&self) -> (String, Option<(&'static str, Ask)>) {
        let check = Some(("Check for updates", Ask::Check));
        match &self.step {
            Step::Checking => ("Looking for a new version…".into(), None),
            Step::Current => ("This is the newest version.".into(), check),
            Step::Downloading(v, percent) => (format!("Downloading {v}, {percent}%"), None),
            Step::Ready(v) => (
                format!("{v} is ready. It goes in when you restart, or the next time you open the app."),
                Some(("Restart to update", Ask::Restart)),
            ),
            Step::Failed(why) => (why.clone(), check),
            Step::Fixed(why) => ((*why).into(), None),
        }
    }
}

pub fn view(s: &crate::State, _: &mut Cx<crate::State>) -> El {
    let u = &s.screens.updates;
    let (words, button) = u.words();
    let back = u.back_from.as_ref().map(|bad| {
        text(format!("{bad} didn't work on this machine, so {} is back. The version after it is tried again.", u.version))
    });
    col()
        .w_full()
        .h_full()
        .center()
        .gap(12.0)
        .child(text(format!("fleetd native {}", u.version)))
        .child(text(words))
        .children(back)
        .children(button.map(|(label, ask)| {
            text(label)
                .role("button")
                .label(label)
                .focusable(true)
                .on_press(move |s: &mut crate::State| s.screens.updates.ask(ask))
        }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_step_says_what_can_be_done() {
        let button = |step| {
            let s = State {
                step,
                ..State::default()
            };
            s.words().1.map(|(_, ask)| ask)
        };
        assert_eq!(button(Step::Current), Some(Ask::Check));
        assert_eq!(button(Step::Ready("0.1.2".into())), Some(Ask::Restart));
        assert_eq!(button(Step::Failed("No.".into())), Some(Ask::Check));
        for step in [Step::Checking, Step::Downloading("0.1.2".into(), 4), Step::Fixed("No.")] {
            assert_eq!(button(step), None);
        }
    }
}
