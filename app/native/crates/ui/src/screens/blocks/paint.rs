//! The colours of code: which run of it is a comment, a keyword, a name. One small reader each for the families of
//! languages today's app colours; it follows the look of the words and knows no grammar, so half a program does too.

use rune::{Color, Span};

use crate::theme::Theme;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Tone {
    Comment,
    Keyword,
    Text,
    Constant,
    Function,
    Parameter,
    Quiet,
    Link,
    Added,
    Removed,
    Strong,
    Slanted,
}

use Tone::*;

impl Tone {
    fn color(self, t: &Theme) -> Option<Color> {
        Some(match self {
            Comment => t.shiki_token_comment,
            Keyword => t.shiki_token_keyword,
            Text => t.shiki_token_string,
            Constant => t.shiki_token_constant,
            Function => t.shiki_token_function,
            Parameter => t.shiki_token_parameter,
            Quiet => t.shiki_token_punctuation,
            Link => t.shiki_token_link,
            Added => t.shiki_token_inserted,
            Removed => t.shiki_token_deleted,
            Strong | Slanted => return None,
        })
    }
}

/// A language, as far as its colours go.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Lang {
    Script { jsx: bool },
    Rust,
    Go,
    Python,
    /// One of the many like C, or with `#` or `--` before a comment.
    Other(&'static str),
    Json,
    Toml,
    Yaml,
    Shell,
    Sql,
    Css,
    Html,
    Markdown,
    Diff,
}

impl Lang {
    fn of(name: &str) -> Option<Lang> {
        Some(match name {
            "" | "text" | "txt" | "plain" | "plaintext" | "log" | "output" => return None,
            "ts" | "typescript" | "mts" | "cts" => Lang::Script { jsx: false },
            "tsx" | "jsx" | "js" | "javascript" | "mjs" | "cjs" => Lang::Script { jsx: true },
            "rs" | "rust" => Lang::Rust,
            "go" => Lang::Go,
            "py" | "python" => Lang::Python,
            "json" | "jsonc" | "json5" | "jsonl" => Lang::Json,
            "toml" | "ini" | "conf" | "env" => Lang::Toml,
            "yaml" | "yml" => Lang::Yaml,
            "sh" | "bash" | "zsh" | "shell" | "shellscript" | "console" | "fish" => Lang::Shell,
            "sql" => Lang::Sql,
            "css" | "scss" | "less" => Lang::Css,
            "html" | "htm" | "xml" | "svg" | "vue" => Lang::Html,
            "md" | "markdown" | "mdx" => Lang::Markdown,
            "diff" | "patch" => Lang::Diff,
            "rb" | "ruby" | "r" | "perl" | "dockerfile" | "make" | "makefile" | "elixir" => Lang::Other("#"),
            "lua" | "hs" | "haskell" => Lang::Other("--"),
            _ => Lang::Other("//"),
        })
    }
}

/// Each run of `code` that has a colour of its own.
pub fn paint(t: &Theme, lang: &str, code: &str) -> Vec<Span> {
    let runs = read(lang, code);
    let span = |(a, b, tone): (usize, usize, Tone)| {
        let span = Span::new(a, b);
        match (tone, tone.color(t)) {
            (_, Some(color)) => span.color(color),
            (Strong, _) => span.weight(700.0),
            _ => span.italic(),
        }
    };
    runs.into_iter().map(span).collect()
}

/// Past these a text stays plain, as today: its colours would cost more than they tell.
const LETTERS: usize = 100_000;
const LINES: usize = 5000;
const LINE: usize = 1000;

fn read(lang: &str, code: &str) -> Vec<(usize, usize, Tone)> {
    if code.len() > LETTERS || code.lines().count() > LINES || code.lines().any(|l| l.len() > LINE) {
        return Vec::new();
    }
    let Some(lang) = Lang::of(&lang.to_ascii_lowercase()) else {
        return Vec::new();
    };
    let mut p = Painter { code, b: code.as_bytes(), i: 0, end: code.len(), out: Vec::new() };
    p.run(lang);
    p.out
}

