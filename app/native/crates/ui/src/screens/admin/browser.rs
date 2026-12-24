//! Which way agents' browsers go out, on a workspace in fleetd cloud: from fleetd's computers' own addresses, through one
//! of the workspace's machines, or through a proxy an admin pastes. At rest it is one row.

use link::calls::admin::{Act, Ask, Browser, ProxyAt, Route, proxy_problem};
use link::seal::Secret;
use rune::{Cx, El, TextEdit, Tx, col, el, row, text};

use super::{Kept, act, again, begin, busy, failed, line_input, boxed};
use crate::State as App;
use crate::icons;
use crate::kit::menu::item;
use crate::kit::{self, Kind, Selects};
use crate::screens::settings::parts::{Leaf, Tone, card, leaf, live, note, notice, setting};
use crate::screens::settings::{self, Page};
use crate::theme;

/// Picked and not saved yet, over what is kept.
pub(super) struct Mine {
    pub kept: Kept<Browser>,
    way: Option<Way>,
    machine: Option<String>,
    proxy: TextEdit,
    /// What was pasted is in the clear.
    shown: bool,
}

impl Default for Mine {
    fn default() -> Self {
        Mine {
            kept: Kept::default(),
            way: None,
            machine: None,
            proxy: TextEdit::new("").secure(),
            shown: false,
        }
    }
}

impl Mine {
    /// Back to what is kept; a pasted proxy is wiped.
    pub fn clear(&mut self) {
        let kept = std::mem::take(&mut self.kept);
        *self = Mine { kept, ..Mine::default() };
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Way {
    Off,
    Machine,
    Proxy,
}

impl Way {
    const ALL: [Way; 3] = [Way::Off, Way::Machine, Way::Proxy];

    fn words(self) -> &'static str {
        match self {
            Way::Off => "Off",
            Way::Machine => "Through one of your computers",
            Way::Proxy => "Your own proxy",
        }
    }
}

/// One to come reads as off.
fn way(it: &Browser) -> Way {
    match it.mode {
        Route::Machine => Way::Machine,
        Route::Proxy => Way::Proxy,
        _ => Way::Off,
    }
}

const WHY: &str = "Websites see the address your agents' browsers connect from, and fleetd's computers change address, so sites may ask you to sign in again or show captchas. Route it through one of your computers or your own proxy and sites always see the same address. Only agents on fleetd's computers: agents on your own computers always use their own address.";
const PASTE: &str = "Paste its URL with the user name and password, starting with http://, https:// or socks5://. It's stored encrypted, and its password is never shown again.";
const LIKE: &str = "http://user:password@proxy.example.com:8080";

pub(super) fn routes(a: &Act) -> bool {
    matches!(a, Act::Route(_) | Act::Proxy)
}

pub(super) fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    let card = card(cx, "Network");
    if !settings::about(s).serves("browser_egress_get") {
        let words = "This workspace can't route browser traffic yet: update fleetd on it.";
        return leaf().child(card.child(note(cx, words)));
    }
    let kept = &s.screens.admin.browser.kept;
    leaf().child(card.children(kept.view(s, cx, "where browser traffic goes", again, |it| rows(s, cx, it))))
}

fn rows(s: &App, cx: &Cx<App>, it: &Browser) -> Vec<El> {
    let mine = &s.screens.admin.browser;
    let kept = way(it);
    let picked = mine.way.unwrap_or(kept);
    let able = live(s) && !busy(s, routes);
    let choose = boxed(cx, "browser.way", "Route browser traffic", picked.words(), able, move |s| {
        let one = |to: Way| {
            let pick = move |s: &mut App, _: &mut Tx| {
                s.screens.admin.browser.way = Some(to);
                if to == Way::Off && kept != Way::Off {
                    route(s, None);
                }
            };
            let now = s.screens.admin.browser.way.unwrap_or(kept);
            item(to.words(), pick).checked(to == now).into()
        };
        Way::ALL.map(one).into()
    });
    let mut out = vec![setting(cx, "Route browser traffic").hint(WHY).control(choose).into()];
    match picked {
        Way::Off => {}
        Way::Machine if it.machines.is_empty() => out.push(no_computer(cx)),
        Way::Machine => out.push(through(s, cx, it, able)),
        Way::Proxy => out.push(proxy(s, cx, it, able)),
    }
    if let Some(why) = failed(s, routes) {
        out.push(col().w_full().py(6.0).child(notice(cx, Tone::Danger, why, None)));
    }
    if picked != Way::Off || kept != Way::Off || it.problem.is_some() {
        out.push(seen(cx, it));
    }
    out
}

