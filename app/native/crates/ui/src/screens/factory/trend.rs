//! How long orders took to merge, column by column. Medians and 90th percentiles are never pooled, and a cut list is
//! never taken for a sample: what it leaves out is the older part of the trend.

use link::calls::factory::{Bucket, Figures, Merge, Requests, ToMerged};

use super::model::{self, Column, nice};
use crate::screens::time::format::{DAY, HOUR, MINUTE, ms, parse_day, start_of};
use crate::words;

/// One column's times.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Times {
    pub from: i64,
    pub to: i64,
    pub n: u32,
    pub from_opened: u32,
    pub median: Option<i64>,
    pub p90: Option<i64>,
}

impl Times {
    pub fn of(b: &Bucket) -> Option<Times> {
        Some(Times {
            from: parse_day(&b.from)?,
            to: parse_day(&b.to)?,
            n: b.n,
            from_opened: b.from_opened,
            median: b.median,
            p90: b.p90,
        })
    }
}

/// As the hub counts them: the mean of the middle pair, and the nearest rank for the 90th percentile.
fn quantiles(mut v: Vec<i64>) -> (Option<i64>, Option<i64>) {
    v.sort_unstable();
    let Some(last) = v.len().checked_sub(1) else {
        return (None, None);
    };
    let p90 = (v.len() * 9).div_ceil(10) - 1;
    (Some((v[last / 2] + v[v.len() / 2]) / 2), Some(v[p90]))
}

fn own(columns: &[Column], merges: &[Merge]) -> Vec<Times> {
    let mut found: Vec<(Vec<i64>, u32)> = vec![Default::default(); columns.len()];
    for m in merges {
        let day = words::day(m.merged_at.0);
        if let (Some(took), Some(i)) = (m.to_merged, columns.iter().position(|c| c.holds(day))) {
            found[i].0.push(took);
            found[i].1 += u32::from(model::from_opened(m));
        }
    }
    let made = |(c, (times, from_opened)): (&Column, (Vec<i64>, u32))| {
        let n = times.len() as u32;
        let (median, p90) = quantiles(times);
        Times {
            from: c.from,
            to: c.to,
            n,
            from_opened,
            median,
            p90,
        }
    };
    columns.iter().zip(found).map(made).collect()
}

/// The hub's own, or counted here when every merge of the range is at hand; none when it can't be known.
pub fn trend(data: &Figures, columns: &[Column]) -> Option<Vec<Times>> {
    let lead = &data.tiles.to_merged;
    if let Some(trend) = &lead.trend {
        return trend.iter().map(Times::of).collect();
    }
    let all = data.merges.len();
    if data.truncated || all != data.merges_total as usize || all != data.tiles.merged.n as usize {
        return None;
    }
    let own = own(columns, &data.merges);
    (own.iter().map(|t| t.n).sum::<u32>() == lead.n).then_some(own)
}

/// The moments a column covers inside the range, and whether that is less than its days.
pub fn bounds(from: i64, to: i64, since: i64, until: i64) -> (i64, i64, bool) {
    let (start, end) = (start_of(from), start_of(to + 1));
    (
        start.max(since),
        end.min(until),
        since > start || until < end,
    )
}

/// How the median moved: the figure's own line.
pub fn direction(lead: &ToMerged) -> String {
    moved(
        lead.median,
        lead.was_median,
        lead.n,
        lead.was_n,
        "No recorded order times",
    )
}

pub fn request_direction(r: &Requests) -> String {
    moved(
        r.median,
        r.was_median,
        r.done,
        r.was_done,
        "No completed requests",
    )
}

fn moved(now: Option<i64>, was: Option<i64>, n: u32, was_n: Option<u32>, none: &str) -> String {
    let Some(now) = now else { return none.into() };
    let Some(was) = was else {
        return "No prior median".into();
    };
    let Some(was_n) = was_n else {
        return format!("{} last period · Sample size unknown", ms(was));
    };
    if n < 2 || was_n < 2 {
        return format!("Too few to compare · {} last period", ms(was));
    }
    if now == was {
        return "Same as the previous period".into();
    }
    let by = format!(
        "{} {}",
        ms((now - was).abs()),
        if now < was { "faster" } else { "slower" }
    );
    if ms(now) == ms(was) {
        format!("{by} than the previous period")
    } else {
        format!("{by} · {} last period", ms(was))
    }
}

