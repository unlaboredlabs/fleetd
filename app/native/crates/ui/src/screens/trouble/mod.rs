//! The connection's trouble: the whole window while there is nothing else to show, a line above the bots otherwise.

pub mod explain;

use link::model::{Cause, Conn, Why};
use link::{Command, Event, PROTOCOL};
use rune::time::LocalTime;
use rune::{Cx, El, col, row, text};

use crate::State as App;
use crate::kit::{self, Kind, Selects};
use crate::screens::Screen;
use crate::screens::signin::{self, parts};
use crate::theme;

/// A drop shorter than this says nothing: a wake, a change of network, a blip.
const BLIP_MS: i64 = 3_000;
/// What a planned restart gets instead, and one into a new build.
const RESTART_MS: i64 = 10_000;
const UPDATE_MS: i64 = 30_000;
/// An update that takes longer is an outage like any other.
const OUTAGE_MS: i64 = 120_000;
/// Most connections are up sooner than this; a page would only flash.
const FLASH_MS: i64 = 400;

/// The last failure of the workspace on show, held while the next attempt runs, so its words don't flash.
struct Failure {
    cloud: bool,
    cause: Cause,
}

#[derive(Clone, Copy, PartialEq)]
enum Restart {
    Plain,
    Update,
}

/// What this screen keeps while it is open.
#[derive(Default)]
pub struct State {
    hub: String,
    last: Option<Failure>,
    /// When this stretch without a link began.
    since: i64,
    /// This run has been connected to `hub`.
    reached: bool,
    /// How the link was closed, when that was on purpose.
    restart: Option<Restart>,
}

impl super::Part for State {
    const PER_WORKSPACE: bool = false;
}

/// What the link says, before `State::apply` changes the rest.
pub fn heard(s: &mut App, event: &Event) {
    let Event::Conn(conn) = event else { return };
    let mine = &mut s.screens.trouble;
    let hub = match conn {
        Conn::Starting => return,
        Conn::SignedOut { .. } | Conn::Refused { .. } => return *mine = State::default(),
        Conn::Connecting { hub, .. } | Conn::Live { hub, .. } | Conn::Offline { hub, .. } => hub,
    };
    if *hub != mine.hub {
        *mine = State {
            hub: hub.clone(),
            ..State::default()
        };
    }
    match conn {
        Conn::Live { .. } => {
            mine.reached = true;
            mine.last = None;
            mine.since = 0;
            mine.restart = None;
            return;
        }
        Conn::Offline { cloud, cause, .. } => {
            if mine.last.is_none()
                && let Why::Closed {
                    code: 1001 | 1012,
                    reason,
                } = &cause.why
            {
                mine.restart = Some(if reason.starts_with("updating to ") {
                    Restart::Update
                } else {
                    Restart::Plain
                });
            }
            mine.last = Some(Failure {
                cloud: *cloud,
                cause: cause.clone(),
            });
        }
        _ => {}
    }
    if mine.since == 0 {
        mine.since = crate::now();
    }
}

/// The screen that has to show whatever is open. Updates alone goes first: a newer version is what helps when this one
/// can't sign in or speaks an older protocol than its workspace.
pub fn gate(s: &App) -> Option<Screen> {
    if s.screen == Screen::Updates {
        return None;
    }
    missing(s)
}

/// Without a workspace to show: the way in, or the trouble with one that shows nothing yet.
pub fn missing(s: &App) -> Option<Screen> {
    let empty = s.bots.is_empty();
    match &s.conn {
        // Until the store is read there is nothing to say; a scene without a link shows its own screen.
        Conn::Starting => (empty && s.link.is_some()).then_some(Screen::Trouble),
        Conn::SignedOut { .. } | Conn::Refused { .. } => Some(Screen::SignIn),
        _ if s.screen == Screen::SignIn && s.screens.signin.adding() => None,
        Conn::Live { protocol, .. } => (*protocol != PROTOCOL).then_some(Screen::Trouble),
        Conn::Connecting { .. } | Conn::Offline { .. } => {
            (empty && !s.screens.trouble.reached).then_some(Screen::Trouble)
        }
    }
}

