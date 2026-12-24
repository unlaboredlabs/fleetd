//! What Connections is drawn with: a row of its list, a tile that adds something, the facts on an item's own page, the
//! faces of who has it. The arrow keys walk rows and tiles alike.

use std::rc::Rc;

use link::model::{Bot, BotId};
use rune::{Cx, El, Key, KeyEvent, Tx, col, el, row, text};

use super::model::{self, Wrong};
use crate::State as App;
use crate::face::{self, Look};
use crate::glyph::{Glyph, glyph};
use crate::icons::{self, icon};
use crate::kit::{self, Item, Kind, Menu};
use crate::screens::Act;
use crate::screens::settings::parts::Tone;
use crate::theme::{self, QUICK, Theme, Weight, radius};

/// The keys a person walks with the arrows: a row of the list is a line of its own, tiles are a line of three.
pub type Walk = Rc<Vec<Vec<String>>>;

pub fn bare(e: &KeyEvent) -> bool {
    !(e.mods.shift || e.mods.alt || e.mods.cmd || e.mods.ctrl)
}

/// Goes to what lies that way of `from`; false when the key isn't one of these.
pub fn step(walk: &Walk, from: &str, e: &KeyEvent, tx: &mut Tx) -> bool {
    let place = |line: &Vec<String>| line.iter().position(|k| k == from);
    let mut all = walk.iter().enumerate();
    let Some((line, at)) = all.find_map(|(l, keys)| Some((l, place(keys)?))) else {
        return false;
    };
    let near = |line: usize| walk.get(line).and_then(|keys| keys.get(at).or(keys.last()));
    let to = match e.key {
        Key::Up => line.checked_sub(1).and_then(near),
        Key::Down => near(line + 1),
        Key::Left if walk[line].len() > 1 => at.checked_sub(1).map(|at| &walk[line][at]),
        Key::Right if walk[line].len() > 1 => walk[line].get(at + 1),
        _ => return false,
    };
    if !bare(e) {
        return false;
    }
    if let Some(to) = to {
        tx.scroll_into_view(to.clone());
        tx.focus(to.clone(), true);
    }
    true
}

fn walked(t: &Theme, out: El, walk: &Walk, key: String) -> El {
    let (walk, from) = (walk.clone(), key.clone());
    out.key(key)
        .focusable(true)
        .focus_ring(2.0, -2.0, t.focus)
        .on_key(move |_: &mut App, e: &KeyEvent, tx: &mut Tx| step(&walk, &from, e, tx))
}

/// Words with their backticks gone: one plain line.
pub fn plain(words: &str) -> String {
    words.replace('`', "")
}

pub fn ink(t: &Theme, tone: Tone) -> rune::Color {
    match tone {
        Tone::Quiet => t.quiet,
        Tone::Success => t.success,
        Tone::Warning => t.warning,
        Tone::Danger => t.danger,
    }
}

fn sign(t: &Theme, tone: Tone) -> El {
    let state = if tone == Tone::Danger { Glyph::Failed } else { Glyph::Waiting };
    glyph(t, state, "", 2.0).mt(5.0).shrink_by(0.0)
}

/// What is wrong, calmly: fleetd's own mark for it in its colour, the words in the text's.
pub fn trouble(t: &Theme, wrong: &Wrong) -> El {
    let words = text(plain(&wrong.words)).font(theme::sm()).color(t.text);
    let words = words.wrap().max_lines(2).min_w(0.0).shrink();
    let out = row().max_w_full().items_start().gap(6.0).role("status");
    out.child(sign(t, wrong.tone)).child(words.help_when_truncated(plain(&wrong.words)))
}

/// The same on an item's page, whole, with what explains it.
pub fn trouble_whole(t: &Theme, wrong: &Wrong, detail: Option<&str>) -> El {
    let said = |words: &str, color| kit::said(t, words, theme::sm(), color);
    let words = col().min_w(0.0).grow(1.0).gap(4.0).child(said(&wrong.words, t.text));
    let words = words.children(detail.map(|d| said(d, t.quiet)));
    let out = row().w_full().items_start().gap(6.0).role("status");
    out.child(sign(t, wrong.tone)).child(words)
}

/// Quiet words at a row's end; `busy` with the mark of something under way.
pub fn word(t: &Theme, words: &str, busy: bool) -> El {
    let said = text(words).font(theme::sm()).color(t.quiet).nowrap();
    if !busy {
        return said;
    }
    let out = row().items_center().gap(6.0).role("status").label(words).busy(true);
    out.child(glyph(t, Glyph::Working, words, 2.0)).child(said)
}

