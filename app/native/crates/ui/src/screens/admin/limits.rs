//! Spend limits on fleetd's computers: each person's and each bot's own, a month. Reaching one stops only that work.

use link::calls::admin::{Act, Billing, BotLimit, Limits, Of, PersonLimit};
use link::model::BotId;
use rune::{Cx, El, TextEdit, Tx, row, text, text_input};

use super::{Kept, act, busy, failed, money, shut, wrong};
use crate::State as App;
use crate::kit::{self, Dialog, Kind};
use crate::screens::settings::parts::{Card, Tone, card, entry, list, live, note, notice, setting};
use crate::screens::settings::{self, Page, admin};
use crate::theme::{self, radius};

pub(super) const BAD: &str = "A dollar amount, like 50 or 12.50.";
const STOPPED: &str =
    "Its work on fleetd's computers is stopped until next month, or until the limit is raised.";
const MINE_STOPPED: &str = "Your work on fleetd's computers is stopped until next month, or until an admin raises it.";

/// The workspace's, where it has any: one on fleetd's computers.
fn all(s: &App) -> Option<&Limits> {
    let Kept { last, .. } = &s.screens.admin.billing;
    let b = last.as_ref().filter(|b| b.provided == Some(true))?;
    b.limits.as_ref()
}

pub(super) fn currency(s: &App) -> &str {
    s.screens.admin.billing.last.as_ref().map_or("usd", |b| &b.currency)
}

pub(super) fn of_person<'a>(s: &'a App, id: &str) -> Option<&'a PersonLimit> {
    all(s)?.people.iter().find(|p| p.id == id)
}

/// The person's own, in words, and whether their work there is stopped; none while none is set for them.
pub(super) fn mine(s: &App) -> Option<(String, bool)> {
    let limit = of_person(s, &s.me.id).filter(|l| l.limit.is_some())?;
    let spent = money::against(limit.spent, limit.limit, currency(s));
    Some(match limit.stopped {
        true => (format!("You reached your spend limit: {spent}. {MINE_STOPPED}"), true),
        false => (format!("Your spend limit: {spent}."), false),
    })
}

pub(super) fn of_mine(s: &App, cx: &Cx<App>) -> Option<El> {
    let t = theme::of(cx);
    let (words, stopped) = mine(s)?;
    let color = if stopped { t.warning } else { t.quiet };
    Some(text(words).font(theme::sm()).color(color).wrap().into())
}

/// What was just set, in what was read before.
pub(super) fn kept(b: &mut Billing, act: &Act) {
    match act {
        Act::Cap(cents) => b.credits.cap = *cents,
        Act::Warnings(on) => {
            if let Some(w) = &mut b.warnings {
                w.on = *on;
            }
        }
        Act::Limit { of, cents } => {
            let Some(all) = &mut b.limits else { return };
            let mut people = all.people.iter_mut();
            let mut bots = all.bots.iter_mut();
            let row = match of {
                Of::Person(id) => people.find(|p| p.id == *id).map(|p| &mut p.limit),
                Of::Bot(id) => bots.find(|b| b.id == *id).map(|b| &mut b.limit),
            };
            if let Some(limit) = row {
                *limit = *cents;
            }
        }
        _ => {}
    }
}

/// A field for money, its sign before it.
pub(super) struct Amount<'a> {
    pub currency: &'a str,
    pub key: &'static str,
    pub label: &'a str,
    pub edit: &'a TextEdit,
    pub enabled: bool,
}

/// `at` is where what is typed lives.
pub(super) fn amount(
    cx: &Cx<App>,
    a: Amount,
    at: impl for<'a> Fn(&'a mut App) -> &'a mut TextEdit + 'static,
    enter: impl Fn(&mut App, &mut Tx) + 'static,
) -> El {
    let t = theme::of(cx);
    let Amount { currency, key, label, edit, enabled } = a;
    let input = text_input(edit, theme::md())
        .key(key)
        .label(label)
        .single_line()
        .color(if enabled { t.text } else { t.faint })
        .caret(t.text, t.link.alpha(0.28))
        .placeholder("None", t.faint)
        .disabled(!enabled)
        .grow(1.0)
        .min_w(0.0)
        .py(5.0)
        .on_edit(at)
        .on_submit(enter);
    // A dialog's own is what it is opened for.
    let input = if key.starts_with("admin.") { input.autofocus() } else { input };
    row()
        .w(104.0)
        .h(30.0)
        .px(10.0)
        .gap(4.0)
        .items_center()
        .radius(radius::SM)
        .fill(t.field_bg)
        .border(1.0, t.field_border)
        .hover_border(t.field_border_hover)
        .child(text(money::unit(currency)).font(theme::md()).color(t.quiet))
        .child(input)
}