const SCRIPT: &str = "abstract as asserts async await break case catch class const constructor continue debugger declare \
default delete do else enum export extends finally for from function get if implements import in infer instanceof \
interface is keyof let namespace new of override private protected public readonly return satisfies set static switch \
throw try type typeof var while with yield";
const RUST: &str = "as async await break const continue crate dyn else enum extern fn for if impl in let loop match \
mod move mut pub ref return static struct super trait type unsafe use where while";
const GO: &str = "any bool break byte case chan complex128 complex64 const continue default defer else error fallthrough \
float32 float64 for func go goto if import int int16 int32 int64 int8 interface map package range return rune select \
string struct switch type uint uint16 uint32 uint64 uint8 uintptr var";
const PYTHON: &str = "and as assert async await break class continue def del elif else except finally for from global if \
import in is lambda nonlocal not or pass raise return try while with yield";
const OTHER: &str = "abstract and as assert async await begin bool break byte case catch char class const continue def \
default defer delete do double elif else elsif end enum ensure export extends extern final finally float fn for foreach \
from fun func function global goto guard if implements import in include instanceof int interface internal is let local \
long loop match module mut namespace new not open operator or override package private protected public raise readonly \
register require return sealed short signed sizeof static string struct super switch template then this throw throws \
trait try type typedef typename union unless unsafe unsigned until use using val var virtual void volatile when where \
while with yield";
const FLOW: &str = "if then else elif fi for in do done while until case esac function select time";
const SQL: &str = "add all alter and as asc begin between bigint boolean by cascade case char check column commit \
constraint create cross date default delete desc distinct drop else end exists foreign from full group having if ilike in \
index inner insert int integer into is join key left like limit not null numeric offset on or order outer over partition \
primary real references returning right rollback select set table text then timestamp truncate union unique update using \
values varchar view when where with";

/// What is worth its own colour though no keyword.
fn constant(lang: Lang, word: &str) -> bool {
    let list = match lang {
        Lang::Script { .. } => {
            "true false null undefined NaN Infinity this string number boolean any unknown never object symbol bigint void"
        }
        Lang::Rust => "true false",
        Lang::Go => "true false nil iota",
        Lang::Python => "True False None int str float bool list dict set tuple bytes object type",
        _ => "true false null nil None True False undefined NULL TRUE FALSE self",
    };
    has(list, word)
}

fn has(list: &str, word: &str) -> bool {
    list.split(' ').any(|w| w == word)
}

fn letter(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b >= 0x80
}

struct Painter<'a> {
    code: &'a str,
    b: &'a [u8],
    i: usize,
    end: usize,
    out: Vec<(usize, usize, Tone)>,
}

impl<'a> Painter<'a> {
    fn run(&mut self, lang: Lang) {
        match lang {
            Lang::Json => self.json(),
            Lang::Toml => self.lines(Self::toml),
            Lang::Yaml => self.yaml(),
            Lang::Shell => self.shell(),
            Lang::Sql => self.sql(),
            Lang::Css => self.css(),
            Lang::Html => while self.i < self.end {
                self.element(None);
            },
            Lang::Markdown => self.markdown(),
            Lang::Diff => self.lines(Self::diff),
            lang => while self.i < self.end {
                self.script(lang);
            },
        }
        self.i = self.end;
    }

    /// Reads `from..to` as another language: a style in a page, the code in a fence.
    fn within(&mut self, lang: Lang, from: usize, to: usize) {
        let end = self.end;
        (self.i, self.end) = (from, to);
        self.run(lang);
        self.end = end;
    }

    fn put(&mut self, from: usize, to: usize, tone: Tone) {
        match self.out.last_mut() {
            Some((_, b, last)) if *b == from && *last == tone => *b = to,
            _ if to > from => self.out.push((from, to, tone)),
            _ => {}
        }
    }

    fn at(&self, i: usize) -> u8 {
        if i < self.end { self.b[i] } else { 0 }
    }

