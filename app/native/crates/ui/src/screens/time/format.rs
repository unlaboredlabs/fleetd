//! Factory's and Agent time's words for times, dates and changes. Days are numbers since 1970 on the local calendar
//! (`words::day`), so a range of them is plain arithmetic and a clock change never moves one.

use rune::LocalTime;

const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];
pub(crate) const MINUTE: i64 = 60_000;
pub(crate) const HOUR: i64 = 60 * MINUTE;
pub(crate) const DAY: i64 = 24 * HOUR;

/// "840 ms", "1.4s", "42s", "2m05s", "18m", "1h06m".
pub(crate) fn dur(ms: i64) -> String {
    let ms = ms.max(0);
    if ms < 1000 {
        return format!("{ms} ms");
    }
    if ms < 9950 {
        return format!("{:.1}s", ms as f64 / 1000.0);
    }
    let s = (ms / 1000).max(10);
    if s < 60 {
        return format!("{s}s");
    }
    if s < 600 {
        return match s % 60 {
            0 => format!("{}m", s / 60),
            rest => format!("{}m{rest:02}s", s / 60),
        };
    }
    let m = (ms + 30_000) / MINUTE;
    if m < 60 {
        format!("{m}m")
    } else {
        format!("{}h{:02}m", m / 60, m % 60)
    }
}

/// As the figures say it: "0s", "2m 5s", "3h 12m", "2d 4h".
pub(crate) fn ms(ms: i64) -> String {
    if ms <= 0 {
        return "0s".into();
    }
    let minutes = (ms + MINUTE / 2) / MINUTE;
    let two = |a: i64, big: &str, b: i64, small: &str| match b {
        0 => format!("{a}{big}"),
        _ => format!("{a}{big} {b}{small}"),
    };
    if minutes < 60 {
        let s = ms / 1000;
        if (60..600).contains(&s) {
            return two(s / 60, "m", s % 60, "s");
        }
        return dur(ms).replace(".0s", "s");
    }
    if minutes < 24 * 60 {
        return two(minutes / 60, "h", minutes % 60, "m");
    }
    let hours = (minutes + 30) / 60;
    two(hours / 24, "d", hours % 24, "h")
}

pub(crate) fn about(ms: i64) -> String {
    format!("≈ {}", dur(ms))
}

/// "7", "7.4", "318", "1.3K", "12K".
pub(crate) fn count(n: f64) -> String {
    let one = |n: f64| {
        let s = format!("{n:.1}");
        s.strip_suffix(".0").map(str::to_string).unwrap_or(s)
    };
    match n {
        n if !n.is_finite() => "—".into(),
        n if n >= 10_000.0 => format!("{:.0}K", n / 1000.0),
        n if n >= 1000.0 => format!("{}K", one(n / 1000.0)),
        n if n >= 10.0 => format!("{:.0}", n.round()),
        n => one(n),
    }
}

pub(crate) fn plural(n: u32, one: &str) -> String {
    let more = if n == 1 { "" } else { "s" };
    format!("{} {one}{more}", count(f64::from(n)))
}

/// The day number of a date.
pub(crate) fn civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let of_era = y.rem_euclid(400);
    let of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    y.div_euclid(400) * 146_097 + of_era * 365 + of_era / 4 - of_era / 100 + of_year - 719_468
}

/// The year, month and day of a day's number.
pub(crate) fn date(day: i64) -> (i64, i64, i64) {
    let z = day + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (
        yoe + era * 400 + i64::from(month <= 2),
        month,
        doy - (153 * mp + 2) / 5 + 1,
    )
}

/// "2026-10-12", as the hub names a day.
pub(crate) fn parse_day(s: &str) -> Option<i64> {
    let (b, num) = (s.as_bytes(), |s: &str| s.parse::<i64>().ok());
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' || !s.is_ascii() || s.contains('+') {
        return None;
    }
    let (y, m, d) = (num(&s[..4])?, num(&s[5..7])?, num(&s[8..])?);
    let day = civil(y, m, d);
    ((1..=12).contains(&m) && date(day) == (y, m, d)).then_some(day)
}

/// "Oct 12".
pub(crate) fn day_label(day: i64) -> String {
    let (_, m, d) = date(day);
    format!("{} {d}", MONTHS[(m as usize - 1) % 12])
}

/// "Oct 12, 2026".
pub(crate) fn day_year(day: i64) -> String {
    format!("{}, {}", day_label(day), date(day).0)
}

pub(crate) fn year(day: i64) -> i64 {
    date(day).0
}

/// The moment a local date and time (ms into the day) is: the earlier of two when the clock went back.
pub(crate) fn local(day: i64, into: i64) -> i64 {
    let guess = day * DAY + into;
    let off = |at: i64| i64::from(LocalTime::at(at).offset) * 1000;
    let (before, after) = (off(guess - DAY), off(guess + DAY));
    if off(guess - before) == before || off(guess - after) != after {
        guess - before
    } else {
        guess - after
    }
}

/// The first moment of a local day.
pub(crate) fn start_of(day: i64) -> i64 {
    local(day, 0)
}

/// "09:30".
fn hm(at: i64) -> String {
    let t = LocalTime::at(at);
    format!("{:02}:{:02}", t.hour, t.minute)
}

/// "Oct 12, 09:30".
pub(crate) fn stamp(at: i64) -> String {
    format!("{}, {}", day_label(crate::words::day(at)), hm(at))
}

/// "Oct 12, 2026, 09:30".
pub(crate) fn stamp_year(at: i64) -> String {
    format!("{}, {}", day_year(crate::words::day(at)), hm(at))
}

