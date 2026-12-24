//! What is typed into the editors, and what it comes to: a schedule out of plain choices, and only what changed of an
//! automation that is there.

use link::calls::automations::{Automation, Edit, Every, Kind, New, Schedule, Watch, fresh};
use rune::TextEdit;

use super::cron;
use super::words::{self, Day};

pub(super) const NAME_MAX: usize = 80;
pub(super) const PROMPT_MAX: usize = 2000;
pub(super) const WATCH_MAX: usize = 300;

/// How a schedule is picked. `Cron` is for what the others can't say.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) enum Repeat {
    Hour,
    Day,
    #[default]
    Weekdays,
    Week,
    Cron,
    Once,
}

pub(super) const REPEATS: [(Repeat, &str); 6] = [
    (Repeat::Hour, "Hourly"),
    (Repeat::Day, "Daily"),
    (Repeat::Weekdays, "Weekdays"),
    (Repeat::Week, "Weekly"),
    (Repeat::Once, "Once"),
    (Repeat::Cron, "Cron"),
];

/// Which field is wrong.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum At {
    Name,
    Prompt,
    Time,
    Day,
    Cron,
}

type Wrong = (At, String);

/// An automation's: a new one's, or one that is there.
#[derive(Default)]
pub(super) struct Form {
    pub was: Option<Automation>,
    /// The request's own id: a second try makes no second one.
    id: String,
    pub name: TextEdit,
    pub prompt: TextEdit,
    pub scheduled: bool,
    pub repeat: Repeat,
    pub time: TextEdit,
    /// Sunday is 0.
    pub weekday: usize,
    pub day: TextEdit,
    pub cron: TextEdit,
    pub zone: String,
    pub webhook: bool,
    /// Its button was pressed: what is missing is said from then on.
    pub tried: bool,
    pub error: Option<String>,
}

/// A cron the choices can say: which, its weekday and its time. Its hub would read back the same one.
fn plain(cron: &str) -> Option<(Repeat, usize, (u32, u32))> {
    let mut parts = cron.split(' ');
    let mut next = || parts.next();
    let (m, h, _, _, w) = (next()?, next()?, next()?, next()?, next()?);
    let time = || Some((h.parse().ok()?, m.parse().ok()?));
    let (repeat, weekday, time) = match (h, w) {
        ("*", _) => (Repeat::Hour, 1, (9, 0)),
        (_, "*") => (Repeat::Day, 1, time()?),
        (_, "1-5") => (Repeat::Weekdays, 1, time()?),
        _ => (Repeat::Week, w.parse().ok().filter(|w| *w < 7)?, time()?),
    };
    (time.0 < 24 && time.1 < 60 && write(repeat, weekday, time) == cron).then_some((repeat, weekday, time))
}

fn write(repeat: Repeat, weekday: usize, (h, m): (u32, u32)) -> String {
    match repeat {
        Repeat::Hour => "0 * * * *".into(),
        Repeat::Weekdays => format!("{m} {h} * * 1-5"),
        Repeat::Week => format!("{m} {h} * * {weekday}"),
        _ => format!("{m} {h} * * *"),
    }
}

fn hhmm((h, m): (u32, u32)) -> TextEdit {
    TextEdit::new(format!("{h:02}:{m:02}"))
}

