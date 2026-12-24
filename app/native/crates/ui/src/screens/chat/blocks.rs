//! What a bot sends besides words: tables, charts, diffs, pull requests, agents, checklists, pictures, files, questions.

use link::model::{Block, File, Message, Part, Quote};
use rune::{El, Tx, col, el, row, text};

use super::chart::{self, Chart};
use super::markdown::Words;
use super::prose::{self, Ink};
use super::{Look, code, picture};
use crate::State;
use crate::icons::{self, icon};
use crate::kit::{Button, Kind};
use crate::theme::{self, Theme, Weight, radius};

/// These use the conversation's whole width; a picture and a file are as wide as they are.
pub fn is_wide(b: &Block) -> bool {
    !matches!(b, Block::Image { .. } | Block::File { .. })
}

fn card(t: &Theme) -> El {
    col()
        .w_full()
        .padding(12.0)
        .gap(8.0)
        .radius(radius::CARD)
        .border(1.0, t.hairline)
        .fill(t.raised)
}

fn head(t: &Theme, title: &str, right: Option<String>) -> El {
    let title = text(title.to_string())
        .font(theme::sm().strong())
        .color(t.text)
        .truncate()
        .grow(1.0)
        .min_w(0.0)
        .role("heading");
    row().w_full().gap(8.0).items_center().child(title).children(right.map(|r| {
        text(r)
            .font(theme::xs().features("'tnum' 1"))
            .color(t.quiet)
            .nowrap()
    }))
}

