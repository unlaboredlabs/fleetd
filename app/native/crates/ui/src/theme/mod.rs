//! The look, taken from today's app: its colours (`colors.rs`, written from tokens.css), type, radii and motion.
//! `theme::of(cx)` is the theme on show, for a view and for the closures it hands out (it is `'static`).

use std::cell::Cell;
use std::sync::OnceLock;

use rune::{
    Color, ColorScheme, Curve, Cx, Easing, Effect, El, HelpLook, Shadow, Spring, SpringPair,
    TextStyle, Transition,
};

macro_rules! colors {
    ($($name:ident $light:literal $dark:literal;)*) => {
        /// Every colour, under the name tokens.css gives it.
        #[derive(Debug)]
        pub struct Theme {
            pub dark: bool,
            $(pub $name: Color,)*
        }

        fn made(dark: bool) -> Theme {
            Theme { dark, $($name: hex(if dark { $dark } else { $light }),)* }
        }
    };
}
include!("colors.rs");

fn hex(rgba: u32) -> Color {
    Color::srgba(rgba)
}

thread_local! {
    /// What the person chose; none follows the system.
    static CHOSEN: Cell<Option<bool>> = const { Cell::new(None) };
}

/// Set by the view before anything is drawn: on Linux the window's own scheme never changes what the system says, so
/// the choice has to be kept here. A memo that draws colours names `dark` in its version.
pub fn choose(look: ColorScheme) {
    CHOSEN.set(match look {
        ColorScheme::Light => Some(false),
        ColorScheme::Dark => Some(true),
        _ => None,
    });
}

pub fn of<S>(cx: &Cx<S>) -> &'static Theme {
    named(CHOSEN.get().unwrap_or(cx.system_dark()))
}

pub fn named(dark: bool) -> &'static Theme {
    static THEMES: [OnceLock<Theme>; 2] = [const { OnceLock::new() }; 2];
    THEMES[usize::from(dark)].get_or_init(|| made(dark))
}

impl Theme {
    // The last shadow lies on top here, the first in CSS: the hairline comes last, or the others would darken it.

    /// Under a menu, a popover: a hairline and one soft, close shadow.
    pub fn menu_lift(&self, el: El) -> El {
        el.box_shadow(drop(8.0, 20.0, -6.0, self.shadow))
            .box_shadow(drop(1.0, 2.0, 0.0, self.shadow.alpha(self.shadow.a / 2.0)))
            .box_shadow(ring(self.menu_edge))
    }

    /// Under a dialog or a sheet.
    pub fn sheet_lift(&self, el: El) -> El {
        let (near, far) = if self.dark {
            (hex(0x0000_0066), drop(8.0, 24.0, -8.0, hex(0x0000_0099)))
        } else {
            (hex(0x0f17_200d), drop(12.0, 32.0, -16.0, hex(0x0f17_2024)))
        };
        el.box_shadow(far)
            .box_shadow(drop(1.0, 2.0, 0.0, near))
            .box_shadow(ring(self.sheet_edge))
    }

    /// Under what floats over a chat (the composer, a capsule).
    pub fn glass_lift(&self, el: El) -> El {
        if self.dark {
            el.box_shadow(drop(8.0, 22.0, -6.0, hex(0x0000_0080)))
                .box_shadow(drop(1.0, 2.0, 0.0, hex(0x0000_004d)))
        } else {
            el.box_shadow(drop(12.0, 32.0, -12.0, hex(0x0f17_2029)))
                .box_shadow(drop(1.0, 2.0, 0.0, hex(0x0f17_200a)))
        }
    }
}

/// `share` of the way from one colour to another as CSS's `color-mix(in srgb)` goes: Rune's own `mix` is in linear light,
/// where a little white on black is a lot. Both solid.
pub fn toward(from: Color, to: Color, share: f32) -> Color {
    let ([r, g, b, _], [r2, g2, b2, _]) = (from.premul_srgb(1.0), to.premul_srgb(1.0));
    let part = |a: f32, b: f32| ((a + (b - a) * share) * 255.0).round() as u8;
    Color::srgb_u8(part(r, r2), part(g, g2), part(b, b2))
}

