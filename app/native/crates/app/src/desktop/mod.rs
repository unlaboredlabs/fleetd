//! What makes it a program of the desktop: menus and keys, notifications and the badge, its links, one running copy,
//! the window's place.
//!
//! The screens never call in here; it reads the state after every change (`settle`) and does what follows from it.

mod links;
mod menu;
mod notify;
mod place;
mod presence;
mod program;

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use link::model::{BotId, Command, Event, SignInStep};
use rune::{
    App, AppHandle, ColorScheme, KeyEvent, NetworkStatus, PowerEvent, Tx, WakeKey, WindowHandle,
};
use rune_notify::{Identity, Notification, Permission};
use ui::State;
use ui::commands;
use ui::screens::settings::{self, banners, banners::Banners};

use crate::{crash, dirs};
use notify::Change;

const MAC: bool = cfg!(target_os = "macos");
/// Saves the window's place once it stops moving.
const PLACE: WakeKey = WakeKey::new(0x91ace);
const STILL: Duration = Duration::from_millis(500);
/// The file of how the sidebar stands.
const SHELL: &str = "sidebar";

/// What the desktop was last told. Rune's hooks are plain functions, so it lives beside the state; all of it runs on
/// the window's thread.
#[derive(Default)]
struct Desk {
    app: Option<AppHandle<State>>,
    window: Option<WindowHandle>,
    focused: bool,
    drafts: BTreeMap<BotId, String>,
    /// How the sidebar stands, as saved.
    shell: String,
    look: ColorScheme,
    /// The least size the window was given.
    least: (f32, f32),
    menu: Option<menu::Now>,
    badge: u32,
    seen: Option<(BotId, u64)>,
    notices: notify::Notices,
    /// The end of quiet hours a thread waits for.
    alarm: i64,
    presence: presence::Presence,
    place: place::Place,
    /// When it last moved, until that is saved.
    moved: Option<Instant>,
}

impl Desk {
    /// Light or dark for the whole program: its own windows, and the system's parts in them.
    fn wear(&mut self, look: ColorScheme) {
        if let Some(app) = self.app.as_ref().filter(|_| self.look != look) {
            app.set_color_scheme(look);
            self.look = look;
        }
    }

    /// Whether the system is to be given this menu, as it has another or none.
    fn new_menu(&mut self, now: menu::Now) -> bool {
        self.menu.replace(now) != Some(now)
    }

    /// The Mac has a menu set while the program starts but draws only the program's name, until the person clicks
    /// there. The same menu set once the window is up is drawn.
    fn forget_menu(&mut self) {
        if MAC {
            self.menu = None;
        }
    }
}

/// For what the system says on a thread of its own.
static APP: OnceLock<AppHandle<State>> = OnceLock::new();

thread_local! {
    static DESK: RefCell<Desk> = RefCell::default();
}

fn desk<T>(with: impl FnOnce(&mut Desk) -> T) -> T {
    DESK.with_borrow_mut(with)
}

/// Before the window: false when another copy runs, which now shows itself and has this one's link.
pub fn only_one() -> bool {
    rune::url_schemes([links::SCHEME]);
    rune::single_instance(crate::APP_ID) && (!MAC || first_here())
}

