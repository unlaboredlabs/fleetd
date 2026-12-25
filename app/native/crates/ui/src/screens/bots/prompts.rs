//! fleetd's own prompts, as a bot has them or as every bot does: the list, and a prompt's own page with its text to
//! edit. An edit whose built-in text changed since shows both changes there, to save together. Warnings come from a
//! dry run while one types, and never stop a save. What isn't saved stays, whatever else is opened.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use link::calls::bots::{Act, Got, Placeholder, Prompt, Prompts, Read, Retired, Saved, Scope, Text, Warning, Words};
use link::model::BotId;
use rune::{Cx, El, TextEdit, Tx, col, edit_access, row, text};

use super::super::settings::parts::{Leaf, Tone, card, entry, leaf, list, live, loading, notice};
use super::super::settings::Page;
use super::bits::grow;
use super::diff::{self, Line, diff};
use super::{act, catalog, failed, kept};
use crate::State as App;
use crate::kit::{self, Dialog, Kind};
use crate::theme::{self, Weight, radius};
use crate::wake;

/// Typing has paused, in seconds.
const REST: f64 = 0.3;

const FIELD: &str = "prompt.text";

/// Whose text, and of which prompt.
type Place = (Option<BotId>, String);

#[derive(Default)]
pub struct State {
    /// The list of every bot's prompts is open, over the defaults.
    all: bool,
    open: Option<String>,
    /// The kinds whose prompts are out.
    out: BTreeSet<&'static str>,
    drafts: BTreeMap<Place, Draft>,
    /// The folds of its diffs that are open.
    unfolded: BTreeSet<(&'static str, usize)>,
    /// The text typing stopped at so far, and when that counts as a pause.
    rests: Option<(String, f64)>,
    /// Whether to delete the edit of the open one is being asked.
    asks: bool,
    /// What the last save or reset did.
    went: Option<String>,
    next: Option<&'static str>,
}

/// A prompt's text, being edited.
struct Draft {
    edit: TextEdit,
    /// What it was filled from: the version, and its text.
    id: String,
    from: String,
    /// The built-in text it is written against. The hub keeps an edit of another one out of date and answers with both
    /// changes, so that fleetd's is never lost unsaid.
    base: String,
    /// How the built-in text and the person's changed, when both did.
    sides: Vec<(&'static str, &'static str, Vec<Line>)>,
    /// What the hub says of a text, and which one was asked about last.
    warned: Vec<Warning>,
    asked: String,
    /// What stood in the field when a change of it was asked for.
    sent: Option<String>,
}

/// A bot's page says nothing of an edit for every bot that is out of date: it isn't changed there.
fn stale<'a>(it: &'a Text, bot: Option<&BotId>) -> Option<&'a link::calls::bots::Stale> {
    it.stale.as_ref().filter(|stale| bot.is_none() || stale.scope == Scope::Bot)
}

fn sides(it: &Text, bot: Option<&BotId>) -> Vec<(&'static str, &'static str, Vec<Line>)> {
    match stale(it, bot) {
        Some(it) => match &it.base {
            Some(base) => vec![
                ("prompt.theirs", "What fleetd changed", diff(&base.text, &it.now.text)),
                ("prompt.yours", "What you changed", diff(&base.text, &it.yours.text)),
            ],
            None => vec![(
                "prompt.both",
                "The new built-in text compared with yours (there is no record of the one your edit started from)",
                diff(&it.now.text, &it.yours.text),
            )],
        },
        None => Vec::new(),
    }
}

impl Draft {
    fn of(it: &Text, bot: Option<&BotId>) -> Draft {
        let (id, from, base) = match stale(it, bot) {
            Some(stale) => (&stale.now.id, &stale.merged, &stale.now.id),
            None => (&it.now.id, &it.now.text, &it.built_in.id),
        };
        // What it warns of is the text in effect. Both changes together are asked about.
        let known = stale(it, bot).is_none();
        Draft {
            edit: TextEdit::new(from.as_str()),
            id: id.clone(),
            from: from.clone(),
            base: base.clone(),
            sides: sides(it, bot),
            warned: if known { it.warnings.clone() } else { Vec::new() },
            asked: if known { from.clone() } else { String::new() },
            sent: None,
        }
    }

