//! The cards a bot puts in a chat: a table, a chart, changes, a pull request, an agent, a checklist, a preview.

use link::blocks::{Block, CheckItem, DiffFile};
use rune::{El, Tx, col, el, row, text};

use super::pen::Pen;
use super::spec::{self, Head};
use super::{chart, code, table};
use crate::State;
use crate::icons::{self, icon};
use crate::kit::{Button, Kind};
use crate::screens::chat::prose;
use crate::screens::{self, Place};
use crate::theme::{self, Theme, Weight, radius};

pub fn card(t: &Theme) -> El {
    col().w_full().padding(13.0).gap(8.0).radius(radius::CARD).border(1.0, t.hairline).fill(t.raised)
}

fn head(t: &Theme, title: &str, right: Option<String>) -> El {
    let title = text(title.to_string()).font(theme::sm().strong()).color(t.text).wrap().selectable(true).min_w(0.0);
    let right = right.map(|r| text(r).font(theme::xs().features("'tnum' 1")).color(t.quiet).nowrap());
    row().w_full().gap(8.0).items_center().justify_between().child(title.role("heading")).children(right)
}

fn titled(t: &Theme, title: &str) -> Option<El> {
    (!title.is_empty()).then(|| head(t, title, None))
}

/// None for what a chat draws itself: its pictures, files and questions.
pub fn draw(s: &State, b: &Block, id: &str, t: &'static Theme, wide: f32, still: bool) -> Option<El> {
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
        Block::Diff { title, files } => card(t).children(titled(t, title)).child(changes(s, t, id, files)),
        Block::Checklist { title, items } => checklist(t, title, items),
        Block::Pr { repo, number, title, state, changes } => {
            pull(s, t, id, (repo, *number, title, state, *changes), still)
        }
        Block::Agent { id: task, title, state } => agent(s, t, id, (task, title, state)),
        Block::Preview { port, label, .. } => preview(t, *port, label),
        Block::Image { .. } | Block::File { .. } | Block::Ask { .. } => return None,
    })
}

fn preview(t: &Theme, port: u32, label: &str) -> El {
    let meta = if port > 0 { format!("Port {port}") } else { "Share link".into() };
    let title = match (label, port) {
        ("", 0) => "Preview".into(),
        ("", port) => format!("Preview of port {port}"),
        (label, _) => label.into(),
    };
    let glyph = row().center().size(40.0, 40.0).radius(radius::MD).fill(t.accent.alpha(0.14));
    let words = col()
        .grow(1.0)
        .min_w(0.0)
        .gap(1.0)
        .child(text(title).font(theme::sm()).color(t.text).truncate())
        .child(text(meta).font(theme::xs().features("'tnum' 1")).color(t.quiet));
    let out = row().w_full().max_w(460.0).padding(9.0).gap(12.0).items_center().radius(radius::CARD);
    let out = out.border(1.0, t.hairline).fill(t.raised);
    out.child(glyph.child(icon(&icons::MONITOR_PLAY, 20.0, t.accent))).child(words)
}

fn changes(s: &State, t: &'static Theme, id: &str, files: &[DiffFile]) -> El {
    let flips = s.screens.chat.flips();
    let mut out = col().w_full().radius(radius::CARD).clip_rounded(radius::CARD).fill(t.raised).border(1.0, t.hairline);
    for (i, f) in files.iter().enumerate() {
        let id = format!("{id}.{i}");
        let open = !flips.contains(&format!("{id}/shut"));
        let whole = flips.contains(&format!("{id}/all"));
        out = out
            .children((i > 0).then(|| el().w_full().h(1.0).fill(t.hairline)))
            .child(code::file_head(t, &id, &f.path, f.added, f.removed, open));
        if open {
            let lines = code::diff(t, &id, &f.path, &f.patch, whole);
            out = out.child(lines.border_sides([1.0, 0.0, 0.0, 0.0], t.hairline));
        }
    }
    out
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
            .selectable(true)
            .copy_breaks(1, 1);
        let mark = row().pt(3.0).label(word).child(icon(glyph, 14.0, color));
        row().w_full().gap(8.0).items_start().role("listitem").child(mark).child(said)
    };
    card(t)
        .child(head(t, title, Some(format!("{done} of {} done", items.len()))))
        .child(col().w_full().gap(4.0).role("list").children(items.iter().map(line)))
}


