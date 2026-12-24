//! One item, in its list's place: its fields as dots until the person asks for them, where it fills, who gets it, what
//! used it, and taking it away.

use std::cell::Cell;

use link::calls::vault::{Ask, Copied, Item, Kind as Hub, Scope, Sink, Used, UsedBy, Values};
use link::model::{BotId, Trouble};
use rune::{Cx, El, Tx, col, el, row, text};

use super::list::{row_key, shared_by};
use super::model::{self, Field, Sort};
use super::{After, Body, HIDE, SHOWN, Sheet, Sheeted, activity, bot_title, dialog, form, machine};
use crate::State as App;
use crate::icons;
use crate::kit::{self, Kind, Menu, Selects, Toast};
use crate::screens::settings::parts::{
    Kept, Leaf, Tone, card, leaf, live, note, notice, said, setting, words_button,
};
use crate::{theme, words};

const DAY: i64 = 86_400_000;

pub struct Open {
    pub id: String,
    /// As its list had it, until its own read is there.
    known: Item,
    got: Kept<Box<(Item, Vec<Used>)>>,
    pub shown: Option<Shown>,
    /// The person was asked, or the hub is.
    asking: bool,
    /// Whose it is now, while the call that says so is out.
    pub by: Option<UsedBy>,
    /// It is being brought back.
    pub busy: bool,
}

/// Values on show, and until when: from the frame that first shows them.
pub struct Shown {
    values: Values,
    until: Option<f64>,
    /// The window has been in front since: a system's own dialog may still be leaving it when they come.
    front: Cell<bool>,
}

impl Shown {
    /// Whether another window came in front of them.
    fn away(&self, focused: bool) -> bool {
        self.front.set(self.front.get() || focused);
        self.front.get() && !focused
    }
}

impl Open {
    pub fn new(known: Item) -> Open {
        Open {
            id: known.id.clone(),
            known,
            got: Kept::default(),
            shown: None,
            asking: false,
            by: None,
            busy: false,
        }
    }

    pub fn item(&self) -> &Item {
        self.got.last.as_ref().map_or(&self.known, |got| &got.0)
    }

    /// Whether what is on show changed.
    pub fn tick(&mut self, now: f64, tx: &mut Tx) -> bool {
        let Some(shown) = &mut self.shown else { return false };
        let until = *shown.until.get_or_insert_with(|| {
            tx.wake_after_key(HIDE, std::time::Duration::from_secs_f64(SHOWN));
            now + SHOWN
        });
        if now < until {
            return false;
        }
        self.shown = None;
        true
    }
}

pub fn heard(s: &mut App, id: &str, got: Result<Box<(Item, Vec<Used>)>, Trouble>) {
    let mine = &mut s.screens.vault;
    let Some(open) = mine.open.as_mut().filter(|open| open.id == id) else {
        return;
    };
    if got.as_ref().is_err_and(|why| why.code == "not_found") {
        // Deleted for good by someone else.
        mine.open = None;
        return;
    }
    open.got.heard(got);
}

pub fn shown(s: &mut App, id: &str, got: Result<Values, Trouble>) {
    let asked = |open: &&mut Open| open.id == id && open.asking;
    let Some(open) = s.screens.vault.open.as_mut().filter(asked) else {
        return;
    };
    open.asking = false;
    match got {
        Ok(values) => open.shown = Some(Shown { values, until: None, front: Cell::new(false) }),
        Err(why) => failed(s, "Couldn't show it", &why),
    }
}

pub fn copied(s: &mut App, id: &str, field: &str, got: Result<Copied, Trouble>) {
    if s.screens.vault.open.as_ref().is_none_or(|open| open.id != id) {
        return;
    }
    match got {
        Ok(copied) => {
            s.screens.vault.copied = Some(copied);
            let of = s.screens.vault.open.as_ref().map_or(Sort::Login, |open| Sort::of(open.item()));
            let named = of.fields().iter().find(|f| f.key == field);
            let named = named.map_or(field.to_string(), |f| f.label.to_lowercase());
            let toast = Toast::new(format!("Copied the {named}"), "It leaves the clipboard in a minute.");
            s.toast = Some(toast.good());
        }
        Err(why) => failed(s, "Couldn't copy it", &why),
    }
}

/// Someone who said no knows it.
fn failed(s: &mut App, what: &str, why: &Trouble) {
    if why.code != "cancelled" {
        s.toast = Some(Toast::new(what, said(why)).bad());
    }
}

