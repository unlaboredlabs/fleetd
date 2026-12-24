//! What is worth a notification, read from the hub's events: what it marks for attention (its rules, not ours), the
//! lead waiting on the person's reply, and the lead done with what they asked. Routine progress never alerts. The
//! rules are today's app's (`shell/notifier.ts`); when and how one shows is the program's.

use std::collections::BTreeMap;

use crate::json::Json;
use crate::model::BotId;
use crate::wire::Time;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Alert {
    /// Whose chat it opens; none for a machine or the workspace.
    pub bot: Option<BotId>,
    /// The message it is about, when the hub names one.
    pub message: Option<String>,
    pub kind: Kind,
    /// Shown in quiet hours too.
    pub urgent: bool,
    /// One line.
    pub text: String,
    pub at: i64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Kind {
    /// The lead asks something.
    Reply,
    /// A command, a secret, a sign-in to answer.
    Approval,
    /// The lead is done with what the person asked.
    Done,
    Machine,
    #[default]
    Other,
}

/// "The lead finished what you asked", per bot: a message from a person, then the lead at work, then idle without
/// asking anything. The lead's own wakes start no request, so they never alert.
#[derive(Default)]
pub struct Alerts(BTreeMap<BotId, Asked>);

#[derive(Clone, Copy, PartialEq)]
enum Asked {
    Waiting,
    Working,
}

impl Alerts {
    /// Takes each live event of the hub, once. `me` is the person signed in; `working`, whether the lead of the bot
    /// it names worked as the app last knew, so a message sent into a turn counts that turn.
    pub fn see(&mut self, event: Json<'_>, me: Option<&str>, working: bool) -> Option<Alert> {
        let data = event.get("data").unwrap_or(Json::NULL);
        // For other people only: a deleted bot's.
        if let (Some(me), Some(mut people)) = (me, data.get("people").and_then(Json::items))
            && !people.any(|p| p.str().as_deref() == Some(me))
        {
            return None;
        }
        let kind = event.get("type")?.str()?;
        let yes = |key: &str| data.get(key).and_then(Json::bool) == Some(true);
        // chat.message and chat.waiting name the bot in the data, the others at the top.
        let named = data.get("projectRef").and_then(bot);
        let at = event
            .get("at")
            .and_then(Json::str)
            .and_then(|at| Time::parse(&at));
        let alert = Alert {
            at: at.map_or(0, |at| at.0),
            ..Alert::default()
        };
        if let Some(bot) = &named
            && self.finished(bot, &kind, data, working)
        {
            return Some(Alert {
                bot: named,
                kind: Kind::Done,
                text: "The lead finished what you asked".into(),
                ..alert
            });
        }
        let asks = kind == "chat.waiting" && yes("needsYou");
        let attention = event.get("attention").and_then(Json::str);
        let urgent = attention.as_deref() == Some("urgent");
        if !asks && !urgent && attention.as_deref() != Some("loud") {
            return None;
        }
        let text = if asks {
            "The lead is waiting for your reply".into()
        } else {
            let said = event.get("summary").and_then(Json::str);
            line(&said.unwrap_or_default(), 140)
        };
        Some(Alert {
            bot: named.or_else(|| bot(event)),
            message: data
                .get("messageId")
                .and_then(Json::str)
                .map(|id| id.into_owned()),
            kind: match &*kind {
                "chat.waiting" => Kind::Reply,
                "thread.waiting" => Kind::Approval,
                k if k.starts_with("request.") => Kind::Approval,
                k if ["machine.", "doctor.", "usage."]
                    .iter()
                    .any(|p| k.starts_with(p)) =>
                {
                    Kind::Machine
                }
                _ => Kind::Other,
            },
            urgent: urgent && !asks,
            text,
            ..alert
        })
    }

    fn finished(&mut self, bot: &BotId, kind: &str, data: Json<'_>, working: bool) -> bool {
        let yes = |key: &str| data.get(key).and_then(Json::bool) == Some(true);
        if kind == "chat.message" {
            if data.get("author").and_then(Json::str).as_deref() == Some("human") {
                let state = if working {
                    Asked::Working
                } else {
                    Asked::Waiting
                };
                self.0.entry(bot.clone()).or_insert(state);
            }
            return false;
        }
        let Some(state) = self.0.get_mut(bot).filter(|_| kind == "chat.waiting") else {
            return false;
        };
        if yes("leadWorking") {
            *state = Asked::Working;
            return false;
        }
        let was = *state;
        // Idle before the lead took the message up: still waiting for the turn.
        if was == Asked::Waiting && !yes("needsYou") {
            return false;
        }
        self.0.remove(bot);
        was == Asked::Working && !yes("needsYou")
    }
}

fn bot(named: Json<'_>) -> Option<BotId> {
    let part = |key: &str| Some(named.get(key)?.str()?.into_owned());
    Some(BotId {
        machine: part("machineId")?,
        project: part("projectId")?,
    })
}

/// On one line, cut at `max` characters; a cut never leaves half of a joined emoji or an accent alone.
fn line(text: &str, max: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let Some((mut end, _)) = flat.char_indices().nth(max - 1) else {
        return flat;
    };
    if flat[end..].chars().nth(1).is_none() {
        return flat;
    }
    let joins = |c: char| matches!(c, '\u{200d}' | '\u{300}'..='\u{36f}' | '\u{fe00}'..='\u{fe0f}' | '\u{1f3fb}'..='\u{1f3ff}');
    while let Some(before) = flat[..end].chars().next_back()
        && (before == '\u{200d}' || flat[end..].starts_with(joins))
    {
        end -= before.len_utf8();
    }
    format!("{}…", &flat[..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    const REF: &str = r#""projectRef":{"machineId":"m","projectId":"p"}"#;

    fn see(alerts: &mut Alerts, event: &str, working: bool) -> Option<Alert> {
        let event = event.replace("REF", REF);
        alerts.see(Json::parse_str(&event).unwrap(), Some("me"), working)
    }

    fn p() -> Option<BotId> {
        Some(BotId {
            machine: "m".into(),
            project: "p".into(),
        })
    }

    #[test]
    fn only_what_needs_the_person_alerts() {
        let mut a = Alerts::default();
        let mut one = |event: &str| see(&mut a, event, false);
        assert_eq!(one(r#"{"type":"task.started","summary":"x"}"#), None);
        assert_eq!(
            one(r#"{"type":"chat.waiting","data":{"needsYou":false,REF}}"#),
            None
        );
        let asked = one(r#"{"type":"chat.waiting","at":"2026-12-24T08:00:00.000Z","data":{"needsYou":true,"messageId":"msg_1",REF}}"#).unwrap();
        assert_eq!(asked.kind, Kind::Reply);
        assert_eq!((asked.bot, asked.message.as_deref()), (p(), Some("msg_1")));
        assert_eq!(asked.text, "The lead is waiting for your reply");
        assert_eq!(asked.at, 1_798_099_200_000);
        let request = one(r#"{"type":"request.opened","attention":"loud","summary":"Approve:\n  push","machineId":"m","projectId":"p"}"#).unwrap();
        assert_eq!((request.kind, request.bot), (Kind::Approval, p()));
        assert_eq!(
            (request.text.as_str(), request.urgent),
            ("Approve: push", false)
        );
        let down = one(r#"{"type":"machine.offline","attention":"urgent","summary":"devbox is down","machineId":"m"}"#).unwrap();
        assert_eq!(
            (down.kind, down.bot, down.urgent),
            (Kind::Machine, None, true)
        );
    }

    #[test]
    fn other_peoples_events_stay_theirs() {
        let mut a = Alerts::default();
        let event = |who: &str| {
            format!(
                r#"{{"type":"project.deleted","attention":"loud","summary":"gone","data":{{"people":["{who}"]}}}}"#
            )
        };
        assert!(see(&mut a, &event("me"), false).is_some());
        assert!(see(&mut a, &event("you"), false).is_none());
        assert!(
            a.see(Json::parse_str(&event("you")).unwrap(), None, false)
                .is_some()
        );
    }

    #[test]
    fn the_lead_done_alerts_once_and_only_after_a_message() {
        let wrote = r#"{"type":"chat.message","data":{"author":"human",REF}}"#;
        let busy = r#"{"type":"chat.waiting","data":{"leadWorking":true,REF}}"#;
        let idle = r#"{"type":"chat.waiting","data":{"leadWorking":false,"needsYou":false,REF}}"#;
        let asks = r#"{"type":"chat.waiting","data":{"needsYou":true,REF}}"#;
        let kinds = |events: &[&str], working: bool| {
            let mut a = Alerts::default();
            let seen = events.iter().filter_map(|e| see(&mut a, e, working));
            seen.map(|a| a.kind).collect::<Vec<_>>()
        };
        // Its own wake.
        assert_eq!(kinds(&[busy, idle], false), []);
        assert_eq!(
            kinds(&[wrote, idle, busy, idle, busy, idle], false),
            [Kind::Done]
        );
        // Written into a turn.
        assert_eq!(kinds(&[wrote, idle], true), [Kind::Done]);
        assert_eq!(kinds(&[wrote, busy, asks, idle], false), [Kind::Reply]);
    }

    #[test]
    fn a_line_is_cut_between_whole_characters() {
        assert_eq!(line(" a \n b ", 3), "a b");
        assert_eq!(line("abcd", 4), "abcd");
        assert_eq!(line("abcde", 4), "abc…");
        assert_eq!(line("ab👩\u{200d}💻cdef", 5), "ab…");
    }
}
