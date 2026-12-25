//! What a bot is told and may do: pages of Settings. `settings::bot_id` says which bot is open there.
//!
//! Everything shown is in `State::read`, by the link's own name for it. A change is in `State::doing` from its press
//! until the link says it is done, and its control shows what was chosen meanwhile; one that failed is in
//! `State::failed` and stands under its control until it is tried again.

mod agents;
mod bits;
mod catalog;
mod changes;
mod computer;
mod defaults;
mod diff;
mod entries;
mod general;
mod import;
mod list;
mod memory;
mod merging;
mod pay;
mod picture;
mod prompts;
mod repos;
mod rules;
#[cfg(test)]
mod tests;
mod words;

use std::collections::BTreeMap;

use link::calls::bots::{Act, Ask, Bot, Boxes, Change, Done, Fleet, Got, Heard, Of, Read, Set, Settings};
use link::model::{BotId, Trouble};
use rune::{Cx, El, Tx};

use super::Part;
use super::settings::parts::{Kept, Leaf, Tone, leaf, live, note, notice, plain_card, said};
use super::settings::{self, Page};
use crate::State as App;
use crate::kit::Toast;

#[derive(Default)]
pub struct State {
    read: BTreeMap<Read, Kept<Got>>,
    /// What the link was last told is on show.
    shown: Vec<Read>,
    /// Oldest first.
    doing: Vec<Act>,
    failed: Vec<(Act, Trouble)>,
    /// The page these stand on, and whose. Another begins them anew.
    on: Option<(Page, Option<BotId>)>,
    list: list::State,
    general: general::State,
    rules: rules::State,
    memory: memory::State,
    prompts: prompts::State,
}

impl Part for State {
    fn tick(s: &mut App, now: f64, tx: &mut Tx) -> bool {
        let open = s.screens.settings.open;
        let at = open.then(|| (s.screens.settings.page, whose(s)));
        let moved = at != s.screens.bots.on;
        if moved {
            // What was chosen by keys a moment ago counts.
            if let Some((Page::Bot, Some(bot))) = s.screens.bots.on.clone() {
                general::leave(s, &bot);
            }
            let mine = &mut s.screens.bots;
            let before = std::mem::replace(&mut mine.on, at);
            mine.failed.clear();
            mine.general = general::State::default();
            mine.rules = rules::State::default();
            memory::leave(s);
            prompts::leave(s);
            list::came(s, before, tx);
        }
        let shown = if open { reads(s) } else { Vec::new() };
        if shown != s.screens.bots.shown {
            s.screens.bots.shown.clone_from(&shown);
            s.send(Ask::Show(shown).into());
        }
        let page = s.screens.settings.page;
        if open && page == Page::Bot {
            general::tick(s, now, tx);
        }
        memory::tick(s, tx);
        prompts::tick(s, now, tx);
        moved
    }

    fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
        if !s.screens.settings.open {
            return None;
        }
        general::layer(s, cx).or_else(|| rules::layer(s, cx)).or_else(|| prompts::layer(s, cx))
    }
}

/// What the page on show is made of.
fn reads(s: &App) -> Vec<Read> {
    let page = s.screens.settings.page;
    let mut out = match page {
        Page::Bots => return vec![Read::Fleet],
        Page::Bot | Page::Rules | Page::BotMemory | Page::Prompts => vec![Read::Fleet],
        // Their row in the sidebar has the name of an archived one.
        Page::BotVault | Page::Skills | Page::Automations => return vec![Read::Fleet],
        Page::Memory => return vec![Read::Memory(None), Read::ImportWords],
        Page::BotDefaults => {
            let mut out = vec![Read::Fleet];
            defaults::reads(s, &mut out);
            return out;
        }
        _ => return Vec::new(),
    };
    let Some(bot) = whose(s) else { return out };
    match page {
        Page::Bot => general::reads(s, &bot, &mut out),
        Page::Rules => rules::reads(s, &bot, &mut out),
        Page::BotMemory => memory::reads(&bot, &mut out),
        Page::Prompts => prompts::reads(s, Some(&bot), &mut out),
        _ => {}
    }
    out
}