fn change(s: &mut App, id: &str, f: impl FnOnce(&mut Open)) {
    if let Some(open) = s.screens.vault.open.as_mut().filter(|open| open.id == id) {
        f(open);
    }
}

pub fn page(s: &App, cx: &Cx<App>, open: &Open, here: Option<&BotId>) -> Leaf {
    let it = open.item();
    let title = model::title(it).to_string();
    let from = here.and_then(|here| shared_by(it, here));
    let own = it.may_edit && from.is_none() && it.deleted.is_none();
    let shows = it.may_reveal && !plain(it) && it.deleted.is_none() && !model::present(it).is_empty();
    let mut ends = Vec::new();
    if shows {
        ends.push(show_button(s, cx, open));
    }
    if own {
        let press = |s: &mut App| {
            if let Some(open) = &mut s.screens.vault.open {
                open.shown = None;
                let item = open.item().clone();
                form::edit(s, item);
            }
        };
        ends.push(kit::button(cx, "vault.edit", "Edit", Kind::Secondary, press).disabled(!live(s)).build());
    }
    let to = if here.is_some() { "Variables" } else { "Vault" };
    let mut out = leaf()
        .title(title)
        .back(to, row_key(it), |s, _| s.screens.vault.open = None);
    let used = open.got.last.as_ref().map(|got| &got.1);
    let mut rows = places(s, cx, it, here, from.as_ref());
    if open.got.trouble.is_none() || used.is_some() {
        rows.extend(activity::of_item(s, cx, it, used));
    }
    rows.extend(ending(s, cx, open, own, from.is_some()));
    out = out.child(details(s, cx, open, shows, rows));
    if !ends.is_empty() {
        out = out.aside(row().gap(8.0).children(ends));
    }
    if let Some(why) = open.got.trouble.as_ref().filter(|_| live(s)) {
        let id = open.id.clone();
        let again = kit::button(cx, "vault.item.again", "Try again", Kind::Secondary, move |s: &mut App| {
            s.send(Ask::Read(link::calls::vault::What::Item(id.clone())).into());
        });
        let words = format!("Couldn't read its activity: {}", said(why));
        out = out.child(notice(cx, Tone::Danger, words, Some(again.build())));
    }
    out
}

fn plain(it: &Item) -> bool {
    it.kind == Hub::Env && !model::is_secret(it)
}

fn show_button(s: &App, cx: &Cx<App>, open: &Open) -> El {
    let (id, on) = (open.id.clone(), open.shown.is_some());
    let words = match (on, open.asking) {
        (true, _) => "Hide",
        (false, true) => "Showing…",
        (false, false) => "Show",
    };
    let press = move |s: &mut App, tx: &mut Tx| {
        let mut ask = None;
        change(s, &id, |open| {
            if open.shown.take().is_some() {
                return tx.cancel_wake(HIDE);
            }
            open.asking = true;
            let it = open.item();
            let sealed = Sort::of(it).sealed();
            let has = |name: &&'static str| {
                it.meta.fields.as_ref().is_none_or(|all| all.iter().any(|f| f == name))
            };
            let fields = sealed.into_iter().filter(has).collect();
            let label = model::title(it).to_string();
            ask = Some(Ask::Show { item: open.id.clone(), label, fields });
        });
        if let Some(ask) = ask {
            s.send(ask.into());
        }
    };
    let glyph = if on { &icons::EYE_OFF } else { &icons::EYE };
    let button = kit::button(cx, "vault.show", words, Kind::Quiet, press).icon(glyph);
    button.busy(open.asking).disabled(!on && !live(s)).build()
}

fn details(s: &App, cx: &Cx<App>, open: &Open, shows: bool, rows: Vec<El>) -> El {
    let it = open.item();
    let intro = match Sort::of(it) {
        Sort::Env if it.order.is_some() => format!("{} · For one order", kind_of(it)),
        Sort::Env => kind_of(it).into(),
        _ => model::line(it),
    };
    let copies = shows && live(s);
    let fields = model::present(it).into_iter().map(|field| value_row(cx, open, field, shows, copies));
    let mut out = card(cx, "Details").intro(intro).children(fields);
    if !it.may_reveal && it.deleted.is_none() && !plain(it) {
        let gets = if it.kind == Hub::Env { "get" } else { "fill" };
        let words = format!("Only its creator or an admin can show it. Agents still {gets} it.");
        out = out.child(note(cx, words));
    }
    let out = out.children(rows);
    // Rune tells only the window's outermost element that another window came in front, so the page looks for itself.
    if !open.shown.as_ref().is_some_and(|shown| shown.away(cx.window_focused())) {
        return out.into();
    }
    let wipe = |s: &mut App, tx: &mut Tx| {
        if let Some(open) = &mut s.screens.vault.open {
            open.shown = None;
            tx.cancel_wake(HIDE);
        }
    };
    out.child(el().key("vault.away").on_mount(wipe)).into()
}