/// macOS brings a running app forward by itself, but starts another for a copy in a second place. That one leaves the
/// folder to the first. One that is quitting, for an update say, gets a moment to be gone.
fn first_here() -> bool {
    let data = dirs::data();
    let _ = crash::log::private(std::fs::DirBuilder::new().recursive(true)).create(&data);
    let Ok(lock) = std::fs::File::create(data.join("lock")) else {
        return true;
    };
    for _ in 0..40 {
        if !matches!(lock.try_lock(), Err(std::fs::TryLockError::WouldBlock)) {
            // Held until the process ends.
            std::mem::forget(lock);
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = std::process::Command::new("open")
        .args(["-b", crate::APP_ID])
        .status();
    false
}

/// What the last run left, for the first frame: what was typed and not sent, and how the sidebar stood.
pub fn restore(s: &mut State) {
    let data = dirs::data();
    s.drafts = crash::drafts::read(&data);
    if let Ok(shell) = std::fs::read_to_string(data.join(SHELL)) {
        s.shell.restore(&shell);
    }
    desk(|d| {
        d.drafts.clone_from(&s.drafts);
        d.shell = s.shell.saved();
        // Before the window opens, so it never flashes the other one.
        d.wear(s.shell.look);
    });
}

pub fn add(app: App<State>) -> App<State> {
    commands::by_program(program::run);
    banners::by_program(banners::Program {
        test: |s| post(s, &notify::test()),
        allow,
    });
    let _ = rune_notify::register(&Identity::new(crate::APP_ID, "fleetd native"));
    let handle = app.handle();
    desk(|d| d.app = Some(handle.clone()));
    let _ = APP.set(handle.clone());
    // Before the app runs, or the Mac loses the click that started it.
    rune_notify::on_click(move |click| {
        let lead = notify::lead(&click);
        let token = click.activation_token().map(str::to_owned);
        let raise = handle.clone();
        handle.update(move |s, tx| {
            desk(|d| d.notices.clicked(&lead.id));
            match token {
                Some(token) => raise.activate(&token),
                None => raise.open(),
            }
            if let Some(bot) = lead.bot {
                s.open_chat(bot, lead.message);
            } else if lead.id == notify::TEST {
                settings::show_at(s, settings::Page::General, "notifications", tx);
            }
            settle(s, tx);
        });
    });

    let was = place::read(&dirs::data());
    desk(|d| d.place = was.unwrap_or_default());
    let app = place::open(app, was)
        .on_focus(|s, focused, tx| {
            desk(|d| {
                d.focused = focused;
                d.presence.focused(focused, tx);
            });
            if focused {
                // They may come from its settings.
                rune_notify::permission(learn);
            } else {
                banners::away(s);
            }
            settle(s, tx);
        })
        .on_open_url(|s, url, _| {
            open();
            if let Some(pair) = links::pair(url) {
                ui::screens::signin::prefill(s, &pair.hub, &pair.code);
            }
        })
        .on_power(|s, event, tx| {
            if matches!(event, PowerEvent::DidWake { .. }) {
                s.send(Command::Woke);
                release(s, tx);
            }
        })
        .on_network_change(|s, _: NetworkStatus, _| s.send(Command::NetworkChanged))
        .on_quit(|_, _| {
            desk(|d| {
                if d.moved.take().is_some() {
                    place::save(&dirs::data(), &d.place);
                }
            });
            crash::quitting();
        });
    // Wayland tells a program its window's size, never its place.
    let app = if std::env::var_os("WAYLAND_DISPLAY").is_some() && !MAC {
        app.on_window_geometry(|_, now, tx| moved(tx, |place| place.resized(&now)))
    } else {
        app.on_placement(|_, now, tx| moved(tx, |place| place.moved(&now)))
    };
    // As every program there: the Mac's stays in the Dock without its window.
    if MAC { app.keep_running() } else { app }
}

/// Brings the window up, from closed, minimized or behind.
fn open() {
    if let Some(app) = desk(|d| d.app.clone()) {
        app.open();
    }
}

/// Once the window is up.
pub fn ready(window: &WindowHandle) {
    let app = desk(|d| {
        d.window = Some(window.clone());
        d.forget_menu();
        d.app.clone()
    });
    rune_notify::prepare();
    rune_notify::permission(learn);
    if let Some(app) = app {
        app.update(|s, tx| settle(s, tx));
    }
}

fn moved(tx: &mut Tx, by: impl FnOnce(&mut place::Place)) -> bool {
    let changed = desk(|d| {
        let was = d.place;
        by(&mut d.place);
        let changed = d.place != was;
        if changed {
            d.moved = Some(Instant::now());
        }
        changed
    });
    if changed {
        // `settle` writes it then, or quitting does.
        tx.wake_after_key(PLACE, STILL);
    }
    false
}

pub fn on_key(s: &mut State, event: &KeyEvent, tx: &mut Tx) -> bool {
    commands::pressed(event, tx.physical_key())
        .is_some_and(|entry| commands::run(s, entry.command, tx))
}

pub fn poll(s: &mut State, now: f64, tx: &mut Tx) -> bool {
    let moves = ui::poll(s, now, tx);
    desk(|d| d.presence.poll(s, tx));
    settle(s, tx);
    moves
}

/// Each event of the link: into the state, and what the desktop should know of it.
pub fn heard(s: &mut State, event: Event, tx: &mut Tx) {
    match event {
        Event::Alert(alert) => {
            let change = desk(|d| d.notices.heard(s, alert, d.focused, now()));
            tell(s, change);
            release(s, tx);
        }
        Event::Quiet(windows) => {
            desk(|d| d.notices.set_quiet(windows));
            release(s, tx);
        }
        event => {
            let back = back(&event);
            s.hear(event, tx);
            if !desk(|d| d.focused) {
                banners::away(s);
            }
            settle(s, tx);
            if back && !desk(|d| d.focused) {
                open();
            }
        }
    }
}

/// Whether the browser is done with a sign-in: the person goes on in this window, which is behind the browser now.
fn back(event: &Event) -> bool {
    use SignInStep as S;
    matches!(
        event,
        Event::SignIn(S::Arrived { .. } | S::Done { .. } | S::Failed(_))
    )
}

/// Brings what the desktop shows in line with the state. Cheap when nothing changed: it runs on every frame.
fn settle(s: &State, tx: &mut Tx) {
    // The main window's, as only that one comes here.
    let least = s.shell.least();
    if desk(|d| std::mem::replace(&mut d.least, least)) != least {
        tx.set_window_size_limits(Some(least), None);
        if let Some(size) = desk(|d| d.place.narrower(least.0)) {
            tx.resize_window_instant(size);
        }
    }
    let looking = desk(|d| d.focused);
    desk(|d| {
        if d.drafts != s.drafts {
            crash::drafts::save(&dirs::data(), &s.drafts);
            d.drafts.clone_from(&s.drafts);
        }
        let shell = s.shell.saved();
        if d.shell != shell {
            crash::save(dirs::data().join(SHELL), Some(shell.clone().into_bytes()));
            d.shell = shell;
            d.wear(s.shell.look);
        }
        if d.moved.is_some_and(|at| at.elapsed() >= STILL) {
            d.moved = None;
            place::save(&dirs::data(), &d.place);
        }
    });

    if let Some(bot) = s
        .open
        .as_ref()
        .filter(|b| looking && notify::looks_at(s, Some(b)))
    {
        let newest = s.messages.iter().map(|m| m.seq).max().unwrap_or(0);
        let new = desk(|d| {
            let seen = d.seen.as_ref().filter(|(b, _)| b == bot);
            let new = newest > seen.map_or(0, |(_, seq)| *seq);
            if new {
                d.seen = Some((bot.clone(), newest));
            }
            new
        });
        if new {
            s.send(Command::Seen {
                bot: bot.clone(),
                seq: newest,
            });
        }
    }

    let gone = desk(|d| d.notices.read(s, looking));
    if !gone.is_empty() {
        remove(&gone);
    }

    let items = menu::now(s);
    if let Some(app) = desk(|d| d.app.clone().filter(|_| d.new_menu(items)))
        && let Err(e) = app.set_menu(menu::items(&items))
    {
        crash::log::note(&format!("the menu: {e}"));
    }

    let badge = notify::badge(s);
    if desk(|d| std::mem::replace(&mut d.badge, badge)) != badge {
        show_badge(badge);
    }
}

fn show_badge(count: u32) {
    let shown = (count > 0).then_some(count);
    #[cfg(target_os = "macos")]
    let _ = rune::taskbar::set_badge(shown.map(Into::into));
    #[cfg(not(target_os = "macos"))]
    if let Some(window) = desk(|d| d.window.clone()) {
        window.set_taskbar(shown.map_or_else(rune::Taskbar::new, |n| {
            rune::Taskbar::new().badge(n, "Bots waiting for you")
        }));
    }
}

/// Shows what quiet hours held once they are over, and waits for that when they aren't.
fn release(s: &mut State, tx: &mut Tx) {
    let now = now();
    let change = desk(|d| d.notices.release(s, d.focused, now));
    tell(s, change);
    settle(s, tx);
    let alarm = desk(|d| {
        let due = d.notices.due(now).filter(|due| *due != d.alarm)?;
        d.alarm = due;
        Some((d.app.clone()?, due))
    });
    if let Some((app, due)) = alarm {
        // A thread, as a hidden window has no frames to wake it.
        let wait = Duration::from_millis((due - now).max(0) as u64 + 500);
        let thread = std::thread::Builder::new().name("quiet".into());
        let _ = thread.spawn(move || {
            std::thread::sleep(wait);
            app.update(|s, tx| {
                desk(|d| d.alarm = 0);
                release(s, tx);
            });
        });
    }
}

fn tell(s: &mut State, change: Change) {
    if !change.remove.is_empty() {
        remove(&change.remove);
    }
    for (id, alert) in &change.post {
        post(s, &notify::notification(s, id, alert));
    }
    if !change.post.is_empty() {
        banners::missed(s);
    }
}

/// The Mac asks the person with the first one, if they weren't asked before.
fn post(s: &State, it: &Notification) -> bool {
    let took = rune_notify::post(it);
    if s.shell.banners == Banners::Unasked {
        rune_notify::request_permission(learn);
    }
    took
}

/// Has the system ask. It asks once: after a no, only its settings change that.
fn allow(s: &mut State) {
    if s.shell.banners != Banners::Off {
        rune_notify::request_permission(learn);
    } else if let Err(e) = rune_notify::open_settings() {
        crash::log::note(&format!("the notification settings: {e}"));
    }
}

/// What the system says of our notifications, on whatever thread it says it. Elsewhere than on a Mac nobody asks, and
/// a desktop that shows none has no page to send the person to.
fn learn(permission: Permission) {
    let banners = match permission {
        _ if !MAC => return,
        Permission::NotDetermined => Banners::Unasked,
        Permission::Denied => Banners::Off,
        it if it.is_allowed() => Banners::On,
        _ => Banners::Unknown,
    };
    if let Some(app) = APP.get() {
        app.update(move |s, _| banners::learn(s, banners));
    }
}

fn remove(ids: &[String]) {
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    rune_notify::remove(&ids);
}

/// A menu command that shows something in the window needs the window: the Mac's menu works without one.
fn raise_for(command: commands::Command, tx: &Tx) {
    use commands::Command as C;
    let alone = matches!(
        command,
        C::About
            | C::Close
            | C::Quit
            | C::Website
            | C::Docs
            | C::ReportProblem
            | C::RevealLogs
            | C::CopyDiagnostics
            | C::Licences
    );
    if !alone && !tx.window_visible() {
        open();
    }
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// macOS draws a PNG in one of its two smallest kinds as coloured noise: on the disk image, in its Settings.
    #[test]
    fn the_macs_icon_has_no_picture_that_shows_as_noise() {
        let icon = include_bytes!("../../../../release/icon.icns");
        let (mut kinds, mut rest) = (Vec::new(), &icon[8..]);
        while let [a, b, c, d, w, x, y, z, ..] = *rest {
            kinds.push([a, b, c, d]);
            rest = &rest[u32::from_be_bytes([w, x, y, z]) as usize..];
        }
        assert_eq!(
            kinds,
            [b"ic11", b"ic12", b"ic07", b"ic08", b"ic09"].map(|k| *k)
        );
    }

    #[test]
    fn the_window_comes_forward_when_the_browser_is_done() {
        let waiting = SignInStep::Waiting {
            url: "https://app.fleetd.dev".into(),
        };
        assert!(!back(&Event::SignIn(waiting)));
        assert!(!back(&Event::SignIn(SignInStep::Cancelled)));
        let email = || "ada@example.com".to_string();
        let arrived = SignInStep::Arrived {
            email: email(),
            invitations: Vec::new(),
            can_make: true,
        };
        assert!(back(&Event::SignIn(arrived)));
        let done = SignInStep::Done {
            email: email(),
            teams: Vec::new(),
            picked: None,
        };
        assert!(back(&Event::SignIn(done)));
    }

    #[test]
    fn the_menu_is_set_again_once_the_window_is_up_on_a_mac() {
        let mut desk = Desk::default();
        let now = menu::now(&State::default());
        assert!(desk.new_menu(now));
        assert!(!desk.new_menu(now));
        desk.forget_menu();
        assert_eq!(desk.new_menu(now), MAC);
        assert!(!desk.new_menu(now));
    }
}
