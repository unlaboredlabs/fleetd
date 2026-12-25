//! A card's words: fleetd's own beside what a bot wrote, which shows exactly as it runs or goes out. A character that
//! hides or reorders text is drawn as its mark, and each quoted text keeps its own direction.

use std::ops::Range;

use link::calls::approvals::google::text_start;
use link::calls::approvals::hidden::{Piece, pieces, unquoted};
use rune::{Color, Cursor, Direction, El, Link, LinkPaint, Span, TextStyle, Tx, rich};

use crate::State;
use crate::theme::{Theme, radius};

const MEDIUM: f32 = 500.0;
const STRONG: f32 = 600.0;

/// What stands beside a chip. Geist has no thinner space, and one from a system font shows as a box until it is found.
const AIR: char = '\u{a0}';
/// How much of `AIR` stands beside a code's chip, and beside a mark's: less, or a command reads as if it had a space there.
const BY_CODE: f32 = 0.8;
const BY_MARK: f32 = 0.4;

/// A mark in the brackets Geist has: those it came in would be a system font's, and a box until that is found.
fn drawn(mark: &str) -> String {
    mark.replace('⟨', "‹").replace('⟩', "›")
}

/// How the next words look; what isn't said is as the rest.
#[derive(Clone, Copy, Default, PartialEq)]
struct Look {
    color: Option<Color>,
    weight: Option<f32>,
    code: bool,
    mono: bool,
    mark: bool,
    struck: bool,
    /// It is `AIR`, this much of it.
    air: Option<f32>,
    /// It opens more: a line under it.
    link: bool,
}

pub struct Say {
    t: &'static Theme,
    style: TextStyle,
    color: Color,
    /// Answered: all of it is as quiet.
    dim: bool,
    /// Its last line never holds one short word alone.
    even: bool,
    text: String,
    look: Look,
    looks: Vec<(Range<usize>, Look)>,
    isolates: Vec<(Range<usize>, Direction)>,
    /// What opens the rest of a long text, by the place it is in.
    links: Vec<(Range<usize>, String)>,
}

impl Say {
    pub fn new(t: &'static Theme, style: TextStyle, color: Color, dim: bool) -> Self {
        Self {
            t,
            style,
            color: if dim { t.quiet } else { color },
            dim,
            even: false,
            text: String::new(),
            look: Look::default(),
            looks: Vec::new(),
            isolates: Vec::new(),
            links: Vec::new(),
        }
    }

    /// Breaks its lines as today's titles and notes do, where the window turned that on (`rune::text::set_pretty_wrap`).
    pub fn even(mut self) -> Self {
        self.even = true;
        self
    }

    /// fleetd's own words.
    pub fn own(&mut self, words: &str) -> &mut Self {
        let from = self.text.len();
        self.text.push_str(words);
        if self.look != Look::default() && !words.is_empty() {
            self.looks.push((from..self.text.len(), self.look));
        }
        self
    }

    fn with(&mut self, change: impl FnOnce(&mut Look), say: impl FnOnce(&mut Self)) -> &mut Self {
        let was = self.look;
        change(&mut self.look);
        say(self);
        self.look = was;
        self
    }

    pub fn quiet(&mut self, say: impl FnOnce(&mut Self)) -> &mut Self {
        let quiet = self.t.quiet;
        self.with(
            |l| {
                l.color = Some(quiet);
                l.weight = Some(400.0);
            },
            say,
        )
    }

    /// In the full text colour, a little heavier.
    pub fn medium(&mut self, say: impl FnOnce(&mut Self)) -> &mut Self {
        let text = self.t.text;
        self.with(
            |l| {
                l.color = Some(text);
                l.weight = Some(MEDIUM);
            },
            say,
        )
    }

    /// Who asks.
    pub fn strong(&mut self, say: impl FnOnce(&mut Self)) -> &mut Self {
        let text = self.t.text;
        self.with(
            |l| {
                l.color = Some(text);
                l.weight = Some(STRONG);
            },
            say,
        )
    }

