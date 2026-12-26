//! The bot every project wears: a soft body in its colour with two eyes, whose motion says what it is doing.
//!
//! A face lives here, not in the state: a view asks for one (`bot`, or `worn` where it has only the theme) and gets
//! an element whose drawing changes by itself. `tick` moves those that are on screen and awake, redraws one only once
//! its outline has moved far enough to see, and says when the next one will have, so between two such moments
//! nothing runs at all. In a list a face moves with its bot's news, then rests in that mood's pose; the resting ones take
//! turns: a blink or a glance, and a hop of one whose bot waits on someone.

mod rig;

use std::cell::RefCell;
use std::collections::BTreeMap;

use rune::{Color, Cx, El, LiveShape, Tx, canvas_live, el};

pub use rig::Mood;
use rig::{CROP, Random, Rig};

use crate::kit::cover;
use crate::theme::{self, Theme};

/// What a bot looks like, and who it is, so that it doesn't breathe in step with its neighbour.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct Look {
    pub id: String,
    /// The hub's name for its colour and its body; one this app doesn't know is grey, or a pebble.
    pub color: String,
    pub shape: String,
}

impl Look {
    pub fn new(id: &str, color: &str, shape: &str) -> Look {
        Look {
            id: id.into(),
            color: color.into(),
            shape: shape.into(),
        }
    }
}

/// The bodies, each one closed path of cubics in a 100 box, on the same seat round the same eyes.
const BODIES: [(&str, &str); 5] = [
    (
        "pebble",
        "50 22C66.2 22 79.6 33.2 83.2 50.6C85.9 63.6 84.2 75.6 72.4 81.4C66.2 84.4 58.6 85 50 85C41.4 85 33.8 84.4 27.6 81.4C15.8 75.6 14.1 63.6 16.8 50.6C20.4 33.2 33.8 22 50 22",
    ),
    (
        "ghost",
        "50 22C67 22 81 35 82 53C83 65 84 76 84 82C84.5 85.5 80 87 74 86.4C69 85.9 66 81 62 81C58 81 55 86.5 50 86.5C45 86.5 42 81 38 81C34 81 31 85.9 26 86.4C20 87 15.5 85.5 16 82C16 76 17 65 18 53C19 35 33 22 50 22",
    ),
    (
        "kitty",
        "50 26C56 26 60 25.5 63.5 24.5C66.5 20 69 13.5 73 13C76.5 12.5 77.5 16 77.8 20C78.2 25 78.3 28 79.5 33C84 45 85.5 64 80 74C75 83 63 85 50 85C37 85 25 83 20 74C14.5 64 16 45 20.5 33C21.7 28 21.8 25 22.2 20C22.5 16 23.5 12.5 27 13C31 13.5 33.5 20 36.5 24.5C40 25.5 44 26 50 26",
    ),
    (
        "bunny",
        "50 33C54 33 56.5 32.5 58.5 31.5C58 22 61 11 67.5 10.5C74 10 76.5 20 75.5 33C83.5 43 85.5 60 81.5 72C77.5 82 65 85 50 85C35 85 22.5 82 18.5 72C14.5 60 16.5 43 24.5 33C23.5 20 26 10 32.5 10.5C39 11 42 22 41.5 31.5C43.5 32.5 46 33 50 33",
    ),
    (
        "toast",
        "50 24C62 24 70 26 76 30C85 36 86 46 79 50C80.5 60 81 72 80.5 79C80.3 84 77 85 70 85C63 85 57 85 50 85C43 85 37 85 30 85C23 85 19.7 84 19.5 79C19 72 19.5 60 21 50C14 46 15 36 24 30C30 26 38 24 50 24",
    ),
];

pub const SHAPES: [&str; 5] = ["pebble", "ghost", "kitty", "bunny", "toast"];
/// In the order a picker shows them.
pub const COLORS: [&str; 11] = [
    "mono", "brown", "red", "orange", "amber", "green", "teal", "blue", "purple", "pink", "grey",
];

/// The colour a hub's name stands for: older names kept theirs under a new one.
pub fn color_named(name: &str) -> &'static str {
    let name = match name {
        "slate" => "grey",
        "lilac" => "purple",
        "coral" => "red",
        "sage" => "green",
        other => other,
    };
    COLORS
        .iter()
        .find(|c| **c == name)
        .copied()
        .unwrap_or("grey")
}

