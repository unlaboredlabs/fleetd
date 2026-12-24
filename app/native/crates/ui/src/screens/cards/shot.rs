//! The picture of the page a bot wants to click on: 140 points high while it is on its way, there or missing, so
//! nothing under it moves.

use link::model::Command;
use rune::{El, Pixels, SurfaceFit, col, el, row, text};

use super::Cards;
use super::frame::{Paper, tint};
use crate::theme::{self, radius};

const HIGH: f32 = 140.0;
/// The widest it is drawn, on a sharp screen.
const SIDE: u32 = 840;

/// Asked for; then the picture, or none that can be drawn.
#[derive(Clone, Default)]
pub enum Shot {
    #[default]
    Asked,
    Came(Option<Pixels>),
}

impl Cards {
    /// An image's bytes, for the card that asked for it.
    pub fn image(&mut self, attachment: &str, bytes: &[u8]) {
        if let Some(shot) = self.shots.get_mut().get_mut(attachment) {
            *shot = Shot::Came(drawn(bytes));
        }
    }
}

fn drawn(png: &[u8]) -> Option<Pixels> {
    let (w, h, rgba) = rune::image::png_rgba_bytes(png)?;
    let most = w.max(h);
    if most <= SIDE {
        return Some(Pixels::from_rgba(w, h, rgba));
    }
    let to = |side: u32| (u64::from(side) * u64::from(SIDE) / u64::from(most)).max(1) as u32;
    let small = rune::downsample_rgba(w, h, &rgba, to(w), to(h)).ok()?;
    Some(Pixels::from_rgba(to(w), to(h), small))
}

pub fn picture(p: &Paper, attachment: &str) -> El {
    let t = p.t;
    let mut shots = p.s.cards.shots.borrow_mut();
    let shot = shots.entry(attachment.into()).or_insert_with(|| {
        p.s.send(Command::Image {
            attachment: attachment.into(),
        });
        Shot::Asked
    });
    let room = |wide: f32| el().w(wide).max_w_full().h(HIGH).radius(radius::CARD);
    let picture = match shot {
        Shot::Came(Some(pixels)) => {
            let (w, h) = pixels.size();
            room((HIGH * w as f32 / h.max(1) as f32).min(420.0))
                .pixels_fit(pixels, SurfaceFit::Fit)
                .role("img")
                .label("What the page shows")
        }
        Shot::Came(None) => room(240.0).fill(tint(t)).child(
            row()
                .w_full()
                .h_full()
                .center()
                .child(text("Couldn’t load this.").font(theme::xs()).color(t.quiet)),
        ),
        Shot::Asked => room(240.0)
            .fill(tint(t))
            .role("img")
            .label("Loading the picture"),
    };
    col()
        .w_full()
        .gap(4.0)
        .child(picture)
        .child(text("What the page shows").font(theme::xs()).color(t.quiet))
}
