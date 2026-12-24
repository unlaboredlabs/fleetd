//! The geometry of a chart: numbers and a plot's rectangle in, plain shapes out. It knows no state, no theme and no
//! colours, so every chart of the app can be drawn from it. Positions are px in the chart's own box, y down.

/// A plot's rectangle: left, top, width, height.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Plot {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl Plot {
    pub fn right(&self) -> f32 {
        self.x + self.w
    }
    pub fn foot(&self) -> f32 {
        self.y + self.h
    }
}

/// Where the nth value sits along an axis `from..from + long`: in the middle of its slot (columns), or on it, the
/// first and last on the edges (lines).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Slots {
    pub from: f32,
    pub long: f32,
    pub n: usize,
    pub edges: bool,
}

impl Slots {
    pub fn columns(from: f32, long: f32, n: usize) -> Self {
        Slots {
            from,
            long: long.max(0.0),
            n,
            edges: false,
        }
    }
    pub fn points(from: f32, long: f32, n: usize) -> Self {
        Slots {
            edges: n > 1,
            ..Self::columns(from, long, n)
        }
    }
    /// From one value to the next.
    pub fn step(&self) -> f32 {
        self.long / self.n.saturating_sub(usize::from(self.edges)).max(1) as f32
    }
    pub fn at(&self, i: usize) -> f32 {
        self.from + self.step() * (i as f32 + if self.edges { 0.0 } else { 0.5 })
    }
    /// Where the slot of a value starts.
    pub fn start(&self, i: usize) -> f32 {
        self.at(i) - self.step() / 2.0
    }
    /// The value under a pointer; past an end, the one at that end.
    pub fn under(&self, at: f32) -> Option<usize> {
        let last = self.n.checked_sub(1)?;
        let i = (at - self.from) / self.step().max(f32::MIN_POSITIVE);
        let i = if self.edges { i.round() } else { i.floor() };
        Some((i.max(0.0) as usize).min(last))
    }
    /// The values that get a label when each needs `room`: every so many from the first, and always the last when
    /// `last` is set, with none so near before it that the two would touch.
    pub fn labelled(&self, room: f32, last: bool) -> Vec<usize> {
        let Some(end) = self.n.checked_sub(1) else {
            return Vec::new();
        };
        let step = self.step();
        let every = ((room / step.max(1.0)).ceil() as usize).max(1);
        let far = |i: usize| !last || i == end || (end - i) as f32 * step >= room * 0.85;
        let mut out: Vec<usize> = (0..self.n).step_by(every).filter(|i| far(*i)).collect();
        if last && out.last() != Some(&end) {
            out.push(end);
        }
        out
    }
}

/// Values along a length: `lo` at `zero`, `hi` at `end` (the foot and the top of a plot, or its left and right).
#[derive(Clone, Debug, PartialEq)]
pub struct Axis {
    pub ticks: Vec<f64>,
    pub zero: f32,
    pub end: f32,
    /// Distances grow with the square root of a value, from 0: for a few values far above the rest.
    pub root: bool,
}

impl Axis {
    /// Up a plot; sideways, use `along`.
    pub fn up(plot: Plot, ticks: Vec<f64>) -> Self {
        Axis {
            ticks,
            zero: plot.foot(),
            end: plot.y,
            root: false,
        }
    }
    pub fn along(plot: Plot, ticks: Vec<f64>) -> Self {
        Axis {
            ticks,
            zero: plot.x,
            end: plot.right(),
            root: false,
        }
    }
    pub fn lo(&self) -> f64 {
        self.ticks.first().copied().unwrap_or(0.0)
    }
    pub fn hi(&self) -> f64 {
        self.ticks.last().copied().unwrap_or(1.0)
    }
    /// Where a value sits. One past an end is left past it: clamp first if it must stay inside.
    pub fn at(&self, v: f64) -> f32 {
        let part = (v - self.lo()) / (self.hi() - self.lo()).max(f64::MIN_POSITIVE);
        let part = if self.root {
            part.max(0.0).sqrt()
        } else {
            part
        };
        self.zero + (self.end - self.zero) * part as f32
    }
}

/// Round steps from `lo` to `hi`, zero among them, about `about` of them.
pub fn ticks(lo: f64, hi: f64, about: usize) -> Vec<f64> {
    let (lo, hi) = (lo.min(0.0), hi.max(0.0));
    let hi = if hi > lo { hi } else { lo + 1.0 };
    let raw = (hi - lo) / about.max(1) as f64;
    let ten = 10f64.powf(raw.log10().floor());
    let step = [1.0, 2.0, 2.5, 5.0, 10.0]
        .map(|k| k * ten)
        .into_iter()
        .find(|s| *s >= raw * (1.0 - 1e-9));
    let step = step.unwrap_or(raw);
    // A step short of a whole one is rounding: 0.3 / 0.1 is 2.9999999999999996.
    let from = (lo / step + 1e-9).floor() as i64;
    let to = (hi / step - 1e-9).ceil() as i64;
    (from..=to).map(|i| i as f64 * step).collect()
}

