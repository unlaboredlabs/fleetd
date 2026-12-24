use std::cell::Cell;

use rune::{Cx, El, col, row, text};
use ui::State;
use ui::face::{self, Look, Mood};
use ui::glyph::{Glyph, glyph};
use ui::icons::{self, icon};
use ui::kit::{
    Dialog, Item, Kind, Menu, block, button, check, dialog, icon_button, item, said, submenu,
    switch,
};
use ui::screens::settings::parts::{Tone, choice_if, setting};
use ui::theme::{self, Weight};

thread_local!(pub static ON: Cell<&'static str> = const { Cell::new("") });

/// The menu, open with its submenu; the pointer's own way in is `scripts/menu.json`.
pub fn menu(s: &mut State) {
    ON.set("menu");
    s.menu = Some(Menu::under("s", "Bot", |_| {
        vec![
            Item::Label("Workspaces".into()),
            item("Halden", |_, _| {}).checked(true).into(),
            item("Night shift", |_, _| {})
                .checked(false)
                .more("Offline since 9:02 AM")
                .into(),
            Item::Line,
            item("Pin to top", |_, _| {})
                .icon(&icons::PAPERCLIP)
                .hint("⌘P")
                .into(),
            submenu(
                "Move to section",
                vec![
                    item("Work", |_, _| {}).checked(true).into(),
                    item("Home", |_, _| {}).checked(false).into(),
                    item("New section…", |_, _| {}).icon(&icons::PLUS).into(),
                ],
            )
            .icon(&icons::ARCHIVE)
            .into(),
            item("Rename…", |_, _| {})
                .icon(&icons::SETTINGS)
                .disabled(true)
                .into(),
            Item::Line,
            item("Delete…", |_, _| {}).icon(&icons::X).danger().into(),
        ]
    }));
}

pub fn view(part: &str, _: &State, cx: &mut Cx<State>) -> El {
    let t = theme::of(cx);
    if part != "parts" {
        let page = col()
            .w_full()
            .h_full()
            .fill(t.bg)
            .padding(40.0)
            .gap(16.0)
            .items_start()
            .child(icon_button(cx, "s", &icons::SEARCH, "Search", 30.0, |_: &mut State| {}).help("Search").help_keys(["Ctrl", "K"]))
            .child(check(cx, "c1", "Send me a mail", Some("Once a day, at nine".into()), true, false, |_: &mut State| {}))
            .child(check(cx, "c2", "Keep it running", None, false, false, |_: &mut State| {}))
            .child(said(t, "Run `fleetd pair` on the devbox, then paste the code. 你好 `rm -rf`", theme::body(), t.text))
            .child(block(t, "code", Some("bash"), "fleetd pair --hub https://hub.example --name \"the devbox under the desk\" --port 7717 --verbose\necho done"));
        if part == "menu" {
            return page;
        }
        let foot = vec![
            button(cx, "no", "Cancel", Kind::Quiet, |_: &mut State| {}).build(),
            button(
                cx,
                "yes",
                "Delete storefront",
                Kind::Danger,
                |_: &mut State| {},
            )
            .build(),
        ];
        let d = Dialog {
            title: "Delete storefront?".into(),
            words: Some("Its chat, its agents and its files on the devbox go with it.".into()),
            body: vec![check(
                cx,
                "c3",
                "Keep the folder",
                None,
                true,
                false,
                |_: &mut State| {},
            )],
            foot,
            width: 440.0,
        };
        let layer = dialog(cx, "d", d, |_: &mut State| {});
        return page.child(layer);
    }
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
        .child(turned(cx))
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

/// Switches and a choice, each as it can be turned and as it can't.
fn turned(cx: &Cx<State>) -> El {
    let kinds = [
        ("on", true, false),
        ("off", false, false),
        ("held.on", true, true),
        ("held.off", false, true),
    ];
    let all = [(0, "System"), (1, "Light"), (2, "Dark")];
    row()
        .gap(16.0)
        .items_center()
        .children(kinds.map(|(key, on, held)| switch(cx, key, key, on, held, |_: &mut State| {})))
        .children([("pick", true), ("held", false)].map(|(key, enabled)| {
            choice_if(cx, key, "Look", &all, 1, enabled, |_: &mut State, _| {})
        }))
        .children(
            [
                ("Connected", Some(Tone::Quiet)),
                ("Expired", Some(Tone::Warning)),
                ("Not yet", None),
            ]
            .map(|(title, tone)| {
                El::from(setting(cx, title).mark(tone).line("A line about it.")).w(140.0)
            }),
        )
}
