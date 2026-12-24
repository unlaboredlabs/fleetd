//! What the sign-in and the trouble screens are built from.

use link::model::Trouble;
use rune::{Align, Color, Cx, El, ScrollSpec, Shape, Span, Tx, canvas, col, hairline, rich, row, text};

use crate::State;
use crate::kit::{self, Kind};
use crate::theme::{self, Theme, Weight};

/// Fills the window and scrolls when it is too low; `top` is the air above, a share of the window's height.
fn sheet(cx: &Cx<State>, key: &str, width: f32, top: f32, content: El) -> El {
    col()
        .key(key.to_string())
        .role("main")
        .w_full()
        .h_full()
        .fill(theme::of(cx).bg)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(
            col()
                .w_full()
                .items_center()
                .px(24.0)
                .pt(32.0 + top)
                .pb(32.0)
                .child(content.w_full().max_w(width)),
        )
}

/// One left-aligned column with its title: the connect form and the connection's trouble.
pub fn page(cx: &Cx<State>, key: &str, children: Vec<El>) -> El {
    let top = (cx.window_height() * 0.08).clamp(24.0, 80.0);
    sheet(cx, key, 440.0, top, col().gap(16.0).children(children))
}

/// A centred column hung from the top, so the face and the title stay where they are from one step to the next.
pub fn stage(cx: &Cx<State>, key: &str, children: Vec<El>) -> El {
    let top = (cx.window_height() * 0.17).clamp(32.0, 200.0);
    sheet(
        cx,
        key,
        420.0,
        top,
        col().items_center().children(children),
    )
}

pub fn title(cx: &Cx<State>, words: impl Into<String>) -> El {
    text(words.into())
        .role("heading")
        .level(1)
        .font(theme::xl().strong())
        .color(theme::of(cx).text)
        .wrap()
}

/// A sentence with its `commands` set as code rather than in backticks.
pub fn prose(t: &Theme, words: &str, color: Color) -> El {
    let mut plain = String::with_capacity(words.len());
    let mut spans = Vec::new();
    let parts: Vec<&str> = words.split('`').collect();
    for (i, part) in parts.iter().enumerate() {
        let start = plain.len();
        plain.push_str(part);
        if i % 2 == 1 && i + 1 < parts.len() {
            let mut code = Span::new(start, plain.len()).mono().size(13.0);
            code.bg = Some(t.selected);
            code.bg_pad = 3.0;
            spans.push(code);
        }
    }
    rich(plain, spans)
        .font(theme::md())
        .color(color)
        .wrap()
        .wrap_anywhere()
        .selectable(true)
}

pub fn centered(t: &Theme, words: &str, color: Color) -> El {
    prose(t, words, color).align(Align::Center)
}

/// What went wrong and the fix, set off by a line at its side; both can be copied.
pub fn failure(cx: &Cx<State>, trouble: &Trouble) -> El {
    let t = theme::of(cx);
    row()
        .w_full()
        .role("alert")
        .child(col().w(2.0).radius(1.0).fill(t.border))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .pl(12.0)
                .gap(4.0)
                .child(prose(&t, &trouble.message, t.danger))
                .children(trouble.fix.as_deref().map(|fix| prose(&t, fix, t.text))),
        )
}

/// One way in, set off from what is above it.
pub fn section(cx: &Cx<State>, children: Vec<El>) -> El {
    col()
        .w_full()
        .gap(12.0)
        .child(hairline(theme::of(cx).hairline))
        .child(col().h(4.0))
        .children(children)
}

/// A command to run elsewhere, with a Copy button.
pub fn command(s: &State, cx: &Cx<State>, key: &'static str, line: &str) -> El {
    let t = theme::of(cx);
    let copied = super::copied(s, cx, key);
    let words = line.to_string();
    row()
        .w_full()
        .center_y()
        .gap(8.0)
        .pl(12.0)
        .pr(4.0)
        .py(4.0)
        .radius(10.0)
        .border(1.0, t.hairline)
        .child(
            text(line)
                .font(theme::xs().mono())
                .color(t.text)
                .wrap()
                .wrap_anywhere()
                .selectable(true)
                .grow(1.0)
                .min_w(0.0),
        )
        .child(
            kit::button(
                cx,
                key,
                if copied { "Copied" } else { "Copy" },
                Kind::Quiet,
                move |s, tx| super::copy(s, tx, key, &words),
            )
            .build(),
        )
}

/// Body and eyes of Pebble at rest, as `app/desktop/src/shared/bot.ts` draws them in a square of 100.
const BODY: &str = "M50 22C66.2 22 79.6 33.2 83.2 50.6C85.9 63.6 84.2 75.6 72.4 81.4C66.2 84.4 58.6 85 50 85C41.4 85 33.8 84.4 27.6 81.4C15.8 75.6 14.1 63.6 16.8 50.6C20.4 33.2 33.8 22 50 22Z";

/// The app's icon in the theme's colours: Pebble rising from the tile's lower edge.
pub fn mark(cx: &Cx<State>) -> El {
    let t = theme::of(cx);
    const SIZE: f32 = 56.0;
    // The icon is 824 wide and draws Pebble at 10.139 to 1, moved by (5.05, 111.91) from an edge at 100.
    const UNIT: f32 = SIZE * 10.139 / 824.0;
    let shape = Shape::new()
        .view_box(100.0, 100.0)
        .fill_svg(BODY, t.on_accent)
        .rounded_rect([32.1, 51.1, 10.2, 14.8], 5.1, t.accent_fill)
        .rounded_rect([57.7, 51.1, 10.2, 14.8], 5.1, t.accent_fill);
    col()
        .w(SIZE)
        .h(SIZE)
        .radius(SIZE * 185.0 / 824.0)
        .fill(t.accent_fill)
        .clip_rounded(SIZE * 185.0 / 824.0)
        .a11y_hidden()
        .child(
            canvas(shape)
                .absolute((5.05 - 100.0) * SIZE / 824.0, (111.91 - 100.0) * SIZE / 824.0)
                .w(100.0 * UNIT)
                .h(100.0 * UNIT),
        )
}

/// A name with a chevron over its line, the whole of it one target: a second way in.
pub fn way(
    cx: &Cx<State>,
    key: &'static str,
    name: &str,
    line: &str,
    on: impl Fn(&mut State, &mut Tx) + 'static,
) -> El {
    let t = theme::of(cx);
    let chevron = Shape::new().view_box(24.0, 24.0).stroke_svg(
        "m9 18 6-6-6-6",
        2.0,
        rune::LineCap::Round,
        t.faint,
    );
    col()
        .key(key)
        .role("button")
        .label(name)
        .focusable(true)
        .press_on_return()
        .on_press(on)
        .items_center()
        .gap(2.0)
        .px(16.0)
        .py(8.0)
        .radius(10.0)
        .hover(t.hover)
        .child(
            row()
                .center_y()
                .gap(2.0)
                .child(text(name).font(theme::md().medium()).color(t.text))
                .child(canvas(chevron).w(14.0).h(14.0)),
        )
        .child(
            text(line)
                .font(theme::xs())
                .color(t.quiet)
                .wrap()
                .align(Align::Center),
        )
}
