//! What a bot's lead asked of other bots, as rows: the ask in a line, how its order is going, and whether it was taken
//! into the order of an earlier one. The rules are today's app's (`screens/asked/askedModel.ts`).

use super::{AskOrder, Asked, OrderState};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Stand {
    Waiting,
    Working,
    Merged,
    Done,
    Stopped,
}

impl Stand {
    pub fn word(self) -> &'static str {
        match self {
            Stand::Waiting => "Waiting",
            Stand::Working => "Working",
            Stand::Merged => "Merged",
            Stand::Done => "Done",
            Stand::Stopped => "Stopped",
        }
    }

    pub fn hint(self) -> &'static str {
        match self {
            Stand::Waiting => {
                "No order yet: its lead hasn’t opened one, or answered in its chat without one"
            }
            Stand::Working => "Its order is under way",
            Stand::Merged => "Its order is done, and its work merged",
            Stand::Done => "Its order is done",
            Stand::Stopped => "Its order was stopped before it was done",
        }
    }

    pub fn of(order: &AskOrder) -> Self {
        match order.state {
            OrderState::Stopped => Stand::Stopped,
            OrderState::Done if order.merged => Stand::Merged,
            OrderState::Done => Stand::Done,
            _ => Stand::Working,
        }
    }
}

/// Any of its orders still under way, else the furthest any got; none yet is waiting.
pub fn stand(orders: &[AskOrder]) -> Stand {
    [Stand::Working, Stand::Merged, Stand::Done, Stand::Stopped]
        .into_iter()
        .find(|s| orders.iter().any(|o| Stand::of(o) == *s))
        .unwrap_or(Stand::Waiting)
}

/// Which asks, listed newest first, have all their orders among those of an earlier one.
pub fn folded(asks: &[Asked]) -> Vec<bool> {
    let mut earlier = std::collections::HashSet::new();
    let mut out: Vec<bool> = asks
        .iter()
        .rev()
        .map(|ask| {
            let all = !ask.orders.is_empty() && ask.orders.iter().all(|o| earlier.contains(&*o.id));
            earlier.extend(ask.orders.iter().map(|o| &*o.id));
            all
        })
        .collect();
    out.reverse();
    out
}

/// The ask in a line: its first, past what a lead says when it passes a person's words on, and those words alone when
/// it quotes them.
pub fn summary(text: &str) -> String {
    let first = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    let rest = relayed(first);
    let quoted = rest.and_then(|r| {
        let inner = r.strip_prefix(['"', '“'])?;
        inner[..inner.find(['"', '”'])?].into()
    });
    let words = quoted.or(rest).unwrap_or(first).trim();
    let words = if words.is_empty() { first } else { words };
    let mut chars = words.chars();
    match chars.next() {
        Some(c) => c.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

/// What follows "From the person, relayed by their lead (their words: …".
fn relayed(line: &str) -> Option<&str> {
    let from = after(line, "from ")?;
    let who = ["the person", "your person"]
        .iter()
        .find_map(|who| after(from, who))
        .filter(|r| r.starts_with([',', ' ']))
        .or_else(|| {
            let end = from.find([' ', ',', ':'])?;
            (end > 0).then(|| &from[end..])
        })?;
    let rest = who.strip_prefix(',').unwrap_or(who);
    let rest = rest.strip_prefix(' ')?;
    let rest = one_of(rest, &["relayed ", "passed on ", "forwarded "])?;
    let rest = after(rest, "by ")?;
    let rest = one_of(rest, &["their ", "the ", "your "])?;
    let rest = after(rest, "lead")?.trim_start();
    let bracket = rest.strip_prefix('(').and_then(|r| {
        let r = after(r, "in ").unwrap_or(r);
        after(r, "their words:")
    });
    Some(
        bracket
            .or_else(|| rest.strip_prefix(':'))
            .unwrap_or(rest)
            .trim_start(),
    )
}

fn one_of<'a>(text: &'a str, heads: &[&str]) -> Option<&'a str> {
    heads.iter().find_map(|h| after(text, h))
}

/// Past `head`, in any case.
fn after<'a>(text: &'a str, head: &str) -> Option<&'a str> {
    let (start, rest) = text.split_at_checked(head.len())?;
    start.eq_ignore_ascii_case(head).then_some(rest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::Json;
    use crate::wire::Wire;

    fn ask(orders: &str) -> Asked {
        let json = format!(
            r#"{{"handle":"a","to":{{"machineId":"m","projectId":"p"}},"toTitle":"Shop","text":"x","at":"2026-12-24T08:00:00Z","orders":[{orders}]}}"#
        );
        Json::parse_str(&json).and_then(Asked::wire).unwrap()
    }

    fn order(id: &str, state: &str, more: &str) -> String {
        format!(r#"{{"workstreamId":"{id}","title":"t","state":"{state}"{more}}}"#)
    }

    #[test]
    fn a_line_starts_after_the_relay() {
        for (said, line) in [
            ("\n  fix the cart\nand more", "Fix the cart"),
            (
                "From the person, relayed by their lead (their words: \"make it blue\"): the button",
                "Make it blue",
            ),
            (
                "From Ada, passed on by the lead: ship it on Friday",
                "Ship it on Friday",
            ),
            (
                "From your person forwarded by your lead (in their words: “now”)",
                "Now",
            ),
            ("From here on, use tabs", "From here on, use tabs"),
            ("From Ada, relayed by their lead", "From Ada, relayed by their lead"),
        ] {
            assert_eq!(summary(said), line);
        }
    }

    #[test]
    fn it_stands_as_the_furthest_of_its_orders() {
        let of = |orders: &[String]| stand(&ask(&orders.join(",")).orders);
        assert_eq!(of(&[]), Stand::Waiting);
        let done = order("W1", "done", "");
        let merged = order("W2", "done", r#","merged":true"#);
        let stopped = order("W3", "stopped", "");
        assert_eq!(of(&[stopped.clone(), done.clone()]), Stand::Done);
        assert_eq!(of(&[done.clone(), merged.clone()]), Stand::Merged);
        assert_eq!(of(&[merged, order("W4", "open", "")]), Stand::Working);
        assert_eq!(of(&[stopped]), Stand::Stopped);
    }

    #[test]
    fn an_ask_is_folded_into_an_earlier_ones_order() {
        let (a, b) = (order("W1", "open", ""), order("W2", "open", ""));
        let asks = [ask(&a), ask(""), ask(&format!("{a},{b}")), ask(&a)];
        assert_eq!(folded(&asks), [true, false, false, false]);
    }
}
