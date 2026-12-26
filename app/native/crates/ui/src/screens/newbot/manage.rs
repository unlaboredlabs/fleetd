//! What a person does to a bot that is there: its name, putting it away or back, and deleting it. The list's menu and
//! the bot's settings call these.

use link::calls::projects::{Act, Ask, Holds};
use link::calls::repo::tilde;
use link::model::{Bot, BotId, Trouble};
use rune::{Cx, El, TextEdit, Tx, col, text};

use super::discovery::problem;
use super::{Prefill, ask, name_problem, ours};
use crate::State as App;
use crate::kit::field::field;
use crate::kit::menu::{Item, item};
use crate::kit::{self, Dialog, Kind, Toast};
use crate::screens::settings::{self, Page};
use crate::theme;

#[derive(Default)]
pub struct State {
    asks: Option<Dialogs>,
    /// The name being typed; it needs a place that is always there.
    name: TextEdit,
    /// A folder's path on its way to the clipboard, which only a turn of the window reaches.
    copies: Option<String>,
    /// Those put away in this window, each once: the list may still have one, and later it has no name for it.
    away: Vec<Away>,
}

/// A bot that was put away. It leaves the list at once and comes back if the workspace says no.
struct Away {
    bot: Bot,
    /// Its place among the others.
    at: usize,
    /// The list has it no more, whatever the workspace still sends.
    hidden: bool,
    /// The workspace's own list still has it.
    listed: bool,
    /// The workspace did it.
    done: bool,
}

struct Dialogs {
    bot: BotId,
    title: String,
    /// It was pressed: nothing closes it until the workspace answers.
    busy: bool,
    error: Option<Trouble>,
    what: What,
}

enum What {
    Rename,
    Remove {
        folder: bool,
        /// Read afresh each time: it may hold new work by now.
        holds: Option<Result<Holds, Trouble>>,
    },
}

fn asks(s: &mut App, bot: &BotId, what: What) -> bool {
    let Some(title) = known(s, bot) else {
        return false;
    };
    s.menu = None;
    s.screens.newbot.manage.asks = Some(Dialogs {
        bot: bot.clone(),
        title,
        busy: false,
        error: None,
        what,
    });
    true
}

/// Its name, of an archived one too: those stand in Settings alone.
pub(super) fn known(s: &App, bot: &BotId) -> Option<String> {
    let here = s.bots.iter().find(|b| b.id == *bot);
    here.map(|b| b.title.clone())
        .or_else(|| crate::screens::bots::title(s, bot))
        .or_else(|| gone(s, bot).map(|it| it.bot.title.clone()))
}

fn gone<'a>(s: &'a App, bot: &BotId) -> Option<&'a Away> {
    s.screens.newbot.manage.away.iter().find(|it| it.bot.id == *bot)
}

/// Whether it is on its way out and the workspace hasn't answered.
pub(crate) fn leaving(s: &App, bot: &BotId) -> bool {
    gone(s, bot).is_some_and(|it| it.hidden && !it.done)
}

/// The workspace's list, without those just put away: it hears of them a while later.
pub(crate) fn listed(s: &mut App, mut bots: Vec<Bot>) -> Vec<Bot> {
    for it in s.screens.newbot.manage.away.iter_mut().filter(|it| it.hidden) {
        let still = bots.iter().position(|b| b.id == it.bot.id);
        it.listed = still.is_some();
        match still {
            Some(at) => it.bot = bots.remove(at),
            // From here on the list is right by itself.
            None => it.hidden = !it.done,
        }
    }
    bots
}

/// Asks for another name.
pub fn rename(s: &mut App, bot: &BotId) {
    if asks(s, bot, What::Rename) {
        let mine = &mut s.screens.newbot.manage;
        mine.name = TextEdit::new(mine.asks.as_ref().map_or("", |a| &a.title));
        let all = mine.name.text.len();
        mine.name.set_selection(0, all);
    }
}

/// Asks whether it really goes, once it is known what would go with it.
pub fn remove(s: &mut App, bot: &BotId) {
    let what = What::Remove {
        folder: false,
        holds: None,
    };
    if asks(s, bot, what) {
        ask(s, Ask::Holds(bot.clone()));
    }
}

