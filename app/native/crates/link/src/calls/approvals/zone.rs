//! What a clock in a time zone says, from the computer's own time zone files: only for a calendar event whose start
//! moves, whose new end Google works out and the card has to show. No answer is fine: the card then says the start alone.

use std::path::Path;

pub struct Zone {
    /// When each offset begins, in seconds since 1970, and the offset from UTC in seconds.
    changes: Vec<(i64, i64)>,
    first: i64,
    /// The rule after the last change.
    rest: Option<Rule>,
}

struct Rule {
    standard: i64,
    /// The summer offset, when it starts and when it ends.
    summer: Option<(i64, Change, Change)>,
}

/// `M3.5.0/1`: the month, the week (5 is the last), the weekday from Sunday, and the clock's time in seconds.
#[derive(Clone, Copy)]
struct Change {
    month: i64,
    week: i64,
    weekday: i64,
    at: i64,
}

impl Zone {
    /// `Europe/London`. The name comes from what a bot sends, so only a plain one is looked up.
    pub fn named(name: &str) -> Option<Self> {
        if name == "UTC" || name == "Etc/UTC" {
            return Some(Self {
                changes: Vec::new(),
                first: 0,
                rest: Some(Rule {
                    standard: 0,
                    summer: None,
                }),
            });
        }
        let plain = |part: &str| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'+'))
        };
        if name.len() > 64 || !name.split('/').all(plain) {
            return None;
        }
        let file = Path::new("/usr/share/zoneinfo").join(name);
        // A real one is a few KB.
        if std::fs::metadata(&file)
            .ok()
            .is_none_or(|m| !m.is_file() || m.len() > 100_000)
        {
            return None;
        }
        Self::read(&std::fs::read(file).ok()?)
    }

    /// A TZif file (RFC 9636), its 64-bit part.
    fn read(file: &[u8]) -> Option<Self> {
        let part = |at: usize| -> Option<[usize; 6]> {
            let head = file.get(at..at + 44)?;
            if &head[..4] != b"TZif" || head[4] < b'2' {
                return None;
            }
            let count = |i: usize| {
                u32::from_be_bytes([head[i], head[i + 1], head[i + 2], head[i + 3]]) as usize
            };
            let counts = [20, 24, 28, 32, 36, 40].map(count);
            counts.iter().all(|&n| n < 100_000).then_some(counts)
        };
        let [utc, std, leaps, times, types, chars] = part(0)?;
        let second = 44 + times * 5 + types * 6 + chars + leaps * 8 + std + utc;
        let [utc, std, leaps, times, types, chars] = part(second)?;
        let body = file.get(second + 44..)?;
        let kinds = body.get(times * 9..times * 9 + types * 6)?;
        let offset = |kind: usize| -> Option<i64> {
            let at = kinds.get(kind * 6..kind * 6 + 4)?;
            Some(i64::from(i32::from_be_bytes([at[0], at[1], at[2], at[3]])))
        };
        let changes = (0..times)
            .map(|i| {
                let mut at = [0; 8];
                at.copy_from_slice(body.get(i * 8..i * 8 + 8)?);
                Some((
                    i64::from_be_bytes(at),
                    offset(usize::from(*body.get(times * 8 + i)?))?,
                ))
            })
            .collect::<Option<Vec<_>>>()?;
        let foot = body.get(times * 9 + types * 6 + chars + leaps * 12 + std + utc..)?;
        let foot = std::str::from_utf8(foot).ok()?.trim_matches('\n');
        Some(Self {
            changes,
            first: offset(0)?,
            rest: Rule::read(foot),
        })
    }

    /// The offset from UTC at `at`, in seconds; none where the file doesn't say.
    pub fn offset(&self, at: i64) -> Option<i64> {
        match self.changes.partition_point(|&(from, _)| from <= at) {
            n if n == self.changes.len() => self.rest.as_ref().map(|rule| rule.offset(at)),
            0 => Some(self.first),
            n => Some(self.changes[n - 1].1),
        }
    }
}

impl Rule {
    /// `GMT0BST,M3.5.0/1,M10.5.0`, as every place's rule is written today; any other form is none.
    fn read(text: &str) -> Option<Self> {
        let mut parts = text.split(',');
        let mut names = parts.next()?;
        let standard = -offset_after_name(&mut names)?;
        if names.is_empty() {
            return parts.next().is_none().then_some(Self {
                standard,
                summer: None,
            });
        }
        let after = {
            let mut only = names;
            name(&mut only)?;
            if only.is_empty() {
                standard + 3600
            } else {
                -offset_after_name(&mut names)?
            }
        };
        let (from, to) = (Change::read(parts.next()?)?, Change::read(parts.next()?)?);
        Some(Self {
            standard,
            summer: Some((after, from, to)),
        })
    }

    fn offset(&self, at: i64) -> i64 {
        let Some((summer, from, to)) = self.summer else {
            return self.standard;
        };
        let year = civil((at + self.standard).div_euclid(86_400)).0;
        let (from, to) = (from.of(year) - self.standard, to.of(year) - summer);
        // South of the equator summer runs over the new year.
        let on = if from < to {
            (from..to).contains(&at)
        } else {
            !(to..from).contains(&at)
        };
        if on { summer } else { self.standard }
    }
}

