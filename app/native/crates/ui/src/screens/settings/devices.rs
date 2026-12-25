//! The devices signed in as the person: a phone joins them by a code, and each of the others can be signed out.

use link::calls::settings::{Ask, Code, Device};
use link::model::Trouble;
use rune::{Cx, El, ImageFilter, Pixels, Tx, col, el, row, text};

use super::parts::{
    Card, Kept, Tone, add_button, card, entry, list, live, note, said, setting, words_button,
};
use super::qr;
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, Dialog, Kind, Selects, dialog};
use crate::theme::{self, Weight, radius};
use crate::words;

const ADD: &str = "devices.pair";
const CLOSE: &str = "devices.pair.close";

#[derive(Default)]
pub(super) struct State {
    list: Kept<Vec<Device>>,
    pairing: Option<Pairing>,
    out: Option<Out>,
}

struct Pairing {
    /// The devices there were: the one that isn't among them is the phone.
    before: Vec<String>,
    step: Step,
}

enum Step {
    Making,
    Shown(Code, Option<Pixels>),
    Failed(String),
}

/// The device about to be signed out.
struct Out {
    key: String,
    name: String,
    busy: bool,
    error: Option<String>,
}

impl State {
    /// The page opens anew: what was read stays.
    pub fn fresh(&mut self) {
        (self.pairing, self.out) = (None, None);
    }
    pub fn devices(&mut self, got: Result<Vec<Device>, Trouble>) {
        self.list.heard(got);
    }
    pub fn code(&mut self, got: Result<Code, Trouble>) {
        // None: the person had enough of waiting for it.
        if let Some(Pairing { step, .. }) = &mut self.pairing
            && matches!(step, Step::Making)
        {
            *step = match got {
                Ok(code) => {
                    let picture = qr::picture(&code.link);
                    Step::Shown(code, picture)
                }
                Err(why) => Step::Failed(said(&why)),
            };
        }
    }
    pub fn signed_out(&mut self, key: &str, why: Option<&Trouble>) {
        let Some(out) = self.out.as_mut().filter(|o| o.key == key) else {
            return;
        };
        match why {
            Some(why) => (out.busy, out.error) = (false, Some(said(why))),
            None => self.out = None,
        }
    }
    fn paired(&self) -> Option<&Device> {
        let Pairing { before, step } = self.pairing.as_ref()?;
        let new = |d: &&Device| !before.contains(&d.key);
        let all = self.list.last.as_ref().filter(|_| matches!(step, Step::Shown(..)))?;
        all.iter().rfind(new)
    }
}

fn mine(s: &mut App) -> &mut State {
    &mut s.screens.settings.account.devices
}

fn pair(s: &mut App) {
    s.send(Ask::Pair.into());
    let mine = mine(s);
    let there = mine.list.last.iter().flatten();
    let before = there.map(|d| d.key.clone()).collect();
    mine.pairing = Some(Pairing {
        before,
        step: Step::Making,
    });
}

pub(super) fn page(s: &App, cx: &mut Cx<App>) -> Card {
    let mine = &s.screens.settings.account.devices;
    let title = match &s.workspaces[..] {
        [_, _, ..] => format!("Your devices on {}", super::workspaces::name(s)),
        _ => "Your devices".into(),
    };
    let can = live(s) && mine.list.last.is_some() && mine.pairing.is_none();
    let add = add_button(cx, ADD, "Pair a phone", can, |s: &mut App, tx: &mut Tx| {
        pair(s);
        // The plus is off now.
        tx.focus_when_shown(CLOSE, tx.by_keys());
    });
    let steps = mine.pairing.as_ref().map(|it| steps(mine, cx, it, super::now(s)));
    let again = |s: &mut App| s.send(Ask::Devices.into());
    let rows = mine.list.view(s, cx, "your devices", again, |all| {
        if all.is_empty() {
            return vec![note(cx, "No device is signed in as you.")];
        }
        let new = mine.paired().map(|d| &d.key);
        let rows = all.iter().map(|d| device(s, cx, d, new == Some(&d.key)));
        vec![list("Your devices", rows)]
    });
    card(cx, title)
        .reveal("devices")
        .hint("The apps signed in as you. Each one can do anything you can on this workspace.")
        .aside(add)
        .children(steps)
        .children(rows)
}

fn device(s: &App, cx: &Cx<App>, d: &Device, new: bool) -> El {
    let (now, h24) = (super::now(s), cx.uses_24_hour_time());
    let mut line = format!("Paired {}", when(d.paired, now, h24));
    if let Some(used) = d.used {
        line += &format!(" · last used {}", when(used, now, h24));
    }
    let key = format!("device.{}", d.key);
    let mut out = entry(cx, &key, &d.name).line(line);
    if d.here == Some(true) {
        out = out.meta("this computer");
    }
    if new {
        out = out.state("just paired", Tone::Success);
    }
    // Not this one, nor when the workspace can't say which this is: it would cut the app off.
    if d.here == Some(false) {
        let (id, name) = (d.key.clone(), d.name.clone());
        let ask = move |s: &mut App| {
            mine(s).out = Some(Out {
                key: id.clone(),
                name: name.clone(),
                busy: false,
                error: None,
            });
        };
        let out_button = words_button(cx, format!("{key}.out"), "Sign out", Tone::Quiet, live(s), ask);
        out = out.control(out_button.label(format!("Sign out {}", d.name)));
    }
    out.into()
}