fn pull(s: &State, t: &'static Theme, id: &str, b: (&str, u64, &str, &str, bool), still: bool) -> El {
    let (repo, number, title, state, changes) = b;
    let title = if title.is_empty() { format!("Pull request {number}") } else { title.into() };
    let (word, color) = match state {
        "open" => ("Open", t.quiet),
        "merged" => ("Merged", t.quiet),
        "closed" => ("Closed", t.quiet),
        "draft" => ("Draft", t.quiet),
        _ => ("", t.quiet),
    };
    let tile = row().center().size(32.0, 32.0).radius(radius::SM).fill(t.hover);
    let tile = tile.child(icon(&icons::GIT_PULL_REQUEST, 16.0, t.text));
    let path = text(format!("{repo} #{number}")).font(theme::xs().features("'tnum' 1")).color(t.quiet);
    let words = col()
        .grow(1.0)
        .min_w(0.0)
        .child(text(title).font(theme::md().strong()).color(t.text).truncate())
        .child(path.truncate());
    let place = s.open.clone().map(|bot| Place::Pull(bot, repo.into(), number)).filter(screens::has);
    let inside = place.map(|place| {
        let says = if changes { "Open changes" } else { "Open" };
        let go = move |s: &mut State, tx: &mut Tx| screens::go(s, place.clone(), tx);
        Button::new(t, still, format!("{id}.open"), says, Kind::Primary, go).build()
    });
    let to = format!("https://github.com/{repo}/pull/{number}");
    let out = move |_: &mut State, tx: &mut Tx| prose::open(&to, tx);
    let kind = if inside.is_some() { Kind::Quiet } else { Kind::Secondary };
    let out = Button::new(t, still, format!("{id}.out"), "GitHub", kind, out).build();
    card(t)
        .child(row().w_full().items_center().gap(12.0).child(tile).child(words))
        .children((!word.is_empty()).then(|| text(word).font(theme::xs()).color(color)))
        .child(row().w_full().flex_wrap().gap(8.0).pt(4.0).children(inside).child(out))
}

fn agent(s: &State, t: &'static Theme, id: &str, (task, title, state): (&str, &str, &str)) -> El {
    let (says, color) = match state {
        "queued" => ("Queued.", t.quiet),
        "running" | "working" => ("Running.", t.quiet),
        "waiting" | "idle" => ("Waiting for an answer.", t.quiet),
        "done" => ("Finished.", t.quiet),
        "failed" => ("Failed.", t.danger),
        "cancelled" => ("Cancelled.", t.quiet),
        "paused" => ("Paused.", t.quiet),
        _ => ("", t.quiet),
    };
    let title = if title.is_empty() { "An agent" } else { title };
    let words = col()
        .grow(1.0)
        .min_w(0.0)
        .child(text(title.to_string()).font(theme::sm()).color(t.text).truncate())
        .children((!says.is_empty()).then(|| text(says).font(theme::xs()).color(color)));
    let glyph = row().h(18.0).items_center().child(icon(&icons::BOT, 16.0, t.quiet));
    let out = card(t).child(row().w_full().gap(12.0).items_start().child(glyph).child(words));
    let place = s.open.clone().map(|bot| Place::Agent(bot, task.into())).filter(screens::has);
    let Some(place) = place.filter(|_| !task.is_empty()) else { return out };
    out.key(format!("{id}.open"))
        .hover(t.hover)
        .role("button")
        .label(format!("Open {title}"))
        .focusable(true)
        .on_press(move |s: &mut State, tx: &mut Tx| screens::go(s, place.clone(), tx))
}
