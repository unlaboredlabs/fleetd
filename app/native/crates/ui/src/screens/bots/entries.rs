//! One file of memory: its entries, each to edit or delete, or all of its text at once.

use std::collections::BTreeMap;

use link::calls::bots::memory::{self, Line};
use link::calls::bots::{Act, Change, File, Recall};
use rune::{Cx, El, Key, KeyEvent, TextEdit, Tx, edit_access, el, row, text};

use super::super::panel::Tab;
use super::super::settings::parts::{Tone, card, list, live, note, notice, words_button};
use super::super::{Place, go, settings};
use super::bits::{glyph, grow, labeled, rest, told, written};
use super::memory::{flip, gone, mine, out, put_back, read_of, state, typed};
use super::{act, failed, words};
use crate::State as App;
use crate::icons;
use crate::kit::{self, Item, Kind, Toast, item};
use crate::theme::{self, Weight};

/// So many entries of a long file, until all are asked for.
const FIRST: usize = 6;

#[derive(Default)]
pub struct State {
    /// Entries being edited, by what they said when that began.
    lines: BTreeMap<(File, String), TextEdit>,
    texts: BTreeMap<File, Whole>,
    /// Whose text was saved last.
    saved: Option<File>,
}

/// A file's whole text, being edited.
struct Whole {
    edit: TextEdit,
    /// As it was when that began.
    from: String,
    open: bool,
}

impl Whole {
    fn new(text: &str) -> Whole {
        Whole { edit: TextEdit::new(text), from: text.into(), open: true }
    }
    fn dirty(&self) -> bool {
        self.edit.text != self.from
    }
}

impl State {
    pub fn unsaved(mut self) -> State {
        self.lines.retain(|(_, raw), edit| memory::with(raw, 0, raw, Some(&edit.text)).is_some_and(|new| new != *raw));
        self.texts.retain(|_, whole| whole.dirty());
        self.saved = None;
        self
    }
}

pub(super) fn dirty(s: &App, file: &File) -> bool {
    state(s).entries.texts.get(file).is_some_and(Whole::dirty)
}

fn recall<'a>(s: &'a App, file: &File) -> Option<&'a Recall> {
    let known = read_of(s, file.bot.as_ref())?;
    match file {
        File { bot: None, topic: None } => Some(&known.you),
        File { bot: None, topic } => known.yours.iter().find(|f| f.topic == *topic),
        File { topic, .. } => known.files.iter().find(|f| f.topic == *topic),
    }
}

fn text_of(s: &App, file: &File) -> String {
    recall(s, file).map(|it| it.text.clone()).unwrap_or_default()
}

/// The memory was read again: a text that is open and untouched follows it.
pub(super) fn came(s: &mut App) {
    let open: Vec<File> = state(s).entries.texts.iter().filter(|(_, w)| !w.dirty()).map(|(f, _)| f.clone()).collect();
    for file in open {
        let now = text_of(s, &file);
        if let Some(whole) = mine(s).entries.texts.get_mut(&file).filter(|w| w.from != now) {
            *whole = Whole { open: whole.open, ..Whole::new(&now) };
        }
    }
}

pub(super) fn did(s: &mut App, file: File, change: Change, here: bool) {
    let name = file.name();
    match change {
        Change::Line { at, raw, text: Some(text) } => {
            let new = memory::with(&raw, 0, &raw, Some(&text)).unwrap_or_default();
            if here {
                mine(s).next = Some(key_of(&name, at, &new) + ".edit");
            }
            mine(s).entries.lines.remove(&(file, raw));
        }
        Change::Line { at, raw, text: None } => {
            let one = memory::one_line(raw.trim_start_matches(['-', '*', '+', ' ']));
            let back = put_back(file, Change::Back { at, raw });
            s.toast = Some(Toast::new(format!("Deleted from {name}"), one).action("Undo", back));
        }
        Change::Whole { from, text } if text.is_empty() && file.topic.is_some() => {
            mine(s).entries.texts.remove(&file);
            if here {
                gone(s, file.topic.as_ref());
            }
            let back = put_back(file, Change::Whole { from: String::new(), text: from });
            s.toast = Some(Toast::new(format!("Deleted {name}"), "").action("Undo", back));
        }
        Change::Whole { text, .. } if state(s).entries.texts.contains_key(&file) => {
            let now = text_of(s, &file);
            let entries = &mut mine(s).entries;
            if let Some(whole) = entries.texts.get_mut(&file) {
                // Words typed since stay, on top of what is there now.
                if whole.edit.text == text {
                    whole.edit = TextEdit::new(&now);
                }
                whole.from = now;
            }
            entries.saved = Some(file);
        }
        Change::Back { .. } | Change::Whole { .. } => {
            s.toast = Some(Toast::new(format!("Put back in {name}"), "").good());
        }
    }
}