fn no_computer(cx: &Cx<App>) -> El {
    let to = |s: &mut App| settings::show(s, Page::Machines);
    let add = kit::button(cx, "browser.machines", "Open Machines", Kind::Secondary, to).build();
    let words = "None of your own computers is connected yet. Add one, then choose it here.";
    setting(cx, "Computer").line(words).control(add).into()
}

fn through(s: &App, cx: &Cx<App>, it: &Browser, able: bool) -> El {
    let picked = s.screens.admin.browser.machine.as_ref();
    let first = it.machines.first().map(|m| &m.id);
    let now = picked.or(it.machine.as_ref()).or(first).cloned().unwrap_or_default();
    let named = |id: &str| {
        let m = it.machines.iter().find(|m| m.id == id);
        // It may have left the workspace since.
        let kept = it.name.as_deref().filter(|_| it.machine.as_deref() == Some(id));
        m.map_or_else(|| kept.unwrap_or(id).to_owned(), called)
    };
    let of = "Computer to route browser traffic through";
    let current = now.clone();
    let choose = boxed(cx, "browser.machine", of, named(&now), able, move |s| {
        let all = s.screens.admin.browser.kept.last.iter().flat_map(|it| &it.machines);
        let one = |m: &link::calls::admin::Through| {
            let id = m.id.clone();
            let pick = move |s: &mut App, _: &mut Tx| {
                s.screens.admin.browser.machine = Some(id.clone());
            };
            item(called(m), pick).checked(m.id == current).into()
        };
        all.map(one).collect()
    });
    let hint = "Sites see this computer's address. Keep it online: while it's offline, agents can't open a browser.";
    let out = setting(cx, "Computer").hint(hint);
    if way(it) == Way::Machine && it.machine.as_ref() == Some(&now) {
        return out.control(choose).into();
    }
    let press = move |s: &mut App| route(s, Some(now.clone()));
    out.control(choose).control(save(s, cx, "browser.save", able, press)).into()
}

fn called(m: &link::calls::admin::Through) -> String {
    if m.online { m.name.clone() } else { format!("{} (offline)", m.name) }
}

fn save(s: &App, cx: &Cx<App>, key: &str, able: bool, press: impl Fn(&mut App) + 'static) -> El {
    let label = if busy(s, routes) { "Saving…" } else { "Save" };
    kit::button(cx, key, label, Kind::Primary, press).disabled(!able).build()
}

fn proxy(s: &App, cx: &Cx<App>, it: &Browser, able: bool) -> El {
    let t = theme::of(cx);
    let typed = &s.screens.admin.browser.proxy.text;
    let wrong = proxy_problem(typed).filter(|_| !typed.trim().is_empty());
    let line = match &it.proxy {
        Some(p) if way(it) == Way::Proxy => {
            format!("Using {}://{}. Paste a new URL to change it.", p.scheme, address(p))
        }
        _ => PASTE.into(),
    };
    let field = line_input(cx, "browser.proxy", "Proxy URL", &s.screens.admin.browser.proxy, |s| {
        &mut s.screens.admin.browser.proxy
    });
    let field = field.font(theme::xs().mono().lh(20.0)).placeholder(LIKE, t.faint);
    let field = field.disabled(!able).on_submit(|s: &mut App, _: &mut Tx| paste(s));
    let ready = able && !typed.trim().is_empty() && wrong.is_none();
    let save = save(s, cx, "browser.proxy.save", ready, paste);
    let (glyph, says) = match s.screens.admin.browser.shown {
        true => (&icons::EYE_OFF, "Hide the proxy URL"),
        false => (&icons::EYE, "Show the proxy URL"),
    };
    let eye = kit::icon_button(cx, "browser.proxy.eye", glyph, says, 24.0, |s: &mut App, _: &mut Tx| {
        let mine = &mut s.screens.admin.browser;
        mine.shown = !mine.shown;
        mine.proxy.set_revealed(mine.shown);
    });
    let field = el().grow(1.0).min_w(0.0).child(field.w_full().pr(32.0));
    let field = field.child(eye.pin(None, None, Some(3.0), Some(3.0)));
    let line_of = row().w_full().items_center().gap(8.0).child(field).child(save);
    let out = setting(cx, "Proxy URL").line(line).below(line_of);
    match wrong {
        Some(why) => {
            let why = text(why).font(theme::sm()).color(t.danger).wrap().role("alert");
            out.below(why).into()
        }
        None => out.into(),
    }
}