/// Out of the way, with its chat, memory and folder kept; or back.
pub fn archive(s: &mut App, bot: &BotId, away: bool) {
    s.menu = None;
    ask(s, Ask::Archive(bot.clone(), away));
    if !away {
        // The list has it again as soon as the workspace does.
        if let Some(it) = s.screens.newbot.manage.away.iter_mut().find(|it| it.bot.id == *bot) {
            it.hidden = false;
        }
        return;
    }
    let Some(at) = s.bots.iter().position(|b| b.id == *bot) else {
        return;
    };
    let it = Away { bot: s.bots.remove(at), at, hidden: true, listed: true, done: false };
    let mine = &mut s.screens.newbot.manage.away;
    mine.retain(|it| it.bot.id != *bot);
    mine.push(it);
    if s.open.as_ref() == Some(bot) {
        if s.bots.is_empty() {
            s.open = None;
            s.messages.clear();
        }
        s.next_chat();
    }
}

/// The workspace answered: it stays away, or stands where it stood.
fn settled(s: &mut App, bot: &BotId, away: bool) {
    let Some(it) = s.screens.newbot.manage.away.iter_mut().find(|it| it.bot.id == *bot && it.hidden) else {
        return;
    };
    // A list that lost it already is right by itself.
    (it.hidden, it.done) = (away && it.listed, away);
    if !away && it.listed {
        let (bot, at) = (it.bot.clone(), it.at.min(s.bots.len()));
        s.bots.insert(at, bot);
        if s.open.is_none() {
            s.next_chat();
        }
    }
}

/// The rows of a bot's menu, after its place in the list.
pub fn items(s: &App, bot: &BotId) -> Vec<Item> {
    let does = |words: &str, run: fn(&mut App, &BotId)| {
        let bot = bot.clone();
        item(words, move |s, _| run(s, &bot))
    };
    let to_settings = |s: &mut App, bot: &BotId| settings::open_bot(s, bot.clone(), Page::Bot);
    let mut out: Vec<Item> = vec![
        does("Rename…", rename).into(),
        does("Open settings", to_settings).into(),
    ];
    // A path says nothing of fleetd's computers.
    if !ours(&bot.machine) {
        out.push(does("Copy path", |s, bot| ask(s, Ask::Path(bot.clone()))).into());
    }
    out.push(Item::Line);
    out.push(does("Archive", |s, bot| archive(s, bot, true)).into());
    // Only an admin deletes a bot.
    if settings::admin(s) {
        out.push(Item::Line);
        out.push(does("Delete…", remove).danger().into());
    }
    out
}

pub fn path(s: &mut App, out: Result<String, Trouble>) {
    match out {
        Ok(path) => s.screens.newbot.manage.copies = Some(path),
        Err(why) => s.toast = Some(Toast::new("Couldn’t copy its path", problem(&why.message, why.fix.as_deref())).bad()),
    }
}

/// Copies what `path` left.
pub fn copies(s: &mut App, tx: &mut Tx) {
    if let Some(path) = s.screens.newbot.manage.copies.take() {
        s.toast = Some(Toast::new("Path copied", tilde(&path).to_string()));
        tx.copy(path);
    }
}

fn close(s: &mut App) {
    let mine = &mut s.screens.newbot.manage;
    if mine.asks.as_ref().is_some_and(|a| !a.busy) {
        mine.asks = None;
    }
}

/// The new name, when there is one to save.
fn new_name(mine: &State) -> Option<&str> {
    let (now, name) = (mine.asks.as_ref()?, mine.name.text.trim());
    let ready = !now.busy && !name.is_empty() && name != now.title && name_problem(name).is_none();
    ready.then_some(name)
}

/// The dialog's main button.
fn go(s: &mut App) {
    let mine = &mut s.screens.newbot.manage;
    let name = new_name(mine).map(str::to_string);
    let Some(now) = mine.asks.as_mut().filter(|a| !a.busy) else {
        return;
    };
    let bot = now.bot.clone();
    let next = match (&now.what, name) {
        (What::Rename, Some(name)) => Ask::Rename(bot, name),
        (What::Remove { folder, holds: Some(Ok(h)) }, _) if h.unsaved.is_ok() => Ask::Remove {
            bot,
            folder: *folder,
        },
        _ => return,
    };
    (now.busy, now.error) = (true, None);
    ask(s, next);
}

