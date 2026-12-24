//! The picture of the page a bot wants to click on: 140 points high while it is on its way, there or missing, so
//! nothing under it moves.

use std::sync::Arc;

use link::model::Command;
use rune::{El, ImageCache, Pixels, SurfaceFit, col, el, row, text};

use super::Cards;
use super::frame::{Paper, tint};
use crate::theme::{self, radius};

const HIGH: f32 = 140.0;
const WIDE: f32 = 420.0;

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

/// The workspace sends a page as a JPEG or as it was taken, at most 720 pixels a side: small enough to be read here.
fn drawn(bytes: &[u8]) -> Option<Pixels> {
    let image = ImageCache::new(Arc::new(|| {})).load_scaled(bytes, WIDE, 2.0);
    image.wait().ok()?;
    Some(image.pixels().clone())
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
            room((HIGH * w as f32 / h.max(1) as f32).min(WIDE))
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
        .gap(6.0)
        .child(picture)
        .child(text("What the page shows").font(theme::xs()).color(t.quiet))
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_page_sent_as_a_jpeg_is_drawn() {
        let page = super::drawn(include_bytes!("../../../tests/page.jpg")).unwrap();
        assert_eq!(page.size(), (840, 525));
        assert!(super::drawn(b"no picture").is_none());
    }
}
