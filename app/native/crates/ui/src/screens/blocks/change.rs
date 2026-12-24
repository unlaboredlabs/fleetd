//! The files of a change in a message, as a pull request's own changes: numbers, marks and colours.

use link::blocks::DiffFile;
use link::calls::pulls::{Kind, Page};
use rune::{El, Tx, col, el, row, text};

use super::code::{flips, of_file};
use crate::State;
use crate::icons::{self, icon};
use crate::kit::{Button, Kind as As};
use crate::screens::chat::Look;
use crate::screens::pulls::{self, words};
use crate::theme::{self, Theme, radius};

/// Lines a file shows at first, and how few more go with them rather than behind a button.
const FIRST: usize = 24;
const FEW: usize = 4;

pub(super) fn files(s: &State, id: &str, files: &[DiffFile], l: &Look) -> El {
    let (t, flipped) = (l.t, s.screens.chat.flips());
    let each = files.iter().enumerate().map(|(i, f)| {
        let id = format!("{id}.{i}");
        let open = !flipped.contains(&format!("{id}/shut"));
        let whole = flipped.contains(&format!("{id}/all"));
        let page = read(&f.patch);
        let lines = open.then(|| lines(t, &id, &f.path, &page, whole, l.still));
        col().w_full().child(head(t, &id, f, &page, open)).children(lines)
    });
    let all = col().w_full().radius(radius::CARD).clip_rounded(radius::CARD).children(each);
    // Over what it holds: the files' grounds go to its edge.
    let edge = el().absolute(0.0, 0.0).w_full().h_full().radius(radius::CARD).border(1.0, t.hairline).inert();
    el().w_full().child(all).child(edge)
}

/// One file's lines alone, for a page that says itself which file it is and where its edge goes.
pub fn alone(t: &'static Theme, id: &str, path: &str, patch: &str, whole: bool, still: bool) -> El {
    lines(t, id, path, &read(patch), whole, still)
}

/// Each run's "@@ -a,b +c,d @@ context", then its lines numbered on both sides.
fn read(patch: &str) -> Page {
    let (mut page, mut old, mut new) = (Page::default(), 0, 0);
    for line in patch.lines() {
        if let Some((was, is, around)) = run(line) {
            (old, new) = (was, is);
            page.push(Kind::Hunk, old, new, around, false);
            continue;
        }
        let (kind, words) = match line.as_bytes().first() {
            Some(b'+') => (Kind::Added, &line[1..]),
            Some(b'-') => (Kind::Removed, &line[1..]),
            // "\ No newline at end of file"
            None | Some(b'\\') => continue,
            _ => (Kind::Same, line.strip_prefix(' ').unwrap_or(line)),
        };
        let was = if kind == Kind::Added { 0 } else { old };
        let is = if kind == Kind::Removed { 0 } else { new };
        page.push(kind, was, is, words, false);
        old += u32::from(kind != Kind::Added);
        new += u32::from(kind != Kind::Removed);
    }
    page
}

fn run(line: &str) -> Option<(u32, u32, &str)> {
    let (at, around) = line.strip_prefix("@@ -")?.split_once(" @@")?;
    let (old, new) = at.split_once(" +")?;
    let first = |n: &str| n.split(',').next()?.parse().ok();
    Some((first(old)?, first(new)?, around))
}

/// A file's name, whether it is new, and how much changed; a press folds its lines.
fn head(t: &'static Theme, id: &str, f: &DiffFile, page: &Page, open: bool) -> El {
    let fresh = page.lines.iter().any(|l| l.kind == Kind::Hunk && l.old == 0)
        && page.lines.iter().all(|l| matches!(l.kind, Kind::Hunk | Kind::Added));
    let arrow = if open { &icons::CHEVRON_DOWN } else { &icons::CHEVRON_RIGHT };
    let count = |says: String, color| {
        text(says).font(theme::xs().features("'tnum' 1")).color(color).nowrap()
    };
    let path = text(f.path.clone()).font(theme::sm().mono()).color(t.text).truncate();
    let fold = format!("{id}/shut");
    row()
        .key(fold.clone())
        .w_full()
        .min_h(32.0)
        .items_center()
        .gap(8.0)
        .py(5.0)
        .px(12.0)
        .fill(t.inset)
        .border_sides([1.0, 0.0, if open { 1.0 } else { 0.0 }, 0.0], t.hairline)
        .role("button")
        .focusable(true)
        .expanded(open)
        .label(format!("{}, {} added, {} removed", f.path, f.added, f.removed))
        .on_press(flips(fold))
        .child(icon(arrow, 14.0, t.quiet))
        .child(path.min_w(0.0).shrink())
        .child(
            text(if fresh { "added" } else { "" })
                .font(theme::xs())
                .color(t.quiet)
                .grow(1.0),
        )
        .child(count(format!("+{}", words::stat(f.added)), t.success))
        .child(count(format!("−{}", words::stat(f.removed)), t.danger))
}

fn lines(t: &'static Theme, id: &str, path: &str, page: &Page, whole: bool, still: bool) -> El {
    let total = page.lines.len();
    let shown = if whole || total <= FIRST + FEW { total } else { FIRST };
    let mut spans = pulls::colours(t, of_file(path), page);
    let line = |i: usize| {
        let l = &page.lines[i];
        match l.kind {
            Kind::Hunk => pulls::hunk_line(t, l.old, l.new, page.words(i)),
            _ => {
                let spans = std::mem::take(&mut spans[i]);
                pulls::code_line(t, l.kind, [l.old, l.new], page.words(i).to_string(), spans)
            }
        }
    };
    let lines = col().w_full().children((0..shown).map(line));
    let more = (shown < total).then(|| {
        let key = format!("{id}/all");
        let press = move |s: &mut State, tx: &mut Tx| flips(key.clone())(s, tx);
        let says = format!("Show all {total} lines");
        let more = Button::new(t, still, format!("{id}/all"), says, As::Quiet, press);
        row().w_full().py(4.0).px(8.0).child(more.build())
    });
    // Beside the lines, not among them: they grow when it goes.
    col().w_full().child(lines).children(more)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_patch_is_numbered_on_both_sides() {
        let page = read(
            "@@ -12,2 +12,3 @@ fn main() {\n one\n-two\n+2\n+\n\\ No newline at end of file\n@@ -40 +41 @@\n-end\n",
        );
        let all: Vec<_> = page.lines.iter().map(|l| (l.kind, l.old, l.new)).collect();
        assert_eq!(
            all,
            [
                (Kind::Hunk, 12, 12),
                (Kind::Same, 12, 12),
                (Kind::Removed, 13, 0),
                (Kind::Added, 0, 13),
                (Kind::Added, 0, 14),
                (Kind::Hunk, 40, 41),
                (Kind::Removed, 40, 0),
            ]
        );
        assert_eq!(page.words(0).trim(), "fn main() {");
        assert_eq!((page.words(1), page.words(3), page.words(4)), ("one", "2", ""));
    }
}
