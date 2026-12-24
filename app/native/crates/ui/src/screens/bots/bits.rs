//! Parts only the pages of a bot need.

use std::rc::Rc;

use rune::{Cx, El, Icon, IntoPressHandler, Phase, TextEdit, Tx, col, el, row, text, text_input};

use super::super::settings::parts::{Tone, choice, words_button};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, Item, Selects};
use crate::theme::{self, QUICK, Weight, radius};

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
    labeled(cx, label, grow(cx, key, label, edit, (lines, lines), written(), at, |field| field))
}

/// A field as tall as its words, from `lines.0` lines to `lines.1`; what is longer scrolls in it. `with` adds to the
/// field itself: what stands in it while empty, what its keys do.
#[allow(clippy::too_many_arguments, reason = "a field's parts; a struct for them would be named once per use")]
pub fn grow(
    cx: &Cx<App>,
    key: impl Into<String>,
    label: impl Into<String>,
    edit: &TextEdit,
    lines: (usize, usize),
    style: rune::TextStyle,
    at: impl for<'a> Fn(&'a mut App) -> &'a mut TextEdit + 'static,
    with: impl FnOnce(El) -> El,
) -> El {
    let t = theme::of(cx);
    let high = |n: usize| n as f32 * style.line_height + 16.0;
    let key = key.into();
    let field = text_input(edit, style)
        .key(key.clone())
        .label(label.into())
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .on_edit(at)
        .return_inserts_newline(true)
        .w_full()
        .min_h(high(lines.0))
        .px(12.0)
        .py(8.0)
        .focus_ring(0.0, 0.0, rune::Color::TRANSPARENT);
    // A field doesn't scroll by itself: words past its height would stand over what comes under it.
    let scrolls = rune::auto_grow(with(field), lines.0, lines.1)
        .min_h(high(lines.0))
        .max_h(high(lines.1))
        .radius(radius::MD - 1.0)
        .focus_within_ring(1.0, 0.0, t.field_border_focus);
    col()
        .key(format!("{key}.box"))
        .w_full()
        .radius(radius::MD)
        .fill(t.field_bg)
        .border(1.0, t.field_border)
        .hover_border(t.field_border_hover)
        .focus_within_ring(3.0, 0.0, t.field_border_focus.alpha(if t.dark { 0.3 } else { 0.22 }))
        .child(scrolls)
}

/// The type of a file that is edited as it is written.
pub fn written() -> rune::TextStyle {
    theme::xs().mono().lh(20.0)
}

/// A label over what a person fills in.
pub fn labeled(cx: &Cx<App>, label: &str, field: El) -> El {
    let name = text(label.to_string()).font(theme::md().medium()).color(theme::of(cx).text).wrap();
    col().w_full().gap(4.0).child(name.a11y_hidden()).child(field)
}

/// A button that is only a picture; `label` names it for who can't see it, `help` when pointed at.
pub fn glyph<M>(
    cx: &Cx<App>,
    key: impl Into<String>,
    of: &'static Icon,
    label: impl Into<String>,
    help: impl Into<String>,
    enabled: bool,
    press: impl IntoPressHandler<M>,
) -> El {
    let t = theme::of(cx);
    let out = row().center().size(28.0, 28.0).radius(radius::SM);
    let out = out.key(key.into()).role("button").label(label.into()).focusable(true).focus_ring(2.0, 0.0, t.focus);
    if enabled {
        let shape = icon(of, 15.0, t.quiet).group_color(t.text);
        out.child(shape).hover_group().help(help.into()).hover(t.hover).hover_motion(QUICK, QUICK).on_press(press)
    } else {
        out.child(icon(of, 15.0, t.faint)).disabled(true)
    }
}

type Do = Rc<dyn Fn(&mut App)>;

/// Something said, a few of its lines until it is unfolded: a memory, a change of it. Unfolded, its words can be
/// selected. Pressing the words unfolds them, and only the arrow before them folds them again.
pub struct Told {
    key: String,
    words: String,
    lines: usize,
    open: bool,
    flip: Do,
    before: Option<El>,
    under: Vec<El>,
    ends: Vec<El>,
    menu: Option<Rc<dyn Fn() -> Vec<Item>>>,
    faded: bool,
}

pub fn told(key: impl Into<String>, words: impl Into<String>, lines: usize, open: bool, flip: impl Fn(&mut App) + 'static) -> Told {
    Told {
        key: key.into(),
        words: words.into(),
        lines,
        open,
        flip: Rc::new(flip),
        before: None,
        under: Vec::new(),
        ends: Vec::new(),
        menu: None,
        faded: false,
    }
}

impl Told {
    /// A quiet word before it, of the same width in every row.
    pub fn before(mut self, word: El) -> Self {
        self.before = Some(word);
        self
    }
    /// It no longer holds.
    pub fn faded(mut self, on: bool) -> Self {
        self.faded = on;
        self
    }
    pub fn under(mut self, line: impl Into<El>) -> Self {
        self.under.push(line.into());
        self
    }
    pub fn end(mut self, control: impl Into<El>) -> Self {
        self.ends.push(control.into());
        self
    }
    /// What a right press on it offers.
    pub fn menu(mut self, items: impl Fn() -> Vec<Item> + 'static) -> Self {
        self.menu = Some(Rc::new(items));
        self
    }
    pub fn build(self, cx: &Cx<App>) -> El {
        let t = theme::of(cx);
        let color = if self.faded { t.quiet } else { t.text };
        let said = kit::said(t, &self.words, theme::md(), color);
        let (flip, again) = (self.flip.clone(), self.flip);
        let said = if self.open {
            said.wrap().selects(t)
        } else {
            let said = if self.lines == 1 { said.truncate() } else { said.wrap().max_lines(self.lines) };
            said.key(format!("{}.words", self.key)).on_press(move |s: &mut App| flip(s))
        };
        let glyph = if self.open { &icons::CHEVRON_DOWN } else { &icons::CHEVRON_RIGHT };
        let arrow = row().center().size(20.0, 20.0).radius(radius::XS).hover_group();
        let arrow = arrow
            .key(format!("{}.fold", self.key))
            .role("button")
            .label(format!("“{}”", self.words))
            .expanded(self.open)
            .focusable(true)
            .focus_ring(2.0, 0.0, t.focus)
            .hover(t.hover)
            .child(icon(glyph, 14.0, t.faint).group_color(t.text))
            .on_press(move |s: &mut App| again(s));
        let words = col().grow(1.0).min_w(0.0).gap(2.0).py(4.0).child(said.max_w_full()).children(self.under);
        let mut out = row().w_full().items_start().gap(8.0).py(4.0).role("listitem").label(self.words);
        out = out.child(arrow.mt(4.0).ml(-4.0)).children(self.before).child(words);
        if !self.ends.is_empty() {
            out = out.child(row().items_center().gap(4.0).children(self.ends));
        }
        if let Some(items) = self.menu {
            out = out.on_secondary_press(move |s: &mut App, p: rune::PointerPress, _: &mut Tx| {
                let items = items.clone();
                s.menu = Some(kit::Menu::at(p, "More", move |_| items()));
            });
        }
        out.key(self.key)
    }
}

/// "Show all 14" under a list that shows its first ones, "Show fewer" when all are out.
pub fn rest(cx: &Cx<App>, key: impl Into<String>, more: String, out: bool, flip: impl Fn(&mut App) + 'static) -> El {
    let words = if out { "Show fewer".into() } else { more };
    let button = words_button(cx, key, words, Tone::Quiet, true, move |s: &mut App| flip(s));
    row().py(4.0).child(button.expanded(out).ml(-10.0))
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
