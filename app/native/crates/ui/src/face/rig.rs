//! One bot's face as numbers: a pose of eleven channels, each a spring chasing its mood's pose and that mood's loops,
//! stepped at 120 Hz. A port of today's app's `shared/bot.ts` (its comments say why each number is what it is), so
//! both apps and the phone draw and move a bot alike.

use std::f64::consts::{PI, TAU};

/// What a bot shows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Mood {
    #[default]
    Idle,
    Thinking,
    Working,
    Needs,
    Done,
    Error,
    Asleep,
    Waking,
}

const UP: usize = 0;
const SLOPE: usize = 1;
const LOW: usize = 2;
const EYES: usize = 3;
const GX: usize = 4;
const GY: usize = 5;
const SQUASH: usize = 6;
const LIFT: usize = 7;
const LEAN: usize = 8;
const GLOW: usize = 9;
const DIM: usize = 10;
type Channels = [f64; 11];

const BREATH: usize = 0;
const SCAN: usize = 1;
const PONDER: usize = 2;
const PERK: usize = 3;
const SWAY: usize = 4;
const SIGH: usize = 5;
const GLANCE: usize = 6;
type Loops = [f64; 7];

/// Each channel's stiffness and damping.
const SPRINGS: [(f64, f64); 11] = [
    (220.0, 24.0),
    (220.0, 24.0),
    (220.0, 24.0),
    (220.0, 24.0),
    (260.0, 25.0),
    (260.0, 25.0),
    (140.0, 15.0),
    (140.0, 15.0),
    (140.0, 15.0),
    (50.0, 13.0),
    (50.0, 13.0),
];
const AMP: (f64, f64) = (40.0, 12.6);
const CLOSE: (f64, f64) = (1500.0, 66.0);
const OPEN: (f64, f64) = (560.0, 40.0);
const OPEN_SLOW: (f64, f64) = (170.0, 24.0);
const CALM: (f64, f64) = (500.0, 44.7);
const STEP: f64 = 1.0 / 120.0;

/// From this size on a bot blinks and glances by itself; smaller ones, in a list, take turns.
pub const LARGE: f64 = 80.0;
const SMALL: f64 = 44.0;

/// How long one in a list moves with its bot's news, and what it takes to come to rest after it.
const NEWS: f64 = 8.0;
const REST: f64 = 1.5;

/// One turn of what a mood does over and over: from which second of its loops, and for how long.
fn once(mood: Mood) -> (f64, f64) {
    match mood {
        // One hop: the crouch before it, and the landing.
        Mood::Needs => (2.9, 1.95),
        Mood::Working => (0.0, 4.4),
        Mood::Thinking => (0.0, 3.8),
        Mood::Done => (0.0, 5.0),
        // The sigh.
        Mood::Error => (3.0, 3.0),
        Mood::Idle | Mood::Asleep | Mood::Waking => (0.0, 4.4),
    }
}

/// The part of the 100 box a face shows.
pub const CROP: [f64; 3] = [10.0, 14.6, 80.0];

struct Pose {
    pose: Channels,
    loops: Loops,
    /// Seconds between its own blinks, least and most.
    blink: Option<(f64, f64)>,
    twice: f64,
    slow: bool,
    kick: Channels,
}

fn set<const N: usize>(mut base: [f64; N], values: &[(usize, f64)]) -> [f64; N] {
    for &(i, v) in values {
        base[i] = v;
    }
    base
}

