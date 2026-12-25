//! A page's words, for picking and copying: each character with its place, in the order the file draws them.

use std::io::{self, Write};

use hayro::hayro_interpret::font::{Glyph, GlyphRun};
use hayro::hayro_interpret::hayro_cmap::BfString;
use hayro::hayro_interpret::util::TransformExt;
use hayro::hayro_interpret::{
    BlendMode, ClipPath, Context, Device, DrawMode, DrawProps, Image, ImageDrawProps,
    InterpreterCache, InterpreterSettings, SoftMask, interpret_page,
};
use hayro::hayro_syntax::page::Page;
use hayro::kurbo::{Affine, BezPath, Point, Rect, Vec2};

/// A glyph's em, and how far it goes over and under its line.
const EM: f64 = 1000.0;
const OVER: f64 = 0.8;
const UNDER: f64 = -0.2;
/// The most characters a page gives.
const MOST: usize = 200_000;

#[derive(Default)]
struct Words {
    all: Vec<(char, Rect)>,
    /// Where the last glyph ended, and an em along its line.
    end: Option<(Point, Vec2)>,
    /// Where the last run began: one that is filled and then outlined is there twice.
    began: Option<Point>,
}

pub(super) fn write<'a>(
    to: &mut impl Write,
    page: &'a Page<'a>,
    settings: &InterpreterSettings,
) -> io::Result<()> {
    let (w, h) = page.render_dimensions();
    let place =
        Affine::scale(1.0 / f64::from(w.max(1.0))) * page.initial_transform(true).to_kurbo();
    let seen = Rect::new(0.0, 0.0, 1.0, f64::from(h / w.max(1.0)));
    let cache = InterpreterCache::new();
    let mut words = Words::default();
    interpret_page(
        page,
        &mut Context::new(place, seen, &cache, page.xref(), settings.clone()),
        &mut words,
    );
    super::word(to, words.all.len() as u32)?;
    for (c, at) in &words.all {
        super::word(to, *c as u32)?;
        for n in [at.x0, at.y0, at.x1, at.y1] {
            to.write_all(&(n as f32).to_le_bytes())?;
        }
    }
    Ok(())
}

impl Words {
    /// What stands between the last glyph and one that begins at `at`.
    fn gap(&mut self, at: Point) {
        let Some((end, em)) = self.end else { return };
        let size = em.hypot().max(1e-9);
        let way = (at - end) / size;
        let along = way.dot(em / size);
        let aside = way.cross(em / size).abs();
        let between = if aside > 0.4 || along < -0.6 {
            '\n'
        } else if along > 2.0 {
            '\t'
        } else if along > 0.18 {
            ' '
        } else {
            return;
        };
        if self.all.last().is_some_and(|(c, _)| !c.is_whitespace()) {
            self.all.push((between, Rect::from_points(end, end)));
        } else if between == '\n'
            && let Some(last) = self.all.last_mut()
        {
            last.0 = '\n';
        }
    }

    fn put(&mut self, says: &str, place: Affine, advance: f64) {
        let count = says.chars().count().max(1) as f64;
        for (i, c) in says.chars().enumerate() {
            let part = |i: f64| advance * i / count;
            let of = Rect::new(part(i as f64), UNDER * EM, part(i as f64 + 1.0), OVER * EM);
            self.all.push((
                if c.is_whitespace() { ' ' } else { c },
                place.transform_rect_bbox(of),
            ));
        }
        let from = place * Point::ZERO;
        self.end = Some((
            place * Point::new(advance, 0.0),
            place * Point::new(EM, 0.0) - from,
        ));
    }
}

impl Device<'_> for Words {
    fn draw_glyph_run(&mut self, run: &GlyphRun<'_, '_>, props: DrawProps<'_>, how: &DrawMode) {
        let glyphs = run.glyphs();
        let place = |i: usize| props.transform * glyphs[i].transform();
        if glyphs.is_empty() {
            return;
        }
        let began = place(0) * Point::ZERO;
        if matches!(how, DrawMode::Stroke(_)) && self.began == Some(began) {
            return;
        }
        self.began = Some(began);
        for (i, glyph) in glyphs.iter().enumerate() {
            let place = place(i);
            if self.all.len() >= MOST || !place.is_finite() {
                return;
            }
            let (says, advance) = match &**glyph {
                Glyph::Outline(g) => (g.as_unicode(), g.advance_width()),
                Glyph::Type3(g) => (g.as_unicode(), None),
            };
            let says = match says {
                Some(BfString::Char(c)) => c.to_string(),
                Some(BfString::String(s)) => s,
                None => continue,
            };
            self.gap(place * Point::ZERO);
            self.put(&says, place, advance.map_or(EM / 2.0, f64::from));
        }
    }

    fn draw_path(&mut self, _: &BezPath, _: DrawProps<'_>, _: &DrawMode) {}
    fn push_clip_path(&mut self, _: &ClipPath) {}
    fn push_transparency_group(
        &mut self,
        _: f32,
        _: Option<SoftMask<'_>>,
        _: BlendMode,
        _: bool,
        _: bool,
    ) {
    }
    fn draw_image(&mut self, _: Image<'_, '_>, _: ImageDrawProps<'_>) {}
    fn pop_clip(&mut self) {}
    fn pop_transparency_group(&mut self) {}
}