pub fn bot_face(s: &App, cx: &Cx<App>, bot: &Bot, size: f32) -> El {
    let own = s.screens.chat.pictures.portrait(bot.picture.as_ref(), size);
    own.unwrap_or_else(|| {
        let look = Look::new(&bot.id.to_string(), &bot.color, &bot.shape);
        face::bot(cx, &look, face::Mood::default(), size)
    })
}

const FACES: usize = 4;

/// The bots that alone have it, one's name beside it; the words on hover. Nothing while every bot does.
pub fn faces(s: &App, cx: &Cx<App>, list: Option<&[BotId]>) -> Option<El> {
    let t = theme::of(cx);
    let list = list?;
    let words = model::picked(Some(list), &s.bots);
    if words == "Every bot" {
        return None;
    }
    let has: Vec<&Bot> = s.bots.iter().filter(|b| list.contains(&b.id)).collect();
    let short = |words: String| text(words).font(theme::sm()).color(t.quiet).truncate().max_w(128.0);
    let hint = match has.as_slice() {
        [] => return Some(short(words)),
        [one] => one.title.clone(),
        all => {
            let all: Vec<_> = all.iter().map(|b| b.title.as_str()).collect();
            format!("Only {}", all.join(", "))
        }
    };
    let more = match has.len() {
        1 => Some(has[0].title.clone()),
        n if n > FACES => Some(format!("+{}", n - FACES)),
        _ => None,
    };
    let one = |(at, bot): (usize, &&Bot)| {
        let face = bot_face(s, cx, bot, 20.0).a11y_hidden();
        if at == 0 { face } else { face.ml(-5.0) }
    };
    let out = row().items_center().role("image").label(words).help(hint);
    let out = out.children(has.iter().take(FACES).enumerate().map(one));
    Some(out.children(more.map(|m| short(m).ml(6.0))))
}

/// One connection: its mark, its name and whose it is, a quiet word, what mends it, its switch and its menu. A press
/// anywhere on it opens its page.
#[derive(Default)]
pub struct Line {
    pub key: String,
    pub mark: Option<El>,
    pub name: String,
    /// Whose account it is, or what it may do.
    pub account: Option<String>,
    pub faces: Option<El>,
    pub word: Option<(String, bool)>,
    pub wrong: Option<Wrong>,
    pub fix: Option<El>,
    pub switch: Option<El>,
    pub more: Option<El>,
    /// Turned off: its mark and name stand back.
    pub off: bool,
    pub open: Option<Act>,
}

impl Line {
    pub fn draw(self, s: &App, cx: &Cx<App>, walk: &Walk) -> El {
        let t = theme::of(cx);
        let dim = if self.off { 0.55 } else { 1.0 };
        let name = text(self.name.clone()).font(theme::md().medium()).color(t.text);
        let name = name.truncate().min_w(0.0).shrink().opacity(dim);
        // The name keeps its whole width; what tells it apart has what is left.
        let account = self.account.map(|words| {
            let out = text(words.clone()).font(theme::md()).color(t.quiet).truncate();
            out.w(0.0).grow(1.0).min_w(0.0).help_when_truncated(words)
        });
        let top = row().w_full().items_center().gap(8.0).child(name);
        let mut words = col().grow(1.0).min_w(0.0).items_start().child(top.children(account));
        let mut lead = el().shrink_by(0.0).opacity(dim).a11y_hidden().children(self.mark);
        let word = self.word.filter(|_| self.wrong.is_none());
        let busy = word.as_ref().is_some_and(|(_, busy)| *busy);
        if let Some(wrong) = &self.wrong {
            words = words.child(trouble(t, wrong));
            lead = lead.self_start();
        }
        let end = row().items_center().shrink_by(0.0).gap(12.0);
        let end = end
            .children(self.faces.filter(|_| !busy))
            .children(word.map(|(words, busy)| self::word(t, &words, busy)))
            .children(self.fix)
            .children(self.switch)
            .children(self.more.map(|m| m.ml(-4.0)));
        let held = s.menu.as_ref().is_some_and(|m| m.is_at(&format!("{}.more", self.key)));
        let out = row().w_full().min_h(44.0).px(8.0).py(3.0).gap(12.0).items_center();
        let out = out.radius(radius::SM).label(self.name).child(lead).child(words).child(end);
        let Some(open) = self.open else {
            return out.key(self.key).role("listitem");
        };
        let out = out.role("button").hover(t.row_hover).hover_motion(QUICK, QUICK);
        let out = if held { out.fill(t.row_hover) } else { out };
        walked(t, out, walk, self.key).on_press(move |s: &mut App, tx: &mut Tx| open(s, tx))
    }
}

