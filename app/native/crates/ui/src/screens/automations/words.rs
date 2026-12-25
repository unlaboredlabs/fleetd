//! What a schedule, a run and a cost are called, and a schedule as it is typed.

use link::calls::automations::{Automation, Every, Kind, Run, Schedule, State, Trigger};
use rune::LocalTime;

use super::cron;
use crate::words::{self, MONTHS};

/// "Mon 19 Oct, 09:00", on this computer's clock.
pub(super) fn when(at: i64, now: i64, h24: bool) -> String {
    format!("{} {}, {}", words::weekday(at), words::date(at, now), words::clock(at, h24))
}

/// 2026-11-03T18:00, with seconds or without: its day, and its hour and minute.
pub(super) fn moment(at: &str) -> Option<(Day, (u32, u32))> {
    let (day, time) = at.trim().split_once('T')?;
    Some((Day::read(day)?, clock(time.get(..5)?)?))
}

/// A day of the calendar, in no zone.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Day {
    pub year: i64,
    pub month: u32,
    pub day: u32,
}

impl Day {
    /// "2026-11-03" or "3 Nov 2026".
    pub fn read(typed: &str) -> Option<Day> {
        let parts: Vec<&str> = typed.split(|c: char| c == '-' || c == ',' || c.is_whitespace()).collect();
        let parts: Vec<&str> = parts.into_iter().filter(|p| !p.is_empty()).collect();
        let [a, b, c] = parts[..] else { return None };
        let named = |word: &str| {
            let start = word.get(..3)?;
            let at = MONTHS.iter().position(|m| m.eq_ignore_ascii_case(start))?;
            Some(at as u32 + 1)
        };
        let (year, month, day) = match (named(a), named(b)) {
            (None, Some(month)) => (c, month, a),
            (Some(month), None) => (c, month, b),
            _ => (a, b.parse().ok()?, c),
        };
        let year = (year.len() == 4).then(|| year.parse().ok())??;
        let day = Day { year, month, day: day.parse().ok()? };
        ((1..=12).contains(&month) && (1..=day.last()).contains(&day.day)).then_some(day)
    }

    /// How many days its month has.
    fn last(self) -> u32 {
        let leap = self.year % 4 == 0 && (self.year % 100 != 0 || self.year % 400 == 0);
        match self.month {
            2 if leap => 29,
            2 => 28,
            4 | 6 | 9 | 11 => 30,
            _ => 31,
        }
    }

    /// Sunday is 0.
    fn weekday(self) -> usize {
        let (m, y) = match self.month {
            1 | 2 => (i64::from(self.month) + 12, self.year - 1),
            m => (i64::from(m), self.year),
        };
        let sum = i64::from(self.day) + (13 * (m + 1)) / 5 + y + y / 4 - y / 100 + y / 400;
        (sum + 6).rem_euclid(7) as usize
    }

    pub fn iso(self) -> String {
        format!("{:04}-{:02}-{:02}", self.year, self.month, self.day)
    }

    /// "3 Nov 2026"
    pub fn words(self) -> String {
        format!("{} {} {}", self.day, MONTHS[self.month as usize - 1], self.year)
    }
}

/// "9", "09:00", "9:30 pm": an hour of the day and its minute.
pub(super) fn clock(typed: &str) -> Option<(u32, u32)> {
    let typed = typed.trim().to_ascii_lowercase();
    let half = typed.strip_suffix("am").map(|t| (t, 0)).or_else(|| typed.strip_suffix("pm").map(|t| (t, 12)));
    let digits = half.map_or(&*typed, |(t, _)| t.trim_end());
    let (h, m) = digits.split_once([':', '.']).unwrap_or((digits, "00"));
    let read = |part: &str, least: usize| {
        let fits = (least..=2).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit());
        fits.then(|| part.parse::<u32>().ok()).flatten()
    };
    let (h, m) = (read(h, 1)?, read(m, 2)?);
    let h = match half {
        Some((_, more)) => (1..=12).contains(&h).then_some(h % 12 + more)?,
        None => h,
    };
    (h < 24 && m < 60).then_some((h, m))
}