pub fn view(s: &App, cx: &mut Cx<App>) -> El {
    let t = theme::of(cx);
    let blank = || col().w_full().h_full().fill(t.bg);
    let mine = &s.screens.trouble;
    let retry_at = match &s.conn {
        Conn::Live { hub, protocol } if *protocol != PROTOCOL => return mismatch(s, cx, hub, *protocol),
        Conn::Connecting { .. } => None,
        Conn::Offline { retry_at, .. } => Some(*retry_at),
        // The key is read before anything is dialled.
        Conn::Starting => {
            let Some(line) = signin::keyring_asks(s, cx) else {
                return blank();
            };
            let title = parts::title(cx, "Opening your workspace");
            return parts::page(cx, "trouble.keyring", vec![title, line]);
        }
        _ => return blank(),
    };
    let address = text(mine.hub.clone())
        .font(theme::xs().mono())
        .color(t.quiet)
        .wrap()
        .wrap_anywhere()
        .selects(t);
    let quiet = |line: String| text(line).font(theme::md().features("'tnum' 1")).color(t.quiet);
    let Some(failure) = &mine.last else {
        let from = mine.since + FLASH_MS;
        if cx.unix_ms() < from {
            cx.wake_at_unix(from);
            return blank();
        }
        let children = vec![
            parts::title(cx, "Connecting to your workspace"),
            address,
            signin::keyring_asks(s, cx)
                .unwrap_or_else(|| quiet("Connecting…".into()).role("status")),
            another(cx),
        ];
        return parts::page(cx, "trouble.connecting", children);
    };
    let words = explain::explain(&mine.hub, failure.cloud, &failure.cause);
    let mut children = vec![parts::title(cx, "Can't reach your workspace")];
    // fleetd cloud's own address says nothing a person could check.
    if !failure.cloud {
        children.push(address);
    }
    children.push(parts::failure(
        cx,
        &signin::trouble(explain::sentence(&words.reason), words.fix),
    ));
    children.push(quiet(match seconds(cx, retry_at) {
        None | Some(0) => "Trying again now…".into(),
        Some(n) => format!("Trying again in {n} s."),
    }));
    children.push(
        row()
            .gap(8.0)
            .child(
                kit::button(cx, "trouble.retry", "Try now", Kind::Primary, retry)
                    .disabled(retry_at.is_none())
                    .build(),
            )
            .child(another(cx)),
    );
    children.extend(elsewhere(s, cx));
    parts::page(cx, "trouble", children)
}

fn mismatch(s: &App, cx: &Cx<App>, hub: &str, protocol: u32) -> El {
    let mut children = vec![
        parts::title(
            cx,
            if protocol < PROTOCOL {
                "Your workspace needs an update"
            } else {
                "This app needs an update"
            },
        ),
        parts::failure(cx, &signin::mismatch(protocol, hub)),
        row().child(another(cx)),
    ];
    children.extend(elsewhere(s, cx));
    parts::page(cx, "trouble.mismatch", children)
}

fn retry(s: &mut App, _: &mut rune::Tx) {
    s.send(Command::Retry)
}

/// Drops the saved key; the connect form follows.
fn another(cx: &Cx<App>) -> El {
    let on = |s: &mut App, _: &mut rune::Tx| s.send(Command::Forget);
    kit::button(cx, "trouble.another", "Connect to another workspace", Kind::Secondary, on).build()
}

/// The person's other workspaces: with no list of bots on screen, the only way to them.
pub fn elsewhere(s: &App, cx: &Cx<App>) -> Option<El> {
    let others: Vec<El> = s
        .workspaces
        .iter()
        .filter(|w| w.id != s.workspace)
        .map(|w| {
            let id = w.id.clone();
            let label = format!("Open {}", w.name);
            kit::button(cx, format!("trouble.open.{id}"), &label, Kind::Secondary, move |s: &mut App| {
                s.send(Command::Switch(id.clone()))
            })
            .build()
        })
        .collect();
    (!others.is_empty()).then(|| {
        parts::section(
            cx,
            vec![row().w_full().gap(8.0).wrap().children(others)],
        )
    })
}