/// Everything else a row can do, in groups with a line between them.
pub fn more(
    cx: &Cx<App>,
    row_key: &str,
    of: &str,
    groups: impl Fn(&App) -> Vec<Vec<Item>> + Clone + 'static,
) -> El {
    let (key, label) = (format!("{row_key}.more"), format!("{of}: more"));
    let (at, named) = (key.clone(), label.clone());
    let items = move |s: &App| {
        let mut out = Vec::new();
        for group in groups(s).into_iter().filter(|g| !g.is_empty()) {
            if !out.is_empty() {
                out.push(Item::Line);
            }
            out.extend(group);
        }
        out
    };
    quiet(cx, key, &icons::ELLIPSIS, label, move |s: &mut App| {
        s.menu = Some(Menu::new(kit::At::UnderEnd(at.clone()), named.clone(), items.clone()));
    })
}

/// What mends a row, or something on a page.
pub fn fix<M>(
    cx: &Cx<App>,
    key: String,
    label: &str,
    off: bool,
    press: impl rune::IntoPressHandler<M>,
) -> El {
    kit::button(cx, key, label, Kind::Secondary, press).disabled(off).into()
}

/// Something to add: its mark and its name; what it is for on hover, or under it where the tiles have the window.
pub struct Tile {
    pub key: String,
    pub mark: El,
    pub name: String,
    pub label: String,
    pub what: String,
    /// One is there already: this adds another account.
    pub again: bool,
    pub busy: bool,
    pub told: bool,
    pub press: Act,
}

impl Tile {
    pub fn draw(self, cx: &Cx<App>, walk: &Walk) -> El {
        let t = theme::of(cx);
        let mark = if self.busy {
            row().size(20.0, 20.0).center().child(glyph(t, Glyph::Working, &self.name, 3.0))
        } else {
            self.mark
        };
        let name = text(self.name.clone()).font(theme::md().medium()).color(t.text).truncate();
        let added = self.again.then(|| text("Added").font(theme::sm()).color(t.quiet));
        let top = row().max_w_full().items_center().gap(8.0);
        let words = col().grow(1.0).min_w(0.0).items_start();
        let words = words.child(top.child(name.min_w(0.0).shrink()).children(added));
        let out = row().w_full().min_h(40.0).px(8.0).gap(12.0).radius(radius::SM).role("button");
        let out = out.label(self.label).busy(self.busy);
        let out = out.hover(t.row_hover).hover_motion(QUICK, QUICK);
        let out = if self.told {
            let what = text(self.what).font(theme::sm()).color(t.quiet).wrap();
            out.items_start().py(10.0).child(mark).child(words.child(what))
        } else {
            let hint = match self.again {
                true => format!("Add another {} account", self.name),
                false => self.what,
            };
            out.items_center().child(mark).child(words).help(hint)
        };
        let (press, busy) = (self.press, self.busy);
        walked(t, out, walk, self.key).on_press(move |s: &mut App, tx: &mut Tx| {
            if !busy {
                press(s, tx);
            }
        })
    }
}

/// Tiles, `wide` of them in a line.
pub fn tiles(tiles: Vec<El>, wide: usize) -> El {
    let mut out = col().w_full();
    let mut all = tiles.into_iter().peekable();
    while all.peek().is_some() {
        let mut line = row().w_full().items_start();
        for _ in 0..wide {
            let cell = el().w_frac(1.0 / wide as f32).min_w(0.0);
            line = line.child(cell.children(all.next()));
        }
        out = out.child(line);
    }
    out
}

/// A group's quiet heading over its rows.
pub fn heading(t: &Theme, words: &str) -> El {
    let words = text(words).font(theme::sm().medium()).color(t.quiet).role("heading");
    words.pl(8.0).pr(8.0).pt(4.0).pb(6.0)
}

/// Quiet words where rows would be.
pub fn nothing(t: &Theme, words: impl Into<String>) -> El {
    let words = text(words.into()).font(theme::md()).color(t.quiet).wrap();
    col().w_full().px(8.0).pt(6.0).role("status").child(words)
}

/// What went wrong with something just tried.
pub fn problem(t: &Theme, words: &str) -> El {
    kit::said(t, words, theme::sm(), t.danger).role("alert")
}