/// The colour of a bot's body, for a ground tinted with it.
pub fn body(color: &str, dark: bool) -> Color {
    paint(color, dark).0
}

/// A body's and its eyes' colours, and how strongly the eyes can glow.
fn paint(color: &str, dark: bool) -> (Color, Color, f64) {
    // Lightness, chroma, hue, and whether it is light enough to need dark eyes.
    let (l, c, h, inked) = match (color_named(color), dark) {
        ("mono", false) => (0.29, 0.01, 260.0, false),
        ("mono", true) => (0.95, 0.004, 250.0, true),
        ("brown", false) => (0.53, 0.08, 62.0, false),
        ("brown", true) => (0.58, 0.085, 62.0, false),
        ("red", false) => (0.6, 0.2, 25.0, false),
        ("red", true) => (0.63, 0.19, 25.0, false),
        ("orange", false) => (0.63, 0.17, 44.0, false),
        ("orange", true) => (0.64, 0.165, 45.0, false),
        ("amber", false) => (0.77, 0.15, 68.0, true),
        ("amber", true) => (0.77, 0.14, 68.0, true),
        ("green", false) => (0.71, 0.155, 150.0, true),
        ("green", true) => (0.72, 0.14, 151.0, true),
        ("teal", false) => (0.69, 0.105, 182.0, true),
        ("teal", true) => (0.71, 0.095, 180.0, true),
        ("blue", false) => (0.59, 0.19, 259.0, false),
        ("blue", true) => (0.625, 0.18, 259.0, false),
        ("purple", false) => (0.57, 0.215, 292.0, false),
        ("purple", true) => (0.615, 0.2, 292.0, false),
        ("pink", false) => (0.6, 0.21, 354.0, false),
        ("pink", true) => (0.645, 0.195, 354.0, false),
        (_, false) => (0.55, 0.008, 258.0, false),
        (_, true) => (0.6, 0.008, 258.0, false),
    };
    let body = rune::oklch(l, c, h);
    if inked {
        (body, rune::oklch(0.27, 0.04, h), 0.0)
    } else {
        (body, rune::oklch(0.99, 0.006, h), 0.4)
    }
}

/// A face `size` points square, which says what its bot is doing.
pub fn bot<S>(cx: &Cx<S>, look: &Look, mood: Mood, size: f32) -> El {
    worn(theme::of(cx), look, mood, size).a11y_hidden()
}

/// The same, for a closure that builds a row and has only the theme.
pub fn worn(t: &Theme, look: &Look, mood: Mood, size: f32) -> El {
    let key = (hash(&look.id), size.to_bits(), cover::is_front());
    let shape = STAGE.with_borrow_mut(|stage| stage.wear(key, look, mood, size, t.dark));
    let face = canvas_live(&shape)
        // Another bot's in its place is a new element: only that says anew that it is in sight.
        .key(format!("{key:?}"))
        .size(size, size)
        // Only the drawing changes: the view needn't run again, which while scrolling would be a second time a frame.
        .on_mount_any(move |tx| {
            STAGE.with_borrow_mut(|stage| stage.count(key, 1));
            tx.live_only();
        })
        .on_unmount_any(move |tx| {
            STAGE.with_borrow_mut(|stage| stage.count(key, -1));
            tx.live_only();
        })
        .on_visible_any(move |seen, tx| {
            if STAGE.with_borrow_mut(|stage| stage.see(key, seen)) {
                tx.wake_after_key(WAKE, std::time::Duration::ZERO);
            }
            tx.live_only();
        });
    el().size(size, size).child(face)
}

use crate::wake::FACES as WAKE;
/// The list's faces are drawn on one shared beat, so that several make one frame.
const BEAT: f64 = 1.0 / 12.0;
const FRAME: f64 = 1.0 / 60.0;
/// How far ahead `tick` looks for the next frame worth drawing.
const HORIZON: f64 = 1.0;
/// After a key press they hold still, so that nothing competes with typing.
const HOLD: f64 = 1.2;
const KEPT: usize = 256;

/// Whose, how large, and whether it stands over the page.
type Key = (u64, u32, bool);

struct Member {
    rig: Rig,
    shape: LiveShape,
    look: Look,
    dark: bool,
    size: f64,
    mounts: i32,
    seen: i32,
    /// When its clock last moved on; none while it is stopped.
    at: Option<f64>,
    drawn: Vec<f64>,
}

