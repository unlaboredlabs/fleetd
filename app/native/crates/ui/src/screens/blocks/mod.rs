//! Charts, tables, diffs and the other blocks in chats and reports.

mod chart;
mod checks;
mod diagram;
mod document;
pub mod format;
mod heat;
mod layout;
mod pen;
pub mod plot;
pub mod spec;
mod stats;
mod table;

use std::collections::BTreeMap;
use std::hash::{Hash, Hasher};

use rune::{El, row, text};

use super::Part;
use super::chat::{code, prose::Ink};
use crate::theme;
pub use document::document;
use pen::Pen;
use spec::{Body, Kind};

/// What a person did to the blocks in view. A block is known by its message's or its document's key and its own number
/// in it.
#[derive(Default)]
pub struct State {
    /// The value under the pointer or the keyboard: whose, its row and its column.
    at: Option<(String, usize, usize)>,
    views: BTreeMap<String, View>,
    read: document::Read,
}

#[derive(Clone, Debug, Default, Hash)]
struct View {
    table: bool,
    range: Option<String>,
    sort: Option<(usize, bool)>,
}

impl State {
    fn at(&self, id: &str) -> Option<(usize, usize)> {
        self.at.as_ref().filter(|(k, ..)| k == id).map(|(_, r, c)| (*r, *c))
    }

    /// Points at `at` of a block; none lets go of it, unless another holds the readout by then.
    fn point(&mut self, id: &str, at: Option<(usize, usize)>) {
        match at {
            Some((r, c)) => self.at = Some((id.into(), r, c)),
            None if self.at(id).is_some() => self.at = None,
            None => {}
        }
    }

    fn view(&self, id: &str) -> Option<&View> {
        self.views.get(id)
    }

    fn look(&mut self, id: &str) -> &mut View {
        self.views.entry(id.into()).or_default()
    }

    /// Changes with whatever changes how the blocks of `name` are drawn: for the version of the row they stand in.
    pub fn version(&self, name: &str) -> u64 {
        let mut h = std::hash::DefaultHasher::new();
        self.at.as_ref().filter(|(k, ..)| k.starts_with(name)).hash(&mut h);
        for (id, view) in self.views.range(name.to_string()..).take_while(|(id, _)| id.starts_with(name)) {
            (id, view).hash(&mut h);
        }
        h.finish()
    }
}

impl Part for State {}

/// A block's fence, drawn. None if `lang` names no block. What can't be drawn says why, over the data it came with.
pub fn fence(ink: Ink, s: &State, id: &str, lang: &str, source: &str, wide: f32, still: bool) -> Option<El> {
    let kind = Kind::of(lang)?;
    let p = Pen { t: ink.t, s, id, wide, still };
    Some(match spec::read(kind, source) {
        Ok(block) => {
            let head = &block.head;
            match &block.body {
                Body::Chart(c) => chart::draw(p, head, c),
                Body::Stats(tiles) => stats::draw(p, head, tiles),
                Body::Heatmap(h) => heat::draw(p, head, h),
                Body::Diagram(d) => diagram::draw(p, head, d),
                Body::Checks(c) => checks::draw(p, head, c),
            }
        }
        Err(bad) => broken(p, ink, kind, source, bad),
    })
}

fn broken(p: Pen, ink: Ink, kind: Kind, source: &str, bad: spec::Bad) -> El {
    let t = p.t;
    let this = if kind.name().ends_with('s') { "these" } else { "this" };
    let said = text(format!("Couldn't draw {this} {}: {}.", kind.name(), bad.why));
    let said = said.font(theme::sm()).color(t.quiet).wrap().selectable(true).min_w(0.0).grow(1.0);
    let note = row().w_full().items_start().gap(8.0).child(pen::warn(14.0, t.warning).mt(2.0)).child(said);
    let inner = Pen { wide: (p.wide - 2.0 * pen::CARD).max(1.0), ..p };
    let data = match &bad.table {
        Some((columns, rows)) => {
            let rows: Vec<Vec<table::Cell>> =
                rows.iter().map(|r| r.iter().map(|c| table::Cell::read(c)).collect()).collect();
            let label = if bad.title.is_empty() { format!("The {}'s data", kind.name()) } else { bad.title.clone() };
            table::draw(inner, &label, columns, &rows, false)
        }
        None => code::block(ink, p.id, "json", source),
    };
    let title = spec::Head { title: bad.title, subtitle: String::new() };
    pen::card(t).children(pen::heading(t, &title, vec![])).child(note).child(data.w_full())
}
