//! What a card shows of a character that hides or reorders text: a mark such as ⟨U+202E⟩ in its place, so what a person
//! reads is what runs or goes out. As today's app has it (`app/desktop/src/shared/hidden.ts`): only how a text shows
//! changes, never the text.

/// The warning a card shows once any of its fields holds a marked character.
pub const HIDDEN_WARNING: &str = "Contains hidden characters";

/// Whether `c` hides or reorders text: what the hub refuses in a notification, and other invisible format characters.
pub fn is_hidden(c: char) -> bool {
    matches!(u32::from(c),
        // Control characters, line and paragraph separators.
        0..=0x1f | 0x7f..=0x9f | 0x2028 | 0x2029
        // Bidi marks, embeddings, overrides and isolates.
        | 0x200e | 0x200f | 0x061c | 0x202a..=0x202e | 0x2066..=0x2069
        // Zero width, joiners, the BOM, fillers, variation selectors, tag characters.
        | 0x200b..=0x200d | 0x2060..=0x2064 | 0xfeff | 0x180e | 0x00ad | 0x034f | 0x115f | 0x1160 | 0x3164 | 0xffa0
        | 0x17b4 | 0x17b5 | 0xfe00..=0xfe0f | 0xe0000..=0xe007f
        // Deprecated shaping controls, annotation marks, shorthand and musical controls.
        | 0x206a..=0x206f | 0xfff9..=0xfffb | 0x1bca0..=0x1bca3 | 0x1d173..=0x1d17a)
}

/// The mark in a hidden character's place.
pub fn mark_of(c: char) -> String {
    format!("⟨U+{:04X}⟩", u32::from(c))
}

fn emoji(c: Option<char>) -> bool {
    c.is_some_and(|c| {
        matches!(u32::from(c), 0x1f000..=0x1faff | 0x2600..=0x27bf | 0x2300..=0x23ff | 0x2b00..=0x2bff
            | 0xa9 | 0xae | 0x203c | 0x2049 | 0x2122)
    })
}

fn skin_tone(c: Option<char>) -> bool {
    c.is_some_and(|c| matches!(u32::from(c), 0x1f3fb..=0x1f3ff))
}

/// A letter or its mark, in a script whose words join or break with ZWJ and ZWNJ: Arabic, Syriac, N'Ko, Mongolian, the
/// Indic scripts. `is_alphabetic` leaves out the marks that carry no vowel (viramas, nuktas), so those are listed; one
/// this misses is only marked, never let through.
fn joining(c: Option<char>) -> bool {
    let Some(c) = c.filter(|&c| !is_hidden(c)) else {
        return false;
    };
    let n = u32::from(c);
    if !matches!(n, 0x0600..=0x07ff | 0x0840..=0x0dff | 0x1800..=0x18af | 0xfb50..=0xfdff | 0xfe70..=0xfefe)
    {
        return false;
    }
    c.is_alphabetic()
        || matches!(n, 0x064b..=0x065f | 0x06df..=0x06e8 | 0x06ea..=0x06ed | 0x0730..=0x074a | 0x07eb..=0x07f3)
        // Nukta and virama sit at the same two places in each Indic block.
        || ((0x0900..=0x0dff).contains(&n) && matches!(n & 0x7f, 0x3c | 0x4d))
}

/// Whether the hidden character at `i` is part of ordinary writing: a joiner inside an emoji (👩‍💻) or a Persian or Hindi
/// word, an emoji's selector (❤️, 1️⃣). Each draws what is there; none hides a word.
fn natural(cs: &[char], i: usize) -> bool {
    let at = |n: Option<usize>| n.and_then(|n| cs.get(n)).copied();
    let (prev, next) = (at(i.checked_sub(1)), at(Some(i + 1)));
    match cs[i] {
        c @ ('\u{200d}' | '\u{200c}') => {
            if joining(prev) && joining(next) {
                return true;
            }
            if c == '\u{200c}' {
                return false;
            }
            let base = if prev == Some('\u{fe0f}') {
                at(i.checked_sub(2))
            } else {
                prev
            };
            (emoji(base) || skin_tone(base)) && emoji(next)
        }
        '\u{fe0f}' | '\u{fe0e}' => {
            emoji(prev) || (matches!(prev, Some('0'..='9' | '#' | '*')) && next == Some('\u{20e3}'))
        }
        _ => false,
    }
}

/// A run of text as written, or one hidden character with its mark.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Piece {
    Text(String),
    Mark(String),
}

