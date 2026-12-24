//! What was decided, as threads: one a question and the place it holds in, the answer in force on top, what it replaced
//! or that it was revoked under it. The rules are today's app's (`screens/decisions/model.ts`).

use std::collections::HashMap;

use super::{Decision, DecisionState, Decisions, Source};

/// Where one applies.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Place {
    Bot,
    /// The order's id.
    Order(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Thread {
    /// Stays the same while the question does.
    pub id: String,
    /// The question in plain words: "API health path".
    pub words: String,
    pub place: Place,
    /// "This bot", or the order's title.
    pub label: String,
    /// In force, or the last one of a revoked question.
    pub head: Decision,
    pub live: bool,
    /// Newest first.
    pub earlier: Vec<Decision>,
}

/// Short words that read better as capitals than as "Api".
const CAPITALS: [&str; 24] = [
    "api", "ci", "cd", "css", "db", "dns", "html", "http", "https", "id", "ip", "json", "jwt",
    "llm", "pr", "sdk", "sql", "ssh", "sso", "tls", "tz", "ui", "url", "ux",
];

/// "policy.quiet_hours" → "Policy quiet hours".
pub fn key_words(key: &str) -> String {
    let words: Vec<String> = key
        .split(['.', '_', '-'])
        .filter(|w| !w.is_empty())
        .enumerate()
        .map(|(n, w)| {
            if CAPITALS.contains(&w) {
                return w.to_uppercase();
            }
            let mut chars = w.chars();
            match chars.next().filter(|_| n == 0) {
                Some(c) => c.to_uppercase().chain(chars).collect(),
                None => w.into(),
            }
        })
        .collect();
    if words.is_empty() {
        return key.into();
    }
    words.join(" ")
}

pub fn who(d: &Decision) -> &'static str {
    match d.source {
        Source::Human => "You",
        Source::Lead => "Lead",
        _ => "An agent",
    }
}

/// What became of an earlier one.
pub fn fate(d: &Decision) -> &'static str {
    match d.state {
        DecisionState::Superseded => "Replaced",
        DecisionState::Retired if d.retired.is_some() => "Revoked by you",
        DecisionState::Retired => "Withdrawn",
        _ => "In force",
    }
}

impl Thread {
    /// "Lead · This bot · 1 earlier".
    pub fn line(&self) -> String {
        let line = format!("{} · {}", who(&self.head), self.label);
        match self.earlier.len() {
            0 => line,
            n => format!("{line} · {n} earlier"),
        }
    }

    /// When it was last settled either way.
    pub fn at(&self) -> i64 {
        self.head.retired.as_ref().map_or(self.head.at.0, |r| r.at.0)
    }
}

