//! Which version this is, and what the updater is doing about the next one.

use std::sync::Arc;

use rune::{Color, Cx, El, col, hairline, row, text};

use crate::icons;
use crate::kit::{self, Kind, Selects};
use crate::screens::Screen;
use crate::theme::{self, Theme, Weight, radius};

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

impl super::Part for State {
    const PER_WORKSPACE: bool = false;
}

impl State {
    pub fn ask(&self, ask: Ask) {
        if let Some(act) = &self.act {
            act(ask);
        }
    }

    /// The version a restart brings.
    pub fn ready(&self) -> Option<&str> {
        match &self.step {
            Step::Ready(version) => Some(version),
            _ => None,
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
                format!("{v} is ready. It installs when you restart the app."),
                Some(("Restart to update", Ask::Restart)),
            ),
            Step::Failed(why) => (why.clone(), check),
            Step::Fixed(why) => ((*why).into(), None),
        }
    }
}

pub fn view(s: &crate::State, cx: &mut Cx<crate::State>) -> El {
    let t = theme::of(cx);
    let u = &s.screens.updates;
    let (words, action) = u.words();
    let failed = matches!(u.step, Step::Failed(_));
    let version = row()
        .w_full()
        .center_y()
        .gap(24.0)
        .py(12.0)
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(2.0)
                .child(
                    text(format!("fleetd native {}", u.version))
                        .font(theme::md().medium())
                        .color(t.text),
                )
                .child(
                    line(t, words, if failed { t.danger } else { t.quiet })
                        .key("updates.step")
                        .role(if failed { "alert" } else { "status" }),
                ),
        )
        .children(action.map(|(label, ask)| {
            let kind = match ask {
                Ask::Restart => Kind::Primary,
                Ask::Check => Kind::Secondary,
            };
            kit::button(cx, "updates.act", label, kind, move |s: &mut crate::State| {
                s.screens.updates.ask(ask)
            })
            .build()
        }));
    let back_from = u.back_from.as_ref().map(|bad| {
        col()
            .w_full()
            .child(hairline(t.hairline))
            .child(line(t, back_words(bad, &u.version), t.warning).py(12.0))
    });
    col()
        .key("updates")
        .role("main")
        .w_full()
        .h_full()
        .fill(t.settings_canvas)
        .items_center()
        .px(24.0)
        .pt(24.0)
        .child(
            col()
                .w_full()
                .max_w(600.0)
                .child(
                    row().child(
                        kit::button(cx, "updates.back", "Back", Kind::Quiet, |s: &mut crate::State| {
                            s.turn(Screen::Chat)
                        })
                        .icon(&icons::CHEVRON_LEFT)
                        .build()
                        // Its chevron stands on the title's edge.
                        .ml(-10.0),
                    ),
                )
                .child(
                    text("Updates")
                        .role("heading")
                        .level(1)
                        .font(theme::xl().strong())
                        .color(t.text)
                        .pt(16.0)
                        .pb(12.0),
                )
                .child(
                    col()
                        .w_full()
                        .px(16.0)
                        .radius(radius::ROW)
                        .fill(t.settings_card)
                        .border(1.0, t.settings_card_edge)
                        .child(version)
                        .children(back_from),
                ),
        )
}

fn line(t: &Theme, words: String, color: Color) -> El {
    text(words)
        .font(theme::sm().features("'tnum' 1"))
        .color(color)
        .wrap()
        .selects(t)
}

fn back_words(bad: &str, version: &str) -> String {
    format!("{bad} didn't work on this computer, so {version} is back until the next version.")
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
