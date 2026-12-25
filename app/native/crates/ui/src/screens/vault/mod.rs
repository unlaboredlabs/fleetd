//! Logins, cards and addresses: a page of Settings, and a bot’s variables.
//!
//! No value stays here longer than it is on show. What the person types is wiped with its form and goes from its field
//! straight into the call, where the link seals it. What they ask to see comes from the link after their computer's own
//! check, and is wiped after half a minute, when the window goes to the back, and when anything else comes on show. A
//! copy goes to the clipboard as a secret and leaves it after a minute. Values are never in a toast, a log or a menu.

mod activity;
mod check;
mod countries;
mod env;
mod fields;
mod form;
mod import;
mod item;
mod list;
mod model;
mod onepassword;
mod paste;
mod plain_env;
#[cfg(test)]
mod tests;

use std::rc::Rc;
use std::time::Duration;

use link::calls::vault::{Ask, Copied, Heard, Item, Keeps, Status, Var, What};
use link::model::{BotId, Trouble};
use rune::{Cx, El, TextEdit, Tx, WakeKey, text};

use self::model::Sort;
use super::settings::parts::{Kept, Leaf, said};
use super::settings::{self, Page};
use super::{Part, bots};
use crate::State as App;
use crate::kit::{self, Kind, Toast};
use crate::theme;

pub use check::ask as check;
pub use onepassword::account as account_1password;
pub use plain_env::row_of_bot;

/// When what is shown is hidden again.
const HIDE: WakeKey = WakeKey::new(30);
const SHOWN: f64 = 30.0;
const COPIED: Duration = Duration::from_secs(60);

pub struct State {
    /// The page of Settings on show, and the bot in hand there.
    at: Option<(Page, Option<BotId>)>,
    /// What the link was last told is on show.
    watched: Vec<What>,
    lists: Vec<Listed>,
    trash: bool,
    only: Option<Sort>,
    query: TextEdit,
    open: Option<item::Open>,
    status: Kept<Status>,
    /// The person's own 1Password.
    own: onepassword::State,
    /// A bot's variables on a workspace without a vault.
    vars: Option<(BotId, Kept<Vec<Var>>)>,
    sheet: Option<Sheet>,
    /// The last number a call went out with.
    n: u32,
    out: Vec<Out>,
    /// On its way to the clipboard, which only a frame can reach.
    copied: Option<Copied>,
    /// Where typing goes when its form has just closed.
    spare: TextEdit,
}

impl Default for State {
    fn default() -> Self {
        State {
            at: None,
            watched: Vec::new(),
            lists: Vec::new(),
            trash: false,
            only: None,
            query: TextEdit::new(""),
            open: None,
            status: Kept::default(),
            own: onepassword::State::default(),
            vars: None,
            sheet: None,
            n: 0,
            out: Vec::new(),
            copied: None,
            spare: fields::masked(),
        }
    }
}

/// A list as it was last read: the team's or a bot's, or its trash.
struct Listed {
    bot: Option<BotId>,
    trash: bool,
    got: Kept<Rc<Vec<Item>>>,
    /// Goes up with every read.
    read: u32,
}

/// The one dialog.
struct Sheet {
    /// The call it waits for; 0 for none.
    n: u32,
    trouble: Option<String>,
    body: Body,
}

enum Body {
    Form(form::Form),
    Paste(paste::Paste),
    Import(import::Import),
    /// For the trash, or out of it.
    Delete { item: Box<Item>, forever: bool },
    /// A variable set aside: to which bot.
    Move { item: Box<Item>, to: Option<BotId> },
    Unlock(TextEdit),
    Rotate,
    Activity(activity::All),
    RemoveToken,
    Var(Box<plain_env::Form>),
    VarRemove { bot: BotId, name: String, secret: bool },
}

/// A call that is still out: what it was for, and the item whose page was open.
struct Out {
    n: u32,
    of: Option<String>,
    after: After,
}

/// What a call was for, to say so once it is done.
enum After {
    Added,
    Edited,
    Pasted,
    Deleted(String),
    Gone(String),
    Restored,
    Moved(Option<BotId>),
    UsedBy,
    /// The words for it, and more of them.
    Vars(String, &'static str),
}

impl State {
    fn list(&mut self, bot: Option<BotId>, trash: bool) -> &mut Listed {
        let at = self.lists.iter().position(|l| l.bot == bot && l.trash == trash);
        let at = at.unwrap_or_else(|| {
            let got = Kept::default();
            self.lists.push(Listed { bot, trash, got, read: 0 });
            self.lists.len() - 1
        });
        &mut self.lists[at]
    }

