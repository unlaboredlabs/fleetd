//! The frame of every signed-in screen: the sidebar flush down the left, the screen beside it.

mod list;
pub mod order;
pub(crate) mod place;
mod section;
mod sidebar;

use std::cell::Cell;
use std::collections::BTreeMap;

use link::json::{Json, Obj};
use link::model::{BotId, HIDDEN, Section};
use rune::{ColorScheme, Cx, El, Mods, TextEdit, Tx, col, el, row};

use crate::State;
use crate::screens::palette::Uses;
use crate::screens::settings::banners::Banners;
use crate::screens::{self, Screen};
use crate::theme;
pub(crate) use list::{bot_menu_under, mood};

pub struct Shell {
    /// Put away in a wide window, by ⌘B.
    away: bool,
    /// Whether the window is narrow, and whether the list was asked for since it became so.
    narrow: Cell<bool>,
    asked: Cell<bool>,
    pub width: f32,
    pub by_name: bool,
    /// One line a bot.
    pub compact: bool,
    /// Sections folded or opened by the person; any other is open, Hidden folded.
    pub folded: BTreeMap<String, bool>,
    /// Light, dark, or the system's.
    pub look: ColorScheme,
    /// How large everything is, of `SIZES`.
    pub size: f32,
    /// Whether the system shows this app's notifications.
    pub banners: Banners,
    /// What was run from the palette: the most used comes first.
    pub uses: Uses,
    /// What a part keeps for its next start, as text under its own name.
    kept: BTreeMap<String, String>,
    /// The clock, held still for pictures.
    pub now: Option<i64>,
    /// The rows as they were when the pointer came over them.
    pub(crate) held: Option<Vec<BotId>>,
    /// ⌘ (Ctrl) is down: the numbers show.
    jump: bool,
    lift: Option<place::Lift>,
    /// The sidebar's own edge under the pointer, for its width.
    grabbed: Option<f32>,
    /// How the window last looked, for a menu's marks.
    dark: Cell<bool>,
    /// A section being named.
    naming: Option<section::Naming>,
    /// Where the last keys of a dialog that has closed go.
    spare: TextEdit,
}

pub const WIDTH: f32 = 256.0;
/// Below this the list is out of the way until it is asked for.
const NARROW: f32 = 1000.0;
const NARROWEST: f32 = 208.0;
const WIDEST: f32 = 400.0;

/// Today's (its main/textSize.ts): from where a Mac's lights still clear the first row's button, to where a window still
/// fits a laptop.
const SIZES: [f32; 5] = [0.9, 1.0, 1.1, 1.25, 1.5];
/// The narrowest and lowest a window goes at the plain size.
pub const LEAST: (f32, f32) = (900.0, 560.0);

impl Default for Shell {
    fn default() -> Self {
        Shell {
            away: false,
            narrow: Cell::new(false),
            asked: Cell::new(false),
            width: WIDTH,
            by_name: false,
            compact: false,
            folded: BTreeMap::new(),
            look: ColorScheme::System,
            size: 1.0,
            banners: Banners::default(),
            uses: Uses::new(),
            kept: BTreeMap::new(),
            now: None,
            held: None,
            jump: false,
            lift: None,
            grabbed: None,
            dark: Cell::new(false),
            naming: None,
            spare: TextEdit::new(""),
        }
    }
}

impl Shell {
    /// Whether the list is put away now.
    pub fn closed(&self) -> bool {
        if self.narrow.get() {
            !self.asked.get()
        } else {
            self.away
        }
    }

    pub fn close(&mut self, closed: bool) {
        if self.narrow.get() {
            self.asked.set(!closed);
        } else {
            self.away = closed;
        }
    }

    /// How much of the window's width the list takes.
    pub fn room(&self) -> f32 {
        if self.closed() { 0.0 } else { self.width }
    }

    /// Before anything is drawn: a window that becomes narrow puts the list away, a wide one has it as it was left.
    pub(crate) fn sized(&self, window: f32) {
        if self.narrow.replace(window < NARROW) != (window < NARROW) {
            self.asked.set(false);
        }
    }

    /// What `keep` was given under this name, here or before a restart.
    pub fn kept(&self, name: &str) -> Option<&str> {
        self.kept.get(name).map(String::as_str)
    }

    /// Keeps a part's own text, in every workspace alike: filters, a width. Not for what a workspace said.
    pub fn keep(&mut self, name: &str, text: impl Into<String>) {
        self.kept.insert(name.into(), text.into());
    }