fn kind_of(it: &Item) -> &'static str {
    if plain(it) { "Plain variable" } else { "Secret variable" }
}

fn value_row(cx: &Cx<App>, open: &Open, field: &'static Field, shows: bool, copies: bool) -> El {
    let t = theme::of(cx);
    let it = open.item();
    let mono = theme::xs().mono().lh(18.0);
    let open_value = plain(it).then(|| it.value.as_ref().map_or("", |v| v.0.as_str()).to_string());
    let shown = open.shown.as_ref().filter(|shown| !shown.away(cx.window_focused()));
    let value = match (shown, &open_value) {
        (_, Some(value)) if value.is_empty() => text("Empty").font(theme::sm()).color(t.quiet),
        (_, Some(value)) => text(value.clone()).font(mono).color(t.text).wrap().selects(t),
        (Some(shown), _) => match value_of(&shown.values, field) {
            // Not selectable, so Copy alone brings it to the clipboard, and says there that it is a secret.
            Some(value) => text(value).font(mono).color(t.text).wrap().secure().revealed(true),
            None => text("Empty").font(theme::sm()).color(t.quiet),
        },
        _ => text("••••••••").font(theme::sm()).color(t.quiet),
    };
    let label = format!("Copy the {}", field.label.to_lowercase());
    let copy = if let Some(value) = open_value.filter(|v| !v.is_empty()) {
        let named = model::title(it).to_string();
        Some(kit::icon_button(cx, format!("{}.copy", field.input), &icons::COPY, label, 28.0, {
            move |s: &mut App, tx: &mut Tx| {
                tx.copy(value.clone());
                s.toast = Some(Toast::new(format!("Copied {named}"), "").good());
            }
        }))
    } else {
        let (item, label_of) = (it.id.clone(), format!("{}'s {}", model::title(it), field.label.to_lowercase()));
        shows.then(|| {
            let press = move |s: &mut App, _: &mut Tx| {
                let ask = Ask::Copy { item: item.clone(), label: label_of.clone(), field: field.key };
                s.send(ask.into());
            };
            kit::icon_button(cx, format!("{}.copy", field.input), &icons::COPY, label, 28.0, press).disabled(!copies)
        })
    };
    let words = col().grow(1.0).min_w(0.0).items_start().gap(2.0);
    row()
        .key(format!("{}.row", field.input))
        .w_full()
        .items_center()
        .gap(24.0)
        .min_h(44.0)
        .py(6.0)
        .role("group")
        .label(field.label)
        .child(words.child(text(field.label).font(theme::md()).color(t.text)).child(value))
        .children(copy)
}

/// As a person reads it. The text shown is wiped by its element.
fn value_of(values: &Values, field: &Field) -> Option<String> {
    let value = values.shown(field.key).filter(|v| !v.is_empty())?;
    Some(match field.key {
        "number" => model::grouped(value.words()).words().to_string(),
        _ => value.words().to_string(),
    })
}

/// Where it goes and where it came from.
fn places(s: &App, cx: &Cx<App>, it: &Item, here: Option<&BotId>, from: Option<&BotId>) -> Vec<El> {
    let mut rows: Vec<El> = Vec::new();
    let sites = &it.meta.sites;
    let and = || sites.join(", ");
    let subdomains = if sites.len() == 1 { "its subdomains" } else { "their subdomains" };
    let fills = match Sort::of(it) {
        Sort::Login if sites.is_empty() => {
            Some("No site: agents can't fill it anywhere. Edit it to add the site it signs in to.".into())
        }
        Sort::Login => Some(format!("{}, and {}.", and(), subdomains)),
        Sort::Address if sites.is_empty() => {
            Some("Fills at checkouts, and on sites the vault has a login for.".into())
        }
        Sort::Address => Some(format!("{}, and {}.", and(), subdomains)),
        _ => None,
    };
    let title = if it.kind == Hub::Login { "Fills on" } else { "Sites" };
    rows.extend(fills.map(|words| setting(cx, title).line(words).into()));
    if it.kind == Hub::Env {
        rows.extend(for_whom(s, cx, it, here, from));
    }
    if let Some(sink) = &it.meta.sink {
        rows.push(setting(cx, "Also written to").line(written(s, sink)).into());
    }
    let source = &it.meta.source;
    let when = |at| words::when(at, super::now(s), cx.uses_24_hour_time());
    if let Some(at) = source.imported {
        let row = setting(cx, "From").hint("1Password isn't asked again for it.");
        rows.push(row.line(format!("Imported from 1Password ({}).", when(at))).into());
    } else if let Some(from) = &source.from {
        rows.push(setting(cx, "From").line(format!("Moved into the vault from {from}.")).into());
    }
    rows
}

