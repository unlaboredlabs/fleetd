//! Markdown as the chat sets it: each block an element of its own, kept as long as its words are the same.

use link::calls::plan::feed::pull_of;
use link::calls::plan::refs;
use link::model::Named;
use rune::{El, GridTrack, Link, LinkPaint, PillStyle, PointerPress, Span, TextStyle, Tx, col, el, memo, rich, row, text};

use std::borrow::Cow;
use std::collections::BTreeSet;
use std::ops::Range;

use super::{code, names};
use super::markdown::{Block, Item, Mark, Words};
use crate::State;
use crate::icons::{self, icon};
use crate::kit::AIR;
use crate::kit::menu::{self, Menu, item};
use crate::screens::{self, Place};
use crate::theme::{self, Theme, Weight, radius};

/// What the words stand on: a bubble of mine has its own colours.
#[derive(Clone, Copy)]
pub struct Ink<'a> {
    pub t: &'static Theme,
    /// On my own bubble.
    pub mine: bool,
    /// What presses in messages flipped.
    pub flips: &'a BTreeSet<String>,
    pub text: rune::Color,
    pub quiet: rune::Color,
    pub link: rune::Color,
    pub code: rune::Color,
    pub hair: rune::Color,
    pub select: rune::Color,
    /// How far a list's words stand in, and the room between two of its items.
    pub list: [f32; 2],
    /// In a report, whose code stands a little closer.
    pub report: bool,
}

impl<'a> Ink<'a> {
    pub fn page(t: &'static Theme, flips: &'a BTreeSet<String>) -> Ink<'a> {
        Ink {
            t,
            mine: false,
            flips,
            text: t.text,
            quiet: t.quiet,
            link: t.link,
            code: t.selected,
            hair: t.hairline,
            select: t.focus.alpha(0.24),
            list: [22.0, 4.0],
            report: false,
        }
    }

    pub fn mine(t: &'static Theme, flips: &'a BTreeSet<String>) -> Ink<'a> {
        let on = t.on_accent_deep;
        Ink {
            t,
            mine: true,
            flips,
            text: on,
            quiet: on.alpha(0.82),
            link: on,
            code: rune::Color::BLACK.alpha(0.16),
            hair: on.alpha(0.35),
            select: on.alpha(0.3),
            list: [22.0, 4.0],
            report: false,
        }
    }
}

/// Blocks one under the other. `id` names them for the memo within their message.
pub fn blocks(ink: Ink, id: &str, blocks: &[Block], style: TextStyle) -> El {
    let mut out = col().w_full().min_w(0.0).gap(10.0);
    for (i, block) in blocks.iter().enumerate() {
        let id = format!("{id}{i}");
        let drawn = memo(id.clone(), (block, ink.t.dark, super::flipped(ink.flips, &id)), || one(ink, &id, block, style));
        // A heading stands off what is before it.
        let lead = i > 0 && matches!(block, Block::Head(_));
        out = out.child(if lead { drawn.mt(6.0) } else { drawn });
    }
    out
}

/// The buttons in what [`blocks`] draws under the same `id`, in order.
pub fn actions(id: &str, blocks: &[Block], out: &mut Vec<String>) {
    for (i, block) in blocks.iter().enumerate() {
        let id = format!("{id}{i}");
        match block {
            Block::Code { .. } => out.extend(["nowrap", "copied"].map(|b| format!("{id}/{b}"))),
            Block::List { items, .. } => {
                for (i, item) in items.iter().enumerate() {
                    actions(&format!("{id}.{i}."), &item.blocks, out);
                }
            }
            Block::Quote(inner) => actions(&format!("{id}q"), inner, out),
            _ => {}
        }
    }
}

pub fn one(ink: Ink, id: &str, block: &Block, style: TextStyle) -> El {
    match block {
        Block::Para(w) => words(ink, w, style),
        Block::Head(w) => words(ink, w, style.strong()).role("heading"),
        Block::Code { lang, code } => code::block(ink, id, lang, code),
        Block::List { from, items } => {
            let mut list = col().w_full().gap(ink.list[1]).role("list");
            for (i, item) in items.iter().enumerate() {
                let number = from.map(|n| n + i as u64);
                list = list.child(entry(ink, &format!("{id}.{i}."), item, number, style));
            }
            list
        }
        Block::Quote(inner) => {
            let ink = Ink {
                text: ink.quiet,
                ..ink
            };
            row()
                .w_full()
                .border_sides([0.0, 0.0, 0.0, 2.0], ink.hair)
                .pl(12.0)
                .child(blocks(ink, &format!("{id}q"), inner, style))
        }
        Block::Table { head, rows, right } => table(ink, id, head, rows, right, style),
        Block::Rule => el().w_full().h(1.0).fill(ink.hair),
    }
}