/// What the link says.
pub(crate) fn heard(s: &mut App, heard: Heard) {
    match heard {
        Heard::Got(read, got) => {
            let remembered = matches!(read, Read::Memory(_)) && got.is_ok();
            let prompt = match &read {
                Read::Prompt(bot, id) if got.is_ok() => Some((bot.clone(), id.clone())),
                _ => None,
            };
            let mine = &mut s.screens.bots;
            mine.read.entry(read).or_default().heard(got.map(|it| *it));
            if let Some(prompt) = prompt {
                prompts::came(s, prompt);
            }
            if remembered {
                entries::came(s);
            }
        }
        Heard::Did(act, done) => {
            let mine = &mut s.screens.bots;
            if let Some(at) = mine.doing.iter().position(|it| *it == *act) {
                mine.doing.remove(at);
            }
            match done {
                Ok(done) => did(s, *act, done),
                // Only what a save would be warned of. A hub without it says so when it saves.
                Err(_) if matches!(&*act, Act::Prompt(it) if it.check) => {}
                Err(why) => {
                    match &*act {
                        Act::Prompt(words) => prompts::undone(s, words),
                        Act::Agents(..) if on_show(s, &act) => agents::undone(s),
                        _ => {}
                    }
                    if on_show(s, &act) {
                        s.screens.bots.failed.push((*act, why));
                    } else {
                        // Its page is gone, and so is the place under its control.
                        s.toast = Some(Toast::new("Not changed", said(&why)).bad());
                    }
                }
            }
        }
    }
}

fn did(s: &mut App, act: Act, done: Done) {
    let (act, done) = match (act, done) {
        (Act::Prompt(words), Done::Prompt(saved)) => return prompts::did(s, words, saved),
        other => other,
    };
    // Of another bot than the one on show it changes nothing that is open.
    let here = on_show(s, &act);
    match &act {
        Act::Card(..) | Act::ForgetSignins(_) => rules::did(s, act, here),
        Act::Set(_, Set::Merges(_) | Set::Rules(_)) => rules::did(s, act, here),
        Act::Memory(..) | Act::CleanUp(_) | Act::Import(_) => memory::did(s, act, done, here),
        _ => general::did(s, act, done, here),
    }
}

fn subject(act: &Act) -> Option<&BotId> {
    match act {
        Act::Set(bot, _)
        | Act::Approvals(bot, _)
        | Act::Card(bot, _)
        | Act::ForgetSignins(bot)
        | Act::Picture(bot, _)
        | Act::Rebuild(bot, _)
        | Act::AddRepo(bot, _)
        | Act::RemoveRepo(bot, _)
        | Act::Agents(bot, ..)
        | Act::Held(bot, ..)
        | Act::Undo(bot, ..)
        | Act::CleanUp(bot) => Some(bot),
        Act::Memory(file, _) => file.bot.as_ref(),
        Act::Prompt(words) => words.bot.as_ref(),
        Act::Import(_) => None,
    }
}

fn on_show(s: &App, act: &Act) -> bool {
    let on = s.screens.bots.on.as_ref();
    match act {
        // Asked by a toast.
        Act::Memory(_, Change::Back { .. }) => return false,
        // A person's own memory has changes of every bot.
        Act::Prompt(words) => return prompts::on_show(s, words),
        Act::Undo(..) if on.is_some_and(|(at, _)| *at == Page::Memory) => return true,
        _ => {}
    }
    let page = match act {
        Act::Set(_, Set::Proof(_) | Set::MergeMode(_) | Set::Merges(_) | Set::Rules(_) | Set::UpToDateOff(_))
        | Act::Approvals(..)
        | Act::Card(..)
        | Act::ForgetSignins(_) => Page::Rules,
        Act::Memory(..) | Act::Held(..) | Act::Undo(..) | Act::CleanUp(_) => match subject(act) {
            Some(_) => Page::BotMemory,
            None => Page::Memory,
        },
        Act::Import(_) => Page::Memory,
        _ => Page::Bot,
    };
    on.is_some_and(|(at, bot)| *at == page && subject(act).is_none_or(|it| bot.as_ref() == Some(it)))
}

