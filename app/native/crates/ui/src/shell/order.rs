//! What the list shows and where: pins on top, then the bots of no section, then each section under its label. Pure, so
//! the list, its keys and the numbers beside it always agree.

use link::model::{Bot, BotId, HIDDEN, Section};

use super::Shell;
use crate::State;

/// The label over the bots in no section, once there is a section to tell them from.
pub const BOTS: &str = "";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Dot {
    #[default]
    None,
    New,
    You,
}

pub fn dot(b: &Bot) -> Dot {
    match (b.waits(), b.unread) {
        (true, _) => Dot::You,
        (_, 1..) => Dot::New,
        _ => Dot::None,
    }
}

#[derive(Debug)]
pub enum Line<'a> {
    Label {
        id: &'a str,
        name: &'a str,
        folded: bool,
        /// Its bots, and the strongest mark among them, said while it is folded.
        count: usize,
        dot: Dot,
    },
    Bot {
        bot: &'a Bot,
        section: &'a str,
    },
}

pub fn pins(s: &State) -> Vec<&Bot> {
    let mut pins: Vec<_> = s.bots.iter().filter(|b| b.pin.is_some()).collect();
    pins.sort_by_key(|b| b.pin);
    pins
}

/// The section a bot is in; `BOTS` for none.
pub fn section_of<'a>(sections: &'a [Section], bot: &BotId) -> &'a str {
    sections
        .iter()
        .find(|s| s.bots.contains(bot))
        .map_or(BOTS, |s| s.id.as_str())
}

/// Everything under the pins.
pub fn lines(s: &State) -> Vec<Line<'_>> {
    let mut rows: Vec<(&Bot, &str)> = s
        .bots
        .iter()
        .filter(|b| b.pin.is_none())
        .map(|b| (b, section_of(&s.sections, &b.id)))
        .collect();
    sort(&s.shell, &mut rows);
    // Hidden goes last, wherever another device put it.
    let own = s.sections.iter().filter(|x| x.id != HIDDEN);
    let hidden = s.sections.iter().filter(|x| x.id == HIDDEN);
    let groups = std::iter::once((BOTS, "Bots"))
        .chain(own.map(|x| (x.id.as_str(), x.name.as_str())))
        .chain(hidden.map(|x| (x.id.as_str(), "Hidden")));
    let labelled = rows.iter().any(|(_, section)| *section != BOTS);
    let mut out = Vec::new();
    for (id, name) in groups {
        let mine: Vec<&Bot> = rows.iter().filter(|r| r.1 == id).map(|r| r.0).collect();
        if mine.is_empty() {
            continue;
        }
        let folded = labelled && s.shell.is_folded(id);
        if labelled {
            out.push(Line::Label {
                id,
                name,
                folded,
                count: mine.len(),
                dot: mine.iter().map(|b| dot(b)).fold(Dot::None, stronger),
            });
        }
        if !folded {
            out.extend(mine.into_iter().map(|bot| Line::Bot { bot, section: id }));
        }
    }
    out
}

fn stronger(a: Dot, b: Dot) -> Dot {
    if a == Dot::You || b == Dot::None {
        a
    } else {
        b
    }
}

/// The ones that wait on the person first, then the newest; or by name. While the pointer is over the list its rows
/// stay where they were, one from elsewhere after them, so that none moves away under a press.
fn sort(shell: &Shell, rows: &mut [(&Bot, &str)]) {
    if shell.by_name {
        rows.sort_by_cached_key(|(b, _)| (b.title.to_lowercase(), b.id.clone()));
    } else {
        rows.sort_by(|(a, _), (b, _)| {
            (b.waits().cmp(&a.waits()))
                .then(b.at.cmp(&a.at))
                .then_with(|| a.title.cmp(&b.title))
                .then_with(|| a.id.cmp(&b.id))
        });
    }
    if let Some(held) = &shell.held {
        rows.sort_by_key(|(b, _)| held.iter().position(|id| *id == b.id).unwrap_or(usize::MAX));
    }
}

/// The bots in the order the list draws them, a folded section's left out: what ⌘1–9, ⌘[ and ⌘] go by.
pub fn shown(s: &State) -> Vec<&Bot> {
    let mut out = pins(s);
    out.extend(lines(s).into_iter().filter_map(|line| match line {
        Line::Bot { bot, .. } => Some(bot),
        Line::Label { .. } => None,
    }));
    out
}

/// How many pins stand side by side: four as two pairs, so that none is left alone under a full row.
pub fn columns(count: usize) -> usize {
    if count == 4 { 2 } else { count.clamp(1, 3) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bot(title: &str, at: i64) -> Bot {
        Bot {
            id: BotId {
                machine: "devbox".into(),
                project: title.into(),
            },
            title: title.into(),
            at,
            ..Bot::default()
        }
    }

    fn said(s: &State) -> String {
        let pins = pins(s).into_iter().map(|b| format!("^{}", b.title));
        let rest = lines(s).into_iter().map(|line| match line {
            Line::Label {
                name,
                folded,
                count,
                ..
            } => format!(
                "[{name}{}]",
                if folded {
                    format!(" {count}")
                } else {
                    String::new()
                }
            ),
            Line::Bot { bot, .. } => bot.title.clone(),
        });
        pins.chain(rest).collect::<Vec<_>>().join(" ")
    }

    #[test]
    fn pins_then_who_waits_then_the_newest_then_each_section() {
        let mut s = State {
            bots: vec![
                bot("a", 1),
                bot("b", 5),
                bot("c", 3),
                bot("d", 4),
                bot("e", 2),
            ],
            ..State::default()
        };
        assert_eq!(said(&s), "b d c e a");
        s.bots[4].blocked = true;
        assert_eq!(said(&s), "e b d c a");
        s.bots[4].blocked = false;
        s.bots[0].needs_you = true;
        s.bots[2].pin = Some(1);
        s.bots[3].pin = Some(0);
        assert_eq!(said(&s), "^d ^c a b e");
        let section = |id: &str, name: &str, bots: &[&str]| Section {
            id: id.into(),
            name: name.into(),
            bots: bots.iter().map(|b| bot(b, 0).id).collect(),
        };
        s.sections = vec![
            section(HIDDEN, "", &["e"]),
            section("1", "Shop", &["b", "c"]),
            section("2", "Empty", &["d"]),
        ];
        // Hidden is folded until it is opened, and a pin leaves its section without a row of its own.
        assert_eq!(said(&s), "^d ^c [Bots] a [Shop] b [Hidden 1]");
        // Held under the pointer, nothing changes places; what comes goes last.
        s.shell.held = Some(vec![s.bots[1].id.clone(), s.bots[0].id.clone()]);
        s.sections.clear();
        assert_eq!(said(&s), "^d ^c b a e");
    }
}
