//! Logins, cards, addresses and variables, and what used them.
//!
//! Three things hold here, each with its test below. What a person typed is sealed on this computer to the one that
//! may open it, before the call that carries it. A value comes back only after the person has shown that they are
//! there, sealed to a key made for that one answer. And nothing the hub says of the vault is kept for the next start.

mod sealed;
mod shapes;

use std::time::{Duration, Instant};

use super::{Desk, Reading};
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::{BotId, Trouble};
use crate::seal::{open::Once, seal};
use crate::wire::{Shape, Wire};

pub use crate::seal::Secret;
use sealed::{check, invalid, object, refused};
pub use sealed::{Check, Checked, Copied, Fields, Values, check_with, forget};
pub use shapes::{
    About, Candidate, Holder, Item, Keeps, Kind, Meta, Migration, Moving, Outcome, Plain,
    Scope, Sink, Source, Status, Token, Tried, Used, UsedBy, Var, VarKind,
};

/// How long a passed check covers the same item, so showing and then copying asks once.
pub const PASS: Duration = Duration::from_secs(30);
/// 1Password's own library may have to be put on a machine first.
const ONE_PASSWORD: Duration = Duration::from_secs(240);
/// Uses in one page of an item's activity.
pub const PAGE: usize = 100;

/// What a page shows, read when it comes on show and again when it changes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum What {
    /// The team's items, or a bot's variables; its trash instead.
    List { bot: Option<BotId>, trash: bool },
    Item(String),
    /// The vault's key and what still moves in.
    Status,
    /// The person's own 1Password token.
    Token,
    /// A bot's variables on a workspace without a vault.
    Env(BotId),
}

