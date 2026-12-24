//! The vault's list, what stands around it, and its short questions: unlock, rotate, to which bot.

use std::hash::{DefaultHasher, Hash, Hasher};
use std::rc::Rc;

use link::calls::vault::{Ask, Item, Secret, Status, What};
use link::model::BotId;
use rune::{Cx, El, GrowthSpec, TextEdit, TextStyle, Tx, col, el, memo, row, text};

use super::fields::search;
use super::model::{self, Sort};
use super::{After, Body, Listed, Sheet, Sheeted, bot_title, dialog, form, import, item, kept_in, machine, paste};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, Kind, Menu};
use crate::screens::settings::parts::{
    Card, Leaf, Tone, add_button, card, choice, empty, entry, leaf, list, live, loading, more_button, note, notice, setting,
};
use crate::screens::settings::{self};
use crate::theme::{self, QUICK, Theme, radius};

const PLUS: &str = "vault.add";
const ROW: f32 = 52.0;

pub fn page(s: &App, cx: &mut Cx<App>, bot: Option<BotId>) -> Leaf {
    let mine = &s.screens.vault;
    if let Some(open) = &mine.open {
        return item::page(s, cx, open, bot.as_ref());
    }
    let listed = mine.listed(bot.as_ref(), mine.trash);
    let mut out = if bot.is_some() { leaf().title("Environment variables") } else { leaf() };
    out = out.children(locked(s, cx, bot.is_none())).child(items(s, cx, bot.as_ref(), listed));
    if bot.is_none() && !mine.trash {
        out = out.children(set_aside(s, cx, listed).map(El::from));
        if settings::about(s).admin {
            out = out.child(key(s, cx));
        }
    }
    out
}

/// What keeps every item from being used, if anything does.
fn locked(s: &App, cx: &Cx<App>, team: bool) -> Option<El> {
    let status = s.screens.vault.status.last.as_ref()?;
    let admin = settings::about(s).admin;
    let (tone, words, unlock) = if status.missing {
        let words = "The vault's key is missing. No item can be filled or shown. An owner restores it on the workspace \
                     with “fleetd vault restore-key” and the recovery code.";
        (Tone::Danger, words, false)
    } else if !status.locked {
        return None;
    } else if admin {
        let words = "The vault is locked. The workspace restarted, so agents can't fill in anything until you unlock \
                     the vault. Variables agents already have keep working.";
        (Tone::Warning, words, team)
    } else {
        let words = "The vault is locked. The workspace restarted, so agents can't fill in anything until an owner or \
                     admin unlocks the vault.";
        (Tone::Warning, words, false)
    };
    let button = unlock.then(|| {
        let open = |s: &mut App| s.screens.vault.sheet(Body::Unlock(super::fields::masked()));
        kit::button(cx, "vault.unlock", "Unlock…", Kind::Secondary, open).disabled(!live(s)).build()
    });
    Some(notice(cx, tone, words, button).key("vault.locked"))
}

fn items(s: &App, cx: &Cx<App>, bot: Option<&BotId>, listed: Option<&Listed>) -> Card {
    let mine = &s.screens.vault;
    let title = match (mine.trash, bot) {
        (true, _) => "Trash",
        (false, None) => "Vault items",
        (false, Some(_)) => "Variables",
    };
    let mut out = card(cx, title);
    // An empty trash has nothing to look through.
    if !mine.trash || listed.and_then(|l| l.got.last.as_ref()).is_some_and(|all| !all.is_empty()) {
        out = out.child(bar(s, cx, bot));
    }
    let what = if bot.is_some() { "the bot's variables" } else { "the vault" };
    let rows = match listed {
        Some(it) => it.got.view(s, cx, what, again, |all| rows(s, cx, bot, it, all)),
        None => vec![loading(cx)],
    };
    let there = listed.is_some_and(|l| l.got.last.is_some());
    out.children(rows).children(there.then(|| trash(cx, mine.trash)))
}

fn again(s: &mut App) {
    let Some((page, bot)) = s.screens.vault.at.clone() else { return };
    let bot = bot.filter(|_| page != settings::Page::Vault);
    let trash = s.screens.vault.trash;
    s.send(Ask::Read(What::List { bot, trash }).into());
}