pub fn block(s: &State, b: &Block, part: &Part, id: &str, m: &Message, l: &Look) -> El {
    let t = l.t;
    let ink = Ink::page(t, &s.screens.chat.flips);
    match b {
        Block::Table { title, columns, rows } => {
            let words = |w: &String| Words {
                text: w.clone(),
                ..Words::default()
            };
            let head_: Vec<Words> = columns.iter().map(words).collect();
            let body: Vec<Vec<Words>> = rows.iter().map(|r| r.iter().map(words).collect()).collect();
            let right: Vec<bool> = (0..columns.len())
                .map(|c| super::markdown::numbers(rows.iter().filter_map(|r| r.get(c)).map(String::as_str)))
                .collect();
            let count = (rows.len() > 8).then(|| format!("{} rows", rows.len()));
            let named = (!title.is_empty()).then(|| head(t, title, count));
            card(t)
                .children(named)
                .child(prose::table(ink, id, &head_, &body, &right, theme::sm()))
        }
        Block::Chart { kind, title, unit, x, series, stacked, horizontal } => {
            let c = Chart {
                kind: *kind,
                unit,
                x,
                series,
                stacked: *stacked,
            };
            let wide = l.wide - 24.0;
            let at = format!("{id}/at");
            let over = s.screens.chat.reading.as_ref();
            let over = over.filter(|(k, _)| *k == at).map(|(_, i)| *i);
            card(t)
                .children((!title.is_empty()).then(|| head(t, title, None)))
                .child(if *horizontal {
                    chart::sideways(&c, l, wide)
                } else {
                    chart::draw(&c, id, l, wide, over)
                })
        }
        Block::Diff { title, files } => {
            let (added, removed) = files
                .iter()
                .fold((0, 0), |(a, r), f| (a + f.added, r + f.removed));
            let many = files.len() > 1;
            let count = many.then(|| format!("{} files  +{added} −{removed}", files.len()));
            let mut box_ = col()
                .w_full()
                .radius(radius::CARD)
                .clip_rounded(radius::CARD)
                .fill(t.raised)
                .border(1.0, t.hairline);
            for (i, f) in files.iter().enumerate() {
                let id = format!("{id}.{i}");
                let open = !s.screens.chat.flips.contains(&format!("{id}/shut"));
                let whole = s.screens.chat.flips.contains(&format!("{id}/all"));
                if i > 0 {
                    box_ = box_.child(el().w_full().h(1.0).fill(t.hairline));
                }
                box_ = box_.child(code::file_head(t, &id, &f.path, f.added, f.removed, open));
                if open {
                    let lines = code::diff(t, &id, &f.path, &f.patch, whole);
                    box_ = box_.child(lines.border_sides([1.0, 0.0, 0.0, 0.0], t.hairline));
                }
            }
            col()
                .w_full()
                .gap(8.0)
                .children((!title.is_empty()).then(|| head(t, title, count).px(2.0)))
                .child(box_)
        }
        Block::Pr { repo, number, title, state } => {
            let (word, color) = match state.as_str() {
                "open" => ("Open", t.success),
                "merged" => ("Merged", t.accent),
                "closed" => ("Closed", t.danger),
                "draft" => ("Draft", t.quiet),
                _ => ("", t.quiet),
            };
            let to = format!("https://github.com/{repo}/pull/{number}");
            let tile = row()
                .center()
                .size(32.0, 32.0)
                .radius(radius::SM)
                .fill(t.hover)
                .child(icon(&icons::GIT_PULL_REQUEST, 16.0, color));
            let line = row()
                .items_center()
                .gap(6.0)
                .child(
                    text(format!("{repo} #{number}"))
                        .font(theme::xs().features("'tnum' 1"))
                        .color(t.quiet)
                        .truncate()
                        .min_w(0.0),
                )
                .children((!word.is_empty()).then(|| {
                    text(format!("· {word}")).font(theme::xs()).color(color).nowrap()
                }));
            card(t).child(
                row()
                    .w_full()
                    .items_center()
                    .gap(12.0)
                    .child(tile)
                    .child(
                        col()
                            .grow(1.0)
                            .min_w(0.0)
                            .child(text(title.clone()).font(theme::md().strong()).color(t.text).truncate())
                            .child(line),
                    )
                    .child(
                        Button::new(t, l.still, format!("{id}.open"), "GitHub", Kind::Secondary, {
                            move |_: &mut State, tx: &mut Tx| prose::open(&to, tx)
                        })
                        .build(),
                    ),
            )
        }
        Block::Agent { title, state, .. } => {
            let (says, color) = match state.as_str() {
                "queued" => ("Queued.", t.quiet),
                "running" | "working" => ("Running.", t.quiet),
                "waiting" | "idle" => ("Waiting for an answer.", t.warning),
                "done" => ("Finished.", t.quiet),
                "failed" => ("Failed.", t.danger),
                "cancelled" => ("Cancelled.", t.quiet),
                "paused" => ("Paused.", t.quiet),
                _ => ("", t.quiet),
            };
            card(t).child(
                row()
                    .w_full()
                    .gap(10.0)
                    .items_start()
                    .child(row().h(18.0).items_center().child(icon(&icons::BOT, 16.0, t.quiet)))
                    .child(
                        col()
                            .grow(1.0)
                            .min_w(0.0)
                            .gap(2.0)
                            .child(text(title.clone()).font(theme::sm()).color(t.text).wrap())
                            .children((!says.is_empty()).then(|| {
                                text(says).font(theme::xs()).color(color)
                            })),
                    ),
            )
        }
        Block::Checklist { title, items } => {
            let done = items.iter().filter(|i| i.done).count();
            let title = if title.is_empty() { "Checklist" } else { title };
            let lines = items.iter().map(|i| {
                let (glyph, color, word) = match (i.done, i.active) {
                    (true, _) => (&icons::CHECK, t.success, "Done"),
                    (_, true) => (&icons::CIRCLE, t.accent, "Now"),
                    _ => (&icons::CIRCLE, t.faint, "To do"),
                };
                row()
                    .w_full()
                    .gap(8.0)
                    .items_start()
                    .role("listitem")
                    .child(
                        row()
                            .h(20.0)
                            .items_center()
                            .label(word)
                            .child(icon(glyph, 14.0, color)),
                    )
                    .child(
                        text(i.text.clone())
                            .font(theme::md())
                            .color(if i.done { t.quiet } else { t.text })
                            .wrap()
                            .grow(1.0)
                            .min_w(0.0)
                            .selectable(true)
                            .copy_breaks(1, 1),
                    )
            });
            card(t)
                .child(head(t, title, Some(format!("{done} of {} done", items.len()))))
                .child(col().w_full().gap(4.0).role("list").children(lines))
        }
        Block::Image { image, caption } => col()
            .gap(4.0)
            .child(picture::alone(s, image, l, (420.0, 320.0), radius::CARD))
            .children(caption_of(t, caption, "")),
        Block::File { file, caption } => col()
            .gap(4.0)
            .child(file_card(t, file, id))
            .children(caption_of(t, caption, &file.name)),
        Block::Ask { question, options, answered } => {
            let mut out = card(t).child(
                prose::blocks(ink, &format!("{id}.q"), &super::markdown::read(question), theme::md()),
            );
            if let Some(said) = answered {
                return out.child(text(said.clone()).font(theme::xs()).color(t.quiet).wrap());
            }
            if part.dismissed {
                return out.child(text("Dismissed").font(theme::xs()).color(t.quiet));
            }
            let own;
            let choices = if options.is_empty() {
                own = ["Approve".to_string(), "Deny".into()];
                &own[..]
            } else {
                &options[..]
            };
            let buttons = choices.iter().enumerate().map(|(i, words)| {
                let kind = if options.is_empty() && i == 0 {
                    Kind::Primary
                } else {
                    Kind::Secondary
                };
                let (said, about) = (words.clone(), m.id.clone());
                let quote = Quote {
                    id: m.id.clone(),
                    part: m.parts.iter().position(|p| std::ptr::eq(p, part)).unwrap_or(0) as u32,
                    text: question.clone(),
                    by: None,
                };
                Button::new(t, l.still, format!("{id}.{i}"), words.clone(), kind, {
                    move |s: &mut State, tx: &mut Tx| answer(s, &about, &quote, &said, tx)
                })
                .build()
                .max_w_full()
            });
            out = out.child(row().w_full().flex_wrap().gap(8.0).children(buttons));
            out
        }
    }
}

