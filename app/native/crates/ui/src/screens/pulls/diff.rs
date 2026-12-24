//! What a pull request changes: its files beside their lines, in one column or side by side. A file's head stays on
//! top while its lines go by; pages are read as they are scrolled to.

use std::rc::Rc;

use link::calls::pulls::{Ask, File, Kind, One, Pull, Read};
use link::model::Conn;
use rune::{
    Align, Color, Cx, El, GrowthSpec, ScrollSpec, Span, TextStyle, Tx, col, el, rich, row, text,
};

use super::Look;
use super::changes::{At, Changes, NONE, Open, Sheet, Want, head_key};
use super::words;
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, Button, Kind as Press};
use crate::screens::chat::code;
use crate::theme::{self, Theme};

/// The width of a letter of code.
const CH: f32 = 7.8;
const LINE: f32 = 18.0;
/// An indent past this goes with the words, which break where they can.
const DEEP: usize = 24;

/// Whose changes a list shows: all of a pull request's, or one file's by itself.
#[derive(Clone, Debug, PartialEq)]
pub struct Of {
    pull: Pull,
    path: Option<String>,
}

impl Of {
    pub fn all(pull: Pull) -> Self {
        Self { pull, path: None }
    }

    fn file(repo: &str, number: u64, path: &str) -> Option<Self> {
        let number = u32::try_from(number).ok()?;
        Some(Self {
            pull: Pull {
                repo: repo.into(),
                number,
            },
            path: Some(path.into()),
        })
    }

    fn of<'a>(&self, s: &'a App) -> Option<&'a Changes> {
        let kept = s.screens.pulls.kept(&self.pull)?;
        match &self.path {
            Some(path) => kept.alone.iter().find(|c| c.is_bare(path)),
            None => Some(&kept.changes),
        }
    }

    fn of_mut<'a>(&self, s: &'a mut App) -> Option<&'a mut Changes> {
        let mut all = s.screens.pulls.kept.iter_mut();
        let kept = &mut all.find(|k| k.0 == self.pull)?.1;
        match &self.path {
            Some(path) => kept.alone.iter_mut().find(|c| c.is_bare(path)),
            None => Some(&mut kept.changes),
        }
    }

    /// Reads what the rows on screen need and isn't here.
    pub fn ask(&self, s: &mut App) {
        let wants = self.of_mut(s).map(Changes::want).unwrap_or_default();
        self.send(s, wants);
    }

    pub fn send(&self, s: &App, wants: impl IntoIterator<Item = Want>) {
        for want in wants {
            let pull = self.pull.clone();
            let read = match want {
                Want::Files(from) => Read::Files(pull, from),
                Want::Lines(path, from) => Read::Diff(pull, path, from),
            };
            s.send(Ask::Read(read).into());
        }
    }

    fn retry(self: &Rc<Self>) -> impl Fn(&mut App, &mut Tx) + 'static {
        let of = self.clone();
        move |s, _| {
            let Some(c) = of.of_mut(s) else { return };
            c.again();
            if c.read {
                return of.ask(s);
            }
            let first = match &of.path {
                Some(path) => Want::Lines(path.clone(), 0),
                None => Want::Files(0),
            };
            of.send(s, [first]);
        }
    }
}

