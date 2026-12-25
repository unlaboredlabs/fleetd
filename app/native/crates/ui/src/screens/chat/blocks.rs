//! What a bot sends besides words: pictures, files and questions here, the rest in `screens::blocks`.

use link::model::{Block, Message, Part, Quote};
use rune::{El, Tx, col, el, row, text};

use super::prose::{self, Ink};
use super::{Look, picture};
use crate::State;
use crate::kit::{Button, Kind, Selects};
use crate::screens::blocks::cards::{self, card};
use crate::screens::files;
use crate::screens::panel::simple;
use crate::theme::{self, Theme, radius};

/// These use the conversation's whole width; a picture and a file are as wide as they are.
pub fn is_wide(b: &Block) -> bool {
    !matches!(b, Block::Image { .. } | Block::File { .. })
}

/// `m` is the chat's message it stands in. One in an agent's report has none: a question there takes no answer.
pub fn block(s: &State, b: &Block, part: &Part, id: &str, m: Option<&Message>, l: &Look) -> El {
    let t = l.t;
    let ink = Ink::page(t, &s.screens.chat.flips);
    if let Some(card) = cards::draw(s, b, id, l) {
        return card;
    }
    match b {
        Block::Image { image, caption } => col()
            .gap(4.0)
            .child(picture::alone(s, image, l, (420.0, 320.0), radius::CARD))
            .children(caption_of(t, caption)),
        Block::File { file, caption } => col()
            .gap(4.0)
            .child(files::card(s, t, file, id, l.still))
            .children(files::own_caption(caption, &file.name).and_then(|c| caption_of(t, c))),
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
            let quote = m.map(|m| Quote {
                id: m.id.clone(),
                part: m.parts.iter().position(|p| std::ptr::eq(p, part)).unwrap_or(0) as u32,
                text: question.clone(),
                by: None,
            });
            let off = quote.as_ref().is_none_or(|q| simple::is_going(s, &q.id, q.part));
            let buttons = choices.iter().enumerate().map(|(i, words)| {
                let kind = if options.is_empty() && i == 0 {
                    Kind::Primary
                } else {
                    Kind::Secondary
                };
                let (said, quote) = (words.clone(), quote.clone());
                Button::new(t, l.still, format!("{id}.{i}"), words.clone(), kind, {
                    move |s: &mut State, tx: &mut Tx| {
                        if let Some(quote) = &quote {
                            answer(s, &quote.id, quote, &said, tx);
                        }
                    }
                })
                .disabled(off)
                .build()
                .max_w_full()
            });
            let away = s.open.clone().zip(quote.clone()).map(|(bot, of)| {
                Button::new(t, l.still, format!("{id}.off"), "Dismiss", Kind::Quiet, move |s: &mut State, _: &mut Tx| {
                    simple::dismiss(s, &bot, &of.id, of.part);
                })
                .disabled(off)
                .build()
            });
            out = out.child(row().w_full().flex_wrap().gap(8.0).children(buttons).children(away));
            out
        }
        _ => el(),
    }
}

/// The question says its answer at once; the answer goes as a message of yours.
pub(crate) fn answer(s: &mut State, id: &str, quote: &Quote, said: &str, tx: &mut Tx) {
    if let Some(m) = s.messages.iter_mut().find(|m| m.id == id)
        && let Some(part) = m.parts.get_mut(quote.part as usize)
        && let Some(Block::Ask { answered, .. }) = &mut part.block
    {
        *answered = Some(said.to_string());
        s.screens.chat.redraw(m);
    }
    super::composer::go(
        s,
        link::model::Say {
            text: said.to_string(),
            reply_to: Some(quote.clone()),
            ..Default::default()
        },
        tx,
    );
}

fn caption_of(t: &Theme, words: &str) -> Option<El> {
    (!words.is_empty()).then(|| {
        text(words.to_string())
            .font(theme::xs())
            .color(t.quiet)
            .wrap()
            .max_w(420.0)
            .selects(t)
    })
}

/// A file waiting to be sent.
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
        text(files::size(bytes)).font(theme::xs()).color(t.quiet).nowrap()
    }))
}
