//! JSON, folded: its top level open, every branch under it one line that says what it holds. Only what is open is
//! read, and a long list shows its first hundred, then a hundred more at a time.

use std::sync::Arc;

use link::json::Json;
use rune::{Cx, El, GrowthSpec, ScrollSpec, Span, Tx, col, rich, row, text};

use super::say;
use crate::State as App;
use crate::icons::{self, icon};
use crate::screens::chat::code;
use crate::theme::{self, Theme, radius};

const PAGE: usize = 100;
/// Where "Unfold all" stops: past it a person folds by hand.
const MOST: usize = 200_000;
/// The most of one text a line draws.
const LONG: usize = 2000;

type Piece = (u32, u32);

#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Leaf,
    /// A branch, and how many it holds.
    Folded(u32),
    Open(u32),
    /// The next hundred: how many were shown of all.
    More(u32, u32),
    Close,
}

#[derive(Clone, Copy, Debug)]
struct Row {
    depth: u16,
    kind: Kind,
    /// Its name in an object, with no quotes; empty for the first and for a list's own.
    name: Piece,
    /// Its place in a list.
    index: Option<u32>,
    /// The value in the text; for `More` and `Close` the branch they end.
    at: Piece,
}

pub struct Tree {
    text: Arc<str>,
    rows: Vec<Row>,
}

fn is_list(raw: &str) -> bool {
    raw.starts_with('[')
}

impl Tree {
    pub fn of(text: &Arc<str>) -> Tree {
        let mut tree = Tree {
            text: text.clone(),
            rows: Vec::new(),
        };
        tree.fold_all();
        tree
    }

    fn piece(&self, of: &str) -> Piece {
        let from = of.as_ptr() as usize - self.text.as_ptr() as usize;
        (from as u32, (from + of.len()) as u32)
    }

    fn str(&self, at: Piece) -> &str {
        &self.text[at.0 as usize..at.1 as usize]
    }

    fn row(&self, depth: u16, name: Option<&str>, index: Option<u32>, value: Json) -> Row {
        let raw = value.raw().trim();
        let kind = match raw.as_bytes().first() {
            Some(b'{') => Kind::Folded(value.entries().map_or(0, Iterator::count) as u32),
            Some(b'[') => Kind::Folded(value.items().map_or(0, Iterator::count) as u32),
            _ => Kind::Leaf,
        };
        // Nothing to open: it reads as a value.
        let kind = if kind == Kind::Folded(0) { Kind::Leaf } else { kind };
        Row {
            depth,
            kind,
            name: name.map_or((0, 0), |n| self.piece(n)),
            index,
            at: self.piece(raw),
        }
    }

    /// The rows of what a branch holds, from `skip` on, and what stands under them.
    fn within(&self, branch: Row, skip: usize, all: u32) -> Vec<Row> {
        let raw = self.str(branch.at);
        let Some(json) = Json::parse_str(raw) else {
            return Vec::new();
        };
        let depth = branch.depth + 1;
        let mut out: Vec<Row> = if is_list(raw) {
            let items = json.items().into_iter().flatten().enumerate().skip(skip).take(PAGE);
            items.map(|(i, v)| self.row(depth, None, Some(i as u32), v)).collect()
        } else {
            let entries = json.entries().into_iter().flatten().skip(skip).take(PAGE);
            entries.map(|(k, v)| self.row(depth, Some(k), None, v)).collect()
        };
        let shown = (skip + out.len()) as u32;
        if shown < all {
            out.push(Row {
                depth,
                kind: Kind::More(shown, all),
                ..branch
            });
        }
        out
    }

    fn open(&mut self, i: usize) {
        let Kind::Folded(n) = self.rows[i].kind else {
            return;
        };
        let branch = self.rows[i];
        let mut rows = self.within(branch, 0, n);
        rows.push(Row {
            kind: Kind::Close,
            ..branch
        });
        self.rows[i].kind = Kind::Open(n);
        self.rows.splice(i + 1..i + 1, rows);
    }

    fn fold(&mut self, i: usize) {
        let Kind::Open(n) = self.rows[i].kind else {
            return;
        };
        let depth = self.rows[i].depth;
        let closes = |r: &Row| r.kind == Kind::Close && r.depth == depth;
        let end = self.rows[i + 1..].iter().position(closes).map_or(self.rows.len(), |n| i + n + 2);
        self.rows.drain(i + 1..end);
        self.rows[i].kind = Kind::Folded(n);
    }

