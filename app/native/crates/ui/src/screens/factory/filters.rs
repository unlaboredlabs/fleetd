//! What the page asks for: a range of days up to now, a bot, and whether the period before stands beside it.

use link::calls::factory::{Show, Want};
use link::json::{Json, Obj};
use link::model::BotId;

use crate::screens::time::format::start_of;
use crate::words;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Range {
    Week,
    #[default]
    Month,
    Quarter,
    Custom,
}

impl Range {
    pub const ALL: [Range; 4] = [Range::Week, Range::Month, Range::Quarter, Range::Custom];

    pub fn label(self) -> &'static str {
        match self {
            Range::Week => "Last 7 days",
            Range::Month => "Last 30 days",
            Range::Quarter => "Last 90 days",
            Range::Custom => "Custom",
        }
    }
    fn name(self) -> &'static str {
        ["week", "month", "quarter", "custom"][self as usize]
    }
    fn days(self) -> i64 {
        [7, 30, 90, 30][self as usize]
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Filters {
    pub range: Range,
    /// Since, and until when it isn't now.
    pub custom: Option<(i64, Option<i64>)>,
    pub compare: bool,
}

impl Filters {
    /// "Last 7 days" is today and the six before it, whole days.
    pub fn period(&self, now: i64) -> (i64, Option<i64>) {
        match (self.range, self.custom) {
            (Range::Custom, Some(custom)) => custom,
            (range, _) => (start_of(words::day(now) - range.days() + 1), None),
        }
    }

    pub fn want(&self, bot: Option<BotId>, now: i64) -> Want {
        let (since, until) = self.period(now);
        Want {
            since,
            until,
            compare: self.compare,
            bot,
        }
    }

    pub fn show(&self, bot: Option<BotId>, now: i64) -> Show {
        let range = match self.range {
            Range::Custom => format!("{:?}", self.period(now)),
            range => range.name().into(),
        };
        Show {
            name: format!("{bot:?} {range} {}", self.compare),
            want: self.want(bot, now),
        }
    }

    pub fn text(&self) -> String {
        let custom = self.custom.map(|(since, until)| {
            Obj::new()
                .num("since", since.max(0) as u64)
                .maybe(until, |o, at| o.num("until", at.max(0) as u64))
                .end()
        });
        let out = Obj::new()
            .str("range", self.range.name())
            .bool("compare", self.compare);
        out.maybe(custom, |o, custom| o.raw("custom", &custom))
            .end()
    }

    /// What was kept, without what this app can't read in it.
    pub fn read(kept: &str) -> Filters {
        let Some(j) = Json::parse_str(kept) else {
            return Filters::default();
        };
        let ms = |j: Json<'_>, name: &str| j.get(name).and_then(|v| v.f64()).map(|v| v as i64);
        let custom = j
            .get("custom")
            .and_then(|c| Some((ms(c, "since")?, ms(c, "until"))));
        let range = j.get("range").and_then(|r| r.str().map(|r| r.to_string()));
        let range = Range::ALL
            .into_iter()
            .find(|r| range.as_deref() == Some(r.name()))
            .unwrap_or_default();
        let compare = j.get("compare").and_then(|v| v.bool()).unwrap_or(false);
        // A custom range without its dates is none.
        let range = if range == Range::Custom && custom.is_none() {
            Range::default()
        } else {
            range
        };
        Filters {
            range,
            custom,
            compare,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_range_is_whole_days_up_to_now() {
        let now = 1_792_405_800_000;
        let f = Filters {
            range: Range::Week,
            ..Filters::default()
        };
        let (since, until) = f.period(now);
        assert_eq!((words::day(now) - words::day(since), until), (6, None));
        assert_eq!(since, start_of(words::day(since)));
        let custom = Filters {
            range: Range::Custom,
            custom: Some((5, Some(9))),
            compare: true,
        };
        assert_eq!(
            custom.want(None, now),
            Want {
                since: 5,
                until: Some(9),
                compare: true,
                bot: None
            }
        );
    }

    #[test]
    fn filters_come_back_as_they_were_kept() {
        let f = Filters {
            range: Range::Custom,
            custom: Some((1_792_405_800_000, None)),
            compare: true,
        };
        assert_eq!(Filters::read(&f.text()), f);
        assert_eq!(Filters::read(""), Filters::default());
        let odd = Filters::read(r#"{"range":"custom","compare":true}"#);
        assert_eq!(
            odd,
            Filters {
                compare: true,
                ..Filters::default()
            }
        );
        assert_eq!(Filters::read(r#"{"range":"decade"}"#).range, Range::Month);
    }
}