/// The Changes of the one on show, under its head.
pub fn view(s: &App, cx: &Cx<App>, pull: &Pull, one: Option<&One>, look: Look) -> El {
    let t = look.t;
    let of = Rc::new(Of::all(pull.clone()));
    let site = words::host(&pull.repo);
    let changes = of.of(s);
    let Some(c) = changes.filter(|c| c.read) else {
        return if changes.is_some_and(|c| c.failed) {
            let retry = kit::button(cx, "diff.retry", "Retry", Press::Secondary, of.retry());
            super::one::note(t, "Couldn’t load the changed files.".into(), Some(retry.build()))
        } else if matches!(s.conn, Conn::Live { .. }) {
            super::one::note(t, "Loading the changes…".into(), None).busy(true)
        } else {
            super::one::note(t, "The changes show once you’re connected.".into(), None)
        };
    };
    if c.total == 0 {
        let says = if one.is_some_and(|o| o.host_error.is_some()) {
            format!("The changed files aren’t known: {site} wasn’t reached.")
        } else {
            "No files changed.".into()
        };
        return super::one::note(t, says, None);
    }
    let side = s.screens.pulls.side;
    let swap = move |s: &mut App, tx: &mut Tx| {
        super::changes(s, true, !side);
        tx.instant();
    };
    let label = if side { "One column" } else { "Side by side" };
    let count = text(words::many(c.total, "file"))
        .font(theme::xs().features("'tnum' 1"))
        .color(t.quiet)
        .nowrap();
    let lines = one.and_then(|o| super::one::lines(t, o.added?, o.removed?));
    let dot = || text("·").font(theme::xs()).color(t.quiet);
    let bar = row()
        .w_full()
        .items_center()
        .gap(4.0)
        .py(4.0)
        .px(16.0)
        .pb(5.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], t.hairline)
        .child(count)
        .children(lines.map(|l| row().gap(4.0).child(dot()).child(l)))
        .child(el().grow(1.0))
        .child(kit::button(cx, "diff.side", label, Press::Quiet, swap).build());
    let at = format!("{}#{}", pull.repo, pull.number);
    let files = col()
        .key(format!("diff.files.{at}"))
        .w_frac(0.24)
        .min_w(180.0)
        .max_w(280.0)
        .h_full()
        .py(4.0)
        .border_sides([0.0, 1.0, 0.0, 0.0], t.hairline)
        .scroll(ScrollSpec::default())
        .role("navigation")
        .label("Changed files")
        .child(files(&of, c, look));
    let diff = col()
        .key(format!("diff.lines.{at}"))
        .grow(1.0)
        .flex_basis(0.0)
        .min_w(0.0)
        .h_full()
        .fill(t.bg)
        .scroll(ScrollSpec::default())
        .role("group")
        .label("Changes")
        .child(rows(&of, c, look));
    col().w_full().grow(1.0).min_h(0.0).child(bar).child(
        row()
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .child(files)
            .child(diff),
    )
}

fn files(of: &Rc<Of>, c: &Changes, look: Look) -> El {
    let (seen, build) = (of.clone(), of.clone());
    col()
        .key("diff.files")
        .w_full()
        .growth(GrowthSpec::default())
        .virtual_rows(
            c.files.len(),
            43.0,
            |_: &App, i| format!("diff.file.{i}").into(),
            move |s: &App, i| {
                let c = build.of(s);
                let open = c.and_then(|c| c.files.get(i));
                let current = s.screens.pulls.file == Some((build.pull.clone(), i));
                open.map_or_else(el, |o| file(&build, i, &o.file, current, look))
            },
        )
        .virtual_rows_version((c.version, look.t.dark))
        .role("list")
        .on_visible_rows(move |s: &mut App, range| {
            let Some(c) = seen.of_mut(s) else {
                return false;
            };
            if range.end >= c.files.len() {
                let want = c.want_files();
                seen.send(s, want);
            }
            false
        })
}

/// A file of the list; a press goes to its lines.
fn file(of: &Rc<Of>, i: usize, f: &File, current: bool, look: Look) -> El {
    let t = look.t;
    let (dir, name) = f.path.rsplit_once('/').unwrap_or(("", &f.path));
    let words = |says: &str, style, color| {
        text(says.to_string())
            .font(style)
            .color(color)
            .truncate()
            .w_full()
    };
    let of = of.clone();
    row()
        .w_full()
        .items_center()
        .gap(8.0)
        .py(4.0)
        .px(12.0)
        .fill(if current { t.selected } else { Color::TRANSPARENT })
        .hover(if current { t.selected } else { t.hover })
        .role("button")
        .focusable(true)
        .a11y_selected(current)
        .label(format!("{}, {} added, {} removed", f.path, f.added, f.removed))
        .help(f.path.clone())
        .on_press(move |s: &mut App, tx: &mut Tx| {
            s.screens.pulls.file = Some((of.pull.clone(), i));
            tx.scroll_key_to(head_key(i), 0.0);
        })
        .child(
            col()
                .grow(1.0)
                .flex_basis(0.0)
                .min_w(0.0)
                .child(words(name, theme::sm(), t.text))
                .children((!dir.is_empty()).then(|| words(dir, theme::xs(), t.quiet))),
        )
        .child(stat(t, f))
}