    /// What a press on a row does.
    fn press(&mut self, i: usize) {
        let Some(&row) = self.rows.get(i) else { return };
        match row.kind {
            Kind::Folded(_) => self.open(i),
            Kind::Open(_) => self.fold(i),
            Kind::More(shown, all) => {
                let branch = Row {
                    depth: row.depth - 1,
                    ..row
                };
                let next = self.within(branch, shown as usize, all);
                self.rows.splice(i..=i, next);
            }
            Kind::Leaf | Kind::Close => {}
        }
    }

    pub fn fold_all(&mut self) {
        self.rows.clear();
        if let Some(json) = Json::parse_str(&self.text) {
            let first = self.row(0, None, None, json);
            self.rows.push(first);
            self.open(0);
        }
    }

    pub fn unfold_all(&mut self) {
        // A row at a time from the first: each level is read once, and no row is moved for it.
        let mut left: Vec<Row> = self.rows.first().copied().into_iter().collect();
        if let Some(Row { kind, .. }) = left.first_mut()
            && let Kind::Open(n) = *kind
        {
            *kind = Kind::Folded(n);
        }
        let mut out = Vec::new();
        while let Some(mut row) = left.pop() {
            if let Kind::Folded(n) = row.kind
                && out.len() + left.len() < MOST
            {
                let close = Row {
                    kind: Kind::Close,
                    ..row
                };
                left.push(close);
                left.extend(self.within(row, 0, n).into_iter().rev());
                row.kind = Kind::Open(n);
            }
            out.push(row);
        }
        self.rows = out;
    }

    /// A folded object's first plain values, to tell it from its neighbours.
    fn peek(&self, at: Piece) -> String {
        const ROOM: usize = 60;
        let mut out = String::new();
        let mut used = 0;
        let entries = Json::parse_str(self.str(at)).and_then(Json::entries);
        for (name, value) in entries.into_iter().flatten() {
            let raw = value.raw().trim();
            if raw.starts_with(['{', '[']) {
                continue;
            }
            let cut = value.str().filter(|s| s.chars().count() > 24);
            let says = match cut {
                Some(s) => format!("\"{}…\"", s.chars().take(23).collect::<String>()),
                None => raw.to_string(),
            };
            let part = format!("{name}: {says}");
            let long = part.chars().count();
            if !out.is_empty() {
                out.push_str(", ");
            }
            if used + long > ROOM && used > 0 {
                out.push('…');
                break;
            }
            out.push_str(&part);
            used += long + 2;
        }
        out
    }
}

fn key(r: &Row) -> String {
    match r.kind {
        Kind::More(..) => format!("line.m{}", r.at.0),
        Kind::Close => format!("line.c{}", r.at.0),
        _ => format!("line.v{}", r.at.0),
    }
}

fn one(t: &'static Theme, tree: &Tree, i: usize) -> El {
    let Some(r) = tree.rows.get(i) else {
        return row();
    };
    let font = code::style().lh(22.0);
    let branch = matches!(r.kind, Kind::Folded(_) | Kind::Open(_));
    let left = f32::from(r.depth) * 16.0 + if branch { 0.0 } else { 16.0 };
    let line = row().w_full().min_h(22.0).pl(left).items_start().radius(radius::SM);
    let pressed = |line: El, says: String| {
        line.key(key(r))
            .items_center()
            .hover_fill(t.hover)
            .cursor(rune::Cursor::Pointer)
            .role("button")
            .label(says)
            .focusable(true)
            .on_press(move |s: &mut App, _: &mut Tx| {
                if let Some(super::Body::Tree(tree)) = super::shown_mut(s) {
                    tree.press(i);
                    s.screens.files.version += 1;
                }
            })
    };
    let raw = tree.str(r.at);
    let (mut words, mut spans) = (String::new(), Vec::new());
    let mut put = |more: &str, color| {
        let from = words.len();
        words.push_str(more);
        spans.push(Span::new(from, words.len()).color(color));
    };
    let index = r.index.map(|i| i.to_string());
    let name = index.as_deref().unwrap_or(tree.str(r.name));
    if !name.is_empty() && !matches!(r.kind, Kind::Close | Kind::More(..)) {
        put(name, t.shiki_token_parameter);
        put(": ", t.shiki_token_punctuation);
    }
    let (from, to) = if is_list(raw) { ("[", "]") } else { ("{", "}") };
    match r.kind {
        Kind::More(shown, all) => {
            let left = (all - shown) as usize;
            let says = format!("Show {} more of {}", left.min(PAGE), say::count(left));
            let words = text(says.clone()).font(theme::xs()).color(t.quiet);
            return pressed(line, says).child(words);
        }
        Kind::Close => put(to, t.shiki_token_punctuation),
        Kind::Leaf => {
            let color = match raw.as_bytes().first() {
                Some(b'"') => t.shiki_token_string,
                Some(b't' | b'f' | b'n') => t.shiki_token_keyword,
                Some(b'{' | b'[') => t.shiki_token_punctuation,
                _ => t.shiki_token_constant,
            };
            let mut cut = raw.len().min(LONG);
            while !raw.is_char_boundary(cut) {
                cut += 1;
            }
            put(&raw[..cut], color);
            if cut < raw.len() {
                put("…", t.faint);
            }
        }
        Kind::Open(_) => put(from, t.shiki_token_punctuation),
        Kind::Folded(n) => {
            let what = match (is_list(raw), n) {
                (true, 1) => "item",
                (true, _) => "items",
                (false, 1) => "key",
                (false, _) => "keys",
            };
            put(&format!("{from} {} {what} {to}", say::count(n as usize)), t.shiki_token_punctuation);
        }
    }
    let label = words.clone();
    let words = rich(words, spans).font(font).color(t.text);
    if !branch {
        return line.child(words.wrap_anywhere().grow(1.0).min_w(0.0).selectable(true).selection_color(t.focus.alpha(0.24)));
    }
    let open = matches!(r.kind, Kind::Open(_));
    let peek = if open { String::new() } else { tree.peek(r.at) };
    let glyph = if open { &icons::CHEVRON_DOWN } else { &icons::CHEVRON_RIGHT };
    pressed(line, label)
        .expanded(open)
        .child(row().w(16.0).center().child(icon(glyph, 12.0, t.faint)))
        .child(words.nowrap())
        .children((!peek.is_empty()).then(|| {
            text(peek).font(font).color(t.faint).truncate().min_w(0.0).shrink().pl(8.0)
        }))
}

