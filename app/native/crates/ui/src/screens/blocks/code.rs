//! Code in a message or a report, and the lines of a change.

use rune::{Color, El, PointerPress, Span, TextStyle, Tx, col, rich, row, text};

pub use super::paint::paint;
use crate::State;
use crate::icons::{self, icon};
use crate::kit::{Menu, item};
use crate::screens::chat::bubble::plain_icon;
use crate::screens::chat::prose::Ink;
use crate::theme::{self, Theme, radius};

pub fn style() -> TextStyle {
    TextStyle::new(13.0, 400.0).lh(20.0).mono()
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

/// How code stands in its block: its letters, the room beside it, and over and under it.
const CHAT: (f32, f32, f32) = (20.0, 13.0, 9.0);
const REPORT: (f32, f32, f32) = (18.0, 12.0, 8.0);

/// Code between its language and its two buttons: lines wrapped or scrolled sideways, and the whole of it copied.
pub fn block(ink: Ink, id: &str, lang: &str, code: &str) -> El {
    let t = ink.t;
    let (line, side, room) = if ink.report { REPORT } else { CHAT };
    let (nowrap, copied) = (format!("{id}/nowrap"), format!("{id}/copied"));
    let wide = ink.flips.contains(&nowrap);
    let done = ink.flips.contains(&copied);
    let copies = |copied: &str| {
        let (whole, copied) = (code.to_string(), copied.to_string());
        move |s: &mut State, tx: &mut Tx| {
            tx.copy(whole.clone());
            s.screens.chat.copied(&copied, tx);
        }
    };
    let (glyph, says) = if done { (&icons::CHECK, "Copied") } else { (&icons::COPY, "Copy code") };
    let copy = plain_icon(t, &copied, glyph, says).on_press(copies(&copied));
    let wrap = plain_icon(t, &nowrap, &icons::WRAP_TEXT, if wide { "Wrap long lines" } else { "Don't wrap lines" });
    let lang = if lang.is_empty() { "text" } else { lang };
    let title = text(lang.to_string()).font(theme::xs()).color(ink.quiet).truncate().min_w(0.0).grow(1.0);
    let head = row()
        .w_full()
        .items_center()
        .gap(8.0)
        .pt(2.0)
        .pl(12.0)
        .pr(4.0)
        .child(title)
        .child(wrap.on_press(flips(nowrap.clone())))
        .child(copy);
    // On my own colour the words' own is the only one that reads.
    let spans = if ink.mine { Vec::new() } else { paint(t, lang, code) };
    let words = rich(code.to_string(), spans)
        .font(style().lh(line))
        .color(ink.text)
        .selectable(true)
        .selection_color(ink.select)
        .copy_breaks(1, 1);
    let body = row().w_full().px(side).py(room);
    let body = if wide {
        body.child(words.nowrap()).key(format!("{id}/lines")).scroll_x()
    } else {
        body.child(words.wrap_anywhere().grow(1.0).min_w(0.0))
    };
    let menu = std::rc::Rc::new(copies(&copied));
    col()
        .w_full()
        .radius(radius::MD)
        .fill(if ink.mine { ink.code } else { t.inset })
        .border(1.0, ink.hair)
        .clip_rounded(radius::MD)
        .on_secondary_press(move |s: &mut State, at: PointerPress, _: &mut Tx| {
            let copy = menu.clone();
            let items = move |_: &State| {
                let copy = copy.clone();
                vec![item("Copy code", move |s, tx| copy(s, tx)).icon(&icons::COPY).into()]
            };
            s.menu = Some(Menu::at(at, "Code", items));
        })
        .child(head)
        .child(body)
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