fn stat(t: &Theme, f: &File) -> El {
    let count = |says: String, color| {
        text(says)
            .font(theme::xs().features("'tnum' 1"))
            .color(color)
            .nowrap()
    };
    row()
        .gap(8.0)
        .child(count(format!("+{}", words::stat(f.added)), t.success))
        .child(count(format!("−{}", words::stat(f.removed)), t.danger))
}

/// The rows of a list of changes, for the scroll around them.
fn rows(of: &Rc<Of>, c: &Changes, look: Look) -> El {
    let (key, build, seen) = (of.clone(), of.clone(), of.clone());
    let heads: Vec<usize> = if of.path.is_none() {
        c.heads().collect()
    } else {
        Vec::new()
    };
    col()
        .key("diff.rows")
        .w_full()
        .growth(GrowthSpec::default())
        .virtual_rows_key_with(
            c.len(),
            LINE,
            move |s: &App, i, put| {
                if let Some(c) = key.of(s) {
                    c.key(i, put);
                }
            },
            move |s: &App, i| {
                let c = build.of(s).filter(|c| i < c.len());
                c.map_or_else(el, |c| one(&build, c.at(i), look))
            },
        )
        .virtual_rows_version((c.version, look.t.dark))
        .virtual_overscan(1.0, 0.5)
        .virtual_sticky_headers(heads)
        .selection_group(true)
        .on_visible_rows(move |s: &mut App, range| {
            if let Some(c) = seen.of_mut(s) {
                c.seen = range;
                seen.ask(s);
            }
            false
        })
}

fn one(of: &Rc<Of>, at: At, look: Look) -> El {
    let t = look.t;
    let note = |says: String| {
        row()
            .w_full()
            .items_center()
            .flex_wrap()
            .gap(8.0)
            .py(8.0)
            .px(12.0)
            .child(text(says).font(theme::sm()).color(t.quiet).wrap())
    };
    let site = words::host(&of.pull.repo);
    let again = |key: String| {
        Button::new(t, look.still, key, "Retry", Press::Quiet, of.retry()).build()
    };
    match at {
        At::Head(i, open) => head(of, i, open, t),
        At::Nothing(open) => note(match (open.file.lines, open.file.status.as_str()) {
            (None, _) => format!(
                "No diff to show here: a binary file, or one too large. Open it on {site} to see it."
            ),
            (_, "renamed") => "Renamed, with no other changes.".into(),
            _ => "No changed lines.".into(),
        }),
        At::Line(open, sheet, i) => line(t, site, open, sheet, i, of.path.is_some()),
        At::Pair(open, sheet, [left, right]) => {
            if left == right && sheet.page.lines[left as usize].kind == Kind::Hunk {
                return hunk(t, sheet, left as usize);
            }
            let half = |i: u16, old: bool| {
                let half = row().grow(1.0).flex_basis(0.0).min_w(0.0);
                if i == NONE {
                    return half.fill(t.hover);
                }
                let l = &sheet.page.lines[i as usize];
                let (words, spans) = coloured(t, site, open, sheet, i as usize);
                half.fill(ground(t, l.kind))
                    .child(number(t, if old { l.old } else { l.new }))
                    .child(mark(t, l.kind))
                    .child(code(t, words, spans))
            };
            row()
                .w_full()
                .min_h(LINE)
                .child(half(left, true).border_sides([0.0, 1.0, 0.0, 0.0], t.hairline))
                .child(half(right, false))
        }
        At::Pending => el().w_full().h(LINE).a11y_hidden(),
        At::Failed(open, from) => note("Couldn’t load these lines.".into())
            .role("alert")
            .child(again(format!("diff.again.{}.{from}", open.file.path))),
        At::More(_, true) => note("Couldn’t load more files.".into())
            .role("alert")
            .child(again("diff.again".into())),
        At::More(1, _) => note("Loading 1 more file…".into()).busy(true),
        At::More(n, _) => note(format!("Loading {n} more files…")).busy(true),
    }
}