/// A fact on an item's page: what it is, its value, and what changes it at the end.
pub fn fact(t: &Theme, label: &str, value: El, end: Option<El>) -> El {
    let name = text(label).font(theme::md()).color(t.quiet).w(116.0).shrink_by(0.0);
    let out = row().w_full().min_h(44.0).gap(16.0).items_center().role("group").label(label);
    let value = col().grow(1.0).min_w(0.0).items_start().child(value);
    out.child(name).child(value).children(end)
}

/// The same with more than a line to say: its label stands at the top.
pub fn fact_tall(t: &Theme, label: &str, value: El, end: Option<El>) -> El {
    fact(t, label, value, end).items_start().py(10.0)
}

pub fn value(t: &Theme, words: &str) -> El {
    let out = text(words).font(theme::md()).color(t.text).truncate().max_w_full();
    out.help_when_truncated(words)
}

/// An address or a command.
pub fn mono(t: &Theme, words: &str) -> El {
    let out = text(words).font(theme::xs().mono().lh(20.0)).color(t.text);
    out.truncate().max_w_full().selectable(true).help_when_truncated(words)
}

/// What a menu picks from: the pick itself in a button, for its `on_press` to open the menu.
pub fn pick_button(t: &Theme, key: String, label: String, words: &str, off: bool) -> El {
    let ink = if off { t.faint } else { t.text };
    let words = text(words).font(theme::md().medium()).color(ink).truncate().min_w(0.0).shrink();
    let out = row().h(28.0).max_w(260.0).px(10.0).gap(6.0).items_center().radius(radius::SM);
    let out = out.key(key).role("button").label(label).fill(t.raised);
    let out = out.child(words).child(icon(&icons::CHEVRON_DOWN, 14.0, t.quiet).shrink_by(0.0));
    if off {
        return out.border(1.0, t.hairline).disabled(true);
    }
    let shadow = theme::drop(1.0, 1.0, 0.0, t.shadow.alpha(t.shadow.a * 0.45));
    let out = out.border(1.0, t.text.alpha(0.13)).box_shadow(shadow);
    let out = out.focusable(true).focus_ring(2.0, 0.0, t.focus);
    out.hover(t.hover).hover_motion(QUICK, QUICK)
}

/// A glyph alone, with nothing round it until it is pointed at.
pub fn quiet<M>(
    cx: &Cx<App>,
    key: impl Into<String>,
    of: &'static rune::Icon,
    label: impl Into<String>,
    press: impl rune::IntoPressHandler<M>,
) -> El {
    let t = theme::of(cx);
    bare_glyph(t, key.into(), icon(of, 14.0, t.quiet).group_color(t.text), label.into(), press)
}

/// The same in the text's colour, for one that stands beside fields.
pub fn ghost<M>(
    cx: &Cx<App>,
    key: String,
    of: &'static rune::Icon,
    label: String,
    press: impl rune::IntoPressHandler<M>,
) -> El {
    let t = theme::of(cx);
    bare_glyph(t, key, icon(of, 14.0, t.text), label, press)
}

fn bare_glyph<M>(
    t: &Theme,
    key: String,
    glyph: El,
    label: String,
    press: impl rune::IntoPressHandler<M>,
) -> El {
    let out = row().center().size(28.0, 28.0).shrink_by(0.0).radius(radius::SM).key(key);
    let out = out.role("button").focusable(true).hover_group().label(label).child(glyph);
    out.hover(t.hover).hover_motion(QUICK, QUICK).on_press(press)
}

/// Who has it: none is every bot, new ones too. `Give` gets a new pick.
pub type List = Rc<dyn Fn(&App) -> Option<Vec<BotId>>>;
pub type Give = Rc<dyn Fn(&mut App, Option<Vec<BotId>>)>;

/// The pick of bots: its words, and a menu of them that stays open. `least`: one has to stay.
#[derive(Clone)]
pub struct Bots {
    pub key: String,
    pub list: List,
    pub give: Give,
    pub least: bool,
}

impl Bots {
    pub fn picker(self, s: &App, cx: &Cx<App>, off: bool) -> El {
        let t = theme::of(cx);
        let words = model::picked((self.list)(s).as_deref(), &s.bots);
        let out = pick_button(t, self.key.clone(), format!("Bots: {words}"), &words, off);
        if off { out } else { out.on_press(move |s: &mut App| self.open(s, t)) }
    }

