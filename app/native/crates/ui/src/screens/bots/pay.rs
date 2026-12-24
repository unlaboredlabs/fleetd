//! The card a bot pays with at a checkout, and what it bought.

use link::calls::bots::{Act, Card, Cards, Got, Imports, Purchase, Read};
use link::model::BotId;
use rune::{Cx, El, row, text};

use super::super::settings::parts::{Tone, entry, list, live, note, setting};
use super::super::settings::{self, Page};
use super::words::{money, when};
use super::{ADMINS, act, doing, failed, kept};
use crate::State as App;
use crate::icons;
use crate::kit::{self, Kind};
use crate::theme;

#[derive(Default)]
pub struct State {
    /// The cards are on show to pick from, and only then read: a person's 1Password may take minutes.
    picking: bool,
}

const ABOUT: &str = "fleetd fills it in at the checkout, and the bot never sees it. Use a virtual or low-limit card, never your \
    main one. Each purchase is listed below, with the shop and the total.";

fn mine(s: &mut App) -> &mut State {
    &mut s.screens.bots.rules.pay
}

fn vault(s: &App) -> bool {
    s.features.iter().any(|f| f == "vault")
}

fn choices(s: &App, bot: &BotId) -> Read {
    if vault(s) { Read::Cards(bot.clone()) } else { Read::Imports(bot.clone()) }
}

pub(super) fn reads(s: &App, bot: &BotId, out: &mut Vec<Read>) {
    out.push(Read::Purchases(bot.clone()));
    if s.screens.bots.rules.pay.picking {
        out.push(choices(s, bot));
    }
}

pub(super) fn did(s: &mut App) {
    mine(s).picking = false;
}

/// "Visa (Personal)" of `op://Personal/Visa`.
fn of_1password(id: &str) -> String {
    let rest = id.strip_prefix("op://").unwrap_or(id);
    match rest.split_once('/') {
        Some((vault, title)) => format!("{title} ({vault})"),
        None => rest.into(),
    }
}

/// Never the vault's own id for it.
fn name(card: &Card) -> String {
    match &card.label {
        Some(label) => label.clone(),
        None if card.id.starts_with("vault:") => "a card no longer in the vault".into(),
        None => of_1password(&card.id),
    }
}

/// "Visa ••4242".
fn number(brand: Option<&str>, last4: Option<&str>) -> String {
    let brand = brand.map(|b| match b.to_lowercase().as_str() {
        "visa" => "Visa".into(),
        "mastercard" => "Mastercard".into(),
        "amex" | "american express" => "Amex".into(),
        _ => super::bits::capital(b),
    });
    let last4 = last4.map(|n| format!("••{n}"));
    brand.into_iter().chain(last4).collect::<Vec<_>>().join(" ")
}

fn state(it: &Purchase) -> &'static str {
    match it.state.as_str() {
        "open" | "approved" => "Not filled yet",
        "ran" => "Card filled",
        "failed" => "Never filled",
        "denied" => "Not bought",
        _ => "Changed",
    }
}

struct Choice {
    /// None pays with no card.
    id: Option<String>,
    name: String,
    more: String,
}

fn of_vault(cards: &Cards) -> Vec<Choice> {
    let all = cards.all.iter().filter(|c| c.kind == "card" && c.deleted.is_none());
    all.map(|c| Choice {
        id: Some(format!("vault:{}", c.id)),
        name: c.label.clone(),
        more: number(c.meta.brand.as_deref(), c.meta.last4.as_deref()),
    })
    .collect()
}

fn of_import(cards: &Imports) -> Vec<Choice> {
    let all = cards.all.iter();
    all.map(|c| Choice { id: Some(c.id.clone()), name: c.title.clone(), more: c.vault.clone() }).collect()
}