#[derive(Debug)]
pub enum Ask {
    /// All that is on show now.
    Watch(Vec<What>),
    /// Once more, after a failure.
    Read(What),
    /// The uses of an item before this one, or the last.
    Activity { item: String, before: Option<u64> },
    /// `n` comes back with the answer, here and below: whose form it was.
    Save { n: u32, save: Save },
    UsedBy { n: u32, item: String, by: UsedBy },
    /// All of these fields, once the person has shown that they are there.
    Show { item: String, label: String, fields: Vec<&'static str> },
    /// One field, on the same terms, for the clipboard.
    Copy { item: String, label: String, field: &'static str },
    /// To the trash; `forever`, out of it.
    Delete { n: u32, item: String, forever: bool },
    Restore { n: u32, item: String },
    /// An item set aside: a variable to this bot, anything else to the team.
    Move { n: u32, item: String, to: Option<BotId> },
    Unlock(Secret),
    Rotate,
    /// Searches the person's 1Password.
    Find { n: u32, query: String },
    Import { n: u32, refs: Vec<String> },
    /// The person's 1Password token, for each machine that has a key to seal it to.
    SetToken { token: Secret, to: Vec<Holds> },
    TestToken,
    RemoveToken,
    /// A bot's variables on a workspace without a vault; `key`: its machine's.
    EnvSet { n: u32, bot: BotId, key: Option<String>, set: Vec<(String, New)>, remove: Vec<String> },
}

/// An item to save. What isn't given stays as it is.
#[derive(Clone, Debug)]
pub struct Save {
    pub to: To,
    pub label: String,
    pub sites: Option<Vec<String>>,
    pub secret: Option<bool>,
    pub fields: Fields,
}

#[derive(Clone, Debug, PartialEq)]
pub enum To {
    /// A new one of the team's.
    Team(Kind),
    /// A new variable of this name for this bot. The hub refuses one that is there: its new value goes to the item.
    Env(String, BotId),
    Item(String),
}

/// A machine that keeps the person's token, and its key.
#[derive(Clone, Debug)]
pub struct Holds {
    pub machine: String,
    pub name: String,
    pub key: String,
}

/// A variable's new value on a workspace without a vault.
#[derive(Clone, Debug)]
pub enum New {
    Plain(Plain),
    Secret(Secret),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    List { bot: Option<BotId>, trash: bool, got: Result<Vec<Item>, Trouble> },
    /// With its last uses, the newest first.
    Item(String, Result<Box<(Item, Vec<Used>)>, Trouble>),
    Activity { item: String, before: Option<u64>, got: Result<(Vec<Used>, bool), Trouble> },
    Status(Result<Status, Trouble>),
    Token(Result<Option<Token>, Trouble>),
    Env(BotId, Result<Vec<Var>, Trouble>),
    Saved(u32, Result<Box<Item>, Trouble>),
    /// What has no answer but that it was done.
    Done(u32, Option<Trouble>),
    /// Its trouble's code is `cancelled` when the person said no.
    Shown(String, Result<Values, Trouble>),
    Copy { item: String, field: &'static str, got: Result<Copied, Trouble> },
    Unlocked(Option<Trouble>),
    /// How many items.
    Rotated(Result<u64, Trouble>),
    Found(u32, Result<Vec<Candidate>, Trouble>),
    /// What came in, and of what didn't its reference and why.
    Imported(u32, Result<Came, Trouble>),
    TokenSaved(Option<Trouble>),
    Tested(Result<Tried, Trouble>),
    TokenRemoved(Option<Trouble>),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Came {
    pub items: usize,
    pub errors: Vec<(String, String)>,
}

pub enum Tag {
    Read(What),
    Activity(String, Option<u64>),
    /// The hub's own key, for what waits to be sealed to it.
    Key(Waits),
    Saved(u32),
    Done(u32),
    Env(u32, BotId),
    /// The person's own answer.
    Checked(Wanted, Checked),
    /// The hub's, sealed to this key.
    Opened(Wanted, Once),
    Unlocked,
    Rotated,
    Found(u32),
    Imported(u32),
    TokenSaved,
    Tested,
    TokenRemoved,
}

/// A value of the vault that is still in the clear, on its way to being sealed.
pub enum Waits {
    /// The call's input without its last field.
    Save(u32, Obj, Secret),
    Unlock(Secret),
}

/// What a value was asked for.
pub struct Wanted {
    item: String,
    fields: Vec<&'static str>,
    /// This one alone, for the clipboard.
    copy: Option<&'static str>,
}

struct Seen {
    what: What,
    reading: Reading,
    /// Its last read failed: read again once the link is back.
    failed: bool,
}

pub struct Area {
    on: Vec<Seen>,
    /// The items the person has shown that they are there for, and until when.
    passed: Vec<(String, Instant)>,
    check: Check,
}

impl Default for Area {
    fn default() -> Self {
        Area {
            on: Vec::new(),
            passed: Vec::new(),
            check: check(),
        }
    }
}

impl Area {
    fn read(&mut self, desk: &mut dyn Desk<Self>, which: impl Fn(&What) -> bool) {
        for seen in self.on.iter_mut().filter(|s| which(&s.what)) {
            if seen.reading.want() {
                send(desk, &seen.what);
            }
        }
    }

    /// A read's answer: its words to the window, and once more when it changed meanwhile.
    fn came(&mut self, desk: &mut dyn Desk<Self>, what: What, got: Result<Json<'_>, CallError>) {
        if let Some(seen) = self.on.iter_mut().find(|s| s.what == what) {
            seen.failed = got.is_err();
            if seen.reading.came() {
                send(desk, &what);
            }
        }
        desk.say(match what {
            What::List { bot, trash } => {
                let got = read(got, shapes::List::wire).map(|l| l.items);
                Heard::List { bot, trash, got }
            }
            What::Item(id) => {
                let got = read(got, shapes::One::wire);
                Heard::Item(id, got.map(|o| Box::new((o.item, o.activity))))
            }
            What::Status => Heard::Status(read(got, Status::wire)),
            What::Token => Heard::Token(read(got, shapes::Mine::wire).map(|m| m.token)),
            What::Env(bot) => {
                Heard::Env(bot, read(got, shapes::Env::wire).map(|e| e.settings.env))
            }
        });
    }

    /// Asks the person first, unless they were just asked for this item.
    fn want(&mut self, desk: &mut dyn Desk<Self>, wanted: Wanted, words: String) {
        let now = Instant::now();
        self.passed.retain(|(_, until)| *until > now);
        if self.passed.iter().any(|(item, _)| *item == wanted.item) {
            return reveal(desk, wanted);
        }
        let check = self.check;
        desk.aside(
            "vault check",
            Box::new(move || {
                let said = check(&words);
                Tag::Checked(wanted, said)
            }),
        );
    }
}

/// The call for what a page shows.
fn send(desk: &mut dyn Desk<Area>, what: &What) {
    let (tool, input) = match what {
        What::List { bot, trash } => {
            let input = place(Obj::new(), bot.as_ref());
            ("vault_list", if *trash { input.bool("trash", true) } else { input })
        }
        What::Item(id) => ("vault_get", Obj::new().str("itemId", id)),
        What::Status => ("vault_status", Obj::new()),
        What::Token => ("onepassword_get", Obj::new()),
        What::Env(bot) => {
            let input = place(Obj::new(), Some(bot)).bool("machine", false);
            ("project_settings_get", input)
        }
    };
    desk.call(tool, &input.end(), CALL_TIMEOUT, Tag::Read(what.clone()));
}

fn place(input: Obj, bot: Option<&BotId>) -> Obj {
    input.maybe(bot, |o, bot| {
        o.str("machineId", &bot.machine).str("projectId", &bot.project)
    })
}

/// Asks the hub to seal these fields to a key made for this answer alone. Only [`Area::want`] and the answer to its
/// question come here.
fn reveal(desk: &mut dyn Desk<Area>, wanted: Wanted) {
    let once = match Once::new() {
        Ok(once) => once,
        Err(why) => return desk.say(wanted.none(refused(why))),
    };
    let input = Obj::new().str("itemId", &wanted.item);
    let input = input.strs("fields", wanted.fields.iter().copied());
    let input = input.str("replyKey", &once.public()).end();
    desk.call("vault_reveal", &input, CALL_TIMEOUT, Tag::Opened(wanted, once));
}

impl Wanted {
    fn none(self, why: CallError) -> Heard {
        self.said(Err(trouble(why)))
    }

    fn said(self, got: Result<Values, Trouble>) -> Heard {
        let Some(field) = self.copy else {
            return Heard::Shown(self.item, got);
        };
        let empty = || Trouble {
            code: "not_found".into(),
            message: "That field is empty.".into(),
            fix: None,
        };
        let one = |all: Values| {
            let value = all.shown(field).filter(|v| !v.is_empty());
            value.map(Copied).ok_or_else(empty)
        };
        Heard::Copy { item: self.item, field, got: got.and_then(one) }
    }
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        let item = |id: &str| Obj::new().str("itemId", id);
        match ask {
            Ask::Watch(all) => {
                self.on.retain(|s| all.contains(&s.what));
                for what in all {
                    if !self.on.iter().any(|s| s.what == what) {
                        let mut reading = Reading::default();
                        reading.want();
                        send(desk, &what);
                        self.on.push(Seen { what, reading, failed: false });
                    }
                }
            }
            Ask::Read(what) => self.read(desk, |w| *w == what),
            Ask::Activity { item: id, before } => {
                let input = item(&id).num("limit", PAGE as u64);
                let input = input.maybe(before, |o, n| o.num("before", n)).end();
                desk.call("vault_audit", &input, CALL_TIMEOUT, Tag::Activity(id, before));
            }
            Ask::Save { n, save } => {
                let input = match &save.to {
                    To::Team(kind) => Obj::new().str("kind", kind.as_str()),
                    To::Env(name, bot) => {
                        let input = Obj::new().str("kind", "env").str("scope", "project");
                        place(input, Some(bot)).str("envName", name)
                    }
                    To::Item(id) => item(id),
                };
                let input = input.str("label", &save.label);
                let input = input.maybe(save.sites, |o, all| o.strs("sites", all.iter().map(String::as_str)));
                let input = input.maybe(save.secret, |o, on| o.bool("secret", on));
                if save.fields.is_empty() {
                    return desk.call("vault_save", &input.end(), CALL_TIMEOUT, Tag::Saved(n));
                }
                match save.fields.json() {
                    None => {
                        let why = invalid("A value holds a NUL character.", "Remove it, then save.");
                        desk.say(Heard::Saved(n, Err(trouble(why))));
                    }
                    Some(json) => {
                        let tag = Tag::Key(Waits::Save(n, input, json));
                        desk.call("vault_status", "{}", CALL_TIMEOUT, tag);
                    }
                }
            }
            Ask::UsedBy { n, item: id, by } => {
                let bot = |b: &BotId| place(Obj::new(), Some(b)).end();
                let by = match by {
                    UsedBy::Own => "[]".into(),
                    UsedBy::All => r#""all""#.into(),
                    UsedBy::Bots(all) => {
                        format!("[{}]", all.iter().map(bot).collect::<Vec<_>>().join(","))
                    }
                };
                let input = item(&id).raw("usedBy", &by).end();
                desk.call("vault_save", &input, CALL_TIMEOUT, Tag::Saved(n));
            }
            Ask::Show { item, label, fields } => {
                let wanted = Wanted { item, fields, copy: None };
                self.want(desk, wanted, format!("show {label}"));
            }
            Ask::Copy { item, label, field } => {
                let fields = if field == "expiry" { vec!["month", "year"] } else { vec![field] };
                let wanted = Wanted { item, fields, copy: Some(field) };
                self.want(desk, wanted, format!("copy {label}"));
            }
            Ask::Delete { n, item: id, forever } => {
                let input = item(&id);
                let input = if forever { input.bool("purge", true) } else { input };
                desk.call("vault_delete", &input.end(), CALL_TIMEOUT, Tag::Done(n));
            }
            Ask::Restore { n, item: id } => {
                desk.call("vault_restore", &item(&id).end(), CALL_TIMEOUT, Tag::Saved(n));
            }
            Ask::Move { n, item: id, to } => {
                let input = place(item(&id), to.as_ref()).end();
                desk.call("vault_move", &input, CALL_TIMEOUT, Tag::Saved(n));
            }
            Ask::Unlock(passphrase) => {
                let json = object([("passphrase", &passphrase)].into_iter());
                desk.call("vault_status", "{}", CALL_TIMEOUT, Tag::Key(Waits::Unlock(json)));
            }
            Ask::Rotate => desk.call("vault_rotate", "{}", CALL_TIMEOUT, Tag::Rotated),
            Ask::Find { n, query } => {
                let input = Obj::new().str("query", &query);
                let input = input.strs("kinds", ["login", "card", "address"]);
                desk.call("vault_import_search", &input.end(), ONE_PASSWORD, Tag::Found(n));
            }
            Ask::Import { n, refs } => {
                let input = Obj::new().strs("refs", refs.iter().map(String::as_str)).end();
                desk.call("vault_import", &input, ONE_PASSWORD, Tag::Imported(n));
            }
            Ask::SetToken { token, to } => match boxes(&token, &to) {
                Ok(sealed) => {
                    let input = Obj::new().raw("sealed", &sealed).end();
                    desk.call("onepassword_set", &input, CALL_TIMEOUT, Tag::TokenSaved);
                }
                Err(why) => desk.say(Heard::TokenSaved(Some(trouble(why)))),
            },
            Ask::TestToken => desk.call("onepassword_test", "{}", ONE_PASSWORD, Tag::Tested),
            Ask::RemoveToken => {
                desk.call("onepassword_remove", "{}", CALL_TIMEOUT, Tag::TokenRemoved);
            }
            Ask::EnvSet { n, bot, key, set, remove } => {
                let set: Result<Vec<_>, _> =
                    set.iter().map(|(name, new)| variable(name, new, key.as_deref())).collect();
                match set {
                    Ok(set) => {
                        let input = place(Obj::new(), Some(&bot));
                        let input = input.raw("set", &format!("[{}]", set.join(",")));
                        let input = input.strs("remove", remove.iter().map(String::as_str)).end();
                        desk.call("project_env_set", &input, CALL_TIMEOUT, Tag::Env(n, bot));
                    }
                    Err(why) => desk.say(Heard::Done(n, Some(trouble(why)))),
                }
            }
        }
    }

    fn answer(&mut self, desk: &mut dyn Desk<Self>, tag: Tag, got: Result<Json<'_>, CallError>) {
        let failed = |got: Result<Json<'_>, CallError>| got.err().map(trouble);
        match tag {
            Tag::Read(what) => self.came(desk, what, got),
            Tag::Activity(item, before) => {
                let got = read(got, shapes::Audit::wire).map(|a| (a.entries, a.more));
                desk.say(Heard::Activity { item, before, got });
            }
            Tag::Key(waits) => {
                let key = got.and_then(|json| shapes::Key::wire(json).ok_or_else(no_key));
                let json = match &waits {
                    Waits::Save(_, _, json) | Waits::Unlock(json) => json,
                };
                let sealed = key.and_then(|k| seal(&k.key, json).map_err(refused));
                match (waits, sealed) {
                    (Waits::Save(n, input, _), Ok(sealed)) => {
                        let input = input.str("sealed", &sealed).end();
                        desk.call("vault_save", &input, CALL_TIMEOUT, Tag::Saved(n));
                    }
                    (Waits::Save(n, ..), Err(e)) => desk.say(Heard::Saved(n, Err(trouble(e)))),
                    (Waits::Unlock(_), Ok(sealed)) => {
                        let input = Obj::new().str("sealed", &sealed).end();
                        desk.call("vault_unlock", &input, CALL_TIMEOUT, Tag::Unlocked);
                    }
                    (Waits::Unlock(_), Err(e)) => desk.say(Heard::Unlocked(Some(trouble(e)))),
                }
            }
            Tag::Saved(n) => {
                let got = read(got, shapes::Saved::wire).map(|s| Box::new(s.item));
                if let Ok(item) = &got {
                    let id = item.id.clone();
                    self.read(desk, |w| changed(w, Some(&id)));
                }
                desk.say(Heard::Saved(n, got));
            }
            Tag::Done(n) => {
                if got.is_ok() {
                    self.read(desk, |w| matches!(w, What::List { .. }));
                }
                desk.say(Heard::Done(n, failed(got)));
            }
            Tag::Env(n, bot) => {
                self.read(desk, |w| *w == What::Env(bot.clone()));
                desk.say(Heard::Done(n, failed(got)));
            }
            Tag::Opened(wanted, once) => {
                let sealed = got.and_then(|j| shapes::Sealed::wire(j).ok_or_else(unreadable));
                let open = |s: shapes::Sealed| {
                    let plain = once.open(&s.sealed)?;
                    Values::read(&plain)
                };
                let values = sealed.and_then(|s| open(s).ok_or_else(unreadable));
                desk.say(wanted.said(values.map_err(trouble)));
            }
            Tag::Unlocked => {
                self.read(desk, |w| changed(w, None));
                desk.say(Heard::Unlocked(failed(got)));
            }
            Tag::Rotated => {
                self.read(desk, |w| *w == What::Status);
                let got = read(got, shapes::Rotated::wire).map(|r| r.items);
                desk.say(Heard::Rotated(got));
            }
            Tag::Found(n) => {
                let got = read(got, shapes::Found::wire).and_then(|f| match f.error {
                    Some(message) => Err(Trouble { message, ..Trouble::default() }),
                    None => Ok(f.items),
                });
                desk.say(Heard::Found(n, got));
            }
            Tag::Imported(n) => {
                self.read(desk, |w| changed(w, None));
                let got = read(got, shapes::Imported::wire).map(|i| Came {
                    items: i.items.len(),
                    errors: i.errors.into_iter().map(|e| (e.at, e.message)).collect(),
                });
                desk.say(Heard::Imported(n, got));
            }
            Tag::TokenSaved => {
                self.read(desk, |w| *w == What::Token);
                desk.say(Heard::TokenSaved(failed(got)));
            }
            Tag::Tested => {
                self.read(desk, |w| *w == What::Token);
                desk.say(Heard::Tested(read(got, shapes::Tested::wire).map(|t| t.test)));
            }
            Tag::TokenRemoved => {
                self.read(desk, |w| *w == What::Token);
                desk.say(Heard::TokenRemoved(failed(got)));
            }
            Tag::Checked(..) => {}
        }
    }

    fn event(&mut self, desk: &mut dyn Desk<Self>, kind: &str, event: Json<'_>) {
        let item = event.get("data").and_then(|d| d.get("itemId")?.str());
        match kind {
            "vault.changed" => self.read(desk, |w| changed(w, item.as_deref())),
            "vault.used" => self.read(desk, |w| matches!(w, What::Item(id) if item.as_deref() == Some(id))),
            "people.changed" => self.read(desk, |w| *w == What::Token),
            _ if kind.starts_with("project.") => self.read(desk, |w| matches!(w, What::Env(_))),
            _ => {}
        }
    }

    fn connected(&mut self, desk: &mut dyn Desk<Self>, resumed: bool) {
        for seen in self.on.iter_mut().filter(|s| !resumed || s.failed) {
            if seen.reading.want() {
                send(desk, &seen.what);
            }
        }
    }

    fn back(&mut self, desk: &mut dyn Desk<Self>, tag: Tag) {
        let Tag::Checked(wanted, said) = tag else { return };
        let (code, message) = match said {
            Checked::Yes => {
                self.passed.push((wanted.item.clone(), Instant::now() + PASS));
                return reveal(desk, wanted);
            }
            Checked::No => ("cancelled", "Not shown: you didn’t confirm it."),
            Checked::Cant(why) => ("unavailable", why),
        };
        let mut why = invalid(message, "");
        (why.code, why.fix) = (code.into(), None);
        desk.say(wanted.none(why));
    }
}

/// What a change to this item, or to any, may have changed.
fn changed(what: &What, item: Option<&str>) -> bool {
    match what {
        What::List { .. } | What::Status => true,
        What::Item(id) => item.is_none_or(|i| i == id),
        What::Token | What::Env(_) => false,
    }
}

/// The token sealed to each machine, as `onepassword_set` takes them.
fn boxes(pasted: &Secret, to: &[Holds]) -> Result<String, CallError> {
    let token = sealed::token(pasted).ok_or_else(|| {
        invalid(
            "That isn’t a service account token: one starts with ops_.",
            "In 1Password, copy the service account’s token again and paste only the token.",
        )
    })?;
    if to.is_empty() {
        let fix = "Connect a computer in Settings › Machines, then save it again.";
        return Err(invalid("No machine can keep the key yet.", fix));
    }
    let one = |m: &Holds| {
        let sealed = seal(&m.key, &token).map_err(|why| {
            let mut e = refused(why);
            e.message = format!("{}: {}", m.name, e.message);
            e
        })?;
        Ok(Obj::new().str("machineId", &m.machine).str("sealed", &sealed).end())
    };
    let all: Result<Vec<_>, CallError> = to.iter().map(one).collect();
    Ok(format!("[{}]", all?.join(",")))
}

/// One variable for a workspace without a vault: a secret one sealed to its bot's machine.
fn variable(name: &str, new: &New, key: Option<&str>) -> Result<String, CallError> {
    let nul = || invalid(&format!("{name}’s value holds a NUL character."), "Remove it, then save.");
    let one = |kind: &str| Obj::new().str("kind", kind).str("name", name);
    match new {
        New::Plain(Plain(value)) if value.contains('\0') => Err(nul()),
        New::Plain(Plain(value)) => Ok(one("plain").str("value", value).end()),
        New::Secret(value) if value.bytes().contains(&0) => Err(nul()),
        New::Secret(value) => {
            let key = key.ok_or_else(|| {
                let old = "The bot’s machine can’t store secrets yet: its fleetd is too old.";
                invalid(old, "Update fleetd on that machine, then save.")
            })?;
            let sealed = seal(key, value).map_err(refused)?;
            Ok(one("secret").str("sealed", &sealed).end())
        }
    }
}

fn no_key() -> CallError {
    invalid(
        "The workspace didn’t send the key that encrypts your item.",
        "Update fleetd on the workspace, then try again.",
    )
}

fn unreadable() -> CallError {
    invalid(
        "This app couldn’t decrypt the workspace’s answer.",
        "Try again; if it keeps failing, update fleetd on the workspace.",
    )
}

/// The answer, or in words why there is none.
fn read<T>(
    got: Result<Json<'_>, CallError>,
    wire: impl Fn(Json<'_>) -> Option<T>,
) -> Result<T, Trouble> {
    let odd = || Trouble {
        message: "The workspace's answer couldn't be read.".into(),
        fix: Some("Update fleetd on this computer or on the workspace.".into()),
        ..Trouble::default()
    };
    got.map_err(trouble).and_then(|json| wire(json).ok_or_else(odd))
}

/// The vault's own reasons in the words of this page; anything else as the workspace says it.
pub(crate) fn trouble(e: CallError) -> Trouble {
    let ours = match e.reason.as_deref() {
        Some("vault_locked") => "The vault is locked. Unlock it under Settings › Vault.",
        Some("vault_rate_limited") => {
            "Too many items were shown in the last hour. Try again later."
        }
        Some("vault_key_missing") => {
            "The vault’s key is missing on the workspace. An owner restores it with the recovery code (fleetd vault restore-key)."
        }
        _ => {
            return Trouble { code: e.code, message: e.message, fix: e.fix };
        }
    };
    Trouble { code: e.code, message: ours.into(), fix: None }
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &[
    "vault_list",
    "vault_get",
    "vault_status",
    "vault_audit",
    "vault_save",
    "vault_reveal",
    "vault_delete",
    "vault_restore",
    "vault_move",
    "vault_unlock",
    "vault_rotate",
    "vault_import_search",
    "vault_import",
    "onepassword_get",
    "onepassword_set",
    "onepassword_test",
    "onepassword_remove",
    "project_settings_get",
    "project_env_set",
];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    shapes::all()
}

#[cfg(test)]
mod tests;