/// Seconds until `at`, asking to be drawn again when the number changes. None while an attempt runs.
fn seconds(cx: &Cx<App>, at: Option<i64>) -> Option<i64> {
    let left = (at? - cx.unix_ms()).max(0);
    let n = (left + 999) / 1000;
    if n > 0 {
        cx.wake_at_unix(at? - (n - 1) * 1000);
    }
    Some(n)
}

/// The line above the bots while the workspace is out of reach: what they show is from before. None says nothing,
/// a planned restart or a short drop included.
pub fn banner(s: &App, cx: &Cx<App>) -> Option<El> {
    let mine = &s.screens.trouble;
    let retry_at = match &s.conn {
        Conn::Connecting { .. } => None,
        Conn::Offline { retry_at, .. } => Some(*retry_at),
        _ => return None,
    };
    let now = cx.unix_ms();
    let from = mine.since
        + match mine.restart {
            None => BLIP_MS,
            Some(Restart::Plain) => RESTART_MS,
            Some(Restart::Update) => UPDATE_MS,
        };
    if now < from {
        cx.wake_at_unix(from);
        return None;
    }
    let t = theme::of(cx);
    // Its own update is still the workspace's doing, not trouble.
    let outage = mine.since + OUTAGE_MS;
    let calm = mine.restart == Some(Restart::Update) && now < outage;
    if calm {
        cx.wake_at_unix(outage);
    }
    let color = if calm { t.quiet } else { t.warning };
    let line = |words: String| {
        text(words)
            .font(theme::md().features("'tnum' 1"))
            .color(color)
            .wrap()
            .grow(1.0)
            .min_w(0.0)
    };
    let bar = col()
        .key("banner.offline")
        .w_full()
        .role("status")
        .border_sides([0.0, 0.0, 1.0, 0.0], t.hairline)
        .px(16.0)
        .py(8.0)
        .gap(4.0);
    let Some(failure) = &mine.last else {
        return Some(bar.child(line(format!("Connecting to {}…", explain::host(&mine.hub)))));
    };
    let words = explain::explain(&mine.hub, failure.cloud, &failure.cause);
    let offline = if mine.reached {
        format!("Offline, {}.", as_of(mine.since, now))
    } else {
        "Offline.".into()
    };
    let when = match seconds(cx, retry_at) {
        None | Some(0) => "Reconnecting…".into(),
        Some(n) => format!("Trying again in {n} s."),
    };
    let reason = explain::sentence(&words.reason);
    Some(
        bar.child(
            row()
                .w_full()
                .center_y()
                .gap(12.0)
                .child(line(format!("{offline} {reason} {when}")))
                .child(
                    kit::button(cx, "banner.retry", "Retry now", Kind::Secondary, retry)
                        .disabled(retry_at.is_none())
                        .build(),
                ),
        )
        .child(parts::prose(t, &words.fix, t.quiet).font(theme::xs())),
    )
}

/// "as of 09:02"; with the day when that wasn't today.
fn as_of(at: i64, now: i64) -> String {
    const DAY: i64 = 86_400_000;
    let on = |ms| {
        let t = LocalTime::at(ms);
        (t.year, t.month, t.day)
    };
    let t = LocalTime::at(at);
    let time = format!("{:02}:{:02}", t.hour, t.minute);
    if on(at) == on(now) {
        format!("as of {time}")
    } else if on(at) == on(now - DAY) {
        format!("as of yesterday {time}")
    } else {
        const MONTHS: [&str; 12] = [
            "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
        ];
        let month = MONTHS.get(t.month as usize - 1).unwrap_or(&"");
        format!("as of {} {month} {time}", t.day)
    }
}