fn entry(ink: Ink, id: &str, item: &Item, number: Option<u64>, style: TextStyle) -> El {
    let line = style.line_height;
    let (mark, copy) = match (item.check, number) {
        (Some(done), _) => {
            let (glyph, color) = if done {
                (&icons::CHECK, ink.t.success)
            } else {
                (&icons::CIRCLE, ink.quiet)
            };
            let mark = row()
                .h(line)
                .items_center()
                .child(icon(glyph, 14.0, color))
                .label(if done { "Done" } else { "To do" });
            (mark, if done { "[x] " } else { "[ ] " }.to_string())
        }
        (None, Some(n)) => {
            let mark = row().w(ink.list[0] - 5.0).justify_end().child(
                text(format!("{n}."))
                    .font(style.features("'tnum' 1"))
                    .color(ink.quiet)
                    .nowrap(),
            );
            (mark, format!("{n}. "))
        }
        (None, None) => {
            let dot = el().size(5.0, 5.0).radius(radius::PILL).fill(ink.quiet);
            let mark = row().h(line).w(ink.list[0] - 8.0).items_center().justify_end().child(dot);
            (mark, "• ".into())
        }
    };
    let mut body = col().grow(1.0).min_w(0.0).gap(ink.list[1]);
    for (i, block) in item.blocks.iter().enumerate() {
        let drawn = match block {
            Block::Para(w) if i == 0 => words(ink, w, style).copy_prefix(copy.clone()),
            block => one(ink, &format!("{id}{i}"), block, style),
        };
        body = body.child(drawn);
    }
    row()
        .w_full()
        .items_start()
        .role("listitem")
        .child(row().w(ink.list[0]).child(mark.a11y_hidden()))
        .child(body)
}

/// Words with a hair of space at both ends of each run of code, where its ground goes, and where those spaces are.
fn aired(w: &Words) -> (Cow<'_, Words>, Vec<usize>) {
    let mut cuts = Vec::new();
    for (r, _) in w.marks.iter().filter(|(_, m)| *m == Mark::Code) {
        let line = |c: Option<char>| c.is_none_or(|c| c == '\n');
        if !line(w.text[..r.start].chars().next_back()) {
            cuts.push(r.start);
        }
        if !line(w.text[r.end..].chars().next()) {
            cuts.push(r.end);
        }
    }
    if cuts.is_empty() {
        return (Cow::Borrowed(w), cuts);
    }
    let mut text = String::with_capacity(w.text.len() + cuts.len() * AIR.len());
    let mut from = 0;
    let mut spaces = Vec::with_capacity(cuts.len());
    for at in &cuts {
        text.push_str(&w.text[from..*at]);
        spaces.push(text.len());
        text.push_str(AIR);
        from = *at;
    }
    text.push_str(&w.text[from..]);
    // A start moves past the space put before it, an end stays before the one put after it.
    let start = |i: usize| i + AIR.len() * cuts.partition_point(|c| *c <= i);
    let end = |i: usize| i + AIR.len() * cuts.partition_point(|c| *c < i);
    let moved = |r: &Range<usize>| start(r.start)..end(r.end);
    let out = Words {
        text,
        marks: w.marks.iter().map(|(r, m)| (moved(r), *m)).collect(),
        links: w.links.iter().map(|(r, to)| (moved(r), to.clone())).collect(),
    };
    (Cow::Owned(out), spaces)
}

/// Words with their marks and links, selectable together with those around them.
pub fn words(ink: Ink, w: &Words, style: TextStyle) -> El {
    let (w, spaces) = aired(w);
    let mut spans = Vec::with_capacity(w.marks.len() + w.links.len());
    let mut struck = Vec::new();
    let mut chips = Vec::new();
    for (r, mark) in &w.marks {
        let span = Span::new(r.start, r.end);
        match mark {
            Mark::Strong => spans.push(span.weight(600.0)),
            Mark::Italic => spans.push(span.italic()),
            Mark::Struck => struck.push((r.start, r.end, None)),
            Mark::Named => {
                spans.push(span.weight(500.0));
                chips.push((r.clone(), chip(ink, 0.09, 0.13)));
            }
            Mark::Me => {
                spans.push(span.weight(600.0));
                chips.push((r.clone(), chip(ink, 0.15, 0.24)));
            }
            Mark::Code => spans.push(span.mono().size(style.size * 0.87).bg(ink.code, 3.0)),
            // Its link draws it.
            Mark::Name | Mark::Word => {}
        }
    }
    let line = ink.link.alpha(0.4);
    let whose = |r: &Range<usize>, kind: Mark| w.marks.iter().any(|(m, k)| *k == kind && m == r);
    for (r, _) in w.links.iter().filter(|(r, _)| !whose(r, Mark::Named)) {
        // A title is long: unlike a pill it goes on in the next line.
        if whose(r, Mark::Name) {
            let span = Span::new(r.start, r.end).weight(500.0);
            spans.push(span.bg(ink.text.alpha(0.07), 2.0));
            continue;
        }
        if whose(r, Mark::Word) {
            continue;
        }
        let span = Span::new(r.start, r.end).color(ink.link).underline(line);
        // The last span over a word is the one drawn: a link that is all code says both.
        let code = w.marks.iter().any(|(m, k)| *k == Mark::Code && m == r);
        spans.push(if code { span.mono().size(style.size * 0.87).bg(ink.code, 3.0) } else { span });
    }
    let mut out = rich(w.text.clone(), spans)
        .font(style)
        .color(ink.text)
        .wrap()
        .dir_by_paragraph()
        .span_radius(radius::XS)
        .strikes(struck)
        .selectable(true)
        .selection_color(ink.select)
        .copy_breaks(1, 1)
        .min_w(0.0)
        .max_w_full()
        .pills(chips);
    for at in spaces {
        out = out.uncopied(at..at + AIR.len());
    }
    if !w.links.is_empty() {
        for (r, to) in &w.links {
            let link = Link::new(r.clone(), to.clone());
            out = out.link(if whose(r, Mark::Named) {
                link.hover(LinkPaint::new().bg(ink.text.alpha(0.06)))
            } else if whose(r, Mark::Name) || whose(r, Mark::Word) {
                link.hover(LinkPaint::new().bg(ink.text.alpha(0.13)))
            } else {
                link.hover(LinkPaint::new().underline(ink.link)).href(to.clone())
            });
        }
        out = out.on_link(follow).link_menu(false).on_link_secondary(
            |s: &mut State, to: &str, at: PointerPress, _: &mut Tx| {
                let to = to.to_string();
                s.menu = Some(Menu::at(at, "Link", move |_| link_menu(&to)));
            },
        );
    }
    out
}