    pub fn struck(&mut self, say: impl FnOnce(&mut Self)) -> &mut Self {
        let quiet = self.t.quiet;
        self.with(
            |l| {
                l.color = Some(quiet);
                l.weight = Some(400.0);
                l.struck = true;
            },
            say,
        )
    }

    /// A chip is wider than its letters: a little space keeps it off its neighbours.
    fn air(&mut self, much: f32) -> &mut Self {
        if self.text.is_empty() {
            return self;
        }
        self.with(
            |l| l.air = Some(much),
            |s| {
                s.own(AIR.encode_utf8(&mut [0; 2]));
            },
        )
    }

    /// A text as written, with its marks. `lines`: a body or a block, whose line breaks break the line.
    pub fn marks(&mut self, text: &str, lines: bool) -> &mut Self {
        for piece in pieces(text, lines) {
            match piece {
                Piece::Text(text) => self.own(&text),
                Piece::Mark(mark) => {
                    self.air(BY_MARK).with(
                        |l| l.mark = true,
                        |s| {
                            s.isolated(Direction::Ltr, |s| {
                                s.own(&drawn(&mark));
                            });
                        },
                    );
                    self.air(BY_MARK)
                }
            };
        }
        self
    }

    /// Isolates don't nest: one inside another leaves the outer in two parts, each its own.
    fn isolated(&mut self, dir: Direction, say: impl FnOnce(&mut Self)) -> &mut Self {
        let (from, held) = (self.text.len(), self.isolates.len());
        say(self);
        let inside: Vec<_> = self.isolates.drain(held..).collect();
        let mut at = from;
        for (range, own) in inside {
            self.isolates.push((at..range.start, dir));
            at = range.end;
            self.isolates.push((range, own));
        }
        self.isolates.push((at..self.text.len(), dir));
        self.isolates.retain(|(r, _)| !r.is_empty());
        self
    }

    /// One field, exactly: its own direction can't reorder what shows around it. `ltr`: machine text (a command's word,
    /// an address, a path), left to right as a terminal shows it; else its own words decide.
    pub fn exact(&mut self, text: &str, ltr: bool) -> &mut Self {
        self.exact_lines(text, ltr, false)
    }

    /// Words that keep their own direction apart from what is around them.
    pub fn apart(&mut self, say: impl FnOnce(&mut Self)) -> &mut Self {
        self.isolated(Direction::Auto, say)
    }

    pub fn exact_lines(&mut self, text: &str, ltr: bool, lines: bool) -> &mut Self {
        let dir = if ltr { Direction::Ltr } else { Direction::Auto };
        self.isolated(dir, |s| {
            s.marks(text, lines);
        })
    }

    /// What a bot wrote, with its `code` as code.
    pub fn prose(&mut self, text: &str) -> &mut Self {
        self.isolated(Direction::Auto, |s| {
            let mut rest = text;
            while let Some((before, code, after)) = code_in(rest) {
                s.marks(before, true);
                s.code(|s| {
                    s.marks(code, false);
                });
                rest = after;
            }
            s.marks(rest, true);
        })
    }

    pub fn code(&mut self, say: impl FnOnce(&mut Self)) -> &mut Self {
        self.air(BY_CODE).with(|l| l.code = true, say);
        self.air(BY_CODE)
    }

    /// A path, a tool or a variable in fleetd's sentence.
    pub fn mono(&mut self, text: &str) -> &mut Self {
        self.code(|s| {
            s.exact(text, true);
        })
    }

    /// The same on a line of its own, with no chip behind it.
    pub fn plain_mono(&mut self, text: &str) -> &mut Self {
        self.with(
            |l| l.mono = true,
            |s| {
                s.exact(text, true);
            },
        )
    }

    /// A name fleetd knows, in its own sentence.
    pub fn name(&mut self, text: &str) -> &mut Self {
        self.medium(|s| {
            s.exact(text, true);
        })
    }