/// Why this text would be refused for this file: a bot's have a limit each, and one for all together.
fn over(s: &App, file: &File, text: &str) -> Option<String> {
    let known = read_of(s, Some(file.bot.as_ref()?))?;
    let chars = memory::count(text);
    let cap = recall(s, file).map_or(0, |it| it.cap);
    if cap > 0 && chars > cap {
        return Some(length(chars, cap));
    }
    let others = known.files.iter().filter(|f| f.topic != file.topic).map(|f| f.chars);
    let total = others.sum::<u64>() + chars;
    let cap = known.cap.unwrap_or(0);
    (cap > 0 && total > cap).then(|| length(total, cap) + " across this bot")
}

fn length(chars: u64, cap: u64) -> String {
    format!("{} of {} characters", words::grouped(chars), words::grouped(cap))
}

fn meter(cx: &Cx<App>, label: &str, says: String, chars: u64, cap: u64) -> El {
    const WIDE: f32 = 56.0;
    let t = theme::of(cx);
    let full = chars > cap;
    let part = (chars as f32 / cap.max(1) as f32).clamp(0.04, 1.0);
    let bar = el().size(WIDE, 4.0).radius(2.0).fill(t.hairline);
    let bar = bar.child(el().size(WIDE * part, 4.0).radius(2.0).fill(if full { t.danger } else { t.accent }));
    let bar = bar.role("meter").label(label.to_string()).a11y_value(says.clone()).range_value(chars as f64, 0.0, cap as f64);
    let says = text(says).font(theme::sm()).color(if full { t.danger } else { t.quiet });
    row().items_center().gap(8.0).child(bar).child(says)
}

/// How full the file is, and for a bot's first one all of them together.
fn meters(s: &App, cx: &Cx<App>, file: &File) -> Option<El> {
    let it = recall(s, file)?;
    let open = state(s).entries.texts.get(file).filter(|w| w.open);
    let chars = open.map_or(it.chars, |w| memory::count(&w.edit.text));
    let own = meter(cx, &format!("How full {} is", file.name()), length(chars, it.cap), chars, it.cap);
    let own = match it.updated {
        Some(at) => own.help(format!("Changed {}", words::when(at.0, cx.uses_24_hour_time()))),
        None => own,
    };
    let known = read_of(s, file.bot.as_ref())?;
    let all = known.cap.filter(|cap| *cap > 0 && file.bot.is_some() && file.topic.is_none()).map(|cap| {
        let total = known.chars.unwrap_or_else(|| known.files.iter().map(|f| f.chars).sum());
        let total = (total + chars).saturating_sub(it.chars);
        meter(cx, "This bot's memory", length(total, cap) + " in all", total, cap)
    });
    Some(row().w_full().flex_wrap().gaps(4.0, 24.0).pb(8.0).child(own).children(all))
}

fn key_of(name: &str, at: usize, raw: &str) -> String {
    format!("line.{name}.{at}.{raw}")
}

/// Being edited, its place kept by what it said.
fn field_key(name: &str, raw: &str) -> String {
    format!("words.{name}.{raw}")
}

fn edit(s: &mut App, file: &File, line: &Line) {
    let mine = mine(s);
    mine.entries.lines.insert((file.clone(), line.raw.clone()), TextEdit::new(&line.text));
    mine.next = Some(field_key(&file.name(), &line.raw));
}

fn delete(s: &mut App, file: &File, line: &Line) {
    if live(s) {
        act(s, Act::Memory(file.clone(), Change::Line { at: line.at, raw: line.raw.clone(), text: None }));
    }
}

/// What this file's changes under way do to a line of it, the last first: its new words, or none to take it out.
fn coming<'a>(s: &'a App, file: &File, raw: &str) -> Option<&'a Option<String>> {
    s.screens.bots.doing.iter().rev().find_map(|act| match act {
        Act::Memory(of, Change::Line { raw: it, text, .. }) if of == file && it == raw => Some(text),
        _ => None,
    })
}

fn line_failed(s: &App, cx: &Cx<App>, file: &File, raw: &str) -> Option<El> {
    failed(s, cx, |act| matches!(act, Act::Memory(of, Change::Line { raw: it, .. }) if of == file && it == raw))
}

