//! The plan, the credits, what the computers cost and what may be spent, on fleetd cloud. Nothing is bought here: paying,
//! the card and the invoices are on Stripe's own page, in the browser.

use link::calls::admin::{Act, Billing, Buy, Offer, Role, Size, Warnings};
use rune::{Cx, El, TextEdit, Tx, col, row, text};

use super::{Over, act, again, busy, fail_line, failed, in_front, limits, money, over, people, shut, wrong};
use crate::State as App;
use crate::kit::menu::{At, Item, Menu, item};
use crate::kit::{self, Dialog, Kind};
use crate::screens::settings::cloud;
use crate::screens::settings::parts::{
    Leaf, Tone, card, leaf, live, note, notice, plain_card, setting, words_button,
};
use crate::theme;
use money::{day, money};

const DAY: i64 = 86_400_000;
/// Credits that lapse later than this aren't named.
const SOON: i64 = 30 * DAY;
const TERMS: [(&str, &str); 3] = [
    ("Terms of service", "https://fleetd.sh/terms"),
    ("Privacy policy", "https://fleetd.sh/privacy"),
    ("Refunds", "https://fleetd.sh/refunds"),
];

pub(super) fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    let mine = &s.screens.admin.billing;
    let Some(b) = &mine.last else {
        let rows = mine.view(s, cx, "billing", again, |_| Vec::new());
        return leaf().child(plain_card(cx).children(rows)).children(foot(s, cx));
    };
    let mut page = leaf();
    // Why there is nothing newer, over what was last read.
    if mine.trouble.is_some() && live(s) {
        page = page.children(mine.view(s, cx, "billing", again, |_| Vec::new()));
    }
    let now = cx.unix_ms();
    page = page
        .children(top(s, cx, b))
        .child(in_front(s, cx, plan(s, cx, b, now)))
        .child(usage(cx, b, now))
        .child(cap(s, cx, b))
        .children(limits::set(s, cx).map(El::from))
        .children(foot(s, cx));
    page.child(terms(cx))
}

/// Something is for sale here, and to this person.
fn buys(b: &Billing) -> bool {
    money::on(b) && b.ready && b.may
}

fn opening(s: &App) -> bool {
    busy(s, |a| matches!(a, Act::Buy { .. } | Act::Portal))
}

/// Stripe's page for the card and the invoices.
fn portal(s: &App, cx: &Cx<App>, key: &str, label: &str) -> El {
    let label = if busy(s, |a| *a == Act::Portal) { "Opening…" } else { label };
    let open = |s: &mut App| act(s, Act::Portal);
    let out = kit::button(cx, key, label, Kind::Secondary, open);
    out.disabled(opening(s) || !live(s)).build()
}

/// The one thing that needs the workspace now, and what mends it.
fn top(s: &App, cx: &Cx<App>, b: &Billing) -> Option<El> {
    let (tone, words, fix) = stands(b)?;
    let fix = match fix {
        _ if !buys(b) => None,
        Some("portal") => Some(portal(s, cx, "billing.card", "Update card")),
        Some("cap") => {
            let press = |_: &mut App, tx: &mut Tx| tx.focus("billing.cap", true);
            Some(kit::button(cx, "billing.raise", "Raise spend cap", Kind::Secondary, press).build())
        }
        _ => None,
    };
    Some(notice(cx, tone, words, fix))
}

pub(crate) fn stands(b: &Billing) -> Option<(Tone, String, Option<&str>)> {
    if !money::on(b) {
        return None;
    }
    if let Some(n) = &b.notice {
        let fix = n.fix.as_deref().filter(|f| !f.is_empty()).map(|f| format!(" {f}"));
        // Nothing is stopped yet: a warning.
        let warned = b.warned.as_ref().filter(|_| b.held.is_none());
        let tone = if warned.is_some() { Tone::Warning } else { Tone::Danger };
        let cap = warned.is_some_and(|w| w.kind == "cap").then_some("cap");
        let words = format!("{}{}", n.message, fix.unwrap_or_default());
        return Some((tone, words, n.action.as_deref().or(cap)));
    }
    match b.held.as_deref() {
        Some("cap") => {
            let of = b.credits.cap.map(|c| format!(" of {}", money(c as i64, &b.currency)));
            let words = format!(
                "This month's spend cap{} is reached, so bots on fleetd's computers are stopped until next month. Raise the cap to go on.",
                of.unwrap_or_default()
            );
            Some((Tone::Danger, words, Some("cap")))
        }
        held if held.is_some() || b.credits.left <= 0 => {
            let words = "No credits left, so bots on fleetd's computers are stopped. Add credits or pick a plan.";
            Some((Tone::Danger, words.into(), None))
        }
        _ => None,
    }
}