    fn listed(&self, bot: Option<&BotId>, trash: bool) -> Option<&Listed> {
        self.lists.iter().find(|l| l.bot.as_ref() == bot && l.trash == trash)
    }

    /// The dialog, unless a call of its own is out.
    fn close(&mut self) {
        if self.sheet.as_ref().is_some_and(|s| s.n == 0) {
            self.sheet = None;
        }
    }

    fn sheet(&mut self, body: Body) {
        self.sheet = Some(Sheet { n: 0, trouble: None, body });
    }
}

fn has_vault(s: &App) -> bool {
    s.features.iter().any(|f| f == "vault")
}

/// Whether the workspace's items are the team's: older ones kept each person's apart.
fn team(s: &App) -> bool {
    s.features.iter().any(|f| f == "vault_team")
}

/// The time the pages go by: a picture's own, or now.
fn now(s: &App) -> i64 {
    s.shell.now.unwrap_or_else(crate::now)
}

fn bot_title(s: &App, id: &BotId) -> Option<String> {
    let listed = s.bots.iter().find(|b| b.id == *id).map(|b| b.title.clone());
    listed.or_else(|| bots::title(s, id))
}

fn machine(s: &App, id: &str) -> String {
    let named = s.machines.iter().find(|m| m.id == id).map(|m| m.name.clone());
    named.filter(|n| !n.is_empty()).unwrap_or_else(|| id.into())
}

/// A call whose answer comes back to `answered`; the dialog that made it waits for it.
fn send(s: &mut App, after: After, waits: bool, ask: impl FnOnce(u32) -> Ask) {
    let mine = &mut s.screens.vault;
    mine.n += 1;
    let n = mine.n;
    let of = mine.open.as_ref().map(|open| open.id.clone());
    mine.out.push(Out { n, of, after });
    if waits && let Some(sheet) = &mut mine.sheet {
        (sheet.n, sheet.trouble) = (n, None);
    }
    s.send(ask(n).into());
}

/// What a page needs to be read, and what is open on it.
fn wants(s: &App) -> Vec<What> {
    let mine = &s.screens.vault;
    let Some((page, bot)) = &mine.at else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let list = |bot: Option<BotId>, trash| What::List { bot, trash };
    match (page, bot, has_vault(s)) {
        (Page::Vault, _, true) => out.extend([list(None, mine.trash), What::Status]),
        (Page::BotVault, Some(bot), true) => {
            out.extend([list(Some(bot.clone()), mine.trash), What::Status]);
        }
        (Page::Bot, Some(bot), true) => out.push(list(Some(bot.clone()), false)),
        (Page::Bot, Some(bot), false) => out.push(What::Env(bot.clone())),
        (Page::Account, ..) => out.push(What::Token),
        _ => {}
    }
    out.extend(mine.open.as_ref().map(|open| What::Item(open.id.clone())));
    if matches!(mine.sheet.as_ref().map(|s| &s.body), Some(Body::Import(_))) {
        out.push(What::Token);
    }
    out
}

impl Part for State {
    fn tick(s: &mut App, now: f64, tx: &mut Tx) -> bool {
        let settings = &s.screens.settings;
        let at = settings.open.then(|| (settings.page, settings::bot_id(s)));
        let mut draw = false;
        if s.screens.vault.at != at {
            let mine = &mut s.screens.vault;
            draw = mine.open.is_some() || mine.sheet.is_some();
            (mine.open, mine.sheet, mine.trash, mine.only) = (None, None, false, None);
            mine.query.clear();
            mine.own.leave();
            mine.at = at;
        }
        let want = wants(s);
        if s.screens.vault.watched != want {
            s.send(Ask::Watch(want.clone()).into());
            s.screens.vault.watched = want;
        }
        let mine = &mut s.screens.vault;
        if let Some(copied) = mine.copied.take() {
            tx.copy_secret(copied.words(), COPIED);
        }
        if let Some(open) = &mut mine.open {
            draw |= open.tick(now, tx);
        }
        draw
    }

    fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
        let sheet = s.screens.vault.sheet.as_ref()?;
        let on = &sheet.body;
        Some(match on {
            Body::Form(form) => form::dialog(s, cx, sheet, form),
            Body::Paste(paste) => paste::dialog(s, cx, sheet, paste),
            Body::Import(import) => import::dialog(s, cx, sheet, import),
            Body::Delete { item, forever } => item::delete(cx, sheet, item, *forever),
            Body::Move { item, to } => list::to_bot(s, cx, sheet, item, to.as_ref()),
            Body::Unlock(typed) => list::unlock(cx, sheet, typed),
            Body::Rotate => list::rotate(cx, sheet),
            Body::Activity(all) => activity::dialog(s, cx, all),
            Body::RemoveToken => onepassword::remove(cx, sheet),
            Body::Var(form) => plain_env::dialog(s, cx, sheet, form),
            Body::VarRemove { name, secret, .. } => {
                plain_env::remove(cx, sheet, name, *secret)
            }
        })
    }
}