fn plus(s: &App, cx: &Cx<App>, bot: Option<&BotId>) -> El {
    let on = live(s);
    let label = if on { "Add to the vault" } else { "Add to the vault (connect to the workspace first)" };
    let bot = bot.cloned();
    let button = add_button(cx, PLUS, label, on, move |s: &mut App| {
        s.menu = Some(adds(bot.clone(), PLUS));
    });
    // The search finds the import here: it is an entry of this menu.
    row().key("vault.import").child(button)
}

fn adds(bot: Option<BotId>, under: &str) -> Menu {
    let items = move |_: &App| -> Vec<kit::Item> {
        let add = |sort: Sort, words: &str, bot: Option<BotId>| {
            let entry = kit::item(words, move |s: &mut App, _: &mut Tx| form::add(s, sort, bot.clone()));
            entry.icon(sort.icon()).into()
        };
        if let Some(bot) = &bot {
            let to = bot.clone();
            let paste = kit::item("Paste .env…", move |s: &mut App, _: &mut Tx| paste::open(s, to.clone(), true));
            return vec![add(Sort::Env, "Variable", Some(bot.clone())), paste.into()];
        }
        let mut out: Vec<_> = Sort::TEAM.iter().map(|sort| add(*sort, sort.one(), None)).collect();
        out.push(kit::Item::Line);
        out.push(kit::item("Import from 1Password…", |s: &mut App, _: &mut Tx| import::open(s)).into());
        out
    };
    Menu::new(kit::At::UnderEnd(under.into()), "Add to the vault", items)
}

fn bar(s: &App, cx: &Cx<App>, bot: Option<&BotId>) -> El {
    let mine = &s.screens.vault;
    let find = search(
        cx,
        "vault.search",
        "Search the vault",
        "Search",
        &mine.query,
        |s| &mut s.screens.vault.query,
        |_, _| {},
    );
    // Nothing is added to the trash.
    let plus = (!mine.trash).then(|| plus(s, cx, bot));
    let out = row().w_full().items_center().gaps(8.0, 8.0).pb(8.0);
    if bot.is_some() {
        return out.child(find.min_w(160.0)).children(plus);
    }
    let mut all = vec![(None, "All")];
    all.extend(Sort::TEAM.map(|sort| (Some(sort), sort.many())));
    let kinds = choice(cx, "vault.kind", "Kind", &all, mine.only, |s: &mut App, only| {
        s.screens.vault.only = only;
    });
    out.flex_wrap().child(find.min_w(160.0)).child(kinds).children(plus)
}

fn rows(s: &App, cx: &Cx<App>, bot: Option<&BotId>, listed: &Listed, all: &Rc<Vec<Item>>) -> Vec<El> {
    let mine = &s.screens.vault;
    let team = super::team(s);
    let (only, query) = (mine.only, mine.query.text.as_str());
    let on = |it: &Item| mine.trash || model::on_page(it, bot.is_some(), team);
    let shown = model::shown(all, only, query, on);
    if shown.is_empty() {
        return vec![nothing(s, cx, bot)];
    }
    let t = theme::of(cx);
    let mut version = DefaultHasher::new();
    (listed.read, only.map(|o| o as u8), query, t.dark, s.bots.len()).hash(&mut version);
    let version = version.finish();
    let (keys, all, here) = (shown.clone(), all.clone(), bot.cloned());
    let count = shown.len();
    let named = keys.iter().map(|i| row_key(&all[*i])).collect::<Vec<_>>();
    let key = move |_: &App, i: usize| named.get(i).cloned().unwrap_or_default();
    let rows = col()
        .key("vault.rows")
        .w_full()
        .role("list")
        .label("Vault")
        .growth(GrowthSpec::default())
        .virtual_rows(
            count,
            ROW,
            move |s: &App, i| key(s, i).into(),
            move |s: &App, i| {
                let Some(it) = keys.get(i).and_then(|at| all.get(*at)) else {
                    return el();
                };
                memo(row_key(it), version, || item_row(t, it, &tags(s, it, here.as_ref())))
            },
        )
        .virtual_rows_version(version)
        .virtual_overscan(1.0, 0.5);
    vec![rows]
}

pub fn row_key(it: &Item) -> String {
    format!("vault.item.{}", it.id)
}