pub(super) fn dialog(s: &App, cx: &Cx<App>, id: &str) -> Option<El> {
    let limit = of_person(s, id)?;
    let t = theme::of(cx);
    let mine = &s.screens.admin;
    let of = Of::Person(id.into());
    let set = |cents| Act::Limit { of: of.clone(), cents };
    let going = busy(s, |a| matches!(a, Act::Limit { .. }));
    let why = failed(s, |a| matches!(a, Act::Limit { .. }));
    let typed = money::typed(&mine.typed.text);
    let able = !going && live(s);
    let ready = typed.ok().filter(|cents| *cents != limit.limit && able);
    let save = ready.map(set);
    let pressed = save.clone();
    let field = amount(
        cx,
        Amount {
            currency: currency(s),
            key: "admin.limit",
            label: "Monthly limit",
            edit: &mine.typed,
            enabled: live(s),
        },
        |s| &mut s.screens.admin.typed,
        move |s, _| {
            if let Some(save) = save.clone() {
                act(s, save);
            }
        },
    );
    let spent = money::against(limit.spent, None, currency(s));
    let after = text(format!("a month · spent {spent}")).font(theme::sm()).color(t.quiet);
    let mut body = vec![row().items_center().gap(10.0).child(field).child(after)];
    body.extend(wrong(cx, why.or_else(|| typed.is_err().then(|| BAD.into()))));
    let mut foot = Vec::new();
    if limit.limit.is_some() {
        let none = set(None);
        let press = move |s: &mut App| act(s, none.clone());
        let remove = kit::button(cx, "admin.unlimit", "Remove limit", Kind::Ghost, press);
        foot.push(remove.disabled(!able).build());
    }
    foot.push(kit::button(cx, "admin.cancel", "Cancel", Kind::Secondary, shut).build());
    let label = if going { "Saving…" } else { "Save" };
    let yes = kit::button(cx, "admin.save", label, Kind::Primary, move |s: &mut App| {
        if let Some(save) = pressed.clone() {
            act(s, save);
        }
    });
    foot.push(yes.disabled(ready.is_none()).build());
    let name = &limit.name;
    let words = format!(
        "A monthly limit on fleetd's computers for the work {name} starts. Reaching it stops only their work; the rest of the workspace carries on."
    );
    let d = Dialog {
        title: format!("{name}'s spend limit"),
        words: Some(words),
        body,
        foot,
        width: 440.0,
    };
    Some(kit::dialog(cx, "admin.dialog", d, shut))
}

/// The field on a bot's page: what is typed there, else its limit.
fn typed<'a>(s: &'a mut App, bot: &str) -> &'a mut TextEdit {
    let row = |b: &&BotLimit| b.id == bot;
    let kept = all(s).and_then(|l| l.bots.iter().find(row)).and_then(|b| b.limit);
    let mine = &mut s.screens.admin.limit;
    if mine.as_ref().is_none_or(|(id, _)| id != bot) {
        *mine = Some((bot.into(), TextEdit::new(money::field(kept))));
    }
    &mut mine.as_mut().expect("just set").1
}

/// An admin's to set, in a workspace that has limits, for a bot there.
pub(super) fn has<'a>(s: &'a App, bot: &BotId) -> Option<&'a BotLimit> {
    let mut bots = all(s).filter(|_| admin(s))?.bots.iter();
    bots.find(|b| *b.id == *bot.project)
}