    fn dirty(&self) -> bool {
        self.edit.text != self.from
    }

    /// The hub has this now. Words that were typed and not saved stay, against the text they were written against.
    fn sync(&mut self, it: &Text, bot: Option<&BotId>) {
        let new = Draft::of(it, bot);
        if self.id == new.id && self.from == new.from {
            self.sides = new.sides;
        } else if self.edit.text == new.from {
            // It is what stands there already: the caret stays.
            let edit = std::mem::replace(&mut self.edit, TextEdit::new(""));
            *self = Draft { edit, ..new };
        } else if self.dirty() {
            self.sides = new.sides;
        } else {
            *self = new;
        }
    }

    /// What was asked for is done, and `it` is what the hub has since.
    fn done(&mut self, it: &Text, bot: Option<&BotId>) {
        let new = Draft::of(it, bot);
        if self.sent.take().is_none_or(|sent| sent == self.edit.text) {
            self.from.clone_from(&self.edit.text);
            self.sync(it, bot);
        } else if stale(it, bot).is_none() {
            // Typed since, on top of what is saved now.
            (self.id, self.from, self.base, self.sides) = (new.id, new.from, new.base, new.sides);
        } else {
            self.sides = new.sides;
        }
    }
}

fn mine(s: &mut App) -> &mut State {
    &mut s.screens.bots.prompts
}

fn state(s: &App) -> &State {
    &s.screens.bots.prompts
}

#[cfg(test)]
pub fn typed(s: &App) -> Option<String> {
    Some(state(s).drafts.get(&at(s)?)?.edit.text.clone())
}

#[cfg(test)]
pub fn warned(s: &App) -> usize {
    at(s).and_then(|place| state(s).drafts.get(&place)).map_or(0, |draft| draft.warned.len())
}

#[cfg(test)]
pub fn leave_one(s: &mut App) {
    close(s);
}

/// Whose prompts are on show: a bot's, or every bot's.
fn here(s: &App) -> Option<BotId> {
    let bot = super::whose(s);
    bot.filter(|_| s.screens.settings.page == Page::Prompts)
}

fn at(s: &App) -> Option<Place> {
    Some((here(s), state(s).open.clone()?))
}

fn known<'a>(s: &'a App, bot: Option<&BotId>) -> Option<&'a Prompts> {
    match kept(s, &Read::Prompts(bot.cloned())).last.as_ref()? {
        Got::Prompts(it) => Some(it),
        _ => None,
    }
}

fn detail<'a>(s: &'a App, place: &Place) -> Option<&'a Text> {
    match kept(s, &Read::Prompt(place.0.clone(), place.1.clone())).last.as_ref()? {
        Got::Prompt(it) => Some(it),
        _ => None,
    }
}

fn level(bot: Option<&BotId>) -> Scope {
    if bot.is_some() { Scope::Bot } else { Scope::Everywhere }
}

/// Edits of prompts fleetd no longer sends, of this level.
fn retired<'a>(s: &'a App, bot: Option<&BotId>) -> impl Iterator<Item = &'a Retired> {
    let level = level(bot);
    let all = known(s, bot).map(|it| it.lost.as_slice()).unwrap_or_default();
    all.iter().filter(move |it| it.scope == level)
}

/// How many edits this level has.
pub(super) fn edits(s: &App, bot: Option<&BotId>) -> usize {
    let level = level(bot);
    let all = known(s, bot).map(|it| it.all.as_slice()).unwrap_or_default();
    all.iter().filter(|it| it.scope == level).count() + retired(s, bot).count()
}

pub(super) fn reads(s: &App, bot: Option<&BotId>, out: &mut Vec<Read>) {
    out.push(Read::Prompts(bot.cloned()));
    if let Some(id) = state(s).open.as_ref().filter(|id| !retired(s, bot).any(|it| it.id == **id)) {
        out.push(Read::Prompt(bot.cloned(), id.clone()));
    }
}

