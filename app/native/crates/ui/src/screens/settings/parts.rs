//! What every page is made of. A page is cards (`card`); a card holds rows (`setting`: a title and one control at its end),
//! lists of things (`list` of `entry`) and `note`s, and draws nothing of its own. What explains a card or a row is its
//! `hint`, a tooltip under its title; a line under a title is for what the person needs to know now.
//!
//! A builder goes into another as it is; `into()` makes an element of it. A `reveal` is the name search finds the part
//! by (`pages.rs`): opening it from there scrolls to it and gives the keyboard to its first control.

use std::rc::Rc;

use link::model::{Conn, Trouble};
use rune::{
    Color, Cursor, Cx, El, Icon, IntoPressHandler, Side, TextEdit, TextStyle, Tx, TxHandler, col, el, row, text,
    text_input,
};

use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, Item, Kind, Menu, Selects};
use crate::screens::Act;
use crate::theme::{self, QUICK, Theme, Weight, radius};

/// Letters a little closer, as today's titles have them; `em` is CSS's.
pub(super) fn tight(mut style: TextStyle, em: f32) -> TextStyle {
    style.tracking = style.size * em;
    style
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Tone {
    #[default]
    Quiet,
    /// Under way.
    Accent,
    Success,
    Warning,
    Danger,
}

impl Tone {
    pub(crate) fn color(self, t: &Theme) -> Color {
        match self {
            Tone::Quiet => t.quiet,
            Tone::Accent => t.accent,
            Tone::Success => t.success,
            Tone::Warning => t.warning,
            Tone::Danger => t.danger,
        }
    }
}

/// A title that says more when pointed at, or when the keyboard is on it: `stop` puts it in the way of Tab, for a row
/// with no control to say it.
fn hinted(t: &Theme, title: El, hint: Option<String>, stop: bool) -> El {
    let Some(hint) = hint else { return title };
    let title = title.help(hint).help_side(Side::Bottom);
    if stop {
        title.focusable(true).radius(radius::XS).focus_ring(2.0, 2.0, t.focus)
    } else {
        title
    }
}

/// What a page draws: its cards, or an item opened from one of its lists, in the list's place. The frame has the rest:
/// the title (the page's own name, or the item's), what stands beside it, the way back, the scrolling.
///
/// ```ignore
/// if let Some(it) = &s.screens.machines.open {
///     return leaf()
///         .title(&it.name)
///         .back("Machines", format!("machine.{}", it.id), |s, _| s.screens.machines.open = None)
///         .child(card(cx, "Roles").child(…));
/// }
/// leaf().child(card(cx, "Machines").child(…))
/// ```
#[derive(Default)]
pub struct Leaf {
    pub(super) title: Option<String>,
    pub(super) mark: Option<El>,
    pub(super) aside: Option<El>,
    pub(super) back: Option<Back>,
    pub(super) items: Vec<El>,
}

#[derive(Clone)]
pub(super) struct Back {
    pub to: String,
    pub from: String,
    pub press: Act,
}

pub fn leaf() -> Leaf {
    Leaf::default()
}

impl Leaf {
    /// Instead of the page's name: an open item's.
    pub fn title(mut self, title: impl Into<String>) -> Self {
        self.title = Some(title.into());
        self
    }
    /// A picture before the title, 28 points high.
    pub fn mark(mut self, mark: El) -> Self {
        self.mark = Some(mark);
        self
    }
    /// What acts on the whole page, at the end of the title's line.
    pub fn aside(mut self, control: impl Into<El>) -> Self {
        self.aside = Some(control.into());
        self
    }
    /// An item's way back to its list, by the arrow or by its page in the sidebar. `to` is the list's name, `from` the
    /// key of the row that opened it: it has the keyboard again.
    pub fn back(
        mut self,
        to: impl Into<String>,
        from: impl Into<String>,
        close: impl Fn(&mut App, &mut Tx) + 'static,
    ) -> Self {
        self.back = Some(Back {
            to: to.into(),
            from: from.into(),
            press: Rc::new(close),
        });
        self
    }
    pub fn child(mut self, card: impl Into<El>) -> Self {
        self.items.push(card.into());
        self
    }
    pub fn children(mut self, cards: impl IntoIterator<Item = El>) -> Self {
        self.items.extend(cards);
        self
    }
}

impl From<El> for Leaf {
    fn from(el: El) -> Leaf {
        leaf().child(el)
    }
}

/// The empty place of a page nobody has written yet.
pub fn to_come<S>(cx: &Cx<S>) -> Leaf {
    let says = "This page isn’t in this app yet. Open it in fleetd.";
    leaf().child(plain_card(cx).child(note(cx, says)))
}

pub struct Card {
    t: &'static Theme,
    title: Option<String>,
    reveal: Option<&'static str>,
    hint: Option<String>,
    intro: Option<El>,
    aside: Option<El>,
    rows: Vec<El>,
}

/// `card(cx, "Notify me when").hint("…").aside(button(…)).child(setting(…))`
pub fn card<S>(cx: &Cx<S>, title: impl Into<String>) -> Card {
    Card {
        title: Some(title.into()),
        ..plain_card(cx)
    }
}

/// A card with no title of its own: what it holds says what it is.
pub fn plain_card<S>(cx: &Cx<S>) -> Card {
    Card {
        t: theme::of(cx),
        title: None,
        reveal: None,
        hint: None,
        intro: None,
        aside: None,
        rows: Vec::new(),
    }
}

impl Card {
    pub fn reveal(mut self, name: &'static str) -> Self {
        self.reveal = Some(name);
        self
    }
    pub fn hint(mut self, words: impl Into<String>) -> Self {
        self.hint = Some(words.into());
        self
    }
    /// A quiet line under the title.
    pub fn intro(mut self, words: impl Into<String>) -> Self {
        let line = text(words.into()).font(theme::sm()).color(self.t.quiet).wrap();
        self.intro = Some(line);
        self
    }
    /// The card's own control, at the end of its title's line.
    pub fn aside(mut self, control: impl Into<El>) -> Self {
        self.aside = Some(control.into());
        self
    }
    pub fn child(mut self, row: impl Into<El>) -> Self {
        self.rows.push(row.into());
        self
    }
    pub fn children(mut self, rows: impl IntoIterator<Item = El>) -> Self {
        self.rows.extend(rows);
        self
    }
}

impl From<Card> for El {
    fn from(card: Card) -> El {
        let t = card.t;
        let mut out = col()
            .w_full()
            // Its edge takes no room of its own: a point more on each side is today's.
            .pt(20.0)
            .px(23.0)
            .pb(13.0)
            .radius(radius::CARD)
            .fill(t.settings_card)
            .border(1.0, t.settings_card_edge)
            .box_shadow(theme::drop(1.0, 2.0, 0.0, Color::srgba(0x1215_1c08)))
            .role("group");
        if let Some(name) = card.reveal {
            out = out.key(name);
        }
        if let Some(title) = &card.title {
            out = out.label(title.clone());
        }
        if card.title.is_some() || card.aside.is_some() || card.intro.is_some() {
            let mut words = col().min_w(0.0).shrink().items_start().gap(2.0);
            if let Some(title) = card.title {
                let mut style = tight(TextStyle::new(17.0, 400.0).strong(), -0.018);
                style.line_height = 22.0;
                let title = text(title).font(style).color(t.text).role("heading");
                words = words.child(hinted(t, title, card.hint, true));
            }
            let lined = card.intro.is_some();
            let head = row().w_full().gap(16.0).pb(10.0).justify_between();
            // The control is centred on the title's own line, whatever stands under it.
            let head = if lined { head.items_start() } else { head.items_center() };
            let aside = card.aside.map(|a| if lined { a.mt(-4.0) } else { a });
            out = out.child(head.child(words.children(card.intro)).children(aside));
        }
        out.children(card.rows)
    }
}

pub struct Row {
    t: &'static Theme,
    title: String,
    mark: Option<Option<Tone>>,
    reveal: Option<String>,
    hint: Option<String>,
    line: Option<El>,
    controls: Vec<El>,
    below: Vec<El>,
}

/// `setting(cx, "Appearance").control(…)`
pub fn setting<S>(cx: &Cx<S>, title: impl Into<String>) -> Row {
    Row {
        t: theme::of(cx),
        title: title.into(),
        mark: None,
        reveal: None,
        hint: None,
        line: None,
        controls: Vec::new(),
        below: Vec::new(),
    }
}

impl Row {
    /// How what it is about stands, as a dot before its title: quiet is ready, none is not there yet.
    pub fn mark(mut self, tone: Option<Tone>) -> Self {
        self.mark = Some(tone);
        self
    }
    pub fn reveal(mut self, name: impl Into<String>) -> Self {
        self.reveal = Some(name.into());
        self
    }
    pub fn hint(mut self, words: impl Into<String>) -> Self {
        self.hint = Some(words.into());
        self
    }
    /// A line under the title. What went wrong is a `notice`, in `below`.
    pub fn line(self, words: impl AsRef<str>) -> Self {
        self.says(Tone::Quiet, words)
    }
    /// A line that is good news, or bad: `code` stands in backticks.
    pub fn says(mut self, tone: Tone, words: impl AsRef<str>) -> Self {
        let line = kit::said(self.t, words.as_ref(), theme::sm(), tone.color(self.t));
        let line = line.wrap();
        self.line = Some(match tone {
            Tone::Quiet | Tone::Accent => line,
            Tone::Success | Tone::Warning => line.role("status"),
            Tone::Danger => line.role("alert"),
        });
        self
    }
    /// What its line says when pointed at: an address.
    pub fn points_at(mut self, words: impl Into<String>) -> Self {
        self.line = self.line.map(|line| line.help(words).help_side(Side::Bottom));
        self
    }
    /// At its end; several stand in the order given.
    pub fn control(mut self, control: impl Into<El>) -> Self {
        self.controls.push(control.into());
        self
    }
    pub fn below(mut self, child: impl Into<El>) -> Self {
        self.below.push(child.into());
        self
    }
}

impl From<Row> for El {
    fn from(it: Row) -> El {
        let t = it.t;
        let title = text(it.title.clone()).font(theme::md()).color(t.text).wrap();
        let mut title = hinted(t, title, it.hint, it.controls.is_empty());
        if let Some(tone) = it.mark {
            let dot = el().size(8.0, 8.0).radius(4.0).absolute(-20.0, 6.0);
            title = el().child(title).child(match tone {
                Some(tone) => dot.fill(tone.color(t)),
                None => dot.border(1.5, t.faint),
            });
        }
        let words = col().grow(1.0).min_w(0.0).items_start().gap(2.0).child(title);
        let mut head = row()
            .w_full()
            .items_center()
            .gap(24.0)
            .min_h(44.0)
            .py(6.0)
            .child(words.children(it.line));
        if !it.controls.is_empty() {
            head = head.child(row().items_center().gap(8.0).children(it.controls));
        }
        let mut out = col().w_full().role("group").label(it.title).child(head);
        if it.mark.is_some() {
            out = out.pl(20.0);
        }
        if let Some(name) = it.reveal {
            out = out.key(name);
        }
        if !it.below.is_empty() {
            out = out.child(col().w_full().items_start().gap(12.0).pb(12.0).children(it.below));
        }
        out
    }
}

/// A row that is on or off. A press on the switch runs `toggle`.
pub fn switch_row<S, M>(
    cx: &Cx<S>,
    name: &'static str,
    title: &str,
    on: bool,
    toggle: impl IntoPressHandler<M>,
) -> Row {
    let key = format!("{name}.switch");
    setting(cx, title)
        .reveal(name)
        .control(kit::switch(cx, key, title, on, false, toggle))
}

/// One thing of a list: a name, a word or a line about it, its controls at its end.
pub struct Entry {
    t: &'static Theme,
    key: String,
    name: String,
    icon: Option<El>,
    dot: Option<Color>,
    meta: Vec<El>,
    hint: Option<String>,
    needs: Option<String>,
    lines: Vec<El>,
    notices: Vec<El>,
    controls: Vec<El>,
    open: Option<(TxHandler, &'static Icon)>,
    unfolded: Option<bool>,
}

pub fn entry<S>(cx: &Cx<S>, key: impl Into<String>, name: impl Into<String>) -> Entry {
    Entry {
        t: theme::of(cx),
        key: key.into(),
        name: name.into(),
        icon: None,
        dot: None,
        meta: Vec::new(),
        hint: None,
        needs: None,
        lines: Vec::new(),
        notices: Vec::new(),
        controls: Vec::new(),
        open: None,
        unfolded: None,
    }
}

impl Entry {
    /// A glyph, in a small tile of its own.
    pub fn icon(mut self, glyph: &'static Icon) -> Self {
        let tile = row().center().size(28.0, 28.0).radius(radius::SM);
        let tile = tile.fill(self.t.settings_field);
        self.icon = Some(tile.child(icon(glyph, 15.0, self.t.text)));
        self
    }
    /// A picture 28 points wide: a person's, a bot's.
    pub fn picture(mut self, picture: El) -> Self {
        self.icon = Some(picture);
        self
    }
    /// How a place stands, as a dot before its name: quiet is ready.
    pub fn dot(mut self, tone: Tone) -> Self {
        self.dot = Some(tone.color(self.t));
        self
    }
    /// A quiet word beside the name.
    pub fn meta(self, word: impl Into<String>) -> Self {
        self.state(word, Tone::Quiet)
    }
    pub fn state(mut self, word: impl Into<String>, tone: Tone) -> Self {
        let word = text(word.into()).font(theme::sm()).color(tone.color(self.t));
        // It gives way long before the name does.
        self.meta.push(word.truncate().min_w(0.0).shrink_by(1000.0));
        self
    }
    pub fn hint(mut self, words: impl Into<String>) -> Self {
        self.hint = Some(words.into());
        self
    }
    /// Why it needs someone, as a dot at its end.
    pub fn needs(mut self, why: impl Into<String>) -> Self {
        self.needs = Some(why.into());
        self
    }
    /// A quiet line under the name.
    pub fn line(mut self, words: impl Into<String>) -> Self {
        let line = text(words.into()).font(theme::sm()).color(self.t.quiet).wrap();
        self.lines.push(line);
        self
    }
    /// Whatever else stands under it, as wide as the row from where its words begin: a notice.
    pub fn below(mut self, child: impl Into<El>) -> Self {
        self.notices.push(child.into());
        self
    }
    pub fn control(mut self, control: impl Into<El>) -> Self {
        self.controls.push(control.into());
        self
    }
    /// A press anywhere on it opens what it names.
    pub fn opens<M>(mut self, press: impl IntoPressHandler<M>) -> Self {
        self.open = Some((press.into_tx_handler(), &icons::CHEVRON_RIGHT));
        self
    }
    /// It opens in the browser.
    pub fn leaves<M>(mut self, press: impl IntoPressHandler<M>) -> Self {
        self.open = Some((press.into_tx_handler(), &icons::EXTERNAL_LINK));
        self
    }
    /// `opens` folds something out under it instead: whether it is out.
    pub fn unfolded(mut self, out: bool) -> Self {
        self.unfolded = Some(out);
        self
    }
}

impl From<Entry> for El {
    fn from(it: Entry) -> El {
        let t = it.t;
        let name = text(it.name.clone()).font(theme::md()).color(t.text).truncate();
        let name = hinted(t, name, it.hint, it.open.is_none() && it.controls.is_empty());
        let mut words = col().grow(1.0).min_w(0.0).items_start().gap(2.0).child(
            row()
                .max_w_full()
                .items_center()
                .gap(8.0)
                .child(name.shrink().min_w(0.0))
                .children(it.meta),
        );
        let lined = !it.lines.is_empty();
        words = words.children(it.lines);
        let words_at = match (&it.icon, it.dot) {
            (Some(_), _) => 40.0,
            (_, Some(_)) => 20.0,
            _ => 0.0,
        };
        let mut out = row().items_center().gap(12.0).min_h(44.0).py(6.0);
        out = out.children(it.icon);
        if let Some(color) = it.dot {
            let dot = el().size(8.0, 8.0).radius(4.0).fill(color);
            out = out.child(if lined { dot.self_start().mt(6.0) } else { dot });
        }
        out = out.child(words);
        let mut ends = it.controls;
        if let Some(why) = it.needs {
            let dot = el().size(8.0, 8.0).radius(4.0).fill(t.warning);
            ends.insert(0, dot.role("image").label(why.clone()).help(why));
        }
        if let Some((_, glyph)) = &it.open {
            let glyph = if it.unfolded == Some(true) { &icons::CHEVRON_DOWN } else { *glyph };
            ends.push(icon(glyph, 16.0, t.faint).group_color(t.quiet));
        }
        if !ends.is_empty() {
            out = out.child(row().items_center().gap(8.0).children(ends));
        }
        if !it.notices.is_empty() {
            let under = col().w_full().items_start().gap(6.0).pl(words_at).pb(8.0);
            out = col().child(out).child(under.children(it.notices));
        }
        out = out.key(it.key).label(it.name);
        let Some((press, _)) = it.open else {
            return out.w_full().role("listitem");
        };
        out = out
            .role("button")
            .focusable(true)
            .hover_group()
            .hover(t.hover)
            .press(t.selected)
            .hover_motion(QUICK, QUICK)
            .radius(radius::SM)
            .focus_ring(2.0, -2.0, t.focus)
            .on_press(press);
        if let Some(open) = it.unfolded {
            out = out.expanded(open);
        }
        // Its light reaches past the words, which keep their line.
        out.px(8.0).mx(-8.0)
    }
}

/// Entries, named for who can't see them.
pub fn list(label: impl Into<String>, entries: impl IntoIterator<Item = El>) -> El {
    col().w_full().role("list").label(label).children(entries)
}

/// Quiet words where rows would be.
pub fn note<S>(cx: &Cx<S>, words: impl Into<String>) -> El {
    let words = text(words.into()).font(theme::md()).color(theme::of(cx).quiet).wrap();
    col().w_full().py(12.0).child(words)
}

/// Nothing in a list yet, and the one thing to do about it.
pub fn empty<S>(cx: &Cx<S>, words: impl Into<String>, action: impl Into<El>) -> El {
    let words = text(words.into()).font(theme::md()).color(theme::of(cx).quiet).wrap();
    let out = col().w_full().items_center().gap(12.0).py(24.0);
    out.child(words).child(action.into())
}

/// Loading: the shape of two rows.
pub fn loading<S>(cx: &Cx<S>) -> El {
    let fill = theme::of(cx).settings_field;
    let line = |w: f32| el().w_frac(w).h(12.0).radius(6.0).fill(fill);
    let out = col().w_full().gap(16.0).py(18.0);
    out.role("group").label("Loading…").busy(true).child(line(0.42)).child(line(0.64))
}

/// What went wrong, or needs a look: `Danger` or `Warning`. `action` is the one button that mends it.
pub fn notice<S>(cx: &Cx<S>, tone: Tone, words: impl Into<String>, action: Option<El>) -> El {
    let t = theme::of(cx);
    let color = tone.color(t);
    let (glyph, tint, role) = match tone {
        Tone::Danger => (&icons::CIRCLE_ALERT, 0.08, "alert"),
        _ => (&icons::TRIANGLE_ALERT, 0.09, "status"),
    };
    let words = text(words.into()).font(theme::sm()).color(t.text).wrap().selects(t);
    let mark = icon(glyph, 14.0, color);
    let out = row().w_full().gap(8.0).px(10.0).py(6.0).radius(radius::SM);
    let out = out.fill(color.alpha(tint)).role(role);
    if action.is_some() {
        out.items_center()
    } else {
        out.items_start()
    }
    .child(if action.is_some() { mark } else { mark.mt(2.0) })
    .child(words.grow(1.0).min_w(0.0))
    .children(action)
}

/// A button that is only its words until it is pointed at. A row's own (`Tone::Quiet` in the text's colour), or one
/// that takes something away (`Tone::Danger`), which a dialog then asks about.
pub fn words_button<S, M>(
    cx: &Cx<S>,
    key: impl Into<String>,
    label: impl Into<String>,
    tone: Tone,
    enabled: bool,
    press: impl IntoPressHandler<M>,
) -> El {
    let t = theme::of(cx);
    let (color, over, style) = match tone {
        Tone::Danger => (t.danger, t.danger.alpha(0.09), theme::md().medium()),
        _ => (t.text, t.hover, theme::md()),
    };
    let label = label.into();
    let color = if enabled { color } else { t.faint };
    let words = text(label.clone()).font(style).color(color);
    let out = row().center().h(28.0).px(10.0).radius(radius::SM);
    let out = out.key(key.into()).role("button").label(label).focusable(true);
    let out = out.child(words);
    if enabled {
        out.hover(over).hover_motion(QUICK, QUICK).on_press(press)
    } else {
        out.disabled(true)
    }
}

/// A field with no name over it: a row's own, at its end, or one with something to do when it is left
/// (`.on_focus_change`). The kit's `field` is for the rest. `at` is a function's name: a closure's would need more words.
pub fn input(
    cx: &Cx<App>,
    key: &'static str,
    label: &str,
    edit: &TextEdit,
    wrong: bool,
    at: impl for<'a> Fn(&'a mut App) -> &'a mut TextEdit + 'static,
) -> El {
    let t = theme::of(cx);
    let (edge, over, focus) = if wrong {
        (t.danger, t.danger, t.danger)
    } else {
        (t.field_border, t.field_border_hover, t.field_border_focus)
    };
    text_input(edit, theme::md())
        .key(key)
        .label(label)
        .single_line()
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .on_edit(at)
        .h(36.0)
        .px(12.0)
        .py(8.0)
        .radius(10.0)
        .fill(t.field_bg)
        .border(1.0, edge)
        .hover_border(over)
        .focus_border(focus)
        .focus_ring(3.0, 0.0, focus.alpha(if t.dark { 0.3 } else { 0.22 }))
        .focus_ring_always()
        .invalid(wrong)
}

/// Small words in a line that open a page in the browser.
pub fn web_link<S>(
    cx: &Cx<S>,
    key: impl Into<String>,
    words: impl Into<String>,
    to: impl Into<String>,
) -> El {
    let t = theme::of(cx);
    let (words, to) = (words.into(), to.into());
    let out = row().key(key.into()).role("link").label(words.clone()).focusable(true);
    out.radius(radius::XS)
        .focus_ring(2.0, 2.0, t.focus)
        .cursor(Cursor::Pointer)
        .child(text(words).font(theme::sm()).color(t.link))
        .on_press(move |tx: &mut Tx| {
            let _ = tx.open_url(&to);
        })
}

/// The plus at the end of a card's title.
pub fn add_button<S, M>(
    cx: &Cx<S>,
    key: impl Into<String>,
    label: impl Into<String>,
    enabled: bool,
    press: impl IntoPressHandler<M>,
) -> El {
    glyph_button(cx, key, &icons::PLUS, label, enabled, press).mr(-4.0)
}

/// Everything else a row can do: `items` is asked each time the menu is drawn.
pub fn more_button(
    cx: &Cx<App>,
    key: impl Into<String>,
    of: impl Into<String>,
    items: impl Fn(&App) -> Vec<Item> + Clone + 'static,
) -> El {
    let (key, label) = (key.into(), format!("{}: more", of.into()));
    let (at, named) = (key.clone(), label.clone());
    glyph_button(cx, key, &icons::ELLIPSIS, label, true, move |s: &mut App| {
        let menu = Menu::new(kit::At::UnderEnd(at.clone()), named.clone(), items.clone());
        s.menu = Some(menu);
    })
}

pub(super) fn glyph_button<S, M>(
    cx: &Cx<S>,
    key: impl Into<String>,
    glyph: &'static Icon,
    label: impl Into<String>,
    enabled: bool,
    press: impl IntoPressHandler<M>,
) -> El {
    let color = theme::of(cx).text;
    glyph_in(cx, key, glyph, color, label, enabled, press)
}

pub(super) fn glyph_in<S, M>(
    cx: &Cx<S>,
    key: impl Into<String>,
    glyph: &'static Icon,
    color: rune::Color,
    label: impl Into<String>,
    enabled: bool,
    press: impl IntoPressHandler<M>,
) -> El {
    let t = theme::of(cx);
    let label = label.into();
    let color = if enabled { color } else { t.faint };
    let out = row().center().size(28.0, 28.0).radius(radius::SM);
    let out = out.key(key.into()).role("button").focusable(true);
    let out = out.label(label.clone()).child(icon(glyph, 16.0, color));
    if enabled {
        out.help(label).hover(t.hover).hover_motion(QUICK, QUICK).on_press(press)
    } else {
        out.disabled(true)
    }
}

/// One of a few, all in sight. Tab stops at the chosen one; the arrows, Home and End go to another and choose it.
/// `pick` gets the one chosen.
pub fn choice<S: 'static, T: Copy + PartialEq + 'static>(
    cx: &Cx<S>,
    key: &str,
    label: &str,
    all: &[(T, &str)],
    chosen: T,
    pick: impl Fn(&mut S, T) + Clone + 'static,
) -> El {
    choice_if(cx, key, label, all, chosen, true, pick)
}

/// A `choice` that is only shown while not `enabled`: which one is chosen still reads.
pub fn choice_if<S: 'static, T: Copy + PartialEq + 'static>(
    cx: &Cx<S>,
    key: &str,
    label: &str,
    all: &[(T, &str)],
    chosen: T,
    enabled: bool,
    pick: impl Fn(&mut S, T) + Clone + 'static,
) -> El {
    let t = theme::of(cx);
    let one = |(it, words): &(T, &str)| {
        let (it, on, pick) = (*it, *it == chosen, pick.clone());
        let color = match (on, enabled) {
            (true, true) => t.text,
            (false, false) => t.faint,
            _ => t.quiet,
        };
        let label = text(words.to_string()).font(theme::md().medium()).color(color);
        let out = row().center().h(28.0).px(12.0).radius(radius::SM);
        let out = out
            .key(format!("{key}.{words}"))
            .role("radio")
            .label(words.to_string())
            .checked(on)
            .fill(if on { t.sheet } else { t.sheet.alpha(0.0) });
        if !enabled {
            return out.disabled(true).child(label);
        }
        out.focusable(true)
            .hover_group()
            .hover_motion(QUICK, QUICK)
            .child(label.group_color(t.text))
            .on_press(move |s: &mut S| {
                if !on {
                    pick(s, it);
                }
            })
    };
    let out = row().gap(2.0).padding(2.0).radius(radius::MD);
    let out = out.fill(t.settings_fill).role("radiogroup").label(label);
    let out = out.key(key.to_string()).children(all.iter().map(one));
    let seat = all.iter().find(|(it, _)| *it == chosen);
    let seat = seat.map(|(_, words)| format!("{key}.{words}")).unwrap_or_default();
    // An arrow presses the one it goes to. Found by the search, the first has the keyboard: it belongs to the one chosen.
    out.focus_group()
        .focus_group_active(seat.clone())
        .on_focus_within_change_any(move |came, tx: &mut Tx| {
            if came && tx.focus_visible() && !seat.is_empty() && tx.focused() != Some(&seat) {
                tx.focus(seat.clone(), true);
            }
        })
}

/// What a page has read from the workspace. It stays when a later read fails or the link goes.
#[derive(Debug)]
pub struct Kept<T> {
    pub last: Option<T>,
    pub trouble: Option<Trouble>,
}

impl<T> Default for Kept<T> {
    fn default() -> Self {
        Kept {
            last: None,
            trouble: None,
        }
    }
}

impl<T> Kept<T> {
    pub fn heard(&mut self, got: Result<T, Trouble>) {
        match got {
            Ok(it) => (self.last, self.trouble) = (Some(it), None),
            Err(why) => self.trouble = Some(why),
        }
    }

    /// Its rows: `show` with what was last read, over it why there is nothing newer with "Try again" (`retry`), or
    /// that it is on its way. `what` as in "Couldn't read your devices."
    pub fn view(
        &self,
        s: &App,
        cx: &Cx<App>,
        what: &str,
        retry: fn(&mut App),
        show: impl FnOnce(&T) -> Vec<El>,
    ) -> Vec<El> {
        let mut out = Vec::new();
        // Offline is the window's own to say; the read comes by itself once the link is back.
        let trouble = self.trouble.as_ref().filter(|_| live(s));
        if let Some(why) = trouble {
            let again = kit::button(cx, format!("again.{what}"), "Try again", Kind::Secondary, retry);
            let words = format!("Couldn't read {what}: {}", said(why));
            let notice = notice(cx, Tone::Danger, words, Some(again.into()));
            out.push(col().w_full().py(6.0).child(notice));
        }
        match &self.last {
            Some(it) => out.extend(show(it)),
            None if trouble.is_some() => {}
            None if live(s) => out.push(loading(cx)),
            None => out.push(note(cx, format!("Offline: {what} will show once fleetd is connected."))),
        }
        out
    }
}

/// Whether the workspace can be asked now: what acts there is off without it.
pub fn live(s: &App) -> bool {
    matches!(s.conn, Conn::Live { .. })
}

/// What went wrong and what helps, as one line.
pub fn said(why: &Trouble) -> String {
    match &why.fix {
        Some(fix) => format!("{} {fix}", why.message),
        None => why.message.clone(),
    }
}