    fn rest(&self) -> &'a str {
        &self.code[self.i..self.end]
    }

    fn step(&mut self) {
        self.i += self.rest().chars().next().map_or(0, char::len_utf8);
    }

    /// Everything while `more`, as `tone`.
    fn take(&mut self, tone: Tone, more: impl Fn(u8) -> bool) -> &'a str {
        let from = self.i;
        while self.i < self.end && more(self.b[self.i]) {
            self.i += 1;
        }
        self.put(from, self.i, tone);
        &self.code[from..self.i]
    }

    fn peek(&self, more: impl Fn(u8) -> bool) -> &'a str {
        let n = self.b[self.i..self.end].iter().take_while(|b| more(**b)).count();
        &self.code[self.i..self.i + n]
    }

    fn one(&mut self, tone: Tone) {
        self.put(self.i, self.i + 1, tone);
        self.i += 1;
    }

    fn space(&mut self) {
        while self.at(self.i).is_ascii_whitespace() {
            self.i += 1;
        }
    }

    fn line(&mut self, tone: Tone) {
        self.take(tone, |b| b != b'\n');
    }

    /// Up to and with `close`, or to the end.
    fn until(&mut self, close: &str, tone: Tone) {
        let to = self.rest().find(close).map_or(self.end, |n| self.i + n + close.len());
        self.put(self.i, to, tone);
        self.i = to;
    }

    fn quoted(&mut self, quote: u8, tone: Tone) {
        let from = self.i;
        self.i += 1;
        while self.i < self.end && self.b[self.i] != quote && self.b[self.i] != b'\n' {
            self.i += if self.b[self.i] == b'\\' { 2 } else { 1 };
        }
        // A quote left open ends with its line.
        self.i = (self.i + usize::from(self.at(self.i) == quote)).min(self.end);
        while !self.code.is_char_boundary(self.i) {
            self.i += 1;
        }
        self.put(from, self.i, tone);
    }

    fn number(&mut self) {
        self.take(Constant, |b| b.is_ascii_alphanumeric() || b == b'_');
        if self.at(self.i) == b'.' && self.at(self.i + 1).is_ascii_digit() {
            self.i += 1;
            self.put(self.i - 1, self.i, Constant);
            self.take(Constant, |b| b.is_ascii_alphanumeric() || b == b'_');
        }
    }

    /// The last letter before here that isn't a space, on this line or an earlier one.
    fn before(&self, i: usize) -> u8 {
        self.b[..i].iter().rev().copied().find(|b| !b.is_ascii_whitespace()).unwrap_or(0)
    }

    fn word_before(&self, i: usize) -> &'a str {
        let said = self.code[..i].trim_end();
        let from = said.bytes().rev().take_while(|b| letter(*b)).count();
        &said[said.len() - from..]
    }

    fn start_of_line(&self) -> &'a str {
        self.code[..self.i].rsplit('\n').next().unwrap_or("").trim_start()
    }

    /// Whether what comes at `i` starts something of its own, rather than going on with a value before it.
    fn starts(&self, i: usize) -> bool {
        let b = self.before(i);
        b == 0 || b"(,=:[!&|?{};>".contains(&b) || has("return case default yield", self.word_before(i))
    }

    /// One piece of a program.
    fn script(&mut self, lang: Lang) {
        let (i, c, rest) = (self.i, self.at(self.i), self.rest());
        let web = matches!(lang, Lang::Script { .. });
        let line = match lang {
            Lang::Python => "#",
            Lang::Other(mark) => mark,
            _ => "//",
        };
        let hash = line != "#" || i == 0 || self.b[i - 1].is_ascii_whitespace();
        if rest.starts_with(line) && hash {
            self.line(Comment);
        } else if line == "//" && rest.starts_with("/*") {
            self.until("*/", Comment);
        } else if lang == Lang::Python && (rest.starts_with("\"\"\"") || rest.starts_with("'''")) {
            let first = self.code[..i].rsplit('\n').next().is_some_and(|l| l.trim().is_empty());
            let tone = if first { Comment } else { Text };
            self.put(i, i + 3, tone);
            self.i += 3;
            self.until(&rest[..3], tone);
        } else if web && c == b'`' {
            self.template();
        } else if c == b'`' {
            self.i += 1;
            self.put(i, self.i, Text);
            self.until("`", Text);
        } else if c == b'"' || (c == b'\'' && (web || lang == Lang::Python || closes(rest))) {
            self.quoted(c, Text);
        } else if c == b'\'' && lang == Lang::Rust {
            self.i += 1;
            self.take(Function, letter);
        } else if c.is_ascii_digit() {
            self.number();
        } else if letter(c) {
            self.word(lang);
        } else if web && c == b'/' && self.starts(i) {
            self.regex();
        } else if lang == (Lang::Script { jsx: true })
            && c == b'<'
            && (letter(self.at(i + 1)) || self.at(i + 1) == b'>')
            && self.starts(i)
        {
            self.element(Some(0));
        } else if c == b'@' && letter(self.at(i + 1)) {
            self.i += 1;
            self.put(i, self.i, Function);
            self.take(Function, |b| letter(b) || b == b'.');
        } else if c == b',' && web
            || lang == Lang::Python && (b",.:".contains(&c) || b"()".contains(&c) && !self.head_line())
        {
            self.one(Quiet);
        } else if b"<>".contains(&c) {
            // Beside a space it compares; else it holds a type's own types.
            let arrow = c == b'>' && i > 0 && b"=-".contains(&self.b[i - 1]);
            let apart = i > 0 && self.b[i - 1] == b' ' || self.at(i + 1) == b'=';
            if arrow || apart {
                self.take(Keyword, |b| b"<>=".contains(&b));
            }
        } else if rest.starts_with("...") {
            self.take(Keyword, |b| b == b'.');
        } else if web && c == b'.' && i > 0 && letter(self.b[i - 1]) {
            // The point before a call belongs to it.
            self.i += 1;
            if self.at(self.i + self.peek(letter).len()) == b'(' {
                self.put(i, i + 1, Function);
            }
        } else if b"=+-*/%!&|?:^~".contains(&c) && !(web && rest.starts_with("?.")) || c == b'.' && lang == Lang::Rust {
            self.one(Keyword);
        }
        if self.i == i {
            self.step();
        }
    }

    fn word(&mut self, lang: Lang) {
        let from = self.i;
        let word = self.peek(letter);
        let to = from + word.len();
        self.i = to;
        let next = self.at(to);
        let web = matches!(lang, Lang::Script { .. });
        let member = from > 0 && self.b[from - 1] == b'.' && !(from > 1 && self.b[from - 2] == b'.');
        let upper = word.starts_with(|c: char| c.is_ascii_uppercase());
        let loud = upper && !word.bytes().any(|b| b.is_ascii_lowercase());
        let after = self.word_before(from);
        // What follows on this line, for a function kept in a name.
        let line = self.rest().split('\n').next().unwrap_or("");
        let words = match lang {
            Lang::Script { .. } => SCRIPT,
            Lang::Rust => RUST,
            Lang::Go => GO,
            Lang::Python => PYTHON,
            _ => OTHER,
        };
        let key = has(words, word) && !member;
        // `get`, `type`, `from` and the like are names as often: a keyword has a word behind it.
        let soft = has("get set type of from is as declare namespace asserts abstract", word);
        let follows = || self.rest().starts_with(' ') && !line.trim_start().starts_with([':', '=', ',', ')', '.', ';', '?']);
        let tone = if web && next == b':' && !member && !(from > 0 && self.b[from - 1] == b'?') && !key {
            None
        } else if constant(lang, word) && !(member && lang != Lang::Python) {
            Some(Constant)
        } else if lang == Lang::Python && matches!(next, b'"' | b'\'') && word.len() < 3 && has("f r b rb br u F R B", word) {
            self.put(from, to, Keyword);
            let holes = word.contains(['f', 'F']);
            return if holes { self.filled(next) } else { self.quoted(next, Text) };
        } else if key && !(web && next == b':') && (!web || !soft || follows()) {
            Some(Keyword)
        } else if lang == Lang::Rust && next == b'!' && self.at(to + 1) != b'=' {
            self.i += 1;
            return self.put(from, to + 1, Function);
        } else if lang == Lang::Python && self.in_def(from) {
            Some(Parameter)
        } else if next == b'(' || (web && line.starts_with(" = ") && line.contains("=>") && called(&line[3..])) {
            Some(Function)
        } else if web && self.start_of_line().starts_with("import ") {
            None
        } else if web {
            let held = next == b'.' || line.starts_with("?.");
            let named = after == "const" || self.taken_apart(from);
            if held || loud && word.len() > 1 || named || member && word == "length" {
                Some(Constant)
            } else {
                (upper && after != "default" || after == "type").then_some(Function)
            }
        } else if lang == Lang::Rust {
            let own = has("str bool char u8 u16 u32 u64 u128 usize i8 i16 i32 i64 i128 isize f32 f64", word);
            (own || upper && word != "Self" && (!loud || word.len() == 1)).then_some(Function)
        } else if lang == Lang::Go {
            let kind = from > 0 && b"*&]".contains(&self.b[from - 1]) && upper;
            match after {
                "const" => Some(Constant),
                "type" | "package" => Some(Function),
                _ => kind.then_some(Function),
            }
        } else if lang == Lang::Python {
            let line = self.code[..from].rsplit('\n').next().unwrap_or("");
            (line.trim_start().starts_with("class ")).then_some(Function)
        } else {
            (upper && !loud).then_some(Function)
        };
        if let Some(tone) = tone {
            self.put(from, to, tone);
        }
    }

    /// Whether the name at `i` is one of those in `const { a, b } =` or `const [a, b] =`.
    fn taken_apart(&self, i: usize) -> bool {
        let line = self.code[..i].rsplit('\n').next().unwrap_or("").trim_start();
        let line = line.strip_prefix("export ").unwrap_or(line);
        line.strip_prefix("const ").is_some_and(|l| l.starts_with(['{', '[']) && !l.contains(['=', ':']))
    }

    /// Whether the name at `i` is a parameter in the first line of a Python function.
    fn in_def(&self, i: usize) -> bool {
        let line = self.code[..i].rsplit('\n').next().unwrap_or("").trim_start();
        let line = line.strip_prefix("async ").unwrap_or(line);
        let name = line.starts_with("def ") && line.contains('(') && !line.contains(')');
        name && line.trim_end().trim_end_matches('*').trim_end().ends_with(['(', ','])
    }

    /// Whether this line of Python begins a function or a class.
    fn head_line(&self) -> bool {
        let line = self.start_of_line();
        ["def ", "class ", "async def "].iter().any(|w| line.starts_with(w))
    }

    /// Python's words with values in them: `f"{n} rows"`.
    fn filled(&mut self, quote: u8) {
        let mut from = self.i;
        self.i += 1;
        while self.i < self.end && self.b[self.i] != quote && self.b[self.i] != b'\n' {
            if self.b[self.i] == b'{' && self.at(self.i + 1) != b'{' {
                self.put(from, self.i, Text);
                self.one(Constant);
                self.braces(Lang::Python);
                if self.at(self.i) == b'}' {
                    self.one(Constant);
                }
                from = self.i;
            } else {
                self.i += if self.rest().starts_with("{{") || self.b[self.i] == b'\\' { 1 } else { 0 };
                self.step();
            }
        }
        self.i = (self.i + usize::from(self.at(self.i) == quote)).min(self.end);
        self.put(from, self.i, Text);
    }

    fn template(&mut self) {
        let mut from = self.i;
        self.i += 1;
        while self.i < self.end {
            let rest = self.rest();
            if rest.starts_with('`') {
                self.i += 1;
                break;
            } else if rest.starts_with("${") {
                self.put(from, self.i, Text);
                self.put(self.i, self.i + 2, Keyword);
                self.i += 2;
                self.braces(Lang::Script { jsx: false });
                if self.at(self.i) == b'}' {
                    self.one(Keyword);
                }
                from = self.i;
            } else {
                self.i += if rest.starts_with('\\') { 1 } else { 0 };
                self.step();
            }
        }
        self.put(from, self.i, Text);
    }

    /// Code up to the brace that closes the one just read.
    fn braces(&mut self, lang: Lang) {
        let mut open = 0;
        while self.i < self.end {
            match self.b[self.i] {
                b'}' if open == 0 => return,
                b'}' => open -= 1,
                b'{' => open += 1,
                _ => {
                    self.script(lang);
                    continue;
                }
            }
            self.i += 1;
        }
    }

    fn regex(&mut self) {
        let (from, mut class) = (self.i, false);
        let line = self.i + self.peek(|b| b != b'\n').len();
        let mut i = from + 1;
        while i < line && (class || self.b[i] != b'/') {
            match self.b[i] {
                b'\\' => i += 1,
                b'[' => class = true,
                b']' => class = false,
                _ => {}
            }
            i += 1;
        }
        // With no end on its line it only divides.
        if i >= line {
            return self.one(Keyword);
        }
        self.i = i + 1;
        self.put(from, self.i, Text);
        self.take(Keyword, |b| b.is_ascii_lowercase());
    }

    /// One tag or the words up to the next, in a page; with `depth`, a whole element in a program and what it holds.
    fn element(&mut self, depth: Option<usize>) {
        let mut depth = depth;
        while self.i < self.end {
            let rest = self.rest();
            if depth.is_none() && rest.starts_with("<!--") {
                self.until("-->", Comment);
            } else if depth.is_some() && rest.starts_with('{') {
                self.i += 1;
                self.braces(Lang::Script { jsx: true });
                self.i = (self.i + 1).min(self.end);
            } else if rest.starts_with('<') {
                self.i += 1;
                let close = self.at(self.i) == b'/';
                self.i += usize::from(close || self.at(self.i) == b'!');
                let name = self.peek(|b| letter(b) || b"-.:".contains(&b));
                let own = depth.is_some() && name.starts_with(|c: char| c.is_ascii_uppercase());
                self.put(self.i, self.i + name.len(), if own { Constant } else { Text });
                self.i += name.len();
                let alone = self.attributes(depth.is_some());
                if let Some(n) = depth.as_mut() {
                    match (close, alone) {
                        (true, _) => *n = n.saturating_sub(1),
                        (_, false) => *n += 1,
                        _ => {}
                    }
                    if *n == 0 {
                        return;
                    }
                }
                let inner = match name {
                    "style" => Lang::Css,
                    "script" => Lang::Script { jsx: false },
                    _ => continue,
                };
                if !close && depth.is_none() {
                    let to = self.rest().find(&format!("</{name}")).map_or(self.end, |n| self.i + n);
                    self.within(inner, self.i, to);
                    self.i = to;
                }
            } else {
                self.step();
            }
        }
    }

    /// A tag's attributes and its end; true when it closes itself.
    fn attributes(&mut self, code: bool) -> bool {
        while self.i < self.end {
            match self.b[self.i] {
                b'>' => {
                    self.i += 1;
                    return self.b[self.i - 2] == b'/';
                }
                b'=' => self.one(Keyword),
                c @ (b'"' | b'\'') => {
                    self.put(self.i, self.i + 1, Text);
                    self.i += 1;
                    self.until(if c == b'"' { "\"" } else { "'" }, Text);
                }
                b'{' if code => {
                    self.i += 1;
                    self.braces(Lang::Script { jsx: true });
                    self.i = (self.i + 1).min(self.end);
                }
                c if letter(c) => {
                    self.take(Function, |b| letter(b) || b"-:@.".contains(&b));
                }
                _ => self.step(),
            }
        }
        false
    }

    fn json(&mut self) {
        while self.i < self.end {
            let (from, c, rest) = (self.i, self.b[self.i], self.rest());
            if c == b'"' {
                self.quoted(c, Text);
                if self.peek(|b| b.is_ascii_whitespace() || b == b':').contains(':') {
                    self.out.pop();
                    self.put(from, self.i, Keyword);
                }
            } else if c == b',' || c == b':' {
                self.one(Quiet);
            } else if c.is_ascii_digit() || c == b'-' {
                self.take(Constant, |b| b.is_ascii_alphanumeric() || b"+-.".contains(&b));
            } else if letter(c) {
                self.take(Constant, letter);
            } else if rest.starts_with("//") {
                self.line(Comment);
            } else if rest.starts_with("/*") {
                self.until("*/", Comment);
            } else {
                self.step();
            }
        }
    }

    /// Each line by itself, the breaks between them left alone.
    fn lines(&mut self, one: fn(&mut Self)) {
        let end = self.end;
        while self.i < end {
            self.end = self.i + self.peek(|b| b != b'\n').len();
            let to = self.end;
            one(self);
            self.end = end;
            self.i = to + 1;
        }
        self.i = end;
    }

    fn diff(&mut self) {
        let tone = match self.at(self.i) {
            b'+' => Added,
            b'-' => Removed,
            _ => return,
        };
        self.line(tone);
    }

    fn toml(&mut self) {
        self.space();
        if self.at(self.i) == b'[' {
            return;
        }
        self.values(false);
    }

    /// Values as TOML and YAML write them: quoted, numbers, words that mean one, and in YAML words as they are.
    fn values(&mut self, bare: bool) {
        while self.i < self.end {
            let c = self.b[self.i];
            let apart = self.i == 0 || !letter(self.b[self.i - 1]);
            if c == b'#' && (self.i == 0 || self.b[self.i - 1].is_ascii_whitespace()) {
                self.line(Comment);
            } else if c == b'"' || c == b'\'' {
                self.quoted(c, Text);
            } else if c == b',' {
                self.one(Quiet);
            } else if b"=|>".contains(&c) || c == b':' && bare {
                self.one(Keyword);
            } else if bare && !b" []{}".contains(&c) {
                let flow = self.code[..self.i].rsplit('\n').next().is_some_and(|l| l.contains(['[', '{']));
                let word = self.peek(|b| if flow { !b",]}:".contains(&b) } else { true });
                let word = word.split(" #").next().unwrap_or(word).trim_end();
                let key = flow && self.at(self.i + word.len()) == b':';
                let tone = if key { Keyword } else { yaml_value(word) };
                self.put(self.i, self.i + word.len(), tone);
                if word.is_empty() {
                    // A space that isn't ASCII's.
                    self.step();
                }
                self.i += word.len();
            } else if apart && (c.is_ascii_digit() || b"+-".contains(&c)) {
                let word = self.peek(|b| letter(b) || b"+-.:".contains(&b));
                self.put(self.i, self.i + word.len(), Constant);
                self.i += word.len();
            } else if apart && letter(c) {
                let word = self.peek(|b| letter(b) || b == b'-');
                if word == "true" || word == "false" {
                    self.put(self.i, self.i + word.len(), Constant);
                }
                self.i += word.len();
            } else {
                self.step();
            }
        }
    }

    fn yaml(&mut self) {
        let end = self.end;
        // Deeper lines after `run: |` are its words.
        let mut held: Option<usize> = None;
        while self.i < end {
            let line = self.peek(|b| b != b'\n');
            let to = self.i + line.len();
            let deep = line.len() - line.trim_start().len();
            self.end = to;
            if held.is_some_and(|h| deep > h || line.trim().is_empty()) {
                self.i += deep;
                self.line(Text);
            } else {
                held = line.trim_end().ends_with(['|', '>']).then_some(deep);
                self.i += deep;
                while self.rest().starts_with("- ") {
                    self.i += 2;
                    self.space();
                }
                let rest = self.rest();
                let key = rest.find(": ").or(rest.ends_with(':').then(|| rest.len() - 1));
                if let Some(n) = key.filter(|_| !rest.starts_with(['#', '"', '\'', '[', '{'])) {
                    let word = &rest[..n];
                    let tone = if yaml_value(word) == Constant { Constant } else { Keyword };
                    self.put(self.i, self.i + n, tone);
                    self.i += n;
                }
                self.values(true);
            }
            self.end = end;
            self.i = to + 1;
        }
        self.i = end;
    }

    fn shell(&mut self) {
        // The next word names a command.
        let mut first = true;
        let mut names = false;
        while self.i < self.end {
            let (i, c) = (self.i, self.b[self.i]);
            let apart = i == 0 || b" \t\n;(`".contains(&self.b[i - 1]);
            match c {
                b'\n' | b';' => {
                    (first, names) = (true, false);
                    self.i += 1;
                }
                b' ' | b'\t' => self.i += 1,
                b'\\' => {
                    self.i += 1;
                    self.step();
                }
                b'#' if apart => self.line(Comment),
                b'"' | b'\'' => {
                    self.lasting(c);
                    first = false;
                }
                b'$' if self.at(i + 1) == b'(' => {
                    self.put(i, i + 2, Quiet);
                    self.i += 2;
                    first = true;
                }
                b'$' => {
                    self.i += 1;
                    let whole = self.at(self.i) == b'{';
                    while self.i < self.end && (letter(self.b[self.i]) || whole && self.b[self.i] != b'}') {
                        self.step();
                    }
                    self.i += usize::from(whole && self.i < self.end);
                    first = false;
                }
                b'&' | b'|' if self.at(i + 1) == c => {
                    self.put(i, i + 2, if c == b'|' { Keyword } else { Quiet });
                    self.i += 2;
                    first = true;
                }
                b'|' | b'&' | b'<' | b'>' => {
                    self.one(Keyword);
                    first = c != b'<' && c != b'>';
                }
                b'(' | b')' => {
                    self.one(Quiet);
                    first = c == b'(' && first;
                }
                b'[' | b']' => {
                    self.i += 1;
                    first = false;
                }
                b'{' | b'}' => {
                    self.i += 1;
                    first = true;
                }
                b'=' if self.at(i + 1) == b'=' || self.at(i + 1) == b' ' => {
                    self.take(Keyword, |b| b == b'=');
                }
                _ => {
                    let word = self.peek(|b| !b.is_ascii_whitespace() && !b";|&<>()\"'$=".contains(&b));
                    let word = if word.is_empty() { &self.rest()[..1] } else { word };
                    self.i += word.len();
                    let to = self.i;
                    if (first || names) && self.at(to) == b'=' {
                        self.one(Keyword);
                        let value = self.peek(|b| !b.is_ascii_whitespace() && !b";|&()\"'$".contains(&b));
                        self.put(self.i, self.i + value.len(), Text);
                        self.i += value.len();
                    } else if has(FLOW, word) && (first || word == "in") {
                        self.put(i, to, Keyword);
                        first = word != "in" && word != "for" && word != "case";
                    } else if first && has("export local declare readonly return unset alias", word) {
                        self.put(i, to, Keyword);
                        (first, names) = (false, true);
                    } else if first {
                        self.put(i, to, Function);
                        first = false;
                    } else if word.bytes().all(|b| b.is_ascii_digit()) {
                        let to_file = b"<>".contains(&self.at(to));
                        self.put(i, to, if to_file { Keyword } else { Constant });
                    } else if !names && self.word_before(i) != "for" {
                        self.put(i, to, Text);
                    }
                }
            }
        }
    }

    /// A string that may run over many lines.
    fn lasting(&mut self, quote: u8) {
        let from = self.i;
        self.i += 1;
        while self.i < self.end && self.b[self.i] != quote {
            self.i += usize::from(self.b[self.i] == b'\\' && quote == b'"');
            self.step();
        }
        self.i = (self.i + 1).min(self.end);
        self.put(from, self.i, Text);
    }

    fn sql(&mut self) {
        while self.i < self.end {
            let (i, c, rest) = (self.i, self.b[self.i], self.rest());
            if rest.starts_with("--") {
                self.line(Comment);
            } else if rest.starts_with("/*") {
                self.until("*/", Comment);
            } else if c == b'\'' || c == b'"' {
                self.lasting(c);
            } else if c.is_ascii_digit() {
                self.number();
            } else if letter(c) {
                let word = self.peek(letter);
                self.i += word.len();
                let member = i > 0 && self.b[i - 1] == b'.' || self.at(self.i) == b'.';
                if member {
                } else if has("table view index", &self.word_before(i).to_ascii_lowercase()) || self.at(self.i) == b'(' {
                    self.put(i, self.i, Function);
                } else if has(SQL, &word.to_ascii_lowercase()) {
                    self.put(i, self.i, Keyword);
                }
            } else if b"=<>*+-/%|".contains(&c) {
                self.one(Keyword);
            } else {
                self.step();
            }
        }
    }

    fn css(&mut self) {
        // Inside a rule a name before a colon is a property; outside it's what the rule is for.
        let mut value = false;
        while self.i < self.end {
            let (i, c, rest) = (self.i, self.b[self.i], self.rest());
            let name = |b: u8| letter(b) || b == b'-';
            if rest.starts_with("/*") {
                self.until("*/", Comment);
            } else if c == b'"' || c == b'\'' {
                self.quoted(c, Text);
            } else if c == b'{' || c == b'}' || c == b';' {
                value = false;
                self.i += 1;
            } else if c == b'@' || c == b'!' {
                self.i += 1;
                self.put(i, i + 1, Keyword);
                self.take(Keyword, name);
            } else if c == b',' {
                self.one(Quiet);
            } else if value && c == b'#' {
                self.i += 1;
                self.put(i, i + 1, Constant);
                self.take(Constant, letter);
            } else if c.is_ascii_digit() || c == b'.' && self.at(i + 1).is_ascii_digit() {
                self.take(Constant, |b| b.is_ascii_digit() || b == b'.');
                self.take(Keyword, |b| b.is_ascii_alphabetic() || b == b'%');
            } else if b".#:".contains(&c) && !value && name(self.at(i + 1)) {
                self.i += 1;
                self.put(i, i + 1, Function);
                self.take(Function, |b| name(b) || b == b':');
            } else if name(c) {
                let word = self.peek(name);
                self.i += word.len();
                let holds = self.rest().split([';', '}', '{']).next().unwrap_or("");
                let ends = !self.rest()[holds.len()..].starts_with('{');
                let inside = self.word_before(i).is_empty() && self.before(i) == b'(';
                let tone = if self.at(self.i) == b'(' {
                    Some(Function)
                } else if value || inside {
                    Some(Constant)
                } else if self.before(i) == b'[' {
                    Some(Function)
                } else if self.at(self.i) == b':' && ends {
                    (!word.starts_with("--")).then_some(Constant)
                } else {
                    Some(Text)
                };
                if let Some(tone) = tone {
                    self.put(i, self.i, tone);
                }
                if self.at(self.i) == b':' && (ends || inside) {
                    self.one(Keyword);
                    value = ends;
                }
            } else if b"*>+~".contains(&c) {
                self.one(Keyword);
            } else {
                self.step();
            }
        }
    }

    fn markdown(&mut self) {
        let end = self.end;
        while self.i < end {
            let line = self.peek(|b| b != b'\n');
            let (from, to) = (self.i, self.i + line.len());
            let said = line.trim_start();
            if let Some(lang) = said.strip_prefix("```") {
                self.put(from, to, Text);
                let body = (to + 1).min(end);
                let close = self.code[body..end].find("```").map_or(end, |n| body + n);
                if let Some(lang) = Lang::of(&lang.trim().to_ascii_lowercase()) {
                    self.within(lang, body, close);
                }
                self.i = close;
                self.line(Text);
            } else if said.starts_with('#') {
                self.put(from, to, Strong);
                self.i = to;
            } else {
                self.end = to;
                self.phrases();
                self.end = end;
                self.i = to;
            }
            self.i = (self.i + 1).min(end);
        }
    }

    fn phrases(&mut self) {
        while self.i < self.end {
            let (i, rest) = (self.i, self.rest());
            let pair = |mark: &str| {
                let n = rest.strip_prefix(mark)?.find(mark)?;
                (n > 0 && !rest[mark.len()..].starts_with(' ')).then_some(n + 2 * mark.len())
            };
            let link = || {
                let mid = rest.strip_prefix('[')?.find("](")? + 1;
                Some((mid, mid + 2 + rest[mid + 2..].find(')')?))
            };
            if let Some(n) = pair("`") {
                self.put(i, i + n, Text);
                self.i += n;
            } else if let Some(n) = pair("**") {
                self.put(i, i + n, Strong);
                self.i += n;
            } else if let Some(n) = pair("*").or_else(|| pair("_")).filter(|_| i == 0 || !letter(self.b[i - 1])) {
                self.put(i, i + n, Slanted);
                self.i += n;
            } else if let Some((mid, close)) = link() {
                self.put(i, i + 1, Link);
                self.put(i + 1, i + mid, Keyword);
                self.put(i + mid, i + close + 1, Link);
                self.i += close + 1;
            } else {
                self.step();
            }
        }
    }
}

