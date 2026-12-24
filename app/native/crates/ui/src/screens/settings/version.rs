//! A build's version as people read it.

use crate::words::MONTHS;

/// "0.9.4 · Nov 23" for `0.9.4+20261123.5877c50`, "2026.11.23.4" for the fourth build of a day and "Edge · Oct 26,
/// 10:56" (UTC) for one from before builds were counted; another is itself. Nothing for a build that doesn't say which
/// it is, as one made by hand.
pub fn label(version: &str) -> Option<String> {
    let version = version.trim();
    let version = version.strip_prefix('v').unwrap_or(version);
    let (bare, build) = version.split_once('+').unwrap_or((version, ""));
    let (core, series) = bare.split_once('-').unwrap_or((bare, ""));
    let numbers = core.split('.').filter(|n| n.parse::<u32>().is_ok()).count();
    if numbers != 3 || core.split('.').count() != 3 || core == "0.0.0" && series.is_empty() {
        return None;
    }
    if series.is_empty() {
        let day = build.split('.').next().and_then(day);
        return Some(day.map_or(core.into(), |(_, month, d)| format!("{core} · {month} {d}")));
    }
    Some(edge(series).unwrap_or_else(|| bare.into()))
}

fn edge(series: &str) -> Option<String> {
    let stamp = series.strip_prefix("edge.").or(series.strip_prefix("nightly."))?;
    let (stamp, nth) = stamp.split_once('.').unwrap_or((stamp, ""));
    if stamp.len() != 12 || !stamp.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let (date, time) = stamp.split_at(8);
    let (year, month, d) = day(date)?;
    if nth.is_empty() {
        return Some(format!("Edge · {month} {d}, {}:{}", &time[..2], &time[2..]));
    }
    let month = date[4..6].parse::<u8>().ok()?;
    Some(format!("{year}.{month}.{d}.{nth}"))
}

/// The year, the month's name and the day of "20261123".
fn day(date: &str) -> Option<(u32, &'static str, u32)> {
    let all = date.parse::<u32>().ok().filter(|_| date.len() == 8)?;
    let month = MONTHS.get((all / 100 % 100).checked_sub(1)? as usize)?;
    Some((all / 10_000, month, all % 100))
}

#[test]
fn each_series_of_builds_by_its_own_name() {
    let says = |version: &str, words: &str| assert_eq!(label(version).as_deref(), Some(words));
    says("0.9.4+20261123.5877c50", "0.9.4 · Nov 23");
    says("v0.9.4+20261103", "0.9.4 · Nov 3");
    says("0.0.0-edge.202611231406.4+5877c50", "2026.11.23.4");
    says("0.0.0-edge.202610261056+1b563d7", "Edge · Oct 26, 10:56");
    says("0.0.0-nightly.202610061056", "Edge · Oct 6, 10:56");
    says("0.1.0", "0.1.0");
    says("0.1.0+local", "0.1.0");
    says("0.1.0-rc.1", "0.1.0-rc.1");
    for unknown in ["", "0.0.0", "0.0.0+5877c50", "dev", "1.2"] {
        assert_eq!(label(unknown), None, "{unknown}");
    }
}