fn picker(s: &App, cx: &Cx<App>, bot: &BotId, now: Option<&Card>) -> Vec<El> {
    let read = choices(s, bot);
    let it = kept(s, &read);
    let what = if vault(s) { "the vault's cards" } else { "your 1Password" };
    let mut out = it.view(s, cx, what, super::again, |_| Vec::new());
    let (mut all, none) = match &it.last {
        Some(Got::Cards(cards)) => (of_vault(cards), "No card in the vault yet. Add one there, or import it from your 1Password."),
        Some(Got::Imports(cards)) => match &cards.error {
            Some(why) => {
                let retry = kit::button(cx, "pay.again", "Try again", Kind::Secondary, move |s: &mut App| {
                    s.send(link::calls::bots::Ask::Again(read.clone()).into());
                });
                let words = format!("1Password: {why}");
                let retry = retry.disabled(!live(s)).into();
                return vec![super::notice(cx, Tone::Danger, words, Some(retry))];
            }
            None => (of_import(cards), "Your 1Password token reads no Credit Card item. Add the card to a vault it reads, then try again."),
        },
        _ => {
            if live(s) && it.trouble.is_none() && !vault(s) {
                out.push(note(cx, "Reading your 1Password. The first time takes a few minutes."));
            }
            return out;
        }
    };
    if all.is_empty() {
        out.push(note(cx, none));
    }
    // The one it pays with, though the list hasn't it any more.
    if let Some(card) = now.filter(|c| !all.iter().any(|it| it.id.as_ref() == Some(&c.id))) {
        all.insert(0, Choice { id: Some(card.id.clone()), name: super::bits::capital(&name(card)), more: String::new() });
    }
    all.push(Choice { id: None, name: "No card".into(), more: String::new() });
    let chosen = doing(s, bot, |act| match act {
        Act::Card(_, id) => Some(id.clone()),
        _ => None,
    });
    let busy = chosen.is_some();
    let chosen = chosen.unwrap_or_else(|| now.map(|c| c.id.clone()));
    let one = |it: Choice| {
        let on = it.id == chosen;
        let key = format!("card.{}", it.id.as_deref().unwrap_or("none"));
        let label = if on && busy { "Saving…" } else if it.id.is_none() { "Use none" } else { "Use this" };
        let row = entry(cx, key.clone(), it.name.clone()).icon(&icons::CREDIT_CARD);
        let row = if it.more.is_empty() { row } else { row.meta(it.more) };
        if on && !busy {
            return row.state("Chosen", Tone::Success).into();
        }
        let (bot, id) = (bot.clone(), it.id);
        let press = move |s: &mut App| act(s, Act::Card(bot.clone(), id.clone()));
        let button = kit::button(cx, format!("{key}.use"), label, Kind::Secondary, press);
        row.control(button.busy(on).disabled(busy || !live(s))).into()
    };
    let rows: Vec<El> = all.into_iter().map(one).collect();
    out.push(list("Cards", rows));
    if vault(s) {
        let go = |s: &mut App| settings::show(s, Page::Vault);
        out.push(row().child(kit::button(cx, "pay.vault", "Add a card in the vault", Kind::Secondary, go).build()));
    }
    out
}

fn bought(cx: &Cx<App>, it: &Purchase) -> El {
    let h24 = cx.uses_24_hour_time();
    let t = theme::of(cx);
    let by = it.by.as_deref().map(|by| format!(" · by {}", by.strip_prefix("human:").unwrap_or(by))).unwrap_or_default();
    let more = format!("{} · {}{by} · {}", state(it), when(it.asked.0, h24), name(&it.what.card));
    let amount = money(&it.what.total.amount, &it.what.total.currency);
    let amount = text(amount).font(theme::md()).color(t.text);
    // The name is the lead's own words; the address is where the card was filled.
    entry(cx, format!("bought.{}", it.id), &it.what.shop.name).meta(&it.what.shop.domain).line(more).control(amount).into()
}

pub(super) fn row_of(s: &App, cx: &Cx<App>, bot: &BotId, may: bool) -> El {
    let from = if vault(s) { "from the vault" } else { "from your 1Password" };
    let out = setting(cx, "Payments").reveal("projects.payments");
    let mut out = out.hint(format!("The card it pays with at a checkout, {from}. {ABOUT}"));
    let read = kept(s, &Read::Purchases(bot.clone()));
    for el in read.view(s, cx, "its card and purchases", super::again, |_| Vec::new()) {
        out = out.below(el);
    }
    let Some(Got::Purchases(it)) = &read.last else { return out.into() };
    let mut line = match &it.card {
        Some(card) => format!("Pays with {}.", name(card)),
        None => "No card: the lead can't pay at a checkout.".into(),
    };
    if !may {
        line = format!("{line} {ADMINS}");
    }
    out = out.line(line);
    let picking = s.screens.bots.rules.pay.picking && may;
    if may {
        let label = match (picking, &it.card) {
            (true, _) => "Done",
            (_, None) => "Pick a card…",
            _ => "Change…",
        };
        let press = move |s: &mut App| mine(s).picking = !picking;
        out = out.control(kit::button(cx, "pay.pick", label, Kind::Secondary, press).disabled(!picking && !live(s)));
    }
    if picking {
        for el in picker(s, cx, bot, it.card.as_ref()) {
            out = out.below(el);
        }
    }
    if let Some(why) = failed(s, cx, |act| matches!(act, Act::Card(..))) {
        out = out.below(why);
    }
    match (it.all.is_empty(), &it.card) {
        (true, None) => out.into(),
        (true, Some(_)) => out.below(note(cx, "No purchases yet.")).into(),
        _ => out.below(list("Purchases", it.all.iter().map(|it| bought(cx, it)))).into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_card_is_called_by_its_name_never_its_id() {
        let card = |id: &str, label: Option<&str>| Card { id: id.into(), brand: None, label: label.map(Into::into), last4: None };
        assert_eq!(name(&card("vault:abc", Some("Travel"))), "Travel");
        assert_eq!(name(&card("vault:abc", None)), "a card no longer in the vault");
        assert_eq!(name(&card("op://Personal/Visa", None)), "Visa (Personal)");
        assert_eq!(number(Some("visa"), Some("4242")), "Visa ••4242");
    }
}