fn yaml_value(word: &str) -> Tone {
    let plain = word.trim_start_matches(['-', '+']);
    let number = plain.starts_with(|c: char| c.is_ascii_digit()) && plain.parse::<f64>().is_ok();
    if number || has("true false null yes no on off ~", &word.to_ascii_lowercase()) { Constant } else { Text }
}

/// Whether what a name stands for begins a function: `(a) => …`, `async a => …`.
fn called(said: &str) -> bool {
    let said = said.strip_prefix("async ").unwrap_or(said);
    let head = said.split("=>").next().unwrap_or("").trim();
    match head.strip_prefix('(') {
        Some(inner) => {
            let mut open = 1;
            let close = inner.bytes().position(|b| {
                open += i32::from(b == b'(') - i32::from(b == b')');
                open == 0
            });
            close.is_some_and(|n| inner[n + 1..].is_empty() || inner[n + 1..].starts_with(':'))
        }
        None => !head.is_empty() && head.bytes().all(letter),
    }
}

/// A quote that ends on its line: not Rust's lifetimes or an apostrophe.
fn closes(rest: &str) -> bool {
    let line = rest[1..].split('\n').next().unwrap_or("");
    line.find('\'').is_some_and(|n| n > 0 && !line[..n].contains([',', '>', '&']))
}

#[cfg(test)]
mod tests;
