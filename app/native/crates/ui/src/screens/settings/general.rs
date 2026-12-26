//! General: how the app looks, what alerts you, what it tells the workspace of you, and which fleetd this is.

use std::cell::Cell;

use link::calls::alerts::Kind as Moment;
use rune::{ColorScheme, Cx, El, row, text};

use super::parts::{
    Card, Leaf, Tone, card, choice, leaf, notice, setting, switch_row, web_link, words_button,
};
use super::banners::{self, Banners};
use super::version;
use crate::State as App;
use crate::kit::{self, Kind, Selects};
use crate::screens::updates::{Ask, Step};
use crate::theme;

/// What is as it was when the page opened.
#[derive(Default)]
pub(super) struct State {
    /// A test notification went out, or this system shows none.
    test: Option<bool>,
    /// There was something to say of updates: its answer stays in sight.
    update: Cell<bool>,
}

/// What a person can switch off, by the word it is kept under.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Switch {
    Needs,
    Done,
    Machine,
    Presence,
}

/// The switches' name in what the shell keeps: the words of those that are off.
const KEPT: &str = "settings";

impl Switch {
    const ALL: [Switch; 4] = [Switch::Needs, Switch::Done, Switch::Machine, Switch::Presence];

    fn off(self) -> &'static str {
        match self {
            Switch::Needs => "no-needs",
            Switch::Done => "no-done",
            Switch::Machine => "no-machine",
            Switch::Presence => "no-presence",
        }
    }

    fn on(self, s: &App) -> bool {
        let kept = s.shell.kept(KEPT).unwrap_or_default();
        !kept.split(' ').any(|word| word == self.off())
    }

    fn turn(self, s: &mut App) {
        let off = Switch::ALL.into_iter().filter(|it| it.on(s) == (*it == self));
        let off: Vec<_> = off.map(Switch::off).collect();
        s.shell.keep(KEPT, off.join(" "));
    }
}

/// Whether the person wants to be told of such a moment.
pub fn tells(s: &App, moment: Moment) -> bool {
    let switch = match moment {
        Moment::Reply | Moment::Approval | Moment::Other => Switch::Needs,
        Moment::Done => Switch::Done,
        Moment::Machine => Switch::Machine,
    };
    switch.on(s)
}

/// Whether the workspace may know when the app is in use.
pub fn presence(s: &App) -> bool {
    Switch::Presence.on(s)
}

pub(super) fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    leaf()
        .child(app(s, cx))
        .child(notifications(s, cx))
        .children(update(s, cx).map(El::from))
        .child(foot(s, cx))
}

fn switch(s: &App, cx: &Cx<App>, it: Switch, name: &'static str, title: &str) -> super::parts::Row {
    switch_row(cx, name, title, it.on(s), move |s: &mut App| it.turn(s))
}

fn app(s: &App, cx: &Cx<App>) -> Card {
    let looks = [
        (ColorScheme::System, "Match system"),
        (ColorScheme::Light, "Light"),
        (ColorScheme::Dark, "Dark"),
    ];
    let look = choice(cx, "look", "Appearance", &looks, s.shell.look, |s: &mut App, look| {
        s.shell.look = look;
    });
    let presence = "Tell the workspace when I'm using the app";
    card(cx, "App")
        .child(setting(cx, "Appearance").reveal("general.appearance").control(look))
        .child(switch(s, cx, Switch::Presence, "general.presence", presence).hint(
            "Once a minute, the app tells the workspace whether it's in front and which bot is open, to measure your \
             time per merged pull request. It never sends what you type or see.",
        ))
}