pub fn holds(s: &mut App, bot: &BotId, read: Result<Holds, Trouble>) {
    if let Some(now) = s.screens.newbot.manage.asks.as_mut().filter(|a| a.bot == *bot)
        && let What::Remove { holds, .. } = &mut now.what
    {
        *holds = Some(read);
    }
}

/// The workspace did it, or didn't.
pub fn did(s: &mut App, bot: &BotId, act: Act, out: Result<(), Trouble>) {
    let title = super::title(s, bot);
    let says = |why: &Trouble| problem(&why.message, why.fix.as_deref());
    match act {
        Act::Merges => {}
        Act::Archived | Act::Back => {
            let away = act == Act::Archived;
            if away {
                settled(s, bot, out.is_ok());
            }
            s.toast = Some(match out {
                Ok(()) if away => {
                    let more = "Its chat, memory and folder stay. Settings › Bots › Archived brings it back.";
                    let bot = bot.clone();
                    let undo = move |s: &mut App, _: &mut Tx| archive(s, &bot, false);
                    Toast::new(format!("{title} archived"), more).action("Undo", undo).stays(8.0)
                }
                Ok(()) => Toast::new(format!("{title} is back"), ""),
                Err(why) if away => Toast::new(format!("Couldn’t archive {title}"), says(&why)).bad(),
                Err(why) => Toast::new(format!("Couldn’t bring {title} back"), says(&why)).bad(),
            });
        }
        Act::Renamed | Act::Removed { .. } => {
            let mine = &mut s.screens.newbot.manage;
            let Some(now) = mine.asks.as_mut().filter(|a| a.bot == *bot) else {
                return;
            };
            if let Err(why) = out {
                (now.busy, now.error) = (false, Some(why));
                return;
            }
            if let (Act::Removed { folder }, Some(now)) = (act, mine.asks.take()) {
                s.toast = Some(removed(now, folder));
            }
        }
    }
}

fn removed(now: Dialogs, folder: bool) -> Toast {
    let title = format!("{} deleted", now.title);
    let What::Remove { holds: Some(Ok(holds)), .. } = now.what else {
        return Toast::new(title, "");
    };
    if folder || ours(&now.bot.machine) {
        return Toast::new(title, "Its folder is gone too.");
    }
    let more = if holds.plain { "Its folder stays." } else { "Its checkout and branches stay." };
    let (path, machine) = (holds.path, now.bot.machine);
    // As a new bot, with nothing that this one had.
    Toast::new(title, more).stays(8.0).action("Add the folder again", move |s: &mut App, _| {
        let prefill = Prefill {
            text: path.to_string(),
            machine: Some(machine.to_string()),
            note: None,
        };
        super::open(s, Some(prefill));
    })
}

pub fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
    let mine = &s.screens.newbot.manage;
    let now = mine.asks.as_ref()?;
    let ready = match &now.what {
        What::Rename => new_name(mine).is_some(),
        What::Remove { holds, .. } => holds.as_ref().is_some_and(|h| h.as_ref().is_ok_and(|h| h.unsaved.is_ok())),
    };
    let foot = |label: &str, doing: &str, kind| {
        let cancel = kit::button(cx, "bot.cancel", "Cancel", Kind::Secondary, |s: &mut App, _: &mut Tx| close(s));
        let go = |s: &mut App, _: &mut Tx| go(s);
        let go = kit::button(cx, "bot.go", if now.busy { doing } else { label }, kind, go);
        vec![cancel.disabled(now.busy).build(), go.busy(now.busy).disabled(!ready && !now.busy).build()]
    };
    let (title, words, body, foot) = match &now.what {
        What::Rename => (
            format!("Rename {}", now.title),
            "Its chat, memory and folder stay as they are; only what fleetd calls it changes.".to_string(),
            renames(mine, now, cx),
            foot("Rename", "Renaming…", Kind::Primary),
        ),
        What::Remove { folder, holds } => (
            format!("Delete {}?", now.title),
            format!(
                "{}'s chats, agents and settings are deleted, with everything else fleetd keeps for it. {} This can't \
                 be undone.",
                now.title,
                match ours(&now.bot.machine) {
                    true => "Its folder is deleted too, with every file in it, uncommitted work included.",
                    false => "Its folder stays unless you tick below.",
                }
            ),
            removes(now, *folder, holds.as_ref(), cx),
            foot("Delete", "Deleting…", Kind::Danger),
        ),
    };
    let dialog = Dialog {
        title,
        words: Some(words),
        body,
        foot,
        width: 520.0,
    };
    Some(kit::dialog(cx, "bot.asks", dialog, |s: &mut App, _: &mut Tx| close(s)))
}

