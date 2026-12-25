//! The composer's `/`: a model for the work, picked by its name, then its effort and speed. "/opus high fast" finds it
//! in one go. What is picked stands in the words as one piece and goes with the message (today's `ModelPicker.tsx`).

use std::ops::Range;

use link::calls::models::{Chip as Model, Preset};
use link::model::Chip;
use rune::{Align, Cx, El, Key, KeyEvent, Side, TextEdit, Tx, col, row, text};

use super::{composer, names};
use crate::State;
use crate::icons::{self, icon};
use crate::screens::models::{self, words};
use crate::theme::{self, Weight};

const LIST: &str = "slash";
/// The hub takes no more in one message.
const MOST: usize = 32;

#[derive(Clone, Debug, PartialEq)]
enum Step {
    Models,
    Effort(Preset),
    Speed(Preset),
}

/// The list while it is open: the `/` and what was typed after it, and what of that this step still looks for.
pub(super) struct Slash {
    at: Range<usize>,
    /// The words at `at`, to tell what is typed on from what is put in their place.
    was: String,
    query: String,
    step: Step,
    picked: usize,
}

#[derive(Debug)]
struct Row {
    group: String,
    title: String,
    detail: Option<String>,
    chip: Preset,
    /// Where it leads, and what was typed on for there; none when it is the whole pick.
    next: Option<(Step, String)>,
}

/// "Opus 5.6 high fast".
fn label(all: &[Model], chip: &Preset) -> String {
    let named = all.iter().find(|m| m.model == chip.model).map(|m| {
        let own = words::name(m, all);
        let twins = all.iter().filter(|x| words::name(*x, all) == own).count() > 1;
        if m.on.is_some() && twins { words::name_from(m, all) } else { own.to_string() }
    });
    let mut out = named.unwrap_or_else(|| words::unlisted(&chip.model).to_string());
    for more in [chip.level.as_ref().map(|l| l.as_str()), chip.speed.as_ref().map(|s| s.as_str())].into_iter().flatten() {
        out = format!("{out} {more}");
    }
    out
}

fn has(label: &str, word: &str) -> bool {
    label.to_lowercase().contains(word)
}

/// Whether the model goes at such a speed: its usual one counts where it has others.
fn goes(m: &Model, word: &str) -> bool {
    !m.speeds.is_empty() && (has("standard", word) || m.speeds.iter().any(|s| has(s.as_str(), word)))
}

fn rows(step: &Step, query: &str, all: &[Model], presets: &[Preset]) -> Vec<Row> {
    let query = query.trim().to_lowercase();
    let typed: Vec<&str> = query.split_whitespace().collect();
    let word = |n: usize| typed.get(n).copied().unwrap_or_default();
    let mut out = Vec::new();
    let chip = match step {
        Step::Models => {
            for p in presets.iter().filter(|p| words::offered(all, p)) {
                let detail = label(all, p);
                let whole = format!("{} {detail}", p.name);
                if typed.iter().all(|w| has(&whole, w)) {
                    let group = "Presets".to_string();
                    out.push(Row { group, title: p.name.clone(), detail: Some(detail), chip: p.clone(), next: None });
                }
            }
            out.extend(all.iter().filter_map(|m| model(m, all, &typed)));
            return out;
        }
        Step::Effort(chip) | Step::Speed(chip) => chip,
    };
    let Some(m) = all.iter().find(|m| m.model == chip.model) else {
        return out;
    };
    let of = |what: &str| format!("{} — {what}", label(all, chip));
    if let Step::Effort(_) = step {
        let fits = typed.len() < 2 || typed.len() == 2 && goes(m, word(1));
        for level in m.levels.iter().map(Some).chain([None]) {
            let title = level.map_or("Skip", |l| l.as_str());
            if fits && has(title, word(0)) {
                let chip = Preset { level: level.cloned(), ..chip.clone() };
                let on = typed.get(1..).unwrap_or_default().join(" ");
                let next = (!m.speeds.is_empty()).then(|| (Step::Speed(chip.clone()), on));
                out.push(Row { group: of("Effort"), title: title.into(), detail: None, chip, next });
            }
        }
    } else {
        for speed in std::iter::once(None).chain(m.speeds.iter().map(Some)) {
            let title = speed.map_or("Standard", |s| s.as_str());
            if has(title, &query) {
                let chip = Preset { speed: speed.cloned(), ..chip.clone() };
                out.push(Row { group: of("Speed"), title: title.into(), detail: None, chip, next: None });
            }
        }
    }
    out
}

