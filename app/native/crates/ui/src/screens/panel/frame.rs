//! How the panel stands beside the chat: open or not, how wide, and on which of its tabs.

use link::json::{Json, Obj};
use rune::{Cx, El, Key, KeyEvent, Phase, Tx, col, el, row, text};

use super::{Tab, look::Look, phone, simple};
use crate::State as App;
use crate::icons::{self, icon};
use crate::screens::chat::composer;
use crate::screens::settings::{self, Page};
use crate::screens::{self, files, plan, pulls};
use crate::theme::{self, QUICK, Weight, radius};

/// A window under this has no room for the panel: it goes by itself there, and comes when asked for.
const NARROW: f32 = 1000.0;
/// What the chat keeps, however wide the panel is taken.
const CHAT: f32 = 360.0;
const LEAST: f32 = 320.0;
const MOST: f32 = 800.0;
/// The least a page needs that is read in it.
const PAGE: f32 = 480.0;
/// Of the window, until the person sets a width, and no more than this.
const SHARE: f32 = 0.3;
const FIRST: f32 = 520.0;
/// How far an arrow key moves its edge.
const STEP: f32 = 16.0;

/// What stays with the person: in every workspace, after a restart too.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Frame {
    pub open: bool,
    pub tab: Tab,
    /// As the person set it, for lists and for a page read in it.
    pub width: Option<f32>,
    pub wide: Option<f32>,
}

const TABS: [(Tab, &str); 7] = [
    (Tab::Agents, "agents"),
    (Tab::Shipping, "shipping"),
    (Tab::Plan, "plan"),
    (Tab::Artifacts, "artifacts"),
    (Tab::Pinned, "pinned"),
    (Tab::Phone, "phone"),
    (Tab::History, "history"),
];

impl Frame {
    pub fn of(s: &App) -> Frame {
        let kept = s.shell.kept("panel").and_then(Json::parse_str);
        let get = |key: &str| kept.and_then(|k| k.get(key));
        let tab = get("tab").and_then(Json::str);
        let tab = TABS.iter().find(|(_, name)| tab.as_deref() == Some(name));
        Frame {
            open: get("open").and_then(Json::bool).unwrap_or(true),
            tab: tab.map_or(Tab::Agents, |(tab, _)| *tab),
            width: get("width").and_then(Json::f64).map(|w| w as f32),
            wide: get("wide").and_then(Json::f64).map(|w| w as f32),
        }
    }

    fn keep(self, s: &mut App) {
        let tab = TABS.iter().find(|(tab, _)| *tab == self.tab);
        let mut out = Obj::new()
            .bool("open", self.open)
            .str("tab", tab.map_or("agents", |(_, name)| name));
        for (name, width) in [("width", self.width), ("wide", self.wide)] {
            if let Some(width) = width {
                out = out.num(name, width as u64);
            }
        }
        s.shell.keep("panel", out.end());
    }
}

fn narrow(window: f32) -> bool {
    window < NARROW
}

/// Whether it stands beside the chat now.
pub fn open(s: &App) -> bool {
    let mine = &s.screens.panel;
    if s.open.is_none() {
        false
    } else if narrow(mine.window.get()) {
        mine.asked.get()
    } else {
        Frame::of(s).open
    }
}

pub fn set_open(s: &mut App, open: bool) {
    if narrow(s.screens.panel.window.get()) {
        s.screens.panel.asked.set(open);
    } else {
        Frame { open, ..Frame::of(s) }.keep(s);
    }
}

/// The tab that it is on. A simple bot's has one page instead, `Agents`, and over it what is kept.
pub fn tab(s: &App) -> Tab {
    if simple::is(s) {
        s.screens.panel.simple.saved.unwrap_or(Tab::Agents)
    } else {
        Frame::of(s).tab
    }
}