/// Appends ` ({zone})` only when `zone` is non-empty and differs from `here`.
fn zoned(words: String, zone: &str, here: &str) -> String {
    let zone = zone.trim();
    if zone.is_empty() || zone == here {
        words
    } else {
        format!("{words} ({zone})")
    }
}

/// "Once, Tue 3 Nov 2026 at 18:00" (plus ` (Europe/Berlin)` when it differs from `here`), on its own zone's clock.
fn once(at: &str, zone: &str, here: &str) -> String {
    let base = match moment(at) {
        Some((day, (h, m))) => {
            let name = &cron::DAYS[day.weekday()][..3];
            format!("Once, {name} {} at {h:02}:{m:02}", day.words())
        }
        None => format!("Once, {at}"),
    };
    zoned(base, zone, here)
}

/// A schedule in words, with its zone when it differs from `here`, or why it doesn't read.
pub(super) fn schedule(s: &Schedule, here: &str) -> Result<String, String> {
    match (&s.at, &s.cron) {
        (Some(at), _) => Ok(once(at, &s.tz, here)),
        (None, cron) => {
            let words = cron::words(cron.as_deref().unwrap_or_default())?;
            Ok(zoned(words, &s.tz, here))
        }
    }
}

/// What starts it, in a line.
pub(super) fn triggers(a: &Automation, here: &str) -> String {
    let mut out = Vec::new();
    if let Some(s) = &a.schedule {
        let raw = || zoned(s.cron.as_deref().unwrap_or_default().into(), &s.tz, here);
        out.push(schedule(s, here).unwrap_or_else(|_| raw()));
    }
    if a.webhook {
        out.push("Webhook".into());
    }
    if out.is_empty() {
        out.push("Run now only".into());
    }
    out.join(" · ")
}

/// Its next run and its last. The next is in this computer's time, and says so when its schedule is in another zone's.
pub(super) fn runs(a: &Automation, here: &str, now: i64, h24: bool) -> String {
    let next = a.next.filter(|_| !a.paused).map(|at| {
        let other = a.schedule.as_ref().is_some_and(|s| s.tz != here);
        let whose = if other { " your time" } else { "" };
        format!("Next run {}{whose} · ", when(at.0, now, h24))
    });
    let last = match &a.last {
        Some(run) => {
            let how = state(&run.state).to_lowercase();
            format!("Last run {}: {how}", when(run.at.0, now, h24))
        }
        None => "Not run yet".into(),
    };
    next.unwrap_or_default() + &last
}

pub(super) fn trigger(t: &Trigger) -> &str {
    match t {
        Trigger::Schedule => "Schedule",
        Trigger::Webhook => "Webhook",
        Trigger::Manual => "Run now",
        other => other.as_str(),
    }
}

/// One of a newer hub's is its own word.
pub(super) fn state(s: &State) -> &str {
    match s {
        State::Running => "Running",
        State::Done => "Done",
        State::Stopped => "Stopped",
        State::Skipped => "Skipped",
        State::Queued => "Queued",
        State::Failed => "Failed",
        other => other.as_str(),
    }
}

/// What a watcher said, why a run was skipped or failed, that it was late, or how much a webhook brought.
pub(super) fn said(run: &Run) -> Option<String> {
    let given = |words: &Option<String>| words.clone().filter(|w| !w.is_empty());
    if let Some(said) = given(&run.said) {
        return Some(said);
    }
    if let Some(why) = given(&run.why) {
        return Some(cron::capital(&why));
    }
    if run.late.is_some() {
        return Some("Missed while the workspace was down; ran once on its return.".into());
    }
    run.bytes.map(|n| format!("Body of {} bytes.", thousands(n)))
}

