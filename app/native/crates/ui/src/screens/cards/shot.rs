//! The picture of the page a bot wants to click on: 140 points high while it is on its way, there or missing, so
//! nothing under it moves. A press on it opens it large, in the chat's viewer.

use link::model::{Command, Image};
use rune::{Cursor, El, SurfaceFit, Tx, col, el, row, text};

use super::frame::{Paper, tint};
use crate::State;
use crate::screens::chat::{offers, viewer};
use crate::theme::{self, radius};

const HIGH: f32 = 140.0;
const WIDE: f32 = 420.0;
const SHOWS: &str = "What the page shows";

pub fn picture(p: &Paper, attachment: &str) -> El {
    let t = p.t;
    let image = Image {
        attachment: attachment.into(),
        name: "page.jpg".into(),
        ..Image::default()
    };
    let room = |wide: f32| {
        el().key(p.key("shot"))
            .w(wide)
            .max_w_full()
            .h(HIGH)
            .radius(radius::CARD)
    };
    let picture = match p.s.screens.chat.pictures.get(attachment) {
        Some(Err(())) => room(240.0).fill(tint(t)).child(
            row()
                .w_full()
                .h_full()
                .center()
                .child(text("Couldn’t load this.").font(theme::xs()).color(t.quiet)),
        ),
        Some(Ok(pixels)) if pixels.is_ready() => {
            let [w, h] = pixels.size().unwrap_or([WIDE as u32, HIGH as u32]);
            let opens = image.clone();
            let el = room((HIGH * w as f32 / h.max(1) as f32).min(WIDE))
                .pixels_fit(pixels.pixels(), SurfaceFit::Fit)
                .cursor(Cursor::ZoomIn)
                .role("button")
                .label(format!("Open {SHOWS}"))
                .focusable(true)
                .on_press(move |s: &mut State, _: &mut Tx| viewer::alone(s, &opens, SHOWS));
            match &p.s.open {
                Some(bot) => offers(p.s, el, t, bot, &image),
                None => el,
            }
        }
        _ => {
            let id = attachment.to_string();
            room(240.0)
                .fill(tint(t))
                .role("img")
                .label("Loading the picture")
                .on_visible(move |s: &mut State, seen: bool, _: &mut Tx| {
                    if seen && s.screens.chat.pictures.lacks(&id) {
                        let attachment = id.clone();
                        s.send(Command::Image { attachment });
                    }
                })
        }
    };
    col()
        .w_full()
        .gap(6.0)
        .child(picture)
        .child(text(SHOWS).font(theme::xs()).color(t.quiet))
}
