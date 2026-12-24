//! The vault on made-up items (`vault.json`, which `bench/vault.ts` gives to today's app too), answered as the link
//! would, so a script can open an item or a form: names, sites and what used them, and no value.

use std::cell::RefCell;
use std::sync::mpsc::{Receiver, channel};

use link::calls::Heard as Any;
use link::calls::settings::{About, Heard as OfSettings};
use link::calls::vault::{Ask, Heard, Item, Status, Token, Used, Values, What};
use link::json::Json;
use link::model::{BotId, Command, Event, Trouble};
use link::wire::Wire;
use rune::Tx;
use ui::State;
use ui::screens::settings::{Page, show};

use crate::fixture;

const DATA: &str = include_str!("vault.json");

/// How the workspace answers.
#[derive(Clone, Copy, PartialEq)]
enum How {
    Full,
    Nothing,
    Locked,
    Failing,
    Silent,
    Many,
}

thread_local! {
    static ASKED: RefCell<Option<(How, Receiver<Command>)>> = const { RefCell::new(None) };
}

fn on(s: &mut State, page: Page, how: How, admin: bool) {
    *s = fixture::load("typical", "storefront");
    let version = "0.9.4+20261123.5877c50".into();
    let about = About {
        version,
        admin,
        without: Vec::new(),
    };
    s.apply(Event::Heard(Any::Settings(OfSettings::About(about))));
    s.features.extend(["vault", "vault_team"].map(String::from));
    // Past the last use in the data.
    s.shell.now = Some(1_792_400_587_000);
    let (tx, rx) = channel();
    s.link = Some(tx);
    ASKED.set(Some((how, rx)));
    show(s, page);
}

/// Answers what the page asked for.
pub fn poll(s: &mut State, tx: &mut Tx) -> bool {
    ASKED.with_borrow(|asked| {
        let Some((how, asked)) = asked else {
            return false;
        };
        let mut any = false;
        while let Ok(command) = asked.try_recv() {
            let Command::Ask(link::calls::Ask::Vault(ask)) = command else {
                continue;
            };
            for heard in answers(*how, ask) {
                s.hear(Event::Heard(Any::Vault(heard)), tx);
                any = true;
            }
        }
        any
    })
}

fn answers(how: How, ask: Ask) -> Vec<Heard> {
    let why = || Trouble {
        code: "unavailable".into(),
        message: "The workspace didn't answer in time.".into(),
        fix: Some("Try again in a moment.".into()),
    };
    match ask {
        _ if how == How::Silent => Vec::new(),
        Ask::Watch(all) => all
            .into_iter()
            .filter_map(|what| answer(how, what, why))
            .collect(),
        Ask::Read(what) => answer(how, what, why).into_iter().collect(),
        Ask::Activity { item, before } => {
            let got = find("vault_audit", &item, "entries").map(|e| (all::<Used>(e), false));
            vec![Heard::Activity {
                item,
                before,
                got: got.ok_or_else(why),
            }]
        }
        Ask::Find { n, .. } => {
            let found = find("vault_import_search", "", "items")
                .map(all)
                .ok_or_else(why);
            vec![Heard::Found(n, found)]
        }
        Ask::Show { item, fields, .. } => {
            let words: Vec<_> = fields.iter().map(|f| (*f, "shown here")).collect();
            vec![Heard::Shown(item, Ok(Values::made_up(&words)))]
        }
        Ask::Save { n, .. } | Ask::Delete { n, .. } | Ask::Move { n, .. } => {
            vec![Heard::Done(n, Some(why()))]
        }
        _ => Vec::new(),
    }
}

