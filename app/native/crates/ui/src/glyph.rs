//! The small 3×3 mark that says how work goes. Working and thinking step on one shared beat, and all marks of a kind
//! share one drawing, so ten agents at work cost what one does. A port of today's app's `shared/glyph.ts`.

use std::cell::RefCell;
use std::collections::BTreeMap;

use rune::{Color, El, LiveShape, Shape, Tx, canvas, canvas_live};

use crate::kit::cover;
use crate::theme::Theme;
use crate::wake::GLYPHS;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Glyph {
    Working,
    Thinking,
    Waiting,
    Queued,
    Paused,
    Done,
    Failed,
    /// The agents pill's marks: a light that sweeps across, and two bars with a row that dips.
    AtWork,
    OnYou,
    /// Live screens, five cells wide: a frame with a light that crosses its picture.
    Screen,
}

impl Glyph {
    fn cols(self) -> usize {
        if self == Glyph::Screen { 5 } else { 3 }
    }
}

const BEAT: f64 = 0.12;

/// Working, by phase then cell: the beats of 24 a cell is lit on.
#[rustfmt::skip]
const GRAIN: [[&[u8; 24]; 9]; 4] = [
    [b".##....####..##......##.", b"....####..########....##", b"...##...................", b"..##............##......", b".##......##..####....##.", b"..##..........##..##....", b"#..........######......#", b"......##............##..", b".....########....####..."],
    [b".####..##......##..##...", b"##..########....##....##", b".....................##.", b"..........##........##..", b"...##..####....##..##...", b"........##..##......##..", b".....######......##.....", b"##............##........", b"#######....####........#"],
    [b".##......##..##....####.", b"######....##....####..##", b"...............##.......", b"....##........##........", b".####....##..##......##.", b"..##..##......##........", b"#####......##..........#", b"........##........##....", b"#....####........#######"],
    [b"...##..##....####..##...", b"....##....####..########", b".........##.............", b"........##............##", b"...##..##......##..####.", b"##......##..........##..", b".....##..........######.", b"..##........##..........", b"###........########....#"],
];
/// Thinking's way round.
const RING: [usize; 8] = [0, 1, 2, 5, 8, 7, 6, 3];

/// How strongly a cell shows on `beat`; no beat: held still.
fn level(glyph: Glyph, phase: usize, cell: usize, beat: Option<u64>) -> f32 {
    let shape = |lit: &[usize]| f32::from(u8::from(lit.contains(&cell)));
    let paused = [0, 3, 6, 2, 5, 8];
    let at = |ahead: usize, of: usize| beat.map(|b| (b as usize + ahead * phase) % of);
    match glyph {
        Glyph::Working => match at(0, 24) {
            Some(b) if GRAIN[phase][cell][b] == b'#' => 1.0,
            None if cell % 2 == 1 => 1.0,
            _ => 0.3,
        },
        Glyph::Thinking => match at(2, 8) {
            _ if cell == 4 => 0.0,
            Some(b) if RING[b] == cell => 1.0,
            Some(b) if RING[(b + 7) % 8] == cell => 0.45,
            None if cell < 3 => 1.0,
            _ => 0.18,
        },
        Glyph::AtWork => {
            let diagonal = cell % 3 + 2 - cell / 3;
            match at(7, 24) {
                Some(b) if b % 6 == diagonal || b % 6 == (diagonal + 1) % 6 => 1.0,
                None if cell % 2 == 1 => 1.0,
                _ => 0.3,
            }
        }
        Glyph::OnYou if paused.contains(&cell) => {
            if at(7, 24) == Some(cell / 3) {
                0.3
            } else {
                1.0
            }
        }
        Glyph::OnYou => 0.0,
        Glyph::Screen => match cell {
            6..=8 => f32::from(u8::from(at(0, 12).map_or(1, |b| b / 2) == cell - 6)),
            _ => 0.59,
        },
        Glyph::Waiting => 1.0,
        Glyph::Queued => shape(&RING),
        Glyph::Paused => shape(&paused),
        Glyph::Done => shape(&[6, 7, 8]),
        Glyph::Failed => shape(&[0, 2, 4, 6, 8]),
    }
}