/// A prompt came.
pub(super) fn came(s: &mut App, place: Place) {
    let Some(it) = detail(s, &place).cloned() else { return };
    let bot = place.0.clone();
    let open = at(s).as_ref() == Some(&place);
    match mine(s).drafts.get_mut(&place) {
        // Its own answer settles it.
        Some(draft) if draft.sent.is_some() => {}
        Some(draft) => draft.sync(&it, bot.as_ref()),
        None if open => {
            mine(s).drafts.insert(place, Draft::of(&it, bot.as_ref()));
        }
        None => {}
    }
}

fn of(words: &Words) -> Place {
    (words.bot.clone(), words.id.clone())
}

pub(super) fn did(s: &mut App, words: Words, saved: Saved) {
    let place = of(&words);
    if words.check {
        let draft = mine(s).drafts.get_mut(&place);
        // Of a text typed over since, the next answer comes.
        if let Some(draft) = draft.filter(|it| words.text.as_ref() == Some(&it.asked)) {
            draft.warned = saved.warnings;
        }
        return;
    }
    if retired(s, place.0.as_ref()).any(|it| it.id == place.1) || detail(s, &place).is_none() {
        if at(s).as_ref() == Some(&place) {
            close(s);
        }
        return;
    }
    let now = detail(s, &place).cloned();
    let lost = kept(s, &Read::Prompt(place.0.clone(), place.1.clone())).trouble.is_some();
    let name = place.0.as_ref().map(|bot| super::general::known(s, bot).title);
    let mut went = match &words.text {
        Some(_) => catalog::saved(&saved),
        None => catalog::was_reset(name.as_deref()),
    };
    if let (Some(it), Some(draft)) = (now, mine(s).drafts.get_mut(&place)) {
        let was = !draft.sides.is_empty();
        if lost {
            // What it became isn't known yet. It is what was sent.
            if let (Some(sent), Some(text)) = (draft.sent.take(), words.text) {
                if sent == draft.edit.text {
                    draft.edit = TextEdit::new(text.as_str());
                }
                draft.from = text;
            }
        } else {
            draft.done(&it, place.0.as_ref());
        }
        if !was && !draft.sides.is_empty() {
            went += " fleetd changed its built-in text meanwhile: both changes are below.";
        }
    }
    if at(s).as_ref() == Some(&place) {
        mine(s).went = Some(went);
    }
}

/// A change of it failed: what is typed is as unsaved as it was.
pub(super) fn undone(s: &mut App, words: &Words) {
    if let Some(draft) = mine(s).drafts.get_mut(&of(words)) {
        draft.sent = None;
    }
}

/// Whether this one's page is the one on show.
pub(super) fn on_show(s: &App, words: &Words) -> bool {
    at(s) == Some(of(words))
}

fn saving(s: &App, place: &Place) -> bool {
    s.screens.bots.doing.iter().any(|act| matches!(act, Act::Prompt(it) if !it.check && of_(it, place)))
}

/// Only what isn't saved is worth keeping.
fn tidy(s: &mut App) {
    mine(s).drafts.retain(|_, draft| draft.dirty() || draft.sent.is_some());
}

fn turned(s: &mut App) {
    tidy(s);
    let mine = mine(s);
    mine.unfolded.clear();
    mine.asks = false;
    mine.went = None;
    mine.rests = None;
    s.screens.bots.failed.retain(|(it, _)| !matches!(it, Act::Prompt(_)));
}

fn open(s: &mut App, id: &str) {
    turned(s);
    mine(s).open = Some(id.into());
    if let Some(place) = at(s) {
        came(s, place);
    }
}

fn close(s: &mut App) {
    turned(s);
    mine(s).open = None;
}

/// Another page.
pub(super) fn leave(s: &mut App) {
    close(s);
    mine(s).all = false;
}