fn answer(how: How, what: What, why: impl Fn() -> Trouble) -> Option<Heard> {
    Some(match what {
        What::List { bot, trash } => {
            let mut got = match how {
                How::Nothing => Vec::new(),
                _ => list(bot.as_ref(), trash),
            };
            if how == How::Many && !trash {
                let first = got.clone();
                for i in 0..2000 {
                    let mut item = first[i % first.len()].clone();
                    item.id = format!("many{i}");
                    item.label = format!("{} {i}", item.label);
                    got.push(item);
                }
            }
            let got = if how == How::Failing {
                Err(why())
            } else {
                Ok(got)
            };
            Heard::List { bot, trash, got }
        }
        What::Item(id) => {
            let of = |field| find("vault_get", &id, field);
            let item = Item::wire(of("item")?)?;
            let used = if how == How::Failing {
                Err(why())
            } else {
                Ok(all(of("activity")?))
            };
            Heard::Item(id.clone(), used.map(|used| Box::new((item, used))))
        }
        What::Status => {
            let raw = call("vault_status", "")?.raw().replace(
                "\"locked\": false",
                match how {
                    How::Locked => "\"locked\": true",
                    _ => "\"locked\": false",
                },
            );
            Heard::Status(Status::wire(Json::parse_str(&raw)?).ok_or_else(why))
        }
        What::Token => Heard::Token(Ok(match how {
            How::Nothing => None,
            _ => find("onepassword_get", "", "token").and_then(Token::wire),
        })),
        What::Env(bot) => Heard::Env(bot, Ok(Vec::new())),
    })
}

/// The output of the first call of this name whose input names `of`.
fn call(tool: &str, of: &str) -> Option<Json<'static>> {
    let mut calls = Json::parse_str(DATA)?.items()?;
    let its = |c: &Json| {
        c.get("tool").and_then(Json::str).as_deref() == Some(tool)
            && c.get("input").is_some_and(|i| i.raw().contains(of))
    };
    calls.find(its)?.get("outcome")?.get("output")
}

fn find(tool: &str, of: &str, field: &str) -> Option<Json<'static>> {
    call(tool, of)?.get(field)
}

fn list(bot: Option<&BotId>, trash: bool) -> Vec<Item> {
    let of = match (bot, trash) {
        (Some(_), true) => return Vec::new(),
        (Some(bot), false) if bot.project.starts_with("dcff") => bot.project.as_str(),
        (Some(_), false) => return Vec::new(),
        (None, true) => "{\"trash\"",
        (None, false) => "{}",
    };
    // The trash of a bot comes first in the file, and its lists after it.
    let mut calls = Json::parse_str(DATA)
        .and_then(Json::items)
        .into_iter()
        .flatten();
    let its = |c: &Json| {
        let input = c.get("input").map_or("", |i| i.raw());
        c.get("tool").and_then(Json::str).as_deref() == Some("vault_list")
            && input.contains(of)
            && input.contains("trash") == trash
    };
    let found = calls
        .find(its)
        .and_then(|c| c.get("outcome")?.get("output")?.get("items"));
    found.map_or(Vec::new(), all)
}

fn all<T: Wire>(raw: Json<'_>) -> Vec<T> {
    raw.items()
        .into_iter()
        .flatten()
        .filter_map(T::wire)
        .collect()
}

pub const ALL: &[crate::Scene] = &[
    ("vault", |s| on(s, Page::Vault, How::Full, true)),
    ("vault-member", |s| on(s, Page::Vault, How::Full, false)),
    ("vault-empty", |s| on(s, Page::Vault, How::Nothing, true)),
    ("vault-locked", |s| on(s, Page::Vault, How::Locked, true)),
    ("vault-failed", |s| on(s, Page::Vault, How::Failing, true)),
    ("vault-loading", |s| on(s, Page::Vault, How::Silent, true)),
    ("vault-many", |s| on(s, Page::Vault, How::Many, true)),
    ("vault-bot", |s| on(s, Page::BotVault, How::Full, true)),
    ("vault-bot-empty", |s| {
        on(s, Page::BotVault, How::Nothing, true)
    }),
    ("vault-account", |s| on(s, Page::Account, How::Full, true)),
    ("vault-account-none", |s| {
        on(s, Page::Account, How::Nothing, true)
    }),
];