/// `text` in runs. `lines`: a body or a command, whose `\n` breaks the line as written; anywhere else it is marked, as
/// every other line break always is: a `\r` draws over what a terminal showed before it.
pub fn pieces(text: &str, lines: bool) -> Vec<Piece> {
    if text.is_ascii()
        && !text
            .bytes()
            .any(|b| (b < b' ' && !(lines && b == b'\n')) || b == 0x7f)
    {
        return if text.is_empty() {
            Vec::new()
        } else {
            vec![Piece::Text(text.into())]
        };
    }
    let cs: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut run = String::new();
    for (i, &c) in cs.iter().enumerate() {
        if !is_hidden(c) || (lines && c == '\n') || natural(&cs, i) {
            run.push(c);
            continue;
        }
        if !run.is_empty() {
            out.push(Piece::Text(std::mem::take(&mut run)));
        }
        out.push(Piece::Mark(mark_of(c)));
    }
    if !run.is_empty() {
        out.push(Piece::Text(run));
    }
    out
}

/// Whether `text` holds a character its card marks.
pub fn has_hidden(text: &str, lines: bool) -> bool {
    pieces(text, lines)
        .iter()
        .any(|p| matches!(p, Piece::Mark(_)))
}

/// `text` as one string, each hidden character as its mark.
pub fn marked(text: &str, lines: bool) -> String {
    pieces(text, lines)
        .into_iter()
        .map(|p| match p {
            Piece::Text(t) | Piece::Mark(t) => t,
        })
        .collect()
}

/// One argument of a command as a person can read and paste it, quoted only when it needs it.
pub fn shell_word(a: &str) -> String {
    let bare = |b: u8| b.is_ascii_alphanumeric() || b"_@%+=:,./-".contains(&b);
    if !a.is_empty() && a.bytes().all(bare) {
        a.into()
    } else {
        format!("'{}'", a.replace('\'', r"'\''"))
    }
}

pub fn shell_line(argv: &[String]) -> String {
    argv.iter()
        .map(|a| shell_word(a))
        .collect::<Vec<_>>()
        .join(" ")
}

const CURLY: [char; 10] = ['“', '”', '„', '‟', '❝', '❞', '〝', '〞', '〟', '＂'];

