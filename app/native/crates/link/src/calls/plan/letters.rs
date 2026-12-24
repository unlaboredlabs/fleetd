//! What agents of a bot wrote each other, in words: who to whom, and what became of it. The rules are today's app's
//! (`screens/dms/model.ts`), with the agents by their titles: a line here never holds an internal id a name is known for.

use super::{Letter, Outcome, Recipient};

/// A line's words, and whether they are what the person wants to know first.
#[derive(Clone, Debug, PartialEq)]
pub struct State {
    pub text: String,
    pub strong: bool,
    pub failed: bool,
}

pub const NOTE: &str =
    "its agents see it at the top of their agent list; it doesn’t restart any agent that has stopped";

/// The hub's words without a full stop at the end, so that a sentence can go on.
fn clause(detail: Option<&str>) -> Option<String> {
    let said = detail?
        .trim()
        .trim_end_matches(|c: char| c == '.' || c.is_whitespace());
    (!said.is_empty()).then(|| said.replace('\'', "’"))
}

/// Why it wasn't started again: the first clause, with the recipient as "it".
fn guard(t: &Recipient) -> Option<String> {
    let first = clause(t.detail.as_deref()?.split(": ").next())?;
    let own = first
        .strip_prefix(&*t.agent)
        .and_then(|rest| rest.strip_prefix(' '))
        .map(|rest| format!("it {rest}"));
    Some(own.unwrap_or(first))
}

fn with(words: &str, why: Option<String>) -> String {
    match why {
        Some(why) => format!("{words}: {why}"),
        None => words.into(),
    }
}

/// What one recipient did with it, after its name.
pub fn receipt(t: &Recipient) -> String {
    let why = clause(t.detail.as_deref());
    match &t.outcome {
        Outcome::Delivered if t.at.is_some() => "delivered".into(),
        Outcome::Queued | Outcome::Delivered => "queued for delivery".into(),
        Outcome::Held => match why {
            Some(why) => format!("held: {why}"),
            None => "isn’t running: kept for its next run".into(),
        },
        Outcome::Woke => match why {
            Some(why) => format!("was started again: {why}"),
            None => "was started again to read it".into(),
        },
        Outcome::NotWoken => format!(
            "{}. Kept for its next run",
            with("wasn’t started again", guard(t))
        ),
        Outcome::Refused => with("not sent", why),
        Outcome::Other(word) => word.replace('_', " "),
    }
}

/// A receipt on an agent's own page. `received`: from the side of the one it came to.
pub fn card(t: &Recipient, received: bool, clock: impl Fn(i64) -> String) -> String {
    let why = clause(t.detail.as_deref());
    let at = t.at.map(|at| clock(at.0));
    match &t.outcome {
        Outcome::Delivered if at.is_some() => {
            let word = if received { "Received" } else { "Delivered" };
            format!("{word}, {}.", at.unwrap_or_default())
        }
        Outcome::Queued | Outcome::Delivered => "Queued for delivery.".into(),
        Outcome::Held => format!(
            "Held: {}.",
            why.unwrap_or_else(|| "it isn’t running, and reads this when it runs again".into())
        ),
        Outcome::Woke => {
            let when = at.map_or(String::new(), |at| format!(", {at}"));
            format!("{}.", with(&format!("Started it again to read this{when}"), why))
        }
        Outcome::NotWoken => format!(
            "{}. Kept for its next run.",
            with("Didn’t start it again", guard(t))
        ),
        Outcome::Refused => format!("{}.", with("Not sent", why)),
        Outcome::Other(word) => format!("{}.", word.replace('_', " ")),
    }
}

/// What a row says of it. `name`: an agent by its title.
pub fn state(m: &Letter, name: impl Fn(&Recipient) -> String) -> State {
    let find = |outcome: Outcome| m.to.iter().find(|t| t.outcome == outcome);
    let one = m.to.len() == 1;
    let plain = |text: String| State {
        text,
        strong: false,
        failed: false,
    };
    let strong = |text: String| State {
        text,
        strong: true,
        failed: false,
    };
    if m.note {
        return plain("note".into());
    }
    if let Some(t) = find(Outcome::NotWoken) {
        return strong(match one {
            true => "didn’t start it again".into(),
            false => format!("didn’t start {} again", name(t)),
        });
    }
    if let Some(t) = find(Outcome::Refused) {
        let text = match one {
            true => "not sent".into(),
            false => format!("not sent to {}", name(t)),
        };
        return State {
            failed: true,
            ..strong(text)
        };
    }
    if let Some(t) = find(Outcome::Woke) {
        return strong(match one {
            true => "started it again".into(),
            false => format!("started {} again", name(t)),
        });
    }
    let held = m.to.iter().filter(|t| t.outcome == Outcome::Held).count();
    let queued =
        m.to.iter()
            .filter(|t| matches!(t.outcome, Outcome::Queued | Outcome::Delivered))
            .filter(|t| t.outcome == Outcome::Queued || t.at.is_none())
            .count();
    let got = m.to.len() - held - queued;
    plain(match (got, queued, held) {
        _ if one && queued == 1 => "queued".into(),
        _ if one && held == 1 => "held".into(),
        _ if one => "delivered".into(),
        (_, 0, 0) => format!("delivered to {got}"),
        (0, 0, _) => format!("held for {held}"),
        _ => [(got, "delivered"), (queued, "queued"), (held, "held")]
            .iter()
            .filter(|(n, _)| *n > 0)
            .map(|(n, word)| format!("{n} {word}"))
            .collect::<Vec<_>>()
            .join(", "),
    })
}