fn thousands(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// "$0.42", "$0.0042": one look costs that little.
pub(super) fn dollars(usd: f64) -> String {
    match usd {
        0.0 => "$0".into(),
        0.1.. => format!("${usd:.2}"),
        _ => format!("${usd:.4}"),
    }
}

/// A run's cost, when it is known to have one.
pub(super) fn cost(run: &Run) -> Option<String> {
    if run.no_price {
        return Some("No price".into());
    }
    run.cost.filter(|usd| *usd > 0.0).map(dollars)
}

/// What a watcher watches, where a person picks it.
pub(super) fn kind(k: &Kind) -> &str {
    match k {
        Kind::MainCi => "Main's CI",
        Kind::Deploys => "Deploys",
        Kind::Something => "Something else",
        Kind::CheckIn => CHECK_IN,
        other => other.as_str(),
    }
}

/// How often a watcher looks (with its zone for daily watchers when it differs from `here`), and what its last day cost.
pub(super) fn watcher(a: &Automation, here: &str) -> String {
    let every = match a.watch.as_ref().map(|w| &w.every) {
        Some(Every::Quarter) => String::from("Every 15 min"),
        Some(Every::Hour) => String::from("Hourly"),
        Some(Every::Day) => {
            let tz = a.schedule.as_ref().map_or("", |s| s.tz.as_str());
            zoned("Daily at 09:00".into(), tz, here)
        }
        Some(other) => other.as_str().into(),
        None => return String::new(),
    };
    let usage = match &a.day {
        Some(day) if day.runs > 0 && day.no_price && day.cost == 0.0 => "No price".into(),
        Some(day) if day.runs > 0 => {
            format!("{}{} in 24 h", dollars(day.cost), if day.no_price { "+" } else { "" })
        }
        _ if a.last.is_none() => "Not looked yet".into(),
        _ => "$0 in 24 h".into(),
    };
    format!("{every} · {usage}")
}

/// What watchers do: a bot with a repo has software to look at.
pub(super) fn watching(can: Option<&[Kind]>) -> &'static str {
    if can.is_none_or(|can| can.contains(&Kind::MainCi)) {
        "Watchers look at your software on a schedule and say one line in the chat only when something is off."
    } else {
        "Watchers check something on a schedule and say one line in the chat only when it changes."
    }
}

/// What a new watcher can watch: what the hub says this bot can, less what is watched already.
pub(super) fn offered(can: Option<&[Kind]>, have: &[Automation]) -> Vec<Kind> {
    let can = can.unwrap_or(&[Kind::Something]);
    let taken = |k: &Kind| have.iter().any(|a| a.watch.as_ref().is_some_and(|w| w.kind == *k));
    let all = [Kind::MainCi, Kind::Deploys, Kind::Something];
    let free = |k: &Kind| can.contains(k) && (*k == Kind::Something || !taken(k));
    all.into_iter().filter(free).collect()
}

pub(super) const CHECK_IN: &str = "Daily check-in";
pub(super) const CHECK_IN_ABOUT: &str = "Once a day at 09:00, the lead offers to pick up stalled work, approvals \
     waiting on you and follow-ups it promised. It starts nothing until you say yes, and on a quiet day it says nothing.";

/// When it checks in next, and how the last time went.
pub(super) fn check_in(a: &Automation, here: &str, now: i64, h24: bool) -> String {
    if a.paused {
        return "Paused".into();
    }
    let tz = a.schedule.as_ref().map_or("", |s| s.tz.trim());
    let other = !tz.is_empty() && tz != here;
    let at = other.then(|| format!("Daily at 09:00 ({tz})"));
    let next = a.next.map(|at| format!("Next {}{}", when(at.0, now, h24), if other { " your time" } else { "" }));
    let last = a.last.as_ref().map(|run| {
        String::from(match (&run.state, &run.said) {
            (State::Running, _) => "Checking in now",
            (State::Failed, _) => "Last check-in didn't finish",
            (State::Skipped, _) => "Last check-in skipped",
            (_, Some(_)) => "Last check-in offered help",
            _ => "Last check-in: nothing to offer",
        })
    });
    let all: Vec<String> = [at, next, last].into_iter().flatten().collect();
    all.join(" · ")
}

