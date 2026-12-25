//! A cron of five fields in plain words, as a schedule's preview. The hub decides what runs, and what it can't read is
//! refused here too, before the save: lists, ranges, steps, names of months and days, 7 for Sunday and `@daily`'s like.
//! When both day fields are set, either one matches; both have to when one of them begins with a star, as `*/2` does.

const MACROS: [(&str, &str); 7] = [
    ("@yearly", "0 0 1 1 *"),
    ("@annually", "0 0 1 1 *"),
    ("@monthly", "0 0 1 * *"),
    ("@weekly", "0 0 * * 0"),
    ("@daily", "0 0 * * *"),
    ("@midnight", "0 0 * * *"),
    ("@hourly", "0 * * * *"),
];

const MONTHS: [&str; 12] = [
    "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November",
    "December",
];
pub(super) const DAYS: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

struct Spec {
    name: &'static str,
    min: u32,
    max: u32,
    /// Known by their first three letters too, the first of them being `min`.
    names: &'static [&'static str],
}

const FIELDS: [Spec; 5] = [
    spec("minute", 0, 59, &[]),
    spec("hour", 0, 23, &[]),
    spec("day of month", 1, 31, &[]),
    spec("month", 1, 12, &MONTHS),
    spec("day of week", 0, 7, &DAYS),
];

const fn spec(name: &'static str, min: u32, max: u32, names: &'static [&'static str]) -> Spec {
    Spec { name, min, max, names }
}

fn digits(raw: &str) -> bool {
    !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit())
}

fn value(raw: &str, spec: &Spec) -> Result<u32, String> {
    let named = spec.names.iter().position(|n| n[..3].eq_ignore_ascii_case(raw));
    if let Some(at) = named {
        return Ok(at as u32 + spec.min);
    }
    if !digits(raw) {
        return Err(format!("'{raw}' is not a valid {}", spec.name));
    }
    let n = raw.parse().ok().filter(|n| (spec.min..=spec.max).contains(n));
    n.ok_or_else(|| format!("{} {raw} is outside {}-{}", spec.name, spec.min, spec.max))
}

/// What it matches, in order.
fn field(text: &str, spec: &Spec) -> Result<Vec<u32>, String> {
    let mut out = Vec::new();
    for item in text.split(',') {
        let mut parts = item.split('/');
        let (range, step) = (parts.next().unwrap_or_default(), parts.next());
        if range.is_empty() || parts.next().is_some() {
            return Err(format!("'{item}' is not a valid {}", spec.name));
        }
        let by = match step {
            None => 1,
            Some(raw) => {
                let by = if digits(raw) { raw.parse().unwrap_or(u32::MAX) } else { 0 };
                if by == 0 {
                    return Err(format!("'{raw}' is not a valid step for {}", spec.name));
                }
                by
            }
        };
        let (lo, hi) = if range == "*" {
            (spec.min, spec.max)
        } else if let Some((a, b)) = range.split_once('-') {
            let (lo, hi) = (value(a, spec)?, value(b, spec)?);
            if lo > hi {
                return Err(format!("'{range}' runs backwards"));
            }
            (lo, hi)
        } else {
            let lo = value(range, spec)?;
            (lo, if step.is_some() { spec.max } else { lo })
        };
        out.extend((lo..=hi).step_by(by as usize));
    }
    out.sort_unstable();
    out.dedup();
    Ok(out)
}

/// "a, b and c".
fn list(items: impl IntoIterator<Item = String>) -> String {
    let mut items: Vec<String> = items.into_iter().collect();
    match items.pop() {
        Some(last) if !items.is_empty() => format!("{} and {last}", items.join(", ")),
        last => last.unwrap_or_default(),
    }
}

/// The step of 0, n, 2n and so on up to `max`.
fn step_of(values: &[u32], max: u32) -> Option<u32> {
    let [0, n, ..] = *values else { return None };
    let even = values.iter().zip(0..).all(|(v, i)| *v == i * n);
    (even && values.last()? + n > max).then_some(n)
}

/// Three or more in a row, as their first and last: Monday to Friday.
fn run(values: &[u32]) -> Option<(u32, u32)> {
    let (first, last) = (*values.first()?, *values.last()?);
    (values.len() >= 3 && (last - first + 1) as usize == values.len()).then_some((first, last))
}

fn times(minutes: &[u32], hours: &[u32]) -> String {
    let every_hour = hours.len() == 24;
    if minutes.len() == 60 && every_hour {
        return "every minute".into();
    }
    let step = step_of(minutes, 59);
    if let Some(n) = step.filter(|_| every_hour) {
        return format!("every {n} minutes");
    }
    if let [m] = *minutes {
        let past = |what: String| if m == 0 { what } else { format!("{what} at {m:02} past") };
        if every_hour {
            return past("every hour".into());
        }
        if let Some(n) = step_of(hours, 23) {
            return past(format!("every {n} hours"));
        }
        if hours.len() <= 6 {
            return format!("at {}", list(hours.iter().map(|h| format!("{h:02}:{m:02}"))));
        }
        if let Some((from, to)) = run(hours) {
            return format!("every hour from {from:02}:{m:02} to {to:02}:{m:02}");
        }
    }
    let at = match step {
        Some(n) => format!("every {n} minutes"),
        None => format!("at minute {}", list(minutes.iter().map(u32::to_string))),
    };
    if every_hour {
        return at;
    }
    match run(hours) {
        Some((from, to)) => format!("{at}, from {from:02}:00 to {to:02}:59"),
        None => format!("{at} past hour {}", list(hours.iter().map(u32::to_string))),
    }
}