/// An IPv6 host in brackets, so its port doesn't read as part of it.
fn address(p: &ProxyAt) -> String {
    let ProxyAt { host, port, .. } = p;
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

/// Where it goes now, in one line.
fn now(it: &Browser) -> String {
    match way(it) {
        Way::Off => "Browser traffic goes through fleetd's computers, whose address changes.".into(),
        Way::Machine => {
            let name = it.name.as_deref().or(it.machine.as_deref()).unwrap_or("the chosen computer");
            if it.online == Some(false) {
                format!("{name} is offline, so agents can't open a browser until it's back.")
            } else {
                format!("Browser traffic goes through {name}.")
            }
        }
        Way::Proxy => match &it.proxy {
            Some(p) => format!("Browser traffic goes through your proxy at {}.", address(p)),
            None => "Browser traffic goes through your proxy.".into(),
        },
    }
}

fn seen(cx: &Cx<App>, it: &Browser) -> El {
    let t = theme::of(cx);
    let value = it.address.clone().unwrap_or_else(|| "—".into());
    let value = text(value).font(theme::xs().mono()).color(t.text).selects(t);
    let out = setting(cx, "Address sites see").control(value);
    if let Some(why) = &it.problem {
        return out.below(notice(cx, Tone::Danger, &**why, None)).into();
    }
    let mut line = now(it);
    if let Some(at) = &it.changed {
        let when = crate::words::when(at.0, cx.unix_ms(), cx.uses_24_hour_time());
        line += &format!(" Changed {when}");
        if let Some(by) = &it.by {
            line += &format!(" by {by}");
        }
        line.push('.');
    }
    out.line(line).into()
}

fn route(s: &mut App, machine: Option<String>) {
    s.screens.admin.failed.retain(|(a, _)| !routes(a));
    act(s, Act::Route(machine));
}

/// From the field into the seal; nothing else has it.
fn paste(s: &mut App) {
    let mine = &mut s.screens.admin;
    let typed = &mine.browser.proxy.text;
    let Some(it) = mine.browser.kept.last.as_ref().filter(|_| proxy_problem(typed).is_none()) else {
        return;
    };
    let ask = Ask::Proxy { key: it.key.clone(), url: Secret::new(typed) };
    mine.failed.retain(|(a, _)| !routes(a));
    if begin(mine, &Act::Proxy) {
        s.send(ask.into());
    }
}

/// How a change went: what was picked gives way to what is kept, as it does to why it isn't.
pub(super) fn done(mine: &mut Mine, act: &Act, good: bool) {
    if !good {
        if *act == Act::Route(None) {
            mine.way = None;
        }
        return;
    }
    if let Some(it) = &mut mine.kept.last {
        // The rest comes with the next read; until then it says no address of the way before.
        (it.address, it.problem, it.changed, it.proxy) = (None, None, None, None);
        match act {
            Act::Route(Some(id)) => {
                let m = it.machines.iter().find(|m| m.id == *id);
                (it.name, it.online) = (m.map(|m| m.name.clone()), m.map(|m| m.online));
                (it.mode, it.machine) = (Route::Machine, Some(id.clone()));
            }
            Act::Proxy => it.mode = Route::Proxy,
            _ => it.mode = Route::Off,
        }
    }
    mine.clear();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_proxys_address_never_runs_into_its_port() {
        let at = |host: &str| {
            address(&ProxyAt { scheme: "http".into(), host: host.into(), port: 8080 })
        };
        assert_eq!(at("h.example"), "h.example:8080");
        assert_eq!(at("2001:db8::1"), "[2001:db8::1]:8080");
        assert_eq!(at("[2001:db8::1]"), "[2001:db8::1]:8080");
    }
}