/// Tomorrow, as the day of a run is first offered.
pub(super) fn tomorrow(now: i64) -> String {
    // Noon of the next day, whichever way the clocks are set that night.
    let t = LocalTime::at(words::midnight(now) + 12 * 3_600_000);
    let day = Day { year: i64::from(t.year), month: t.month, day: t.day };
    day.words()
}

#[cfg(test)]
mod tests {
    use super::*;
    use link::calls::automations::{Day as Usage, Watch};
    use link::wire::Time;

    fn automation() -> Automation {
        Automation {
            id: "a".into(),
            name: "Deps".into(),
            prompt: "p".into(),
            schedule: None,
            webhook: false,
            paused: false,
            watch: None,
            next: None,
            done: None,
            last: None,
            day: None,
        }
    }

    fn run(state: State) -> Run {
        Run {
            id: "r".into(),
            trigger: Trigger::Schedule,
            at: Time(0),
            state,
            said: None,
            why: None,
            message: None,
            order: None,
            cost: None,
            no_price: false,
            late: None,
            bytes: None,
        }
    }

    #[test]
    fn days_and_clocks_are_read_as_people_type_them() {
        let day = Some(Day { year: 2026, month: 11, day: 3 });
        for typed in ["2026-11-03", "3 Nov 2026", " 3  november 2026 ", "Nov 3, 2026"] {
            assert_eq!(Day::read(typed), day, "{typed}");
        }
        for typed in ["", "3 Nov", "31 Apr 2026", "2026-02-29", "0 Nov 2026", "2026-13-01", "3 Nov 26", "3 é 2026"] {
            assert_eq!(Day::read(typed), None, "{typed}");
        }
        assert!(Day::read("2028-02-29").is_some());
        for (typed, is) in [
            ("9", Some((9, 0))),
            ("09:05", Some((9, 5))),
            ("23:59", Some((23, 59))),
            ("9:30 pm", Some((21, 30))),
            ("12 am", Some((0, 0))),
            ("12PM", Some((12, 0))),
            ("24:00", None),
            ("9:5", None),
            ("13 pm", None),
            ("9:60", None),
            ("", None),
            ("noon", None),
        ] {
            assert_eq!(clock(typed), is, "{typed}");
        }
    }

    #[test]
    fn what_starts_it_is_one_line() {
        let mut a = automation();
        assert_eq!(triggers(&a, "UTC"), "Run now only");
        a.webhook = true;
        let on = |cron: Option<&str>, at: Option<&str>| {
            Some(Schedule { cron: cron.map(Into::into), at: at.map(Into::into), tz: "Europe/Berlin".into() })
        };
        a.schedule = on(Some("0 9 * * 1-5"), None);
        assert_eq!(triggers(&a, "UTC"), "At 09:00, Monday to Friday (Europe/Berlin) · Webhook");
        assert_eq!(triggers(&a, "Europe/Berlin"), "At 09:00, Monday to Friday · Webhook");
        a.webhook = false;
        a.schedule = on(None, Some("2026-11-03T18:00"));
        assert_eq!(triggers(&a, "UTC"), "Once, Tue 3 Nov 2026 at 18:00 (Europe/Berlin)");
        assert_eq!(triggers(&a, "Europe/Berlin"), "Once, Tue 3 Nov 2026 at 18:00");
        a.schedule = on(None, Some("2024-02-29T07:05:00"));
        assert_eq!(triggers(&a, "UTC"), "Once, Thu 29 Feb 2024 at 07:05 (Europe/Berlin)");
        // A newer hub's cron is said as it stands.
        a.schedule = on(Some("0 9 L * *"), None);
        assert_eq!(triggers(&a, "UTC"), "0 9 L * * (Europe/Berlin)");
        assert_eq!(triggers(&a, "Europe/Berlin"), "0 9 L * *");
    }

