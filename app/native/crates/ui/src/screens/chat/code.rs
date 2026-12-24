//! Code in a message and in a diff: its colours, from a small reader of what most languages share, and its block.

use rune::{Color, El, Span, TextStyle, Tx, col, rich, row, text};

use super::bubble::plain_icon;
use super::prose::Ink;
use crate::State;
use crate::icons::{self, icon};
use crate::theme::{self, Theme, radius};

pub fn style() -> TextStyle {
    TextStyle::new(13.0, 400.0).lh(20.0).mono()
}

const WORDS: &str = " abstract and as assert async await begin break case catch class const continue crate def \
default defer del delete do done elif else end enum esac except export extends extern fi final finally fn for foreach \
from func function global go goto if impl implements import in instanceof interface is lambda let local loop match mod \
move mut namespace new nil not null None of or override package pass private protected pub public raise readonly ref \
return select self Self static struct super switch then this throw throws trait try type typedef typeof undefined \
unsafe use using var virtual void when where while with yield true false True False int bool string float double char ";

const SQL: &str = " select from where insert into update delete set values create alter drop table index view primary key \
references unique default constraint order group by having limit offset join left right inner outer full cross on using \
union all distinct as and or not null is in between like exists case when then else end begin commit rollback with \
returning true false asc desc ";

/// Where a language's line comments start; none for words that aren't code.
fn comment(lang: &str) -> Option<&'static str> {
    Some(match lang {
        "" | "text" | "txt" | "plain" | "plaintext" | "log" | "output" | "console" | "md"
        | "markdown" => return None,
        "sh" | "bash" | "zsh" | "shell" | "fish" | "py" | "python" | "rb" | "ruby" | "yaml"
        | "yml" | "toml" | "dockerfile" | "make" | "makefile" | "r" | "perl" | "conf" | "ini"
        | "env" => "#",
        "sql" | "lua" | "hs" | "haskell" => "--",
        "json" | "html" | "xml" | "css" => "\0",
        _ => "//",
    })
}

/// Each run of `code` that has a colour of its own.
pub fn paint(t: &Theme, lang: &str, code: &str) -> Vec<Span> {
    let lang = lang.to_ascii_lowercase();
    let Some(line) = comment(&lang) else {
        return Vec::new();
    };
    let sql = lang == "sql";
    let block = line == "//" || lang == "css";
    let mut spans = Vec::new();
    let mut put = |a: usize, b: usize, c: Color| spans.push(Span::new(a, b).color(c));
    let bytes = code.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let (from, rest) = (i, &code[i..]);
        let c = bytes[i];
        if rest.starts_with(line) && (line != "#" || i == 0 || bytes[i - 1].is_ascii_whitespace()) {
            i += rest.find('\n').unwrap_or(rest.len());
            put(from, i, t.shiki_token_comment);
        } else if block && rest.starts_with("/*") {
            i += rest.find("*/").map_or(rest.len(), |n| n + 2);
            put(from, i, t.shiki_token_comment);
        } else if c == b'"' || c == b'`' || (c == b'\'' && closes(rest)) {
            i += 1;
            while i < bytes.len() && bytes[i] != c && (bytes[i] != b'\n' || c == b'`') {
                i += if bytes[i] == b'\\' { 2 } else { 1 };
            }
            i = (i + 1).min(bytes.len());
            while !code.is_char_boundary(i) {
                i += 1;
            }
            put(from, i, t.shiki_token_string);
        } else if c.is_ascii_digit() {
            let more = |b: &u8| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'.';
            i += bytes[i..].iter().take_while(|b| more(b)).count();
            put(from, i, t.shiki_token_constant);
        } else if c.is_ascii_alphabetic() || c == b'_' {
            let more = |b: &u8| b.is_ascii_alphanumeric() || *b == b'_';
            i += bytes[i..].iter().take_while(|b| more(b)).count();
            let word = &code[from..i];
            let low = if sql { word.to_ascii_lowercase() } else { word.into() };
            if if sql { SQL } else { WORDS }.contains(&format!(" {low} ")) {
                put(from, i, t.shiki_token_keyword);
            } else if bytes.get(i) == Some(&b'(') {
                put(from, i, t.shiki_token_function);
            }
        } else {
            i += rest.chars().next().map_or(1, char::len_utf8);
        }
    }
    spans
}