    /// A name the bot gave a thing, inside fleetd's own sentence: in quotation marks.
    pub fn quote(&mut self, text: &str) -> &mut Self {
        self.medium(|s| {
            s.own("“").exact(&unquoted(text), false).own("”");
        })
    }

    /// One text as the bot wrote it, its start alone while it is long. `place`: which one on the page it is.
    pub fn long(&mut self, all: bool, place: String, text: &str, lines: bool) -> &mut Self {
        let Some(start) = text_start(text) else {
            return self.marks(text, lines);
        };
        if all {
            self.marks(text, lines).own(" ")
        } else {
            self.marks(start, lines).own("… ")
        }
        .link(place, if all { "Show less" } else { "Show all" })
    }

    /// What opens and closes the rest of the text at `place`.
    pub fn link(&mut self, place: String, words: &str) -> &mut Self {
        let from = self.text.len();
        self.quiet(|s| {
            s.with(
                |l| l.link = true,
                |s| {
                    s.own(words);
                },
            );
        });
        self.links.push((from..self.text.len(), place));
        self
    }

    /// The words as an element that takes the width it is given.
    pub fn build(self) -> El {
        let (t, size, dim) = (self.t, self.style.size, self.dim);
        let mut strikes = Vec::new();
        let spans: Vec<Span> = (self.looks.iter())
            .map(|(r, l)| {
                let mut span = Span::new(r.start, r.end);
                if let Some(weight) = l.weight {
                    span = span.weight(weight);
                }
                if let Some(color) = l.color.filter(|_| !dim) {
                    span = span.color(color);
                }
                if let Some(much) = l.air {
                    // Never in the code's face, whose space is a whole letter wide.
                    span = span.size(size * much);
                } else if l.code {
                    span = span.mono().size(size * 0.92).bg(t.selected, 3.0);
                } else if l.mono {
                    span = span.mono();
                }
                if l.mark {
                    let tone = if dim { t.quiet } else { t.warning };
                    span = (span.mono().size(size * 0.85).weight(MEDIUM))
                        .color(tone)
                        .bg(tone.alpha(0.12), 2.0);
                }
                if l.link {
                    span = span.underline(t.border);
                }
                if l.struck {
                    strikes.push((r.start, r.end, Some(t.faint)));
                }
                span
            })
            .collect();
        let airs: Vec<_> = (self.looks.iter())
            .filter(|(_, l)| l.air.is_some())
            .map(|(r, _)| r.clone())
            .collect();
        let turns = self.text.chars().any(turns);
        let mut el = rich(self.text, spans)
            .font(self.style)
            .color(self.color)
            .span_radius(radius::XS)
            .strikes(strikes)
            .wrap_anywhere();
        if !self.even {
            el = el.wrap_greedy();
        }
        // A copied command runs as it was asked for.
        for air in airs {
            el = el.uncopied(air);
        }
        // Isolates keep the last line from being evened out, and with one direction alone there is nothing to keep apart.
        let isolates = if turns { self.isolates } else { Vec::new() };
        for (range, dir) in isolates {
            el = el.isolate(range, dir);
        }
        if self.links.is_empty() {
            return el;
        }
        for (range, place) in self.links {
            el = el.link(
                Link::new(range, place)
                    .role("button")
                    .hover(LinkPaint::new().color(t.text)),
            );
        }
        el.link_cursor(Cursor::Default)
            .on_link(|s: &mut State, place: &str, _: &mut Tx| s.cards.flip(place))
    }
}

/// The first `code` on one line of `text`: what is before it, it, and what is after.
fn code_in(text: &str) -> Option<(&str, &str, &str)> {
    let mut from = 0;
    loop {
        let open = from + text[from..].find('`')?;
        let inside = &text[open + 1..];
        match inside.find(['`', '\n']) {
            Some(0) => from = open + 1,
            Some(end) if inside.as_bytes()[end] == b'`' => {
                return Some((&text[..open], &inside[..end], &inside[end + 1..]));
            }
            Some(end) => from = open + 1 + end,
            None => return None,
        }
    }
}