    #[test]
    fn a_next_run_in_another_zone_says_whose_time_it_is() {
        let mut a = automation();
        assert_eq!(runs(&a, "UTC", 0, true), "Not run yet");
        a.next = Some(Time(86_400_000));
        a.schedule = Some(Schedule { cron: None, at: None, tz: "Europe/Berlin".into() });
        a.last = Some(run(State::Failed));
        assert!(runs(&a, "Europe/Berlin", 0, true).starts_with("Next run "));
        assert!(!runs(&a, "Europe/Berlin", 0, true).contains("your time"));
        assert!(runs(&a, "Asia/Tokyo", 0, true).contains(" your time · Last run "));
        assert!(runs(&a, "Asia/Tokyo", 0, true).ends_with(": failed"));
        a.paused = true;
        assert!(runs(&a, "Asia/Tokyo", 0, true).starts_with("Last run "));
    }

    #[test]
    fn a_cost_is_never_made_up() {
        let mut a = automation();
        a.watch = Some(Watch { kind: Kind::Something, every: Every::Hour });
        assert_eq!(watcher(&a, "UTC"), "Hourly · Not looked yet");
        a.last = Some(run(State::Done));
        assert_eq!(watcher(&a, "UTC"), "Hourly · $0 in 24 h");
        for (cost, no_price, says) in [
            (0.42, false, "Hourly · $0.42 in 24 h"),
            (0.0, true, "Hourly · No price"),
            (0.42, true, "Hourly · $0.42+ in 24 h"),
            (0.0042, false, "Hourly · $0.0042 in 24 h"),
        ] {
            a.day = Some(Usage { runs: 3, cost, no_price });
            assert_eq!(watcher(&a, "UTC"), says);
        }
        a.watch = Some(Watch { kind: Kind::Something, every: Every::Day });
        a.schedule = Some(Schedule { cron: Some("0 9 * * *".into()), at: None, tz: "Europe/Amsterdam".into() });
        a.day = None;
        a.last = None;
        assert_eq!(watcher(&a, "Europe/Amsterdam"), "Daily at 09:00 · Not looked yet");
        assert_eq!(watcher(&a, "UTC"), "Daily at 09:00 (Europe/Amsterdam) · Not looked yet");
    }

    #[test]
    fn a_run_says_the_most_telling_thing() {
        let mut r = run(State::Skipped);
        assert_eq!(said(&r), None);
        r.bytes = Some(1_234_567);
        assert_eq!(said(&r).as_deref(), Some("Body of 1,234,567 bytes."));
        r.late = Some(5);
        assert_eq!(said(&r).as_deref(), Some("Missed while the workspace was down; ran once on its return."));
        r.why = Some("it is paused".into());
        assert_eq!(said(&r).as_deref(), Some("It is paused"));
        r.said = Some("The build broke.".into());
        assert_eq!(said(&r).as_deref(), Some("The build broke."));
    }

    #[test]
    fn a_preset_is_offered_once() {
        let mut ci = automation();
        ci.watch = Some(Watch { kind: Kind::MainCi, every: Every::Quarter });
        let can = [Kind::MainCi, Kind::Deploys, Kind::Something];
        assert_eq!(offered(Some(&can), std::slice::from_ref(&ci)), [Kind::Deploys, Kind::Something]);
        assert_eq!(offered(None, &[ci]), [Kind::Something]);
        assert_eq!(offered(Some(&[]), &[]), []);
    }

    #[test]
    fn a_check_in_says_how_it_went() {
        let mut a = automation();
        assert_eq!(check_in(&a, "UTC", 0, true), "");
        a.last = Some(run(State::Done));
        assert_eq!(check_in(&a, "UTC", 0, true), "Last check-in: nothing to offer");
        a.last = Some(Run { said: Some("Pick up?".into()), ..run(State::Done) });
        assert_eq!(check_in(&a, "UTC", 0, true), "Last check-in offered help");
        a.schedule = Some(Schedule { cron: Some("0 9 * * *".into()), at: None, tz: "Europe/Amsterdam".into() });
        assert_eq!(check_in(&a, "Europe/Amsterdam", 0, true), "Last check-in offered help");
        assert_eq!(check_in(&a, "UTC", 0, true), "Daily at 09:00 (Europe/Amsterdam) · Last check-in offered help");
        a.paused = true;
        assert_eq!(check_in(&a, "UTC", 0, true), "Paused");
    }
}
