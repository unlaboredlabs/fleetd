//! A bot's variables as they are typed: what a name and a value may be, and a pasted `.env` taken apart. The hub has
//! the same rules (projectModel.ts in today's app).

use link::calls::vault::{Secret, forget};

/// Variables one bot takes.
pub const MOST: usize = 100;
const VALUE_MAX: usize = 64 * 1024;
const TOTAL_MAX: u64 = 512 * 1024;

pub fn name_problem(name: &str) -> Option<String> {
    let mut letters = name.bytes();
    let Some(first) = letters.next() else {
        return Some("Name it.".into());
    };
    let begins = first.is_ascii_alphabetic() || first == b'_';
    if !begins || !letters.all(|c| c.is_ascii_alphanumeric() || c == b'_') || name.len() > 128 {
        return Some("A name is letters, digits and _, and doesn't start with a digit.".into());
    }
    let own = ["HOME", "PATH", "USER", "TMPDIR", "TMP", "TEMP"];
    (own.contains(&name) || name.starts_with("FLEETD_"))
        .then(|| format!("fleetd uses {name} itself, so a bot can't set it."))
}

pub fn value_problem(value: &str, secret: bool) -> Option<&'static str> {
    if secret && value.is_empty() {
        return Some("Type or paste the value.");
    }
    if value.len() > VALUE_MAX {
        return Some("A value is at most 64 KiB.");
    }
    value.contains('\0').then_some("A value can't hold a NUL character.")
}

/// Why these don't fit beside the ones there are: each by its name and its size.
pub fn total_problem<'a>(
    there: impl Iterator<Item = (&'a str, u64)>,
    new: &[(&str, usize)],
) -> Option<String> {
    let stays = there.filter(|(name, _)| !new.iter().any(|(n, _)| n == name));
    let total = stays.map(|(_, bytes)| bytes).sum::<u64>()
        + new.iter().map(|(_, bytes)| *bytes as u64).sum::<u64>();
    (total > TOTAL_MAX).then(|| {
        let kib = total.div_ceil(1024);
        format!("A bot's variables take at most 512 KiB together; these would take {kib} KiB.")
    })
}

/// One variable of a pasted `.env`. Each starts as a secret, whatever its name: a URL may hold a password too, so only
/// the person makes one plain.
#[derive(Clone, Debug)]
pub struct Pasted {
    pub name: String,
    pub value: Secret,
    pub secret: bool,
    /// What is wrong with how it stands in the paste.
    syntax: Option<String>,
}

impl Pasted {
    pub fn problem(&self) -> Option<String> {
        let syntax = self.syntax.clone().or_else(|| name_problem(&self.name));
        syntax.or_else(|| value_problem(self.value.words(), self.secret).map(Into::into))
    }
}

/// `NAME=value` lines, `export ` allowed, blank ones and `#` comments skipped. A value may be quoted, over as many lines
/// as it needs: '…' as it is, "…" with its escapes. One that isn't ends at its line's end or at ` #`. A quote that is
/// never closed is that variable's problem, and reading goes on with the next line. A later line of the same name wins.
pub fn parse(text: &str) -> Vec<Pasted> {
    let mut once = text.replace("\r\n", "\n");
    let mut src = once.replace('\r', "\n");
    forget(&mut once);
    let mut out: Vec<Pasted> = Vec::new();
    let mut at = 0;
    while at < src.len() {
        let end = src[at..].find('\n').map_or(src.len(), |n| at + n);
        let line = &src[at..end];
        let trimmed = line.trim_start_matches([' ', '\t']);
        let body = match trimmed.strip_prefix("export ") {
            Some(rest) => rest.trim_start_matches([' ', '\t']),
            None => trimmed,
        };
        let split = body.split_once('=');
        let Some((name, value)) = split.filter(|_| !line.trim().starts_with('#')) else {
            at = end + 1;
            continue;
        };
        let (name, value) = (name.trim(), value.trim_start_matches([' ', '\t']));
        let mut syntax = None;
        let mut next = end + 1;
        let quote = value.chars().next().filter(|c| matches!(c, '"' | '\''));
        let value = match quote {
            Some(quote) => {
                let from = end - value.len() + 1;
                match closing(&src[from..], quote) {
                    Some(len) => {
                        let close = from + len;
                        // What follows the quote on its line is a comment.
                        next = src[close..].find('\n').map_or(src.len(), |n| close + n) + 1;
                        let raw = &src[from..close];
                        if quote == '"' { unescape(raw) } else { Secret::new(raw) }
                    }
                    None => {
                        let nth = src[..at].matches('\n').count() + 1;
                        let kind = if quote == '"' { "double" } else { "single" };
                        syntax = Some(format!(
                            "Line {nth}: the {kind} quote that opens {name}'s value is never closed."
                        ));
                        Secret::new(&src[from..end])
                    }
                }
            }
            None => {
                let comment = value.match_indices('#').map(|(i, _)| i);
                let mut comment = comment.filter(|i| value[..*i].ends_with(char::is_whitespace));
                Secret::new(value[..comment.next().unwrap_or(value.len())].trim_end())
            }
        };
        out.retain(|one| one.name != name);
        out.push(Pasted {
            name: name.into(),
            value,
            secret: true,
            syntax,
        });
        at = next;
    }
    forget(&mut src);
    out
}