/// Live ones first, then revoked, each newest first.
pub fn threads(read: &Decisions) -> Vec<Thread> {
    let titles: HashMap<&str, &str> = read
        .orders
        .iter()
        .map(|o| (&*o.id, o.title.trim()))
        .collect();
    let mut by: HashMap<String, Vec<&Decision>> = HashMap::new();
    for d in &read.decisions {
        let id = format!(
            "{}@{}",
            d.key,
            d.scope.order.as_deref().unwrap_or(&d.scope.kind)
        );
        by.entry(id).or_default().push(d);
    }
    let mut out: Vec<Thread> = by
        .into_iter()
        .map(|(id, mut all)| {
            all.sort_by_key(|d| std::cmp::Reverse(d.at));
            let live = all.iter().position(|d| d.state == DecisionState::Active);
            let head = all.remove(live.unwrap_or(0)).clone();
            let (place, label) = match &head.scope.order {
                None => (Place::Bot, "This bot"),
                Some(order) => {
                    let title = titles.get(&**order).copied().filter(|t| !t.is_empty());
                    (Place::Order(order.clone()), title.unwrap_or("An order"))
                }
            };
            Thread {
                id,
                words: key_words(&head.key),
                place,
                label: label.into(),
                live: live.is_some(),
                earlier: all.into_iter().cloned().collect(),
                head,
            }
        })
        .collect();
    out.sort_by(|a, b| {
        let by = |t: &Thread| (!t.live, std::cmp::Reverse(t.head.at));
        by(a).cmp(&by(b)).then_with(|| a.id.cmp(&b.id))
    });
    out
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Who {
    #[default]
    Anyone,
    Lead,
    You,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct Filter {
    pub query: String,
    pub who: Who,
    /// None is everywhere.
    pub place: Option<Place>,
}

impl Filter {
    pub fn on(&self) -> bool {
        !self.query.trim().is_empty() || self.narrowed()
    }

    pub fn narrowed(&self) -> bool {
        self.who != Who::Anyone || self.place.is_some()
    }

    /// Every word of the search, in any of the thread's.
    pub fn takes(&self, t: &Thread) -> bool {
        let who = match self.who {
            Who::Anyone => true,
            Who::Lead => t.head.source == Source::Lead,
            Who::You => t.head.source == Source::Human,
        };
        if !who || self.place.as_ref().is_some_and(|p| *p != t.place) {
            return false;
        }
        if self.query.trim().is_empty() {
            return true;
        }
        let mut hay = format!("{}\n{}\n{}", t.words, t.head.key, t.label);
        for d in std::iter::once(&t.head).chain(&t.earlier) {
            let retired = d.retired.as_ref().and_then(|r| r.why.as_deref());
            for part in [Some(&*d.value), d.why.as_deref(), retired]
                .into_iter()
                .flatten()
            {
                hay.push('\n');
                hay.push_str(part);
            }
        }
        let hay = hay.to_lowercase();
        self.query
            .to_lowercase()
            .split_whitespace()
            .all(|w| hay.contains(w))
    }
}

/// The orders decisions apply in, by title.
pub fn places(threads: &[Thread]) -> Vec<(Place, String)> {
    let mut all: Vec<_> = threads
        .iter()
        .filter(|t| t.place != Place::Bot)
        .map(|t| (t.label.to_lowercase(), t.place.clone(), t.label.clone()))
        .collect();
    all.sort();
    all.dedup_by(|a, b| a.1 == b.1);
    all.into_iter().map(|(_, p, l)| (p, l)).collect()
}

/// The most of a value or a why the hub takes, in UTF-16 units as it counts.
const MOST: usize = 2000;

/// What keeps a change (`value` given) or a revoke from going to the hub.
pub fn problem(value: Option<&str>, why: &str, now: &str) -> Option<&'static str> {
    let long = |s: &str| s.encode_utf16().count() > MOST;
    if let Some(value) = value {
        if value.trim().is_empty() {
            return Some("Say what it should be instead.");
        }
        if value.trim() == now.trim() {
            return Some("That’s what it is already.");
        }
        if long(value) {
            return Some("Keep it under 2,000 characters.");
        }
    }
    if why.trim().is_empty() {
        return Some("Say why, in a few words: the lead reads it.");
    }
    long(why).then_some("Keep the why under 2,000 characters.")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::Json;
    use crate::wire::Wire;

    fn one(id: u32, key: &str, value: &str, state: &str, more: &str) -> String {
        format!(
            r#"{{"decisionId":"D{id}","key":"{key}","value":"{value}","state":"{state}","source":"lead","at":"2026-12-{id:02}T08:00:00Z","scope":{{"kind":"project"}}{more}}}"#
        )
    }

    fn read(all: &[String]) -> Vec<Thread> {
        let json = format!(
            r#"{{"decisions":[{}],"orders":[{{"workstreamId":"W1","title":"New shop"}}]}}"#,
            all.join(",")
        );
        threads(&Json::parse_str(&json).and_then(Decisions::wire).unwrap())
    }

    fn some() -> Vec<Thread> {
        let order = r#","scope":{"kind":"workstream","workstreamId":"W1"},"source":"human""#;
        read(&[
            one(9, "merge.style", "rebase", "retired", r#","retired":{"by":"human:a","at":"2026-12-10T08:00:00Z","why":"too slow"}"#),
            one(3, "api.health.path", "/health", "superseded", ""),
            one(4, "api.health.path", "/up", "active", r#","why":"shorter""#),
            one(7, "ui_colour", "blue", "active", order),
        ])
    }

    #[test]
    fn a_question_has_one_row_with_the_answer_in_force_on_top() {
        let rows: Vec<_> = some()
            .iter()
            .map(|t| (t.words.clone(), t.head.value.clone(), t.live, t.line()))
            .collect();
        let row = |a: &str, b: &str, live, c: &str| (a.into(), b.into(), live, c.into());
        assert_eq!(
            rows,
            [
                row("UI colour", "blue", true, "You · New shop"),
                row("API health path", "/up", true, "Lead · This bot · 1 earlier"),
                row("Merge style", "rebase", false, "Lead · This bot"),
            ]
        );
        let all = some();
        assert_eq!(fate(&all[1].earlier[0]), "Replaced");
        assert_eq!(fate(&all[2].head), "Revoked by you");
        assert_eq!(all[2].at() - all[2].head.at.0, 86_400_000);
    }

    #[test]
    fn it_is_found_by_every_word_whoever_said_it() {
        let all = some();
        let found = |f: Filter| {
            let hit = all.iter().filter(|t| f.takes(t));
            hit.map(|t| &*t.head.id).collect::<Vec<_>>()
        };
        let query = |q: &str| Filter {
            query: q.into(),
            ..Filter::default()
        };
        assert_eq!(found(query(" SHORTER health ")), ["D4"]);
        assert_eq!(found(query("slow")), ["D9"]);
        assert_eq!(found(query("nope")), [""; 0]);
        let you = Filter {
            who: Who::You,
            ..Filter::default()
        };
        assert_eq!(found(you), ["D7"]);
        let here = Filter {
            place: Some(Place::Bot),
            ..Filter::default()
        };
        assert_eq!(found(here), ["D4", "D9"]);
        assert_eq!(
            places(&all),
            [(Place::Order("W1".into()), "New shop".into())]
        );
    }

    #[test]
    fn an_overturn_says_what_is_missing() {
        assert_eq!(
            problem(Some(" "), "x", "a"),
            Some("Say what it should be instead.")
        );
        assert_eq!(
            problem(Some("a "), "x", "a"),
            Some("That’s what it is already.")
        );
        assert!(problem(Some("b"), "", "a").is_some_and(|p| p.starts_with("Say why")));
        assert_eq!(problem(None, "x", "a"), None);
        assert!(problem(None, &"é".repeat(2001), "a").is_some());
        assert_eq!(problem(None, &"é".repeat(2000), "a"), None);
    }
}
