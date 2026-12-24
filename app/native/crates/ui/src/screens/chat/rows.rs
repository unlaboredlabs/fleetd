//! The conversation as rows, derived from its messages: where a day starts, a run of bubbles breaks, bots' texts fold.

use link::model::{Author, Message};

use super::bubble;
use crate::words;

/// By place in the messages, so that a row is small and never holds words.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Row {
    /// What stands over the oldest message.
    Top,
    /// After the message of this seq some are missing, until they are read.
    Gap(u64),
    /// The first message not yet seen comes next.
    New,
    /// A day, or a pause of an hour.
    Stamp(usize),
    Event(usize),
    /// A question to answer, a command to approve: a row of its own, in no run.
    Card(usize),
    Message {
        at: usize,
        /// Opens its run: it names its writer, when that isn't you.
        first: bool,
        end: bool,
    },
    /// Texts with one other bot, `from..to`, folded into one line.
    Relays {
        from: usize,
        to: usize,
        first: bool,
    },
    /// The bot is at work on what I asked: its answer comes whole, in this place.
    Wake,
}

const RUN: i64 = 5 * 60_000;
const PAUSE: i64 = 60 * 60_000;

pub fn key(m: &Message) -> &str {
    m.client_id.as_deref().unwrap_or(&m.id)
}

fn same_writer(a: &Message, b: &Message) -> bool {
    a.author == b.author && a.mine == b.mine && a.person == b.person && a.by == b.by
}

/// `new` is the message the "New" line stands over; `gaps` the seqs after which messages are missing; `wake` whether the
/// bot works in silence; `simple` whether its chat leaves out its work.
pub fn derive(messages: &[Message], new: Option<&str>, gaps: &[u64], wake: bool, simple: bool) -> Vec<Row> {
    let gap = |a: &Message, b: &Message| gaps.iter().copied().find(|&g| a.seq <= g && g < b.seq);
    let mut rows = Vec::with_capacity(messages.len() + messages.len() / 8 + 2);
    rows.push(Row::Top);
    // The message a run would go on from.
    let mut before: Option<&Message> = None;
    let mut last: Option<&Message> = None;
    let mut i = 0;
    while i < messages.len() {
        let m = &messages[i];
        if simple && bubble::is_bare(m) {
            i += 1;
            continue;
        }
        if let Some(gap) = last.and_then(|l| gap(l, m)) {
            rows.push(Row::Gap(gap));
            (before, last) = (None, None);
        }
        if last.is_none_or(|l| words::day(l.at) != words::day(m.at) || m.at - l.at > PAUSE) {
            rows.push(Row::Stamp(i));
            before = None;
        }
        if new == Some(key(m)) {
            rows.push(Row::New);
            before = None;
        }
        if m.relay.is_some() {
            let more = messages[i..].windows(2).take_while(|two| {
                let n = &two[1];
                gap(&two[0], n).is_none()
                    && n.relay.is_some()
                    && n.by == m.by
                    && words::day(n.at) == words::day(m.at)
                    && new != Some(key(n))
            });
            let to = i + 1 + more.count();
            let first = !matches!(rows.last(), Some(Row::Relays { .. }));
            rows.push(Row::Relays { from: i, to, first });
            last = Some(&messages[to - 1]);
            before = None;
            i = to;
            continue;
        }
        if m.card.is_some() {
            if !(m.text.trim().is_empty() && m.parts.is_empty()) {
                rows.push(Row::Message {
                    at: i,
                    first: true,
                    end: true,
                });
            }
            rows.push(Row::Card(i));
            before = None;
        } else if matches!(m.author, Author::Other(_)) {
            rows.push(Row::Event(i));
            before = None;
        } else {
            let first = before.is_none_or(|b| !same_writer(b, m) || m.at - b.at > RUN);
            if !first && let Some(Row::Message { end, .. }) = rows.last_mut() {
                *end = false;
            }
            rows.push(Row::Message {
                at: i,
                first,
                end: true,
            });
            before = Some(m);
        }
        last = Some(m);
        i += 1;
    }
    if wake {
        rows.push(Row::Wake);
    }
    rows
}

#[cfg(test)]
mod tests {
    use link::calls::approvals::Item;
    use link::json::Json;
    use link::model::Relay;
    use link::wire::Wire;

    use super::*;

    #[test]
    fn runs_break_where_the_reader_would() {
        const NOON: i64 = 1_792_400_587_195;
        let said = |id: &str, min: i64, mine: bool| Message {
            id: id.into(),
            at: NOON + min * 60_000,
            mine,
            author: if mine { Author::Human } else { Author::Lead },
            ..Message::default()
        };
        let mut relay = said("e", 7, false);
        relay.relay = Some(Relay::From);
        let mut asks = said("g", 101, false);
        let request = include_str!("../../../../../../desktop/fixtures/inline/asks.json");
        let request = Json::parse_str(request).unwrap().get("items").unwrap();
        asks.card = request.items().unwrap().find_map(Item::wire).map(Box::new);
        let all = [
            said("a", 0, false),
            said("b", 1, false),
            said("c", 2, true),
            said("d", 7, true),
            relay.clone(),
            relay,
            said("f", 100, false),
            asks,
            said("h", 102, false),
        ];
        let message = |at, first, end| Row::Message { at, first, end };
        assert_eq!(
            derive(&all, Some("f"), &[], true, false),
            [
                Row::Top,
                Row::Stamp(0),
                message(0, true, false),
                message(1, false, true),
                message(2, true, false),
                message(3, false, true),
                Row::Relays {
                    from: 4,
                    to: 6,
                    first: true
                },
                Row::Stamp(6),
                Row::New,
                message(6, true, true),
                Row::Card(7),
                message(8, true, true),
                Row::Wake,
            ]
        );
    }

    #[test]
    fn nothing_runs_on_over_messages_that_are_missing() {
        let said = |seq: u64, relay: bool| Message {
            id: format!("m{seq}"),
            seq,
            at: 1_792_400_587_195 + seq as i64,
            author: Author::Lead,
            relay: relay.then_some(Relay::From),
            ..Message::default()
        };
        let all = [(3, false), (4, false), (90, false), (91, true), (200, true), (0, false)];
        let all = all.map(|(seq, relay)| said(seq, relay));
        let message = |at, first, end| Row::Message { at, first, end };
        let relays = |from| Row::Relays { from, to: from + 1, first: true };
        assert_eq!(
            derive(&all, None, &[5, 91], false, false),
            [
                Row::Top,
                Row::Stamp(0),
                message(0, true, false),
                message(1, false, true),
                Row::Gap(5),
                Row::Stamp(2),
                message(2, true, true),
                relays(3),
                Row::Gap(91),
                Row::Stamp(4),
                relays(4),
                message(5, true, true),
            ]
        );
    }
}