/// Bought before: only then has Stripe a page for it.
fn paid_before(b: &Billing) -> bool {
    b.customer.unwrap_or_else(|| {
        let credits = b.credits.left != 0 || b.credits.expiring.is_some();
        b.plan.is_some() || credits || b.held.as_deref() == Some("empty")
    })
}

fn plan(s: &App, cx: &Cx<App>, b: &Billing, now: i64) -> El {
    let cash = |cents: u64| money(cents as i64, &b.currency);
    let can = buys(b);
    let mut out = card(cx, "Subscription");
    if !b.may {
        out = out.intro("Only the workspace's owners and admins buy plans and credits.");
    } else if !b.ready {
        out = out.intro("Payments aren't set up on fleetd cloud yet.");
    }

    let line = match &b.plan {
        None => "No plan".into(),
        Some(p) => {
            let end = p.until.or(p.paid).map(|at| {
                format!(" · {} {}", if p.renews { "Renews" } else { "Ends" }, day(at.0, now))
            });
            format!("{} · {} a month{}", p.name, cash(p.price), end.unwrap_or_default())
        }
    };
    let mut plan = setting(cx, "Plan").reveal("hub.billing.plan").line(line);
    if !b.plans.is_empty() {
        let all = b.plans.iter().map(|p| format!("{}: {}", p.name, offer(p, b)));
        plan = plan.hint(all.collect::<Vec<_>>().join("\n"));
    }
    if can {
        plan = plan.control(match &b.plan {
            Some(_) => portal(s, cx, "billing.plan", "Change plan"),
            None => {
                // The free dollar is gone: this is what goes on from here.
                let spent = b.free.as_ref().is_some_and(|f| f.left == 0);
                let label = if spent { "Subscribe" } else { "Pick a plan" };
                shop(s, cx, "billing.plan", label, Kind::Primary, plans)
            }
        });
    }
    out = out.child(plan);
    if let Some(days) = b.recordings.filter(|d| *d > 0) {
        let row = setting(cx, "Recordings").reveal("hub.billing.recordings");
        out = out.child(row.line(money::kept(days)));
    }

    let line = b.free.as_ref().map(|f| money::free(f, &b.currency, now)).unwrap_or_else(|| {
        let left = format!("{} left", money(b.credits.left, &b.currency));
        let soon = |e: &&link::calls::admin::Expiring| (now..=now + SOON).contains(&e.at.0);
        match b.credits.expiring.as_ref().filter(soon) {
            Some(e) => format!("{left} · {} expire {}", cash(e.cents), day(e.at.0, now)),
            None => left,
        }
    });
    let hint = "Money paid ahead for time on fleetd's computers. Your plan's included time is used first and runs out at the end of each month; credits you buy last a year.";
    let credits = setting(cx, "Credits").reveal("hub.billing.credits").hint(hint).line(line);
    out = out.child(match can {
        true => {
            let add = shop(s, cx, "billing.credits", "Add credits", Kind::Secondary, tops);
            credits.control(add)
        }
        false => credits,
    });
    if can {
        let on = s.screens.admin.business;
        let hint = "Stripe's checkout asks for your VAT number, business name and address, for a reverse-charge invoice. When this is off, it asks only for your country and postcode.";
        let title = "Buying for a business";
        let flip = move |s: &mut App| s.screens.admin.business = !on;
        let switch = kit::switch(cx, "billing.business", title, on, false, flip);
        out = out.child(setting(cx, title).hint(hint).control(switch));
        if paid_before(b) {
            let hint = "Change your card, get invoices and set your VAT number on Stripe's page.";
            let manage = portal(s, cx, "billing.manage", "Manage billing");
            out = out.child(setting(cx, "Payment").hint(hint).control(manage));
        }
    }
    out.into()
}