/// Someone's name in a sentence.
fn chip(ink: Ink, fill: f32, ring: f32) -> PillStyle {
    PillStyle::new()
        .bg(ink.text.alpha(fill))
        .fg(ink.text)
        .ring(ink.text.alpha(ring), 1.0)
        .radius(radius::XS)
        .pad_x(4.0)
        .margin_x(0.0)
}

/// Where a link leads: a pull request, a report, an agent and an order open in the app, anything else in the browser.
fn follow(s: &mut State, to: &str, tx: &mut Tx) {
    if let Some(Named::Bot(bot)) = names::named(to) {
        tx.instant();
        return s.open_chat(bot, None);
    }
    if let Some(bot) = s.open.clone()
        && screens::plan::owned(s, to).is_some()
    {
        return match screens::plan::file(s, to).cloned() {
            Some(file) => screens::files::open_sent(s, &bot, &file, tx),
            None => screens::plan::show_decision(s, &bot, to, tx),
        };
    }
    let pull = match to.strip_prefix('#') {
        Some(number) => number.parse().ok().map(|n| (String::new(), n)),
        None => pull_of(to),
    };
    match (pull, s.open.clone()) {
        (Some((repo, number)), Some(bot)) => screens::go(s, Place::Pull(bot, repo, number), tx),
        _ if screens::files::follow(s, to, tx) || screens::panel::follow(s, to, tx) => {}
        _ => open(to, tx),
    }
}

fn link_menu(to: &str) -> Vec<menu::Item> {
    let (go, copy) = (to.to_string(), to.to_string());
    if let Some(refs::Part::Id(..)) = refs::split(to).first() {
        let open = item("Open", move |s, tx| follow(s, &go, tx)).into();
        return vec![open, item("Copy id", move |_, tx| tx.copy(copy.clone())).into()];
    }
    let mut out = vec![item("Open link", move |s, tx| follow(s, &go, tx)).into()];
    if to.contains("://") {
        out.push(item("Copy link", move |_, tx| tx.copy(copy.clone())).into());
    }
    out
}

/// Only what a browser or a mail program opens: a message can name any address.
pub fn open(to: &str, tx: &mut Tx) {
    let low = to.trim().to_ascii_lowercase();
    if ["https://", "http://", "mailto:"].iter().any(|p| low.starts_with(p)) {
        let _ = tx.open_url(to.trim());
    }
}

/// Every column as wide as its words, a long one wrapped; wider than the chat it scrolls by itself.
pub fn table(ink: Ink, id: &str, head: &[Words], rows: &[Vec<Words>], right: &[bool], style: TextStyle) -> El {
    let n = head.len();
    let tracks = vec![GridTrack::auto(); n];
    let mut grid = row().grid_columns(&tracks).min_w_frac(0.5).max_w_full().role("table");
    let empty = Words::default();
    let lines = std::iter::once((head, theme::xs().strong(), ink.quiet))
        .chain(rows.iter().map(|r| (&r[..], style, ink.text)));
    for (line, style, color) in lines {
        for c in 0..n {
            let number = right.get(c) == Some(&true);
            let style = if number { style.features("'tnum' 1") } else { style };
            let said = words(Ink { text: color, ..ink }, line.get(c).unwrap_or(&empty), style);
            let cell = row()
                .pt(4.0)
                .pb(5.0)
                .pr(12.0)
                .border_sides([0.0, 0.0, 1.0, 0.0], ink.hair);
            grid = grid.child(if number {
                cell.justify_end().child(said.nowrap())
            } else {
                cell.child(said)
            });
        }
    }
    row()
        .key(id.to_string())
        .w_full()
        .scroll_x()
        // As wide as the chat, or as its words need at least: what the table may fill, and how far it scrolls.
        .grid_columns(&[GridTrack::minmax(GridTrack::min_content(), GridTrack::fr(1.0))])
        .child(row().child(grid))
}
