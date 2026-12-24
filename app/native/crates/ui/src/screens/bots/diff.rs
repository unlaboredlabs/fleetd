//! How two texts of one prompt differ: by line, as a prompt has a line for each paragraph, then by word within a
//! paragraph that was changed rather than put in or taken out.

use std::collections::BTreeSet;

use rune::{Cx, DecorationLine, El, Span, TextDecoration, col, rich, row, text};

use super::words::count;
use crate::State as App;
use crate::theme::{self, QUICK, radius};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Op {
    Same,
    Add,
    Del,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Line {
    pub op: Op,
    pub text: String,
    /// Which bytes of it are not in the line it took the place of, or that took its place.
    pub marks: Vec<(usize, usize)>,
}

/// What two texts have in common is found in a table of this many cells at most. Past it they share nothing.
const LINES: usize = 4_000_000;
const WORDS: usize = 250_000;
/// Two paragraphs that share less than this of their characters are not one that was edited.
const ALIKE: f64 = 0.4;

/// The steps from `a` to `b`, a removal before what takes its place. None when that is too much work.
fn steps(a: &[&str], b: &[&str], most: usize) -> Option<Vec<Op>> {
    let head = a.iter().zip(b).take_while(|(a, b)| a == b).count();
    let tail = a[head..].iter().rev().zip(b[head..].iter().rev()).take_while(|(a, b)| a == b).count();
    let (x, y) = (&a[head..a.len() - tail], &b[head..b.len() - tail]);
    if x.len().saturating_mul(y.len()) > most {
        return None;
    }
    let wide = y.len() + 1;
    // How long the longest run in common is from each pair on.
    let mut left = vec![0u32; (x.len() + 1) * wide];
    for i in (0..x.len()).rev() {
        for j in (0..y.len()).rev() {
            let at = i * wide + j;
            left[at] = if x[i] == y[j] { left[at + wide + 1] + 1 } else { left[at + wide].max(left[at + 1]) };
        }
    }
    let mut out = vec![Op::Same; head];
    let (mut i, mut j) = (0, 0);
    while i < x.len() && j < y.len() {
        let at = i * wide + j;
        if x[i] == y[j] {
            out.push(Op::Same);
            i += 1;
            j += 1;
        } else if left[at + wide] >= left[at + 1] {
            out.push(Op::Del);
            i += 1;
        } else {
            out.push(Op::Add);
            j += 1;
        }
    }
    out.extend(std::iter::repeat_n(Op::Del, x.len() - i));
    out.extend(std::iter::repeat_n(Op::Add, y.len() - j));
    out.extend(std::iter::repeat_n(Op::Same, tail));
    Some(out)
}

/// Words, and the space between them.
fn tokens(line: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut from = 0;
    let mut space = None;
    for (at, c) in line.char_indices() {
        let is = c.is_whitespace();
        if space.is_some_and(|was| was != is) {
            out.push(&line[from..at]);
            from = at;
        }
        space = Some(is);
    }
    if from < line.len() {
        out.push(&line[from..]);
    }
    out
}

type Marks = Vec<(usize, usize)>;

/// The bytes only `a` has, and only `b`. None when the two are not one paragraph, edited.
fn within(a: &str, b: &str) -> Option<(Marks, Marks)> {
    if a.trim().is_empty() || b.trim().is_empty() {
        return None;
    }
    let (x, y) = (tokens(a), tokens(b));
    let steps = steps(&x, &y, WORDS)?;
    let mark = |all: &mut Marks, from: usize, to: usize| match all.last_mut() {
        Some(last) if last.1 == from => last.1 = to,
        _ => all.push((from, to)),
    };
    let (mut gone, mut new) = (Marks::new(), Marks::new());
    let (mut x, mut y) = (x.into_iter(), y.into_iter());
    let (mut i, mut j) = (0, 0);
    let mut same = 0;
    for step in steps {
        let (from, to) = (i, j);
        if step != Op::Add {
            i += x.next().map_or(0, str::len);
        }
        if step != Op::Del {
            j += y.next().map_or(0, str::len);
        }
        match step {
            Op::Same => same += a[from..i].chars().count(),
            Op::Del => mark(&mut gone, from, i),
            Op::Add => mark(&mut new, to, j),
        }
    }
    (same as f64 >= ALIKE * a.chars().count() as f64).then_some((gone, new))
}

fn lines(it: &str) -> Vec<&str> {
    if it.is_empty() { Vec::new() } else { it.strip_suffix('\n').unwrap_or(it).split('\n').collect() }
}

/// The lines of `a` as they became `b`. Those taken out stand before those put in, each with the one it is paired with.
pub fn diff(a: &str, b: &str) -> Vec<Line> {
    let (a, b) = (lines(a), lines(b));
    let steps = steps(&a, &b, LINES).unwrap_or_else(|| {
        let (gone, new) = (std::iter::repeat_n(Op::Del, a.len()), std::iter::repeat_n(Op::Add, b.len()));
        gone.chain(new).collect()
    });
    let line = |op, text: &str| Line { op, text: text.into(), marks: Vec::new() };
    let (mut a, mut b) = (a.into_iter(), b.into_iter());
    let mut out = Vec::new();
    for run in steps.chunk_by(|x, y| (*x == Op::Same) == (*y == Op::Same)) {
        if run[0] == Op::Same {
            b.by_ref().take(run.len()).for_each(drop);
            out.extend(a.by_ref().take(run.len()).map(|text| line(Op::Same, text)));
            continue;
        }
        let taken = run.iter().filter(|op| **op == Op::Del).count();
        let mut gone: Vec<Line> = a.by_ref().take(taken).map(|text| line(Op::Del, text)).collect();
        let mut new: Vec<Line> = b.by_ref().take(run.len() - taken).map(|text| line(Op::Add, text)).collect();
        for (x, y) in gone.iter_mut().zip(&mut new) {
            if let Some((marks, others)) = within(&x.text, &y.text) {
                (x.marks, y.marks) = (marks, others);
            }
        }
        out.extend(gone);
        out.extend(new);
    }
    out
}

/// A stretch of a diff: shown, or folded away because nothing near it changed.
#[derive(Debug, PartialEq)]
enum Part {
    Shown(usize),
    Fold(usize, usize),
}

/// How many lines around a change stay.
const NEAR: usize = 1;
/// Fewer than this aren't worth a fold.
const FOLD: usize = 3;

fn parts(all: &[Line], open: impl Fn(usize) -> bool) -> Vec<Part> {
    let near = |at: usize| {
        let around = &all[at.saturating_sub(NEAR)..(at + NEAR + 1).min(all.len())];
        around.iter().any(|l| l.op != Op::Same)
    };
    let mut out = Vec::new();
    let mut at = 0;
    while at < all.len() {
        let end = (at..all.len()).find(|i| near(*i)).unwrap_or(all.len());
        if end - at >= FOLD && !open(at) {
            out.push(Part::Fold(at, end));
        } else {
            out.extend((at..end).map(Part::Shown));
        }
        if end < all.len() {
            out.push(Part::Shown(end));
        }
        at = end + 1;
    }
    out
}

/// A diff with its name; `key` names it among the folds that are open.
pub fn block(
    cx: &Cx<App>,
    key: &'static str,
    label: &str,
    all: &[Line],
    open: &BTreeSet<(&'static str, usize)>,
    unfold: impl Fn(&mut App, (&'static str, usize)) + Clone + 'static,
) -> El {
    let t = theme::of(cx);
    let parts = parts(all, |at| open.contains(&(key, at)));
    let last = parts.len().saturating_sub(1);
    let rows = parts.into_iter().enumerate().map(|(nth, part)| match part {
        Part::Shown(at) => shown(cx, &all[at]),
        Part::Fold(from, to) => {
            let words = format!("{}: show", count((to - from) as u64, "unchanged line"));
            let unfold = unfold.clone();
            let edge = |on: bool| if on { 1.0 } else { 0.0 };
            row()
                .key(format!("{key}.fold.{from}"))
                .w_full()
                .items_center()
                .pl(20.0)
                .pr(8.0)
                .py(4.0)
                .fill(t.sidebar)
                .border_sides([edge(nth > 0), 0.0, edge(nth < last), 0.0], t.hairline)
                .role("button")
                .label(words.clone())
                .focusable(true)
                .focus_ring(2.0, -2.0, t.focus)
                .hover_group()
                .hover_motion(QUICK, QUICK)
                .child(text(words).font(theme::xs()).color(t.quiet).group_color(t.text))
                .on_press(move |s: &mut App| unfold(s, (key, from)))
        }
    });
    let rows: Vec<El> = rows.collect();
    col()
        .key(key)
        .w_full()
        .radius(radius::MD)
        .border(1.0, t.hairline)
        .clip_rounded(radius::MD)
        .role("group")
        .label(label.to_string())
        .children(rows)
}

fn shown(cx: &Cx<App>, line: &Line) -> El {
    let t = theme::of(cx);
    let (sign, said, fill, mark) = match line.op {
        Op::Add => ("+", "Added: ", Some(t.diff_add), t.success.alpha(0.22)),
        Op::Del => ("−", "Removed: ", Some(t.diff_del), t.danger.alpha(0.22)),
        Op::Same => ("", "", None, t.quiet),
    };
    let marks = line.marks.iter().map(|(from, to)| Span::new(*from, *to).bg(mark, 0.0)).collect::<Vec<_>>();
    let words = rich(line.text.clone(), marks).font(theme::md()).span_radius(radius::XS);
    let gone = line.marks.iter().filter(|_| line.op == Op::Del);
    let gone = gone.map(|(from, to)| TextDecoration::new(*from..*to, DecorationLine::Strikethrough).color(t.danger.alpha(0.6)));
    let words = words.text_decorations(gone.collect::<Vec<_>>());
    let words = words.color(if line.op == Op::Same { t.quiet } else { t.text }).wrap().selectable(true);
    let sign = text(sign).font(theme::md()).color(t.quiet).w(20.0).align(rune::Align::Center).a11y_hidden();
    let out = row().w_full().items_start().py(2.0).pr(8.0).role("listitem").label(format!("{said}{}", line.text));
    let out = if let Some(fill) = fill { out.fill(fill) } else { out };
    out.child(sign).child(col().grow(1.0).min_w(0.0).min_h(20.0).child(words.w_full()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signs(all: &[Line]) -> String {
        let one = |l: &Line| match l.op {
            Op::Same => ' ',
            Op::Add => '+',
            Op::Del => '-',
        };
        all.iter().map(one).collect()
    }

    fn marked(line: &Line) -> Vec<&str> {
        line.marks.iter().map(|(from, to)| &line.text[*from..*to]).collect()
    }

    #[test]
    fn a_changed_paragraph_has_only_its_words_marked() {
        let out = diff("Keep it.\nAsk before a big change.\nEnd.\n", "Keep it.\nAsk the lead before a small change.\nEnd.");
        assert_eq!(signs(&out), " -+ ");
        assert_eq!(marked(&out[1]), ["big"]);
        assert_eq!(marked(&out[2]), ["the lead ", "small"]);
    }

    #[test]
    fn paragraphs_with_little_in_common_are_one_out_and_one_in() {
        let out = diff("Ship on Fridays, after lunch.", "Tests come first in every repository.");
        assert_eq!(signs(&out), "-+");
        assert!(out.iter().all(|l| l.marks.is_empty()));
    }

    #[test]
    fn empty_texts_and_letters_of_more_than_a_byte() {
        assert!(diff("", "").is_empty());
        assert_eq!(signs(&diff("", "a\n\nb")), "+++");
        let out = diff("Größe – klein äh", "Größe – groß äh");
        assert_eq!((marked(&out[0]), marked(&out[1])), (vec!["klein"], vec!["groß"]));
    }

    #[test]
    fn too_much_to_compare_is_all_out_and_all_in() {
        let many = |word: &str| (0..2100).map(|n| format!("{word}{n}\n")).collect::<String>();
        let out = diff(&many("a"), &many("b"));
        assert_eq!(out.len(), 4200);
        assert!(out.iter().all(|l| l.op != Op::Same));
    }

    #[test]
    fn what_is_far_from_a_change_folds_until_it_is_opened() {
        let out = diff("a\nb\nc\nd\ne\nf", "a\nb\nc\nd\ne\nF");
        assert_eq!(signs(&out), "     -+");
        let shown = |r: std::ops::Range<usize>| r.map(Part::Shown);
        assert_eq!(parts(&out, |_| false), std::iter::once(Part::Fold(0, 4)).chain(shown(4..7)).collect::<Vec<_>>());
        assert_eq!(parts(&out, |at| at == 0), shown(0..7).collect::<Vec<_>>());
        let few = diff("a\nb\nc", "a\nb\nC");
        assert_eq!(parts(&few, |_| false), shown(0..4).collect::<Vec<_>>());
    }
}