/// Shows a tab, the panel with it.
pub fn show(s: &mut App, tab: Tab) {
    s.screens.panel.page = None;
    if simple::is(s) {
        s.screens.panel.simple.saved = matches!(tab, Tab::Artifacts | Tab::Pinned).then_some(tab);
        return set_open(s, true);
    }
    Frame { tab, ..Frame::of(s) }.keep(s);
    set_open(s, true);
}

/// Whether what is open in it is read at a page's measure.
fn wide(s: &App) -> bool {
    screens::wide(s, tab(s))
}

/// Whether a page read in it leaves the chat its room.
pub fn holds_page(s: &App) -> bool {
    let window = s.screens.panel.window.get();
    let side = s.shell.room();
    window - side - CHAT >= PAGE
}

/// The least and the most it can be now, and how wide it is until the person says.
fn room(s: &App) -> (f32, f32, f32) {
    let window = s.screens.panel.window.get();
    let side = s.shell.room();
    let room = window - side - CHAT;
    let (least, most, first) = if wide(s) {
        (PAGE, 1400.0, (window * 0.55).min(1040.0))
    } else {
        (LEAST, MOST, (window * SHARE).min(FIRST))
    };
    let most = room.clamp(least, most);
    (least, most, first.round().clamp(least, most))
}

/// How wide it stands; 0 while it is closed.
pub fn width(s: &App, cx: &mut Cx<App>) -> f32 {
    let mine = &s.screens.panel;
    let now = cx.window_size().0;
    let was = mine.window.replace(now);
    if was != 0.0 && narrow(was) != narrow(now) {
        // Asked for in a narrow window it stays until that has been wide.
        mine.asked.set(false);
    }
    let seen = on_show(s);
    if mine.told != seen && mine.woke.replace(Some(seen)) != Some(seen) {
        // `tick` tells the tabs; without this it would first run with the next press. Once: a wake is due at once, so
        // asking with every view would never end where nothing ticks.
        cx.wake_at_unix(cx.unix_ms());
    }
    if !open(s) {
        return 0.0;
    }
    let (least, most, first) = room(s);
    let frame = Frame::of(s);
    let set = if wide(s) { frame.wide } else { frame.width };
    set.unwrap_or(first).clamp(least, most)
}

/// The tab that is seen now.
pub fn on_show(s: &App) -> Option<Tab> {
    let chat = crate::screens::shown(s) == crate::screens::Screen::Chat;
    (chat && open(s)).then(|| tab(s))
}

pub fn view(s: &App, cx: &mut Cx<App>, look: Look, body: El) -> El {
    let t = look.t;
    let width = width(s, cx);
    let head = if !simple::is(s) {
        Some(tabs(s, cx, look, width))
    } else {
        // What is open in it has its own way back.
        (s.screens.panel.simple.saved.is_some() && !wide(s)).then(|| simple::back(cx))
    };
    col()
        .key("panel")
        .role("complementary")
        .label("The bot's work")
        .w(width)
        .h_full()
        .fill(t.panel)
        .border_sides([0.0, 0.0, 0.0, 1.0], t.hairline)
        .children(head)
        .child(col().key("panel.body").w_full().grow(1.0).min_h(0.0).child(body))
        .child(edge(s, look, width))
        // A press on what takes no keys leaves them with the panel, so that Escape is its own then too.
        .focusable(true)
        .tab_index(-1)
        .focus_on_press()
        .on_key(|s: &mut App, e: &KeyEvent, tx: &mut Tx| {
            let out = e.key == Key::Escape;
            if out {
                escape(s, tx);
            }
            out
        })
}

/// Closes the innermost of what is open here, and the panel last. The keyboard stays in the panel until then, so
/// that a second press closes it.
pub fn escape(s: &mut App, tx: &mut Tx) {
    let tab = tab(s);
    if screens::back(s, tab, tx) {
        return;
    }
    if s.screens.panel.simple.saved.take().is_some() {
        tx.focus(format!("simple.{tab:?}"), false);
        tx.instant();
    } else if s.screens.panel.page.take().is_some() {
        tx.focus(format!("panel.{tab:?}"), false);
        tx.instant();
    } else {
        set_open(s, false);
        tx.focus(composer::FIELD, false);
    }
}