/// A model whose name begins what was typed; the words after it are its effort and its speed.
fn model(m: &Model, all: &[Model], typed: &[&str]) -> Option<Row> {
    let names = match &m.on {
        Some(on) => format!("{} {} {} {}", m.name, on.model, on.name, on.maker.as_deref().unwrap_or_default()),
        None => format!("{} {}", m.name, m.model),
    };
    let own = typed.iter().take_while(|w| has(&names, w)).count();
    if own == 0 && !typed.is_empty() {
        return None;
    }
    let rest = &typed[own..];
    let first = rest.first().copied().unwrap_or_default();
    let chip = Preset { name: String::new(), model: m.model.clone(), level: None, speed: None };
    let step = if m.levels.iter().any(|l| has(l.as_str(), first)) {
        if rest.len() > 2 || rest.get(1).is_some_and(|w| !goes(m, w)) {
            return None;
        }
        Some(Step::Effort(chip.clone()))
    } else if rest.len() < 2 && goes(m, first) {
        Some(Step::Speed(chip.clone()))
    } else if rest.is_empty() {
        None
    } else {
        return None;
    };
    Some(Row {
        group: m.on.as_ref().map_or("Models".into(), |on| on.name.clone()),
        title: words::name(m, all).into(),
        detail: None,
        chip,
        next: step.map(|step| (step, rest.join(" "))),
    })
}

/// The list is open, or about to be: its models are wanted.
pub(crate) fn wanted(s: &State) -> bool {
    s.screens.chat.slash.is_some()
}

/// The open list's rows; none until the workspace has said what it offers.
fn offer(s: &State) -> Option<(&Slash, Vec<Row>)> {
    let chat = &s.screens.chat;
    let open = chat.slash.as_ref()?;
    let here = chat.edit.focused && chat.of == s.open && super::live(s);
    let (all, presets) = models::offered(s).filter(|_| here)?;
    let rows = rows(&open.step, &open.query, all, presets);
    (!rows.is_empty()).then_some((open, rows))
}

/// The words changed from `was`: a `/` that starts a word opens the list, what is typed on looks in it.
pub(super) fn typed(s: &mut State, was: usize) {
    let may = super::live(s) && s.features.iter().any(|f| f == "ai_chips");
    let chat = &mut s.screens.chat;
    let (edit, end) = (&chat.edit, chat.edit.focus);
    let before = edit.text.get(..end).filter(|_| may && edit.anchor == end);
    let Some(before) = before else {
        chat.slash = None;
        return;
    };
    let slashed = edit.text.len() == was + 1 && before.ends_with('/');
    let Some(mut open) = chat.slash.take().filter(|_| !slashed) else {
        let words = before.strip_suffix('/').filter(|_| slashed);
        if words.is_some_and(|w| w.chars().next_back().is_none_or(char::is_whitespace)) {
            chat.slash = Some(Slash { at: end - 1..end, was: "/".into(), query: String::new(), step: Step::Models, picked: 0 });
        }
        return;
    };
    let Some(words) = before.get(open.at.start..).filter(|w| w.starts_with('/')) else {
        return;
    };
    if let Some(more) = words.strip_prefix(&*open.was) {
        open.query.push_str(more);
    } else if let Some(gone) = open.was.strip_prefix(words) {
        let left = open.query.len().saturating_sub(gone.len());
        open.query.truncate(open.query.floor_char_boundary(left));
    } else {
        // Corrected or pasted over: other words, looked for from the start.
        (open.step, open.query) = (Step::Models, words[1..].into());
    }
    open.was = words.into();
    open.at.end = end;
    open.picked = 0;
    // Nothing is meant by it: it is a slash. What a workspace without models would offer isn't known to be nothing.
    let nothing = models::offered(s).is_some_and(|(all, presets)| {
        !all.is_empty() && rows(&open.step, &open.query, all, presets).is_empty()
    });
    s.screens.chat.slash = (!nothing).then_some(open);
}

/// The caret went elsewhere.
pub(super) fn moved(s: &mut State) {
    let chat = &mut s.screens.chat;
    let edit = &chat.edit;
    let here = |o: &Slash| edit.anchor == o.at.end && edit.focus == o.at.end;
    if chat.slash.as_ref().is_some_and(|o| !here(o)) {
        chat.slash = None;
    }
}

/// The keys that are the list's while it is open.
pub(super) fn key(s: &mut State, e: &KeyEvent, tx: &mut Tx) -> bool {
    if matches!(e.key, Key::Left | Key::Right | Key::Home | Key::End) {
        s.screens.chat.slash = None;
    }
    let Some((open, rows)) = offer(s) else {
        return false;
    };
    let n = rows.len();
    let picked = open.picked.min(n - 1);
    let to = match e.key {
        Key::Down => (picked + 1) % n,
        Key::Up => (picked + n - 1) % n,
        Key::Enter | Key::Tab if !e.mods.shift => {
            pick(s, picked);
            0
        }
        Key::Escape => {
            s.screens.chat.slash = None;
            return true;
        }
        _ => return false,
    };
    if let Some(open) = &mut s.screens.chat.slash {
        open.picked = to;
        tx.scroll_into_view(row_key(to));
    }
    true
}