fn source(s: &App, cx: &Cx<App>, key: &str, line: &Line) -> Option<El> {
    let note = line.note.as_ref()?;
    let bot = s.bots.iter().find(|b| b.id == note.bot)?;
    let when = words::when(note.at.0, cx.uses_24_hour_time());
    let says = format!("Remembered by the lead · {when} in {}", bot.title);
    let id = bot.id.clone();
    let press = move |s: &mut App, tx: &mut Tx| {
        settings::close(s);
        go(s, Place::Tab(id.clone(), Tab::History), tx);
    };
    Some(glyph(cx, format!("{key}.source"), &icons::MESSAGE_SQUARE_TEXT, says.clone(), says, true, press))
}

fn line_row(s: &App, cx: &Cx<App>, file: &File, line: &Line) -> El {
    let t = theme::of(cx);
    let name = file.name();
    let key = key_of(&name, line.at, &line.raw);
    let fold = format!("line.{name}.{}", line.raw);
    let open = out(s, &fold);
    let small = |words: String| text(words).font(theme::xs()).color(t.quiet);
    let mut out = told(&key, &line.text, 1, open, flip(&fold));
    let by = line.by.as_ref().map(|a| a.by.as_ref().map(|p| p.name.clone()));
    match by {
        Some(who) if open => out = out.under(small(format!("From {}", who.as_deref().unwrap_or("the lead")))),
        Some(Some(who)) => out = out.end(small(who).truncate().max_w(120.0).pr(4.0)),
        _ => {}
    }
    if let Some(why) = line_failed(s, cx, file, &line.raw) {
        out = out.under(why);
    }
    if let Some(source) = source(s, cx, &key, line) {
        out = out.end(source);
    }
    let on = live(s);
    let (a, b) = ((file.clone(), line.clone()), (file.clone(), line.clone()));
    let both = a.clone();
    out.end(glyph(cx, format!("{key}.edit"), &icons::PENCIL, format!("Edit “{}”", line.text), "Edit", on, move |s: &mut App| edit(s, &a.0, &a.1)))
        .end(glyph(cx, format!("{key}.delete"), &icons::TRASH_2, format!("Delete “{}”", line.text), "Delete", on, move |s: &mut App| delete(s, &b.0, &b.1)))
        .menu(move || {
            let (a, b, c) = (both.clone(), both.clone(), both.1.text.clone());
            let all: Vec<Item> = vec![
                item("Edit", move |s, _| edit(s, &a.0, &a.1)).icon(&icons::PENCIL).disabled(!on).into(),
                item("Copy", move |_, tx| {
                    tx.copy(&c);
                })
                .icon(&icons::COPY)
                .into(),
                item("Delete", move |s, _| delete(s, &b.0, &b.1)).icon(&icons::TRASH_2).danger().disabled(!on).into(),
            ];
            all
        })
        .build(cx)
}

/// What saving this entry's edit would do, when it can be saved.
fn savable(s: &App, file: &File, at: usize, raw: &str) -> Option<Act> {
    let typed = &state(s).entries.lines.get(&(file.clone(), raw.to_string()))?.text;
    let text = memory::one_line(typed);
    let now = text_of(s, file);
    let new = memory::with(&now, at, raw, Some(&text))?;
    let may = live(s) && !text.is_empty() && new != now && over(s, file, &new).is_none() && coming(s, file, raw).is_none();
    may.then(|| Act::Memory(file.clone(), Change::Line { at, raw: raw.into(), text: Some(text) }))
}

