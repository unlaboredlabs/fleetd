//! Code in a message or a report.

use rune::{El, PointerPress, TextStyle, Tx, col, rich, row, text};

pub use super::paint::paint;
use crate::State;
use crate::icons;
use crate::kit::{Menu, item};
use crate::screens::chat::bubble::plain_icon;
use crate::screens::chat::prose::Ink;
use crate::theme::{self, radius};

pub fn style() -> TextStyle {
    TextStyle::new(13.0, 400.0).lh(20.0).mono()
}

/// The language a file's name tells.
pub fn of_file(path: &str) -> &str {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.rsplit_once('.').map_or("", |(_, end)| end)
}

/// What a button in a message flips, by its own name.
pub fn flips(id: String) -> impl Fn(&mut State, &mut Tx) + 'static {
    opens(id.clone(), id)
}

/// The same for one that has another name than what it flips. It stays under the pointer, and what it opens is there at
/// once: only what arrives by itself glides in.
pub fn opens(button: String, id: String) -> impl Fn(&mut State, &mut Tx) + 'static {
    move |s, tx| {
        s.screens.chat.flip(&id);
        tx.keep_on_screen(button.clone());
        tx.instant();
    }
}

/// How code stands in its block: its letters, the room beside it, and over and under it.
const CHAT: (f32, f32, f32) = (20.0, 13.0, 9.0);
const REPORT: (f32, f32, f32) = (18.0, 12.0, 8.0);

/// Code between its language and its two buttons: lines wrapped or scrolled sideways, and the whole of it copied.
pub fn block(ink: Ink, id: &str, lang: &str, code: &str) -> El {
    let t = ink.t;
    let (line, side, room) = if ink.report { REPORT } else { CHAT };
    let (nowrap, copied) = (format!("{id}/nowrap"), format!("{id}/copied"));
    let wide = ink.flips.contains(&nowrap);
    let done = ink.flips.contains(&copied);
    let copies = |copied: &str| {
        let (whole, copied) = (code.to_string(), copied.to_string());
        move |s: &mut State, tx: &mut Tx| {
            tx.copy(whole.clone());
            s.screens.chat.copied(&copied, tx);
        }
    };
    let (glyph, says) = if done { (&icons::CHECK, "Copied") } else { (&icons::COPY, "Copy code") };
    let copy = plain_icon(t, &copied, glyph, says).on_press(copies(&copied));
    let wrap = plain_icon(t, &nowrap, &icons::WRAP_TEXT, if wide { "Wrap long lines" } else { "Don't wrap lines" });
    let lang = if lang.is_empty() { "text" } else { lang };
    let title = text(lang.to_string()).font(theme::xs()).color(ink.quiet).truncate().min_w(0.0).grow(1.0);
    let head = row()
        .w_full()
        .items_center()
        .gap(8.0)
        .pt(2.0)
        .pl(12.0)
        .pr(4.0)
        .child(title)
        .child(wrap.on_press(flips(nowrap.clone())))
        .child(copy);
    // On my own colour the words' own is the only one that reads.
    let spans = if ink.mine { Vec::new() } else { paint(t, lang, code) };
    let words = rich(code.to_string(), spans)
        .font(style().lh(line))
        .color(ink.text)
        .selectable(true)
        .selection_color(ink.select)
        .copy_breaks(1, 1);
    let body = row().w_full().px(side).py(room);
    let body = if wide {
        body.child(words.nowrap()).key(format!("{id}/lines")).scroll_x()
    } else {
        body.child(words.wrap_anywhere().grow(1.0).min_w(0.0))
    };
    let menu = std::rc::Rc::new(copies(&copied));
    col()
        .w_full()
        .radius(radius::MD)
        .fill(if ink.mine { ink.code } else { t.inset })
        .border(1.0, ink.hair)
        .clip_rounded(radius::MD)
        .on_secondary_press(move |s: &mut State, at: PointerPress, _: &mut Tx| {
            let copy = menu.clone();
            let items = move |_: &State| {
                let copy = copy.clone();
                vec![item("Copy code", move |s, tx| copy(s, tx)).icon(&icons::COPY).into()]
            };
            s.menu = Some(Menu::at(at, "Code", items));
        })
        .child(head)
        .child(body)
}