/// The same thing asked again, perhaps with another value.
fn alike(a: &Act, b: &Act) -> bool {
    use std::mem::discriminant;
    let same = match (a, b) {
        (Act::Set(_, a), Act::Set(_, b)) => discriminant(a) == discriminant(b),
        (Act::Rebuild(_, a), Act::Rebuild(_, b)) => a == b,
        (Act::RemoveRepo(_, a), Act::RemoveRepo(_, b)) => a == b,
        (Act::Memory(a, x), Act::Memory(b, y)) => {
            a == b
                && match (x, y) {
                    (Change::Line { raw: x, .. }, Change::Line { raw: y, .. }) => x == y,
                    _ => discriminant(x) == discriminant(y),
                }
        }
        (Act::Undo(_, a, i), Act::Undo(_, b, j)) => (a, i) == (b, j),
        (Act::Prompt(a), Act::Prompt(b)) => (&a.id, a.check) == (&b.id, b.check),
        _ => discriminant(a) == discriminant(b),
    };
    same && subject(a) == subject(b)
}

/// Asks for a change. What went wrong with the last like it is forgotten.
fn act(s: &mut App, act: Act) {
    let mine = &mut s.screens.bots;
    mine.failed.retain(|(it, _)| !alike(it, &act));
    mine.doing.push(act.clone());
    s.send(Ask::Do(act).into());
}

fn set(s: &mut App, bot: &BotId, to: Set) {
    act(s, Act::Set(bot.clone(), to));
}

/// The last chosen value that isn't there yet.
fn doing<'a, T>(s: &'a App, bot: &BotId, pick: impl Fn(&'a Act) -> Option<T>) -> Option<T> {
    let all = s.screens.bots.doing.iter().rev();
    all.filter(|act| subject(act) == Some(bot)).find_map(pick)
}

/// As `doing`, of a bot's own settings.
fn setting_to<'a, T>(s: &'a App, bot: &BotId, pick: impl Fn(&'a Set) -> Option<T>) -> Option<T> {
    doing(s, bot, |act| match act {
        Act::Set(_, set) => pick(set),
        _ => None,
    })
}

/// Why the last change like this failed, for under its control.
fn failed(s: &App, cx: &Cx<App>, like: impl Fn(&Act) -> bool) -> Option<El> {
    let (_, why) = s.screens.bots.failed.iter().find(|(act, _)| like(act))?;
    Some(notice(cx, Tone::Danger, format!("Not changed. {}", said(why)), None))
}

/// As `failed`, of a bot's own settings.
fn unset(s: &App, cx: &Cx<App>, like: impl Fn(&Set) -> bool) -> Option<El> {
    failed(s, cx, |act| matches!(act, Act::Set(_, set) if like(set)))
}

static UNREAD: Kept<Got> = Kept { last: None, trouble: None };

fn kept<'a>(s: &'a App, read: &Read) -> &'a Kept<Got> {
    s.screens.bots.read.get(read).unwrap_or(&UNREAD)
}

/// Whatever failed on this page is read again.
fn again(s: &mut App) {
    let mine = &s.screens.bots;
    let lost = mine.shown.iter().filter(|r| kept(s, r).trouble.is_some());
    let lost: Vec<Read> = lost.cloned().collect();
    for read in lost {
        s.send(Ask::Again(read).into());
    }
}

/// Over a page's rows: why some of them are as they were last, or not there.
fn lost(s: &App, cx: &Cx<App>, reads: &[Read], what: &str) -> Option<El> {
    let read = reads.iter().find(|read| kept(s, read).trouble.is_some() && live(s))?;
    let view = kept(s, read).view(s, cx, what, again, |_| Vec::new());
    view.into_iter().next()
}

