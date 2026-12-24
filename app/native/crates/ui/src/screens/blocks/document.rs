//! A whole report: its words and its blocks, of which only those in sight are made.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

use rune::{Cx, El, col, memo};

use crate::State as App;
use crate::screens::chat::markdown::{self, Block};
use crate::screens::chat::{flipped, prose};
use crate::theme;
use prose::Ink;

/// The widest a report's words and blocks run.
const MEASURE: f32 = 688.0;
const PAD: f32 = 16.0;

type Held = (Arc<str>, Rc<[Block]>);

/// The report last shown, read once.
#[derive(Default)]
pub struct Read(RefCell<Option<Held>>);

impl Read {
    fn blocks(&self, source: &Arc<str>) -> Rc<[Block]> {
        let mut held = self.0.borrow_mut();
        if let Some((_, blocks)) = held.as_ref().filter(|(s, _)| s == source) {
            return blocks.clone();
        }
        let blocks: Rc<[Block]> = markdown::read(source).into();
        *held = Some((source.clone(), blocks.clone()));
        blocks
    }
}

/// Draws `source`, Markdown, into a place `wide` across, scrolling by itself. `key` is the report's own, its version
/// with it.
pub fn document(s: &App, cx: &mut Cx<App>, key: &str, source: &Arc<str>, wide: f32) -> El {
    let t = theme::of(cx);
    let blocks = s.screens.blocks.read.blocks(source);
    let wide = (wide - 2.0 * PAD).clamp(1.0, MEASURE);
    let still = cx.is_reduced_motion();
    let name = key.to_string();
    let n = blocks.len();
    let build = move |s: &App, i: usize| {
        let Some(block) = blocks.get(i) else { return col() };
        let id = format!("{name}.{i}.");
        let flips = s.screens.chat.flips();
        let state = (block, t.dark, wide.to_bits(), flipped(flips, &id), s.screens.blocks.version(&id));
        let drawn = memo(id.clone(), state, || {
            let ink = Ink { list: [24.0, 2.0], report: true, ..Ink::page(t, flips) };
            let fence = match block {
                Block::Code { lang, code } => super::fence(ink, &s.screens.blocks, &id, lang, code, wide, still),
                _ => None,
            };
            fence.unwrap_or_else(|| prose::one(ink, &id, block, theme::md()))
        });
        let above = match (i, block) {
            (0, _) => 0.0,
            (_, Block::Head(_)) => 16.0,
            _ => 8.0,
        };
        col().w(wide).pt(above).child(drawn)
    };
    let name = key.to_string();
    let rows = col()
        .key(format!("{key}/rows"))
        .w_full()
        .selection_group(true)
        .growth(rune::GrowthSpec::default())
        .virtual_rows(n, 48.0, move |_: &App, i| format!("{name}.{i}").into(), build)
        .virtual_overscan(1.0, 1.0);
    col().key(format!("{key}/document")).w_full().h_full().scroll(rune::ScrollSpec::default()).child(col().w_full().padding(PAD).child(rows))
}