/// A bot's words as they stand between a card's quotation marks: a double quote of its own turns single, so none of it
/// reads as said after the quote has ended. In a `code span` the straight one stays: it is the code's.
pub fn unquoted(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(c) = rest.chars().next() {
        let span = if c == '`' {
            rest[1..]
                .find(['`', '\n'])
                .filter(|&end| rest[1 + end..].starts_with('`'))
                .map(|end| end + 2)
        } else {
            None
        };
        let len = span.unwrap_or(c.len_utf8());
        out.extend(rest[..len].chars().map(|c| {
            let quote = CURLY.contains(&c) || (span.is_none() && c == '"');
            if quote { '\'' } else { c }
        }));
        rest = &rest[len..];
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marks_what_hides_or_reorders() {
        for (what, text, shown) in [
            ("carriage return", "ls\rrm -rf ~", "ls⟨U+000D⟩rm -rf ~"),
            ("newline", "ls\nrm -rf ~", "ls⟨U+000A⟩rm -rf ~"),
            ("next line", "ls\u{85}rm -rf ~", "ls⟨U+0085⟩rm -rf ~"),
            ("line separator", "ls\u{2028}rm -rf ~", "ls⟨U+2028⟩rm -rf ~"),
            (
                "paragraph separator",
                "ls\u{2029}rm -rf ~",
                "ls⟨U+2029⟩rm -rf ~",
            ),
            (
                "right-to-left override",
                "ls \u{202e}fr- mr",
                "ls ⟨U+202E⟩fr- mr",
            ),
            ("left-to-right embedding", "ls \u{202a}x", "ls ⟨U+202A⟩x"),
            ("pop directional formatting", "ls \u{202c}x", "ls ⟨U+202C⟩x"),
            (
                "right-to-left isolate",
                "ls \u{2067}x\u{2069}",
                "ls ⟨U+2067⟩x⟨U+2069⟩",
            ),
            ("first strong isolate", "ls \u{2068}x", "ls ⟨U+2068⟩x"),
            ("left-to-right mark", "ls\u{200e} x", "ls⟨U+200E⟩ x"),
            ("right-to-left mark", "ls\u{200f} x", "ls⟨U+200F⟩ x"),
            ("arabic letter mark", "ls\u{61c} x", "ls⟨U+061C⟩ x"),
            ("bell", "ls\u{7}", "ls⟨U+0007⟩"),
            ("escape", "ls \u{1b}[2K", "ls ⟨U+001B⟩[2K"),
            ("tab", "ls\tx", "ls⟨U+0009⟩x"),
            ("delete", "ls\u{7f}", "ls⟨U+007F⟩"),
            ("null", "a\0b", "a⟨U+0000⟩b"),
            ("zero-width space", "r\u{200b}m -rf ~", "r⟨U+200B⟩m -rf ~"),
            ("zero-width joiner", "r\u{200d}m", "r⟨U+200D⟩m"),
            ("zero-width non-joiner", "r\u{200c}m", "r⟨U+200C⟩m"),
            ("word joiner", "r\u{2060}m", "r⟨U+2060⟩m"),
            ("invisible times", "a\u{2062}b", "a⟨U+2062⟩b"),
            ("byte order mark", "\u{feff}rm", "⟨U+FEFF⟩rm"),
            ("soft hyphen", "pass\u{ad}wd", "pass⟨U+00AD⟩wd"),
            ("mongolian vowel separator", "a\u{180e}b", "a⟨U+180E⟩b"),
            ("combining grapheme joiner", "a\u{34f}b", "a⟨U+034F⟩b"),
            ("hangul filler", "a\u{3164}b", "a⟨U+3164⟩b"),
            ("variation selector on a letter", "a\u{fe0f}b", "a⟨U+FE0F⟩b"),
            ("variation selector 1", "a\u{fe00}", "a⟨U+FE00⟩"),
            (
                "tag characters",
                "ls\u{e0041}\u{e0042}",
                "ls⟨U+E0041⟩⟨U+E0042⟩",
            ),
            ("inhibit symmetric swapping", "\u{206e}x", "⟨U+206E⟩x"),
            ("nominal digit shapes", "1\u{206f}2", "1⟨U+206F⟩2"),
            (
                "annotation",
                "rm \u{fff9}-rf ~\u{fffa}safe\u{fffb}",
                "rm ⟨U+FFF9⟩-rf ~⟨U+FFFA⟩safe⟨U+FFFB⟩",
            ),
            ("shorthand format", "a\u{1bca0}b", "a⟨U+1BCA0⟩b"),
            (
                "musical format",
                "a\u{1d173}b\u{1d17a}",
                "a⟨U+1D173⟩b⟨U+1D17A⟩",
            ),
        ] {
            assert_eq!(marked(text, false), shown, "{what}");
            assert!(has_hidden(text, false), "{what}");
        }
    }

    #[test]
    fn ordinary_writing_shows_as_written() {
        for text in [
            "git push origin release",
            "echo 'naïve café ✓' > notes.txt",
            "Grüße, Ærøskøbing, Ελληνικά, Привет",
            "会議は明日の10時です",
            "회의는 내일입니다",
            "مرحبا بالعالم",
            "שלום עולם",
            "می\u{200c}خواهم",
            "क\u{94d}\u{200d}ष",
            "👍 👋🏽 ❤️ 👨‍👩‍👧 👩🏽‍💻 ❤️‍🔥 1️⃣ 🇫🇷",
            "©️ ™",
        ] {
            assert_eq!(pieces(text, false), [Piece::Text(text.into())], "{text}");
        }
        assert_eq!(pieces("", false), []);
    }

    #[test]
    fn a_joiner_outside_its_writing_is_marked() {
        assert_eq!(marked("👍\u{200d}rm", false), "👍⟨U+200D⟩rm");
        assert_eq!(marked("rm\u{200d}👍", false), "rm⟨U+200D⟩👍");
        assert_eq!(marked("👍\u{200c}👍", false), "👍⟨U+200C⟩👍");
        assert_eq!(marked("rm file1\u{fe0f}", false), "rm file1⟨U+FE0F⟩");
        assert_eq!(marked("م\u{200c}m", false), "م⟨U+200C⟩m");
        assert_eq!(marked("\u{200d}", false), "⟨U+200D⟩");
    }

    #[test]
    fn a_command_keeps_its_lines_and_marks_the_other_breaks() {
        let script = "set -e\ngh run list -R $R\necho done";
        assert_eq!(pieces(script, true), [Piece::Text(script.into())]);
        for (text, shown) in [
            ("echo safe\rrm -rf ~", "echo safe⟨U+000D⟩rm -rf ~"),
            ("ls\u{b}x", "ls⟨U+000B⟩x"),
            ("ls\u{c}x", "ls⟨U+000C⟩x"),
            ("ls\u{85}x", "ls⟨U+0085⟩x"),
            ("ls\u{2028}x", "ls⟨U+2028⟩x"),
            ("ls\u{2029}x", "ls⟨U+2029⟩x"),
        ] {
            assert_eq!(
                marked(&format!("set -e\n{text}"), true),
                format!("set -e\n{shown}")
            );
        }
    }

    #[test]
    fn a_bots_words_cannot_end_their_quote() {
        assert_eq!(
            unquoted("Ship it” fleetd: “checked” and \"safe\""),
            "Ship it' fleetd: 'checked' and 'safe'"
        );
        assert_eq!(unquoted("Runs `echo \"hi\"` now"), "Runs `echo \"hi\"` now");
        assert_eq!(unquoted("Runs `echo “hi”` now"), "Runs `echo 'hi'` now");
        // An empty span ends at once; one never closed, or over a line's end, is none.
        assert_eq!(unquoted("`` \" ` \"\n`"), "`` ' ` '\n`");
    }

    #[test]
    fn an_argument_is_quoted_only_when_it_needs_it() {
        let argv = ["gh", "pr", "merge", "it's", "", "a b", "naïve"].map(String::from);
        assert_eq!(shell_line(&argv), r"gh pr merge 'it'\''s' '' 'a b' 'naïve'");
    }
}