/// An entry being edited; `at` is where it is in the file, none once it is gone.
fn line_editor(s: &App, cx: &Cx<App>, file: &File, at: Option<usize>, raw: &str, edit: &TextEdit) -> El {
    let t = theme::of(cx);
    let name = file.name();
    let busy = coming(s, file, raw).is_some();
    let of = (file.clone(), raw.to_string());
    let (a, b, c) = (of.clone(), of.clone(), of);
    let save = move |s: &mut App, _: &mut Tx| {
        if let Some(change) = at.and_then(|at| savable(s, &a.0, at, &a.1)) {
            act(s, change);
        }
    };
    let stop = move |s: &mut App| {
        let back = at.map(|at| key_of(&b.0.name(), at, &b.1) + ".edit");
        s.screens.bots.failed.retain(|(act, _)| !matches!(act, Act::Memory(of, Change::Line { raw, .. }) if *of == b.0 && *raw == b.1));
        mine(s).entries.lines.remove(&b);
        mine(s).next = back;
    };
    let escape = stop.clone();
    let at_edit = edit_access(move |s: &mut App| mine(s).entries.lines.entry(c.clone()).or_default());
    let field = grow(cx, field_key(&name, raw), format!("Edit the entry in {name}"), edit, (1, 8), theme::md(), at_edit, |field| {
        field.return_inserts_newline(false).on_submit(save.clone()).on_input_key(move |s: &mut App, e: &KeyEvent, _: &mut Tx| {
            let out = e.key == Key::Escape;
            if out {
                escape(s);
            }
            out
        })
    });
    let mut out = rune::col().w_full().gap(8.0).py(8.0).role("listitem").label(edit.text.clone()).child(field);
    if at.is_none() {
        let words = format!("{name} changed, and this entry is no longer in it. Copy what you need, or cancel.");
        out = out.child(notice(cx, Tone::Warning, words, None));
    }
    let now = text_of(s, file);
    let new = at.and_then(|at| memory::with(&now, at, raw, Some(&edit.text)));
    if let Some(full) = new.and_then(|new| over(s, file, &new)) {
        let words = format!("{full}. Over the limit: shorten this or cut another entry.");
        out = out.child(text(words).font(theme::sm()).color(t.danger).wrap().role("status"));
    }
    let ready = at.is_some_and(|at| savable(s, file, at, raw).is_some());
    let button = kit::button(cx, format!("save.{name}.{raw}"), if busy { "Saving…" } else { "Save" }, Kind::Primary, save);
    let cancel = kit::button(cx, format!("cancel.{name}.{raw}"), "Cancel", Kind::Secondary, stop).disabled(busy);
    out.children(line_failed(s, cx, file, raw))
        .child(row().gap(8.0).child(button.busy(busy).disabled(!ready && !busy).build()).child(cancel.build()))
}

/// The lines up to the `n`th entry, with the headings over them.
fn first(lines: &[Line], n: usize) -> &[Line] {
    let mut entries = 0;
    let end = lines.iter().position(|l| {
        let over = entries == n;
        entries += usize::from(!l.heading);
        over
    });
    &lines[..end.unwrap_or(lines.len())]
}

fn lines(s: &App, cx: &Cx<App>, file: &File) -> Vec<El> {
    let t = theme::of(cx);
    let name = file.name();
    let all = recall(s, file).map(memory::lines).unwrap_or_default();
    // Drafts of entries that are gone, first.
    let drafts = &state(s).entries.lines;
    let lone = drafts.iter().filter(|((of, raw), _)| of == file && !all.iter().any(|l| l.raw == *raw) && coming(s, file, raw).is_none());
    let mut out: Vec<El> = lone.map(|((_, raw), edit)| line_editor(s, cx, file, None, raw, edit)).collect();
    // One that is on its way out is out.
    let all: Vec<Line> = all.into_iter().filter(|l| !matches!(coming(s, file, &l.raw), Some(None))).collect();
    if all.is_empty() {
        if out.is_empty() {
            out.push(note(cx, "Nothing remembered yet."));
        }
        return out;
    }
    let search = typed(s);
    let edited = |l: &Line| drafts.contains_key(&(file.clone(), l.raw.clone()));
    let found: Vec<Line> = if search.is_empty() {
        all
    } else {
        all.into_iter().filter(|l| !l.heading && (memory::has(&l.text, search) || edited(l))).collect()
    };
    if found.is_empty() {
        out.push(note(cx, "No entry here matches."));
        return out;
    }
    let count = found.iter().filter(|l| !l.heading).count();
    let fold = format!("all.{name}");
    let folds = search.is_empty() && count > FIRST + 2;
    let whole = super::memory::out(s, &fold);
    let shown = if folds && !whole { first(&found, FIRST) } else { &found };
    let mut editing: Vec<&str> = Vec::new();
    let rows = shown.iter().map(|line| {
        if line.heading {
            let words = text(line.text.clone()).font(theme::sm().medium()).color(t.quiet).wrap();
            return row().w_full().pt(8.0).pb(2.0).role("listitem").child(words);
        }
        // Two that say the same have one editor.
        let edit = drafts.get(&(file.clone(), line.raw.clone())).filter(|_| !editing.contains(&line.raw.as_str()));
        match edit {
            Some(edit) => {
                editing.push(&line.raw);
                line_editor(s, cx, file, Some(line.at), &line.raw, edit)
            }
            None => line_row(s, cx, file, line),
        }
    });
    let rows: Vec<El> = rows.collect();
    out.push(list(format!("Entries of {name}"), rows));
    if folds {
        out.push(rest(cx, format!("{fold}.rest"), format!("Show all {count}"), whole, flip(&fold)));
    }
    out
}