    fn open(&self, s: &mut App, t: &'static Theme) {
        let at = kit::At::UnderEnd(self.key.clone());
        let me = self.clone();
        s.menu = Some(Menu::new(at, "Bots", move |s| me.items(s, t)).min_w(200.0));
    }

    fn items(&self, s: &App, t: &'static Theme) -> Vec<Item> {
        let now = (self.list)(s);
        let every = model::picked(now.as_deref(), &s.bots) == "Every bot";
        // A menu closes as a row of it runs; this one stands again, as a pick is often of several.
        let pick = |label: &str, on: bool, to: Option<Vec<BotId>>| {
            let me = self.clone();
            let run = move |s: &mut App, _: &mut Tx| {
                (me.give)(s, to.clone());
                me.open(s, t);
            };
            kit::item(label, run).checked(on)
        };
        let none = (!self.least && every).then(Vec::new);
        let all = pick("Every bot", every, none).disabled(self.least && every);
        let mut out = vec![all.into(), Item::Line];
        for bot in &s.bots {
            let list = if every { None } else { now.as_deref() };
            let on = list.is_none_or(|all| all.contains(&bot.id));
            let to = model::toggled(list, &bot.id, &s.bots);
            let last = self.least && to.as_ref().is_some_and(Vec::is_empty);
            let own = s.screens.chat.pictures.portrait(bot.picture.as_ref(), 20.0);
            let look = Look::new(&bot.id.to_string(), &bot.color, &bot.shape);
            let face = own.unwrap_or_else(|| face::worn(t, &look, face::Mood::default(), 20.0));
            out.push(pick(&bot.title, on, to).mark(face).disabled(last).into());
        }
        out
    }
}

const COPIED_MS: i64 = 2_000;

fn copied(s: &App, cx: &Cx<App>, key: &str) -> bool {
    let Some((at, when)) = &s.screens.connections.copied else {
        return false;
    };
    let until = when + COPIED_MS;
    let on = at == key && cx.unix_ms() < until;
    if on {
        cx.wake_at_unix(until);
    }
    on
}

/// Says "Copied" for a moment after its press; `words` are read only then.
pub fn copy_button(
    s: &App,
    cx: &Cx<App>,
    key: &'static str,
    label: &str,
    words: impl Fn(&App) -> Option<String> + 'static,
) -> El {
    let done = copied(s, cx, key);
    let label = if done { "Copied" } else { label };
    let press = move |s: &mut App, tx: &mut Tx| {
        if let Some(words) = words(s) {
            tx.copy(words);
            super::mine(s).copied = Some((key.into(), crate::now()));
        }
    };
    kit::button(cx, key, label, Kind::Secondary, press).tall().into()
}

/// The same as a glyph, at the end of a line that is one of many: a tick for a moment.
pub fn copy_icon(s: &App, cx: &Cx<App>, key: String, label: &str, words: String) -> El {
    let done = copied(s, cx, &key);
    let glyph = if done { &icons::CHECK } else { &icons::COPY };
    let label = if done { "Copied".into() } else { format!("Copy {label}") };
    let of = key.clone();
    let press = move |s: &mut App, tx: &mut Tx| {
        tx.copy(words.clone());
        super::mine(s).copied = Some((of.clone(), crate::now()));
    };
    ghost(cx, key, glyph, label, press)
}

/// One line to copy: in a box as a field's, Copy beside it.
pub fn copy_line(
    s: &App,
    cx: &Cx<App>,
    key: &'static str,
    label: &str,
    words: &str,
    from: impl Fn(&App) -> Option<String> + 'static,
) -> El {
    let t = theme::of(cx);
    let line = text(words).font(theme::xs().mono().lh(20.0)).color(t.text).nowrap();
    // The words are cut where a field's are, inside its edge.
    let line = row().key(format!("{key}.words")).label(label).w_full().scroll_x().child(line.selectable(true));
    let shown = row().h(36.0).px(12.0).items_center().grow(1.0).min_w(0.0).radius(radius::MD);
    let shown = shown.fill(t.inset).border(1.0, t.field_border).child(line);
    let copy = copy_button(s, cx, key, "Copy", from);
    row().w_full().gap(8.0).items_center().child(shown).child(copy)
}

/// A name over something that isn't a field.
pub fn named(t: &Theme, name: &str, of: El, about: Option<&str>) -> El {
    let name = text(name).font(theme::md().strong()).color(t.text);
    let about = about.map(|w| text(w).font(theme::xs()).color(t.quiet).wrap());
    col().w_full().gap(4.0).child(name).child(of).children(about)
}