fn notifications(s: &App, cx: &Cx<App>) -> Card {
    let test = words_button(cx, "notifications.test", "Send a test", Tone::Quiet, true, |s: &mut App| {
        s.screens.settings.general.test = Some(banners::test(s));
    });
    let sent = s.screens.settings.general.test.map(|sent| {
        let says = match sent {
            false => "This system doesn’t show notifications.",
            true if s.shell.banners == Banners::Off => "Nothing showed: notifications from fleetd native are off.",
            true if s.shell.banners == Banners::Unasked => "It shows once you allow it.",
            true if cfg!(target_os = "macos") => {
                "Sent. Nothing showed? Allow fleetd native in System Settings, Notifications."
            }
            true => "Sent. Nothing showed? Check your desktop's notification settings.",
        };
        El::from(setting(cx, "Test notification").line(says)).key("notifications.sent").role("status")
    });
    let machine = "A machine goes offline or hits a limit";
    card(cx, "Notify me when")
        .reveal("notifications")
        .hint("Never for the chat in front of you.")
        .aside(test)
        .children(banners::row(s, cx))
        .child(switch(s, cx, Switch::Needs, "notify.needs", "Something needs me"))
        .child(switch(s, cx, Switch::Done, "notify.done", "A bot finishes what I asked"))
        .child(switch(s, cx, Switch::Machine, "notify.machine", machine))
        .children(sent)
}

/// Only while it asks something or is at it. Up to date says nothing, unless it is the answer to what stood here.
fn update(s: &App, cx: &Cx<App>) -> Option<Card> {
    let u = &s.screens.updates;
    let (title, line, action) = match &u.step {
        Step::Checking => ("Checking for updates…", None, None),
        Step::Current => ("Up to date", None, None),
        Step::Downloading(v, percent) => ("Downloading an update…", Some(format!("{v}, {percent}%")), None),
        Step::Ready(v) => (
            "Update available",
            Some(format!("{v} is ready. It installs when you restart the app.")),
            Some(("Restart to update", Kind::Primary, Ask::Restart)),
        ),
        Step::Failed(why) => (
            "This app didn't update",
            Some(why.clone()),
            Some(("Try again", Kind::Secondary, Ask::Check)),
        ),
        Step::Fixed(why) => ("This app doesn't update itself", Some((*why).into()), None),
    };
    let quiet = matches!(u.step, Step::Current | Step::Fixed(_)) && u.back_from.is_none();
    let shown = &s.screens.settings.general.update;
    shown.set(shown.get() || !quiet);
    if !shown.get() {
        return None;
    }
    let mut status = setting(cx, title);
    if let Some(line) = line {
        status = status.line(line);
    }
    if let Some((label, kind, ask)) = action {
        let act = move |s: &mut App| s.screens.updates.ask(ask);
        status = status.control(kit::button(cx, "update.act", label, kind, act));
    }
    if let Some(bad) = &u.back_from {
        let says = format!("{bad} didn't work on this computer, so {} is back until the next version.", u.version);
        status = status.below(notice(cx, Tone::Warning, says, None));
    }
    let role = if matches!(u.step, Step::Failed(_)) { "alert" } else { "status" };
    Some(card(cx, "Update").child(El::from(status).key("update").role(role)))
}

/// The versions, for support and to see that an update came through, then fleetd's own pages.
fn foot(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let of = |what: &str, version: &str| {
        let words = format!("{what} {}", version::label(version)?);
        Some(text(words).font(theme::sm()).color(t.quiet).selects(t))
    };
    let pages = [
        ("Privacy policy", "https://fleetd.sh/privacy"),
        ("Terms of service", "https://fleetd.sh/terms"),
        ("Support", "https://fleetd.sh/support"),
    ];
    let pages = pages.map(|(name, to)| web_link(cx, format!("about.{name}"), name, to));
    let about = row().flex_wrap().gap(16.0).key("general.about").role("group").label("About");
    let line = row().w_full().flex_wrap().gaps(8.0, 16.0);
    let line = line.key("general.updates").role("group").label("Version");
    line.children(of("This app: fleetd native", &s.screens.updates.version))
        .children(of("Workspace: fleetd", &super::about(s).version))
        .child(about.children(pages))
}