#[derive(Default)]
struct Stage {
    members: BTreeMap<Key, Member>,
    /// They settle, then stand still: reduced motion, or the window isn't in front.
    calm: bool,
    held_until: f64,
    turn: Option<Turn>,
}

struct Turn {
    random: Random,
    at: f64,
    last: Key,
}

thread_local! {
    static STAGE: RefCell<Stage> = RefCell::default();
}

/// The window's own view says whether faces may move at all.
pub fn settle(calm: bool) {
    STAGE.with_borrow_mut(|s| s.calm = calm);
}

/// A key was pressed at `now`.
pub fn hold(now: f64) {
    STAGE.with_borrow_mut(|s| s.held_until = now + HOLD);
}

/// Someone types.
pub(crate) fn held(now: f64) -> bool {
    STAGE.with_borrow(|s| now < s.held_until)
}

/// Moves the faces that are due, and asks to be called again when the next one is.
pub fn tick(now: f64, tx: &mut Tx) {
    if let Some(due) = STAGE.with_borrow_mut(|s| s.tick(now)) {
        crate::wake::beat(tx, WAKE, now, due);
    }
}

impl Stage {
    fn wear(&mut self, key: Key, look: &Look, mood: Mood, size: f32, dark: bool) -> LiveShape {
        let calm = self.calm;
        if self.members.len() > KEPT {
            self.members.retain(|k, m| m.mounts > 0 || *k == key);
        }
        let member = self.members.entry(key).or_insert_with(|| {
            let size = f64::from(size);
            Member {
                rig: Rig::new(mood, size, key.0 as u32),
                shape: LiveShape::default(),
                look: look.clone(),
                dark: !dark,
                size,
                mounts: 0,
                seen: 0,
                at: None,
                drawn: Vec::new(),
            }
        });
        if member.dark != dark || member.look != *look {
            member.dark = dark;
            member.look = look.clone();
            member.draw();
        }
        member.rig.turn(mood, calm);
        member.shape.clone()
    }

    fn count(&mut self, key: Key, by: i32) {
        if let Some(m) = self.members.get_mut(&key) {
            m.mounts += by;
            if m.mounts <= 0 {
                (m.seen, m.at) = (0, None);
            }
        }
    }

    /// Whether it is on show now and wasn't before.
    fn see(&mut self, key: Key, seen: bool) -> bool {
        let Some(m) = self.members.get_mut(&key) else {
            return false;
        };
        m.seen = (m.seen + if seen { 1 } else { -1 }).max(0);
        seen && m.seen == 1
    }

    fn tick(&mut self, now: f64) -> Option<f64> {
        let calm = self.calm;
        let under = cover::page();
        if now < self.held_until {
            self.members.values_mut().for_each(|m| m.at = None);
            return Some(self.held_until);
        }
        let turn = self.take_turn(now);
        let mut near = Vec::new();
        let mut drew = false;
        for (key, m) in &mut self.members {
            if m.seen == 0 || (under && !key.2) || !m.rig.awake(calm) {
                m.at = None;
                continue;
            }
            let dt = m.at.map_or(0.0, |at| (now - at).clamp(0.0, HORIZON + 0.25));
            m.at = Some(now);
            m.rig.advance(dt, calm);
            let far = m.moved(&m.rig);
            if far >= 1.0 {
                m.draw();
                drew = true;
            } else if far >= 0.45 {
                near.push(*key);
            }
        }
        if drew {
            for key in near {
                if let Some(m) = self.members.get_mut(&key) {
                    m.draw();
                }
            }
        }
        let next = self
            .members
            .values()
            .filter(|m| m.at.is_some())
            .filter_map(|m| m.due(now, calm))
            .fold(f64::INFINITY, f64::min);
        let next = next.min(turn.unwrap_or(f64::INFINITY));
        next.is_finite().then_some(next)
    }

