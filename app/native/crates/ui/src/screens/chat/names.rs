//! The composer's `@` and `$`: a list of whom and which skill the word at the caret can mean, and the names a message
//! carries. The rules are today's app's (`shared/mentionPicker.ts`, `shared/mentionRuns.ts`, `chat/skillPickerModel.ts`).

use std::ops::Range;

use link::calls::names::{Ask, Heard, One, Skill};
use link::model::{BotId, Chip, Mention, Named};
use rune::{Align, Cx, El, Key, KeyEvent, PillStyle, PointerPress, Side, TextEdit, Tx, col, el, row, text};

use super::{bubble, composer, slash};
use crate::State;
use crate::kit;
use crate::theme::{self, Theme, Weight, radius};

/// The top edge of the box, which the list stands over.
pub(super) const OVER: &str = "composer.box";
const LIST: &str = "names";
/// Names are short: a longer run after an `@` is the sentence.
const LONGEST: usize = 60;
const SKILLS: usize = 6;
/// The hub takes no more in one message.
const MOST: usize = 20;
const MOST_SKILLS: usize = 8;

/// What this bot's chat can name, and where the list over the box stands.
#[derive(Default)]
pub(super) struct Names {
    people: Vec<One>,
    skills: Vec<Skill>,
    picked: usize,
    /// The word the list was read for, by where it starts; and the one it was closed over.
    read: Option<(char, usize)>,
    shut: Option<(char, usize)>,
    /// The skills were asked for.
    asked: bool,
}

/// The word at the caret: its sign, where it stands and what was typed of the name.
#[derive(Clone, Debug, PartialEq)]
struct Word<'a> {
    sign: char,
    at: Range<usize>,
    typed: &'a str,
}

fn word(edit: &TextEdit) -> Option<Word<'_>> {
    let caret = edit.focus;
    if edit.anchor != caret {
        return None;
    }
    let before = edit.text.get(..caret)?;
    let chosen = |at: usize| edit.pills().any(|(r, _)| r.contains(&at));
    let skill = before.rfind('$').filter(|at| before[..*at].chars().next_back().is_none_or(char::is_whitespace));
    if let Some(at) = skill {
        let typed = &before[at + 1..];
        if typed.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') {
            return Some(Word { sign: '$', at: at..caret, typed });
        }
    }
    let at = before.rfind('@').filter(|at| opens(before, *at) && !chosen(*at))?;
    let typed = &before[at + 1..];
    let name = typed.chars().count() <= LONGEST && !typed.contains(['\n', '\r']) && !typed.contains("  ");
    name.then_some(Word { sign: '@', at: at..caret, typed })
}

/// A name starts a line or a word; an address's `@` is none.
fn opens(words: &str, at: usize) -> bool {
    let before = words[..at].chars().next_back();
    before.is_none_or(|c| c.is_whitespace() || "([{\"'/".contains(c))
}

/// Those a typed start can mean, by place: the whole name starts so, then one of its words, then anywhere in it.
fn meant(all: &[One], typed: &str) -> Vec<usize> {
    let typed = typed.trim().to_lowercase();
    let rank = |one: &One| {
        let name = one.is.name.to_lowercase();
        let apart = |c: char| c.is_whitespace() || "._-".contains(c);
        if name.starts_with(&typed) {
            Some(0)
        } else if name.split(apart).any(|w| w.starts_with(&typed)) {
            Some(1)
        } else {
            name.contains(&typed).then_some(2)
        }
    };
    let mut out: Vec<_> = all.iter().enumerate().filter_map(|(i, o)| Some((!is_bot(o), rank(o)?, i))).collect();
    out.sort_by_cached_key(|(person, rank, i)| (*person, *rank, all[*i].is.name.to_lowercase()));
    out.into_iter().map(|(.., i)| i).collect()
}

fn is_bot(one: &One) -> bool {
    matches!(one.is.who, Named::Bot(_))
}

fn known(all: &[Skill], typed: &str) -> Vec<usize> {
    let mut out: Vec<usize> = (0..all.len()).filter(|i| all[*i].name.contains(typed)).collect();
    out.sort_by_key(|i| !all[*i].name.starts_with(typed));
    out.truncate(SKILLS);
    out
}

/// The word and what the list offers for it, while it is open.
fn offer(s: &State) -> Option<(Word<'_>, Vec<usize>)> {
    let chat = &s.screens.chat;
    let names = &chat.names;
    let word = word(&chat.edit).filter(|_| chat.edit.focused)?;
    if chat.of != s.open || names.shut == Some((word.sign, word.at.start)) {
        return None;
    }
    let all = if word.sign == '@' { meant(&names.people, word.typed) } else { known(&names.skills, word.typed) };
    (!all.is_empty()).then_some((word, all))
}