fn pose_of(mood: Mood) -> Pose {
    let rest = set([0.0; 11], &[(EYES, 1.0)]);
    let make = |pose: &[(usize, f64)],
                loops: &[(usize, f64)],
                blink,
                twice,
                slow,
                kick: &[(usize, f64)]| Pose {
        pose: set(rest, pose),
        loops: set([0.0; 7], loops),
        blink,
        twice,
        slow,
        kick: set([0.0; 11], kick),
    };
    match mood {
        Mood::Idle => make(
            &[],
            &[(BREATH, 1.0), (GLANCE, 1.0)],
            Some((2.0, 4.6)),
            0.2,
            false,
            &[],
        ),
        Mood::Thinking => make(
            &[(GX, -0.62), (GY, -0.74), (LEAN, -2.4), (EYES, 0.97)],
            &[(BREATH, 0.7), (PONDER, 1.0)],
            Some((2.4, 4.8)),
            0.1,
            false,
            &[(LIFT, 7.0)],
        ),
        Mood::Working => make(
            &[(GY, 0.6), (UP, 0.1), (SQUASH, 0.018)],
            &[(BREATH, 0.45), (SCAN, 1.0)],
            Some((3.4, 6.0)),
            0.0,
            false,
            &[(SQUASH, 0.28)],
        ),
        Mood::Needs => make(
            &[
                (LIFT, 3.0),
                (SQUASH, -0.042),
                (EYES, 1.14),
                (GY, -0.16),
                (GLOW, 1.0),
                (LEAN, 3.2),
            ],
            &[(BREATH, 0.5), (PERK, 1.0)],
            Some((2.0, 3.8)),
            0.45,
            false,
            &[(LIFT, 24.0), (SQUASH, -0.5)],
        ),
        Mood::Done => make(
            &[(LOW, 0.68), (UP, 0.04), (SQUASH, 0.03), (LIFT, -0.6)],
            &[(BREATH, 1.35), (SWAY, 1.0)],
            None,
            0.0,
            false,
            &[(SQUASH, 0.6)],
        ),
        Mood::Error => make(
            &[
                (UP, 0.42),
                (SLOPE, 0.6),
                (GY, 0.72),
                (GX, 0.16),
                (SQUASH, 0.065),
                (LIFT, -2.8),
                (LEAN, -3.8),
                (DIM, 1.0),
                (EYES, 0.96),
            ],
            &[(SIGH, 1.0)],
            Some((4.0, 7.0)),
            0.0,
            true,
            &[(LIFT, -9.0), (SQUASH, 0.35)],
        ),
        Mood::Asleep => make(
            &[
                (UP, 0.97),
                (GY, 0.3),
                (SQUASH, 0.045),
                (LIFT, -1.4),
                (LEAN, -1.2),
                (DIM, 0.3),
            ],
            &[(BREATH, 1.7)],
            None,
            0.0,
            true,
            &[],
        ),
        Mood::Waking => make(
            &[
                (UP, 0.5),
                (GY, 0.12),
                (SQUASH, 0.02),
                (LIFT, -0.5),
                (DIM, 0.12),
            ],
            &[(BREATH, 1.2), (GLANCE, 0.7)],
            Some((1.1, 2.4)),
            0.6,
            true,
            &[(LIFT, 5.0), (SQUASH, -0.2)],
        ),
    }
}

fn bump(p: f64, a: f64, b: f64) -> f64 {
    if p < a || p > b {
        0.0
    } else {
        (PI * (p - a) / (b - a)).sin().powi(2)
    }
}