fn boxes(s: &App) -> Option<&Boxes> {
    match kept(s, &Read::Boxes).last.as_ref()? {
        Got::Boxes(it) => Some(it),
        _ => None,
    }
}

fn fleet(s: &App) -> Option<&Fleet> {
    match kept(s, &Read::Fleet).last.as_ref()? {
        Got::Fleet(it) => Some(it),
        _ => None,
    }
}

fn of(got: Option<&Got>) -> Option<&Of> {
    match got? {
        Got::Settings(it) | Got::Computer(it) => Some(it),
        _ => None,
    }
}

/// A bot's settings, as the workspace itself has them.
fn settings_of<'a>(s: &'a App, bot: &BotId) -> Option<&'a Settings> {
    of(kept(s, &Read::Settings(bot.clone())).last.as_ref()).map(|it| &it.settings)
}

/// Those its machine adds.
fn computer_of<'a>(s: &'a App, bot: &BotId, repo: Option<&str>) -> Option<&'a Settings> {
    let read = Read::Computer(bot.clone(), repo.map(Into::into));
    of(kept(s, &read).last.as_ref()).map(|it| &it.settings)
}

/// A bot, archived or not; by one of its repositories' folders too, which is a bot of its own to the hub.
fn record<'a>(s: &'a App, id: &BotId) -> Option<&'a Bot> {
    let bots = &fleet(s)?.bots;
    let own = bots.iter().find(|b| b.id() == *id);
    own.or_else(|| bots.iter().find(|b| b.repos.iter().any(|r| r.checkout == *id)))
}

/// Whose pages are open.
fn whose(s: &App) -> Option<BotId> {
    let id = settings::bot_id(s)?;
    Some(record(s, &id).map_or(id, Bot::id))
}

/// A page about a bot: `show` with whose it is.
fn about_bot(s: &App, cx: &mut Cx<App>, show: impl FnOnce(&App, &mut Cx<App>, &BotId) -> Leaf) -> Leaf {
    match whose(s) {
        Some(bot) => show(s, cx, &bot),
        None => leaf().child(plain_card(cx).child(note(cx, "This belongs to a bot: make one first."))),
    }
}

/// Whether what only an admin changes can be changed here: false for a member, and while the workspace holds it.
fn may(s: &App, bot: &BotId) -> bool {
    let read = Read::Settings(bot.clone());
    let locked = of(kept(s, &read).last.as_ref()).is_some_and(|it| it.read_only);
    settings::admin(s) && !locked
}

const ADMINS: &str = "Only admins can change this.";

/// The name of a bot the sidebar doesn't list: an archived one's.
pub fn title(s: &App, id: &BotId) -> Option<String> {
    record(s, id).map(|it| it.title.clone())
}

/// Every bot, and an open one when `settings::open_bot` was asked.
pub fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    list::page(s, cx)
}

/// What every bot gets.
pub fn defaults(s: &App, cx: &mut Cx<App>) -> Leaf {
    defaults::page(s, cx)
}

/// What the leads remember of the person.
pub fn memory(s: &App, cx: &mut Cx<App>) -> Leaf {
    memory::page(s, cx)
}

/// A bot’s own first page: its name, look, repositories, computer.
pub fn bot(s: &App, cx: &mut Cx<App>) -> Leaf {
    about_bot(s, cx, general::page)
}

/// A bot’s memory.
pub fn of_bot(s: &App, cx: &mut Cx<App>) -> Leaf {
    about_bot(s, cx, memory::of_bot)
}

/// Whether anything of its memory waits for an admin.
pub fn holds(s: &App) -> bool {
    let bot = whose(s);
    bot.is_some_and(|bot| memory::read_of(s, Some(&bot)).is_some_and(|m| !m.held.is_empty()))
}

/// What fleetd itself tells its agents.
pub fn prompts(s: &App, cx: &mut Cx<App>) -> Leaf {
    about_bot(s, cx, prompts::page)
}

/// Who merges, what it asks about, what it may use.
pub fn rules(s: &App, cx: &mut Cx<App>) -> Leaf {
    about_bot(s, cx, rules::page)
}