/// Without what a paste or a slip leaves around and between the words.
fn joined(words: &str) -> String {
    words.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn too_long(most: &str) -> String {
    format!("At most {most} characters.")
}

impl Form {
    pub fn new(zone: String, now: i64) -> Form {
        Form {
            id: fresh(),
            scheduled: true,
            time: hhmm((9, 0)),
            weekday: 1,
            day: TextEdit::new(words::tomorrow(now)),
            cron: TextEdit::new("0 9 * * 1-5"),
            zone,
            ..Form::default()
        }
    }

    pub fn of(a: &Automation, zone: String, now: i64) -> Form {
        let mut out = Form {
            name: TextEdit::new(&a.name),
            prompt: TextEdit::new(&a.prompt),
            scheduled: a.schedule.is_some(),
            webhook: a.webhook,
            ..Form::new(zone, now)
        };
        if let Some(s) = &a.schedule {
            out.zone = s.tz.clone();
            if let Some((day, time)) = s.at.as_deref().and_then(words::moment) {
                (out.repeat, out.time, out.day) = (Repeat::Once, hhmm(time), TextEdit::new(day.words()));
            } else if let Some(cron) = &s.cron {
                out.cron = TextEdit::new(cron);
                match plain(cron) {
                    Some((repeat, weekday, time)) => {
                        (out.repeat, out.weekday, out.time) = (repeat, weekday, hhmm(time));
                    }
                    None => out.repeat = Repeat::Cron,
                }
            }
        }
        out.was = Some(a.clone());
        out
    }

    /// What its save goes by: the automation, or the request for a new one.
    pub fn id(&self) -> &str {
        self.was.as_ref().map_or(&self.id, |a| &a.id)
    }

    /// Picks another way to repeat. The cron field begins with what was picked till then.
    pub fn picks(&mut self, repeat: Repeat) {
        if repeat == Repeat::Cron
            && self.repeat != Repeat::Once
            && let Ok(Some(Schedule { cron: Some(cron), .. })) = self.schedule()
        {
            self.cron = TextEdit::new(&cron);
        }
        self.repeat = repeat;
    }

    /// When it runs, or what is wrong with that.
    pub fn schedule(&self) -> Result<Option<Schedule>, Wrong> {
        if !self.scheduled {
            return Ok(None);
        }
        let time = || {
            let read = words::clock(&self.time.text);
            read.ok_or_else(|| (At::Time, String::from("Give a time, such as 09:00.")))
        };
        let (cron, at) = match self.repeat {
            Repeat::Hour => (Some(write(Repeat::Hour, 0, (0, 0))), None),
            Repeat::Cron => {
                let cron = joined(&self.cron.text);
                cron::words(&cron).map_err(|why| (At::Cron, why))?;
                (Some(cron), None)
            }
            Repeat::Once => {
                let day = Day::read(&self.day.text);
                let day = day.ok_or_else(|| (At::Day, String::from("Give a day, such as 3 Nov 2026.")))?;
                let (h, m) = time()?;
                (None, Some(format!("{}T{h:02}:{m:02}", day.iso())))
            }
            repeat => (Some(write(repeat, self.weekday, time()?)), None),
        };
        Ok(Some(Schedule {
            cron,
            at,
            tz: self.zone.clone(),
        }))
    }

    /// The first thing wrong with it.
    pub fn wrong(&self) -> Option<Wrong> {
        self.wrong_name()
            .map(|why| (At::Name, why))
            .or_else(|| self.wrong_prompt().map(|why| (At::Prompt, why)))
            .or_else(|| self.schedule().err())
    }

    pub fn wrong_name(&self) -> Option<String> {
        match joined(&self.name.text).chars().count() {
            0 => Some("Give it a name.".into()),
            n => (n > NAME_MAX).then(|| too_long("80")),
        }
    }

    pub fn wrong_prompt(&self) -> Option<String> {
        match self.prompt.text.trim().chars().count() {
            0 => Some("Say what the lead should do on each run.".into()),
            n => (n > PROMPT_MAX).then(|| too_long("2,000")),
        }
    }

    pub fn made(&self) -> Result<New, Wrong> {
        self.wrong().map_or(Ok(()), Err)?;
        Ok(New {
            id: self.id.clone(),
            name: joined(&self.name.text),
            prompt: self.prompt.text.trim().into(),
            schedule: self.schedule()?,
            watch: None,
            webhook: self.webhook,
        })
    }

    /// Only what isn't as it was: a schedule that is done is left alone unless it was changed.
    pub fn changes(&self, was: &Automation) -> Result<Edit, Wrong> {
        let New {
            name,
            prompt,
            schedule,
            webhook,
            ..
        } = self.made()?;
        // The hub's moment has its seconds.
        let same = |a: &Schedule, b: &Schedule| {
            let at = |s: &Schedule| s.at.as_deref().map(|at| at.get(..16).unwrap_or(at).to_string());
            a.cron == b.cron && a.tz == b.tz && at(a) == at(b)
        };
        let kept = match (&schedule, &was.schedule) {
            (Some(a), Some(b)) => same(a, b),
            (a, b) => a.is_none() && b.is_none(),
        };
        Ok(Edit {
            name: (name != was.name).then_some(name),
            prompt: (prompt != was.prompt.trim()).then_some(prompt),
            schedule: (!kept).then_some(schedule),
            watch: None,
            webhook: (webhook != was.webhook).then_some(webhook),
        })
    }
}

/// A watcher's.
#[derive(Default)]
pub(super) struct Watcher {
    pub was: Option<Automation>,
    id: String,
    pub kinds: Vec<Kind>,
    pub kind: usize,
    /// "Something else", in a sentence.
    pub what: TextEdit,
    pub every: usize,
    zone: String,
    pub tried: bool,
    pub error: Option<String>,
}

pub(super) const EVERY: [(Every, &str); 3] =
    [(Every::Quarter, "Every 15 min"), (Every::Hour, "Hourly"), (Every::Day, "Daily at 09:00")];

impl Watcher {
    pub fn new(kinds: Vec<Kind>, zone: String) -> Watcher {
        let mut out = Watcher {
            id: fresh(),
            kinds,
            zone,
            ..Watcher::default()
        };
        out.picks(0);
        out
    }

    pub fn of(a: &Automation) -> Watcher {
        let watch = a.watch.as_ref();
        let every = watch.and_then(|w| EVERY.iter().position(|(e, _)| *e == w.every));
        Watcher {
            kinds: watch.map(|w| w.kind.clone()).into_iter().collect(),
            what: TextEdit::new(&a.prompt),
            every: every.unwrap_or(1),
            was: Some(a.clone()),
            ..Watcher::default()
        }
    }

    pub fn id(&self) -> &str {
        self.was.as_ref().map_or(&self.id, |a| &a.id)
    }

    pub fn something(&self) -> bool {
        self.kinds.get(self.kind) == Some(&Kind::Something)
    }

    /// What to look at. A build is looked at more often than the rest.
    pub fn picks(&mut self, kind: usize) {
        self.kind = kind;
        self.every = usize::from(self.something());
    }

    pub fn wrong(&self) -> Option<String> {
        let words = joined(&self.what.text);
        match words.chars().count() {
            _ if !self.something() => None,
            0 => Some("Say in one sentence what to watch.".into()),
            n => (n > WATCH_MAX).then(|| too_long("300")),
        }
    }

    /// Its name in the list and its sentence.
    fn named(&self) -> Option<(String, String)> {
        let kind = self.kinds.get(self.kind)?;
        if !self.something() {
            let name = words::kind(kind).to_string();
            return Some((name.clone(), name));
        }
        let what = joined(&self.what.text);
        let name = if what.chars().count() > NAME_MAX {
            what.chars().take(NAME_MAX - 1).chain(['…']).collect()
        } else {
            what.clone()
        };
        Some((name, what))
    }

    fn watch(&self) -> Option<Watch> {
        Some(Watch {
            kind: self.kinds.get(self.kind)?.clone(),
            every: EVERY.get(self.every)?.0.clone(),
        })
    }

    pub fn made(&self) -> Option<New> {
        if self.wrong().is_some() {
            return None;
        }
        let (name, prompt) = self.named()?;
        Some(New {
            id: self.id.clone(),
            name,
            prompt,
            schedule: Some(at_hub(&self.zone)),
            watch: Some(self.watch()?),
            webhook: false,
        })
    }

    pub fn changes(&self, was: &Automation) -> Option<Edit> {
        if self.wrong().is_some() {
            return None;
        }
        let watch = self.watch()?;
        let mut out = Edit {
            watch: (was.watch.as_ref() != Some(&watch)).then_some(watch),
            ..Edit::default()
        };
        if self.something() {
            let (name, prompt) = self.named()?;
            if prompt != joined(&was.prompt) {
                (out.name, out.prompt) = (Some(name), Some(prompt));
            }
        }
        Some(out)
    }
}

/// A watcher's schedule is how often it looks: the hub writes the cron, in this zone.
fn at_hub(zone: &str) -> Schedule {
    Schedule {
        cron: None,
        at: None,
        tz: zone.into(),
    }
}

/// The lead's daily check-in.
pub(super) fn check_in(id: String, zone: &str) -> New {
    New {
        id,
        name: words::CHECK_IN.into(),
        prompt: words::CHECK_IN.into(),
        schedule: Some(at_hub(zone)),
        watch: Some(Watch {
            kind: Kind::CheckIn,
            every: Every::Day,
        }),
        webhook: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn automation(schedule: Option<Schedule>) -> Automation {
        Automation {
            id: "a".into(),
            name: "Deps".into(),
            prompt: "Check them.".into(),
            schedule,
            webhook: false,
            paused: false,
            watch: None,
            next: None,
            done: None,
            last: None,
            day: None,
        }
    }

    fn on(cron: Option<&str>, at: Option<&str>) -> Option<Schedule> {
        let (cron, at) = (cron.map(Into::into), at.map(Into::into));
        Some(Schedule { cron, at, tz: "Europe/Berlin".into() })
    }

    #[test]
    fn a_schedule_there_is_picked_as_it_was_and_saves_nothing_unchanged() {
        for (cron, repeat) in [
            ("0 * * * *", Repeat::Hour),
            ("30 7 * * *", Repeat::Day),
            ("0 9 * * 1-5", Repeat::Weekdays),
            ("5 18 * * 0", Repeat::Week),
            ("15 * * * *", Repeat::Cron),
            ("00 9 * * *", Repeat::Cron),
            ("0 9 1 * *", Repeat::Cron),
            ("0 9 * * 7", Repeat::Cron),
            ("0 9 * * 1,3", Repeat::Cron),
            ("*/5 * * * *", Repeat::Cron),
            ("@daily", Repeat::Cron),
        ] {
            let a = automation(on(Some(cron), None));
            let form = Form::of(&a, "Asia/Tokyo".into(), 0);
            assert_eq!(form.repeat, repeat, "{cron}");
            assert_eq!(form.changes(&a), Ok(Edit::default()), "{cron}");
        }
        for at in ["2026-11-03T18:05", "2026-11-03T18:05:00"] {
            let a = automation(on(None, Some(at)));
            let form = Form::of(&a, "Asia/Tokyo".into(), 0);
            assert_eq!((form.repeat, &*form.day.text, &*form.time.text), (Repeat::Once, "3 Nov 2026", "18:05"));
            assert_eq!(form.changes(&a), Ok(Edit::default()));
        }
        let a = automation(None);
        assert_eq!(Form::of(&a, "UTC".into(), 0).changes(&a), Ok(Edit::default()));
    }

    #[test]
    fn only_what_changed_is_sent() {
        let a = automation(on(Some("0 9 * * 1-5"), None));
        let mut form = Form::of(&a, "Asia/Tokyo".into(), 0);
        form.time = TextEdit::new("6:30 pm");
        let edit = form.changes(&a).unwrap();
        assert_eq!(edit, Edit { schedule: Some(on(Some("30 18 * * 1-5"), None)), ..Edit::default() });
        form.scheduled = false;
        form.name = TextEdit::new("  New\n name ");
        let edit = form.changes(&a).unwrap();
        assert_eq!((edit.name.as_deref(), edit.schedule), (Some("New name"), Some(None)));
    }

    #[test]
    fn the_cron_field_begins_with_what_was_picked() {
        let mut form = Form::new("UTC".into(), 0);
        form.picks(Repeat::Week);
        (form.weekday, form.time) = (3, TextEdit::new("8"));
        form.picks(Repeat::Cron);
        assert_eq!(form.cron.text, "0 8 * * 3");
        // A time that doesn't read leaves it as it is.
        form.picks(Repeat::Day);
        form.time = TextEdit::new("soon");
        form.picks(Repeat::Cron);
        assert_eq!(form.cron.text, "0 8 * * 3");
    }

    #[test]
    fn what_is_missing_is_named_in_the_order_of_the_page() {
        let mut form = Form::new("UTC".into(), 0);
        let at = |form: &Form| form.wrong().map(|(at, _)| at);
        assert_eq!(at(&form), Some(At::Name));
        form.name = TextEdit::new("é".repeat(81));
        assert_eq!(form.wrong_name().as_deref(), Some("At most 80 characters."));
        form.name = TextEdit::new("é".repeat(80));
        assert_eq!(at(&form), Some(At::Prompt));
        form.prompt = TextEdit::new("Look.");
        assert_eq!(at(&form), None);
        form.time = TextEdit::new("25:00");
        assert_eq!(at(&form), Some(At::Time));
        form.repeat = Repeat::Once;
        form.day = TextEdit::new("someday");
        assert_eq!(at(&form), Some(At::Day));
        form.repeat = Repeat::Cron;
        form.cron = TextEdit::new("77 * * * *");
        assert_eq!(at(&form), Some(At::Cron));
        form.scheduled = false;
        assert_eq!(at(&form), None);
    }

    #[test]
    fn a_watchers_sentence_is_its_name_and_its_prompt() {
        let mut form = Watcher::new(vec![Kind::MainCi, Kind::Something], "UTC".into());
        let new = form.made().unwrap();
        assert_eq!((&*new.name, &*new.prompt), ("Main's CI", "Main's CI"));
        assert_eq!(new.watch, Some(Watch { kind: Kind::MainCi, every: Every::Quarter }));
        form.picks(1);
        assert!(form.made().is_none() && form.wrong().is_some());
        form.what = TextEdit::new("word ".repeat(30));
        let new = form.made().unwrap();
        assert_eq!((new.name.chars().count(), new.prompt.len()), (80, 149));
        assert!(new.name.ends_with('…'));
        assert_eq!(new.watch.map(|w| w.every), Some(Every::Hour));
        form.what = TextEdit::new("x".repeat(301));
        assert!(form.made().is_none());
    }

    #[test]
    fn a_watcher_there_can_be_told_to_watch_something_else() {
        let mut a = automation(None);
        a.watch = Some(Watch { kind: Kind::Something, every: Every::Day });
        let mut form = Watcher::of(&a);
        assert_eq!(form.changes(&a), Some(Edit::default()));
        (form.what, form.every) = (TextEdit::new("Watch the logs"), 0);
        let edit = form.changes(&a).unwrap();
        assert_eq!((edit.name.as_deref(), edit.prompt.as_deref()), (Some("Watch the logs"), Some("Watch the logs")));
        assert_eq!(edit.watch.map(|w| w.every), Some(Every::Quarter));
    }
}