/// A bot's own limit, for its Rules & access.
pub(super) fn of_bot(s: &App, cx: &Cx<App>, bot: &BotId) -> Vec<El> {
    let id = &*bot.project;
    let Some(limit) = has(s, bot) else {
        return Vec::new();
    };
    let mine = s.screens.admin.limit.as_ref().filter(|(of, _)| of == id);
    let kept = TextEdit::new(money::field(limit.limit));
    let edit = mine.map_or(&kept, |(_, edit)| edit);
    let cents = money::typed(&edit.text);
    let going = busy(s, |a| matches!(a, Act::Limit { .. }));
    let why = failed(s, |a| matches!(a, Act::Limit { .. }));
    let able = live(s) && !going;
    let of = Of::Bot(id.into());
    let save = cents.ok().filter(|c| *c != limit.limit).map(|cents| Act::Limit { of, cents });
    let (enter, whose) = (save.clone(), id.to_string());
    let field = amount(
        cx,
        Amount {
            currency: currency(s),
            key: "limit.bot",
            label: "Spend limit",
            edit,
            enabled: able,
        },
        move |s| typed(s, &whose),
        move |s, _| {
            if let Some(save) = enter.clone() {
                act(s, save);
            }
        },
    );
    let hint = "This month's spend on fleetd's computers. Reaching the limit stops only this work; the rest of the workspace carries on. Leave it empty for no limit.";
    let mut out = setting(cx, "Spend limit")
        .reveal("projects.limit")
        .hint(hint)
        .line(money::against(limit.spent, limit.limit, currency(s)))
        .control(field);
    if let Some(save) = save {
        out = out.control(saving(cx, "limit.save", going, able, save));
    }
    if limit.stopped {
        out = out.below(notice(cx, Tone::Warning, STOPPED, None));
    }
    if let Some(why) = why.or_else(|| cents.is_err().then(|| BAD.into())) {
        out = out.below(notice(cx, Tone::Danger, why, None));
    }
    vec![out.into()]
}

/// Save, beside the field it saves.
pub(super) fn saving(cx: &Cx<App>, key: &str, going: bool, able: bool, save: Act) -> El {
    let label = if going { "Saving…" } else { "Save" };
    let press = move |s: &mut App| act(s, save.clone());
    kit::button(cx, key, label, Kind::Primary, press).disabled(!able).build()
}

/// Every limit set, people first, each opening where it is set.
pub(super) fn set(s: &App, cx: &Cx<App>) -> Option<Card> {
    let all = all(s)?;
    let hint = "A monthly limit for one person's work or one bot on fleetd's computers. Reaching it stops only that work.";
    let out = card(cx, "Spend limits").reveal("hub.billing.limits").hint(hint);
    let mut people: Vec<_> = all.people.iter().filter(|p| p.limit.is_some()).collect();
    people.sort_by_key(|p| p.name.to_lowercase());
    let mut bots: Vec<_> = all.bots.iter().filter(|b| b.limit.is_some()).collect();
    bots.sort_by_key(|b| b.name.to_lowercase());
    if people.is_empty() && bots.is_empty() {
        let words = "None set. Set one for a person on People, or for a bot in its settings.";
        return Some(out.child(note(cx, words)));
    }
    let row = |key: String, name: &str, spent, limit, stopped| {
        let out = entry(cx, key, name).meta(money::against(spent, limit, currency(s)));
        if stopped { out.state("Stopped", Tone::Warning) } else { out }
    };
    let mut rows: Vec<El> = Vec::new();
    for p in people {
        let out = row(format!("limit.person.{}", p.id), &p.name, p.spent, p.limit, p.stopped);
        rows.push(out.opens(|s: &mut App| settings::show(s, Page::People)).into());
    }
    for b in bots {
        let out = row(format!("limit.bot.{}", b.id), &b.name, b.spent, b.limit, b.stopped);
        let bot = s.bots.iter().find(|bot| *bot.id.project == *b.id).map(|b| b.id.clone());
        rows.push(match bot {
            Some(id) => out
                .opens(move |s: &mut App| settings::open_bot(s, id.clone(), Page::Rules))
                .into(),
            None => out.into(),
        });
    }
    Some(out.child(list("Spend limits", rows)))
}
