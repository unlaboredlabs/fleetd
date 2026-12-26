//! Whether the system shows this app's notifications: what Settings says of it, and the two lines the window says once.
//! The app reads it from the system and does the asking (`by_program`).

use std::sync::OnceLock;

use link::calls::alerts::Kind as Moment;
use rune::{Cx, El, Tx};

use super::general::tells;
use super::parts::{Tone, notice, setting};
use crate::State as App;
use crate::kit::toast::Toast;
use crate::kit::{self, Kind};

/// The system's word on this app's notifications. The app sets it (`learn`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Banners {
    /// Not read, or the system has no such word.
    #[default]
    Unknown,
    /// The person hasn't been asked yet.
    Unasked,
    On,
    Off,
}

/// What only the program can do.
pub struct Program {
    /// Posts the test notification, and says whether the system took it.
    pub test: fn(&mut App) -> bool,
    /// Has the system ask the person; where they said no, opens the page of its settings that says so.
    pub allow: fn(&mut App),
}

static PROGRAM: OnceLock<Program> = OnceLock::new();

pub fn by_program(program: Program) {
    let _ = PROGRAM.set(program);
}

pub(super) fn test(s: &mut App) -> bool {
    PROGRAM.get().is_some_and(|program| (program.test)(s))
}

fn allow(s: &mut App, _: &mut Tx) {
    if let Some(program) = PROGRAM.get() {
        (program.allow)(s);
    }
}

/// The lines said once, in what the shell keeps.
const KEPT: &str = "banners";
const OFFER: &str = "Notify you when a bot is done?";
const MISSED: &str = "Notifications are off";

/// Whether this line is still to be said, which it then counts as. One that another line would hide waits.
fn once(s: &mut App, line: &str) -> bool {
    let said = s.shell.kept(KEPT).unwrap_or_default();
    if s.toast.is_some() || said.split(' ').any(|it| it == line) {
        return false;
    }
    let said = format!("{said} {line}").trim().to_owned();
    s.shell.keep(KEPT, said);
    true
}

/// The system said how it stands.
pub fn learn(s: &mut App, banners: Banners) {
    s.shell.banners = banners;
    let over = match s.toast.as_ref().map(Toast::title) {
        Some(OFFER) => banners != Banners::Unasked,
        Some(MISSED) => banners == Banners::On,
        _ => false,
    };
    if over {
        s.toast = None;
    }
}

/// The person is elsewhere. A bot at work is the first thing worth telling them of: the window says so and why, and
/// waits with it until they are back. The system asks once they take it, or with the first notification.
pub fn away(s: &mut App) {
    let wanted = || [Moment::Reply, Moment::Done].into_iter().any(|it| tells(s, it));
    let works = || s.bots.iter().any(|b| b.working || b.agents > 0);
    if s.shell.banners == Banners::Unasked && works() && wanted() && once(s, "offer") {
        let more = "fleetd native can tell you when a bot finishes or needs you. macOS asks you to allow it.";
        s.toast = Some(Toast::new(OFFER, more).action("Turn on", allow).stays(30.0));
    }
}

/// There was something to tell, and the system shows nothing.
pub fn missed(s: &mut App) {
    if s.shell.banners == Banners::Off && once(s, "off") {
        let more = "A bot has news, and macOS shows none of it from fleetd native.";
        s.toast = Some(Toast::new(MISSED, more).action("Turn on", allow).stays(30.0));
    }
}

/// On top of what one is notified of, while nothing of it would show.
pub(super) fn row(s: &App, cx: &Cx<App>) -> Option<El> {
    let act = |label| kit::button(cx, "banners.allow", label, Kind::Secondary, allow);
    match s.shell.banners {
        Banners::Unknown | Banners::On => None,
        Banners::Unasked => {
            let it = setting(cx, "Notifications aren't on yet").line("macOS asks you to allow them.");
            Some(El::from(it.control(act("Turn on"))).key("banners.unasked"))
        }
        Banners::Off => {
            let words = "macOS shows no notifications from fleetd native: they are off in System Settings.";
            let open = act("Open System Settings").build();
            Some(notice(cx, Tone::Warning, words, Some(open)).key("banners.off").mb(6.0))
        }
    }
}