/// "Fix the login → Test the login": who wrote to whom.
pub fn route(m: &Letter, name: impl Fn(&str, Option<&str>) -> String) -> String {
    let to = match m.note {
        true => "the bot".into(),
        false => {
            let all: Vec<_> =
                m.to.iter()
                    .map(|t| name(&t.agent, t.title.as_deref()))
                    .collect();
            all.join(", ")
        }
    };
    format!("{} → {to}", name(&m.from.agent, m.from.title.as_deref()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::Json;
    use crate::wire::Wire;

    fn letter(to: &[(&str, &str, &str)]) -> Letter {
        let to: Vec<_> = to
            .iter()
            .map(|(id, outcome, more)| {
                format!(r#"{{"taskId":"{id}","title":"Agent {id}","outcome":"{outcome}"{more}}}"#)
            })
            .collect();
        let json = format!(
            r#"{{"id":"M10","from":{{"taskId":"T1","title":"First"}},"text":"hi","sentAt":"2026-12-24T08:00:00Z","to":[{}]}}"#,
            to.join(",")
        );
        Json::parse_str(&json).and_then(Letter::wire).unwrap()
    }

    const AT: &str = r#","at":"2026-12-24T08:01:00Z""#;

    fn said(to: &[(&str, &str, &str)]) -> (String, bool) {
        let s = state(&letter(to), |t| t.title.clone().unwrap());
        (s.text, s.strong)
    }

    #[test]
    fn a_row_says_first_what_matters_most() {
        let quiet = |text: &str| (text.to_owned(), false);
        let loud = |text: &str| (text.to_owned(), true);
        assert_eq!(said(&[("T2", "delivered", AT)]), quiet("delivered"));
        assert_eq!(said(&[("T2", "delivered", "")]), quiet("queued"));
        let two = [("T2", "delivered", AT), ("T3", "held", AT)];
        assert_eq!(said(&two), quiet("1 delivered, 1 held"));
        assert_eq!(said(&[two[0], two[0]]), quiet("delivered to 2"));
        assert_eq!(said(&[two[1], two[1]]), quiet("held for 2"));
        assert_eq!(said(&[("T2", "woke", AT)]), loud("started it again"));
        assert_eq!(
            said(&[two[0], ("T3", "not_woken", AT)]),
            loud("didn’t start Agent T3 again")
        );
        assert_eq!(said(&[two[0], ("T3", "refused", "")]), loud("not sent to Agent T3"));
    }

    #[test]
    fn receipts_say_why() {
        let m = letter(&[
            ("T2", "not_woken", r#","detail":"T2 has finished and isn't waiting on T1: it gets it later.""#),
            ("T3", "refused", r#","detail":"it is over.""#),
            ("T4", "woke", AT),
        ]);
        let all: Vec<_> = m.to.iter().map(receipt).collect();
        assert_eq!(
            all,
            [
                "wasn’t started again: it has finished and isn’t waiting on T1. Kept for its next run",
                "not sent: it is over",
                "was started again to read it",
            ]
        );
        let clock = |_| "9:01".to_owned();
        assert_eq!(
            card(&m.to[2], true, clock),
            "Started it again to read this, 9:01."
        );
        let got = letter(&[("T2", "delivered", AT)]);
        assert_eq!(card(&got.to[0], true, clock), "Received, 9:01.");
        assert_eq!(card(&got.to[0], false, clock), "Delivered, 9:01.");
    }

    #[test]
    fn the_route_says_titles() {
        let m = letter(&[("T2", "held", ""), ("T3", "held", "")]);
        let name = |_: &str, title: Option<&str>| title.unwrap().to_owned();
        assert_eq!(route(&m, name), "First → Agent T2, Agent T3");
    }
}