fn written(s: &App, sink: &Sink) -> String {
    let what = match (sink.kind.as_str(), &sink.env) {
        ("file", _) => format!("The file `{}`", sink.path),
        (_, None) => format!("A line of `{}`", sink.path),
        (_, Some(env)) => format!("`{env}` in `{}`", sink.path),
    };
    format!("{what} on {}.", machine(s, &sink.machine))
}

/// Which bots' agents get a variable, for whoever may say so.
fn for_whom(s: &App, cx: &Cx<App>, it: &Item, here: Option<&BotId>, from: Option<&BotId>) -> Option<El> {
    if it.scope != Scope::Project || it.deleted.is_some() {
        return None;
    }
    let unused = unused(s, it, here);
    if let Some(from) = from {
        let from = bot_title(s, from).unwrap_or("Another bot".into());
        let why = unused.map_or(String::new(), |why| format!(" {why}"));
        let words = format!("{from} shares it with this bot.{why} Change it in {from}'s Vault.");
        return Some(setting(cx, "Used by").line(words).into());
    }
    if it.meta.sink.is_some() {
        return None;
    }
    let open = s.screens.vault.open.as_ref()?;
    let by = open.by.as_ref().unwrap_or(&it.meta.used_by);
    let words = model::used_by(by, |id| bot_title(s, id));
    let own = here.cloned();
    let id = it.id.clone();
    let press = move |s: &mut App| s.menu = Some(pick_bots(id.clone(), own.clone()));
    let on = it.may_edit && live(s);
    // Whoever may not change it reads who gets it.
    let row = setting(cx, "Used by").hint("Which bots' agents get it, at their next turn. Nobody sees the value.");
    if !on {
        let row = unused.into_iter().fold(row.line(words), |row, why| row.line(why));
        return Some(row.into());
    }
    let shown = s.menu.as_ref().is_some_and(|m| m.is_at("vault.used-by"));
    let button = kit::chip(theme::of(cx), "vault.used-by", words.clone(), shown, press).label(format!("Used by: {words}"));
    let row = unused.into_iter().fold(row, |row, why| row.line(why));
    Some(row.control(button).into())
}

/// Why this bot doesn't get a variable its page lists: which other of the same name wins.
fn unused(s: &App, it: &Item, here: Option<&BotId>) -> Option<String> {
    let by = it.shadowed.as_ref()?;
    let all = s.screens.vault.listed(here, false).and_then(|l| l.got.last.as_ref());
    let won = all.and_then(|all| all.iter().find(|i| i.id == *by));
    let who = match (won, won.zip(here).and_then(|(won, here)| shared_by(won, here))) {
        (None, _) => "another variable of this name wins".into(),
        (Some(_), None) => "this bot's own variable of this name wins".into(),
        (Some(_), Some(from)) => {
            let from = bot_title(s, &from).unwrap_or("another bot".into());
            format!("{from}'s, shared earlier, wins")
        }
    };
    Some(format!("Not used here: {who}."))
}

