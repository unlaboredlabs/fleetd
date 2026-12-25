//! Charts, tables, diffs and the other blocks in chats and reports.

pub(crate) mod cards;
pub(crate) mod change;
mod chart;
mod checks;
pub(crate) mod code;
mod diagram;
mod document;
pub mod format;
mod heat;
mod layout;
mod live;
mod paint;
mod pen;
pub mod plot;
pub mod spec;
mod stats;
mod table;

use std::collections::BTreeMap;
use std::hash::{Hash, Hasher};

use link::model::Message;
use rune::{El, Tx, row, text};

use super::Part;
use super::chat::Look;
use super::chat::prose::Ink;
use crate::State as App;
use crate::kit::Selects;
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
    live: live::State,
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

impl Part for State {
    fn bot(s: &mut App) {
        live::leave(s);
    }

    fn tick(s: &mut App, _: f64, tx: &mut Tx) -> bool {
        live::tick(s, tx)
    }
}

pub(crate) use live::{heard, minutes};

/// Changes with whatever changes how the blocks of a message are drawn.
pub(crate) fn seen(s: &App, m: &Message, key: &str, l: &Look) -> u64 {
    s.screens.blocks.version(key).rotate_left(1) ^ live::seen(s, m, l)
}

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
        Err(bad) => {
            let data = match &bad.table {
                Some(data) => grid(p, kind.name(), &bad.title, data),
                None => code::block(ink, id, "json", source),
            };
            broken(p, kind.name(), bad.title, &bad.why, data)
        }
    })
}

/// The data of a block that can't be drawn, as a table inside its card.
fn grid(p: Pen, kind: &str, title: &str, (columns, rows): &spec::Grid) -> El {
    let rows: Vec<Vec<table::Cell>> = rows.iter().map(|r| r.iter().map(|c| table::Cell::read(c)).collect()).collect();
    let label = if title.is_empty() { format!("The {kind}'s data") } else { title.into() };
    let inner = Pen { wide: (p.wide - 2.0 * pen::CARD).max(1.0), ..p };
    table::draw(inner, &label, columns, &rows, false)
}

fn broken(p: Pen, kind: &str, title: String, why: &str, data: El) -> El {
    let t = p.t;
    let this = if kind.ends_with('s') { "these" } else { "this" };
    let said = text(format!("Couldn't draw {this} {kind}: {why}."));
    let said = said.font(theme::sm()).color(t.quiet).wrap().selects(t).min_w(0.0).grow(1.0);
    let note = row().w_full().items_start().gap(8.0).child(pen::warn(14.0, t.warning).mt(2.0)).child(said);
    let title = spec::Head { title, subtitle: String::new() };
    pen::card(t).children(pen::heading(t, &title, vec![])).child(note).child(data.w_full())
}