fn renames(mine: &State, now: &Dialogs, cx: &Cx<App>) -> Vec<El> {
    let t = theme::of(cx);
    let said = now.error.as_ref().map(|e| problem(&e.message, e.fix.as_deref()));
    let wrong = name_problem(&mine.name.text).map(str::to_string);
    let nothing = said.is_some().then(|| text("Nothing changed.").font(theme::xs()).color(t.quiet));
    let name = field(cx, "bot.name", "Name", &mine.name, |s| &mut s.screens.newbot.manage.name)
        .error(wrong.or(said))
        .disabled(now.busy)
        .autofocus()
        .on_submit(|s, _| go(s))
        .build();
    [name].into_iter().chain(nothing).collect()
}

fn removes(now: &Dialogs, folder: bool, holds: Option<&Result<Holds, Trouble>>, cx: &Cx<App>) -> Vec<El> {
    let t = theme::of(cx);
    let small = |words: &str, color| kit::said(t, words, theme::sm(), color).wrap();
    let mut body = Vec::new();
    let mut path = None;
    let blocked = |why: Option<&str>| {
        let why = why.unwrap_or("its machine hasn't listed them yet.");
        let says = format!("Its working copies can't be checked for unsaved work right now: {why} Delete it once they can.");
        small(&says, t.warning).role("alert")
    };
    match holds {
        None => body.push(small("Checking its working copies for unsaved work…", t.quiet).role("status")),
        Some(Err(why)) => body.push(blocked(Some(&problem(&why.message, why.fix.as_deref())))),
        Some(Ok(h)) => {
            path = Some(tilde(&h.path));
            match &h.unsaved {
                Err(why) => body.push(blocked(why.as_deref())),
                Ok(list) if !list.is_empty() => {
                    let (these, have) = match list.len() {
                        1 => ("This working copy", "has"),
                        _ => ("These working copies", "have"),
                    };
                    let says = format!("{these} {have} changes that were never committed, and they are lost:");
                    let rows = list.iter().map(|w| {
                        text(w.to_string()).font(theme::sm().mono()).color(t.text).wrap_anywhere().pl(16.0)
                    });
                    let says = text(says).font(theme::md()).color(t.warning).wrap();
                    body.push(col().w_full().gap(4.0).role("alert").child(says).children(rows));
                }
                Ok(_) => {}
            }
        }
    }
    let label = match path {
        Some(path) => format!("Also delete its folder, {path}"),
        None => "Also delete its folder".into(),
    };
    let more = "Every file in it goes, uncommitted work included.".to_string();
    let toggle = |s: &mut App, _: &mut Tx| {
        if let Some(Dialogs { what: What::Remove { folder, .. }, .. }) = &mut s.screens.newbot.manage.asks {
            *folder = !*folder;
        }
    };
    // On fleetd's computers the folder always goes.
    if !ours(&now.bot.machine) {
        body.push(kit::check(cx, "bot.folder", label, Some(more), folder, now.busy, toggle));
    }
    if let Some(why) = &now.error {
        let says = kit::said(t, &why.message, theme::md(), t.danger).wrap();
        let fix = why.fix.as_deref().map(|f| kit::said(t, f, theme::md(), t.quiet).wrap());
        body.push(col().w_full().role("alert").child(says).children(fix));
    }
    body
}