/// The stretches of a line: a missing value ends one, so no line is ever drawn across a gap. A stretch of one point is
/// a point.
pub fn runs(
    values: &[Option<f64>],
    x: impl Fn(usize) -> f32,
    y: impl Fn(f64) -> f32,
) -> Vec<Vec<[f32; 2]>> {
    let mut out: Vec<Vec<[f32; 2]>> = Vec::new();
    let mut open = false;
    for (i, v) in values.iter().enumerate() {
        let Some(v) = v.filter(|v| v.is_finite()) else {
            open = false;
            continue;
        };
        if !open {
            out.push(Vec::new());
            open = true;
        }
        if let Some(run) = out.last_mut() {
            run.push([x(i), y(v)]);
        }
    }
    out
}

/// A line cut into dashes, the pattern going on around its corners.
pub fn dashes(points: &[[f32; 2]], on: f32, off: f32) -> Vec<Vec<[f32; 2]>> {
    let mut out = Vec::new();
    let mut dash: Vec<[f32; 2]> = points.first().map(|p| vec![*p]).unwrap_or_default();
    let (mut drawn, mut left) = (true, on.max(0.1));
    for pair in points.windows(2) {
        let ([x0, y0], [x1, y1]) = (pair[0], pair[1]);
        let long = (x1 - x0).hypot(y1 - y0);
        let mut done = 0.0;
        while long - done > left {
            done += left;
            let p = [x0 + (x1 - x0) * done / long, y0 + (y1 - y0) * done / long];
            if drawn {
                dash.push(p);
                out.push(std::mem::take(&mut dash));
            } else {
                dash = vec![p];
            }
            drawn = !drawn;
            left = if drawn { on } else { off }.max(0.1);
        }
        left -= long - done;
        if drawn {
            dash.push([x1, y1]);
        }
    }
    if dash.len() > 1 {
        out.push(dash);
    }
    out
}

/// Where each value of each series starts and ends: from zero, or stacked on those before it, those below zero downwards.
pub fn spans(series: &[&[Option<f64>]], n: usize, stacked: bool) -> Vec<Vec<Option<(f64, f64)>>> {
    let mut base = vec![(0.0, 0.0); n];
    let one = |values: &&[Option<f64>]| {
        let of = |(i, base): (usize, &mut (f64, f64))| {
            let v = values.get(i).copied().flatten().filter(|v| v.is_finite())?;
            if !stacked {
                return Some((0.0, v));
            }
            let side = if v < 0.0 { &mut base.0 } else { &mut base.1 };
            let from = *side;
            *side += v;
            Some((from, *side))
        };
        base.iter_mut().enumerate().map(of).collect()
    };
    series.iter().map(one).collect()
}

/// A bar: which value it is, its rectangle, and its corners' radii from the top left, clockwise.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Bar {
    pub series: usize,
    pub i: usize,
    pub rect: [f32; 4],
    pub corners: [f32; 4],
}

pub struct Bars {
    /// A group's widest, whatever the slot allows.
    pub most: f32,
    /// Air a slot keeps beside its bars.
    pub air: f32,
    /// Between stacked parts, and between the bars of a group.
    pub gap: f32,
    pub round: f32,
    pub stacked: bool,
    /// Lying down: `slots` run down the plot, `axis` along it.
    pub sideways: bool,
}