fn whole(s: &App, cx: &Cx<App>, file: &File, it: &Whole) -> Vec<El> {
    let t = theme::of(cx);
    let name = file.name();
    let now = text_of(s, file);
    let busy = s.screens.bots.doing.iter().any(|act| matches!(act, Act::Memory(of, Change::Whole { .. }) if of == file));
    let (a, b, c, d) = (file.clone(), file.clone(), file.clone(), file.clone());
    let at = edit_access(move |s: &mut App| {
        let texts = &mut mine(s).entries.texts;
        &mut texts.entry(a.clone()).or_insert_with(|| Whole::new("")).edit
    });
    let label = format!("All of {name}");
    let field = grow(cx, format!("text.{name}"), label.clone(), &it.edit, (4, 20), written(), at, |field| field);
    let mut out = vec![labeled(cx, &label, field)];
    let full = over(s, file, &it.edit.text);
    if let Some(full) = &full {
        let words = format!("{full}. Over the limit: merge or cut entries before saving.");
        out.push(text(words).font(theme::sm()).color(t.danger).wrap().role("status"));
    }
    let dirty = it.dirty();
    let newer = now.clone();
    if dirty && now != it.from && !busy {
        let take = kit::button(cx, format!("take.{name}"), "Take the new text", Kind::Secondary, move |s: &mut App| {
            mine(s).entries.texts.insert(b.clone(), Whole::new(&newer));
        });
        let words = format!("{name} changed since you opened it. Saving puts your text in its place.");
        out.push(notice(cx, Tone::Warning, words, Some(take.build())));
    }
    out.extend(failed(s, cx, |act| matches!(act, Act::Memory(of, Change::Whole { .. }) if of == file)));
    let (from, typed) = (now.clone(), it.edit.text.clone());
    let save = kit::button(cx, format!("save.{name}"), if busy { "Saving…" } else { "Save" }, Kind::Primary, move |s: &mut App| {
        act(s, Act::Memory(c.clone(), Change::Whole { from: from.clone(), text: typed.clone() }));
    });
    let ready = dirty && full.is_none() && live(s);
    let mut foot = row().w_full().items_center().gap(8.0).child(save.busy(busy).disabled(!ready && !busy).build());
    if dirty && !busy {
        let (of, now) = (d.clone(), now.clone());
        foot = foot.child(kit::button(cx, format!("discard.{name}"), "Discard changes", Kind::Secondary, move |s: &mut App| {
            mine(s).entries.texts.insert(of.clone(), Whole::new(&now));
        }).build());
    } else if !dirty && state(s).entries.saved.as_ref() == Some(file) {
        foot = foot.child(text("Saved. New sessions get it.").font(theme::sm()).color(t.quiet).role("status"));
    }
    if file.topic.is_some() {
        let gone = move |s: &mut App| {
            act(s, Act::Memory(d.clone(), Change::Whole { from: now.clone(), text: String::new() }));
        };
        let button = words_button(cx, format!("delete.{name}"), format!("Delete {name}"), Tone::Danger, live(s) && !busy, gone);
        foot = foot.child(el().grow(1.0)).child(button);
    }
    out.push(foot);
    vec![rune::col().w_full().gap(12.0).pt(4.0).pb(10.0).children(out)]
}

pub(super) fn card_of(s: &App, cx: &Cx<App>, file: &File, title: &str, hint: Option<&str>, reveal: Option<&'static str>) -> El {
    let name = file.name();
    let text = state(s).entries.texts.get(file);
    let open = text.filter(|w| w.open);
    let label = match text {
        Some(it) if it.open => "Show entries",
        Some(it) if it.dirty() => "Edit as text (unsaved)",
        _ => "Edit as text",
    };
    let of = file.clone();
    let press = move |s: &mut App| {
        let now = text_of(s, &of);
        let mine = mine(s);
        mine.entries.saved = None;
        match mine.entries.texts.get_mut(&of) {
            Some(it) if it.dirty() => it.open = !it.open,
            Some(_) => {
                mine.entries.texts.remove(&of);
            }
            None => {
                mine.entries.texts.insert(of.clone(), Whole::new(&now));
                mine.next = Some(format!("text.{}", of.name()));
            }
        }
    };
    let mut out = card(cx, title).aside(words_button(cx, format!("text.{name}.open"), label, Tone::Quiet, true, press));
    if let Some(name) = reveal {
        out = out.reveal(name);
    }
    if let Some(hint) = hint {
        let name = if title == name || file.bot.is_none() { String::new() } else { format!("{name} · ") };
        out = out.hint(name + hint);
    }
    let out = out.children(meters(s, cx, file));
    match open {
        Some(it) => out.children(whole(s, cx, file, it)).into(),
        None => out.children(lines(s, cx, file)).into(),
    }
}