fn drawn(
    mut shape: Shape,
    (glyph, phase, cell): (Glyph, usize, f32),
    color: Color,
    beat: Option<u64>,
) -> Shape {
    let cols = glyph.cols();
    for i in 0..3 * cols {
        let a = level(glyph, phase, i, beat);
        if a > 0.0 {
            let step = cell + 1.0;
            let at = [
                (i % cols) as f32 * step,
                (i / cols) as f32 * step,
                cell,
                cell,
            ];
            shape = shape.rect(at, color.alpha(color.a * a));
        }
    }
    shape
}

/// A mark, `cell` points a cell (3, or 2 for the small one); `seed` says where its loop starts.
pub fn glyph(t: &Theme, glyph: Glyph, seed: &str, cell: f32) -> El {
    let color = match glyph {
        Glyph::Working | Glyph::Thinking | Glyph::Done | Glyph::AtWork => t.success,
        Glyph::Waiting | Glyph::OnYou => t.warning,
        Glyph::Queued => t.faint,
        Glyph::Paused => t.quiet,
        Glyph::Screen => t.text,
        Glyph::Failed => t.danger,
    };
    glyph_in(color, glyph, seed, cell)
}

/// The same in a colour of its own.
pub fn glyph_in(color: Color, glyph: Glyph, seed: &str, cell: f32) -> El {
    let side = 3.0 * cell + 2.0;
    let wide = glyph.cols() as f32 * (cell + 1.0) - 1.0;
    let phase = seed.bytes().fold(7, |h, b| (h * 31 + usize::from(b)) % 997) % 4;
    if !matches!(
        glyph,
        Glyph::Working | Glyph::Thinking | Glyph::AtWork | Glyph::OnYou | Glyph::Screen
    ) {
        return canvas(drawn(Shape::new(), (glyph, phase, cell), color, None))
            .size(wide, side)
            .a11y_hidden();
    }
    let hue = [color.r, color.g, color.b, color.a].map(f32::to_bits);
    let key = (glyph, phase, cell.to_bits(), hue, cover::is_front());
    let shape = STAGE.with_borrow_mut(|s| {
        let beat = (!s.calm).then_some(s.beat);
        s.marks
            .entry(key)
            .or_insert_with(|| Mark {
                shape: LiveShape::new(drawn(Shape::new(), (glyph, phase, cell), color, beat)),
                color,
                seen: 0,
            })
            .shape
            .clone()
    });
    canvas_live(&shape)
        .size(wide, side)
        .a11y_hidden()
        .on_visible_any(move |seen, tx| {
            STAGE.with_borrow_mut(|s| {
                if let Some(m) = s.marks.get_mut(&key) {
                    m.seen = (m.seen + if seen { 1 } else { -1 }).max(0);
                }
            });
            if seen {
                tx.wake_after_key(GLYPHS, std::time::Duration::ZERO);
            }
            tx.live_only();
        })
}

struct Mark {
    shape: LiveShape,
    color: Color,
    seen: i32,
}

#[derive(Default)]
struct Stage {
    marks: BTreeMap<(Glyph, usize, u32, [u32; 4], bool), Mark>,
    beat: u64,
    calm: bool,
}

thread_local! {
    static STAGE: RefCell<Stage> = RefCell::default();
}

pub fn settle(calm: bool) {
    STAGE.with_borrow_mut(|s| {
        if s.calm != calm {
            s.calm = calm;
            s.draw();
        }
    });
}

pub fn tick(now: f64, tx: &mut Tx) {
    STAGE.with_borrow_mut(|s| {
        let under = cover::page();
        if s.calm || s.marks.iter().all(|(k, m)| m.seen == 0 || (under && !k.4)) {
            return;
        }
        let beat = (now / BEAT + 0.01) as u64;
        if beat != s.beat {
            s.beat = beat;
            s.draw();
        }
        crate::wake::beat(tx, GLYPHS, now, (beat + 1) as f64 * BEAT);
    });
}

impl Stage {
    fn draw(&mut self) {
        let beat = (!self.calm).then_some(self.beat);
        for ((glyph, phase, cell, ..), m) in &self.marks {
            let what = (*glyph, *phase, f32::from_bits(*cell));
            m.shape.update(|shape| drawn(shape, what, m.color, beat));
        }
    }
}