fn pick_bots(id: String, own: Option<BotId>) -> Menu {
    let items = move |s: &App| -> Vec<kit::Item> {
        let Some(open) = s.screens.vault.open.as_ref().filter(|open| open.id == id) else {
            return Vec::new();
        };
        let by = open.by.as_ref().unwrap_or(&open.item().meta.used_by).clone();
        let set = |words: &str, to: UsedBy| {
            let (id, on) = (id.clone(), by == to);
            kit::item(words, move |s: &mut App, _: &mut Tx| give(s, &id, to.clone())).checked(on).into()
        };
        let mut out = vec![set("This bot", UsedBy::Own), set("All bots", UsedBy::All)];
        let others: Vec<_> = s.bots.iter().filter(|b| Some(&b.id) != own.as_ref()).collect();
        if others.is_empty() {
            return out;
        }
        out.extend([kit::Item::Line, kit::Item::Label("Pick bots".into())]);
        let picked = match &by {
            UsedBy::Bots(bots) => bots.clone(),
            _ => Vec::new(),
        };
        for bot in others {
            let mut next = picked.clone();
            let on = next.contains(&bot.id);
            if on {
                next.retain(|b| *b != bot.id);
            } else {
                next.push(bot.id.clone());
            }
            let next = if next.is_empty() { UsedBy::Own } else { UsedBy::Bots(next) };
            let (id, own) = (id.clone(), own.clone());
            let pick = kit::item(bot.title.clone(), move |s: &mut App, _: &mut Tx| {
                give(s, &id, next.clone());
                // More than one can be ticked in one go.
                s.menu = Some(pick_bots(id.clone(), own.clone()));
            });
            out.push(pick.checked(on || by == UsedBy::All).disabled(by == UsedBy::All).into());
        }
        out
    };
    Menu::new(kit::At::UnderEnd("vault.used-by".into()), "Used by", items)
}

fn give(s: &mut App, id: &str, by: UsedBy) {
    change(s, id, |open| open.by = Some(by.clone()));
    let item = id.to_string();
    super::send(s, After::UsedBy, false, |n| Ask::UsedBy { n, item, by });
}

/// Taking it away, or bringing it back; else why this person can't.
fn ending(s: &App, cx: &Cx<App>, open: &Open, own: bool, shared: bool) -> Option<El> {
    let it = open.item();
    let on = live(s);
    let ask = |key: &str, words: &str, forever: bool, on: bool| {
        let gone = it.clone();
        words_button(cx, key, words, Tone::Danger, on, move |s: &mut App| {
            let item = Box::new(gone.clone());
            s.screens.vault.sheet(Body::Delete { item, forever });
        })
    };
    if let Some(at) = it.deleted {
        let until = at + 30 * DAY;
        let line = match words::day(until) <= words::day(super::now(s)) {
            true => "Gone for good today.".into(),
            false => format!("Gone for good on {}.", words::when(until, super::now(s), true)),
        };
        let row = setting(cx, "In the trash").hint("Agents can't use it while it's here.").line(line);
        if !it.may_edit {
            return Some(row.into());
        }
        let id = it.id.clone();
        let restore = kit::button(cx, "vault.restore", "Restore", Kind::Secondary, move |s: &mut App| {
            change(s, &id, |open| open.busy = true);
            let item = id.clone();
            super::send(s, After::Restored, false, |n| Ask::Restore { n, item });
        });
        let row = row.control(restore.disabled(!on || open.busy)).control(ask("vault.delete", "Delete now", true, on && !open.busy));
        return Some(row.into());
    }
    if shared {
        return None;
    }
    if !own {
        let words = match it.kind {
            Hub::Env => "Changing it needs permission to run the bot.",
            _ => "Only its creator or an admin can change or delete it.",
        };
        return Some(note(cx, words));
    }
    let hint = match it.kind {
        Hub::Env => "Agents stop getting it from their next start. It stays in the trash for 30 days.",
        _ => "Agents can't use it any more. It stays in the trash for 30 days.",
    };
    Some(setting(cx, "Delete").hint(hint).control(ask("vault.delete", "Delete…", false, on)).into())
}

pub fn delete(cx: &Cx<App>, sheet: &Sheet, item: &Item, forever: bool) -> El {
    let title = model::title(item);
    let words = match (forever, &item.kind) {
        (true, _) => "It's gone for good, with its value.",
        (false, Hub::Env) => {
            "Agents stop getting it from their next start; running ones keep it until then. It stays in the trash for 30 \
             days."
        }
        (false, _) => "Agents can't use it any more. It stays in the trash for 30 days.",
    };
    let it = Sheeted {
        title: format!("Delete {title}{}?", if forever { " now" } else { "" }),
        words: Some(words.into()),
        body: Vec::new(),
        verb: ("Delete", "Deleting…"),
        kind: Kind::Danger,
        ready: true,
        width: super::FORM,
    };
    dialog(cx, sheet, it, |s, _| {
        let Some(Sheet { n: 0, body: Body::Delete { item, forever }, .. }) = &s.screens.vault.sheet else {
            return;
        };
        let (title, id, forever) = (model::title(item).to_string(), item.id.clone(), *forever);
        let after = if forever { After::Gone(title) } else { After::Deleted(title) };
        super::send(s, after, true, |n| Ask::Delete { n, item: id, forever });
    })
}
