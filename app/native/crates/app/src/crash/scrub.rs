//! What an error may say once it is written down: today's app's rules (`shared/scrub.ts`), and one more for Rust, whose
//! own panics quote the text they failed on.

const REDACTED: &str = "[redacted]";
const SECRET: [&str; 9] = [
    "key", "token", "secret", "password", "passwd", "auth", "code", "cookie", "session",
];

/// `text` with token-like parts taken out and the home directory shown as `~`.
pub fn scrub(text: &str) -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    scrub_with(text, &home)
}

fn scrub_with(text: &str, home: &str) -> String {
    let text = if home.len() > 1 {
        text.replace(home, "~")
    } else {
        text.to_owned()
    };
    tokens(&urls(&pairs(&bearer(&agent_keys(&text)))))
}

/// A panic's own words, without what they quote. Rust's messages for a bad slice or a failed `unwrap` carry the text
/// itself, which can be a message or a draft: code in backticks stays, any other quote goes.
pub fn panic_words(message: &str) -> String {
    let mut out = String::new();
    let mut rest = message;
    while let Some(at) = rest.find(['`', '"']) {
        let (before, quoted) = rest.split_at(at);
        out.push_str(before);
        let quote = &quoted[..1];
        let inside = &quoted[1..];
        let code = |s: &str| {
            s.len() <= 80
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || "_:()<>.&!".contains(c))
        };
        let end = if quote == "`" {
            // The text may hold a backtick too: up to the last one, unless this is code.
            match inside.find('`') {
                Some(end) if code(&inside[..end]) => Some(end),
                _ => inside.rfind('`'),
            }
        } else {
            closing(inside)
        };
        let end = end.unwrap_or(inside.len());
        if quote == "`" && code(&inside[..end]) {
            out.push('`');
            out.push_str(&inside[..end]);
            out.push('`');
        } else {
            out.push_str("[text]");
        }
        rest = inside.get(end + 1..).unwrap_or("");
    }
    out.push_str(rest);
    let one = scrub(&out.split_whitespace().collect::<Vec<_>>().join(" "));
    if one.chars().count() <= 300 {
        return one;
    }
    one.chars().take(299).chain(['…']).collect()
}

/// The end of a quote whose own quotes are escaped, as `{:?}` writes them.
fn closing(inside: &str) -> Option<usize> {
    let mut escaped = false;
    inside.char_indices().find_map(|(i, c)| {
        let ends = c == '"' && !escaped;
        escaped = c == '\\' && !escaped;
        ends.then_some(i)
    })
}

fn word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// How many bytes from `at` on `takes` accepts.
fn run(b: &[u8], at: usize, takes: impl Fn(u8) -> bool) -> usize {
    b[at.min(b.len())..]
        .iter()
        .take_while(|c| takes(**c))
        .count()
}

/// Walks `text`; where `find` gives `(kept, skipped)` at a byte, `skipped` bytes become `kept`.
fn replace(text: &str, mut find: impl FnMut(&[u8], usize) -> Option<(String, usize)>) -> String {
    let b = text.as_bytes();
    let (mut out, mut from, mut at) = (String::with_capacity(text.len()), 0, 0);
    while at < b.len() {
        match find(b, at) {
            Some((kept, skipped)) if skipped > 0 && text.is_char_boundary(at + skipped) => {
                out.push_str(&text[from..at]);
                out.push_str(&kept);
                at += skipped;
                from = at;
            }
            _ => at += 1,
        }
    }
    out.push_str(&text[from..]);
    out
}

fn starts(b: &[u8], at: usize) -> bool {
    at == 0 || !word(b[at - 1])
}

fn agent_keys(text: &str) -> String {
    replace(text, |b, at| {
        let is = starts(b, at) && b[at..].len() > 4 && b[at..at + 4].eq_ignore_ascii_case(b"fld_");
        let key = if is {
            run(b, at + 4, |c| {
                c.is_ascii_alphabetic() || (b'2'..=b'7').contains(&c)
            })
        } else {
            0
        };
        (key >= 8).then(|| (REDACTED.into(), key + 4))
    })
}

fn bearer(text: &str) -> String {
    replace(text, |b, at| {
        let name = ["Bearer", "Basic"].into_iter().find(|name| {
            starts(b, at)
                && b.len() > at + name.len()
                && b[at..at + name.len()].eq_ignore_ascii_case(name.as_bytes())
        })?;
        let space = run(b, at + name.len(), |c| c.is_ascii_whitespace());
        let start = at + name.len() + space;
        let value = run(b, start, |c| {
            !c.is_ascii_whitespace() && !b"\"',;".contains(&c)
        });
        (space > 0 && value > 0).then(|| (format!("{name} {REDACTED}"), start + value - at))
    })
}