/// What a custom range's field shows: "2026-10-12 09:30".
pub(crate) fn field_when(at: i64) -> String {
    let (y, m, d) = date(crate::words::day(at));
    format!("{y:04}-{m:02}-{d:02} {}", hm(at))
}

/// "2026-10-12" or "2026-10-12 09:30" (a T will do too), in local time; none when it isn't a real moment.
pub(crate) fn parse_when(s: &str) -> Option<i64> {
    let s = s.trim();
    let day = parse_day(s.get(..10)?)?;
    let rest = &s[10..];
    if rest.is_empty() {
        return Some(start_of(day));
    }
    let b = rest.as_bytes();
    let digit = |i: usize| b[i].is_ascii_digit();
    if b.len() != 6
        || !matches!(b[0], b' ' | b'T')
        || b[3] != b':'
        || ![1, 2, 4, 5].into_iter().all(digit)
    {
        return None;
    }
    let (h, m) = (
        rest[1..3].parse::<i64>().ok()?,
        rest[4..].parse::<i64>().ok()?,
    );
    let at = local(day, h * HOUR + m * MINUTE);
    // A clock that jumps ahead leaves out an hour: a time in it is no time.
    (h < 24 && m < 60 && field_when(at)[11..] == rest[1..]).then_some(at)
}

/// How a figure moved since the period before.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Delta {
    pub text: String,
    /// Better, worse, or neither.
    pub good: Option<bool>,
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Unit {
    Ms,
    Pct,
    Count,
}

pub(crate) fn delta(
    now: Option<f64>,
    before: Option<f64>,
    up_is_good: bool,
    unit: Unit,
) -> Option<Delta> {
    let by = now? - before?;
    let size = by.abs();
    let (least, said) = match unit {
        Unit::Ms => (60_000.0, dur(size.round() as i64)),
        Unit::Pct => (0.5, {
            let n = size.round() as u32;
            format!("{n} pt{}", if n == 1 { "" } else { "s" })
        }),
        Unit::Count => (0.05, count(size)),
    };
    if size < least {
        return Some(Delta {
            text: "→ no change".into(),
            good: None,
        });
    }
    let up = by > 0.0;
    let text = format!("{} {said}", if up { "↑" } else { "↓" });
    Some(Delta {
        text,
        good: Some(up == up_is_good),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_read_as_todays_app_says_them() {
        let said = [
            0, 840, 1400, 9999, 42_900, 125_000, 540_000, 1_080_000, 3_960_000,
        ]
        .map(dur);
        assert_eq!(
            said,
            [
                "0 ms", "840 ms", "1.4s", "10s", "42s", "2m05s", "9m", "18m", "1h06m"
            ]
        );
        let said = [
            0,
            5000,
            125_000,
            3_570_000,
            11_520_000,
            7_200_000,
            90_000_000,
            172_800_000,
        ]
        .map(ms);
        assert_eq!(
            said,
            ["0s", "5s", "2m 5s", "1h", "3h 12m", "2h", "1d 1h", "2d"]
        );
        let said = [0.0, 7.0, 7.42, 12.6, 1300.0, 2000.0, 12_400.0, f64::NAN].map(count);
        assert_eq!(said, ["0", "7", "7.4", "13", "1.3K", "2K", "12K", "—"]);
    }

    #[test]
    fn a_day_has_one_number() {
        for (y, m, d) in [
            (1970, 1, 1),
            (2024, 2, 29),
            (2026, 10, 12),
            (2000, 3, 1),
            (1969, 12, 31),
        ] {
            assert_eq!(date(civil(y, m, d)), (y, m, d));
        }
        assert_eq!(parse_day("2026-10-12"), Some(civil(2026, 10, 12)));
        assert_eq!(
            (
                parse_day("2026-02-30"),
                parse_day("2026-1-02"),
                parse_day("+026-01-02")
            ),
            (None, None, None)
        );
        for day in civil(2026, 1, 1)..civil(2027, 1, 1) {
            assert_eq!(crate::words::day(start_of(day)), day);
            assert_eq!(crate::words::day(start_of(day) - 1), day - 1);
        }
    }

    #[test]
    fn a_typed_time_is_read_back_the_same() {
        let at = parse_when(" 2026-10-12 09:30 ").unwrap();
        assert_eq!(field_when(at), "2026-10-12 09:30");
        assert_eq!(parse_when("2026-10-12T09:30"), Some(at));
        assert_eq!(
            parse_when("2026-10-12"),
            Some(start_of(civil(2026, 10, 12)))
        );
        for no in [
            "",
            "yesterday",
            "2026-10-12 24:00",
            "2026-10-12 9:30",
            "2026-10-12 09:3é",
            "2026-13-01",
            "2026-10-1é 09:30",
        ] {
            assert_eq!(parse_when(no), None, "{no}");
        }
    }

    #[test]
    fn a_change_says_its_way_and_whether_it_is_good() {
        let said = |now, before, up, unit| {
            delta(Some(now), Some(before), up, unit).map(|d| (d.text, d.good))
        };
        assert_eq!(
            said(120_000.0, 300_000.0, false, Unit::Ms),
            Some(("↓ 3m".into(), Some(true)))
        );
        assert_eq!(
            said(120_000.0, 130_000.0, false, Unit::Ms),
            Some(("→ no change".into(), None))
        );
        assert_eq!(
            said(51.0, 50.0, true, Unit::Pct),
            Some(("↑ 1 pt".into(), Some(true)))
        );
        assert_eq!(
            said(2.0, 1.5, false, Unit::Count),
            Some(("↑ 0.5".into(), Some(false)))
        );
        assert_eq!(delta(None, Some(1.0), true, Unit::Count), None);
    }
}
