//! What Agent time asks for. A piece of work has its own range, start to finish; elsewhere the figures narrow from
//! everything to a machine, a bot, a role.

use link::calls::time::{Scope, Show, Span, Want};
use link::json::{Json, Obj};
use link::model::BotId;

use super::format::{DAY, HOUR, MINUTE, start_of};
use crate::words;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Range {
    Hour,
    Today,
    #[default]
    Week,
    Month,
    Custom,
}

impl Range {
    pub const ALL: [Range; 5] = [
        Range::Hour,
        Range::Today,
        Range::Week,
        Range::Month,
        Range::Custom,
    ];

    pub fn label(self) -> &'static str {
        [
            "Last hour",
            "Today",
            "Last 7 days",
            "Last 30 days",
            "Custom",
        ][self as usize]
    }
    fn name(self) -> &'static str {
        ["hour", "today", "week", "month", "custom"][self as usize]
    }
}

/// The hub's names for what an agent does.
pub const ROLES: [&str; 6] = [
    "lead",
    "implementer",
    "reader",
    "reviewer",
    "verifier",
    "qa",
];

/// Everything the hub can still have of a piece of work.
const LOOKBACK: i64 = 365 * DAY;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Filters {
    pub range: Range,
    /// Since, and until when it isn't now.
    pub custom: Option<(i64, Option<i64>)>,
    pub bot: Option<BotId>,
    pub machine: Option<String>,
    pub role: Option<&'static str>,
    pub compare: bool,
}

/// To the minute, so that the figures of a moment ago answer again.
pub fn minute(at: i64) -> i64 {
    at.div_euclid(MINUTE) * MINUTE
}

impl Filters {
    pub fn period(&self, now: i64) -> (i64, Option<i64>) {
        match (self.range, self.custom) {
            (Range::Custom, Some(custom)) => custom,
            (Range::Hour, _) => (now - HOUR, None),
            (Range::Today, _) => (start_of(words::day(now)), None),
            (Range::Month, _) => (now - 30 * DAY, None),
            _ => (now - 7 * DAY, None),
        }
    }

    pub fn show(&self, order: Option<&str>, now: i64, findings: bool) -> Show {
        let scope = match (order, &self.bot, &self.machine) {
            (Some(order), ..) => Scope::Order(order.into()),
            (_, Some(bot), _) => Scope::Bot(bot.clone()),
            (_, _, Some(machine)) => Scope::Machine(machine.clone()),
            _ => Scope::All,
        };
        let (since, until) = match order {
            Some(_) => (now - LOOKBACK, None),
            None => self.period(now),
        };
        // The one just before, as long.
        let long = until.unwrap_or(now) - since;
        let before: Option<Span> =
            (self.compare && order.is_none()).then_some((since - long, since));
        let of_bot = matches!(scope, Scope::Bot(_));
        let want = Want {
            since,
            until,
            machine: self.machine.clone().filter(|_| of_bot),
            role: self.role.map(Into::into),
            scope,
        };
        let range = match (order, self.range) {
            (Some(_), _) => "order".into(),
            (_, Range::Custom) => format!("{since}-{until:?}"),
            (_, range) => range.name().to_string(),
        };
        let name = format!(
            "{:?} {:?} {:?} {range} {}",
            want.scope,
            want.machine,
            want.role,
            before.is_some()
        );
        Show {
            want,
            before,
            findings,
            name,
        }
    }

    pub fn text(&self) -> String {
        let custom = self.custom.map(|(since, until)| {
            Obj::new()
                .num("since", since.max(0) as u64)
                .maybe(until, |o, at| o.num("until", at.max(0) as u64))
                .end()
        });
        let bot = self.bot.as_ref().map(|b| {
            let bot = Obj::new().str("machineId", &b.machine);
            bot.str("projectId", &b.project).end()
        });
        Obj::new()
            .str("range", self.range.name())
            .bool("compare", self.compare)
            .maybe(custom, |o, c| o.raw("custom", &c))
            .maybe(bot, |o, b| o.raw("project", &b))
            .maybe(self.machine.as_ref(), |o, m| o.str("machine", m))
            .maybe(self.role, |o, r| o.str("role", r))
            .end()
    }

    /// What was kept, without what this app can't read in it.
    pub fn read(kept: &str) -> Filters {
        let Some(j) = Json::parse_str(kept) else {
            return Filters::default();
        };
        let ms = |j: Json<'_>, name: &str| j.get(name).and_then(Json::f64).map(|v| v as i64);
        let word = |j: Json<'_>, name: &str| {
            let word = j.get(name).and_then(Json::str)?;
            (!word.is_empty()).then(|| word.to_string())
        };
        let custom = j
            .get("custom")
            .and_then(|c| Some((ms(c, "since")?, ms(c, "until"))));
        let bot = j.get("project").and_then(|b| {
            Some(BotId {
                machine: word(b, "machineId")?.into(),
                project: word(b, "projectId")?.into(),
            })
        });
        let (range, role) = (word(j, "range"), word(j, "role"));
        let range = Range::ALL
            .into_iter()
            .find(|r| range.as_deref() == Some(r.name()));
        Filters {
            // A custom range without its dates is none.
            range: range
                .filter(|r| *r != Range::Custom || custom.is_some())
                .unwrap_or_default(),
            custom,
            bot,
            machine: word(j, "machine"),
            role: ROLES.into_iter().find(|r| role.as_deref() == Some(*r)),
            compare: j.get("compare").and_then(Json::bool).unwrap_or(false),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_792_405_800_000;

    fn bot() -> BotId {
        BotId {
            machine: "devbox".into(),
            project: "a".into(),
        }
    }

    #[test]
    fn a_piece_of_work_has_its_own_range() {
        let f = Filters {
            range: Range::Hour,
            bot: Some(bot()),
            machine: Some("devbox".into()),
            compare: true,
            ..Filters::default()
        };
        let show = f.show(Some("W8"), NOW, false);
        assert_eq!(show.want.scope, Scope::Order("W8".into()));
        assert_eq!((show.want.since, show.before), (NOW - 365 * DAY, None));
        assert_eq!(show.want.machine, None);
        let show = f.show(None, NOW, false);
        assert_eq!(show.want.scope, Scope::Bot(bot()));
        assert_eq!(show.want.machine.as_deref(), Some("devbox"));
        assert_eq!(show.before, Some((NOW - 2 * HOUR, NOW - HOUR)));
    }

    #[test]
    fn the_same_words_name_the_same_figures_tomorrow() {
        let f = Filters::default();
        let name = |f: &Filters, now| f.show(None, now, false).name;
        assert_eq!(name(&f, NOW), name(&f, NOW + DAY));
        let machine = Filters {
            machine: Some("devbox".into()),
            ..Filters::default()
        };
        assert_ne!(name(&f, NOW), name(&machine, NOW));
    }

    #[test]
    fn filters_come_back_as_they_were_kept() {
        let f = Filters {
            range: Range::Custom,
            custom: Some((NOW, Some(NOW + 5))),
            bot: Some(bot()),
            machine: Some("devbox".into()),
            role: Some("qa"),
            compare: true,
        };
        assert_eq!(Filters::read(&f.text()), f);
        assert_eq!(
            Filters::read(&Filters::default().text()),
            Filters::default()
        );
        for odd in [
            "",
            "[]",
            r#"{"range":"custom"}"#,
            r#"{"range":"decade","role":"cook","machine":""}"#,
        ] {
            assert_eq!(Filters::read(odd), Filters::default(), "{odd}");
        }
    }
}