/// The parts of a dialog every one of them has.
struct Sheeted<'a> {
    title: String,
    words: Option<String>,
    body: Vec<El>,
    /// The button's words, and those while it works.
    verb: (&'a str, &'a str),
    kind: Kind,
    ready: bool,
    width: f32,
}

fn dialog(
    cx: &Cx<App>,
    sheet: &Sheet,
    it: Sheeted,
    go: impl Fn(&mut App, &mut Tx) + 'static,
) -> El {
    let t = theme::of(cx);
    let busy = sheet.n != 0;
    // What is wrong stands beside the button, in sight however long the form is.
    let trouble = sheet.trouble.as_ref().map(|why| {
        let words = text(why.clone()).font(theme::sm()).color(t.danger).wrap();
        words.key("vault.trouble").role("alert").grow(1.0).min_w(0.0).self_center()
    });
    let cancel = kit::button(cx, "vault.cancel", "Cancel", Kind::Secondary, close).disabled(busy);
    let words = if busy { it.verb.1 } else { it.verb.0 };
    let go = kit::button(cx, "vault.go", words, it.kind, go).busy(busy).disabled(!it.ready);
    let mut foot: Vec<El> = trouble.into_iter().collect();
    foot.extend([cancel.build(), go.build()]);
    shell(cx, it.title, it.words, it.body, foot, it.width)
}

/// As wide as today's: a form, and a dialog that holds a list or a page of text.
const FORM: f32 = 520.0;
const WIDE: f32 = 760.0;

fn shell(
    cx: &Cx<App>,
    title: String,
    words: Option<String>,
    body: Vec<El>,
    foot: Vec<El>,
    width: f32,
) -> El {
    let it = kit::Dialog { title, words, body, foot, width };
    kit::dialog(cx, "vault.dialog", it, close)
}

fn close(s: &mut App) {
    s.screens.vault.close();
}

/// What the link says.
pub(crate) fn heard(s: &mut App, heard: Heard) {
    let mine = &mut s.screens.vault;
    match heard {
        Heard::List { bot, trash, got } => {
            let list = mine.list(bot, trash);
            list.read += 1;
            list.got.heard(got.map(Rc::new));
        }
        Heard::Item(id, got) => item::heard(s, &id, got),
        Heard::Activity { item, before, got } => activity::heard(s, &item, before, got),
        Heard::Status(got) => mine.status.heard(got),
        Heard::Token(got) => mine.own.token.heard(got),
        Heard::Env(bot, got) => {
            let on = mine.at.as_ref().and_then(|(_, bot)| bot.as_ref());
            // Not in the place of those on show, when another bot's come late.
            if mine.vars.as_ref().is_none_or(|(b, _)| *b != bot && on != Some(b)) {
                mine.vars = Some((bot.clone(), Kept::default()));
            }
            if let Some((_, vars)) = mine.vars.as_mut().filter(|(b, _)| *b == bot) {
                vars.heard(got);
            }
        }
        Heard::Saved(n, got) => answered(s, n, got.map(Some)),
        Heard::Done(n, why) => answered(s, n, why.map_or(Ok(None), Err)),
        Heard::Shown(id, got) => item::shown(s, &id, got),
        Heard::Copy { item, field, got } => item::copied(s, &item, field, got),
        Heard::Unlocked(why) => {
            if settled(s, |b| matches!(b, Body::Unlock(_)), why, "Couldn't unlock the vault") {
                s.toast = Some(Toast::new("The vault is unlocked", "").good());
            }
        }
        Heard::Rotated(got) => {
            let count = got.as_ref().copied().unwrap_or(0);
            if settled(s, |b| matches!(b, Body::Rotate), got.err(), "Couldn't rotate the vault's key") {
                let more = format!("{} now encrypted with the new key.", items(count as usize));
                s.toast = Some(Toast::new("The vault key is rotated", more).good());
            }
        }
        Heard::Found(n, got) => import::found(s, n, got),
        Heard::Imported(n, got) => import::imported(s, n, got),
        Heard::TokenSaved(why) => onepassword::saved(s, why),
        Heard::Tested(got) => onepassword::tested(s, got),
        Heard::TokenRemoved(why) => {
            if settled(s, |b| matches!(b, Body::RemoveToken), why, "Couldn't remove the token") {
                s.screens.vault.own.leave();
            }
        }
    }
}

fn items(n: usize) -> String {
    model::count(n, "item")
}