pub(super) fn tick(s: &mut App, now: f64, tx: &mut Tx) {
    if let Some(key) = mine(s).next.take() {
        tx.focus_when_shown(key, true);
    }
    let place = at(s).filter(|_| s.screens.settings.open && live(s));
    let Some((place, draft)) = place.and_then(|place| Some((place.clone(), state(s).drafts.get(&place)?))) else {
        return;
    };
    let text = &draft.edit.text;
    if text.trim().is_empty() && !(draft.warned.is_empty() && draft.asked.is_empty()) {
        // What was said of the text that is gone goes with it.
        if let Some(draft) = mine(s).drafts.get_mut(&place) {
            (draft.warned, draft.asked) = (Vec::new(), String::new());
        }
        mine(s).rests = None;
        return;
    }
    if *text == draft.asked || text.trim().is_empty() || draft.sent.is_some() {
        mine(s).rests = None;
        return;
    }
    let text = text.clone();
    match &state(s).rests {
        Some((at, until)) if *at == text => {
            if now < *until {
                return;
            }
        }
        _ => {
            mine(s).rests = Some((text, now + REST));
            tx.wake_after_key(wake::SETTINGS, Duration::from_secs_f64(REST));
            return;
        }
    }
    let mine = mine(s);
    mine.rests = None;
    if let Some(draft) = mine.drafts.get_mut(&place) {
        draft.asked.clone_from(&text);
    }
    let (bot, id) = place;
    act(s, Act::Prompt(Words { bot, id, text: Some(text), base: None, check: true }));
}

/// Saves `text` of the open one, or its built-in text again for none. It is written against the built-in text `new`,
/// or for none against the one its draft was: a draft fleetd's change isn't in comes back with both to merge.
fn change(s: &mut App, text: Option<String>, new: Option<String>) {
    let Some(place) = at(s).filter(|place| !saving(s, place)) else { return };
    let mine = mine(s);
    mine.went = None;
    let mut base = None;
    if let Some(draft) = mine.drafts.get_mut(&place) {
        // An edit kept as it was leaves what is typed and not saved.
        let sent = text.as_ref().filter(|_| draft.dirty()).unwrap_or(&draft.edit.text);
        draft.sent = Some(sent.clone());
        base = text.is_some().then(|| new.unwrap_or_else(|| draft.base.clone()));
    }
    let (bot, id) = place;
    act(s, Act::Prompt(Words { bot, id, text, base, check: false }));
}

fn row_key(id: &str) -> String {
    format!("prompt.{id}")
}

fn unsaved(s: &App, bot: Option<&BotId>, id: &str) -> bool {
    let place = (bot.cloned(), id.to_string());
    state(s).drafts.get(&place).is_some_and(Draft::dirty)
}

/// One of the list. What isn't saved is said, as nothing else brings a person back to it.
fn one(s: &App, cx: &Cx<App>, bot: Option<&BotId>, it: &Prompt, edited: bool) -> El {
    let out = entry(cx, row_key(&it.id), catalog::name(&it.id, &it.title)).hint(catalog::about(it));
    let out = if edited && it.stale { out.state("built-in changed", Tone::Warning) } else { out };
    let out = if unsaved(s, bot, &it.id) { out.meta("not saved") } else { out };
    let id = it.id.clone();
    out.opens(move |s: &mut App| open(s, &id)).into()
}

fn edited(s: &App, cx: &Cx<App>, bot: Option<&BotId>, some: &[&Prompt]) -> Option<El> {
    let gone = retired(s, bot).map(|it| {
        let id = it.id.clone();
        let out = entry(cx, row_key(&id), catalog::retired_name(it)).meta("no longer sent").hint(catalog::retired_why(it));
        out.opens(move |s: &mut App| open(s, &id)).into()
    });
    let rows: Vec<El> = some.iter().map(|it| one(s, cx, bot, it, true)).chain(gone).collect();
    (!rows.is_empty()).then(|| card(cx, "Edited").child(list("Edited", rows)).into())
}

