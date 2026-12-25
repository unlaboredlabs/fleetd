//! What a form of the vault is made of beside the kit's one-line field: a field of several lines, the search, a value
//! under its name, and how a field that held a secret is let go.

use rune::{Cx, El, TextEdit, Tx, auto_grow, col, el, row, text, text_input};

use crate::State as App;
use crate::icons::{self, icon};
use crate::screens::settings::parts::{Tone, words_button};
use crate::theme::{self, Theme, Weight, radius};

/// A field that shows what is typed, wiped like a password all the same: a card's number, a variable's value.
pub fn open_secret(lines: bool) -> TextEdit {
    let mut edit = TextEdit::new("").secure().revealed(true);
    edit.set_single_line(!lines);
    edit
}

pub fn masked() -> TextEdit {
    TextEdit::new("").secure()
}

/// Drops its history with its words.
pub fn let_go(edit: &mut TextEdit) {
    edit.set_secure(true);
    edit.clear();
}

pub struct Area<'a> {
    pub key: &'static str,
    pub label: &'a str,
    pub hint: String,
    pub describe: Option<&'a str>,
    pub mono: bool,
    pub off: bool,
    /// Its lines when empty, and before it scrolls.
    pub rows: (u8, u8),
}

/// A field of several lines, as tall as its words up to a limit. Return makes a line.
pub fn area(
    cx: &Cx<App>,
    it: Area,
    edit: &TextEdit,
    at: impl for<'a> Fn(&'a mut App) -> &'a mut TextEdit + 'static,
    changed: impl Fn(&mut App, &mut Tx) + 'static,
) -> El {
    let t = theme::of(cx);
    let style = if it.mono { theme::xs().mono().lh(20.0) } else { theme::md() };
    let tall = |rows: u8| 16.0 + 20.0 * f32::from(rows);
    let line = format!("{}.line", it.key);
    let mut input = text_input(edit, style)
        .key(it.key)
        .label(it.label)
        .placeholder(it.hint, t.faint)
        .return_inserts_newline(true)
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .on_edit(at)
        .on_input_change(changed)
        .w_full()
        .min_h(tall(it.rows.0))
        .px(12.0)
        .py(8.0)
        .no_focus_ring()
        .disabled(it.off);
    if it.describe.is_some() {
        input = input.described_by(line.clone());
    }
    // A field alone neither clips nor scrolls past its height: it does both in here, and the box is drawn around it.
    let (least, most) = it.rows;
    let input = auto_grow(input, least.into(), most.into()).min_h(tall(least)).max_h(tall(most));
    let mut input = boxed(t, input, 10.0).key(format!("{}.box", it.key));
    if it.off {
        input = input.opacity(0.5);
    }
    let says = it.describe.map(|words| {
        text(words).key(line).font(theme::xs()).color(t.quiet).wrap()
    });
    col()
        .w_full()
        .gap(4.0)
        .child(text(it.label).font(theme::md().medium()).color(t.text).a11y_hidden())
        .child(input)
        .children(says)
}

fn framed(t: &Theme, input: El, corner: f32) -> El {
    let ring = t.field_border_focus.alpha(if t.dark { 0.3 } else { 0.22 });
    input
        .radius(corner)
        .fill(t.field_bg)
        .border(1.0, t.field_border)
        .hover_border(t.field_border_hover)
        .focus_border(t.field_border_focus)
        .focus_ring(3.0, 0.0, ring)
        .focus_ring_always()
}

/// `framed` for a field that scrolls in its box: the box shows that the field in it has the keyboard.
fn boxed(t: &Theme, inside: El, corner: f32) -> El {
    let ring = t.field_border_focus.alpha(if t.dark { 0.3 } else { 0.22 });
    col()
        .w_full()
        .radius(corner)
        .fill(t.field_bg)
        .border(1.0, t.field_border)
        .hover_border(t.field_border_hover)
        .focus_within_ring(3.0, 0.0, ring)
        .child(inside.radius(corner).focus_within_ring(1.0, -1.0, t.field_border_focus))
}

/// A search with its glyph and no name over it.
pub fn search(
    cx: &Cx<App>,
    key: &'static str,
    label: &str,
    hint: &str,
    edit: &TextEdit,
    at: impl for<'a> Fn(&'a mut App) -> &'a mut TextEdit + 'static,
    enter: impl Fn(&mut App, &mut Tx) + 'static,
) -> El {
    let t = theme::of(cx);
    let input = text_input(edit, theme::md())
        .key(key)
        .label(label)
        .role("searchbox")
        .placeholder(hint, t.quiet)
        .single_line()
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .on_edit(at)
        .on_submit(enter);
    let input = framed(t, input, radius::MD).w_full().h(32.0).pl(32.0).pr(8.0).py(6.0);
    let glyph = icon(&icons::SEARCH, 14.0, t.quiet).absolute(10.0, 9.0);
    el().grow(1.0).min_w(0.0).h(32.0).child(input).child(glyph)
}

/// A field with "Clear" or "Keep" beside it, for one an item has already.
pub fn clearable(cx: &Cx<App>, input: El, label: &str, cleared: bool, key: &'static str) -> El {
    let word = if cleared { "Keep" } else { "Clear" };
    let press = move |s: &mut App| super::form::clear(s, key);
    let button = words_button(cx, format!("{key}.clear"), word, Tone::Quiet, true, press);
    let button = button.label(format!("{word} the {}", label.to_lowercase()));
    row()
        .w_full()
        .items_end()
        .gap(4.0)
        .child(col().grow(1.0).min_w(0.0).child(input))
        .child(row().h(36.0).items_center().child(button))
}

/// Two fields side by side.
pub fn pair(one: El, two: El) -> El {
    let half = |field: El| col().w(0.0).grow(1.0).min_w(0.0).child(field);
    row().w_full().items_start().gap(12.0).child(half(one)).child(half(two))
}
