//! Numbers, units and dates as today's app writes them (its shared/reportBlocks/format.ts).

const BEFORE: [&str; 4] = ["$", "€", "£", "¥"];
const TIGHT: [&str; 6] = ["%", "×", "x", "K", "M", "B"];

/// At most `places` decimals, half away from zero, no trailing zeros, thousands apart, a true minus.
pub fn plain(v: f64, places: usize) -> String {
    if !v.is_finite() {
        return "–".into();
    }
    // A tie is a number that ends in a 5 exactly: `format!` would round it to the even side.
    let a = v.abs();
    let half = a * 2f64.powi(places as i32 + 1);
    let a = if half % 2.0 == 1.0 { a.next_up() } else { a };
    let fixed = format!("{a:.places$}");
    let (whole, rest) = fixed.split_once('.').unwrap_or((&fixed, ""));
    let rest = rest.trim_end_matches('0');
    let minus = v < 0.0 && fixed.bytes().any(|b| matches!(b, b'1'..=b'9'));
    let mut out = String::from(if minus { "−" } else { "" });
    for (i, c) in whole.chars().enumerate() {
        if i > 0 && (whole.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    if !rest.is_empty() {
        out.push('.');
        out.push_str(rest);
    }
    out
}

/// About three figures: 1.25, 12.5, 125.
fn places(a: f64) -> usize {
    match a {
        a if a >= 100.0 => 0,
        a if a >= 10.0 => 1,
        _ => 2,
    }
}

/// How a number this large is shortened.
fn scale(a: f64) -> (f64, &'static str) {
    match a {
        a if a >= 1e9 => (1e9, "B"),
        a if a >= 1e6 => (1e6, "M"),
        a if a >= 1e4 => (1e3, "K"),
        _ => (1.0, ""),
    }
}

/// In full under 10,000 (9,800 · 182 · 3.4), then 48.2K, 13.5M, 1.2B.
pub fn compact(v: f64) -> String {
    let (by, end) = scale(v.abs());
    plain(v / by, places(v.abs() / by)) + end
}

fn part_of_it(unit: &str) -> bool {
    BEFORE.contains(&unit) || TIGHT.contains(&unit)
}

/// 72%, $4.2K, 182 ms, 13.5M tokens.
pub fn with(said: String, unit: &str) -> String {
    if unit.is_empty() {
        said
    } else if BEFORE.contains(&unit) {
        match said.strip_prefix('−') {
            Some(rest) => format!("−{unit}{rest}"),
            None => format!("{unit}{said}"),
        }
    } else if TIGHT.contains(&unit) {
        said + unit
    } else {
        format!("{said} {unit}")
    }
}

/// As a label reads it.
pub fn short(v: f64, unit: &str) -> String {
    with(compact(v), unit)
}

/// As a table's cell and a readout read it.
pub fn full(v: f64, unit: &str) -> String {
    with(plain(v, if v.abs() >= 1000.0 { 0 } else { 2 }), unit)
}

/// A tick of an axis whose largest is `top`: all in one scale (0 · 2.5K · 5K · 10K), and with the unit only when it is
/// read as part of the number.
pub fn tick(v: f64, unit: &str, top: f64) -> String {
    let (by, end) = scale(top.abs());
    let said = if by == 1.0 {
        compact(v)
    } else {
        plain(v / by, 2) + if v == 0.0 { "" } else { end }
    };
    if part_of_it(unit) { with(said, unit) } else { said }
}

/// Whether an axis says its unit once over its ticks.
pub fn unit_apart(unit: &str) -> bool {
    !unit.is_empty() && !part_of_it(unit)
}

const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// Labels that are all days (2026-09-28) or all months (2026-09), in order.
#[derive(Debug, PartialEq)]
pub struct Dates {
    pub days: Vec<i64>,
    pub monthly: bool,
    /// On the axis: "Sep 28", "Sep", or "Sep '25" for months of several years.
    pub short: Vec<String>,
    /// In a readout: "Sep 28, 2026".
    pub long: Vec<String>,
}

/// Days since 1970 (Howard Hinnant's algorithm).
fn day(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let of = y - era * 400;
    let days = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    era * 146_097 + of * 365 + of / 4 - of / 100 + days - 719_468
}

fn date(s: &str) -> Option<(i64, usize, Option<i64>)> {
    let mut parts = s.split('-').map(|p| p.bytes().all(|b| b.is_ascii_digit()).then_some(p));
    let mut next = |long: usize| parts.next().map(|p| p.filter(|p| p.len() == long)?.parse::<i64>().ok());
    let (y, m) = (next(4)??, next(2)??);
    let d = match next(2) {
        None => None,
        Some(d) => Some(d.filter(|d| (1..=31).contains(d))?),
    };
    (parts.next().is_none() && (1..=12).contains(&m)).then_some((y, m as usize - 1, d))
}

pub fn dates(x: &[String]) -> Option<Dates> {
    let all: Vec<_> = x.iter().map(|s| date(s)).collect::<Option<_>>()?;
    let monthly = all.first()?.2.is_none();
    let days: Vec<_> = all.iter().map(|(y, m, d)| day(*y, *m as i64 + 1, d.unwrap_or(1))).collect();
    let even = all.len() > 1
        && all.iter().all(|(_, _, d)| d.is_none() == monthly)
        && days.windows(2).all(|w| w[0] < w[1]);
    if !even {
        return None;
    }
    let years = all.iter().any(|(y, ..)| *y != all[0].0);
    let short = all.iter().map(|(y, m, d)| match d {
        Some(d) => format!("{} {d}", MONTHS[*m]),
        None if years => format!("{} '{:02}", MONTHS[*m], y % 100),
        None => MONTHS[*m].into(),
    });
    let long = all.iter().map(|(y, m, d)| match d {
        Some(d) => format!("{} {d}, {y}", MONTHS[*m]),
        None => format!("{} {y}", MONTHS[*m]),
    });
    Some(Dates { short: short.collect(), long: long.collect(), days, monthly })
}

/// The ranges a dated chart offers (4W · 8W · All), each so many of its last points, the last one every point; none
/// when there is no choice to make.
pub fn ranges(dates: Option<&Dates>) -> Vec<(String, usize)> {
    let Some(dates) = dates.filter(|d| d.days.len() >= 6) else {
        return Vec::new();
    };
    let n = dates.days.len();
    let mut gaps: Vec<i64> = dates.days.windows(2).map(|w| w[1] - w[0]).collect();
    gaps.sort_unstable();
    let step = gaps[gaps.len() / 2];
    let (end, sizes): (&str, &[usize]) = if dates.monthly || step >= 27 {
        ("M", &[3, 6, 12, 24])
    } else if step >= 6 {
        ("W", &[4, 8, 12, 26, 52])
    } else {
        ("D", &[7, 14, 30, 90])
    };
    let fits: Vec<usize> = sizes.iter().copied().filter(|s| s * 3 <= n * 2).collect();
    if fits.is_empty() {
        return Vec::new();
    }
    let all = if n <= 104 && end != "D" { format!("{n}{end}") } else { "All".into() };
    let last = fits.iter().skip(fits.len().saturating_sub(3));
    last.map(|s| (format!("{s}{end}"), *s)).chain([(all, n)]).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_read_as_in_todays_app() {
        // Each pair printed by today's format.ts.
        for (v, said) in [
            (9_800.0, "9,800"),
            (182.5, "183"),
            (2.675, "2.67"),
            (0.125, "0.13"),
            (12.25, "12.3"),
            (48_210.0, "48.2K"),
            (13_520_000.0, "13.5M"),
            (1.2e9, "1.2B"),
            (-3.0, "−3"),
            (-0.001, "0"),
            (1_240.0, "1,240"),
        ] {
            assert_eq!(compact(v), said);
        }
        assert_eq!(full(141_082.0, ""), "141,082");
        assert_eq!(full(-12.345, "$"), "−$12.35");
        assert_eq!(short(4_200.0, "ms"), "4,200 ms");
        assert_eq!(short(1.7, "×"), "1.7×");
        let ticks = [0.0, 2_500.0, 5_000.0, 10_000.0].map(|v| tick(v, "$", 10_000.0));
        assert_eq!(ticks, ["$0", "$2.5K", "$5K", "$10K"]);
        assert_eq!(tick(200.0, "ms", 800.0), "200");
        assert!(unit_apart("ms") && !unit_apart("%") && !unit_apart(""));
    }

    fn all(x: &[&str]) -> Option<Dates> {
        dates(&x.iter().map(|s| (*s).into()).collect::<Vec<_>>())
    }

    #[test]
    fn labels_that_are_days_or_months_read_as_dates() {
        let got = all(&["2026-09-28", "2026-10-05"]).unwrap();
        assert_eq!((got.days[1] - got.days[0], got.days[0]), (7, 20_724));
        assert_eq!((&*got.short[0], &*got.long[1]), ("Sep 28", "Oct 5, 2026"));
        assert_eq!(all(&["2025-12", "2026-01"]).unwrap().short, ["Dec '25", "Jan '26"]);
        assert_eq!(all(&["2026-01", "2026-02"]).unwrap().short, ["Jan", "Feb"]);
        for not in [&["2026-09-28"][..], &["2026-09-28", "2026-09"], &["2026-02", "2026-01"], &["2026-13", "2027-01"], &["Mon", "Tue"], &["2026-9-1", "2026-9-2"]] {
            assert_eq!(all(not), None);
        }
    }

    #[test]
    fn a_dated_chart_offers_ranges() {
        let weeks = |n: i64| Dates { days: (0..n).map(|i| i * 7).collect(), monthly: false, short: vec![], long: vec![] };
        let said = |d: &Dates| ranges(Some(d)).into_iter().map(|(s, _)| s).collect::<Vec<_>>();
        assert_eq!(said(&weeks(12)), ["4W", "8W", "12W"]);
        assert_eq!(said(&weeks(5)), [""; 0]);
        assert_eq!(said(&weeks(120)), ["12W", "26W", "52W", "All"]);
        let daily = Dates { days: (0..40).collect(), ..weeks(0) };
        assert_eq!(said(&daily), ["7D", "14D", "All"]);
        assert!(ranges(None).is_empty());
    }
}
