//! A range of the person's own, in Factory and in Agent time.

use rune::{Cx, El, TextEdit, Tx};

use super::format::{DAY, field_when, parse_when};
use crate::State as App;
use crate::kit::field::field;
use crate::kit::{Dialog, Kind, button, dialog};

/// Since, and until when it isn't now.
pub type Span = (i64, Option<i64>);

const UNREAD: &str = "Couldn’t read that date. Use 2026-10-12 or 2026-10-12 09:30.";

pub struct Custom {
    since: TextEdit,
    until: TextEdit,
    /// It was applied once, so it says what is wrong.
    tried: bool,
}

impl Default for Custom {
    fn default() -> Custom {
        Custom::of(None, 0)
    }
}

/// Where a page keeps it, and what it does with one.
#[derive(Clone, Copy)]
pub struct Place {
    pub keys: [&'static str; 3],
    pub at: fn(&mut App) -> &mut Custom,
    pub close: fn(&mut App),
    pub apply: fn(&mut App, Span, &mut Tx),
}

impl Custom {
    /// From the last one, or a week.
    pub fn of(was: Option<Span>, now: i64) -> Custom {
        let (since, until) = was.unwrap_or((now - 7 * DAY, None));
        let until = until.map(field_when).unwrap_or_default();
        Custom {
            since: TextEdit::new(field_when(since)),
            until: TextEdit::new(&until),
            tried: false,
        }
    }

    /// What it says, or what is wrong in each of its fields.
    fn read(&self) -> Result<Span, [Option<&'static str>; 2]> {
        let since = parse_when(&self.since.text);
        let written = !self.until.text.trim().is_empty();
        let until = parse_when(&self.until.text);
        match (since, until) {
            (Some(since), None) if !written => Ok((since, None)),
            (Some(since), Some(until)) if until > since => Ok((since, Some(until))),
            (Some(_), Some(_)) => Err([None, Some("The end is before the start.")]),
            _ => Err([
                since.is_none().then_some(UNREAD),
                (written && until.is_none()).then_some(UNREAD),
            ]),
        }
    }
}

fn apply(s: &mut App, p: Place, tx: &mut Tx) {
    let custom = (p.at)(s);
    custom.tried = true;
    if let Ok(span) = custom.read() {
        (p.close)(s);
        (p.apply)(s, span, tx);
    }
}

pub fn view(c: &Custom, now: i64, p: Place, cx: &Cx<App>) -> El {
    let wrong = c.read().err().filter(|_| c.tried).unwrap_or_default();
    let [key, since, until] = p.keys;
    let from = field(cx, since, "From", &c.since, move |s| &mut (p.at)(s).since)
        .mono()
        .placeholder("2026-10-12 09:00")
        .error(wrong[0])
        .autofocus()
        .on_submit(move |s, tx| apply(s, p, tx));
    let to = field(cx, until, "To", &c.until, move |s| &mut (p.at)(s).until)
        .mono()
        .placeholder(&field_when(now))
        .describe("Empty means now.")
        .error(wrong[1])
        .on_submit(move |s, tx| apply(s, p, tx));
    let cancel = button(
        cx,
        format!("{key}.cancel"),
        "Cancel",
        Kind::Secondary,
        move |s: &mut App| (p.close)(s),
    );
    let done = button(
        cx,
        format!("{key}.apply"),
        "Apply",
        Kind::Primary,
        move |s: &mut App, tx: &mut Tx| apply(s, p, tx),
    );
    let all = Dialog {
        title: "Custom range".into(),
        words: Some("Your local time: 2026-10-12, or 2026-10-12 09:30.".into()),
        body: vec![from.build(), to.build()],
        foot: vec![cancel.build(), done.build()],
        width: 440.0,
    };
    dialog(cx, key, all, move |s: &mut App| (p.close)(s))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_range_says_what_is_wrong_with_it() {
        let read = |since: &str, until: &str| {
            Custom {
                since: TextEdit::new(since),
                until: TextEdit::new(until),
                tried: true,
            }
            .read()
        };
        let at = |s: &str| parse_when(s).unwrap();
        assert_eq!(read("2026-10-12", ""), Ok((at("2026-10-12"), None)));
        assert_eq!(
            read("2026-10-12", "2026-10-13 09:30"),
            Ok((at("2026-10-12"), Some(at("2026-10-13 09:30"))))
        );
        assert_eq!(
            read("2026-10-12", "2026-10-12"),
            Err([None, Some("The end is before the start.")])
        );
        assert_eq!(read("soon", "later"), Err([Some(UNREAD); 2]));
    }
}