/// The bars of every series. A value that is there is never thinner than 1 px; only the outer end is round.
pub fn bars(series: &[&[Option<f64>]], slots: Slots, axis: &Axis, look: &Bars) -> Vec<Bar> {
    let wide = look.most.min(slots.step() - look.air).max(2.0);
    let count = if look.stacked { 1 } else { series.len().max(1) };
    let each = ((wide - look.gap * (count - 1) as f32) / count as f32).max(1.0);
    let mut out = Vec::new();
    // How far the parts of a stack were pushed out by those under them that needed their 1 px.
    let mut ends = vec![(axis.at(0.0), axis.at(0.0)); slots.n];
    let away = if axis.end < axis.zero { -1.0 } else { 1.0 };
    for (k, values) in series.iter().enumerate() {
        for (i, end) in ends.iter_mut().enumerate() {
            let Some(v) = values
                .get(i)
                .copied()
                .flatten()
                .filter(|v| v.is_finite() && *v != 0.0)
            else {
                continue;
            };
            let side = if v < 0.0 { -away } else { away };
            let long = (axis.at(v) - axis.at(0.0)).abs();
            let edge = if v < 0.0 { &mut end.0 } else { &mut end.1 };
            let (from, long) = if !look.stacked {
                (axis.at(0.0), long.max(1.0))
            } else if *edge == axis.at(0.0) {
                (*edge, long.max(1.0))
            } else {
                (*edge + side * look.gap, (long - look.gap).max(1.0))
            };
            let to = from + side * long;
            *edge = to;
            let across = slots.at(i) - wide / 2.0
                + if look.stacked {
                    0.0
                } else {
                    (each + look.gap) * k as f32
                };
            let r = look.round.min(each / 2.0).min(long);
            let (at, end) = (from.min(to), from.max(to));
            let bar = if look.sideways {
                let corners = if to > from {
                    [0.0, r, r, 0.0]
                } else {
                    [r, 0.0, 0.0, r]
                };
                Bar {
                    series: k,
                    i,
                    rect: [at, across, end - at, each],
                    corners,
                }
            } else {
                let corners = if to < from {
                    [r, r, 0.0, 0.0]
                } else {
                    [0.0, 0.0, r, r]
                };
                Bar {
                    series: k,
                    i,
                    rect: [across, at, each, end - at],
                    corners,
                }
            };
            out.push(bar);
        }
    }
    if look.stacked {
        // Only the outermost part of a stack ends round.
        let mut outer = vec![[false; 2]; slots.n];
        for bar in out.iter_mut().rev() {
            let below = usize::from(series[bar.series][bar.i].is_some_and(|v| v < 0.0));
            if std::mem::replace(&mut outer[bar.i][below], true) {
                bar.corners = [0.0; 4];
            }
        }
    }
    out
}

/// Labels beside a plot, nearest the foot first: each moves away from the one before it as far as it must, and what no
/// longer fits below `top` is left out.
pub fn apart(wanted: &[f32], room: f32, top: f32) -> Vec<f32> {
    let mut floor = f32::INFINITY;
    let place = |y: &f32| {
        floor = y.min(floor - room);
        (floor >= top).then_some(floor)
    };
    wanted.iter().map_while(place).collect()
}

/// The point nearest a pointer, within `reach`.
pub fn nearest(points: &[[f32; 2]], [x, y]: [f32; 2], reach: f32) -> Option<usize> {
    let far = |p: &[f32; 2]| (p[0] - x).powi(2) + (p[1] - y).powi(2);
    let all = points.iter().enumerate().map(|(i, p)| (i, far(p)));
    let near = all.filter(|(_, d)| *d <= reach * reach);
    near.min_by(|a, b| a.1.total_cmp(&b.1)).map(|(i, _)| i)
}