/// Whole units of time from 0, at most five steps. With a few far above the rest the scale is a square root's.
pub fn time_ticks(max: f64, typical: f64) -> (Vec<f64>, bool) {
    const STEPS: [i64; 26] = [
        1,
        2,
        5,
        10,
        20,
        50,
        100,
        200,
        500,
        1000,
        2000,
        5000,
        10_000,
        15_000,
        30_000,
        MINUTE,
        2 * MINUTE,
        5 * MINUTE,
        10 * MINUTE,
        15 * MINUTE,
        30 * MINUTE,
        HOUR,
        2 * HOUR,
        3 * HOUR,
        6 * HOUR,
        12 * HOUR,
    ];
    let ticks = match STEPS.into_iter().map(|s| s as f64).find(|s| s * 5.0 >= max) {
        Some(step) => {
            let n = (max / step).ceil().max(1.0) as usize;
            (0..=n).map(|i| i as f64 * step).collect()
        }
        None => nice(max, DAY as f64),
    };
    let root = typical > 0.0 && max > 16.0 * typical;
    if !root {
        return (ticks, false);
    }
    let top = ticks.last().copied().unwrap_or(1.0);
    (
        (0..=4)
            .map(|i| (top * (f64::from(i) / 4.0).powi(2)).round())
            .collect(),
        true,
    )
}

#[cfg(test)]
mod tests {
    use super::super::model::tests::{day, merge};
    use super::*;

    #[test]
    fn a_column_has_its_own_middle_and_slow_end() {
        assert_eq!(quantiles(vec![]), (None, None));
        assert_eq!(quantiles(vec![4, 1, 3, 2]), (Some(2), Some(4)));
        assert_eq!(quantiles((1..=20).collect()), (Some(10), Some(18)));
        let days = [day("2026-10-12", 1, 0), day("2026-10-13", 1, 0)];
        let columns = model::columns(&days, false);
        let at = start_of(columns[1].from) + HOUR;
        let own = own(
            &columns,
            &[
                merge(at, 1, Some(10)),
                merge(at, 2, None),
                merge(at, 3, Some(30)),
            ],
        );
        assert_eq!(
            (own[0].n, own[1].n, own[1].median, own[1].p90),
            (0, 2, Some(20), Some(30))
        );
    }

    #[test]
    fn a_column_the_range_cuts_is_partial() {
        let day = parse_day("2026-10-12").unwrap();
        let (a, b) = (start_of(day), start_of(day + 7));
        assert_eq!(bounds(day, day + 6, a, b), (a, b, false));
        assert_eq!(bounds(day, day + 6, a + 1, b), (a + 1, b, true));
        assert_eq!(bounds(day, day + 6, 0, b - HOUR), (a, b - HOUR, true));
    }

    #[test]
    fn the_scale_bends_only_for_a_few_far_above_the_rest() {
        let h = HOUR as f64;
        assert_eq!(
            time_ticks(4.2 * h, h),
            (vec![0.0, h, 2.0 * h, 3.0 * h, 4.0 * h, 5.0 * h], false)
        );
        let (ticks, root) = time_ticks(40.0 * h, h);
        assert!(root && ticks.len() == 5 && ticks[0] == 0.0 && ticks[4] >= 40.0 * h);
        assert_eq!(time_ticks(0.0, 0.0), (vec![0.0, 1.0], false));
    }

    #[test]
    fn a_move_says_what_it_is_measured_against() {
        let said = |now, was, n, was_n| moved(now, was, n, was_n, "None");
        assert_eq!(said(None, Some(1), 0, Some(1)), "None");
        assert_eq!(said(Some(HOUR), None, 4, None), "No prior median");
        assert_eq!(
            said(Some(HOUR), Some(2 * HOUR), 1, Some(9)),
            "Too few to compare · 2h last period"
        );
        assert_eq!(
            said(Some(HOUR), Some(2 * HOUR), 5, Some(9)),
            "1h faster · 2h last period"
        );
        assert_eq!(
            said(Some(2 * HOUR + 1000), Some(2 * HOUR), 5, Some(9)),
            "1s slower than the previous period"
        );
    }
}