struct Head {
    tab: Tab,
    name: &'static str,
    icon: &'static rune::Icon,
    help: &'static str,
    count: usize,
}

/// The tabs there are now.
fn heads(s: &App) -> Vec<Head> {
    let (todos, news) = plan::counts(s);
    let head = |tab, name, icon, help, count| Head {
        tab,
        name,
        icon,
        help,
        count,
    };
    let mut out = vec![
        head(
            Tab::Agents,
            "Agents",
            &icons::BOT,
            "The AI workers on this bot, and what each is doing right now.",
            super::list::count(s),
        ),
        head(
            Tab::Shipping,
            "Shipping",
            &icons::SHIP,
            "Changes on their way into main: what merges now, the line behind it, and the other pull requests.",
            pulls::count(s).unwrap_or(0),
        ),
        head(
            Tab::Plan,
            "Plan",
            &icons::LIST_CHECKS,
            "The lead’s to-do list, ticked off as work lands, and the work it asked your other bots for.",
            todos,
        ),
    ];
    // What a bot may never have shows once it is there, or is asked for.
    let files = files::count(s).unwrap_or(0);
    if files > 0 || Frame::of(s).tab == Tab::Artifacts {
        out.push(head(
            Tab::Artifacts,
            "Artifacts",
            &icons::FILE_TEXT,
            "Reports the lead and its agents published here, every version kept, and the files sent in the chat.",
            0,
        ));
    }
    // The capsule under the chat's own opens it.
    if Frame::of(s).tab == Tab::Pinned {
        out.push(head(
            Tab::Pinned,
            "Pinned",
            &icons::PIN,
            "The messages pinned in this chat, the same for everyone in it.",
            0,
        ));
    }
    if phone::any(s) || Frame::of(s).tab == Tab::Phone {
        out.push(head(
            Tab::Phone,
            "Phone",
            &icons::SMARTPHONE,
            "The real iPhone plugged into a Mac, which agents borrow one at a time: who holds it, live, and its earlier uses.",
            0,
        ));
    }
    out.push(head(
        Tab::History,
        "History",
        &icons::HISTORY,
        "What happened here while you were away, and what you and the lead decided.",
        news,
    ));
    out
}

fn tabs(s: &App, cx: &mut Cx<App>, look: Look, width: f32) -> El {
    let t = look.t;
    let on = Frame::of(s).tab;
    let heads = heads(s);
    // Measured in today's app: under this their words don't fit.
    let small = width - 24.0 - 32.0 < if heads.len() > 4 { 390.0 } else { 300.0 };
    let one = |h: Head| {
        let open = h.tab == on;
        let (tab, count) = (h.tab, h.count.to_string());
        let color = if open { t.text } else { t.quiet };
        let name = if small {
            icon(h.icon, 14.0, color).group_color(t.text)
        } else {
            text(h.name).font(theme::md().medium()).color(color).group_color(t.text)
        };
        let says = if h.count > 0 { format!("{}, {count}", h.name) } else { h.name.into() };
        let el = row()
            .key(format!("panel.{}", h.name))
            .role("tab")
            .label(says)
            .a11y_selected(open)
            .focusable(true)
            .hover_group()
            .items_center()
            .justify_center()
            .gap(4.0)
            .h(28.0)
            .px(8.0)
            .radius(radius::SM)
            .hover_motion(QUICK, QUICK)
            .focus_ring(2.0, -2.0, t.focus)
            .help(if small { format!("{}\n{}", h.name, h.help) } else { h.help.into() })
            .on_press(move |s: &mut App, _: &mut Tx| show(s, tab))
            .child(name)
            .children((h.count > 0).then(|| {
                text(count)
                    .font(look.figures(theme::xs()))
                    .color(if open { t.quiet } else { t.faint })
            }));
        let el = if open { el.fill(t.selected) } else { el.hover_fill(t.hover) };
        if small { el.grow(1.0) } else { el }
    };
    let list = row()
        .role("tablist")
        .label("The panel")
        .focus_group()
        .items_center()
        .gap(2.0)
        .grow(1.0)
        .min_w(0.0)
        .children(heads.into_iter().map(one));
    crate::shell::moves(row())
        .key("panel.head")
        .w_full()
        .h(48.0)
        .px(12.0)
        .gap(4.0)
        .items_center()
        .child(list)
        .child(gear(cx))
}