/// Adds each loop, at its share in `a`, to `o` at `t`; `body` scales what the body does.
fn add_loops(t: f64, a: &Loops, o: &mut Channels, body: f64) {
    if a[BREATH] != 0.0 {
        let br = a[BREATH];
        let s = (TAU * t / 4.4).sin() + 0.22 * (TAU * t / 1.7 + 1.3).sin();
        o[SQUASH] -= 0.02 * br * body * s;
        o[LIFT] += 0.63 * br * body * s;
        o[GY] -= 0.045 * br * s;
    }
    if a[SCAN] != 0.0 {
        let sc = a[SCAN];
        let side = (3.0 * (TAU * t / 4.4).sin()).clamp(-1.0, 1.0);
        let swing = 1.0 - side * side;
        o[LEAN] += 4.5 * sc * body * side;
        o[GX] += 0.4 * sc * side;
        o[LIFT] += 1.2 * sc * body * swing;
        o[SQUASH] -= 0.02 * sc * body * swing;
    }
    if a[PONDER] != 0.0 {
        let pd = a[PONDER];
        let w = TAU * t / 3.8;
        o[GX] += 0.26 * pd * w.sin();
        o[GY] += 0.15 * pd * w.cos();
        o[LEAN] += 2.7 * pd * body * (TAU * t / 5.6).sin();
    }
    if a[PERK] != 0.0 {
        let pk = a[PERK];
        let p = (t / 3.2).fract();
        let crouch = bump(p, 0.0, 0.13);
        let air = if p > 0.13 && p < 0.37 {
            (PI * (p - 0.13) / 0.24).sin()
        } else {
            0.0
        };
        let land = bump(p, 0.36, 0.5);
        o[LIFT] += pk * body * (7.0 * air - crouch);
        o[SQUASH] += pk * body * (0.08 * crouch - 0.035 * air + 0.07 * land);
        o[EYES] += 0.06 * pk * air;
        o[LEAN] += 1.65 * pk * body * (TAU * t / 6.4).sin();
    }
    if a[SWAY] != 0.0 {
        let sw = a[SWAY];
        o[LEAN] += 2.7 * sw * body * (TAU * t / 5.0).sin();
        o[GX] += 0.14 * sw * (TAU * t / 5.0 - 0.6).sin();
    }
    if a[SIGH] != 0.0 {
        let sg = a[SIGH];
        let s = (TAU * t / 6.0).sin();
        let q = bump((t / 6.0).fract(), 0.55, 0.95);
        o[SQUASH] += sg * body * (0.015 * s + 0.048 * q);
        o[LIFT] -= sg * body * (0.53 * s + 1.35 * q);
        o[GY] += 0.1 * sg * q;
        o[UP] += 0.07 * sg * q;
    }
}

/// A seeded random in 0..1 (mulberry32).
#[derive(Clone, Copy, Debug)]
pub struct Random(pub u32);

impl Random {
    pub fn next(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x6d2b_79f5);
        let mut t = (self.0 ^ (self.0 >> 15)).wrapping_mul(1 | self.0);
        t = t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t)) ^ t;
        f64::from(t ^ (t >> 14)) / 4_294_967_296.0
    }
}

/// A bot's whole moving state.
#[derive(Clone, Debug)]
pub struct Rig {
    pub mood: Mood,
    /// It blinks and glances by itself even when idle.
    pub solo: bool,
    /// Its own clock: it never restarts, and stands still while the bot sleeps.
    pub t: f64,
    acc: f64,
    phase: f64,
    random: Random,
    x: Channels,
    v: Channels,
    amp: Loops,
    amp_v: Loops,
    lid: f64,
    lid_v: f64,
    blinks: [Option<(f64, f64)>; 3],
    next_blink: f64,
    glance: [f64; 2],
    glance_end: f64,
    next_glance: f64,
    awake: f64,
    /// Until when it does what its mood does. Then it keeps the pose, which says the mood by itself.
    stirs: f64,
    since: f64,
    eye_k: f64,
    gap_k: f64,
    body: f64,
    min_t: f64,
    glows: bool,
    points: usize,
}

impl Rig {
    /// A face whose box is `size` points, settled in `mood`.
    pub fn new(mood: Mood, size: f64, seed: u32) -> Rig {
        // Its body fills 80 of its 100: it is drawn as a larger one would be.
        let drawn = size * 100.0 / CROP[2];
        let o = ((SMALL - drawn) / 24.0).clamp(0.0, 1.0);
        let mut rig = Rig {
            mood,
            solo: size >= LARGE,
            t: 0.0,
            acc: 0.0,
            phase: 0.0,
            random: Random(seed),
            x: [0.0; 11],
            v: [0.0; 11],
            amp: pose_of(mood).loops,
            amp_v: [0.0; 7],
            lid: 0.0,
            lid_v: 0.0,
            blinks: [None; 3],
            next_blink: 0.0,
            glance: [0.0; 2],
            glance_end: -1.0,
            next_glance: 0.0,
            awake: -1.0,
            stirs: -1.0,
            since: -1.0,
            eye_k: 1.0 + 0.2 * o,
            gap_k: 1.0 + 0.05 * o,
            body: 1.0 - 0.2 * o,
            min_t: (100.0 / drawn * 1.05).max(1.9),
            glows: drawn >= SMALL,
            points: if drawn >= SMALL { 22 } else { 14 },
        };
        rig.phase = rig.random.next() * 20.0;
        rig.next_blink = 1.0 + rig.random.next() * 2.0;
        rig.next_glance = 2.5 + rig.random.next() * 3.0;
        rig.x = rig.target(&pose_of(mood), false);
        if mood != Mood::Idle {
            rig.stir(NEWS);
        }
        rig
    }