fn rest(s: &App, cx: &Cx<App>, bot: Option<&BotId>, some: &[(&'static catalog::Kind, Vec<&Prompt>)], title: &str) -> Option<El> {
    let kind = |(kind, all): &(&'static catalog::Kind, Vec<&Prompt>)| {
        let name = kind.name;
        let out = state(s).out.contains(name);
        let row = entry(cx, format!("prompts.{name}"), name).meta(all.len().to_string()).hint(kind.about).unfolded(out);
        let row = if !out && all.iter().any(|it| unsaved(s, bot, &it.id)) { row.meta("· not saved") } else { row };
        let row: El = row
            .opens(move |s: &mut App| {
                let out = &mut mine(s).out;
                if !out.remove(name) {
                    out.insert(name);
                }
            })
            .into();
        let under = out.then(|| {
            let rows: Vec<El> = all.iter().map(|it| one(s, cx, bot, it, false)).collect();
            list(name, rows).pl(20.0)
        });
        std::iter::once(row).chain(under)
    };
    let rows: Vec<El> = some.iter().flat_map(kind).collect();
    (!rows.is_empty()).then(|| card(cx, title).child(list(title, rows)).into())
}

fn all(s: &App, cx: &Cx<App>, bot: Option<&BotId>) -> Leaf {
    let read = Read::Prompts(bot.cloned());
    let lost = kept(s, &read).view(s, cx, "the prompts", super::again, |_| Vec::new());
    let Some(it) = known(s, bot) else {
        return leaf().child(card(cx, "Prompts").children(lost));
    };
    let (own, others) = catalog::listed(&it.all, level(bot));
    let own = edited(s, cx, bot, &own);
    let title = if own.is_some() { "Not edited" } else { "Prompts" };
    leaf().children(lost).children(own).children(rest(s, cx, bot, &others, title))
}

/// The type of a prompt: words, so not a file's.
fn prose() -> rune::TextStyle {
    theme::md().lh(20.0)
}

/// Text to read and copy, in the look of its field.
fn read_only(cx: &Cx<App>, label: &str, words: &str) -> El {
    let t = theme::of(cx);
    let words = text(words.to_string()).font(prose()).color(t.text).w_full().wrap().selectable(true);
    rune::el()
        .key("prompt.read")
        .w_full()
        .max_h(28.0 * prose().line_height + 18.0)
        .radius(radius::MD)
        .border(1.0, t.hairline)
        .scroll(rune::ScrollSpec::default())
        .role("group")
        .label(label.to_string())
        .focusable(true)
        .focus_ring(2.0, 0.0, t.focus)
        .child(col().w_full().px(12.0).py(8.0).child(words))
}

fn buttons(all: impl IntoIterator<Item = El>) -> El {
    row().w_full().flex_wrap().items_center().gaps(8.0, 8.0).children(all)
}

fn body(all: Vec<El>) -> El {
    col().w_full().gap(12.0).pt(4.0).pb(10.0).children(all)
}

/// An edit of a prompt fleetd no longer sends: what it said, where that could go, and Delete.
fn lost_one(s: &App, cx: &Cx<App>, it: &Retired) -> Leaf {
    let name = catalog::retired_name(it);
    let mut foot = Vec::new();
    if let Some((id, name)) = catalog::target(it) {
        let id = id.to_string();
        let press = move |s: &mut App| open(s, &id);
        foot.push(kit::button(cx, "prompt.target", format!("Open {name}"), Kind::Secondary, press).build());
    }
    let busy = at(s).is_some_and(|place| saving(s, &place));
    let label = if busy { "Deleting…" } else { "Delete this edit" };
    let press = |s: &mut App| mine(s).asks = true;
    let button = kit::button(cx, "prompt.delete", label, Kind::Secondary, press);
    foot.push(button.busy(busy).disabled(!live(s) && !busy).build());
    let mut all = vec![read_only(cx, &format!("{name}: your text"), &it.text)];
    all.extend(failed(s, cx, |act| matches!(act, Act::Prompt(_))));
    all.push(buttons(foot));
    let card = card(cx, "Prompt text").intro(catalog::retired_advice(it)).child(body(all));
    leaf().title(name).child(card)
}

fn sub(cx: &Cx<App>, words: &str) -> El {
    text(words.to_string()).font(theme::sm().strong()).color(theme::of(cx).quiet).wrap()
}

/// How both texts changed since the edit was made.
fn changes(s: &App, cx: &Cx<App>, draft: &Draft) -> Vec<El> {
    if draft.sides.is_empty() {
        return Vec::new();
    }
    let words = "fleetd changed its built-in text since this edit was made. Your text stays in effect until you choose.";
    let mut out = vec![notice(cx, Tone::Warning, words, None)];
    for (key, name, lines) in &draft.sides {
        let unfold = |s: &mut App, at| {
            mine(s).unfolded.insert(at);
        };
        let block = diff::block(cx, key, name, lines, &state(s).unfolded, unfold);
        out.push(col().w_full().gap(6.0).child(sub(cx, name)).child(block));
    }
    out.push(sub(cx, "Both changes together. Edit before you save."));
    if catalog::clashes(&draft.edit.text) {
        let words = "Both changed the same lines. Keep one side between the <<<<<<< and >>>>>>> markers; left in, they \
                     are sent as written.";
        out.push(notice(cx, Tone::Warning, words, None));
    }
    out
}

fn warnings(cx: &Cx<App>, all: &[Warning]) -> Option<El> {
    let t = theme::of(cx);
    let line = |it: &Warning| {
        let dot = rune::el().size(8.0, 8.0).radius(4.0).fill(t.warning).mt(6.0);
        let words = text(catalog::warning(it)).font(theme::md()).color(t.text).wrap().selectable(true);
        row().w_full().items_start().gap(8.0).role("listitem").child(dot).child(words.grow(1.0).min_w(0.0))
    };
    let foot = text("Warnings never stop a save.").font(theme::sm()).color(t.quiet).wrap();
    let rows: Vec<El> = all.iter().map(line).collect();
    (!all.is_empty()).then(|| list("Warnings", rows).gap(4.0).role("status").child(foot))
}

/// What a prompt's text can hold: each puts itself in at the caret.
fn names(cx: &Cx<App>, place: &Place, all: &[Placeholder]) -> Option<El> {
    let t = theme::of(cx);
    let chip = |it: &Placeholder| {
        let token = format!("{{{{{}}}}}", it.name);
        let needed = if it.needed { " Required." } else { "" };
        let help = format!("{}{needed} Click to insert it at the cursor.", it.says);
        let (words, place) = (text(token.clone()).font(theme::sm().mono()).color(t.text), place.clone());
        row()
            .key(format!("prompt.name.{}", it.name))
            .h(22.0)
            .items_center()
            .px(8.0)
            .radius(radius::SM)
            .fill(t.selected)
            .border(1.0, t.hairline)
            .hover_border(t.control_border)
            .focusable(true)
            .focus_ring(2.0, 0.0, t.focus)
            .role("button")
            .label(format!("Insert the {} placeholder", it.name))
            .help(help)
            .child(words)
            .on_press(move |s: &mut App| {
                let mine = mine(s);
                if let Some(draft) = mine.drafts.get_mut(&place) {
                    draft.edit.insert_user(&token);
                    mine.next = Some(FIELD);
                }
            })
    };
    let lead = text("fleetd fills these in:").font(theme::xs()).color(t.quiet);
    let all: Vec<El> = all.iter().map(chip).collect();
    (!all.is_empty()).then(|| row().w_full().flex_wrap().items_center().gaps(6.0, 8.0).child(lead).children(all))
}

fn foot(s: &App, cx: &Cx<App>, place: &Place, it: &Text, draft: &Draft) -> Option<El> {
    let busy = saving(s, place);
    let ready = live(s) && !busy;
    let empty = draft.edit.text.trim().is_empty();
    let ask = |s: &mut App| mine(s).asks = true;
    let save = |s: &mut App| {
        let typed = at(s).and_then(|place| Some(state(s).drafts.get(&place)?.edit.text.clone()));
        change(s, typed, None);
    };
    let mut out = Vec::new();
    if let Some(stale) = stale(it, place.0.as_ref()) {
        let (yours, now) = (stale.yours.text.clone(), stale.now.id.clone());
        let label = if busy { "Saving…" } else { "Save both changes" };
        let both = kit::button(cx, "prompt.save", label, Kind::Primary, save);
        let mine = kit::button(cx, "prompt.mine", "Keep mine", Kind::Secondary, move |s: &mut App| {
            change(s, Some(yours.clone()), Some(now.clone()));
        });
        let new = kit::button(cx, "prompt.reset", "Use the new built-in", Kind::Secondary, ask);
        let help = "Keeps your text as it is, now up to date with the new built-in text";
        out.push(both.busy(busy).disabled((!ready || empty) && !busy).build());
        out.push(mine.disabled(!ready).build().help(help));
        out.push(new.disabled(!ready).build());
        return Some(buttons(out));
    }
    let dirty = draft.dirty();
    if dirty || busy {
        let label = if busy { "Saving…" } else { "Save" };
        let go = kit::button(cx, "prompt.save", label, Kind::Primary, save).busy(busy);
        out.push(go.disabled((!ready || empty || !dirty) && !busy).build());
        let drop = |s: &mut App| {
            let Some(place) = at(s) else { return };
            if let Some(draft) = mine(s).drafts.get_mut(&place) {
                draft.edit = TextEdit::new(draft.from.as_str());
            }
            // Another's change may have come while one typed. After a read that failed, what was filled in is newer.
            if kept(s, &Read::Prompt(place.0.clone(), place.1.clone())).trouble.is_none() {
                came(s, place);
            }
        };
        out.push(kit::button(cx, "prompt.discard", "Discard changes", Kind::Quiet, drop).disabled(busy).build());
    }
    let own = if place.0.is_some() { &it.here } else { &it.everywhere };
    if own.is_some() {
        let back = kit::button(cx, "prompt.reset", "Reset to the built-in", Kind::Secondary, ask);
        out.push(back.disabled(!ready).build());
    }
    (!out.is_empty()).then(|| buttons(out))
}

fn editor(s: &App, cx: &Cx<App>, place: &Place, it: &Text, draft: &Draft) -> Vec<El> {
    let t = theme::of(cx);
    let both = !draft.sides.is_empty();
    let mut out = changes(s, cx, draft);
    let of = place.clone();
    let access = edit_access(move |s: &mut App| {
        let blank = || Draft {
            edit: TextEdit::new(""),
            id: String::new(),
            from: String::new(),
            base: String::new(),
            sides: Vec::new(),
            warned: Vec::new(),
            asked: String::new(),
            sent: None,
        };
        &mut mine(s).drafts.entry(of.clone()).or_insert_with(blank).edit
    });
    let name = catalog::name(&it.id, &it.title);
    let label = if both { "Both changes together".into() } else { format!("{name}: text") };
    let field = grow(cx, FIELD, label, &draft.edit, (10, if both { 20 } else { 28 }), prose(), access, |field| {
        field.placeholder("An empty prompt can't be saved.", t.quiet)
    });
    out.push(field);
    if draft.edit.text.trim().is_empty() {
        out.push(text("An empty prompt can't be saved.").font(theme::xs()).color(t.warning).role("status"));
    } else {
        out.extend(warnings(cx, &draft.warned));
    }
    out.extend(failed(s, cx, |act| matches!(act, Act::Prompt(it) if !it.check && of_(it, place))));
    out.extend(foot(s, cx, place, it, draft));
    let went = state(s).went.as_ref();
    out.extend(went.map(|went| text(went.clone()).font(theme::sm()).color(t.quiet).wrap().role("status")));
    out.extend(names(cx, place, &it.names));
    out
}

fn of_(words: &Words, place: &Place) -> bool {
    words.bot == place.0 && words.id == place.1
}

fn text_page(s: &App, cx: &Cx<App>, place: &Place) -> Leaf {
    let (bot, id) = (place.0.as_ref(), &place.1);
    let summary = known(s, bot).and_then(|it| it.all.iter().find(|it| it.id == *id));
    let title = detail(s, place).map(|it| &it.title).or(summary.map(|it| &it.title));
    let name = title.map_or("This prompt", |title| catalog::name(id, title)).to_string();
    let read = kept(s, &Read::Prompt(place.0.clone(), id.clone()));
    let lost = read.view(s, cx, "this prompt", super::again, |_| Vec::new());
    let out = leaf().title(&name);
    let card = card(cx, "Prompt text");
    let Some(it) = detail(s, place) else {
        return out.child(card.children(lost));
    };
    if bot.is_some() && !it.per_bot {
        // One for the whole workspace is only read on a bot's page.
        let words = "One text for every bot: the workspace's owners and admins change it in Bots › Bot defaults.";
        let shown = read_only(cx, &format!("{name}: text"), &it.now.text);
        return out.children(lost).child(card.intro(words).child(body(vec![shown])));
    }
    let Some(draft) = state(s).drafts.get(place) else {
        return out.child(card.child(loading(cx)));
    };
    let whose = bot.map(|bot| super::general::known(s, bot).title);
    let card = card.intro(catalog::effect(it, whose.as_deref()));
    out.children(lost).child(card.child(body(editor(s, cx, place, it, draft))))
}

/// The open prompt's page, else the list.
fn shown(s: &App, cx: &Cx<App>, bot: Option<&BotId>) -> Leaf {
    let Some(id) = &state(s).open else { return all(s, cx, bot) };
    let leaf = match retired(s, bot).find(|it| it.id == *id) {
        Some(it) => lost_one(s, cx, it),
        None => text_page(s, cx, &(bot.cloned(), id.clone())),
    };
    leaf.back("Built-in prompts", row_key(id), |s, _| close(s))
}

pub(super) fn page(s: &App, cx: &mut Cx<App>, bot: &BotId) -> Leaf {
    shown(s, cx, Some(bot))
}

/// The row that opens every bot's prompts, on the page of what every bot gets.
pub(super) const ALL: &str = "builtin-prompts";

pub(super) fn open_all(s: &mut App) {
    mine(s).all = true;
}

/// Every bot's, once opened from there.
pub(super) fn of_every(s: &App, cx: &Cx<App>, to: &str) -> Option<Leaf> {
    if !state(s).all {
        return None;
    }
    let leaf = shown(s, cx, None);
    if state(s).open.is_some() {
        return Some(leaf);
    }
    Some(leaf.title("Built-in prompts").back(to, ALL, |s, _| mine(s).all = false))
}

/// Whether to delete an edit.
pub(super) fn layer(s: &App, cx: &Cx<App>) -> Option<El> {
    if !state(s).asks || !matches!(s.screens.settings.page, Page::Prompts | Page::BotDefaults) {
        return None;
    }
    let place = at(s)?;
    let bot = place.0.as_ref();
    let close = |s: &mut App, _: &mut Tx| mine(s).asks = false;
    let (title, words, go) = match retired(s, bot).find(|it| it.id == place.1) {
        Some(it) => (
            format!("Delete your edit to {}?", catalog::retired_name(it)),
            "fleetd doesn't send this prompt any more, so deleting it changes nothing agents are told. Copy the text first \
             if you want to keep it."
                .to_string(),
            "Delete",
        ),
        None => {
            let it = detail(s, &place)?;
            let whose = bot.map(|bot| super::general::known(s, bot).title);
            let mut words = catalog::will_reset(whose.as_deref());
            if unsaved(s, bot, &place.1) {
                words += " What you typed and didn't save goes with it.";
            }
            (format!("Reset {} to fleetd's built-in text?", catalog::name(&it.id, &it.title)), words, "Reset")
        }
    };
    let press = |s: &mut App| {
        mine(s).asks = false;
        change(s, None, None);
    };
    let dialog = Dialog {
        title,
        words: Some(words),
        body: Vec::new(),
        foot: vec![
            kit::button(cx, "prompt.keep", "Cancel", Kind::Secondary, close).build(),
            kit::button(cx, "prompt.go", go, Kind::Danger, press).disabled(!live(s)).build(),
        ],
        width: 520.0,
    };
    Some(kit::dialog(cx, "prompt.asks", dialog, close))
}