/// The words or the caret have moved.
pub(super) fn moved(s: &mut State) {
    let Some(bot) = s.open.clone() else { return };
    let served = s.features.iter().any(|f| f == "chat_mentions");
    let chat = &mut s.screens.chat;
    let now = word(&chat.edit).map(|w| (w.sign, w.at.start));
    let names = &mut chat.names;
    names.picked = 0;
    if names.shut != now {
        names.shut = None;
    }
    let begun = now.filter(|_| names.read != now).map(|(sign, _)| sign);
    if begun.is_some() {
        names.read = now;
    }
    names.asked &= begun != Some('$');
    if begun == Some('@') && served {
        s.send(Ask::Names(bot).into());
    }
    wanted(s);
}

/// The skills, for a `$name` in the words: a pasted one counts too, wherever it stands, and a draft's.
pub(super) fn wanted(s: &mut State) {
    let chat = &mut s.screens.chat;
    if !chat.names.asked
        && chat.edit.text.contains('$')
        && let Some(bot) = s.open.clone()
    {
        chat.names.asked = true;
        s.send(Ask::Skills(bot).into());
    }
}

/// There is a connection: what was asked without one had no answer.
pub(super) fn again(s: &mut State) {
    s.screens.chat.names.asked = false;
    wanted(s);
}

pub(super) fn heard(s: &mut State, heard: Heard) {
    let chat = &mut s.screens.chat;
    match heard {
        Heard::Names(bot, all) if chat.of.as_ref() == Some(&bot) => chat.names.people = all,
        Heard::Skills(bot, all) if chat.of.as_ref() == Some(&bot) => chat.names.skills = all,
        _ => return,
    }
    chat.names.picked = 0;
}

/// The keys that are the list's while it is open.
pub(super) fn key(s: &mut State, e: &KeyEvent, tx: &mut Tx) -> bool {
    if e.mods.shift || e.mods.alt || e.mods.cmd || e.mods.ctrl {
        return false;
    }
    let Some((word, all)) = offer(s) else {
        return false;
    };
    let (n, shut) = (all.len(), (word.sign, word.at.start));
    let names = &mut s.screens.chat.names;
    match e.key {
        Key::Down => names.picked = (names.picked + 1) % n,
        Key::Up => names.picked = (names.picked + n - 1) % n,
        Key::Enter | Key::Tab => {
            let i = names.picked.min(n - 1);
            pick(s, i);
            return true;
        }
        Key::Escape => names.shut = Some(shut),
        _ => return false,
    }
    tx.scroll_into_view(row_key(names.picked));
    true
}

/// Puts the name in the word's place: a skill as words, whom it names as one piece.
fn pick(s: &mut State, i: usize) {
    let Some((word, all)) = offer(s) else { return };
    let Some(&i) = all.get(i) else { return };
    let (sign, at) = (word.sign, word.at);
    let chat = &mut s.screens.chat;
    let name = match sign {
        '@' => format!("@{}", chat.names.people[i].is.name),
        _ => format!("${}", chat.names.skills[i].name),
    };
    let who = (sign == '@').then(|| id(&chat.names.people[i].is.who));
    let spaced = chat.edit.text[at.end..].starts_with(' ');
    chat.edit.undo_group(|e| {
        match who {
            Some(id) => e.replace_with_pill(at.clone(), id, &name),
            None => {
                e.set_selection(at.start, at.end);
                e.insert(&name);
            }
        }
        if spaced {
            e.set_caret(at.start + name.len() + 1);
        } else {
            e.insert(" ");
        }
    });
    composer::typed(s);
}

pub(super) fn id(who: &Named) -> String {
    match who {
        Named::Bot(bot) => format!("bot/{}/{}", bot.machine, bot.project),
        Named::Person(id) => format!("person/{id}"),
    }
}

pub(super) fn named(id: &str) -> Option<Named> {
    let (kind, rest) = id.split_once('/')?;
    if kind == "person" {
        return Some(Named::Person(rest.into()));
    }
    let (machine, project) = (kind == "bot").then(|| rest.split_once('/'))??;
    Some(Named::Bot(BotId { machine: machine.into(), project: project.into() }))
}

/// Whom the words name, each once, in order.
pub(super) fn mentions(edit: &TextEdit) -> Vec<Mention> {
    let mut out: Vec<Mention> = Vec::new();
    for (at, id) in edit.pills() {
        if let Some(who) = named(id)
            && out.len() < MOST
            && out.iter().all(|m| m.who != who)
        {
            let name = edit.text[at].trim_start_matches('@').to_string();
            out.push(Mention { who, name });
        }
    }
    out
}

