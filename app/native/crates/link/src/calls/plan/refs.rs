//! fleetd's numbered ids as agents and leads write them in words a person reads ("T59 finished W8"): where they are,
//! so that a screen says the thing's name in their place. The rules are today's app's (`shared/refs.ts`).

use std::borrow::Cow;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Agent,
    Order,
    Decision,
    Request,
    Ask,
    Message,
    Steer,
    Change,
    Claim,
    File,
}

impl Kind {
    fn of(letter: u8) -> Option<Self> {
        Some(match letter {
            b'T' => Kind::Agent,
            b'W' => Kind::Order,
            b'D' => Kind::Decision,
            b'Q' => Kind::Request,
            b'N' => Kind::Ask,
            b'M' => Kind::Message,
            b'S' => Kind::Steer,
            b'X' => Kind::Change,
            b'C' => Kind::Claim,
            b'F' => Kind::File,
            _ => return None,
        })
    }

    /// Its word beside the id: "Agent T12".
    pub fn noun(self) -> &'static str {
        match self {
            Kind::Agent => "Agent",
            Kind::Order => "Order",
            Kind::Decision => "Decision",
            Kind::Request => "Request",
            Kind::Ask => "Question",
            Kind::Message => "Message",
            Kind::Steer => "Steer",
            Kind::Change => "Change",
            Kind::Claim => "Claim",
            Kind::File => "File",
        }
    }

    /// Whether the workspace has a name to say for it.
    pub fn named(self) -> bool {
        matches!(self, Kind::Agent | Kind::Order)
    }

    /// Whether it is ours only when the bot has it: "D1" is as often a database and "F12" a key.
    pub fn owned(self) -> bool {
        matches!(self, Kind::Decision | Kind::File)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Part<'a> {
    Words(Cow<'a, str>),
    Id(Kind, &'a str),
}

/// `text` as words and ids, in order. A person's mention (`[Ada](person:p_1)`) is words: the name alone.
pub fn split(text: &str) -> Vec<Part<'_>> {
    let mut out = Vec::new();
    let mut last = 0;
    let mut at = 0;
    let bytes = text.as_bytes();
    while at < bytes.len() {
        if bytes[at] == b'['
            && let Some((name, len)) = mention(&text[at..])
        {
            words(&mut out, text[last..at].into());
            words(&mut out, name.into());
            at += len;
            last = at;
        } else if let Some((kind, id)) = id(text, at) {
            words(&mut out, text[last..at].into());
            out.push(Part::Id(kind, id));
            at += id.len();
            last = at;
        } else {
            at += 1;
        }
    }
    words(&mut out, text[last..].into());
    out
}

fn words<'a>(out: &mut Vec<Part<'a>>, more: Cow<'a, str>) {
    if more.is_empty() {
        return;
    }
    match out.last_mut() {
        Some(Part::Words(before)) => before.to_mut().push_str(&more),
        _ => out.push(Part::Words(more)),
    }
}

/// `text` with each id that `name` knows as its name.
pub fn named(text: &str, name: impl Fn(&str) -> Option<String>) -> String {
    split(text)
        .into_iter()
        .map(|part| match part {
            Part::Words(words) => words,
            Part::Id(kind, id) => match kind.named().then(|| name(id)).flatten() {
                Some(name) => name.into(),
                None => id.into(),
            },
        })
        .collect()
}

/// The ids in `text` that have a name to ask for.
pub fn asks(text: &str) -> impl Iterator<Item = &str> {
    split(text).into_iter().filter_map(|part| match part {
        Part::Id(kind, id) if kind.named() => Some(id),
        _ => None,
    })
}

/// The ids in `text` that are ours only if the bot has them.
pub fn owns(text: &str) -> impl Iterator<Item = &str> {
    split(text).into_iter().filter_map(|part| match part {
        Part::Id(kind, id) if kind.owned() => Some(id),
        _ => None,
    })
}

/// The mention `text` starts with: its name, and how long all of it is.
fn mention(text: &str) -> Option<(String, usize)> {
    let mut name = String::new();
    let mut chars = text.char_indices().skip(1);
    let end = loop {
        let (at, c) = chars.next()?;
        match c {
            ']' => break at + 1,
            '[' | '\n' => return None,
            '\\' => match chars.next()?.1 {
                c @ ('\\' | '[' | ']') => name.push(c),
                _ => return None,
            },
            c => name.push(c),
        }
    };
    let id = text[end..].strip_prefix("(person:")?;
    let len = id
        .find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '_' | '-')))
        .filter(|len| id[*len..].starts_with(')'))?;
    Some((name, end + "(person:".len() + len + 1))
}

fn word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

fn blank(c: char) -> bool {
    c.is_whitespace() && !matches!(c, '\r' | '\n')
}