/// A quote that ends on its line: not Rust's lifetimes or an apostrophe.
fn closes(rest: &str) -> bool {
    let line = rest[1..].split('\n').next().unwrap_or("");
    line.find('\'').is_some_and(|n| n > 0 && !line[..n].contains([',', '>', '&']))
}

/// The language a file's name tells.
pub fn of_file(path: &str) -> &str {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.rsplit_once('.').map_or("", |(_, end)| end)
}

/// What a button in a message flips, by the name of the thing it stands on.
pub fn flips(id: String) -> impl Fn(&mut State, &mut Tx) + 'static {
    move |s, _| s.screens.chat.flip(&id)
}

pub fn block(ink: Ink, id: &str, lang: &str, code: &str) -> El {
    let t = ink.t;
    let (nowrap, copied) = (format!("{id}/nowrap"), format!("{id}/copied"));
    let wide = ink.flips.contains(&nowrap);
    let done = ink.flips.contains(&copied);
    let whole = code.to_string();
    let ground = if ink.mine { ink.code } else { t.inset };
    let copy = plain_icon(
        t,
        &copied,
        if done { &icons::CHECK } else { &icons::COPY },
        if done { "Copied" } else { "Copy code" },
    )
    .on_press({
        let copied = copied.clone();
        move |s: &mut State, tx: &mut Tx| {
            tx.copy(whole.clone());
            s.screens.chat.copied(&copied, tx);
        }
    });
    let wrap = plain_icon(
        t,
        &nowrap,
        &icons::WRAP_TEXT,
        if wide { "Wrap long lines" } else { "Don't wrap lines" },
    )
    .on_press(flips(nowrap.clone()));
    let head = row()
        .w_full()
        .h(28.0)
        .items_center()
        .pl(13.0)
        .child(
            text(if lang.is_empty() { "text" } else { lang }.to_string())
                .font(theme::xs())
                .color(ink.quiet)
                .grow(1.0),
        )
        .child(wrap)
        .child(copy);
    let words = rich(code.to_string(), paint(t, lang, code))
        .font(style())
        .color(ink.text)
        .selectable(true)
        .selection_color(ink.select)
        .copy_breaks(1, 1);
    let body = row().w_full().px(13.0).pb(9.0).child(if wide {
        words.nowrap()
    } else {
        words.wrap().grow(1.0).min_w(0.0)
    });
    col()
        .w_full()
        .radius(radius::MD)
        .fill(ground)
        .border(1.0, ink.hair)
        .clip_rounded(radius::MD)
        .child(head)
        .child(if wide {
            body.key(format!("{id}/lines")).scroll_x()
        } else {
            body
        })
}