/// Whose a bot's variable is, when it isn't simply its own.
fn tags(s: &App, it: &Item, here: Option<&BotId>) -> Vec<String> {
    let mut out = Vec::new();
    let Some(here) = here else { return out };
    if it.order.is_some() {
        out.push("For one order".into());
    } else if let Some(from) = shared_by(it, here) {
        out.push(format!("From {}", bot_title(s, &from).unwrap_or("another bot".into())));
    }
    if it.shadowed.is_some() {
        out.push("Not used here".into());
    }
    out
}

/// The bot that gives this one its variable.
pub fn shared_by(it: &Item, here: &BotId) -> Option<BotId> {
    let of = it.machine.clone().zip(it.project.clone());
    let of = of.map(|(machine, project)| BotId { machine, project });
    of.filter(|of| of != here)
}

/// A variable's name stands as it does in code.
fn named(sort: Sort) -> TextStyle {
    if sort == Sort::Env { theme::md().mono() } else { theme::md() }
}

/// As an `entry` that opens looks; that one can't be made while a long list is scrolled, which has no `Cx`.
fn item_row(t: &'static Theme, it: &Item, tags: &[String]) -> El {
    let sort = Sort::of(it);
    let title = model::title(it).to_string();
    let quiet = |words: String| text(words).font(theme::sm()).color(t.quiet).truncate();
    let mut line = model::line(it);
    if line.is_empty() {
        line = "Empty".into();
    }
    let tile = row().center().size(28.0, 28.0).radius(radius::SM).fill(t.settings_field);
    let mut head = row().max_w_full().items_center().gap(8.0);
    head = head.child(text(title.clone()).font(named(sort)).color(t.text).truncate().shrink().min_w(0.0));
    head = head.children(tags.iter().map(|tag| quiet(tag.clone())));
    let words = col().grow(1.0).min_w(0.0).items_start().gap(2.0).child(head);
    let press = it.clone();
    let out = row()
        .key(row_key(it))
        .role("button")
        .label(format!("{title}, {line}"))
        .focusable(true)
        .hover_group()
        .hover(t.hover)
        .press(t.selected)
        .hover_motion(QUICK, QUICK)
        .radius(radius::SM)
        .focus_ring(2.0, -2.0, t.focus)
        .items_center()
        .gap(12.0)
        .min_h(ROW)
        .py(6.0)
        .px(8.0)
        .mx(-8.0);
    out.child(tile.child(icon(sort.icon(), 15.0, t.text)))
        .child(words.child(quiet(line).max_w_full()))
        .child(icon(&icons::CHEVRON_RIGHT, 16.0, t.faint).group_color(t.quiet))
        .on_press(move |s: &mut App| s.screens.vault.open = Some(item::Open::new(press.clone())))
}

fn nothing(s: &App, cx: &Cx<App>, bot: Option<&BotId>) -> El {
    let mine = &s.screens.vault;
    if !mine.query.text.trim().is_empty() || mine.trash && mine.only.is_some() {
        return note(cx, "Nothing matches.");
    }
    if mine.trash {
        return note(cx, "The trash is empty. Deleted items stay here for 30 days.");
    }
    let (words, label) = match (bot, mine.only) {
        (Some(_), _) => ("No variables yet".into(), "Add variable".into()),
        (None, Some(sort)) => {
            let label = format!("Add {}", sort.one().to_lowercase());
            (format!("No {} yet", sort.many().to_lowercase()), label)
        }
        (None, None) => ("Nothing in the vault yet".to_string(), "Add to the vault".to_string()),
    };
    let (bot, only) = (bot.cloned(), mine.only);
    let press = move |s: &mut App| match (&bot, only) {
        (Some(_), _) => form::add(s, Sort::Env, bot.clone()),
        (None, Some(sort)) => form::add(s, sort, None),
        (None, None) => s.menu = Some(adds(None, "vault.first")),
    };
    let button = kit::button(cx, "vault.first", label, Kind::Secondary, press);
    empty(cx, words, button.disabled(!live(s)))
}

/// The list's last row: to the trash and back.
fn trash(cx: &Cx<App>, in_trash: bool) -> El {
    let turn = |s: &mut App| {
        let mine = &mut s.screens.vault;
        mine.trash = !mine.trash;
        mine.query.clear();
        mine.only = None;
    };
    let row = if in_trash {
        entry(cx, "vault.trash", "Back to the vault").icon(&icons::ARROW_LEFT)
    } else {
        let hint = "Deleted items, kept for 30 days.";
        entry(cx, "vault.trash", "Trash").icon(&icons::TRASH_2).hint(hint)
    };
    row.opens(turn).into()
}