    /// One size up or down; the last one stays.
    pub(crate) fn step(&mut self, up: bool) {
        let next = |size: &&f32| {
            if up {
                **size > self.size
            } else {
                **size < self.size
            }
        };
        let found = if up {
            SIZES.iter().find(next)
        } else {
            SIZES.iter().rev().find(next)
        };
        self.size = *found.unwrap_or(&self.size);
    }

    /// The least the window may be at this size: never so narrow that the page has less room than at the plain one.
    pub fn least(&self) -> (f32, f32) {
        ((LEAST.0 * self.size).round(), LEAST.1)
    }

    pub fn is_folded(&self, section: &str) -> bool {
        self.folded
            .get(section)
            .copied()
            .unwrap_or(section == HIDDEN)
    }

    /// A bot that opens is in sight, its section with it.
    pub(crate) fn unfold(&mut self, sections: &[Section], bot: &BotId) {
        let section = order::section_of(sections, bot);
        if self.is_folded(section) {
            self.folded.insert(section.into(), false);
        }
    }

    /// What outlives the window, as text for a file.
    pub fn saved(&self) -> String {
        let folded = self.folded.iter();
        let uses = self.uses.iter().fold(Obj::new(), |all, (id, (n, last))| {
            let one = Obj::new().num("count", *n).num("last", *last as u64);
            all.raw(id, &one.end())
        });
        Obj::new()
            .num("width", self.width as u64)
            .bool("closed", self.away)
            .bool("byName", self.by_name)
            .bool("compact", self.compact)
            .num("textSize", (self.size * 100.0).round() as u64)
            .str(
                "look",
                match self.look {
                    ColorScheme::Light => "light",
                    ColorScheme::Dark => "dark",
                    _ => "system",
                },
            )
            .raw(
                "folded",
                &folded
                    .fold(Obj::new(), |all, (id, yes)| all.bool(id, *yes))
                    .end(),
            )
            .raw("uses", &uses.end())
            .raw(
                "kept",
                &self
                    .kept
                    .iter()
                    .fold(Obj::new(), |all, (name, text)| all.str(name, text))
                    .end(),
            )
            .end()
    }

    /// Takes back what `saved` said; what it can't read stays as it is.
    pub fn restore(&mut self, text: &str) {
        let Some(saved) = Json::parse_str(text) else {
            return;
        };
        let yes = |key: &str| saved.get(key).and_then(Json::bool).unwrap_or_default();
        if let Some(width) = saved.get("width").and_then(Json::f64) {
            self.width = (width as f32).clamp(NARROWEST, WIDEST);
        }
        self.away = yes("closed");
        self.by_name = yes("byName");
        self.compact = yes("compact");
        let size = saved.get("textSize").and_then(Json::f64).unwrap_or(100.0) as f32 / 100.0;
        self.size = SIZES
            .into_iter()
            .find(|it| (it - size).abs() < 0.01)
            .unwrap_or(1.0);
        self.look = match saved.get("look").and_then(Json::str).as_deref() {
            Some("light") => ColorScheme::Light,
            Some("dark") => ColorScheme::Dark,
            _ => ColorScheme::System,
        };
        let folded = saved.get("folded").and_then(Json::entries);
        self.folded = folded
            .into_iter()
            .flatten()
            .filter_map(|(id, yes)| Some((id.into(), yes.bool()?)))
            .collect();
        let uses = saved.get("uses").and_then(Json::entries);
        let one = |(id, one): (_, Json)| {
            let num = |key| one.get(key).and_then(Json::f64);
            Some((
                String::from(id),
                (num("count")? as u64, num("last")? as i64),
            ))
        };
        self.uses = uses.into_iter().flatten().filter_map(one).collect();
        let kept = saved.get("kept").and_then(Json::entries);
        self.kept = kept
            .into_iter()
            .flatten()
            .filter_map(|(name, text)| Some((name.into(), text.str()?.into())))
            .collect();
    }

    fn fold(&mut self, section: &str) {
        let folded = !self.is_folded(section);
        self.folded.insert(section.into(), folded);
    }
}

/// For `App::on_modifiers`: while ⌘ (Ctrl) alone is down the bots wear their numbers.
pub fn modifiers(s: &mut State, mods: Mods, _: &mut Tx) {
    s.shell.jump = mods.cmd && !mods.shift && !mods.alt;
}