impl Change {
    fn read(text: &str) -> Option<Self> {
        let (day, at) = text.split_once('/').unwrap_or((text, "2"));
        let mut parts = day
            .strip_prefix('M')?
            .split('.')
            .map(|n| n.parse::<i64>().ok());
        let (month, week, weekday) = (parts.next()??, parts.next()??, parts.next()??);
        let sound =
            (1..=12).contains(&month) && (1..=5).contains(&week) && (0..=6).contains(&weekday);
        (sound && parts.next().is_none()).then_some(Self {
            month,
            week,
            weekday,
            at: seconds(at)?,
        })
    }

    /// Seconds since 1970 on the clock of the place.
    fn of(self, year: i64) -> i64 {
        let first = days(year, self.month, 1);
        let to = (self.weekday - weekday(first)).rem_euclid(7);
        let next = if self.month == 12 {
            days(year + 1, 1, 1)
        } else {
            days(year, self.month + 1, 1)
        };
        let mut day = first + to + (self.week - 1) * 7;
        if day >= next {
            day -= 7;
        }
        day * 86_400 + self.at
    }
}

/// Takes a zone's short name off the front: letters, or anything in `<>`.
fn name(text: &mut &str) -> Option<()> {
    let end = match text.strip_prefix('<') {
        Some(rest) => rest.find('>')? + 2,
        None => text
            .find(|c: char| !c.is_ascii_alphabetic())
            .unwrap_or(text.len()),
    };
    *text = &text[end..];
    (end > 0).then_some(())
}

fn offset_after_name(text: &mut &str) -> Option<i64> {
    name(text)?;
    let end = text
        .find(|c: char| !(c.is_ascii_digit() || matches!(c, '+' | '-' | ':')))
        .unwrap_or(text.len());
    let at = seconds(&text[..end])?;
    *text = &text[end..];
    Some(at)
}

/// `5`, `-2:30`, `+1:00:00`.
fn seconds(text: &str) -> Option<i64> {
    let (sign, text) = match text.strip_prefix('-') {
        Some(rest) => (-1, rest),
        None => (1, text.strip_prefix('+').unwrap_or(text)),
    };
    let mut sum = 0;
    let mut unit = 3600;
    for part in text.split(':') {
        let n = part.parse::<u16>().ok()?;
        sum += i64::from(n) * unit;
        unit /= 60;
    }
    Some(sign * sum)
}

/// Days since 1970 of a day of the calendar.
pub fn days(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let of_era = y.rem_euclid(400);
    let of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    era * 146_097 + of_era * 365 + of_era / 4 - of_era / 100 + of_year - 719_468
}

/// The year, month and day of `days` since 1970.
pub fn civil(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let of_era = z.rem_euclid(146_097);
    let years = (of_era - of_era / 1460 + of_era / 36_524 - of_era / 146_096) / 365;
    let of_year = of_era - (365 * years + years / 4 - years / 100);
    let m = (5 * of_year + 2) / 153;
    let month = if m < 10 { m + 3 } else { m - 9 };
    (
        years + era * 400 + i64::from(month <= 2),
        month,
        of_year - (153 * m + 2) / 5 + 1,
    )
}

/// From Sunday, 0.
pub fn weekday(days: i64) -> i64 {
    (days + 4).rem_euclid(7)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn days_go_there_and_back() {
        for day in (-800_000..800_000).step_by(17) {
            let (y, m, d) = civil(day);
            assert_eq!(days(y, m, d), day);
        }
        assert_eq!((days(1970, 1, 1), weekday(0)), (0, 4));
        assert_eq!(civil(days(2028, 2, 29)), (2028, 2, 29));
    }

    #[test]
    fn a_rule_says_the_offset_of_any_year() {
        let london = Rule::read("GMT0BST,M3.5.0/1,M10.5.0").unwrap();
        let at = |y, m, d, h: i64| days(y, m, d) * 86_400 + h * 3600;
        assert_eq!(london.offset(at(2026, 3, 29, 0)), 0);
        assert_eq!(london.offset(at(2026, 3, 29, 1)), 3600);
        assert_eq!(london.offset(at(2026, 10, 25, 0)), 3600);
        assert_eq!(london.offset(at(2026, 10, 25, 1)), 0);
        let sydney = Rule::read("AEST-10AEDT,M10.1.0,M4.1.0/3").unwrap();
        assert_eq!(sydney.offset(at(2026, 1, 1, 0)), 11 * 3600);
        assert_eq!(sydney.offset(at(2026, 7, 1, 0)), 10 * 3600);
        assert_eq!(Rule::read("<+0330>-3:30").unwrap().offset(0), 12_600);
        for wrong in [
            "",
            "GMT",
            "GMT0BST",
            "GMT0BST,J60,J300",
            "GMT0BST,M13.1.0,M4.1.0",
        ] {
            assert!(Rule::read(wrong).is_none(), "{wrong}");
        }
    }

    #[test]
    fn a_name_that_is_no_zones_reads_no_file() {
        for name in [
            "",
            "/etc/passwd",
            "../../../etc/passwd",
            "Europe/../../x",
            "Europe/",
            "zone.tab",
            "Europe",
            "No/Such",
        ] {
            assert!(Zone::named(name).is_none(), "{name}");
        }
        assert!(Zone::read(b"TZif2").is_none());
    }

    #[test]
    fn utc_has_zero_offset() {
        for name in ["UTC", "Etc/UTC"] {
            let z = Zone::named(name).expect(name);
            assert_eq!(z.offset(0), Some(0));
            assert_eq!(z.offset(1_797_840_000), Some(0));
        }
    }
}