pub fn gear(cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    row()
        .key("panel.settings")
        .role("button")
        .label("Bot settings")
        .focusable(true)
        .hover_group()
        .center()
        .size(28.0, 28.0)
        .radius(radius::SM)
        .hover_fill(t.hover)
        .hover_motion(QUICK, QUICK)
        .focus_ring(2.0, -2.0, t.focus)
        .help("The bot’s settings: its connections, sign-ins, approvals and memory")
        .on_press(|s: &mut App, _: &mut Tx| {
            if let Some(bot) = s.open.clone() {
                settings::open_bot(s, bot, Page::Bot);
            }
        })
        .child(icon(&icons::SETTINGS, 14.0, t.quiet).group_color(t.text))
}

/// While it is closed: the way to open it, at the end of the chat's bar.
pub fn door(s: &App, cx: &Cx<App>) -> Option<El> {
    if open(s) || s.open.is_none() {
        return None;
    }
    let t = theme::of(cx);
    Some(
        row()
            .key("panel.show")
            .role("button")
            .label("Show the panel")
            .focusable(true)
            .hover_group()
            .center()
            .size(32.0, 32.0)
            .radius(radius::PILL)
            .hover_fill(t.hover)
            .hover_motion(QUICK, QUICK)
            .focus_ring(2.0, 1.0, t.focus)
            .help("Show the panel: agents, shipping, the plan and history")
            .on_press(|s: &mut App, _: &mut Tx| set_open(s, true))
            // The sidebar's own mark, turned round.
            .child(
                icon(&icons::PANEL_LEFT, 16.0, t.quiet)
                    .group_color(t.text)
                    .icon_rotation(std::f32::consts::PI),
            ),
    )
}

/// Its edge, to take it wider or narrower by.
fn edge(s: &App, look: Look, width: f32) -> El {
    let t = look.t;
    let held = s.screens.panel.grabbed.is_some();
    let set = |s: &mut App, to: Option<f32>| {
        let (least, most, _) = room(s);
        let width = to.map(|w| w.round().clamp(least, most));
        let was = Frame::of(s);
        if wide(s) { Frame { wide: width, ..was } } else { Frame { width, ..was } }.keep(s);
    };
    row()
        .key("panel.edge")
        .absolute(0.0, 0.0)
        .w(8.0)
        .h_full()
        .hover_group()
        .cursor(rune::Cursor::ResizeEw)
        .role("separator")
        .label("Resize the panel")
        .help("Drag to resize; double-click to reset")
        .focusable(true)
        .child(
            el().w(2.0)
                .h_full()
                .fill(if held { t.border } else { t.border.alpha(0.0) })
                .group_fill(t.border),
        )
        .on_drag(move |s: &mut App, d, _| match d.phase {
            Phase::Down if d.clicks == 2 => set(s, None),
            Phase::Down => s.screens.panel.grabbed = Some(width),
            Phase::Up => s.screens.panel.grabbed = None,
            Phase::Move => {
                if let Some(from) = s.screens.panel.grabbed {
                    set(s, Some(from - d.dx));
                }
            }
        })
        .on_key(move |s: &mut App, e: &KeyEvent, _: &mut Tx| {
            let by = if e.mods.shift { 4.0 * STEP } else { STEP };
            let to = match e.key {
                Key::Left => Some(width + by),
                Key::Right => Some(width - by),
                Key::Home => Some(0.0),
                Key::End => Some(f32::MAX),
                Key::Enter => None,
                _ => return false,
            };
            set(s, to);
            true
        })
}