/// The skills the words name: `$name` as a word of its own.
pub(super) fn skills(names: &Names, words: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for part in words.split_whitespace().filter_map(|w| w.strip_prefix('$')) {
        let name = part.trim_end_matches(['.', ',', ';', ':', '!', '?', ')']);
        let known = names.skills.iter().any(|s| s.name == name);
        if known && out.len() < MOST_SKILLS && out.iter().all(|s| s != name) {
            out.push(name.into());
        }
    }
    out
}

/// Where the words name one of these, and which: the longest name first, whole, however it is cased.
pub(super) fn runs(words: &str, all: &[Mention]) -> Vec<(Range<usize>, usize)> {
    let mut out = Vec::new();
    let mut order: Vec<usize> = (0..all.len()).filter(|i| !all[*i].name.is_empty()).collect();
    order.sort_by_key(|i| std::cmp::Reverse(all[*i].name.len()));
    let mut from = 0;
    while let Some(at) = words[from..].find('@').map(|i| from + i) {
        from = at + 1;
        if !opens(words, at) {
            continue;
        }
        let end = |i: &usize| Some((from + starts(&words[from..], &all[*i].name)?, *i));
        if let Some((end, i)) = order.iter().find_map(end) {
            out.push((at..end, i));
            from = end;
        }
    }
    out
}

/// How far the words go on with this name, when they do.
fn starts(words: &str, name: &str) -> Option<usize> {
    let mut chars = words.char_indices();
    for n in name.chars() {
        let (_, c) = chars.next()?;
        if c != n && !c.to_lowercase().eq(n.to_lowercase()) {
            return None;
        }
    }
    let (end, next) = chars.next().unwrap_or((words.len(), ' '));
    (!next.is_alphanumeric() && next != '_').then_some(end)
}

/// The words to write on, with whom they name and the models they pick in one piece each.
pub(super) fn edit(words: &str, all: &[Mention], chips: &[Chip]) -> TextEdit {
    let named = runs(words, all).into_iter().map(|(at, i)| (at, id(&all[i].who)));
    let mut found: Vec<_> = slash::marks(words, chips).chain(named).collect();
    if found.is_empty() {
        return TextEdit::new(words);
    }
    found.sort_by_key(|(at, _)| at.start);
    let marks = found.into_iter().map(|(at, id)| rune::MarkRange::new(at, rune::Mark::Pill(id)));
    let mut out = TextEdit::from_parts(words, marks.collect(), Vec::new());
    out.set_caret(words.len());
    out
}

pub(super) fn chip(t: &Theme) -> PillStyle {
    PillStyle::new()
        .bg(t.text.alpha(0.08))
        .fg(t.text)
        .ring(t.text.alpha(0.12), 1.0)
        .radius(radius::XS)
        .pad_x(3.0)
        .margin_x(0.0)
}

fn row_key(i: usize) -> String {
    format!("{LIST}.{i}")
}

/// What the field says of its list to a screen reader.
pub(super) fn tell(s: &State, field: El) -> El {
    match offer(s) {
        Some((_, all)) => {
            let picked = s.screens.chat.names.picked.min(all.len() - 1);
            field.controls(LIST).active_descendant(row_key(picked))
        }
        None => field,
    }
}

/// A list that stands over the box, and a line in it.
pub(super) fn frame(t: &Theme, key: &'static str, label: &'static str, wide: f32, high: f32) -> El {
    col()
        .key(key)
        .role("listbox")
        .label(label)
        .w(wide)
        .max_h(high)
        .scroll(rune::ScrollSpec::default())
        .padding(4.0)
        .radius(radius::ROW)
        .fill(t.raised)
}

pub(super) fn line(
    t: &Theme,
    key: String,
    picked: bool,
    point: impl Fn(&mut State) + 'static,
    pick: impl Fn(&mut State) + 'static,
) -> El {
    let line = row()
        .key(key)
        .role("option")
        .a11y_selected(picked)
        .w_full()
        .gap(8.0)
        .radius(radius::SM)
        .tab_index(-1)
        .preserve_focus_on_press(true)
        .on_pointer_move(move |s: &mut State, _: PointerPress| point(s))
        .on_press(move |s: &mut State, _: &mut Tx| pick(s));
    if picked { line.fill(t.selected) } else { line }
}

/// Between two groups of a list.
pub(super) fn rule(t: &Theme) -> El {
    el().w_full().h(1.0).fill(t.hairline).mt(4.0)
}

