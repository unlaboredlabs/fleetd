use std::cell::Cell;

use rune::{Cx, El, col, row, text};
use ui::State;
use ui::face::{self, Look, Mood};
use ui::glyph::{Glyph, glyph};
use ui::icons::{self, icon};
use ui::kit::{Kind, button, icon_button};
use ui::theme::{self, Weight};

thread_local!(pub static ON: Cell<bool> = const { Cell::new(false) });

pub fn view(cx: &mut Cx<State>) -> El {
    let t = theme::of(cx);
    let moods = [
        Mood::Idle,
        Mood::Thinking,
        Mood::Working,
        Mood::Needs,
        Mood::Done,
        Mood::Error,
        Mood::Asleep,
        Mood::Waking,
    ];
    let faces = |size: f32| {
        moods
            .iter()
            .enumerate()
            .fold(row().gap(16.0).items_center(), |r, (i, m)| {
                let look = Look::new(
                    &format!("{i}"),
                    face::COLORS[(i * 3 + 7) % 11],
                    face::SHAPES[i % 5],
                );
                r.child(face::bot(cx, &look, *m, size))
            })
    };
    let marks = [
        Glyph::Working,
        Glyph::Thinking,
        Glyph::Waiting,
        Glyph::Queued,
        Glyph::Paused,
        Glyph::Done,
        Glyph::Failed,
        Glyph::AtWork,
        Glyph::OnYou,
    ];
    let kinds = [
        Kind::Primary,
        Kind::Secondary,
        Kind::Quiet,
        Kind::Danger,
        Kind::Link,
    ];
    let buttons = |key: &str, change: fn(ui::kit::Button) -> ui::kit::Button| {
        kinds.iter().fold(row().gap(12.0).items_center(), |r, k| {
            let name = format!("{k:?}");
            r.child(
                change(button(
                    cx,
                    format!("{key}{name}"),
                    name,
                    *k,
                    |_: &mut State| {},
                ))
                .build(),
            )
        })
    };
    let all = [
        &icons::SEARCH,
        &icons::PLUS,
        &icons::CHECK,
        &icons::SETTINGS,
        &icons::PAPERCLIP,
        &icons::ARCHIVE,
    ];
    let say = |style, words: &'static str| text(words).font(style).color(t.text);
    col()
        .w_full().h_full()
        .fill(t.bg)
        .padding(24.0)
        .gap(18.0)
        .child(faces(20.0))
        .child(faces(34.0))
        .child(faces(64.0))
        .child(faces(110.0))
        .child(marks.iter().fold(row().gap(16.0), |r, g| r.child(glyph(t, *g, "a", 3.0))))
        .child(buttons("a", |b| b))
        .child(buttons("b", |b| b.tall().icon(&icons::CHECK)))
        .child(buttons("c", |b| b.disabled(true)))
        .child(
            all.iter()
                .fold(row().gap(12.0).items_center(), |r, i| r.child(icon(i, 16.0, t.quiet)))
                .child(icon_button(cx, "s", &icons::SEARCH, "Search", 30.0, |_: &mut State| {})),
        )
        .child(say(theme::body(), "Body 15/22: the quick brown fox, 0123456789, “quotes” — 日本語 中文 العربية עברית 👩🏽‍💻🎄"))
        .child(say(theme::md().medium(), "Medium 14/20 Ship the storefront before Friday"))
        .child(say(theme::xl().strong(), "Strong 20/28 Storefront"))
        .child(say(theme::md().mono(), "mono let x = 0.5; // != =>"))
}
