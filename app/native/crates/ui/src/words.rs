//! When, in words. Times are ms since 1970; `h24` is the system's clock.

use rune::LocalTime;

const DAYS: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
pub(crate) const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// Days since 1970 on the local calendar, so that two times are compared by day.
pub fn day(at: i64) -> i64 {
    let t = LocalTime::at(at);
    let (y, m) = (i64::from(t.year), i64::from(t.month));
    let y = if m <= 2 { y - 1 } else { y };
    let year = y.rem_euclid(400);
    let of_year = (153 * ((m + 9) % 12) + 2) / 5 + i64::from(t.day) - 1;
    y.div_euclid(400) * 146_097 + year * 365 + year / 4 - year / 100 + of_year - 719_468
}

pub(crate) fn weekday(at: i64) -> &'static str {
    DAYS[(day(at) + 3).rem_euclid(7) as usize]
}

pub(crate) fn date(at: i64, now: i64) -> String {
    let (t, n) = (LocalTime::at(at), LocalTime::at(now));
    let month = MONTHS[usize::from(t.month as u8 - 1) % 12];
    if t.year == n.year {
        format!("{} {month}", t.day)
    } else {
        format!("{} {month} {:02}", t.day, t.year.rem_euclid(100))
    }
}

/// "9:14 AM", or "09:14".
pub fn clock(at: i64, h24: bool) -> String {
    let t = LocalTime::at(at);
    if h24 {
        return format!("{:02}:{:02}", t.hour, t.minute);
    }
    let half = if t.hour < 12 { "AM" } else { "PM" };
    format!("{}:{:02} {half}", (t.hour + 11) % 12 + 1, t.minute)
}

/// As a list of chats says it: "9:14 AM" today, "Yesterday", "Tue" this week, else "3 Nov".
pub fn short(at: i64, now: i64, h24: bool) -> String {
    match day(now) - day(at) {
        ..=0 => clock(at, h24),
        1 => "Yesterday".into(),
        2..=6 => weekday(at).into(),
        _ => date(at, now),
    }
}

/// As a search says it: the clock today, "3 Nov" this year, else "3 Nov 2025".
pub fn when(at: i64, now: i64, h24: bool) -> String {
    let (t, n) = (LocalTime::at(at), LocalTime::at(now));
    match (day(at) == day(now), t.year == n.year) {
        (true, _) => clock(at, h24),
        (_, true) => date(at, now),
        _ => format!(
            "{} {} {}",
            t.day,
            MONTHS[usize::from(t.month as u8 - 1) % 12],
            t.year
        ),
    }
}

/// Over the messages of a day: the day and the clock, "Today 8:21 AM".
#[allow(dead_code)] // the chat takes it next
pub fn day_line(at: i64, now: i64, h24: bool) -> String {
    let day = match day(now) - day(at) {
        ..=0 => "Today".into(),
        1 => "Yesterday".into(),
        _ => format!("{} {}", weekday(at), date(at, now)),
    };
    format!("{day} {}", clock(at, h24))
}

/// The first moment of the next local day: when "Today" has to be said anew.
pub fn midnight(now: i64) -> i64 {
    let t = LocalTime::at(now);
    let today = (i64::from(t.hour) * 60 + i64::from(t.minute)) * 60 + i64::from(t.second);
    now - now.rem_euclid(1000) + (86_400 - today) * 1000
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_day_is_the_calendars() {
        let t = LocalTime::at(1_792_400_587_195);
        assert_eq!(
            day(1_792_400_587_195 + 86_400_000) - day(1_792_400_587_195),
            1
        );
        let at = 1_792_400_587_195 - i64::from(t.hour) * 3_600_000;
        assert_eq!(day(at), day(1_792_400_587_195));
        // 19 October 2026 is a Monday.
        assert_eq!((weekday(at), date(at, at).as_str()), ("Mon", "19 Oct"));
        assert_eq!(day(midnight(at)), day(at) + 1);
        assert_eq!(day(midnight(at) - 1), day(at));
    }
}
