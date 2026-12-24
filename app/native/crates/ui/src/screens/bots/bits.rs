//! Parts only the pages of a bot need.

use rune::{Cx, El, Phase, TextEdit, Tx, col, el, row, text, text_input};

use super::super::settings::parts::choice;
use crate::State as App;
use crate::icons::{self, icon};
use crate::theme::{self, Weight, radius};

/// A field that narrows the list under it. Escape empties it; Return runs `enter`.
pub fn search(
    cx: &Cx<App>,
    key: &'static str,
    label: &'static str,
    edit: &TextEdit,
    at: impl for<'a> Fn(&'a mut App) -> &'a mut TextEdit + Copy + 'static,
    enter: impl Fn(&mut App, &mut Tx) + 'static,
) -> El {
    let t = theme::of(cx);
    let glyph = icon(&icons::SEARCH, 14.0, t.quiet).absolute(10.0, 9.0);
    let full = !edit.text.is_empty();
    let field = text_input(edit, theme::md())
        .key(key)
        .label(label)
        .role("searchbox")
        .placeholder(label, t.quiet)
        .single_line()
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .on_edit(at)
        .on_submit(enter);
    let field = if full {
        field.on_input_key(move |s: &mut App, e: &rune::KeyEvent, _: &mut Tx| {
            let out = e.key == rune::Key::Escape;
            if out {
                at(s).clear();
            }
            out
        })
    } else {
        field
    };
    let field = boxed(cx, field).h(32.0).pl(32.0).pr(10.0).py(6.0);
    el().w_full().h(32.0).child(field).child(glyph)
}

fn boxed(cx: &Cx<App>, field: El) -> El {
    let t = theme::of(cx);
    field
        .w_full()
        .radius(radius::MD)
        .fill(t.field_bg)
        .border(1.0, t.field_border)
        .hover_border(t.field_border_hover)
        .focus_border(t.field_border_focus)
        .focus_ring(3.0, 0.0, t.field_border_focus.alpha(if t.dark { 0.3 } else { 0.22 }))
        .focus_ring_always()
}

/// A field of `lines` lines, its label over it; what is longer scrolls in it.
pub fn area(
    cx: &Cx<App>,
    key: &'static str,
    label: &str,
    edit: &TextEdit,
    lines: usize,
    at: impl for<'a> Fn(&'a mut App) -> &'a mut TextEdit + 'static,
) -> El {
    let t = theme::of(cx);
    let style = theme::xs().mono().lh(20.0);
    let field = text_input(edit, style)
        .key(key)
        .label(label.to_string())
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .on_edit(at)
        .px(12.0)
        .py(8.0);
    let field = boxed(cx, field).h(lines as f32 * 20.0 + 18.0);
    let name = text(label.to_string()).font(theme::md().medium()).color(t.text);
    col().w_full().gap(4.0).child(name.a11y_hidden()).child(field)
}

/// `choice`, which shows without taking a press while it isn't `enabled`.
pub fn pick<T: Copy + PartialEq + 'static>(
    cx: &Cx<App>,
    key: &str,
    label: &str,
    all: &[(T, &str)],
    chosen: T,
    enabled: bool,
    run: impl Fn(&mut App, T) + Clone + 'static,
) -> El {
    if enabled {
        return choice(cx, key, label, all, chosen, run);
    }
    let t = theme::of(cx);
    let one = |(it, words): &(T, &str)| {
        let on = *it == chosen;
        let style = theme::md().medium();
        let name = text(words.to_string()).font(style).color(if on { t.quiet } else { t.faint });
        let out = row().center().h(28.0).px(12.0).radius(radius::SM);
        let out = out.fill(if on { t.sheet } else { t.sheet.alpha(0.0) });
        out.key(format!("{key}.{words}"))
            .role("radio")
            .label(words.to_string())
            .checked(on)
            .disabled(true)
            .child(name)
    };
    let out = row().gap(2.0).padding(2.0).radius(radius::MD);
    let out = out.fill(t.settings_fill).role("radiogroup").label(label.to_string());
    out.key(key.to_string()).children(all.iter().map(one))
}

