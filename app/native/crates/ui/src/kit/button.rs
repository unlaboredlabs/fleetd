use rune::{Cursor, Cx, El, Icon, IntoPressHandler, TxHandler, row, text};

use crate::icons::icon;
use crate::theme::{self, QUICK, Theme, Weight, radius};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// The one thing to do here.
    Primary,
    Secondary,
    /// No plate, in the text's own colour: today's `ghost`.
    Ghost,
    /// A row's and a toolbar's own.
    Quiet,
    /// Only inside a confirmation.
    Danger,
    /// An action inside a line of text.
    Link,
}

pub struct Button {
    t: &'static Theme,
    key: String,
    label: String,
    kind: Kind,
    icon: Option<&'static Icon>,
    /// Its shortcut, as shown.
    keys: Option<String>,
    press: TxHandler,
    busy: bool,
    disabled: bool,
    tall: bool,
    still: bool,
}

/// `button(cx, "retry", "Try again", Kind::Primary, |s, tx| …).into()`
pub fn button<S, M>(
    cx: &Cx<S>,
    key: impl Into<String>,
    label: impl Into<String>,
    kind: Kind,
    press: impl IntoPressHandler<M>,
) -> Button {
    Button::new(
        theme::of(cx),
        cx.is_reduced_motion(),
        key,
        label,
        kind,
        press,
    )
}

impl Button {
    /// For a row, which is drawn without a `Cx`.
    pub fn new<M>(
        t: &'static Theme,
        still: bool,
        key: impl Into<String>,
        label: impl Into<String>,
        kind: Kind,
        press: impl IntoPressHandler<M>,
    ) -> Button {
        Button {
            t,
            key: key.into(),
            label: label.into(),
            kind,
            icon: None,
            keys: None,
            press: press.into_tx_handler(),
            busy: false,
            disabled: false,
            tall: false,
            still,
        }
    }

    /// Its work runs: it keeps its size and its label, dims, and takes no press.
    pub fn busy(mut self, busy: bool) -> Self {
        self.busy = busy;
        self
    }

    pub fn disabled(mut self, disabled: bool) -> Self {
        self.disabled = disabled;
        self
    }

    /// 36 points rather than 28: a form's own button.
    pub fn tall(mut self) -> Self {
        self.tall = true;
        self
    }

    pub fn icon(mut self, icon: &'static Icon) -> Self {
        self.icon = Some(icon);
        self
    }

    pub fn keys(mut self, keys: Option<String>) -> Self {
        self.keys = keys;
        self
    }

    pub fn build(self) -> El {
        let t = self.t;
        let off = self.disabled || self.busy;
        let (fill, color, over) = match self.kind {
            Kind::Primary => (Some(t.accent_fill), t.on_accent, None),
            Kind::Secondary => (Some(t.raised), t.text, Some(t.hover)),
            Kind::Ghost => (None, t.text, Some(t.hover)),
            Kind::Quiet => (None, t.quiet, Some(t.hover)),
            Kind::Danger => (Some(t.danger), t.bg, None),
            Kind::Link => (None, t.link, None),
        };
        let color = if self.disabled { t.faint } else { color };
        let style = theme::md();
        let style = match self.kind {
            Kind::Primary | Kind::Secondary => style.medium(),
            Kind::Danger => style.strong(),
            Kind::Ghost | Kind::Quiet | Kind::Link => style,
        };
        let mut label = text(self.label.clone()).font(style).color(color).truncate();
        if self.kind == Kind::Quiet && !off {
            label = label.group_color(t.text);
        }
        let mut el = row().center().gap(8.0);
        if let Some(i) = self.icon {
            let mark = icon(i, 14.0, color);
            el = el.child(if self.kind == Kind::Quiet && !off {
                mark.group_color(t.text)
            } else {
                mark
            });
        }
        el = el
            .child(label)
            .children(self.keys.map(|k| super::keycap(t, &k)))
            .role("button")
            .focusable(true)
            .label(self.label)
            .key(self.key)
            .hover_group();
        if self.kind == Kind::Link {
            return if off {
                el.disabled(true)
            } else {
                el.cursor(Cursor::Pointer).on_press(self.press)
            };
        }
        let (height, pad, round) = if self.tall {
            (36.0, 14.0, radius::MD)
        } else {
            (28.0, 10.0, radius::SM)
        };
        el = el
            .h(height)
            .px(pad)
            .radius(round)
            .hover_motion(QUICK, QUICK);
        if self.disabled {
            return el.disabled(true).border(
                1.0,
                if matches!(self.kind, Kind::Ghost | Kind::Quiet) {
                    t.hairline.alpha(0.0)
                } else {
                    t.hairline
                },
            );
        }
        if let Some(fill) = fill {
            el = el.fill(fill);
        }
        match self.kind {
            Kind::Primary | Kind::Danger => {
                let fill = fill.unwrap_or(t.accent_fill);
                el = el
                    .hover_fill(theme::toward(fill, rune::Color::BLACK, 0.12))
                    .box_shadow(theme::drop(1.0, 2.0, 0.0, t.shadow.alpha(t.shadow.a * 0.6)));
            }
            Kind::Secondary => {
                el = el.border(1.0, t.text.alpha(0.13)).box_shadow(theme::drop(
                    1.0,
                    1.0,
                    0.0,
                    t.shadow.alpha(t.shadow.a * 0.45),
                ));
            }
            Kind::Ghost | Kind::Quiet | Kind::Link => {}
        }
        if let Some(over) = over {
            el = el.hover(over);
        }
        if self.busy {
            return el.busy(true).opacity(0.6);
        }
        el = el.press(t.selected).on_press(self.press);
        if self.still { el } else { el.press_scale(0.97) }
    }
}

impl From<Button> for El {
    fn from(b: Button) -> El {
        b.build()
    }
}

/// A round button that holds only an icon; `label` is what it is called.
pub fn icon_button<S, M>(
    cx: &Cx<S>,
    key: impl Into<String>,
    glyph: &'static Icon,
    label: impl Into<String>,
    size: f32,
    press: impl IntoPressHandler<M>,
) -> El {
    let t = theme::of(cx);
    let el = row()
        .center()
        .size(size, size)
        .radius(size / 2.0)
        .hover_group()
        .hover_fill(t.row_on)
        .hover_motion(QUICK, QUICK)
        .role("button")
        .focusable(true)
        .label(label)
        .key(key.into())
        .on_press(press)
        .child(icon(glyph, (size * 0.53).round(), t.quiet).group_color(t.text));
    if cx.is_reduced_motion() {
        el
    } else {
        el.press_scale(0.94)
    }
}
