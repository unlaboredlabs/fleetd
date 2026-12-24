//! What a bot sends besides words: pictures, files and questions here, the rest in `screens::blocks`.

use link::model::{Block, File, Message, Part, Quote};
use rune::{El, Tx, col, el, row, text};

use super::prose::{self, Ink};
use super::{Look, picture};
use crate::State;
use crate::icons::{self, icon};
use crate::kit::{Button, Kind};
use crate::screens::blocks::cards::{self, card};
use crate::theme::{self, Theme, radius};

/// These use the conversation's whole width; a picture and a file are as wide as they are.
pub fn is_wide(b: &Block) -> bool {
    !matches!(b, Block::Image { .. } | Block::File { .. })
}

pub fn block(s: &State, b: &Block, part: &Part, id: &str, m: &Message, l: &Look) -> El {
    let t = l.t;
    let ink = Ink::page(t, &s.screens.chat.flips);
    if let Some(card) = cards::draw(s, b, id, t, l.wide, l.still) {
        return card;
    }
    match b {
        Block::Image { image, caption } => col()
            .gap(4.0)
            .child(picture::alone(s, image, l, (420.0, 320.0), radius::CARD))
            .children(caption_of(t, caption, "")),
        Block::File { file, caption } => col()
            .gap(4.0)
            .child(file_card(t, file, id))
            .children(caption_of(t, caption, &file.name)),
        Block::Ask { question, options, answered } => {
            let mut out = card(t).child(
                prose::blocks(ink, &format!("{id}.q"), &super::markdown::read(question), theme::md()),
            );
            if let Some(said) = answered {
                return out.child(text(said.clone()).font(theme::xs()).color(t.quiet).wrap());
            }
            if part.dismissed {
                return out.child(text("Dismissed").font(theme::xs()).color(t.quiet));
            }
            let own;
            let choices = if options.is_empty() {
                own = ["Approve".to_string(), "Deny".into()];
                &own[..]
            } else {
                &options[..]
            };
            let buttons = choices.iter().enumerate().map(|(i, words)| {
                let kind = if options.is_empty() && i == 0 {
                    Kind::Primary
                } else {
                    Kind::Secondary
                };
                let (said, about) = (words.clone(), m.id.clone());
                let quote = Quote {
                    id: m.id.clone(),
                    part: m.parts.iter().position(|p| std::ptr::eq(p, part)).unwrap_or(0) as u32,
                    text: question.clone(),
                    by: None,
                };
                Button::new(t, l.still, format!("{id}.{i}"), words.clone(), kind, {
                    move |s: &mut State, tx: &mut Tx| answer(s, &about, &quote, &said, tx)
                })
                .build()
                .max_w_full()
            });
            out = out.child(row().w_full().flex_wrap().gap(8.0).children(buttons));
            out
        }
        _ => el(),
    }
}

/// The question says its answer at once; the answer goes as a message of yours.
fn answer(s: &mut State, id: &str, quote: &Quote, said: &str, tx: &mut Tx) {
    if let Some(m) = s.messages.iter_mut().find(|m| m.id == id)
        && let Some(part) = m.parts.get_mut(quote.part as usize)
        && let Some(Block::Ask { answered, .. }) = &mut part.block
    {
        *answered = Some(said.to_string());
        s.screens.chat.redraw(m);
    }
    super::composer::go(s, said.to_string(), Some(quote.clone()), Vec::new(), tx);
}

fn caption_of(t: &Theme, words: &str, name: &str) -> Option<El> {
    (!words.is_empty() && words != name).then(|| {
        text(words.to_string())
            .font(theme::xs())
            .color(t.quiet)
            .wrap()
            .max_w(420.0)
            .selectable(true)
    })
}

/// "3 KB", "1.4 MB".
fn size(bytes: u64) -> String {
    match bytes {
        0..1000 => format!("{bytes} B"),
        1000..1_000_000 => format!("{} KB", (bytes + 500) / 1000),
        _ => format!("{:.1} MB", bytes as f64 / 1e6),
    }
}

fn file_card(t: &'static Theme, f: &File, id: &str) -> El {
    let end = f.name.rsplit_once('.').map_or("", |(_, e)| e).to_ascii_lowercase();
    let (kind, color) = match end.as_str() {
        "pdf" => ("PDF", t.danger),
        "doc" | "docx" | "md" | "txt" | "rtf" => ("Document", t.accent),
        "xls" | "xlsx" | "csv" => ("Spreadsheet", t.success),
        "ppt" | "pptx" => ("Slides", t.series_2),
        "zip" | "gz" | "tar" => ("Archive", t.quiet),
        _ => ("File", t.quiet),
    };
    let says = if f.bytes == 0 {
        kind.into()
    } else {
        format!("{kind} · {}", size(f.bytes))
    };
    row()
        .max_w(340.0)
        .padding(8.0)
        .gap(10.0)
        .items_center()
        .radius(radius::CARD)
        .border(1.0, t.hairline)
        .fill(t.raised)
        .role("group")
        .label(format!("{}, {says}", f.name))
        .child(
            row()
                .center()
                .size(40.0, 40.0)
                .radius(radius::MD)
                .fill(color.alpha(0.14))
                .child(icon(&icons::FILE, 20.0, color)),
        )
        .child(
            col()
                .min_w(0.0)
                .pr(8.0)
                .child(
                    text(f.name.clone())
                        .font(rune::TextStyle::new(13.0, 400.0).lh(18.0).mono())
                        .color(t.text)
                        .truncate(),
                )
                .child(text(says).font(theme::xs()).color(t.quiet).nowrap()),
        )
        .children(save(t, f, id, 28.0))
}

/// Saves the file where the person says; none for one the workspace doesn't have yet.
fn save(t: &'static Theme, f: &File, id: &str, size: f32) -> Option<El> {
    (!f.attachment.is_empty()).then(|| {
        let file = f.clone();
        row()
            .key(format!("save.{id}.{}", f.attachment))
            .center()
            .size(size, size)
            .radius(radius::XS)
            .hover_fill(t.row_on)
            .cursor(rune::Cursor::Pointer)
            .role("button")
            .label(format!("Save {}", f.name))
            .focusable(true)
            .on_press(move |s: &mut State, tx: &mut Tx| super::save(s, &file, tx))
            .child(icon(&icons::DOWNLOAD, (size / 2.0).max(12.0), t.quiet))
    })
}

/// A file beside words, small.
pub fn chip(t: &'static Theme, f: &File, id: &str) -> El {
    file_chip(t, &f.name, f.bytes).children(save(t, f, id, 18.0))
}

pub fn file_chip(t: &Theme, name: &str, bytes: u64) -> El {
    let el = row()
        .h(22.0)
        .max_w(280.0)
        .items_center()
        .gap(6.0)
        .pl(8.0)
        .pr(4.0)
        .radius(radius::XS)
        .border(1.0, t.hairline)
        .fill(t.raised)
        .child(
            text(name.to_string())
                .font(theme::xs().mono())
                .color(t.text)
                .truncate()
                .min_w(0.0),
        );
    el.children((bytes > 0).then(|| {
        text(size(bytes)).font(theme::xs()).color(t.quiet).nowrap()
    }))
}