/// A button whose menu opens Stripe's checkout.
fn shop(
    s: &App,
    cx: &Cx<App>,
    key: &'static str,
    label: &'static str,
    kind: Kind,
    items: fn(&App) -> Vec<Item>,
) -> El {
    let going = busy(s, |a| match a {
        Act::Buy { what, .. } => matches!(what, Buy::Plan(_)) == (key == "billing.plan"),
        _ => false,
    });
    let shown = if going { "Opening…" } else { label };
    let open = move |s: &mut App| s.menu = Some(Menu::new(At::UnderEnd(key.into()), label, items));
    let out = kit::button(cx, key, shown, kind, open);
    out.disabled(opening(s) || !live(s)).build()
}

fn plans(s: &App) -> Vec<Item> {
    let Some(b) = &s.screens.admin.billing.last else {
        return Vec::new();
    };
    let one = |p: &Offer| {
        let agents = p.agents.map(|n| format!(" · {n} agents at once"));
        let price = money(p.price as i64, &b.currency);
        let words = format!("{price} a month{}", agents.unwrap_or_default());
        buy(&p.name, Buy::Plan(p.key.clone())).more(words).into()
    };
    b.plans.iter().map(one).collect()
}

fn tops(s: &App) -> Vec<Item> {
    let Some(b) = &s.screens.admin.billing.last else {
        return Vec::new();
    };
    let one = |t: &link::calls::admin::TopUp| {
        buy(&money(t.credits as i64, &b.currency), Buy::TopUp(t.key.clone())).into()
    };
    b.tops.iter().map(one).collect()
}

fn buy(label: &str, what: Buy) -> kit::menu::Entry {
    item(label, move |s, _| {
        let business = s.screens.admin.business;
        act(s, Act::Buy { what: what.clone(), business });
    })
}

/// "$50 a month, $60 of computer time (1,000 hours on the smallest computer), 100 agents at once".
fn offer(p: &Offer, b: &Billing) -> String {
    let cash = |cents: u64| money(cents as i64, &b.currency);
    let hours = match lasts(p.credits, b) {
        Some(h) => format!(" ({} hours on the smallest computer)", money::grouped(h)),
        None => " included".into(),
    };
    let agents = p.agents.map(|n| format!(", {n} agents at once"));
    let (price, credits) = (cash(p.price), cash(p.credits));
    format!("{price} a month, {credits} of computer time{hours}{}", agents.unwrap_or_default())
}

/// How many hours of the smallest computer that is, down to two figures.
fn lasts(cents: u64, b: &Billing) -> Option<u64> {
    let least = b.rates.iter().map(|r| r.hour).filter(|c| *c > 0).min()?;
    let hours = cents / least;
    let step = 10u64.pow(hours.max(1).ilog10().saturating_sub(1));
    Some(hours / step * step)
}

fn size(cpu: u64, mem: u64) -> String {
    format!("{cpu} CPU · {mem} GB")
}

fn usage(cx: &Cx<App>, b: &Billing, now: i64) -> El {
    let t = theme::of(cx);
    let since = text(format!("Since {}", day(b.usage.from.0, now)));
    let mut out = card(cx, "Computer time")
        .reveal("hub.billing.usage")
        .aside(since.font(theme::sm()).color(t.quiet));
    if !b.rates.is_empty() {
        let rate = |r: &link::calls::admin::Rate| {
            let price = money(r.hour as i64, &b.currency);
            format!("{}: {price} an hour", size(r.cpu, r.mem))
        };
        out = out.hint(b.rates.iter().map(rate).collect::<Vec<_>>().join("\n"));
    }
    let mut used: Vec<&Size> = b.usage.sizes.iter().filter(|s| s.seconds > 0 || s.cents > 0).collect();
    used.sort_by_key(|s| (std::cmp::Reverse(s.cents), s.cpu, s.mem));
    if used.is_empty() {
        return out.child(note(cx, "None used yet.")).into();
    }
    let line = |title: String, seconds, cents| {
        let words = format!("{} · {}", money::hours(seconds), money(cents as i64, &b.currency));
        let words = text(words).font(theme::md().features("'tnum' 1")).color(t.quiet);
        El::from(setting(cx, title).control(words))
    };
    let several = used.len() > 1;
    out = out.children(used.iter().map(|s| line(size(s.cpu, s.mem), s.seconds, s.cents)));
    if several {
        out = out.child(line("Total".into(), b.usage.seconds, b.usage.cents));
    }
    out.into()
}