    fn target(&self, m: &Pose, calm: bool) -> Channels {
        let mut o = m.pose;
        if calm {
            return o;
        }
        add_loops(self.t + self.phase, &self.amp, &mut o, self.body);
        // Done's one small jump as it arrives.
        let d = self.t - self.since - 0.16;
        if self.mood == Mood::Done && self.since >= 0.0 && d > 0.0 && d < 0.56 {
            let arc = (PI * d / 0.56).sin();
            o[LIFT] += 9.0 * self.body * arc;
            o[SQUASH] -= 0.06 * self.body * arc;
        }
        o[GX] += self.glance[0] * self.amp[GLANCE];
        o[GY] += self.glance[1] * self.amp[GLANCE];
        o
    }

    fn blink(&mut self, at: f64) {
        if let Some(slot) = self.blinks.iter_mut().find(|b| b.is_none()) {
            *slot = Some((at, at + 0.075));
        }
    }

    /// It moves now, or is about to.
    pub fn awake(&self, calm: bool) -> bool {
        self.t < self.awake || (!calm && self.solo)
    }

    fn stir(&mut self, seconds: f64) {
        self.stirs = self.t + seconds;
        self.awake = self.stirs + REST;
    }

    /// A large one always does, an idle one whenever it is awake.
    fn stirring(&self) -> bool {
        self.solo || self.mood == Mood::Idle || self.t < self.stirs
    }

    /// Only the targets change, and the body takes a nudge.
    pub fn turn(&mut self, mood: Mood, calm: bool) {
        if mood == self.mood {
            return;
        }
        self.mood = mood;
        self.since = self.t;
        if calm {
            self.awake = self.t + 0.6;
            return;
        }
        if mood == Mood::Idle {
            self.awake = self.t + 2.5;
        } else {
            self.stir(NEWS);
        }
        for (i, k) in pose_of(mood).kick.iter().enumerate() {
            self.v[i] += k * if i == LIFT { self.body } else { 1.0 };
        }
        self.next_blink = self.next_blink.min(self.t + 0.8 + self.random.next() * 1.6);
    }

    /// Its turn among a list's resting bots: what its mood does, once; for an idle one a blink, a glance or two blinks.
    /// Says for how long the others leave it at that: a hop is seen from afar, and one after another costs a picture each
    /// frame.
    pub fn moment(&mut self) -> f64 {
        if self.mood != Mood::Idle {
            let (from, seconds) = once(self.mood);
            // It is at rest: its loops can begin anywhere.
            self.phase = from - self.t;
            self.next_blink = self.t + self.random.next() * seconds;
            self.stir(seconds);
            return seconds + 2.0 * REST;
        }
        let p = self.random.next();
        let t = self.t + 0.02;
        if p < 0.55 {
            self.blink(t);
            if self.random.next() < 0.2 {
                self.blink(t + 0.28);
            }
            self.awake = t + 1.2;
        } else if p < 0.9 {
            self.look_aside(t, 0.5, 0.8, 0.7);
            if self.random.next() < 0.6 {
                self.blink(t - 0.02);
            }
            self.awake = self.glance_end + 1.4;
        } else {
            self.blink(t);
            self.blink(t + 1.1);
            self.awake = t + 2.3;
        }
        0.0
    }