    /// Gives one resting face its moment when it is time, and says when the next is.
    fn take_turn(&mut self, now: f64) -> Option<f64> {
        if self.calm {
            return None;
        }
        let turns = |m: &Member| m.seen > 0 && !m.rig.solo;
        let waiting: Vec<Key> = self
            .members
            .iter()
            .filter(|(k, m)| turns(m) && (k.2 || !cover::page()))
            .map(|(k, _)| *k)
            .collect();
        let first = *waiting.first()?;
        let turn = self.turn.get_or_insert(Turn {
            random: Random(first.0 as u32),
            at: now + 1.6,
            last: (0, 0, false),
        });
        if now >= turn.at {
            let mood = |k: &Key| self.members[k].rig.mood;
            // Never the same one twice running, but for a bot with news: an idle face alone on show has its moment
            // once, then rests.
            let others: Vec<Key> = waiting
                .iter()
                .filter(|k| **k != turn.last || mood(k) != Mood::Idle)
                .copied()
                .collect();
            if others.is_empty() {
                return None;
            }
            turn.at = now + 1.6 + turn.random.next() * 2.0;
            let key = others[(turn.random.next() * others.len() as f64) as usize % others.len()];
            // One that moves by itself just now lets its turn pass.
            if mood(&key) != Mood::Idle && self.members[&key].rig.awake(false) {
                return Some(turn.at);
            }
            turn.last = key;
            if let Some(m) = self.members.get_mut(&key) {
                turn.at += m.rig.moment();
            }
        }
        self.turn.as_ref().map(|t| t.at)
    }
}

impl Member {
    /// Points per unit of the 100 box.
    fn scale(&self) -> f64 {
        self.size / CROP[2]
    }

    /// The outline's place, in points, then its eyes' light.
    fn pose(&self, rig: &Rig) -> Vec<f64> {
        let (k, m) = (self.scale(), rig.body());
        let mut out = Vec::with_capacity(self.drawn.len());
        let mut eye = Vec::new();
        for side in [-1.0, 1.0] {
            rig.eye(side, &mut eye);
            eye.iter()
                .step_by(2)
                .for_each(|p| out.extend(place(m, *p, k)));
        }
        for p in [[50.0, 22.0], [14.5, 60.0], [85.5, 60.0], [50.0, 85.0]] {
            out.extend(place(m, p, k));
        }
        out.extend([rig.glow() * 0.4, rig.dim() * 0.14]);
        out
    }

    /// How far `rig` is from what is drawn, as a share of what is worth a frame.
    fn moved(&self, rig: &Rig) -> f64 {
        let now = self.pose(rig);
        if now.len() != self.drawn.len() {
            return f64::INFINITY;
        }
        // In points: about what today's app waits for at two pixels a point.
        let (far, fade) = if rig.solo {
            (0.125, 0.01)
        } else {
            (0.42, 0.04)
        };
        let light = now.len() - 2;
        now.iter()
            .zip(&self.drawn)
            .enumerate()
            .map(|(i, (a, b))| (a - b).abs() / if i < light { far } else { fade })
            .fold(0.0, f64::max)
    }

    /// When it will next have moved far enough, on the shared beat; none when it falls asleep first.
    fn due(&self, now: f64, calm: bool) -> Option<f64> {
        let beat = if self.rig.solo { FRAME } else { BEAT };
        let mut rig = self.rig.clone();
        let mut at = now;
        let mut next = ((now / beat).floor() + 1.0) * beat;
        while next - now <= HORIZON {
            rig.advance(next - at, calm);
            at = next;
            if self.moved(&rig) >= 1.0 {
                return Some(at);
            }
            if !rig.awake(calm) {
                return None;
            }
            next += beat;
        }
        Some(at)
    }

    fn draw(&mut self) {
        self.drawn = self.pose(&self.rig);
        let (k, m) = (self.scale(), self.rig.body());
        let (body, eyes, glow) = paint(&self.look.color, self.dark);
        let eye_color = eyes.alpha(1.0 - (0.14 * self.rig.dim()) as f32);
        let to = |p: [f64; 2]| place(m, p, k).map(|v| v as f32);
        let outline = outline(&self.look.shape, if self.size > 60.0 { 12 } else { 6 });
        let (rig, mut eye) = (&self.rig, Vec::new());
        self.shape.update(|mut shape| {
            shape = shape.fill(outline.into_iter().map(to).collect::<Vec<_>>(), body);
            for side in [-1.0, 1.0] {
                rig.eye(side, &mut eye);
                let points: Vec<[f32; 2]> = eye.iter().map(|p| to(*p)).collect();
                // The glow: the eye's own light, fading outwards.
                let light = (glow * rig.glow()) as f32;
                if light > 0.001 {
                    for step in 1..=4 {
                        let ring: Vec<_> = points.iter().chain(&points[..1]).copied().collect();
                        shape = shape.stroke(
                            ring,
                            step as f32 * 2.2 * k as f32,
                            eyes.alpha(light * 0.22),
                        );
                    }
                }
                shape = shape.fill(points, eye_color);
            }
            shape
        });
    }
}