/// "today 14:02", "yesterday 16:40", "Thu 14:02", "12 Oct", "12 Oct 2025".
fn when(at: i64, now: i64, h24: bool) -> String {
    let clock = words::clock(at, h24);
    match words::day(now) - words::day(at) {
        ..=0 => format!("today {clock}"),
        1 => format!("yesterday {clock}"),
        2..=6 => format!("{} {clock}", words::short(at, now, h24)),
        _ => words::when(at, now, h24),
    }
}

/// Pairing a phone: the code to scan or to type, then the phone.
fn steps(mine: &State, cx: &mut Cx<App>, it: &Pairing, now: i64) -> El {
    let t = theme::of(cx);
    let quiet = |words: &str| text(words).font(theme::sm()).color(t.quiet).wrap();
    let paired = mine.paired();
    let mut over = false;
    let body = match (&it.step, paired) {
        (_, Some(phone)) => {
            let says = format!("{} paired. It acts as you on this workspace now.", phone.name);
            let words = text(says).font(theme::sm()).color(t.text).wrap();
            let mark = icon(&icons::CHECK, 14.0, t.success);
            let out = row().w_full().items_center().gap(8.0).role("status");
            out.child(mark).child(words.min_w(0.0).shrink())
        }
        (Step::Making, _) => quiet("Making a code…").role("status"),
        (Step::Failed(why), _) => {
            over = true;
            let says = format!("Couldn't make a code: {why}");
            kit::said(t, &says, theme::sm(), t.danger).wrap().role("alert")
        }
        (Step::Shown(code, _), _) if code.until <= now => {
            over = true;
            quiet("This code expired, unused. Make a new one to pair the phone.").role("status")
        }
        (Step::Shown(code, picture), _) => {
            // The minutes left: said anew as each runs out.
            let minutes = (code.until - now + 59_999) / 60_000;
            cx.wake_at_unix(code.until - (minutes - 1) * 60_000);
            shown(cx, code, picture.as_ref(), minutes)
        }
    };
    let close = |s: &mut App, tx: &mut Tx| {
        mine_closed(s);
        tx.focus_when_shown(ADD, tx.by_keys());
    };
    let ends = match paired {
        Some(_) => kit::button(cx, CLOSE, "Done", Kind::Primary, close).into(),
        None => words_button(cx, CLOSE, "Cancel", Tone::Quiet, true, close),
    };
    let mut out = setting(cx, "Pair a phone");
    if over {
        out = out.control(kit::button(cx, "devices.pair.again", "New code", Kind::Primary, pair));
    }
    El::from(out.control(ends).below(body)).key("devices.pairing")
}

fn mine_closed(s: &mut App) {
    mine(s).pairing = None;
}

fn shown(cx: &Cx<App>, code: &Code, picture: Option<&Pixels>, minutes: i64) -> El {
    let t = theme::of(cx);
    let words = |words: &str| text(words).font(theme::sm()).color(t.text).wrap();
    let small = |words: &str| text(words).font(theme::xs()).color(t.quiet).wrap();
    let value = |words: &str, style| text(words).font(style).color(t.text).selects(t).wrap_anywhere();
    let field = |name: &str, value: El| {
        let name = small(name).w(62.0).shrink_by(0.0);
        row().w_full().items_baseline().gap(12.0).child(name).child(value.min_w(0.0).shrink())
    };
    let mono = theme::sm().mono();
    let fields = col()
        .w_full()
        .gap(4.0)
        .child(field("Workspace", value(&code.hub, mono)))
        .child(field("Code", value(&code.code, mono.strong())));
    let until = words::clock(code.until, cx.uses_24_hour_time());
    let unit = if minutes == 1 { "minute" } else { "minutes" };
    let life = format!("Works once, for {minutes} more {unit} (until {until}).");
    let beside = col()
        .grow(1.0)
        .min_w(240.0)
        .items_start()
        .gap(8.0)
        .child(words("Scan it with the fleetd app on your phone, or with its Camera."))
        .child(small("Or open the app, then enter:"))
        .child(fields)
        .child(small(&life));
    let picture = picture.map(|it| {
        // A point inside the edge, which it would cover.
        let code = el().size(198.0, 198.0).radius(radius::MD - 1.0).pixels(it).image_filter(ImageFilter::Nearest);
        el().key("devices.pair.qr")
            .size(200.0, 200.0)
            .shrink_by(0.0)
            .radius(radius::MD)
            .border(1.0, t.hairline)
            .padding(1.0)
            .child(code)
            .role("image")
            .label("Pairing QR code")
    });
    let out = row().w_full().flex_wrap().gaps(16.0, 24.0).items_start();
    out.children(picture).child(beside)
}

/// Asks before it signs a device out.
pub(super) fn ask(s: &App, cx: &Cx<App>) -> Option<El> {
    let out = s.screens.settings.account.devices.out.as_ref()?;
    let close = |s: &mut App| {
        let mine = mine(s);
        if mine.out.as_ref().is_some_and(|o| !o.busy) {
            mine.out = None;
        }
    };
    let go = |s: &mut App| {
        let Some(out) = &mut mine(s).out else { return };
        (out.busy, out.error) = (true, None);
        let ask = Ask::SignOut(out.key.clone());
        s.send(ask.into());
    };
    let label = format!("Sign out {}", out.name);
    let sure = kit::button(cx, "device.out.sure", &label, Kind::Danger, go);
    let d = Dialog {
        title: format!("{label}?"),
        words: Some("It stops working on this workspace at once. To use it again, pair it again.".into()),
        body: super::account::wrong(cx, out.error.as_deref()),
        foot: vec![
            kit::button(cx, "device.out.cancel", "Cancel", Kind::Secondary, close).disabled(out.busy).into(),
            sure.busy(out.busy).into(),
        ],
        width: 520.0,
    };
    Some(dialog(cx, "device.out", d, close))
}
