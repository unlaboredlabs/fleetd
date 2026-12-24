//! A provider's line, a company's or an endpoint's: its mark, its name, what there is to say of it and what it can do,
//! with whatever unfolds from it below, under the name.

use rune::{Cx, El, TextEdit, TxHandler, col, row, text, text_input};

use crate::State as App;
use crate::icons::{self, icon};
use crate::theme::{self, QUICK, Theme, Weight, radius};

/// The marks' room and the gap after it: where names begin.
const INDENT: f32 = 32.0;

pub struct Line {
    t: &'static Theme,
    key: String,
    mark: Option<El>,
    name: String,
    beside: Option<String>,
    worked: Option<String>,
    hint: Option<String>,
    ends: Vec<El>,
    controls: Vec<El>,
    opens: Option<TxHandler>,
    below: Vec<El>,
    heads: bool,
}

pub fn line(cx: &Cx<App>, key: impl Into<String>, name: impl Into<String>) -> Line {
    Line {
        t: theme::of(cx),
        key: key.into(),
        mark: None,
        name: name.into(),
        beside: None,
        worked: None,
        hint: None,
        ends: Vec::new(),
        controls: Vec::new(),
        opens: None,
        below: Vec::new(),
        heads: false,
    }
}

impl Line {
    /// On a page of its own the mark stands with the page's title.
    pub fn mark(mut self, mark: El) -> Self {
        self.mark = Some(mark);
        self
    }
    /// Quiet words after the name.
    pub fn beside(mut self, words: Option<impl Into<String>>) -> Self {
        self.beside = words.map(Into::into);
        self
    }
    /// A tick after the name: when its last test passed.
    pub fn worked(mut self, when: Option<String>) -> Self {
        self.worked = when;
        self
    }
    pub fn hint(mut self, words: Vec<String>) -> Self {
        self.hint = (!words.is_empty()).then(|| words.join("\n"));
        self
    }
    pub fn end(mut self, words: Option<impl Into<String>>, warns: bool) -> Self {
        let t = self.t;
        let color = if warns { t.warning } else { t.quiet };
        let end = words.map(|w| text(w.into()).font(theme::sm()).color(color));
        self.ends.extend(end);
        self
    }
    pub fn control(mut self, control: impl Into<El>) -> Self {
        self.controls.push(control.into());
        self
    }
    /// The whole line opens a page.
    pub fn opens(mut self, press: impl Fn(&mut App) + 'static) -> Self {
        self.opens = Some(TxHandler::new(move |s: &mut App, _: &mut rune::Tx| {
            press(s)
        }));
        self
    }
    /// It names what stands under it, and is close to it.
    pub fn heads(mut self) -> Self {
        self.heads = true;
        self
    }
    pub fn below(mut self, child: impl Into<El>) -> Self {
        self.below.push(child.into());
        self
    }
    pub fn belows(mut self, all: impl IntoIterator<Item = El>) -> Self {
        self.below.extend(all);
        self
    }
}

/// A tick that says when it last worked.
pub fn tick(t: &Theme, says: String) -> El {
    let mark = icon(&icons::CHECK, 14.0, t.success);
    row()
        .center()
        .role("img")
        .label(says.clone())
        .help(says)
        .child(mark)
}

impl From<Line> for El {
    fn from(it: Line) -> El {
        let t = it.t;
        let own = it.mark.is_none();
        let mut name = text(it.name.clone())
            .font(if own {
                theme::md()
            } else {
                theme::body().medium()
            })
            .color(t.text)
            .truncate();
        if let Some(hint) = it.hint {
            name = name.help(hint).help_side(rune::Side::Bottom);
            if it.opens.is_none() {
                name = name
                    .focusable(true)
                    .radius(radius::XS)
                    .focus_ring(2.0, 2.0, t.focus);
            }
        }
        let beside = it
            .beside
            .map(|w| text(w).font(theme::sm()).color(t.quiet).truncate());
        let words = row()
            .grow(1.0)
            .min_w(0.0)
            .items_center()
            .gap(4.0)
            .child(name.key("name").shrink().min_w(0.0))
            .children(it.worked.map(|w| tick(t, w).key("worked")))
            .children(beside.map(|b| b.key("beside").ml(4.0).min_w(0.0)));
        let least = match (own, it.opens.is_some()) {
            (true, _) => 32.0,
            (_, true) => 48.0,
            (_, false) => 50.0,
        };
        let head = row().items_center().gap(12.0);
        let mut head = match it.heads {
            true => head.min_h(30.0),
            false => head.min_h(least).py(6.0),
        };
        head = head
            .children(it.mark.map(|m| m.key("mark")))
            .child(words.key("words"));
        if !it.ends.is_empty() {
            head = head.child(row().key("ends").items_center().gap(16.0).children(it.ends));
        }
        let mut controls = it.controls;
        if it.opens.is_some() {
            controls.push(icon(&icons::CHEVRON_RIGHT, 16.0, t.faint).group_color(t.quiet));
        }
        if !controls.is_empty() {
            let controls = row()
                .key("controls")
                .items_center()
                .gap(8.0)
                .children(controls);
            head = head.child(match (own, it.opens.is_some()) {
                (true, _) => controls.my(-6.0),
                // The chevron's point stands on the column's edge.
                (_, true) => controls.ml(-4.0).mr(-5.0),
                _ => controls,
            });
        }
        if let Some(press) = it.opens {
            head = head
                .key(it.key.clone())
                .role("button")
                .label(it.name.clone())
                .focusable(true)
                .hover_group()
                .hover(t.hover)
                .press(t.selected)
                .hover_motion(QUICK, QUICK)
                .radius(radius::SM)
                .focus_ring(2.0, -2.0, t.focus)
                .on_press(press)
                .px(8.0)
                .mx(-8.0);
        }
        let mut out = col().w_full().role("listitem").label(it.name).child(head);
        if !it.below.is_empty() {
            let below = col().w_full().gap(8.0).children(it.below);
            out = out.child(if own {
                below.pt(4.0).pb(3.0)
            } else {
                below.pl(INDENT).pb(10.0)
            });
        }
        out
    }
}

