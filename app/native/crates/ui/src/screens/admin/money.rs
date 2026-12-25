//! Cents, hours and days as Billing words them (today's app: src/shared/billing.ts). Days are the service's, in UTC.
use link::calls::admin::{Billing, Free};

use crate::words::MONTHS;

const DAY: i64 = 86_400_000;

/// Thousands apart: "12,400".
pub fn grouped(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// What stands before an amount.
pub fn unit(currency: &str) -> String {
    if currency.eq_ignore_ascii_case("usd") {
        "$".into()
    } else {
        currency.to_uppercase()
    }
}

/// Whole dollars without cents, "$20", else to the cent, "$12.40"; below zero with a minus.
pub fn money(cents: i64, currency: &str) -> String {
    let sign = if cents < 0 { "\u{2212}" } else { "" };
    let abs = cents.unsigned_abs();
    let unit = match unit(currency) {
        it if it == "$" => it,
        it => it + " ",
    };
    let whole = grouped(abs / 100);
    match abs % 100 {
        0 => format!("{sign}{unit}{whole}"),
        rest => format!("{sign}{unit}{whole}.{rest:02}"),
    }
}

/// Of the calendar, in UTC: the year, the month from 0, the day.
fn date(at: i64) -> (i64, usize, i64) {
    let z = at.div_euclid(DAY) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month as usize - 1, doy - (153 * mp + 2) / 5 + 1)
}

/// "20 Dec" this year, "20 Dec 2027" another.
pub fn day(at: i64, now: i64) -> String {
    let ((y, m, d), (this, ..)) = (date(at), date(now));
    match y == this {
        true => format!("{d} {}", MONTHS[m]),
        false => format!("{d} {} {y}", MONTHS[m]),
    }
}

/// "2.5 h" under ten hours, "128 h" from there on.
pub fn hours(seconds: u64) -> String {
    let h = seconds as f64 / 3600.0;
    if h >= 10.0 {
        return format!("{} h", grouped(h.round() as u64));
    }
    let tenths = (h * 10.0) as u64;
    match tenths % 10 {
        0 => format!("{} h", tenths / 10),
        part => format!("{}.{part} h", tenths / 10),
    }
}

/// Dollars as typed, in cents: `Ok(None)` for an empty field, an error when it isn't money.
pub fn typed(words: &str) -> Result<Option<u64>, ()> {
    let words = words.trim().trim_start_matches('$').replace(',', "");
    if words.is_empty() {
        return Ok(None);
    }
    let (whole, part) = words.split_once('.').unwrap_or((&words, "0"));
    let digits = |w: &str, most| (1..=most).contains(&w.len()) && w.bytes().all(|c| c.is_ascii_digit());
    if !digits(whole, 7) || !digits(part, 2) {
        return Err(());
    }
    let number = |w: &str| w.parse::<u64>().map_err(|_| ());
    let part = number(part)? * if part.len() == 1 { 10 } else { 1 };
    Ok(Some(number(whole)? * 100 + part))
}

/// As the field shows it: "50", "12.50", empty for none.
pub fn field(cents: Option<u64>) -> String {
    match cents {
        None => String::new(),
        Some(c) if c % 100 == 0 => (c / 100).to_string(),
        Some(c) => format!("{}.{:02}", c / 100, c % 100),
    }
}

/// "$4.10 of $20 this month", or "$4.10 this month" without a limit.
pub fn against(spent: u64, limit: Option<u64>, currency: &str) -> String {
    let spent = money(spent as i64, currency);
    match limit {
        Some(limit) => format!("{spent} of {} this month", money(limit as i64, currency)),
        None => format!("{spent} this month"),
    }
}

/// fleetd's computers are on for this workspace: until then there is nothing to buy or count.
pub fn on(b: &Billing) -> bool {
    b.provided.unwrap_or(true)
}

/// A new workspace's free computer time, while it has had no other credit.
pub fn free(f: &Free, currency: &str, now: i64) -> String {
    let grant = money(f.grant as i64, currency);
    let ends = f.until.map_or(String::new(), |t| format!(" · ends {}", day(t.0, now)));
    if f.left >= f.grant {
        return format!("Free {grant} of computer time{ends}");
    }
    if f.left > 0 {
        let left = money(f.left as i64, currency);
        return format!("{left} of your free {grant} left{ends}");
    }
    match f.until.is_some_and(|t| t.0 <= now) {
        true => format!("Your free {grant} has ended"),
        false => format!("Your free {grant} is used up"),
    }
}

/// How long recordings stay: "Kept 30 days", "Kept 1 year".
pub fn kept(days: u64) -> String {
    let (n, unit) = if days.is_multiple_of(365) { (days / 365, "year") } else { (days, "day") };
    format!("Kept {n} {unit}{}", if n == 1 { "" } else { "s" })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn words_of_money() {
        assert_eq!(money(2000, "usd"), "$20");
        assert_eq!(money(-1_234_050, "usd"), "\u{2212}$12,340.50");
        assert_eq!(money(5, "eur"), "EUR 0.05");
        assert_eq!(against(410, Some(2000), "usd"), "$4.10 of $20 this month");
        assert_eq!((hours(9000), hours(3599), hours(460_800)), ("2.5 h".into(), "0.9 h".into(), "128 h".into()));
        assert_eq!((kept(30), kept(365), kept(730)), ("Kept 30 days".into(), "Kept 1 year".into(), "Kept 2 years".into()));
    }

    #[test]
    fn money_typed() {
        for (words, cents) in [("", None), (" $1,250 ", Some(125_000)), ("12.5", Some(1250)), ("12.50", Some(1250)), ("0", Some(0))] {
            assert_eq!(typed(words), Ok(cents), "{words}");
        }
        for odd in ["x", "1.234", "12.", ".5", "-3", "12345678", "1 2"] {
            assert_eq!(typed(odd), Err(()), "{odd}");
        }
        for cents in [None, Some(5000), Some(1250), Some(5)] {
            assert_eq!(typed(&field(cents)), Ok(cents));
        }
    }

    #[test]
    fn days_are_the_services() {
        // 2026-12-24T23:30Z, 2027-03-01T00:00Z and 2028-02-29T12:00Z.
        let now = 1_798_155_000_000;
        assert_eq!(day(now, now), "24 Dec");
        assert_eq!(day(1_803_859_200_000, now), "1 Mar 2027");
        assert_eq!(day(1_835_438_400_000, now), "29 Feb 2028");
    }
}