/// Items from before the workspace had a vault, which nothing uses.
fn set_aside(s: &App, cx: &Cx<App>, listed: Option<&Listed>) -> Option<Card> {
    let all = listed?.got.last.as_ref()?;
    let team = super::team(s);
    let shown = model::shown(all, None, "", |it| model::set_aside(it, team));
    if shown.is_empty() {
        return None;
    }
    let (on, busy) = (live(s), !s.screens.vault.out.is_empty());
    let one = |at: usize| -> El {
        let (it, key) = (&all[at], row_key(&all[at]));
        let variable = Sort::of(it) == Sort::Env;
        let words = if variable { "Add to a bot…" } else { "Move to workspace vault" };
        let moved = it.clone();
        let press = move |s: &mut App| {
            if variable {
                let item = Box::new(moved.clone());
                return s.screens.vault.sheet(Body::Move { item, to: None });
            }
            let item = moved.id.clone();
            super::send(s, After::Moved(None), false, |n| Ask::Move { n, item, to: None });
        };
        let gone = it.clone();
        let more = more_button(cx, format!("{key}.more"), model::title(it), move |_| {
            let gone = gone.clone();
            let delete = kit::item("Delete…", move |s: &mut App, _: &mut Tx| {
                let item = Box::new(gone.clone());
                s.screens.vault.sheet(Body::Delete { item, forever: false });
            });
            vec![delete.icon(&icons::TRASH_2).danger().into()]
        });
        let row = entry(cx, key.clone(), model::title(it)).icon(Sort::of(it).icon());
        let button = kit::button(cx, format!("{key}.move"), words, Kind::Secondary, press).disabled(!on || busy);
        row.line(model::line(it)).control(button).control(more).into()
    };
    let hint = "Items you saved before the workspace had a vault. Nothing uses them until you move them into it.";
    let rows = list("Set aside", shown.into_iter().map(one));
    Some(card(cx, "Set aside").reveal("vault.aside").hint(hint).child(rows))
}

fn key(s: &App, cx: &Cx<App>) -> Card {
    let out = card(cx, "Vault key").reveal("hub.vault");
    let again = |s: &mut App| s.send(Ask::Read(What::Status).into());
    let status = &s.screens.vault.status;
    out.children(status.view(s, cx, "the vault's key", again, |it| about_key(s, cx, it)))
}

fn about_key(s: &App, cx: &Cx<App>, it: &Status) -> Vec<El> {
    let id = it.key.as_ref().map_or(String::new(), |id| format!(" ({id})"));
    let place = model::sentence(kept_in(&it.kept));
    let mut out: Vec<El> = vec![setting(cx, "Kept in").line(format!("{place}{id}.")).into()];
    let code = setting(cx, "Recovery code");
    out.push(if it.recovery {
        code.line("Saved.").into()
    } else {
        let words = "Not saved yet: run “fleetd vault recovery-code” on the workspace and keep it somewhere safe. Without \
                     the key or the code, every card and login is lost.";
        code.below(notice(cx, Tone::Warning, words, None)).into()
    });
    let moving = it.migration.machines.iter().filter(|m| m.waiting > 0);
    let moving: Vec<_> = moving
        .map(|m| {
            let why = m.why.as_ref().map_or(String::new(), |why| format!(" ({why})"));
            format!("{} on {}{why}", m.waiting, machine(s, &m.machine))
        })
        .collect();
    if !moving.is_empty() {
        let hint = "Items stored on a machine before the vault existed, still moving into it. They keep working where \
                    they are until then.";
        out.push(setting(cx, "Still moving in").hint(hint).line(format!("{}.", moving.join(", "))).into());
    }
    let why_not = match (it.missing, it.locked) {
        (true, _) => Some("Restore the key to rotate it."),
        (false, true) => Some("Unlock the vault to rotate its key."),
        _ => None,
    };
    let on = why_not.is_none() && live(s);
    let open = |s: &mut App| s.screens.vault.sheet(Body::Rotate);
    let rotate = setting(cx, "Rotate the key").hint(
        "Encrypts every item again with a new key. Do it after an admin leaves, or if the key file may have been \
         copied.",
    );
    let rotate = why_not.into_iter().fold(rotate, |row, why| row.line(why));
    out.push(rotate.control(kit::button(cx, "vault.rotate", "Rotate…", Kind::Secondary, open).disabled(!on)).into());
    out
}

