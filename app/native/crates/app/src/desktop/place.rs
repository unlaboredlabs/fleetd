//! Where the window was, for the next start: its last ordinary place, and whether it was maximized or full screen.
//! On Wayland a program never learns where its window is, so there only its size counts.

use std::path::{Path, PathBuf};

use rune::{App, WindowGeometry, WindowPlacement};
use ui::State;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Place {
    at: (i32, i32),
    size: (u32, u32),
    scale: f64,
    maximized: bool,
    full_screen: bool,
}

fn file(dir: &Path) -> PathBuf {
    dir.join("window")
}

pub fn read(dir: &Path) -> Option<Place> {
    parse(&std::fs::read_to_string(file(dir)).ok()?)
}

pub fn save(dir: &Path, place: &Place) {
    crate::crash::save(file(dir), Some(write(place).into_bytes()));
}

/// Opens the window where it was, or in the middle. Rune moves one back that no screen shows any more.
pub fn open(app: App<State>, was: Option<Place>) -> App<State> {
    let Some(was) = was else {
        return app.centered();
    };
    app.window_placement(WindowPlacement {
        position: was.at,
        content_position: was.at,
        content_size: was.size,
        scale: was.scale,
        maximized: was.maximized,
        full_screen: was.full_screen,
        ..WindowPlacement::default()
    })
}

impl Place {
    /// The size it needs to be `width` points wide, where it is narrower than that.
    pub fn narrower(&self, width: f32) -> Option<(f32, f32)> {
        let points = |side: u32| (f64::from(side) / self.scale) as f32;
        let ordinary = self.scale > 0.0 && !self.maximized && !self.full_screen;
        (ordinary && points(self.size.0) < width).then(|| (width, points(self.size.1)))
    }

    /// The window as it is now; a maximized or minimized one keeps the ordinary place from before.
    pub fn moved(&mut self, now: &WindowPlacement) {
        if now.minimized {
            return;
        }
        self.maximized = now.maximized;
        self.full_screen = now.full_screen;
        if let Some((at, size)) = now.restore {
            (self.at, self.size, self.scale) = (at, size, now.scale);
        } else if !now.maximized && !now.full_screen && now.content_size.0 > 0 {
            (self.at, self.size, self.scale) = (now.position, now.content_size, now.scale);
        }
    }

    pub fn resized(&mut self, now: &WindowGeometry) {
        self.moved(&WindowPlacement {
            content_size: now.physical_size,
            scale: now.scale_factor,
            maximized: now.maximized,
            full_screen: now.full_screen,
            ..WindowPlacement::default()
        });
    }
}

fn write(p: &Place) -> String {
    format!(
        "{} {} {} {} {} {} {}\n",
        p.at.0,
        p.at.1,
        p.size.0,
        p.size.1,
        p.scale,
        u8::from(p.maximized),
        u8::from(p.full_screen)
    )
}

fn parse(text: &str) -> Option<Place> {
    let mut words = text.split_whitespace();
    let mut next = || words.next();
    let place = Place {
        at: (next()?.parse().ok()?, next()?.parse().ok()?),
        size: (next()?.parse().ok()?, next()?.parse().ok()?),
        scale: next()?.parse().ok()?,
        maximized: next()? == "1",
        full_screen: next()? == "1",
    };
    let fits = |side: u32| (1..=30_000).contains(&side);
    (fits(place.size.0) && fits(place.size.1) && (0.5..=8.0).contains(&place.scale))
        .then_some(place)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_maximized_window_goes_back_to_its_ordinary_place() {
        let mut place = Place::default();
        let ordinary = WindowPlacement {
            position: (-1200, 40),
            content_size: (1180, 780),
            scale: 1.25,
            ..WindowPlacement::default()
        };
        place.moved(&ordinary);
        place.moved(&WindowPlacement {
            position: (0, 0),
            content_size: (2560, 1400),
            maximized: true,
            ..ordinary
        });
        place.moved(&WindowPlacement {
            minimized: true,
            ..WindowPlacement::default()
        });
        let back = parse(&write(&place)).unwrap();
        assert_eq!(back, place);
        assert_eq!((back.at, back.size), ((-1200, 40), (1180, 780)));
        assert!(back.maximized && !back.full_screen);
        assert_eq!(back.narrower(1350.0), None, "nothing to widen");
        place.moved(&ordinary);
        assert_eq!(place.narrower(944.0), None);
        assert_eq!(place.narrower(1350.0), Some((1350.0, 624.0)));
    }

    #[test]
    fn a_broken_file_opens_in_the_middle() {
        for text in [
            "",
            "1 2 3",
            "0 0 0 0 1 0 0",
            "0 0 900 600 NaN 0 0",
            "a b c d e f g",
        ] {
            assert_eq!(parse(text), None, "{text}");
        }
    }
}