/// A file's name, what happened to it and how much; a press folds its lines.
fn head(of: &Rc<Of>, i: usize, open: &Open, t: &'static Theme) -> El {
    let f = &open.file;
    let from = |did: &str| match &f.was {
        Some(was) => format!("{did} from {was}"),
        None => did.into(),
    };
    let what = match f.status.as_str() {
        "added" => "added".into(),
        "removed" => "deleted".into(),
        "renamed" => from("renamed"),
        "copied" => from("copied"),
        _ => String::new(),
    };
    let (of, path) = (of.clone(), f.path.clone());
    let fold = move |s: &mut App, tx: &mut Tx| {
        if let Some(c) = of.of_mut(s) {
            // Its lines go from under a head that is held on top: it stays there.
            if c.seen.start > c.head(i) {
                tx.scroll_key_to(head_key(i), 0.0);
            }
            c.fold(&path);
            tx.instant();
            of.ask(s);
        }
    };
    let arrow = if open.folded {
        &icons::CHEVRON_RIGHT
    } else {
        &icons::CHEVRON_DOWN
    };
    let words = |says: String, style| text(says).font(style).truncate().min_w(0.0);
    let bar = row()
        .key(format!("diff.head.{i}"))
        .w_full()
        .min_h(32.0)
        .items_center()
        .gap(8.0)
        .py(5.0)
        .px(12.0)
        .fill(t.inset)
        .border_sides([1.0, 0.0, 1.0, 0.0], t.hairline)
        .role("button")
        .focusable(true)
        .expanded(!open.folded)
        .label(format!("{}, {} added, {} removed", f.path, f.added, f.removed))
        .on_press(fold)
        .child(icon(arrow, 14.0, t.quiet))
        .child(words(f.path.clone(), theme::sm().mono()).color(t.text).shrink())
        .child(words(what, theme::xs()).color(t.quiet).grow(1.0).shrink())
        .child(stat(t, f));
    // Lines go by under it.
    col().w_full().fill(t.bg).sticky_top(0.0).child(bar)
}

fn hunk(t: &Theme, sheet: &Sheet, i: usize) -> El {
    let l = &sheet.page.lines[i];
    hunk_line(t, l.old, l.new, sheet.page.words(i))
}

/// Where a run of lines starts, with what stands around it: "Line 120 · fn main".
pub(crate) fn hunk_line(t: &Theme, old: u32, new: u32, around: &str) -> El {
    let at = [new, old].into_iter().find(|n| *n > 0);
    let at = at.map(|n| format!("Line {n}"));
    let around = Some(around.trim().to_string()).filter(|w| !w.is_empty());
    let says: Vec<String> = at.into_iter().chain(around).collect();
    row().w_full().py(2.0).px(12.0).fill(t.inset).child(
        text(says.join(" · "))
            .font(theme::xs())
            .color(t.quiet)
            .truncate(),
    )
}

fn line(t: &Theme, site: &str, open: &Open, sheet: &Sheet, i: usize, alone: bool) -> El {
    let l = &sheet.page.lines[i];
    if l.kind == Kind::Hunk {
        return hunk(t, sheet, i);
    }
    let (words, spans) = coloured(t, site, open, sheet, i);
    if alone {
        // In somebody else's page there is little room: the number it has now, or had.
        let at = if l.kind == Kind::Removed { l.old } else { l.new };
        return code_line(t, l.kind, [at], words, spans);
    }
    code_line(t, l.kind, [l.old, l.new], words, spans)
}

/// A line of a diff in one column: its numbers (0: none there), in the old and the new file or just one, its mark and
/// its words.
pub(crate) fn code_line<const N: usize>(
    t: &Theme,
    kind: Kind,
    numbers: [u32; N],
    words: String,
    spans: Vec<Span>,
) -> El {
    row()
        .w_full()
        .min_h(LINE)
        .fill(ground(t, kind))
        .children(numbers.map(|n| number(t, n)))
        .child(mark(t, kind))
        .child(code(t, words, spans))
}

fn style() -> TextStyle {
    theme::sm().mono()
}

fn ground(t: &Theme, kind: Kind) -> Color {
    match kind {
        Kind::Added => t.diff_add,
        Kind::Removed => t.diff_del,
        _ => Color::TRANSPARENT,
    }
}