fn pick(s: &mut State, i: usize) {
    let Some((open, rows)) = offer(s) else { return };
    let (at, was, row) = (open.at.clone(), open.was.clone(), rows.into_iter().nth(i));
    let Some(row) = row else { return };
    if let Some((step, query)) = row.next {
        s.screens.chat.slash = Some(Slash { at, was, query, step, picked: 0 });
        return;
    }
    let label = models::offered(s).map(|(all, _)| label(all, &row.chip)).unwrap_or_default();
    let chat = &mut s.screens.chat;
    chat.slash = None;
    let full = chips(&chat.edit).len() >= MOST;
    if !full {
        let spaced = chat.edit.text[at.end..].starts_with(char::is_whitespace);
        chat.edit.undo_group(|e| {
            e.replace_with_pill(at.clone(), id(&row.chip), &label);
            if spaced {
                e.set_caret(at.start + label.len());
            } else {
                e.insert(" ");
            }
        });
    }
    composer::typed(s);
    if full && let Some(with) = composer::with(s) {
        with.error = Some(format!("A message can have up to {MOST} model picks."));
    }
}

fn id(chip: &Preset) -> String {
    let level = chip.level.as_ref().map_or("", |l| l.as_str());
    let speed = chip.speed.as_ref().map_or("", |s| s.as_str());
    pill(&chip.model, level, speed)
}

fn pill(model: &str, level: &str, speed: &str) -> String {
    format!("model/{level}/{speed}/{model}")
}

/// The models picked in the words, in order.
pub(super) fn chips(edit: &TextEdit) -> Vec<Chip> {
    let some = |word: &str| (!word.is_empty()).then(|| word.to_string());
    let one = |(at, id): (Range<usize>, &str)| {
        let mut parts = id.strip_prefix("model/")?.splitn(3, '/');
        let (level, speed, model) = (parts.next()?, parts.next()?, parts.next()?);
        Some(Chip { at, model: model.into(), level: some(level), speed: some(speed) })
    };
    let mut out: Vec<Chip> = edit.pills().filter_map(|(at, id)| one((at, id))).collect();
    out.sort_by_key(|c| c.at.start);
    out
}

/// The pieces they are in the words to write on.
pub(super) fn marks(words: &str, chips: &[Chip]) -> impl Iterator<Item = (Range<usize>, String)> {
    let there = |c: &&Chip| words.get(c.at.clone()).is_some_and(|w| !w.is_empty());
    chips.iter().filter(there).map(|c| {
        let or = |word: &Option<String>| word.clone().unwrap_or_default();
        (c.at.clone(), pill(&c.model, &or(&c.level), &or(&c.speed)))
    })
}

fn row_key(i: usize) -> String {
    format!("{LIST}.{i}")
}

/// What the field says of its list to a screen reader.
pub(super) fn tell(s: &State, field: El) -> El {
    match offer(s) {
        Some((open, rows)) => field.controls(LIST).active_descendant(row_key(open.picked.min(rows.len() - 1))),
        None => field,
    }
}

/// The list over the box.
pub(super) fn list(s: &State, cx: &mut Cx<State>, l: &super::Look, wide: f32) -> Option<El> {
    let t = l.t;
    let (open, rows) = offer(s)?;
    let picked = open.picked.min(rows.len() - 1);
    let high = (cx.window_size().1 * 0.42).min(300.0);
    let mut out = names::frame(t, LIST, "Model picker", (wide * 0.94).min(320.0), high);
    let mut before: Option<&str> = None;
    for (n, r) in rows.iter().enumerate() {
        if before != Some(&r.group) {
            let head = text(r.group.clone()).font(theme::xs().medium()).color(t.quiet).truncate();
            let head = row().w_full().px(8.0).pt(if n > 0 { 8.0 } else { 4.0 }).pb(2.0).child(head);
            let gap = (n > 0).then(|| names::rule(t));
            out = out.children(gap).child(head);
            before = Some(&r.group);
        }
        let point = move |s: &mut State| {
            if let Some(open) = &mut s.screens.chat.slash {
                open.picked = n;
            }
        };
        let says = r.detail.as_ref().map_or(r.title.clone(), |d| format!("{}, {d}", r.title));
        let line = names::line(t, row_key(n), n == picked, point, move |s: &mut State| pick(s, n))
            .label(says)
            .min_h(30.0)
            .px(8.0)
            .py(3.0)
            .items_center()
            .child(text(r.title.clone()).font(theme::sm()).color(t.text).truncate().min_w(0.0))
            .children(r.detail.as_ref().map(|d| {
                text(d.clone()).font(theme::xs()).color(t.quiet).truncate().min_w(0.0)
            }));
        let on = r.next.is_some().then(|| {
            col().grow(1.0).items_end().child(icon(&icons::CHEVRON_RIGHT, 14.0, t.quiet))
        });
        out = out.child(line.children(on));
    }
    let out = out.anchored_fit(names::OVER, Side::Top, Align::Start, 4.0);
    Some(t.menu_lift(out).transition(theme::pop(cx.is_reduced_motion())).instant_changes())
}