fn weekdays(days: &[u32]) -> String {
    let name = |d: &u32| DAYS[*d as usize % 7].to_string();
    match (run(days), days) {
        (Some((from, to)), _) => format!("{} to {}", name(&from), name(&to)),
        (_, [0, 6]) => "on weekends".into(),
        _ => format!("on {}", list(days.iter().map(name))),
    }
}

fn month_days(days: &[u32]) -> String {
    match days {
        [day] => format!("on day {day} of the month"),
        _ => format!("on days {} of the month", list(days.iter().map(u32::to_string))),
    }
}

/// The cron in words, or why it doesn't read.
pub(super) fn words(cron: &str) -> Result<String, String> {
    let cron = cron.trim();
    let whole = MACROS.iter().find(|(name, _)| name.eq_ignore_ascii_case(cron));
    let parts: Vec<&str> = whole.map_or(cron, |(_, c)| c).split_whitespace().collect();
    if parts.len() != 5 {
        return Err("Give five fields: minute, hour, day of month, month, day of week.".into());
    }
    let read = |i: usize| field(parts[i], &FIELDS[i]).map_err(|why| format!("{}.", capital(&why)));
    let (minutes, hours, of_month, months, of_week) = (read(0)?, read(1)?, read(2)?, read(3)?, read(4)?);
    let mut week: Vec<u32> = of_week.iter().map(|d| d % 7).collect();
    week.sort_unstable();
    week.dedup();
    let when = times(&minutes, &hours);
    let either = !parts[2].starts_with('*') && !parts[4].starts_with('*');
    let days = match (of_month.len() < 31, week.len() < 7) {
        (true, true) if either => Some(format!("{} or {}", month_days(&of_month), weekdays(&week))),
        (true, true) => Some(format!("{}, only {}", weekdays(&week), month_days(&of_month))),
        // One of the two is every day.
        (true, false) | (false, true) if either => None,
        (true, false) => Some(month_days(&of_month)),
        (false, true) => Some(weekdays(&week)),
        (false, false) => None,
    };
    let name = |m: &u32| MONTHS[(*m as usize - 1) % 12].to_string();
    let months = (months.len() < 12).then(|| format!("in {}", list(months.iter().map(name))));
    let daily = days.is_none() && months.is_none() && when.starts_with("at ");
    let when = if daily { format!("every day {when}") } else { when };
    let all: Vec<String> = [Some(when), days, months].into_iter().flatten().collect();
    Ok(capital(&all.join(", ")))
}

/// Its first letter a capital.
pub(super) fn capital(words: &str) -> String {
    let mut all = words.chars();
    all.next().map_or_else(String::new, |c| c.to_uppercase().chain(all).collect())
}

#[cfg(test)]
mod tests {
    use super::words;

    #[test]
    fn a_cron_reads_as_a_person_would_say_it() {
        for (cron, says) in [
            ("* * * * *", "Every minute"),
            ("*/15 * * * *", "Every 15 minutes"),
            ("0 * * * *", "Every hour"),
            ("@hourly", "Every hour"),
            ("30 * * * *", "Every hour at 30 past"),
            ("0 */6 * * *", "Every 6 hours"),
            ("5 */6 * * *", "Every 6 hours at 05 past"),
            ("0 9 * * *", "Every day at 09:00"),
            ("0 9 * * 1-5", "At 09:00, Monday to Friday"),
            ("0 9 * * MON-fri", "At 09:00, Monday to Friday"),
            ("0 9,12,18 * * 1", "At 09:00, 12:00 and 18:00, on Monday"),
            ("0 10 * * 6,7", "At 10:00, on weekends"),
            ("0 8-18 * * *", "Every hour from 08:00 to 18:00"),
            ("*/10 8-18 * * *", "Every 10 minutes, from 08:00 to 18:59"),
            ("1,2 3,9 * * *", "Every day at minute 1 and 2 past hour 3 and 9"),
            ("0 8 1 * *", "At 08:00, on day 1 of the month"),
            ("0 8 1,15 jan,jul *", "At 08:00, on days 1 and 15 of the month, in January and July"),
            ("0 8 1 * 1", "At 08:00, on day 1 of the month or on Monday"),
            ("0 9 1-31 * 1", "Every day at 09:00"),
            ("0 9 */10 * *", "At 09:00, on days 1, 11, 21 and 31 of the month"),
            ("0 9 * * */2", "At 09:00, on Sunday, Tuesday, Thursday and Saturday"),
            ("0 9 */10 * 1", "At 09:00, on Monday, only on days 1, 11, 21 and 31 of the month"),
            ("0 9 1,15 * */3", "At 09:00, on Sunday, Wednesday and Saturday, only on days 1 and 15 of the month"),
            ("0 0 * * 0-7", "Every day at 00:00"),
            ("@Weekly", "At 00:00, on Sunday"),
        ] {
            assert_eq!(words(cron).as_deref(), Ok(says), "{cron}");
        }
    }

    #[test]
    fn what_the_hub_would_refuse_is_said_first() {
        for (cron, why) in [
            ("", "Give five fields: minute, hour, day of month, month, day of week."),
            ("0 9 * *", "Give five fields: minute, hour, day of month, month, day of week."),
            ("0 x * * *", "'x' is not a valid hour."),
            ("77 * * * *", "Minute 77 is outside 0-59."),
            ("0 99999999999 * * *", "Hour 99999999999 is outside 0-23."),
            ("0 0 0 * *", "Day of month 0 is outside 1-31."),
            ("0 5-1 * * *", "'5-1' runs backwards."),
            ("*/0 * * * *", "'0' is not a valid step for minute."),
            ("0 1/2/3 * * *", "'1/2/3' is not a valid hour."),
            ("0 1- * * *", "'' is not a valid hour."),
        ] {
            assert_eq!(words(cron), Err(why.into()), "{cron}");
        }
    }
}