fn number(t: &Theme, n: u32) -> El {
    let says = if n == 0 { String::new() } else { n.to_string() };
    text(says)
        .font(style().features("'tnum' 1"))
        .color(t.faint)
        .align(Align::End)
        .w(6.0 * CH)
        .pr(8.0)
        .a11y_hidden()
}

fn mark(t: &Theme, kind: Kind) -> El {
    let (says, color) = match kind {
        Kind::Added => ("+", t.success),
        Kind::Removed => ("−", t.danger),
        _ => ("", t.quiet),
    };
    text(says)
        .font(style())
        .color(color)
        .align(Align::Center)
        .w(2.0 * CH)
}

fn coloured(t: &Theme, site: &str, open: &Open, sheet: &Sheet, i: usize) -> (String, Vec<Span>) {
    let mut words = sheet.page.words(i).to_string();
    let mut spans = sheet.colours(t, code::of_file(&open.file.path), i);
    if sheet.page.lines[i].cut {
        let from = words.len();
        words.push_str(&format!(" … cut, open on {site} for the whole line"));
        spans.push(Span::new(from, words.len()).color(t.faint));
    }
    (words, spans)
}

/// A line's words. A long one goes on under itself, a little further in.
fn code(t: &Theme, mut words: String, mut spans: Vec<Span>) -> El {
    // Its indent is room, not letters: a long word after it would else leave it a line of its own. A copy has it.
    let blank = words.len() - words.trim_start_matches(' ').len();
    let indent = if blank == words.len() { 0 } else { blank.min(DEEP) };
    words.drain(..indent);
    for s in &mut spans {
        s.start = s.start.saturating_sub(indent as u32);
        s.end = s.end.saturating_sub(indent as u32);
    }
    let says = rich(words, spans);
    let says = if indent > 0 { says.copy_prefix(" ".repeat(indent)) } else { says };
    says.font(style())
        .color(t.text)
        .wrap_anywhere()
        .text_indent((indent as f32 - 4.0) * CH)
        .grow(1.0)
        .flex_basis(0.0)
        .min_w(0.0)
        .pl(4.0 * CH)
        .pr(12.0)
        .selectable(true)
        .selection_color(t.accent.alpha(0.28))
        .copy_breaks(1, 1)
}

/// Reads one file's changed lines, for a page that shows them in place. Asked again, it looks whether they moved.
pub fn want_diff(s: &mut App, repo: &str, number: u64, path: &str) {
    let Some(of) = Of::file(repo, number, path) else {
        return;
    };
    let kept = s.screens.pulls.keep(&of.pull);
    if !kept.alone.iter().any(|c| c.is_bare(path)) {
        kept.alone.push(Changes::bare(path));
    }
    if let Some(c) = of.of_mut(s) {
        c.failed = false;
    }
    of.send(s, [Want::Lines(path.into(), 0)]);
}

/// One file's changed lines, or that they load, that there are none, or why they aren't here. As wide as what it
/// stands in and as high as its lines: it goes in the page's own scroll, and only those on screen are drawn.
pub fn diff(s: &App, cx: &mut Cx<App>, repo: &str, number: u64, path: &str) -> El {
    let look = super::look(s, cx);
    let Some(of) = Of::file(repo, number, path).map(Rc::new) else {
        return el();
    };
    let changes = of.of(s);
    if let Some(c) = changes.filter(|c| c.read) {
        return col().w_full().child(rows(&of, c, look));
    }
    let note = |says: &str| super::one::note(look.t, says.into(), None).py(8.0).px(12.0);
    if changes.is_some_and(|c| c.failed) {
        let key = format!("diff.retry.{path}");
        let retry = Button::new(look.t, look.still, key, "Retry", Press::Quiet, of.retry());
        return note("Couldn’t load these lines.").child(retry.build());
    }
    let (repo, path) = (repo.to_string(), path.to_string());
    note("Loading the changes…")
        .key(format!("diff.wait.{path}"))
        .busy(true)
        .on_mount(move |s: &mut App, _: &mut Tx| {
            let of = Of::file(&repo, number, &path);
            if of.is_some_and(|of| of.of(s).is_none()) {
                want_diff(s, &repo, number, &path);
            }
        })
}