/// Small quiet words, as many lines as they take.
pub fn quiet(cx: &Cx<App>, words: impl Into<String>) -> El {
    text(words.into())
        .font(theme::sm())
        .color(theme::of(cx).quiet)
        .wrap()
}

/// A text input with no name above it: what it holds says so itself. Its `label` is for who can't see it.
pub fn boxed(t: &Theme, input: El) -> El {
    input
        .h(36.0)
        .px(12.0)
        .py(8.0)
        .radius(radius::MD)
        .fill(t.field_bg)
        .border(1.0, t.field_border)
        .hover_border(t.field_border_hover)
        .focus_border(t.field_border_focus)
        .focus_ring(
            3.0,
            0.0,
            t.field_border_focus.alpha(if t.dark { 0.3 } else { 0.22 }),
        )
        .focus_ring_always()
}

/// What such a field begins as.
pub fn input(
    t: &Theme,
    key: &'static str,
    label: &str,
    placeholder: &str,
    edit: &TextEdit,
    at: impl for<'a> Fn(&'a mut App) -> &'a mut TextEdit + 'static,
) -> El {
    text_input(edit, theme::md())
        .key(key)
        .label(label)
        .placeholder(placeholder, t.quiet)
        .single_line()
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .on_edit(at)
}

/// A field that opens a menu under it: what is chosen, and quietly what that comes to.
pub fn select(
    cx: &Cx<App>,
    key: impl Into<String>,
    label: impl Into<String>,
    chosen: impl Into<String>,
    more: impl Into<String>,
    open: bool,
    press: impl Fn(&mut App, &mut rune::Tx) + 'static,
) -> El {
    let t = theme::of(cx);
    let (chosen, more) = (chosen.into(), more.into());
    let more = Some(more).filter(|m| !m.is_empty());
    let whole = more
        .iter()
        .fold(chosen.clone(), |all, m| format!("{all} · {m}"));
    // One text, so a narrow field cuts what matters least.
    let quiet = rune::ColorSpan::new(chosen.len() as u32, whole.len() as u32, t.quiet);
    let words = text(whole.clone())
        .font(theme::md())
        .color(t.text)
        .color_spans_shared(std::rc::Rc::from([quiet]));
    let ring = t.field_border_focus.alpha(if t.dark { 0.3 } else { 0.22 });
    let out = row()
        .key(key.into())
        .role("combobox")
        .label(format!("{}: {whole}", label.into()))
        .expanded(open)
        .focusable(true)
        .items_center()
        .gap(8.0)
        .h(36.0)
        .pl(12.0)
        .pr(8.0)
        .radius(radius::MD)
        .fill(t.field_bg)
        .border(
            1.0,
            if open {
                t.field_border_focus
            } else {
                t.field_border
            },
        )
        .hover_border(if open {
            t.field_border_focus
        } else {
            t.field_border_hover
        })
        .focus_border(t.field_border_focus)
        .focus_ring(3.0, 0.0, ring)
        .on_press(TxHandler::new(press))
        .child(words.truncate().grow(1.0).w(0.0))
        .child(icon(&icons::CHEVRON_DOWN, 14.0, t.quiet));
    if open {
        out.box_shadow(theme::drop(0.0, 0.0, 3.0, ring))
    } else {
        out
    }
}