/// What is typed, else the cap as it is.
fn cap_typed(s: &mut App) -> &mut TextEdit {
    let mine = &mut s.screens.admin;
    let kept = mine.billing.last.as_ref().and_then(|b| b.credits.cap);
    mine.cap.get_or_insert_with(|| TextEdit::new(money::field(kept)))
}

fn cap(s: &App, cx: &Cx<App>, b: &Billing) -> El {
    let now = b.credits.cap;
    let kept = TextEdit::new(money::field(now));
    let edit = s.screens.admin.cap.as_ref().unwrap_or(&kept);
    let cents = money::typed(&edit.text);
    let of = |a: &Act| matches!(a, Act::Cap(_));
    let (going, why) = (busy(s, of), failed(s, of));
    let able = b.may && live(s) && !going;
    let save = cents.ok().filter(|c| *c != now).map(Act::Cap);
    let enter = save.clone();
    let shown = limits::Amount {
        currency: &b.currency,
        key: "billing.cap",
        label: "Monthly cap",
        edit,
        enabled: able,
    };
    let field = limits::amount(cx, shown, cap_typed, move |s, _| {
        if let Some(save) = enter.clone() {
            act(s, save);
        }
    });
    let hint = "Bots on fleetd's computers stop when this month's spending reaches this amount, and start again next month or when you raise it. Leave it empty for no cap.";
    let mut row = setting(cx, "Monthly cap").hint(hint).control(field);
    if let Some(save) = save.filter(|_| b.may) {
        row = row.control(limits::saving(cx, "billing.cap.save", going, able, save));
    }
    if now.is_some() {
        let spent = money::against(b.credits.spent.unwrap_or(0), now, &b.currency);
        row = row.line(match b.held.as_deref() {
            Some("cap") => format!("{spent}: the cap is reached, so bots are stopped"),
            _ => spent,
        });
    } else if !b.may {
        row = row.line("Only the workspace's owners and admins set it.");
    }
    if let Some(why) = why.or_else(|| cents.is_err().then(|| limits::BAD.into())) {
        row = row.below(notice(cx, Tone::Danger, why, None));
    }
    let out = card(cx, "Spend cap").reveal("hub.billing.cap").child(row);
    match &b.warnings {
        Some(w) => out.child(warnings(s, cx, b, w)).into(),
        None => out.into(),
    }
}

fn warnings(s: &App, cx: &Cx<App>, b: &Billing, w: &Warnings) -> El {
    let shares: Vec<_> = w.percents.iter().map(|p| format!("{p}%")).collect();
    let shares = match shares.split_last() {
        Some((last, [])) => last.clone(),
        Some((last, rest)) => format!("{} and {last}", rest.join(", ")),
        None => String::new(),
    };
    let line = match (w.on, b.credits.cap.is_some(), w.low) {
        (false, ..) => "When this is off, nobody is warned before the cap stops the bots.".into(),
        (_, false, _) if shares.is_empty() => "When credits run low.".into(),
        (_, false, true) => {
            format!("When credits run low. Set a cap to be warned at {shares} of it too.")
        }
        (_, false, false) => format!("Set a cap to be warned at {shares} of it."),
        (_, true, _) if shares.is_empty() => "When credits run low.".into(),
        (_, true, true) => format!("At {shares} of the cap, and when credits run low."),
        (_, true, false) => format!("At {shares} of the cap."),
    };
    let of = |a: &Act| matches!(a, Act::Warnings(_));
    let hint = "The workspace's owners and admins get an email, and each bot on fleetd's computers says so in its chat. Each spend cap warning is sent once a month, and the low-credits warning once per top-up or plan month.";
    let (title, to) = ("Spend warnings", !w.on);
    let off = !b.may || !live(s) || busy(s, of);
    let flip = move |s: &mut App| act(s, Act::Warnings(to));
    let switch = kit::switch(cx, "billing.warn", title, w.on, off, flip);
    let row = setting(cx, title).reveal("hub.billing.warnings").hint(hint).line(line);
    fail_line(cx, row.control(switch), failed(s, of)).into()
}