    fn look_aside(&mut self, t: f64, tall: f64, least: f64, more: f64) {
        let side = if self.random.next() < 0.5 { -1.0 } else { 1.0 };
        self.glance = [
            side * (0.8 + self.random.next() * 0.35),
            (self.random.next() - 0.6) * tall,
        ];
        self.glance_end = t + least + self.random.next() * more;
    }

    pub fn advance(&mut self, dt: f64, calm: bool) {
        self.acc += dt.max(0.0);
        let m = pose_of(self.mood);
        while self.acc >= STEP {
            self.step(&m, calm);
            self.acc -= STEP;
        }
    }

    fn step(&mut self, m: &Pose, calm: bool) {
        self.t += STEP;
        let stirs = self.stirring();
        for i in 0..self.amp.len() {
            if calm {
                (self.amp[i], self.amp_v[i]) = (0.0, 0.0);
            } else {
                let to = if stirs { m.loops[i] } else { 0.0 };
                self.amp_v[i] += (AMP.0 * (to - self.amp[i]) - AMP.1 * self.amp_v[i]) * STEP;
                self.amp[i] += self.amp_v[i] * STEP;
            }
        }
        if !calm && self.solo && self.t >= self.next_glance {
            self.look_aside(self.t, 0.6, 0.9, 1.2);
            self.next_glance = self.t + 4.0 + self.random.next() * 3.5;
            if self.random.next() < 0.55 {
                self.blink(self.t - 0.02);
            }
        }
        if self.t >= self.glance_end {
            self.glance = [0.0; 2];
        }
        let to = self.target(m, calm);
        for i in 0..to.len() {
            let (k, d) = if calm { CALM } else { SPRINGS[i] };
            self.v[i] += (k * (to[i] - self.x[i]) - d * self.v[i]) * STEP;
            self.x[i] += self.v[i] * STEP;
        }
        let open = 1.0 - (self.x[UP] + 0.03).max(self.x[LOW]);
        if let Some((least, most)) = m.blink
            && !calm
            && (self.solo || stirs && self.mood != Mood::Idle)
            && self.t >= self.next_blink
        {
            if open > 0.55 {
                self.blink(self.t);
                if self.random.next() < m.twice {
                    self.blink(self.t + 0.28);
                }
            }
            self.next_blink = self.t + least + self.random.next() * (most - least);
        }
        let mut shut = false;
        for b in &mut self.blinks {
            if let Some((from, to)) = *b {
                shut |= self.t >= from && self.t < to;
                if to <= self.t {
                    *b = None;
                }
            }
        }
        shut &= !calm;
        let (k, d) = if shut {
            CLOSE
        } else if m.slow {
            OPEN_SLOW
        } else {
            OPEN
        };
        self.lid_v += (k * (f64::from(u8::from(shut)) - self.lid) - d * self.lid_v) * STEP;
        self.lid += self.lid_v * STEP;
    }

    /// The body's matrix, as SVG's `[a b c d e f]`: squashed about its seat keeping its volume, leaned and lifted.
    pub fn body(&self) -> [f64; 6] {
        let sq = self.x[SQUASH];
        let lean = self.x[LEAN];
        let (sin, cos) = lean.to_radians().sin_cos();
        let (sx, sy) = (1.0 + sq * 0.8, 1.0 - sq);
        let (a, b, c, d) = (cos * sx, sin * sx, -sin * sy, cos * sy);
        let (x, y) = (50.0, 85.0);
        [
            a,
            b,
            c,
            d,
            lean * 0.3 + x - (a * x + c * y),
            -self.x[LIFT] + y - (b * x + d * y),
        ]
    }

    pub fn glow(&self) -> f64 {
        if self.glows {
            self.x[GLOW].clamp(0.0, 1.2)
        } else {
            0.0
        }
    }

    pub fn dim(&self) -> f64 {
        self.x[DIM].clamp(0.0, 1.0)
    }

