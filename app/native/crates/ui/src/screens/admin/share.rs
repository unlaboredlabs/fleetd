//! Dev servers shared as links that only the workspace's signed-in people open: whether they may be, where they live on a
//! workspace of one's own, and, folded, every open one.

use link::calls::admin::{Act, By, Share, Shares};
use link::model::Machine;
use rune::{Cx, El, TextEdit, Tx, col, text};

use super::people::place;
use super::{Kept, act, again, busy, fail_line, failed, line_input, boxed};
use crate::State as App;
use crate::icons;
use crate::kit::menu::item;
use crate::kit::{self, Kind};
use crate::screens::settings::parts::{Leaf, Tone, card, entry, leaf, list, live, note, notice, setting, words_button};
use crate::screens::settings::{self, cloud};
use crate::theme;
use crate::words;

#[derive(Default)]
pub(super) struct Mine {
    pub kept: Kept<Shares>,
    /// The preview address, while it is edited.
    at: Option<TextEdit>,
    /// The open links are out.
    out: bool,
    machine: Option<String>,
    port: TextEdit,
}

impl Mine {
    pub fn clear(&mut self) {
        let kept = std::mem::take(&mut self.kept);
        *self = Mine { kept, ..Mine::default() };
    }
}

const WHY: &str = "Agents and people can share an app running on a dev server as a link, to open it in a browser or on a phone. Only the workspace's signed-in members can open one, and each link ends after a few hours.";
const WHERE: &str = "A web address just for share links, where every subdomain reaches this workspace, like https://preview.example.com (it needs a wildcard DNS record and certificate). Don't use the workspace's own address.";
const PORT: &str = "Pick a dev server already running on one of the workspace's machines: its port becomes a link that works for two hours.";
const KEPT: &str = "Its computer keeps running up to 2\u{a0}h after the agent finishes. Renew to keep it longer.";

pub(super) fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    let card = card(cx, "Share links");
    if !settings::about(s).serves("share_links_list") {
        let words = "This workspace has no share links yet: update fleetd on it.";
        return leaf().child(card.child(note(cx, words)));
    }
    let kept = &s.screens.admin.share.kept;
    leaf().child(card.children(kept.view(s, cx, "the share links", again, |it| rows(s, cx, it))))
}

fn rows(s: &App, cx: &Cx<App>, it: &Shares) -> Vec<El> {
    let of = |a: &Act| matches!(a, Act::Sharing(_));
    let to = !it.on;
    let off = !live(s) || busy(s, of);
    let toggle = move |s: &mut App| act(s, Act::Sharing(to));
    let switch = kit::switch(cx, "share.on", "Allow share links", it.on, off, toggle);
    let allow = setting(cx, "Allow share links").hint(WHY).control(switch);
    let mut out = vec![fail_line(cx, allow, failed(s, of)).into()];
    if !cloud(s) {
        out.push(address(s, cx, it));
    }
    out.push(open_links(s, cx, it));
    out
}

fn at(s: &mut App) -> &mut TextEdit {
    let mine = &mut s.screens.admin.share;
    let kept = mine.kept.last.as_ref().and_then(|it| it.address.as_deref());
    mine.at.get_or_insert_with(|| TextEdit::new(kept.unwrap_or_default()))
}

fn address(s: &App, cx: &Cx<App>, it: &Shares) -> El {
    let t = theme::of(cx);
    let of = |a: &Act| matches!(a, Act::ShareAt(_));
    let kept = it.address.as_deref().unwrap_or_default();
    let able = live(s) && !busy(s, of);
    let still = TextEdit::new(kept);
    let edit = s.screens.admin.share.at.as_ref().unwrap_or(&still);
    let field = line_input(cx, "share.address", "Preview address", edit, at);
    let field = field
        .w(260.0)
        .font(theme::xs().mono().lh(20.0))
        .placeholder("https://preview.example.com", t.faint)
        .disabled(!able)
        .on_submit(|s: &mut App, _: &mut Tx| keep_address(s));
    let label = if busy(s, of) { "Saving…" } else { "Save" };
    let save = kit::button(cx, "share.address.save", label, Kind::Secondary, keep_address);
    let save = save.disabled(!able || edit.text.trim() == kept).build();
    let mut out = setting(cx, "Preview address").hint(WHERE).control(field).control(save);
    if it.address.is_none() {
        let words = "None yet. Set one before anyone can make links.";
        out = out.below(text(words).font(theme::sm()).color(t.warning).wrap());
    }
    fail_line(cx, out, failed(s, of)).into()
}

fn keep_address(s: &mut App) {
    let typed = at(s).text.trim().to_owned();
    let kept = s.screens.admin.share.kept.last.as_ref();
    if kept.is_some_and(|it| it.address.as_deref().unwrap_or_default() != typed) {
        act(s, Act::ShareAt(typed));
    }
}

fn open_links(s: &App, cx: &Cx<App>, it: &Shares) -> El {
    let n = it.links.len();
    let open = s.screens.admin.share.out;
    let label = match n {
        _ if open => "Hide".into(),
        0 => "None".into(),
        n => format!("{n} open"),
    };
    let fold = kit::button(cx, "share.links", label, Kind::Secondary, |s: &mut App| {
        let mine = &mut s.screens.admin.share;
        mine.out = !mine.out;
    });
    let row = setting(cx, "Open links").control(fold.build().expanded(open));
    if !open {
        return row.into();
    }
    let mut out = col().w_full();
    out = if n == 0 {
        out.child(note(cx, "No open links. Agents make them as they start dev servers."))
    } else {
        out.child(list("Open links", it.links.iter().map(|l| link(s, cx, l))))
    };
    if it.on && it.address.is_some() {
        out = out.child(port(s, cx));
    }
    row.below(out).into()
}