#[cfg(test)]
mod tests {
    use link::calls::models::{Effort, On, Speed};

    use super::*;

    fn models() -> Vec<Model> {
        let all = vec![Effort::Low, Effort::High];
        let at = |id: &str, name: &str| On { id: id.into(), name: name.into(), model: "acme/kimi-k3".into(), maker: None };
        let one = |model: &str, name: &str, on, levels, speeds| Model { model: model.into(), name: name.into(), on, levels, speeds };
        vec![
            one("claude-opus-5-6", "Opus 5.6", None, all.clone(), vec![Speed::Fast]),
            one("claude-haiku-5-5", "Haiku 5.5", None, Vec::new(), Vec::new()),
            one("@k3x9m2pq/acme/kimi-k3", "acme/kimi-k3", Some(at("k3x9m2pq", "Acme")), all.clone(), Vec::new()),
            one("@a1b2c3d4/acme/kimi-k3", "acme/kimi-k3", Some(at("a1b2c3d4", "Other")), all, Vec::new()),
        ]
    }

    #[test]
    fn one_line_of_words_narrows_the_model_its_effort_and_its_speed() {
        let all = models();
        let mine = Preset { name: "Deep".into(), model: "claude-opus-5-6".into(), level: Some(Effort::High), speed: None };
        let gone = Preset { name: "Gone".into(), model: "claude-opus-4".into(), level: None, speed: None };
        let presets = [mine, gone];
        let titles = |step: &Step, query: &str| rows(step, query, &all, &presets).into_iter().map(|r| r.title).collect::<Vec<_>>();
        assert_eq!(titles(&Step::Models, ""), ["Deep", "Opus 5.6", "Haiku 5.5", "kimi-k3", "kimi-k3"]);
        assert_eq!(titles(&Step::Models, "opus hi"), ["Deep", "Opus 5.6"]);
        assert_eq!(titles(&Step::Models, "haiku high"), [""; 0], "it has no effort");
        assert_eq!(titles(&Step::Models, "acme"), ["kimi-k3", "kimi-k3"]);
        assert_eq!(titles(&Step::Models, "usr"), [""; 0]);
        // The words after the name go on into the next steps.
        let opus = rows(&Step::Models, "opus high fast", &all, &presets).remove(0);
        let (step, query) = opus.next.expect("its effort");
        let high = rows(&step, &query, &all, &presets).remove(0);
        assert_eq!((high.title.as_str(), high.group.as_str()), ("high", "Opus 5.6 — Effort"));
        let (step, query) = high.next.expect("its speed");
        let fast = rows(&step, &query, &all, &presets);
        assert_eq!(fast.len(), 1);
        assert_eq!((label(&all, &fast[0].chip).as_str(), fast[0].next.is_none()), ("Opus 5.6 high fast", true));
        let twin = Preset { name: String::new(), model: all[2].model.clone(), level: None, speed: None };
        assert_eq!(label(&all, &twin), "kimi-k3 from Acme");
    }

    /// Spelling, an input method or a paste may change what stands before the caret, its letters longer than before.
    #[test]
    fn words_put_in_place_of_what_was_typed_are_looked_for_as_they_stand() {
        let live = link::model::Conn::Live { hub: String::new(), protocol: link::PROTOCOL };
        let mut s = State { conn: live, features: vec!["ai_chips".into()], ..State::default() };
        let mut write = |from: &str, to: &str| {
            s.screens.chat.edit = TextEdit::new(to);
            s.screens.chat.edit.set_caret(to.len());
            typed(&mut s, from.len());
            s.screens.chat.slash.as_ref().map(|open| (open.at.clone(), open.query.clone()))
        };
        assert_eq!(write("é ", "é /"), Some((3..4, String::new())));
        assert_eq!(write("é /", "é /caf"), Some((3..7, "caf".into())));
        assert_eq!(write("é /caf", "é /c—f"), Some((3..9, "c—f".into())));
        assert_eq!(write("é /c—f", "é /c—"), Some((3..8, "c—".into())));
        assert_eq!(write("é /c—", "é /opus"), Some((3..8, "opus".into())), "as long as before");
        assert_eq!(write("é /opus", "e—/opus"), None, "its slash isn't where it was");
    }
}