/// `key=value` and `"key": "value"` whose name says secret.
fn pairs(text: &str) -> String {
    replace(text, |b, at| {
        if at > 0 && (word(b[at - 1]) || b[at - 1] == b'-') {
            return None;
        }
        let name = run(b, at, |c| word(c) || c == b'-');
        let said = String::from_utf8_lossy(&b[at..at + name]).to_ascii_lowercase();
        if !SECRET.iter().any(|s| said.contains(s)) {
            return None;
        }
        let quote = |c: u8| c == b'"' || c == b'\'';
        let mut end = at + name;
        end += run(b, end, quote).min(1);
        end += run(b, end, |c| c.is_ascii_whitespace());
        if !matches!(b.get(end), Some(b':' | b'=')) {
            return None;
        }
        end += 1;
        end += run(b, end, |c| c.is_ascii_whitespace());
        end += run(b, end, quote).min(1);
        if b[end..].starts_with(b"Bearer ") || b[end..].starts_with(b"Basic ") {
            return None;
        }
        let value = run(b, end, |c| {
            !c.is_ascii_whitespace() && !b"\"',;&)".contains(&c)
        });
        let kept = String::from_utf8_lossy(&b[at..end]).into_owned();
        (value > 0).then(|| (kept + REDACTED, end + value - at))
    })
}

/// A URL's userinfo, query and fragment: a pairing code or a key can ride in any of them.
fn urls(text: &str) -> String {
    replace(text, |b, at| {
        const SCHEMES: [&str; 6] = [
            "https://",
            "http://",
            "wss://",
            "ws://",
            "fleetd://",
            "fleetd-native://",
        ];
        let scheme = SCHEMES.into_iter().find(|s| {
            starts(b, at)
                && b.len() > at + s.len()
                && b[at..at + s.len()].eq_ignore_ascii_case(s.as_bytes())
        })?;
        let all = run(b, at, |c| !c.is_ascii_whitespace() && !b"\"')".contains(&c));
        let url = String::from_utf8_lossy(&b[at + scheme.len()..at + all]).into_owned();
        let host = url.find(['/', '?', '#']).unwrap_or(url.len());
        let (mut kept, rest) = match url[..host].rfind('@') {
            Some(user) => (format!("{scheme}{REDACTED}@"), &url[user + 1..]),
            None => (scheme.to_owned(), &url[..]),
        };
        match rest.find(['?', '#']) {
            Some(query) => {
                kept.push_str(&rest[..query]);
                kept.push('?');
                kept.push_str(REDACTED);
            }
            None => kept.push_str(rest),
        }
        Some((kept, all))
    })
}

/// 24 or more characters of a key's alphabet with letters and digits: keys, JWT parts, base64, hashes. Without "/", so
/// a path stays readable.
fn tokens(text: &str) -> String {
    let part = |c: u8| c.is_ascii_alphanumeric() || b"_+=-".contains(&c);
    replace(text, |b, at| {
        if at > 0 && part(b[at - 1]) {
            return None;
        }
        let len = run(b, at, part);
        let token = &b[at..at + len];
        let is = len >= 24
            && token.iter().any(u8::is_ascii_digit)
            && token.iter().any(u8::is_ascii_alphabetic);
        is.then(|| (REDACTED.into(), len))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Today's app's own cases (`scrub.test.ts`), so the two agree.
    #[test]
    fn takes_out_what_todays_app_does() {
        let is = |text: &str, want: &str| assert_eq!(scrub_with(text, "/home/dev"), want);
        let key = "abcdefghijklmnopqrstuvwxyz".repeat(2);
        is(
            &format!("connect failed for fld_{key}"),
            "connect failed for [redacted]",
        );
        is(
            "got 8f3a9c2e7b1d4f6a0c5e9b2d7f1a3c8e back",
            "got [redacted] back",
        );
        is(
            "Authorization: Bearer abc.def.ghi",
            "Authorization: Bearer [redacted]",
        );
        is(
            r#"{"agentKey":"s3cr3t"} token=xyz"#,
            r#"{"agentKey":"[redacted]"} token=[redacted]"#,
        );
        is(
            "fleetd-native://pair?hub=http%3A%2F%2Fbox&code=WXYZ-6789",
            "fleetd-native://pair?[redacted]",
        );
        is(
            "https://user:pw@hub.example/x",
            "https://[redacted]@hub.example/x",
        );
        is("at f (/home/dev/src/app.js:1:2)", "at f (~/src/app.js:1:2)");
        is(
            "nothing here, größer than ever 🚀",
            "nothing here, größer than ever 🚀",
        );
    }

    #[test]
    fn a_panic_never_quotes_the_persons_words() {
        let said = |text: &str| panic_words(text);
        assert_eq!(
            said("called `Option::unwrap()` on a `None` value"),
            "called `Option::unwrap()` on a `None` value"
        );
        // Older Rusts quote the text itself in this one.
        let clean = said(
            "byte index 4 is not a char boundary; it is inside 'ö' (bytes 3..5) of `schöne `Grüße` an alle`",
        );
        assert!(!clean.contains("Gr") && !clean.contains("alle"), "{clean}");
        assert_eq!(
            said(r#"assertion failed: left: "my \"own\" words" right: "yours""#),
            "assertion failed: left: [text] right: [text]"
        );
        assert_eq!(said(r#"cut "off in the mid"#), "cut [text]");
        assert!(said(&"long ".repeat(200)).chars().count() == 300);
    }
}