/// Where the value ends: a backslash inside "…" takes the next character with it.
fn closing(text: &str, quote: char) -> Option<usize> {
    let mut escaped = false;
    text.char_indices().find_map(|(i, c)| {
        if std::mem::take(&mut escaped) {
            return None;
        }
        escaped = quote == '"' && c == '\\';
        (c == quote).then_some(i)
    })
}

fn unescape(raw: &str) -> Secret {
    // Never longer than what it was made of, so it doesn't move and leaves no copy.
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw.chars();
    while let Some(c) = rest.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match rest.next() {
            Some('n') => out.push('\n'),
            Some('r') => out.push('\r'),
            Some('t') => out.push('\t'),
            Some(c @ ('"' | '\\')) => out.push(c),
            Some(c) => out.extend(['\\', c]),
            None => out.push('\\'),
        }
    }
    Secret::from(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(text: &str) -> Vec<(String, String)> {
        let own = |v: Pasted| (v.name, v.value.words().to_string());
        parse(text).into_iter().map(own).collect()
    }

    #[test]
    fn a_paste_is_taken_apart_as_dotenv_does() {
        let text = "# a comment\n\nexport A = 1 \r\nB=two words # why\nC=\"x\\ny \\\"q\\\" \\w\" # note\nD='a\\nb'\nnot one\nE=\nF=a#b\nA=2";
        let own = |(a, b): (&str, &str)| (a.to_string(), b.to_string());
        let want = [("B", "two words"), ("C", "x\ny \"q\" \\w"), ("D", "a\\nb"), ("E", ""), ("F", "a#b"), ("A", "2")];
        assert_eq!(read(text), want.map(own));
    }

    #[test]
    fn a_value_in_quotes_may_have_lines_and_one_never_closed_is_named() {
        let all = parse("CERT=\"-----BEGIN\nabc\n-----END\"\nBAD='open\nNEXT=é");
        assert_eq!(all[0].value.words(), "-----BEGIN\nabc\n-----END");
        assert_eq!(
            all[1].problem().as_deref(),
            Some("Line 4: the single quote that opens BAD's value is never closed.")
        );
        assert_eq!((all[1].value.words(), all[2].value.words()), ("open", "é"));
    }

    #[test]
    fn names_and_values_have_the_hubs_limits() {
        assert_eq!(name_problem("DATABASE_URL"), None);
        assert_eq!(name_problem("").as_deref(), Some("Name it."));
        assert!(name_problem("1A").is_some() && name_problem("A-B").is_some());
        assert!(name_problem("PATH").unwrap().contains("PATH"));
        assert!(name_problem("FLEETD_X").is_some());
        assert_eq!(value_problem("", false), None);
        assert!(value_problem("", true).is_some() && value_problem("a\0", false).is_some());
        assert!(value_problem(&"x".repeat(VALUE_MAX + 1), true).is_some());
        let there = || [("A", 500 * 1024), ("B", 1024)].into_iter();
        assert_eq!(total_problem(there(), &[("A", 1)]), None);
        assert!(total_problem(there(), &[("C", 60 * 1024)]).unwrap().contains("561 KiB"));
    }
}