    /// The outline of the eye on `side` (-1 left, 1 right), as the points of a closed Catmull-Rom.
    pub fn eye(&self, side: f64, out: &mut Vec<[f64; 2]>) {
        let x = &self.x;
        let gx = x[GX];
        let cx = 50.0 + side * 12.8 * self.gap_k * (1.0 - 0.07 * gx.abs().min(1.0)) + gx * 4.4;
        let cy = 58.5 + x[GY] * 3.4;
        let rx = 5.0 * self.eye_k * x[EYES] * (1.0 - 0.14 * (gx * side).max(0.0));
        let ry = 7.6 * self.eye_k * x[EYES];
        let up = (0.03 + x[UP]).clamp(0.0, 1.0);
        let low = x[LOW].clamp(0.0, 1.0);
        let k = 1.0 - 0.93 * self.lid.clamp(0.0, 1.0);
        let (s, c) = (-side * 6.0_f64).to_radians().sin_cos();
        let pivot = ry * 0.3;
        let slope = x[SLOPE] * (up * 3.0).min(1.0);
        let n = self.points;
        out.clear();
        out.resize(2 * n, [0.0; 2]);
        for i in 0..=n {
            let u = -(PI * i as f64 / n as f64).cos();
            let px = rx * u;
            let f = (1.0 - u.abs().powf(2.3)).max(0.0).powf(1.0 / 2.3);
            let lid_top = 0.45 * (-ry + 2.0 * ry * up)
                + 0.55 * (-ry * f + 2.0 * ry * f * up)
                + slope * ry * 0.5 * (u * side + 0.35);
            let lid_low = ry * f - 2.0 * ry * f * low * (0.82 + 0.18 * (1.0 - u * u));
            let mut top = pivot + (lid_top.max(-ry * f) - pivot) * k;
            let mut bottom = pivot + (lid_low.min(ry * f) - pivot) * k;
            let least = self.min_t * f.sqrt();
            if bottom - top < least {
                let mid = (top + bottom) / 2.0;
                (top, bottom) = (mid - least / 2.0, mid + least / 2.0);
            }
            out[i] = [cx + px * c - top * s, cy + px * s + top * c];
            if i > 0 && i < n {
                out[2 * n - i] = [cx + px * c - bottom * s, cy + px * s + bottom * c];
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Get started's bot is 64 points: it takes turns, and stands still between them.
    #[test]
    fn a_bot_lives_on_its_own_from_80_points_on() {
        for (size, solo) in [(20.0, false), (64.0, false), (80.0, true)] {
            assert_eq!(Rig::new(Mood::Idle, size, 1).solo, solo, "{size}");
        }
    }

    /// Every mood is still told by its pose at rest, and moves again when its turn comes.
    #[test]
    fn a_small_one_rests_in_its_moods_pose_and_does_what_it_does_in_its_turn() {
        for mood in [
            Mood::Needs,
            Mood::Working,
            Mood::Thinking,
            Mood::Done,
            Mood::Error,
        ] {
            let mut rig = Rig::new(Mood::Idle, 24.0, 7);
            rig.turn(mood, false);
            let most = |rig: &mut Rig, seconds: f64| {
                let still = pose_of(mood).pose;
                (0..(seconds * 60.0) as usize).fold(0.0_f64, |most, _| {
                    rig.advance(1.0 / 60.0, false);
                    let off = (0..11).map(|i| (rig.x[i] - still[i]).abs());
                    most.max(off.fold(0.0, f64::max))
                })
            };
            assert!(most(&mut rig, NEWS) > 0.5, "{mood:?} moves with the news");
            most(&mut rig, REST);
            assert!(!rig.awake(false), "{mood:?} rests");
            assert!(most(&mut rig, 5.0) < 0.05, "{mood:?} is still, in its pose");
            rig.moment();
            assert!(
                rig.awake(false) && most(&mut rig, once(mood).1) > 0.5,
                "{mood:?} has its turn"
            );
            most(&mut rig, REST + 0.1);
            assert!(!rig.awake(false), "{mood:?} rests again");
        }
    }
}