fn place(m: [f64; 6], [x, y]: [f64; 2], k: f64) -> [f64; 2] {
    [
        k * (m[0] * x + m[2] * y + m[4] - CROP[0]),
        k * (m[1] * x + m[3] * y + m[5] - CROP[1]),
    ]
}

/// A body's outline, each of its cubics in `steps` lines.
fn outline(name: &str, steps: usize) -> Vec<[f64; 2]> {
    let d = BODIES.iter().find(|b| b.0 == name).unwrap_or(&BODIES[0]).1;
    let n: Vec<f64> = d.split(['C', ' ']).filter_map(|n| n.parse().ok()).collect();
    let p = |i: usize| [n[2 * i], n[2 * i + 1]];
    let mut out = Vec::with_capacity(n.len() / 6 * steps);
    for c in 0..(n.len() / 2 - 1) / 3 {
        let [a, b, c, d] = [p(3 * c), p(3 * c + 1), p(3 * c + 2), p(3 * c + 3)];
        for s in 0..steps {
            let t = s as f64 / steps as f64;
            let u = 1.0 - t;
            let at = |i: usize| {
                u * u * u * a[i]
                    + 3.0 * u * u * t * b[i]
                    + 3.0 * u * t * t * c[i]
                    + t * t * t * d[i]
            };
            out.push([at(0), at(1)]);
        }
    }
    out
}

/// FNV-1a.
pub(crate) fn hash(s: &str) -> u64 {
    s.bytes().fold(0xcbf2_9ce4_8422_2325, |h, b| {
        (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// How often a face starts a moment in a minute with `n` idle ones on show.
    fn moments(n: u64) -> usize {
        let mut stage = Stage::default();
        for id in 0..n {
            let key = (id, 24_f32.to_bits(), true);
            stage.wear(key, &Look::default(), Mood::Idle, 24.0, false);
            stage.see(key, true);
        }
        let mut last = None;
        (0..3600)
            .filter(|i| {
                stage.take_turn(f64::from(*i) * FRAME);
                let now = stage.turn.as_ref().map(|t| t.last);
                let new = now != last && now != Some((0, 0, false));
                last = now;
                new
            })
            .count()
    }

    #[test]
    fn another_bots_face_in_the_place_of_one_moves_too() {
        let view = |id: &String, cx: &mut Cx<String>| {
            rune::row().child(bot(cx, &Look::new(id, "", ""), Mood::Idle, 24.0))
        };
        let mut rt = rune::Runtime::new(
            "a".to_string(),
            view,
            (100.0, 100.0),
            rune::Env::new(false, 1.0),
        );
        let mut seen = |id: &str, at: f64| {
            rt.state = id.into();
            rt.invalidate();
            rt.frame(at);
            rt.frame(at + 0.5);
            let of = |id| {
                STAGE.with_borrow(|s| {
                    s.members
                        .get(&(hash(id), 24_f32.to_bits(), cover::is_front()))
                        .map_or(0, |m| m.seen)
                })
            };
            [of("a"), of("b")]
        };
        assert_eq!(seen("a", 0.0), [1, 0]);
        assert_eq!(seen("b", 1.0), [0, 1]);
    }

    #[test]
    fn idle_faces_take_turns_and_a_lone_one_rests_after_its_first() {
        assert_eq!(moments(1), 1);
        assert!((16..=38).contains(&moments(2)), "{}", moments(2));
    }
    /// The share of a minute, once their news is over, in which any of `n` bots waiting on someone moves.
    fn moving(n: u64) -> f64 {
        let mut stage = Stage::default();
        for id in 0..n {
            let key = (id, 24_f32.to_bits(), true);
            stage.wear(key, &Look::default(), Mood::Needs, 24.0, false);
            stage.see(key, true);
        }
        let moves = (0..4200).filter(|i| {
            stage.take_turn(f64::from(*i) * FRAME);
            let rigs = stage.members.values_mut().map(|m| &mut m.rig);
            let awake = rigs.fold(false, |awake, rig| {
                rig.advance(FRAME, false);
                awake | rig.awake(false)
            });
            awake && *i >= 600
        });
        moves.count() as f64 / 3600.0
    }

    #[test]
    fn bots_waiting_on_someone_hop_now_and_then() {
        for n in [1, 4, 40] {
            let share = moving(n);
            assert!((0.2..=0.6).contains(&share), "{n}: {share}");
        }
    }
}