/// The list over the box.
pub(super) fn list(s: &State, cx: &mut Cx<State>, l: &super::Look, wide: f32) -> Option<El> {
    let t = l.t;
    let (word, all) = offer(s)?;
    let names = &s.screens.chat.names;
    let picked = names.picked.min(all.len() - 1);
    let whom = word.sign == '@';
    let mut out = match whom {
        true => frame(t, LIST, "Mention a bot or teammate", (wide - 16.0).min(260.0), 248.0),
        false => frame(t, LIST, "Skills", wide - 16.0, 240.0),
    };
    let mut before = None;
    for (n, i) in all.iter().enumerate() {
        let point = move |s: &mut State| s.screens.chat.names.picked = n;
        let line = line(t, row_key(n), n == picked, point, move |s: &mut State| pick(s, n));
        if whom {
            let one = &names.people[*i];
            let bot = is_bot(one);
            if before != Some(bot) {
                let head = text(if bot { "Bots" } else { "People" });
                let head = head.font(theme::xs().medium()).color(t.quiet);
                let head = row().w_full().px(8.0).pt(4.0).pb(2.0).child(head);
                let gap = before.is_some().then(|| rule(t).mb(4.0));
                out = out.children(gap).child(head);
                before = Some(bot);
            }
            let name = text(one.is.name.clone()).font(theme::md()).color(t.text).truncate().min_w(0.0);
            let line = line.label(one.is.name.clone()).min_h(30.0).px(8.0).py(3.0).items_center();
            out = out.child(line.child(face(s, l, one, 18.0)).child(name));
        } else {
            let skill = &names.skills[*i];
            let name = text(format!("${}", skill.name)).font(theme::sm().strong()).color(t.text).nowrap();
            let about = text(skill.about.replace('\n', " ")).font(theme::xs()).color(t.quiet).truncate();
            let line = line.label(format!("{}: {}", skill.name, skill.about)).px(8.0).py(4.0).items_baseline();
            out = out.child(line.child(name).child(about.grow(1.0).min_w(0.0)));
        }
    }
    let out = out.anchored_fit(OVER, Side::Top, Align::Start, if whom { 6.0 } else { 4.0 });
    Some(t.menu_lift(out).transition(theme::pop(cx.is_reduced_motion())).instant_changes())
}

fn face(s: &State, l: &super::Look, one: &One, size: f32) -> El {
    match &one.is.who {
        Named::Bot(id) => bot_face(s, l, id, size),
        Named::Person(_) => {
            let own = s.screens.chat.pictures.portrait(one.picture.as_ref(), size);
            own.unwrap_or_else(|| kit::person(l.t, &one.is.name, size))
        }
    }
}

pub(super) fn bot_face(s: &State, l: &super::Look, id: &BotId, size: f32) -> El {
    let bot = s.bots.iter().find(|b| b.id == *id);
    bubble::face_of(s, l, bot, crate::face::Mood::Idle, size)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one(name: &str, bot: bool) -> One {
        let who = if bot {
            Named::Bot(BotId { machine: "devbox".into(), project: name.to_lowercase() })
        } else {
            Named::Person(name.to_lowercase())
        };
        One { is: Mention { who, name: name.into() }, picture: None }
    }

    #[test]
    fn a_word_at_the_caret_asks_for_a_name() {
        let at = |words: &str| {
            let edit = edit(words, &[one("Ada", false).is], &[]);
            word(&edit).map(|w| (w.sign, w.typed.to_string()))
        };
        assert_eq!(at("ask @web si"), Some(('@', "web si".into())));
        assert_eq!(at("(@"), Some(('@', String::new())));
        assert_eq!(at("mail a@b"), None);
        assert_eq!(at("@Ada"), None, "chosen already");
        assert_eq!(at("use $to"), Some(('$', "to".into())));
        assert_eq!(at("$5 for @a"), Some(('@', "a".into())));
        assert_eq!(at("costs US$to"), None);
    }

    #[test]
    fn the_closest_names_come_first_and_bots_before_people() {
        let all = [one("My shop", true), one("Shop", true), one("Workshop", true), one("Shona", false)];
        let names: Vec<_> = meant(&all, "sho").into_iter().map(|i| all[i].is.name.as_str()).collect();
        assert_eq!(names, ["Shop", "My shop", "Workshop", "Shona"]);
    }

    #[test]
    fn a_message_names_whom_it_carries_and_no_one_else() {
        let all = [one("Ada", false).is, one("Ada Lovelace", false).is, one("Ünal", false).is];
        let words = "@ada lovelace, @Adam and x@Ada; (@ÜNAL)";
        let found: Vec<_> = runs(words, &all).into_iter().map(|(r, i)| (&words[r], i)).collect();
        assert_eq!(found, [("@ada lovelace", 1), ("@ÜNAL", 2)]);
        assert_eq!(mentions(&edit("@Ada and @Ada", &all, &[])), [all[0].clone()]);
    }
}