/// A file's hunks: numbers in a gutter that stays, marks and colours, long lines scrolled sideways.
pub fn diff(t: &'static Theme, id: &str, path: &str, patch: &str, whole: bool) -> El {
    const FIRST: usize = 24;
    let lang = of_file(path);
    let total = patch.lines().count();
    let shown = if whole || total <= FIRST + 4 { total } else { FIRST };
    let (mut gutter, mut words) = (String::new(), String::new());
    let mut fills = Vec::new();
    let mut spans = Vec::new();
    let (mut old, mut new) = (1u32, 1u32);
    for (n, line) in patch.lines().take(shown).enumerate() {
        if n > 0 {
            gutter.push('\n');
            words.push('\n');
        }
        let from = words.len();
        if let Some(head) = line.strip_prefix("@@") {
            let start = |mark: char| {
                let at = head.split(mark).nth(1)?;
                at.split([',', ' ']).next()?.parse().ok()
            };
            (old, new) = (start('-').unwrap_or(old), start('+').unwrap_or(new));
            let after = head.split("@@").nth(1).unwrap_or("").trim();
            words.push_str(if after.is_empty() { "⋯" } else { after });
            spans.push(Span::new(from, words.len()).color(t.faint));
            continue;
        }
        let kind = line.as_bytes().first().copied().unwrap_or(b' ');
        let at = if kind == b'-' { old } else { new };
        gutter.push_str(&at.to_string());
        old += u32::from(kind != b'+');
        new += u32::from(kind != b'-');
        words.push_str(line.get(1..).unwrap_or(""));
        // An empty line still shows that it was added.
        if words.len() == from {
            words.push(' ');
        }
        let to = words.len();
        match kind {
            b'+' => fills.push(rune::LineFill::new(from, to).bg(t.diff_add)),
            b'-' => fills.push(rune::LineFill::new(from, to).bg(t.diff_del)),
            _ => {}
        }
    }
    spans.extend(paint(t, if lang.is_empty() { "code" } else { lang }, &words));
    let numbers = text(gutter)
        .font(style().features("'tnum' 1"))
        .color(t.faint)
        .align(rune::Align::End)
        .wrap()
        .w(44.0)
        .pr(12.0)
        .a11y_hidden();
    let words = rich(words, spans)
        .font(style())
        .color(t.text)
        .nowrap()
        .line_fills(fills)
        .selectable(true)
        .selection_color(t.accent.alpha(0.28))
        .copy_breaks(1, 1)
        .min_w_frac(1.0)
        .pr(12.0);
    let lines = row().w_full().py(4.0).child(numbers).child(
        row()
            .key(format!("{id}/lines"))
            .grow(1.0)
            .min_w(0.0)
            .scroll_x()
            .child(words),
    );
    let more = (shown < total).then(|| {
        row()
            .key(format!("{id}/all"))
            .w_full()
            .h(32.0)
            .center()
            .border_sides([1.0, 0.0, 0.0, 0.0], t.hairline)
            .hover(t.hover)
            .role("button")
            .focusable(true)
            .label(format!("Show all {total} lines of {path}"))
            .on_press(flips(format!("{id}/all")))
            .child(
                text(format!("Show all {total} lines"))
                    .font(theme::xs())
                    .color(t.quiet),
            )
    });
    col().w_full().child(lines).children(more)
}

/// A file's name over its lines; a press folds them.
pub fn file_head(t: &'static Theme, id: &str, path: &str, added: u32, removed: u32, open: bool) -> El {
    let count = |n: u32, mark: &str, color: Color| {
        (n > 0).then(|| {
            text(format!("{mark}{n}"))
                .font(theme::xs().features("'tnum' 1"))
                .color(color)
                .nowrap()
        })
    };
    row()
        .key(format!("{id}/shut"))
        .w_full()
        .h(36.0)
        .px(12.0)
        .gap(8.0)
        .items_center()
        .hover(t.hover)
        .role("button")
        .focusable(true)
        .expanded(open)
        .label(format!("{path}, {added} added, {removed} removed"))
        .on_press(flips(format!("{id}/shut")))
        .child(icon(
            if open { &icons::CHEVRON_DOWN } else { &icons::CHEVRON_RIGHT },
            14.0,
            t.quiet,
        ))
        .child(
            text(path.to_string())
                .font(TextStyle::new(13.0, 400.0).lh(18.0).mono())
                .color(t.text)
                .truncate()
                .grow(1.0)
                .min_w(0.0),
        )
        .children(count(added, "+", t.success))
        .children(count(removed, "−", t.danger))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colours_follow_the_words_and_never_split_a_letter() {
        let t = theme::named(false);
        let said = |lang, code: &str| {
            let spans = paint(t, lang, code);
            let of = |s: &Span| code[s.start as usize..s.end as usize].to_string();
            spans.iter().map(of).collect::<Vec<_>>()
        };
        assert_eq!(
            said("rust", "fn a<'x>(s: &'x str) { b(\"é\\\"\", 12) } // 完了"),
            ["fn", "b", "\"é\\\"\"", "12", "// 完了"]
        );
        assert_eq!(said("ts", "order.at"), Vec::<String>::new());
        assert_eq!(said("sql", "SELECT at"), ["SELECT"]);
        assert_eq!(said("text", "if this then that"), Vec::<String>::new());
        assert_eq!(said("ts", "\"open \\"), ["\"open \\"]);
    }
}