/// Whether `c` can turn the direction of what is around it: the scripts written right to left, and the controls.
fn turns(c: char) -> bool {
    matches!(c,
        '\u{590}'..='\u{8ff}'
        | '\u{200e}' | '\u{200f}'
        | '\u{202a}'..='\u{202e}'
        | '\u{2066}'..='\u{2069}'
        | '\u{fb1d}'..='\u{fdff}'
        | '\u{fe70}'..='\u{feff}'
        | '\u{10800}'..='\u{10fff}'
        | '\u{1e800}'..='\u{1efff}')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn say() -> Say {
        Say::new(
            crate::theme::named(false),
            crate::theme::md(),
            Color::BLACK,
            false,
        )
    }

    #[test]
    fn only_words_that_can_turn_need_keeping_apart() {
        assert!(!"“Drop the café’s table” ‹U+202E› €5".chars().any(turns));
        for text in ["שלום", "سلام", "a\u{202e}b", "\u{1e900}"] {
            assert!(text.chars().any(turns), "{text:?}");
        }
    }

    #[test]
    fn finds_code_as_the_chat_does() {
        assert_eq!(code_in("run `ls -a` now"), Some(("run ", "ls -a", " now")));
        assert_eq!(code_in("a ``x` b"), Some(("a `", "x", " b")));
        assert_eq!(code_in("one ` here\nand ` there"), None);
        assert_eq!(code_in("one ` a\n`b`"), Some(("one ` a\n", "b", "")));
        assert_eq!(code_in("none"), None);
    }

    #[test]
    fn a_hidden_character_is_its_mark_and_splits_the_isolate_around_it() {
        let mut s = say();
        s.own("on ").exact("ab\u{202e}cd", true);
        assert_eq!(s.text, "on ab\u{a0}‹U+202E›\u{a0}cd");
        let ranges: Vec<_> = s.isolates.iter().map(|(r, _)| &s.text[r.clone()]).collect();
        assert_eq!(ranges, ["ab\u{a0}", "‹U+202E›", "\u{a0}cd"]);
        assert!(
            s.looks
                .iter()
                .any(|(r, l)| l.mark && &s.text[r.clone()] == "‹U+202E›")
        );
    }

    #[test]
    fn a_marks_and_a_codes_spaces_are_known_as_added() {
        let mut s = say();
        s.own("on ").prose("a `b\u{200b}c` d");
        let airs = s.looks.iter().filter(|(_, l)| l.air.is_some());
        let airs: Vec<_> = airs.map(|(r, _)| r.clone()).collect();
        let mut text = std::mem::take(&mut s.text);
        for r in airs.into_iter().rev() {
            assert_eq!(&text[r.clone()], "\u{a0}");
            text.replace_range(r, "");
        }
        assert_eq!(text, "on a b‹U+200B›c d");
    }

    #[test]
    fn looks_never_overlap() {
        let mut s = say();
        s.medium(|s| {
            s.own("“").prose("a `b\u{200b}` c").own("”");
        });
        assert!(s.looks.windows(2).all(|w| w[0].0.end <= w[1].0.start));
        assert_eq!(s.text, "“a \u{a0}b\u{a0}‹U+200B›\u{a0}\u{a0} c”");
    }

    #[test]
    fn a_long_text_opens_and_closes() {
        let text = "word ".repeat(400);
        let mut s = say();
        s.long(false, "Q1:text".into(), &text, true);
        assert!(s.text.ends_with("… Show all") && s.text.len() < text.len());
        let mut s = say();
        s.long(true, "Q1:text".into(), &text, true);
        assert!(s.text.ends_with(" Show less") && s.text.len() > text.len());
        assert_eq!(s.links.len(), 1);
    }
}