pub fn view(s: &App, cx: &Cx<App>, tree: &Tree, id: &str) -> El {
    let t = theme::of(cx);
    let rows = col()
        .key("tree")
        .w_full()
        .selection_group(true)
        .growth(GrowthSpec::default())
        .virtual_rows(
            tree.rows.len(),
            22.0,
            |s: &App, i| match super::shown(s) {
                Some(super::Body::Tree(tree)) => tree.rows.get(i).map_or_else(String::new, key).into(),
                _ => "".into(),
            },
            move |s: &App, i| match super::shown(s) {
                Some(super::Body::Tree(tree)) => one(t, tree, i),
                _ => row(),
            },
        )
        .virtual_rows_version((s.screens.files.version, t.dark))
        .role("tree");
    col()
        .key(format!("tree.{id}"))
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .pt(12.0)
        .px(16.0)
        .pb(24.0)
        .scroll(ScrollSpec::default())
        .child(rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn said(tree: &Tree) -> Vec<String> {
        let one = |r: &Row| {
            let name = r.index.map_or_else(|| tree.str(r.name).to_string(), |i| i.to_string());
            let kind = match r.kind {
                Kind::Leaf => tree.str(r.at).to_string(),
                kind => format!("{kind:?}"),
            };
            format!("{}{name}={kind}", " ".repeat(r.depth.into()))
        };
        tree.rows.iter().map(one).collect()
    }

    #[test]
    fn it_folds_and_unfolds() {
        let text = r#" {"a": 1, "b": {"c": [true, "x"], "d": null}, "e": []} "#;
        let mut tree = Tree::of(&text.into());
        let folded = ["=Open(3)", " a=1", " b=Folded(2)", " e=[]", "=Close"];
        assert_eq!(said(&tree), folded);
        tree.press(2);
        tree.press(3);
        let some = ["=Open(3)", " a=1", " b=Open(2)", "  c=Open(2)", "   0=true", "   1=\"x\""];
        assert_eq!(said(&tree)[..6], some);
        tree.press(2);
        assert_eq!(said(&tree), folded);
        tree.unfold_all();
        assert_eq!(said(&tree)[..6], some);
        assert_eq!(tree.rows.len(), 11);
        tree.fold_all();
        assert_eq!(said(&tree), folded);
        assert_eq!(tree.peek(tree.rows[2].at), "d: null");
    }

    #[test]
    fn a_long_list_comes_by_hundreds() {
        let all: Vec<String> = (0..250).map(|n| n.to_string()).collect();
        let mut tree = Tree::of(&format!("[{}]", all.join(",")).into());
        assert_eq!(tree.rows.len(), 103);
        assert_eq!(tree.rows[101].kind, Kind::More(100, 250));
        tree.press(101);
        tree.press(201);
        assert_eq!(tree.rows.len(), 252);
        assert_eq!(tree.str(tree.rows[250].at), "249");
    }
}