/// The link's own changes, by its name.
fn of(name: &str) -> impl Fn(&Act) -> bool + '_ {
    move |a| matches!(a, Act::Renew(n) | Act::Stop(n) | Act::Open(n) if n == name)
}

fn link(s: &App, cx: &Cx<App>, it: &Share) -> El {
    let (now, h24) = (cx.unix_ms(), cx.uses_24_hour_time());
    let on = place(s, &it.machine);
    let by = match it.by.kind {
        By::Agent => "Made by an agent".into(),
        _ => format!("Made by {}", it.by.name),
    };
    let until = words::clock(it.until.0, h24);
    let until = match words::day(it.until.0) == words::day(now) {
        true => until,
        false => format!("{} {until}", words::weekday(it.until.0)),
    };
    let port = format!("Port {}", it.port);
    let meta = match it.label {
        Some(_) => format!("port {} on {on}", it.port),
        None => format!("on {on}"),
    };
    let mut out = entry(cx, format!("share.{}", it.name), it.label.clone().unwrap_or(port))
        .icon(&icons::MONITOR_PLAY)
        .meta(meta)
        .line(format!("{by} · open until {until}"));
    if it.machine == "hosted" {
        out = out.line(KEPT);
    }
    let able = live(s) && !busy(s, of(&it.name));
    let going = |a: Act| busy(s, move |b| *b == a);
    let open = Act::Open(it.name.clone());
    let label = if going(open.clone()) { "Opening…" } else { "Open" };
    let press = move |s: &mut App| act(s, open.clone());
    let open = kit::button(cx, format!("share.open.{}", it.name), label, Kind::Secondary, press);
    out = out.control(open.disabled(!able).build());
    for (label, key, does) in [
        ("Renew", "renew", Act::Renew(it.name.clone())),
        ("Stop", "stop", Act::Stop(it.name.clone())),
    ] {
        let press = move |s: &mut App| act(s, does.clone());
        let key = format!("share.{key}.{}", it.name);
        out = out.control(words_button(cx, key, label, Tone::Quiet, able, press));
    }
    if let Some((a, why)) = s.screens.admin.failed.iter().find(|(a, _)| of(&it.name)(a)) {
        let what = if matches!(a, Act::Stop(_)) { "stopped" } else { "renewed" };
        let why = settings::parts::said(why);
        let words = format!("The link wasn't {what}: {why}");
        out = out.below(notice(cx, Tone::Danger, words, None));
    }
    out.into()
}

fn by_name(s: &App) -> Vec<&Machine> {
    let mut all: Vec<_> = s.machines.iter().collect();
    all.sort_by_key(|m| m.name.to_lowercase());
    all
}

/// The machine picked, or the first, and the port typed, once it is one.
fn chosen(s: &App) -> (Option<&str>, Option<u32>) {
    let mine = &s.screens.admin.share;
    let first = by_name(s).into_iter().next().map(|m| &m.id);
    let machine = mine.machine.as_ref().or(first);
    let port = mine.port.text.parse().ok().filter(|n| (1..=65535).contains(n));
    (machine.map(|m| &**m), port)
}

fn port(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let title = setting(cx, "Share a port").hint(PORT);
    let (Some(machine), port) = chosen(s) else {
        return title.line("None of your own machines is connected yet.").into();
    };
    let of = |a: &Act| matches!(a, Act::SharePort { .. });
    let able = live(s) && !busy(s, of);
    let current = machine.to_owned();
    let pick = boxed(cx, "share.machine", "Machine", place(s, machine), able, move |s| {
        let one = |m: &Machine| {
            let id = m.id.clone();
            let set = move |s: &mut App, _: &mut Tx| s.screens.admin.share.machine = Some(id.clone());
            item(m.name.clone(), set).checked(m.id == current).into()
        };
        by_name(s).into_iter().map(one).collect()
    });
    let edit = &s.screens.admin.share.port;
    let field = line_input(cx, "share.port", "Port", edit, |s| &mut s.screens.admin.share.port)
        .w(84.0)
        .placeholder("5173", t.faint)
        .disabled(!able)
        .on_input_change(|s: &mut App, _: &mut Tx| {
            let edit = &mut s.screens.admin.share.port;
            let digits: String = edit.text.chars().filter(char::is_ascii_digit).take(5).collect();
            if digits != edit.text {
                *edit = TextEdit::new(digits);
            }
        })
        .on_submit(|s: &mut App, _: &mut Tx| share(s));
    let label = if busy(s, of) { "Sharing…" } else { "Share" };
    let go = kit::button(cx, "share.go", label, Kind::Secondary, share);
    let go = go.disabled(!able || port.is_none()).build();
    let out = title.control(pick).control(field).control(go);
    let out = match failed(s, of) {
        Some(why) => {
            out.below(notice(cx, Tone::Danger, format!("The port wasn't shared: {why}"), None))
        }
        None => out,
    };
    out.into()
}

fn share(s: &mut App) {
    if let (Some(machine), Some(port)) = chosen(s) {
        let machine = machine.to_owned();
        act(s, Act::SharePort { machine, port });
    }
}

/// It is done: as it is now, before the workspace says so again.
pub(super) fn done(mine: &mut Mine, act: &Act) {
    let Some(it) = &mut mine.kept.last else { return };
    match act {
        Act::Sharing(on) => it.on = *on,
        Act::ShareAt(url) => {
            it.address = Some(url.clone()).filter(|u| !u.is_empty());
            mine.at = None;
        }
        Act::Stop(name) => it.links.retain(|l| l.name != *name),
        Act::SharePort { .. } => mine.port = TextEdit::new(""),
        _ => {}
    }
}

#[cfg(test)]
impl Mine {
    pub fn port_typed(&self) -> &str {
        &self.port.text
    }
}