/// The answer to a dialog's one call that has no number: closes it, or says there what went wrong.
fn settled(s: &mut App, whose: fn(&Body) -> bool, why: Option<Trouble>, failed: &str) -> bool {
    let mine = &mut s.screens.vault;
    let sheet = mine.sheet.as_mut().filter(|sheet| whose(&sheet.body));
    match (why, sheet) {
        (None, Some(_)) => mine.sheet = None,
        (None, None) => {}
        (Some(why), Some(sheet)) => {
            (sheet.n, sheet.trouble) = (0, Some(said(&why)));
            return false;
        }
        (Some(why), None) => {
            s.toast = Some(Toast::new(failed, said(&why)).bad());
            return false;
        }
    }
    true
}

/// The answer to a call that went out by [`send`].
fn answered(s: &mut App, n: u32, got: Result<Option<Box<Item>>, Trouble>) {
    let mine = &mut s.screens.vault;
    let Some(at) = mine.out.iter().position(|out| out.n == n) else {
        return;
    };
    let Out { of, after, .. } = mine.out.swap_remove(at);
    // Another dialog or another item may be open by now: theirs isn't touched.
    let its = mine.sheet.as_ref().is_some_and(|sheet| sheet.n == n);
    let still = |open: &item::Open| Some(&open.id) == of.as_ref();
    if matches!(after, After::UsedBy)
        && let Some(open) = mine.open.as_mut().filter(|open| still(open))
    {
        open.by = None;
    }
    let item = match got {
        Ok(item) => item,
        Err(why) => {
            let why = said(&why);
            match mine.sheet.as_mut().filter(|_| its) {
                Some(sheet) => {
                    let why = match &sheet.body {
                        Body::Paste(paste) => paste.failed(&why),
                        _ => why,
                    };
                    (sheet.n, sheet.trouble) = (0, Some(why));
                }
                None => s.toast = Some(Toast::new("That didn't work", why).bad()),
            }
            if let Some(open) = s.screens.vault.open.as_mut().filter(|open| still(open)) {
                open.busy = false;
            }
            return;
        }
    };
    if matches!(after, After::Pasted) {
        return paste::saved(s, its);
    }
    if its {
        mine.sheet = None;
    }
    let title = item.as_deref().map_or(String::new(), |it| model::title(it).to_string());
    let variable = item.as_deref().is_some_and(|it| Sort::of(it) == Sort::Env);
    let next = if variable { "Agents get it from their next start." } else { "" };
    let toast = match after {
        After::Added => {
            // The new one's own page, wherever the list stood.
            let on = its && matches!(mine.at, Some((Page::Vault | Page::BotVault, _)));
            if let Some(item) = item.filter(|_| on) {
                mine.trash = false;
                mine.open = Some(item::Open::new(*item));
            }
            Toast::new(format!("Added {title}"), next)
        }
        After::Edited => Toast::new(format!("Saved {title}"), next),
        After::Deleted(title) => {
            mine.open.take_if(|open| still(open));
            Toast::new(format!("Deleted {title}"), "It's in the trash for 30 days.")
        }
        After::Gone(title) => {
            mine.open.take_if(|open| still(open));
            Toast::new(format!("{title} is gone for good"), "")
        }
        After::Restored => {
            mine.open.take_if(|open| still(open));
            Toast::new(format!("Restored {title}"), "")
        }
        After::Moved(None) => Toast::new(format!("Moved {title} to the workspace vault"), ""),
        After::Moved(Some(bot)) => {
            let bot = bot_title(s, &bot).unwrap_or("the bot".into());
            Toast::new(format!("Added {title} to {bot}"), "Its agents get it from their next start.")
        }
        After::Vars(words, more) => Toast::new(words, more),
        After::UsedBy | After::Pasted => return,
    };
    s.toast = Some(toast.good());
}

/// The workspace’s.
pub fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    list::page(s, cx, None)
}

/// A bot’s variables; `settings::bot` says whose.
pub fn of_bot(s: &App, cx: &mut Cx<App>) -> Leaf {
    list::page(s, cx, settings::bot_id(s))
}

/// Opens the form for a new card over whatever page of Settings is on show: for a bot that may pay.
// Opened by the page of a bot that may pay, which is to come.
#[allow(dead_code)]
pub(crate) fn add_card(s: &mut App, _: &mut Tx) {
    form::add(s, Sort::Card, None);
}

/// Where the vault's key is, in the middle of a sentence.
fn kept_in(kept: &Keeps) -> &'static str {
    match kept {
        Keeps::File => "a file on the workspace, outside its database",
        Keeps::Keyring => "the workspace's keychain",
        Keeps::Passphrase => "a passphrase, typed after each restart",
        Keeps::Other(_) => "a place this app doesn't know yet",
    }
}