pub fn rotate(cx: &Cx<App>, sheet: &Sheet) -> El {
    let words = "Every item is encrypted again with a new key, and the old key is deleted. Do this after an admin \
                 leaves, or if the key file may have been copied. It doesn't undo a leak: change those secrets where \
                 they come from.";
    let it = Sheeted {
        title: "Rotate the vault key?".into(),
        words: Some(words.into()),
        body: Vec::new(),
        verb: ("Rotate", "Rotating…"),
        kind: Kind::Primary,
        ready: true,
        width: super::FORM,
    };
    dialog(cx, sheet, it, |s, _| waits(s, Ask::Rotate))
}

/// A dialog's call whose answer has no number: it is told apart by the dialog.
pub fn waits(s: &mut App, ask: Ask) {
    if let Some(sheet) = &mut s.screens.vault.sheet {
        (sheet.n, sheet.trouble) = (u32::MAX, None);
        s.send(ask.into());
    }
}

pub fn unlock(cx: &Cx<App>, sheet: &Sheet, typed: &TextEdit) -> El {
    let words = "The passphrase you set with fleetd vault key --store passphrase. It's encrypted on its way to the \
                 workspace.";
    let field = kit::field::field(cx, "vault.passphrase", "Passphrase", typed, |s: &mut App| {
        let mine = &mut s.screens.vault;
        match &mut mine.sheet {
            Some(Sheet { body: Body::Unlock(typed), .. }) => typed,
            _ => &mut mine.spare,
        }
    });
    let it = Sheeted {
        title: "Unlock the vault".into(),
        words: Some(words.into()),
        body: vec![field.autofocus().disabled(sheet.n != 0).on_submit(unlocks).build()],
        verb: ("Unlock", "Unlocking…"),
        kind: Kind::Primary,
        ready: !typed.text.is_empty(),
        width: super::FORM,
    };
    dialog(cx, sheet, it, unlocks)
}

fn unlocks(s: &mut App, _: &mut Tx) {
    let Some(Sheet { n: 0, body: Body::Unlock(typed), .. }) = &s.screens.vault.sheet else {
        return;
    };
    if !typed.text.is_empty() {
        let typed = Secret::new(&typed.text);
        waits(s, Ask::Unlock(typed));
    }
}

/// Which bot a variable set aside goes to.
pub fn to_bot(s: &App, cx: &Cx<App>, sheet: &Sheet, item: &Item, to: Option<&BotId>) -> El {
    let title = model::title(item).to_string();
    let bots: Vec<El> = s
        .bots
        .iter()
        .enumerate()
        .map(|(i, bot)| {
            let id = bot.id.clone();
            let pick = move |s: &mut App| {
                if let Some(Sheet { n: 0, body: Body::Move { to, .. }, .. }) = &mut s.screens.vault.sheet {
                    *to = Some(id.clone());
                }
            };
            let on = to == Some(&bot.id);
            kit::check(cx, format!("vault.to.{i}"), bot.title.clone(), None, on, sheet.n != 0, pick).role("radio")
        })
        .collect();
    let body = if bots.is_empty() {
        vec![note(cx, "No bots yet.")]
    } else {
        vec![col().gap(8.0).role("radiogroup").label("Bot").children(bots)]
    };
    let it = Sheeted {
        title: format!("Add {title} to a bot"),
        words: None,
        body,
        verb: ("Add", "Adding…"),
        kind: Kind::Primary,
        ready: to.is_some(),
        width: super::FORM,
    };
    dialog(cx, sheet, it, |s, _| {
        let Some(Sheet { n: 0, body: Body::Move { item, to: Some(to) }, .. }) = &s.screens.vault.sheet else {
            return;
        };
        let (item, to) = (item.id.clone(), to.clone());
        super::send(s, After::Moved(Some(to.clone())), true, |n| Ask::Move { n, item, to: Some(to) });
    })
}