fn terms(cx: &Cx<App>) -> El {
    let one = |(title, url): (&'static str, &'static str)| {
        kit::button(cx, format!("terms.{title}"), title, Kind::Quiet, move |_: &mut App, tx: &mut Tx| {
            let _ = tx.open_url(url);
        })
        .build()
    };
    row().w_full().px(12.0).gap(4.0).children(TERMS.map(one))
}

/// Only its owner deletes a workspace.
pub(super) fn foot(s: &App, cx: &Cx<App>) -> Option<El> {
    let owner = people::mine(s).is_some_and(|p| p.role == Role::Owner);
    if !cloud(s) || !owner {
        return None;
    }
    let ask = |s: &mut App| over(s, Over::Delete, "");
    let delete = words_button(cx, "team.delete", "Delete…", Tone::Danger, live(s), ask);
    let hint = "Deletes the workspace, its bots and everything they keep, for everyone in it. It can't be undone.";
    let row = setting(cx, "Delete workspace").hint(hint).control(delete);
    Some(plain_card(cx).child(row).into())
}

/// The workspace itself checks the name typed: this app may know it by an older one.
pub(super) fn deleting(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let mine = &s.screens.admin;
    let named = s.workspaces.iter().find(|w| w.id == s.workspace);
    let name = named.map_or("this workspace", |w| &w.name);
    let of = |a: &Act| matches!(a, Act::Delete(_));
    let going = busy(s, of);
    let delete = move |s: &mut App| {
        let typed = s.screens.admin.typed.text.clone();
        if !typed.trim().is_empty() && live(s) && !busy(s, of) {
            act(s, Act::Delete(typed));
        }
    };
    let mut lost = Vec::new();
    if let Some(b) = &mine.billing.last {
        if b.credits.left > 0 {
            let left = money(b.credits.left, &b.currency);
            lost.push(format!("{left} of credits left on it will be lost."));
        }
        if b.customer == Some(true) {
            lost.push("Download your invoices from Manage billing first: after this only support can send them.".into());
        }
    }
    let mut body = Vec::new();
    if !lost.is_empty() {
        let line = |words| {
            let dot = text("•").font(theme::md()).color(t.text);
            let words = text(words).font(theme::md()).color(t.text).wrap();
            row().w_full().gap(8.0).child(dot).child(col().grow(1.0).min_w(0.0).child(words))
        };
        body.push(col().w_full().gap(6.0).children(lost.into_iter().map(line)));
    }
    let label = format!("Type {name} to confirm");
    let field = kit::field::field(cx, "admin.delete", &label, &mine.typed, |s| &mut s.screens.admin.typed);
    body.push(field.autofocus().on_submit(move |s, _| delete(s)).build());
    body.extend(wrong(cx, failed(s, of)));
    let ready = !mine.typed.text.trim().is_empty() && !going && live(s);
    let label = if going { "Deleting…" } else { "Delete workspace" };
    let foot = vec![
        kit::button(cx, "admin.cancel", "Cancel", Kind::Quiet, shut).disabled(going).build(),
        kit::button(cx, "admin.yes", label, Kind::Danger, delete).disabled(!ready).build(),
    ];
    let words = "Its bots, chats, memory and vault are erased for good, and everyone in it loses it.";
    let d = Dialog {
        title: format!("Delete {name}?"),
        words: Some(words.into()),
        body,
        foot,
        width: 440.0,
    };
    // On its way it can't be taken back: how it went shows here.
    kit::dialog(cx, "admin.dialog", d, move |s: &mut App| {
        if !busy(s, of) {
            shut(s);
        }
    })
}