/// A few small pictures, one of them chosen: the arrows walk them, and choose.
pub fn swatches(
    cx: &Cx<App>,
    key: &str,
    label: &str,
    chosen: &str,
    enabled: bool,
    all: impl Iterator<Item = (&'static str, El)>,
    run: impl Fn(&mut App, &'static str) + Clone + 'static,
) -> El {
    let t = theme::of(cx);
    let one = |(name, picture): (&'static str, El)| {
        let (on, run) = (name == chosen, run.clone());
        let said = capital(name);
        let out = row().center().size(28.0, 28.0).radius(radius::SM);
        let out = out
            .key(format!("{key}.{name}"))
            .role("radio")
            .label(said.clone())
            .help(said)
            .checked(on)
            .focusable(true)
            .focus_ring(2.0, 0.0, t.focus)
            .border(1.5, if on { t.text } else { t.text.alpha(0.0) })
            .child(picture.a11y_hidden());
        if enabled {
            out.hover(t.hover).on_press(move |s: &mut App| {
                if !on {
                    run(s, name);
                }
            })
        } else {
            out.opacity(0.5).disabled(true)
        }
    };
    let out = row().gap(4.0).role("radiogroup").label(label.to_string());
    let out = out.focus_group();
    out.key(key.to_string()).children(all.map(one))
}

pub fn capital(name: &str) -> String {
    let mut letters = name.chars();
    let first = letters.next().map(|c| c.to_uppercase().to_string());
    first.unwrap_or_default() + letters.as_str()
}

/// How a slider is moved.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Slid {
    /// The pointer is on it: a value between 0 and 1.
    To(f32),
    /// It was let go there; false when the gesture was taken away.
    Let(bool),
    /// By the arrows and the page keys.
    By(i32),
    /// Home, or End.
    End(bool),
}

pub struct Slider<'a> {
    pub key: &'a str,
    pub label: &'a str,
    /// Its value in words.
    pub said: String,
    pub value: f64,
    pub min: f64,
    pub max: f64,
    pub width: f32,
    pub enabled: bool,
}

const THUMB: f32 = 16.0;

pub fn slider(cx: &Cx<App>, it: Slider, run: impl Fn(&mut App, Slid, &mut Tx) + Clone + 'static) -> El {
    let t = theme::of(cx);
    let part = ((it.value - it.min) / (it.max - it.min).max(f64::EPSILON)).clamp(0.0, 1.0) as f32;
    let at = part * (it.width - THUMB);
    let (ink, thumb) = if it.enabled { (t.switch_on, rune::Color::WHITE) } else { (t.faint, t.settings_fill) };
    let track = |w: f32| el().absolute(0.0, 10.0).h(4.0).w(w).radius(2.0);
    let out = el()
        .key(it.key.to_string())
        .size(it.width, 24.0)
        .role("slider")
        .label(it.label.to_string())
        .a11y_value(it.said)
        .range_value(it.value, it.min, it.max)
        .radius(radius::SM)
        .focus_ring(2.0, 2.0, t.focus)
        .child(track(it.width).fill(t.control_border))
        .child(track(at + THUMB / 2.0).fill(ink))
        .child(
            el().absolute(at, 4.0)
                .size(THUMB, THUMB)
                .radius(THUMB / 2.0)
                .fill(thumb)
                .border(1.0, t.settings_control_edge)
                .box_shadow(theme::drop(1.0, 2.0, 0.0, rune::Color::BLACK.alpha(0.18))),
        );
    if !it.enabled {
        return out.disabled(true);
    }
    let (moved, ended) = (run.clone(), run.clone());
    out.focusable(true)
        .focus_on_press()
        .on_drag(move |s: &mut App, d: &mut rune::Drag, tx: &mut Tx| match d.phase {
            Phase::Up => run(s, Slid::Let(!d.cancelled()), tx),
            _ => {
                let to = (d.x - THUMB / 2.0) / (d.w - THUMB).max(1.0);
                run(s, Slid::To(to.clamp(0.0, 1.0)), tx);
            }
        })
        .on_step(move |s: &mut App, by, tx| moved(s, Slid::By(by), tx))
        .on_step_limit(move |s: &mut App, end, tx| ended(s, Slid::End(end), tx))
}