/// The question says its answer at once; the answer goes as a message of yours.
fn answer(s: &mut State, id: &str, quote: &Quote, said: &str, tx: &mut Tx) {
    if let Some(m) = s.messages.iter_mut().find(|m| m.id == id)
        && let Some(part) = m.parts.get_mut(quote.part as usize)
        && let Some(Block::Ask { answered, .. }) = &mut part.block
    {
        *answered = Some(said.to_string());
        s.screens.chat.redraw(m);
    }
    super::composer::go(s, said.to_string(), Some(quote.clone()), Vec::new(), tx);
}

fn caption_of(t: &Theme, words: &str, name: &str) -> Option<El> {
    (!words.is_empty() && words != name).then(|| {
        text(words.to_string())
            .font(theme::xs())
            .color(t.quiet)
            .wrap()
            .max_w(420.0)
            .selectable(true)
    })
}

/// "3 KB", "1.4 MB".
fn size(bytes: u64) -> String {
    match bytes {
        0..1000 => format!("{bytes} B"),
        1000..1_000_000 => format!("{} KB", (bytes + 500) / 1000),
        _ => format!("{:.1} MB", bytes as f64 / 1e6),
    }
}

fn file_card(t: &'static Theme, f: &File, id: &str) -> El {
    let end = f.name.rsplit_once('.').map_or("", |(_, e)| e).to_ascii_lowercase();
    let (kind, color) = match end.as_str() {
        "pdf" => ("PDF", t.danger),
        "doc" | "docx" | "md" | "txt" | "rtf" => ("Document", t.accent),
        "xls" | "xlsx" | "csv" => ("Spreadsheet", t.success),
        "ppt" | "pptx" => ("Slides", t.series_2),
        "zip" | "gz" | "tar" => ("Archive", t.quiet),
        _ => ("File", t.quiet),
    };
    let says = if f.bytes == 0 {
        kind.into()
    } else {
        format!("{kind} · {}", size(f.bytes))
    };
    row()
        .max_w(340.0)
        .padding(8.0)
        .gap(10.0)
        .items_center()
        .radius(radius::CARD)
        .border(1.0, t.hairline)
        .fill(t.raised)
        .role("group")
        .label(format!("{}, {says}", f.name))
        .child(
            row()
                .center()
                .size(40.0, 40.0)
                .radius(radius::MD)
                .fill(color.alpha(0.14))
                .child(icon(&icons::FILE, 20.0, color)),
        )
        .child(
            col()
                .min_w(0.0)
                .pr(8.0)
                .child(
                    text(f.name.clone())
                        .font(rune::TextStyle::new(13.0, 400.0).lh(18.0).mono())
                        .color(t.text)
                        .truncate(),
                )
                .child(text(says).font(theme::xs()).color(t.quiet).nowrap()),
        )
        .children(save(t, f, id, 28.0))
}

/// Saves the file where the person says; none for one the workspace doesn't have yet.
fn save(t: &'static Theme, f: &File, id: &str, size: f32) -> Option<El> {
    (!f.attachment.is_empty()).then(|| {
        let file = f.clone();
        row()
            .key(format!("save.{id}.{}", f.attachment))
            .center()
            .size(size, size)
            .radius(radius::XS)
            .hover_fill(t.row_on)
            .cursor(rune::Cursor::Pointer)
            .role("button")
            .label(format!("Save {}", f.name))
            .focusable(true)
            .on_press(move |s: &mut State, tx: &mut Tx| super::save(s, &file, tx))
            .child(icon(&icons::DOWNLOAD, (size / 2.0).max(12.0), t.quiet))
    })
}

/// A file beside words, small.
pub fn chip(t: &'static Theme, f: &File, id: &str) -> El {
    file_chip(t, &f.name, f.bytes).children(save(t, f, id, 18.0))
}

pub fn file_chip(t: &Theme, name: &str, bytes: u64) -> El {
    let el = row()
        .h(22.0)
        .max_w(280.0)
        .items_center()
        .gap(6.0)
        .pl(8.0)
        .pr(4.0)
        .radius(radius::XS)
        .border(1.0, t.hairline)
        .fill(t.raised)
        .child(
            text(name.to_string())
                .font(theme::xs().mono())
                .color(t.text)
                .truncate()
                .min_w(0.0),
        );
    el.children((bytes > 0).then(|| {
        text(size(bytes)).font(theme::xs()).color(t.quiet).nowrap()
    }))
}