/// A small line without axes that fills its rectangle, half its stroke kept inside.
pub fn spark(values: &[Option<f64>], plot: Plot) -> Vec<Vec<[f32; 2]>> {
    let hi = values.iter().flatten().fold(0f64, |m, v| m.max(*v));
    let axis = Axis {
        ticks: vec![0.0, if hi > 0.0 { hi } else { 1.0 }],
        zero: plot.foot(),
        end: plot.y,
        root: false,
    };
    let slots = Slots::points(plot.x, plot.w, values.len());
    runs(values, |i| slots.at(i), |v| axis.at(v))
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLOT: Plot = Plot {
        x: 40.0,
        y: 10.0,
        w: 100.0,
        h: 100.0,
    };

    fn look(stacked: bool) -> Bars {
        Bars {
            most: 24.0,
            air: 2.0,
            gap: 2.0,
            round: 4.0,
            stacked,
            sideways: false,
        }
    }

    #[test]
    fn a_pointer_finds_the_value_drawn_under_it() {
        for slots in [
            Slots::columns(40.0, 100.0, 7),
            Slots::points(40.0, 100.0, 7),
            Slots::points(40.0, 100.0, 1),
        ] {
            for i in 0..slots.n {
                assert_eq!(slots.under(slots.at(i)), Some(i));
            }
            assert_eq!(
                (slots.under(-99.0), slots.under(999.0)),
                (Some(0), Some(slots.n - 1))
            );
        }
        assert_eq!(Slots::columns(0.0, 100.0, 0).under(5.0), None);
        assert_eq!(
            (
                Slots::points(40.0, 100.0, 3).at(0),
                Slots::points(40.0, 100.0, 3).at(2)
            ),
            (40.0, 140.0)
        );
    }

    #[test]
    fn labels_keep_apart_and_the_last_is_named() {
        let slots = Slots::columns(0.0, 300.0, 30);
        assert_eq!(slots.labelled(76.0, false), [0, 8, 16, 24]);
        assert_eq!(slots.labelled(76.0, true), [0, 8, 16, 29]);
        assert_eq!(
            Slots::columns(0.0, 0.0, 0).labelled(76.0, true),
            [0usize; 0]
        );
        assert_eq!(apart(&[90.0, 88.0, 40.0], 14.0, 10.0), [90.0, 76.0, 40.0]);
        assert_eq!(apart(&[20.0, 18.0, 5.0], 14.0, 12.0), [20.0]);
    }

    #[test]
    fn steps_are_round_and_hold_every_value() {
        assert_eq!(ticks(0.0, 7.0, 4), [0.0, 2.0, 4.0, 6.0, 8.0]);
        assert_eq!(ticks(-30.0, 65.0, 4), [-50.0, -25.0, 0.0, 25.0, 50.0, 75.0]);
        assert_eq!(ticks(0.0, 0.3, 3).len(), 4);
        assert_eq!(ticks(0.0, 0.0, 4).first(), Some(&0.0));
        assert_eq!(ticks(-5.0, -1.0, 2).last(), Some(&0.0));
    }

    #[test]
    fn a_gap_lifts_the_pen_and_dashes_turn_corners() {
        let line = runs(
            &[Some(1.0), Some(2.0), None, Some(3.0), Some(f64::NAN)],
            |i| i as f32,
            |v| v as f32,
        );
        assert_eq!(line, [vec![[0.0, 1.0], [1.0, 2.0]], vec![[3.0, 3.0]]]);
        let cut = dashes(&[[0.0, 0.0], [7.0, 0.0], [7.0, 20.0]], 5.0, 4.0);
        assert_eq!(cut[0], [[0.0, 0.0], [5.0, 0.0]]);
        assert_eq!(cut[1], [[7.0, 2.0], [7.0, 7.0]]);
        assert!(dashes(&[], 5.0, 4.0).is_empty());
    }

    #[test]
    fn a_stack_adds_up_and_ends_round_once() {
        let axis = Axis::up(PLOT, vec![0.0, 50.0, 100.0]);
        let slots = Slots::columns(PLOT.x, PLOT.w, 2);
        let (a, b) = ([Some(20.0), Some(0.01)], [Some(30.0), None]);
        let all = bars(&[&a, &b], slots, &axis, &look(true));
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].rect, [53.0, 90.0, 24.0, 20.0]);
        assert_eq!(all[0].corners, [0.0; 4]);
        // A sliver is still seen, and round at its end.
        assert_eq!((all[1].rect[3], all[1].corners[0]), (1.0, 1.0));
        // The air between two parts is taken out of the upper one, so the stack ends at 50.
        assert_eq!(
            (all[2].rect[1], all[2].rect[3], all[2].corners[0]),
            (60.0, 28.0, 4.0)
        );
        assert_eq!(spans(&[&a, &b], 2, true)[1], [Some((20.0, 50.0)), None]);
    }

    #[test]
    fn below_zero_hangs_from_it_and_groups_stand_side_by_side() {
        let axis = Axis::up(PLOT, vec![-100.0, 0.0, 100.0]);
        let slots = Slots::columns(PLOT.x, PLOT.w, 1);
        let all = bars(&[&[Some(50.0)], &[Some(-50.0)]], slots, &axis, &look(false));
        assert_eq!(all[0].rect, [78.0, 35.0, 11.0, 25.0]);
        assert_eq!(all[1].rect, [91.0, 60.0, 11.0, 25.0]);
        assert_eq!(all[1].corners, [0.0, 0.0, 4.0, 4.0]);
        let down = Slots::columns(PLOT.y, PLOT.h, 1);
        let lying = Bars {
            sideways: true,
            ..look(false)
        };
        let all = bars(
            &[&[Some(-50.0)]],
            down,
            &Axis::along(PLOT, vec![-100.0, 0.0, 100.0]),
            &lying,
        );
        assert_eq!(all[0].rect, [65.0, 48.0, 25.0, 24.0]);
        assert_eq!(all[0].corners, [4.0, 0.0, 0.0, 4.0]);
    }

    #[test]
    fn a_root_scale_keeps_a_real_zero() {
        let axis = Axis {
            root: true,
            ..Axis::up(PLOT, vec![0.0, 25.0, 100.0])
        };
        assert_eq!(
            (axis.at(0.0), axis.at(25.0), axis.at(100.0)),
            (110.0, 60.0, 10.0)
        );
    }
}
