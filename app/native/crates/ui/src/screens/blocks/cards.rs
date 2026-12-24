//! The cards a bot puts in a chat.

use link::blocks::{Block, CheckItem};
use rune::{El, col, row, text};

use super::pen::Pen;
use super::spec::{self, Head};
use super::{change, chart, live, table};
use crate::State;
use crate::icons::{self, icon};
use crate::screens::chat::Look;
use crate::kit::Selects;
use crate::theme::{self, Theme, Weight, radius};

pub fn card(t: &Theme) -> El {
    col().w_full().padding(13.0).gap(8.0).radius(radius::CARD).border(1.0, t.hairline).fill(t.raised)
}

fn head(t: &Theme, title: &str, right: Option<String>) -> El {
    let title = text(title.to_string()).font(theme::sm().strong()).color(t.text).wrap().selects(t).min_w(0.0);
    let right = right.map(|r| text(r).font(theme::xs().features("'tnum' 1")).color(t.quiet).nowrap());
    row().w_full().gap(8.0).items_center().justify_between().child(title.role("heading")).children(right)
}

fn titled(t: &Theme, title: &str) -> Option<El> {
    (!title.is_empty()).then(|| head(t, title, None))
}

/// None for what a chat draws itself: its pictures, files and questions.
pub fn draw(s: &State, b: &Block, id: &str, l: &Look) -> Option<El> {
    let Look { t, wide, still, .. } = *l;
    Some(match b {
        Block::Table { title, columns, rows } => {
            card(t).children(titled(t, title)).child(table::plain(t, id, columns, rows, wide - 26.0))
        }
        Block::Chart { kind, title, unit, x, series, stacked, horizontal } => {
            let chart = spec::Chart {
                kind: *kind,
                unit: unit.clone(),
                x: x.clone(),
                series: series.clone(),
                stacked: *stacked,
                sideways: *horizontal,
            };
            let head = Head { title: title.clone(), subtitle: String::new() };
            let p = Pen { t, s: &s.screens.blocks, id, wide, still };
            match spec::given(&chart) {
                Ok(()) => chart::draw(p, &head, &chart),
                Err(why) => {
                    let data = super::grid(p, "chart", &head.title, &spec::data(&chart));
                    super::broken(p, "chart", head.title, &why, data)
                }
            }
        }
        Block::Diff { title, files } => card(t).children(titled(t, title)).child(change::files(s, id, files, l)),
        Block::Checklist { title, items } => checklist(t, title, items),
        Block::Pr { repo, number, title, changes } => live::pull(s, id, (repo, *number, title, *changes), l),
        Block::Agent { id: task, thread } => live::agent(s, id, task, *thread, l),
        Block::Preview { name, port, label } => live::preview(s, id, (name, *port, label), l),
        Block::Image { .. } | Block::File { .. } | Block::Ask { .. } => return None,
    })
}

fn checklist(t: &Theme, title: &str, items: &[CheckItem]) -> El {
    let done = items.iter().filter(|i| i.done).count();
    let title = if title.is_empty() { "Checklist" } else { title };
    let line = |i: &CheckItem| {
        let (glyph, color, word) = match i.done {
            true => (&icons::CHECK, t.success, "Done"),
            _ => (&icons::CIRCLE, t.faint, "To do"),
        };
        let said = text(i.text.clone())
            .font(theme::md())
            .color(if i.done { t.quiet } else { t.text })
            .wrap()
            .grow(1.0)
            .min_w(0.0)
            .selects(t)
            .copy_breaks(1, 1);
        let mark = row().pt(3.0).label(word).child(icon(glyph, 14.0, color));
        row().w_full().gap(8.0).items_start().role("listitem").child(mark).child(said)
    };
    card(t)
        .child(head(t, title, Some(format!("{done} of {} done", items.len()))))
        .child(col().w_full().gap(4.0).role("list").children(items.iter().map(line)))
}