/// A line just outside an edge, as a CSS `0 0 0 1px`.
pub fn ring(color: Color) -> Shadow {
    Shadow {
        spread: 1.0,
        color,
        ..Shadow::default()
    }
}

pub fn drop(y: f32, blur: f32, spread: f32, color: Color) -> Shadow {
    Shadow {
        y,
        blur,
        spread,
        color,
        ..Shadow::default()
    }
}

/// The five sizes. A label is `medium`, a title `strong`.
pub const fn xs() -> TextStyle {
    TextStyle::new(13.0, 400.0).lh(17.0)
}
pub const fn sm() -> TextStyle {
    TextStyle::new(13.0, 400.0).lh(18.0)
}
pub const fn md() -> TextStyle {
    TextStyle::new(14.0, 400.0).lh(20.0)
}
pub const fn body() -> TextStyle {
    TextStyle::new(15.0, 400.0).lh(22.0)
}
pub const fn lg() -> TextStyle {
    TextStyle::new(18.0, 400.0).lh(24.0)
}
pub const fn xl() -> TextStyle {
    TextStyle::new(20.0, 400.0).lh(28.0)
}

pub trait Weight {
    fn medium(self) -> Self;
    fn strong(self) -> Self;
}

impl Weight for TextStyle {
    fn medium(mut self) -> Self {
        self.weight = 500.0;
        self
    }
    fn strong(mut self) -> Self {
        self.weight = 600.0;
        self
    }
}

pub mod radius {
    pub const XS: f32 = 5.0;
    pub const SM: f32 = 8.0;
    pub const MD: f32 = 10.0;
    pub const ROW: f32 = 12.0;
    pub const COMPOSER: f32 = 14.0;
    pub const CARD: f32 = 16.0;
    pub const SHEET: f32 = 24.0;
    pub const BUBBLE: f32 = 19.0;
    /// Where a bubble meets the next one of its run.
    pub const RUN: f32 = 6.0;
    pub const PILL: f32 = 999.0;
}

/// The one short step: a hover, a colour, a fade.
pub const QUICK: Curve = Curve::tween(0.12, Easing::cubic(0.2, 0.0, 0.0, 1.0));
/// What arrives.
pub const ENTER: Curve = Curve::tween(0.1, Easing::cubic(0.22, 1.0, 0.36, 1.0));
/// What travels: a row to its new place, a fold.
pub const TRAVEL: Spring = Spring::from_response(0.36, 1.0);

thread_local! {
    static STILL: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Whether the person wants less motion: then nothing below fades either, as in today's app. Said once a view.
pub fn settle(still: bool) {
    STILL.set(still);
}

/// How a menu, a popover or a dialog comes: from a hair smaller. It is gone at once.
pub fn pop(still: bool) -> Transition {
    if STILL.get() {
        return Transition::none();
    }
    Transition {
        insertion: Effect {
            opacity: 0.0,
            scale: if still { 1.0 } else { 0.97 },
            ..Effect::IDENTITY
        },
        removal: Effect::opacity(0.0),
        springs: SpringPair::new(Spring::from_response(0.11, 1.0), Spring::NONE),
        ..Transition::identity()
    }
}

pub fn fade() -> Transition {
    pop(true)
}

/// Every tooltip: today's dark label, after half a second.
pub fn help(t: &Theme) -> HelpLook {
    HelpLook::system(t.dark)
        .fill(t.text)
        .ink(t.bg)
        .ring(0.0, t.text)
        .radius(radius::SM)
        .padding(8.0, 4.0)
        .font(xs())
        .max_width(Some(360.0))
        .gap(6.0)
        .margin(8.0)
        .delay(0.5)
        .skip_delay(0.3)
        .fade(0.1, 0.06, 1.0)
        .shadows([])
        .keycaps(t.bg.alpha(0.16), t.bg, xs(), false)
}