/// The window: signing in and getting started have it whole, any other screen shares it with the sidebar.
pub fn view(s: &State, cx: &mut Cx<State>) -> El {
    if screens::trouble::missing(s).is_some()
        || matches!(screens::shown(s), Screen::SignIn | Screen::Start)
    {
        let page = col().w_full().h_full().children(top());
        return page.child(screens::view(s, cx));
    }
    let t = theme::of(cx);
    let main = col()
        .key("main")
        .grow(1.0)
        .min_w(0.0)
        .h_full()
        .fill(t.bg)
        .children(top())
        .children(screens::machines::moved_banner(s, cx))
        // As high as what the line above leaves it: a screen's own height is all of its place.
        .child(
            el().w_full()
                .grow(1.0)
                .min_h(0.0)
                .child(screens::view(s, cx)),
        );
    let panel = (screens::shown(s) == Screen::Chat).then(|| screens::panel::beside(s, cx));
    let panel = panel.flatten();
    let frame = row().w_full().h_full().fill(t.frame).items_stretch();
    let naming = section::dialog(s, cx);
    if s.shell.closed() {
        return frame.child(main).children(panel).children(naming);
    }
    frame
        .child(sidebar::view(s, cx))
        .child(main.border_sides([0.0, 0.0, 0.0, 1.0], t.hairline))
        .children(panel)
        .child(edge(s, t))
        .children(naming)
}

/// A Mac's window has no title bar of its own: what lies along its top moves it, and a double press there zooms it. Its
/// buttons keep their presses.
pub(crate) fn moves(el: El) -> El {
    if cfg!(target_os = "macos") {
        el.window_drag().wheel_passes_below()
    } else {
        el
    }
}

/// The strip that moves a Mac's window from every screen. It lies under the screen, whose buttons and fields come first.
fn top() -> Option<El> {
    let strip = || el().key("window.top").absolute(0.0, 0.0).w_full().h(28.0);
    cfg!(target_os = "macos").then(|| moves(strip()))
}

/// Where the sidebar meets the screen: eight points to take it by, a line that shows once the pointer is on it.
fn edge(s: &State, t: &'static theme::Theme) -> El {
    let held = s.shell.grabbed.is_some();
    row()
        .key("sidebar.edge")
        .absolute(s.shell.width - 4.0, 0.0)
        .w(8.0)
        .h_full()
        .justify_center()
        .hover_group()
        .cursor(rune::Cursor::ResizeEw)
        .role("separator")
        .label("Sidebar width")
        .child(
            el().w(2.0)
                .h_full()
                .fill(if held { t.border } else { t.border.alpha(0.0) })
                .group_fill(t.border),
        )
        .on_drag(|s: &mut State, d, _| match d.phase {
            rune::Phase::Down if d.clicks == 2 => s.shell.width = WIDTH,
            rune::Phase::Down => s.shell.grabbed = Some(s.shell.width),
            rune::Phase::Up => s.shell.grabbed = None,
            rune::Phase::Move => {
                if let Some(from) = s.shell.grabbed {
                    s.shell.width = (from + d.dx).round().clamp(NARROWEST, WIDEST);
                }
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_text_grows_and_shrinks_by_todays_steps() {
        let mut shell = Shell::default();
        let mut steps = |up: bool| {
            let mut step = || {
                shell.step(up);
                shell.size
            };
            [step(), step(), step(), step()]
        };
        assert_eq!(steps(true), [1.1, 1.25, 1.5, 1.5]);
        assert_eq!(steps(false), [1.25, 1.1, 1.0, 0.9]);
        assert_eq!(steps(false), [0.9; 4]);
        shell.size = 1.5;
        assert_eq!(shell.least(), (1350.0, 560.0));
    }

    #[test]
    fn a_sidebar_comes_back_as_it_was_left() {
        let mut left = Shell::default();
        (left.width, left.compact, left.look) = (300.0, true, ColorScheme::Dark);
        left.step(true);
        left.step(true);
        left.fold("one");
        left.uses.insert("bot:devbox/a".into(), (3, 7));
        left.keep("panel", r#"{"tab":"plan"}"#);
        let mut back = Shell::default();
        back.restore("nothing a sidebar wrote");
        back.restore(&left.saved());
        assert_eq!(back.saved(), left.saved());
        assert_eq!(back.size, 1.25);
        assert_eq!(back.kept("panel"), Some(r#"{"tab":"plan"}"#));
        assert!(back.is_folded("one") && back.is_folded(HIDDEN));
    }
}