/// The id at `at`, when a whole one is there and it is ours rather than part of a name, a branch, a path or a hash.
fn id(text: &str, at: usize) -> Option<(Kind, &str)> {
    let bytes = text.as_bytes();
    let kind = Kind::of(bytes[at])?;
    let digits = bytes[at + 1..]
        .iter()
        .take_while(|b| b.is_ascii_digit())
        .count();
    let first = *bytes.get(at + 1)?;
    // T, W, D and F are ours from one digit; the rest also name everyday things (an M1 Mac, Q4, S3).
    let least = match kind {
        Kind::Agent | Kind::Order | Kind::Decision | Kind::File => 1,
        _ => 2,
    };
    if first == b'0' || !(least..=8).contains(&digits) {
        return None;
    }
    let (before, id, after) = (
        &text[..at],
        &text[at..at + 1 + digits],
        &text[at + 1 + digits..],
    );
    let stuck = |c: char| word(c) || matches!(c, '#' | '@' | '/' | '.' | '\\' | '-');
    let mut next = after.chars();
    // X11 is a display server first.
    if id == "X11"
        || before.ends_with(stuck)
        || match next.next() {
            Some('.') => next.next().is_some_and(word),
            Some(c) => word(c) || c == '-',
            None => false,
        }
    {
        return None;
    }
    let previous = previous(before);
    let explicit = previous.eq_ignore_ascii_case(kind.noun());
    if !explicit && brand(previous) {
        return None;
    }
    // "T3 Code" is a name; "agent T3 Monday" is the agent; "the agent T3 Code's policy" is the name again.
    if digits <= 2
        && let Some(owns) = name_follows(after)
        && (!explicit || owns)
    {
        return None;
    }
    Some((kind, id))
}

/// The word before, on the same line; empty when something else is there.
fn previous(before: &str) -> &str {
    let line = before.trim_end_matches(blank);
    if line.len() == before.len() {
        return "";
    }
    let start = line.trim_end_matches(char::is_alphabetic).len();
    if line[..start].ends_with(word) {
        return "";
    }
    &line[start..]
}

/// A mixed-case or longer capital word can lead into a model's name ("ThinkPad T480", "SSD T3").
fn brand(word: &str) -> bool {
    let mut small = false;
    for c in word.chars() {
        if small && c.is_uppercase() {
            return true;
        }
        small = c.is_lowercase();
    }
    word.chars().count() >= 3 && word.chars().all(char::is_uppercase)
}

/// Whether a capitalised word follows on the same line, and whether it owns something ("Code's").
fn name_follows(after: &str) -> Option<bool> {
    let rest = after.trim_start_matches(blank);
    if rest.len() == after.len() || !rest.starts_with(char::is_uppercase) {
        return None;
    }
    let end = rest.trim_start_matches(char::is_alphabetic);
    rest[..rest.len() - end.len()].chars().nth(1)?;
    let owns = end
        .strip_prefix("'s")
        .or(end.strip_prefix("’s"))
        .is_some_and(|more| !more.starts_with(word));
    Some(owns)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn marked(text: &str) -> String {
        split(text)
            .iter()
            .map(|p| match p {
                Part::Words(w) => w.to_string(),
                Part::Id(_, id) => format!("<{id}>"),
            })
            .collect()
    }

    #[test]
    fn ids_are_found_and_names_left_alone() {
        for same in [
            "T3 Code, W22 Studio, D5 Édition, F1 TV, T3Code, T3-Code, T3Édition",
            "fleetd/T12-x, #T1, a.T12, T12.rs, T012, T123456789",
            "an M1 Mac in Q4 on S3 with X11",
            "ThinkPad T480 and SSD T3",
            "show the agent T3 Code's policy",
        ] {
            assert_eq!(marked(same), same);
        }
        assert_eq!(
            marked("T3 W2\nNext: T123 CI"),
            "<T3> <W2>\nNext: <T123> CI"
        );
        assert_eq!(
            marked("agent T3 Monday, CC T480. Done: T12."),
            "agent <T3> Monday, CC <T480>. Done: <T12>."
        );
        assert_eq!(marked("(M12) → N10"), "(<M12>) → <N10>");
    }

    #[test]
    fn a_mention_is_a_name_and_nothing_in_it_an_id() {
        assert_eq!(
            marked(r"[Check T61 \[x\]](person:p_1) asked T9"),
            "Check T61 [x] asked <T9>"
        );
        assert_eq!(marked("[T9](https://x)"), "[<T9>](https://x)");
    }

    #[test]
    fn known_ids_say_their_names() {
        let name = |id: &str| (id == "T12").then(|| "Fix the login".to_owned());
        assert_eq!(
            named("T12 waits on T13 and D4", name),
            "Fix the login waits on T13 and D4"
        );
        assert_eq!(asks("T12, D4, W3").collect::<Vec<_>>(), ["T12", "W3"]);
        assert_eq!(owns("T12, D4, F3").collect::<Vec<_>>(), ["D4", "F3"]);
    }
}
