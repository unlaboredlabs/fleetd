//! What stands over the page: the way back to a piece of work's chat, the filters, and the three ways to look.

use link::model::BotId;
use rune::{Cursor, Cx, El, Tx, col, el, row, text};

use super::custom::Custom;
use super::filters::{ROLES, Range};
use super::format::stamp;
use super::{Tab, compare, look, of_order, set, turn, words};
use crate::State as App;
use crate::kit::{self, Item, Kind, Menu, button, dot, item};
use crate::screens::factory::{OFFLINE, away, why};
use crate::screens::settings;
use crate::theme::{self, QUICK, Weight};

/// The newest pieces of work the menu offers.
const LISTED: usize = 40;
/// What the cloud calls the machine that starts agents on fleetd's computers.
const RUNNER: &str = "hosted";

/// "‹ Chat" and whose work it is, over one piece of it.
pub fn back(cx: &Cx<App>, order: Option<(&str, &BotId)>, s: &App) -> Vec<El> {
    let Some((_, bot)) = order else {
        return Vec::new();
    };
    let (t, to) = (theme::of(cx), bot.clone());
    let chat = button(
        cx,
        "time.chat",
        "‹ Chat",
        Kind::Ghost,
        move |s: &mut App| {
            s.open_chat(to.clone(), None);
        },
    );
    let of = s.bots.iter().find(|b| b.id == *bot).map(|b| {
        text(format!("{} ›", b.title))
            .font(theme::md())
            .color(t.quiet)
            .truncate()
            .max_w(200.0)
    });
    [chat.build()].into_iter().chain(of).collect()
}

pub fn again(cx: &Cx<App>) -> El {
    let ask = |s: &mut App| look(s);
    let one = button(cx, "time.again", "Try again", Kind::Secondary, ask);
    row().pt(8.0).child(one.build())
}

fn ranges(s: &App) -> Vec<Item> {
    let on = s.screens.time.filters.range;
    let one = |r: Range| {
        let label = if r == Range::Custom {
            "Custom…"
        } else {
            r.label()
        };
        let run = move |s: &mut App, _: &mut Tx| {
            if r != Range::Custom {
                return set(s, |f| f.range = r);
            }
            let page = &mut s.screens.time;
            page.custom = Custom::of(page.filters.custom, page.now);
            page.dated = true;
        };
        item(label, run).checked(r == on).into()
    };
    Range::ALL.into_iter().map(one).collect()
}

fn bots(s: &App) -> Vec<Item> {
    let on = s.screens.time.filters.bot.clone();
    let mut bots: Vec<_> = s.bots.iter().collect();
    bots.sort_by_key(|b| (b.title.to_lowercase(), b.id.clone()));
    let all = item("All bots", |s, _| set(s, |f| f.bot = None)).checked(on.is_none());
    let mut out = vec![all.into(), Item::Line];
    out.extend(bots.into_iter().map(|b| {
        let id = b.id.clone();
        let run = move |s: &mut App, _: &mut Tx| set(s, |f| f.bot = Some(id.clone()));
        item(b.title.clone(), run)
            .checked(on.as_ref() == Some(&b.id))
            .into()
    }));
    out
}

fn work(s: &App) -> Vec<Item> {
    let page = &s.screens.time;
    let bot = page.filters.bot.as_ref();
    let all = item("All work (totals)", |s, _| of_order(s, None)).checked(page.order.is_none());
    let mut out = vec![all.into(), Item::Line];
    let orders = page.names.orders.iter();
    let orders = orders
        .filter(|(.., of)| bot.is_none_or(|b| b == of))
        .take(LISTED);
    out.extend(orders.map(|(id, title, of)| {
        let to = id.clone();
        let run = move |s: &mut App, _: &mut Tx| of_order(s, Some(to.clone()));
        let of = s.bots.iter().find(|b| b.id == *of);
        item(title.clone(), run)
            .hint(of.map_or(String::new(), |b| b.title.clone()))
            .checked(page.order.as_ref() == Some(id))
            .into()
    }));
    if out.len() == 2 {
        out.push(Item::Label("No work here yet".into()));
    }
    out
}

/// A machine as a person reads it.
fn machine(id: &str) -> String {
    match id {
        RUNNER => "fleetd’s computers".into(),
        id => id.into(),
    }
}

/// Whether the workspace is a cloud one with no machine of its own: there is none to pick.
fn none_own(s: &App) -> bool {
    settings::cloud(s) && s.known && s.machines.iter().all(|m| m.id == RUNNER)
}

fn machines(s: &App) -> Vec<Item> {
    let on = s.screens.time.filters.machine.clone();
    let all = item("All machines", |s, _| set(s, |f| f.machine = None)).checked(on.is_none());
    let mut out = vec![all.into(), Item::Line];
    let mut names: Vec<String> = s.machines.iter().map(|m| m.id.clone()).collect();
    names.sort();
    out.extend(names.into_iter().map(|id| {
        let to = id.clone();
        let run = move |s: &mut App, _: &mut Tx| set(s, |f| f.machine = Some(to.clone()));
        let on = on.as_ref() == Some(&id);
        item(machine(&id), run).checked(on).into()
    }));
    out
}

fn roles(s: &App) -> Vec<Item> {
    let on = s.screens.time.filters.role;
    let all = item("All roles", |s, _| set(s, |f| f.role = None)).checked(on.is_none());
    let mut out = vec![all.into(), Item::Line];
    out.extend(ROLES.map(|role| {
        let run = move |s: &mut App, _: &mut Tx| set(s, |f| f.role = Some(role));
        let name = words::capital(words::role(role));
        item(name, run).checked(on == Some(role)).into()
    }));
    out
}

pub fn filters(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let page = &s.screens.time;
    let f = &page.filters;
    let own = page.order.is_some();
    type Of = fn(&App) -> Vec<Item>;
    let chip = |key: &'static str, name: &'static str, label: String, of: Of, off: bool| {
        let open = s.menu.as_ref().is_some_and(|m| m.is_at(key));
        let press = move |s: &mut App| s.menu = Some(Menu::under(key, name, of));
        let chip = kit::chip(t, key, label, open, press);
        if off { chip.opacity(0.5).inert() } else { chip }
    };
    let bot = f.bot.as_ref().map(|id| {
        let bot = s.bots.iter().find(|b| b.id == *id);
        bot.map_or("A bot".to_string(), |b| b.title.clone())
    });
    let work = page.order.as_deref().map(|id| {
        let order = page.names.order(id);
        order.map_or("This work".to_string(), |(title, _)| title.into())
    });
    let role = f.role.map(|r| words::capital(words::role(r)));
    let range = if own {
        "Start to finish"
    } else {
        f.range.label()
    };
    let all = |label: Option<String>, all: &str| label.unwrap_or_else(|| all.into());
    let (kind, label) = match f.compare && !own {
        true => (Kind::Secondary, "Comparing with the period before"),
        false => (Kind::Ghost, "Compare with the period before"),
    };
    let compared = button(cx, "time.compare", label, kind, |s: &mut App| compare(s));
    let compared = compared.disabled(own).build().checked(f.compare && !own);
    let (since, until) = f.period(page.now);
    let period = format!("{} to {}", stamp(since), until.map_or("now".into(), stamp));
    let period = (!own).then(|| {
        text(period)
            .font(theme::xs().features("'tnum' 1"))
            .color(t.quiet)
            .nowrap()
    });
    let bar = row()
        .role("toolbar")
        .label("Filters")
        .w_full()
        .flex_wrap()
        .items_center()
        .gap(8.0)
        .py(8.0)
        .px(16.0)
        .child(chip("time.range", "Range", range.into(), ranges, own))
        .child(chip("time.bot", "Bot", all(bot, "All bots"), bots, own))
        .child(chip(
            "time.work",
            "Work",
            all(work, "All work"),
            self::work,
            false,
        ))
        // One picked before the last machine went still shows, to be cleared.
        .children((f.machine.is_some() || !none_own(s)).then(|| {
            let on = f.of_machine(page.order.as_deref());
            let picked = f.machine.as_deref().filter(|_| on).map(machine);
            chip(
                "time.machine",
                "Machine",
                all(picked, "All machines"),
                machines,
                !on,
            )
        }))
        .child(chip(
            "time.role",
            "Role",
            all(role, "All roles"),
            roles,
            false,
        ))
        .child(compared)
        .child(el().grow(1.0))
        .children(period);
    col()
        .w_full()
        .child(bar)
        .child(el().w_full().h(1.0).fill(t.hairline))
}

/// The ways to look on the left, and how the reading goes on the right: one row, so nothing under it moves.
pub fn tabs(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let page = &s.screens.time;
    let found = page.found().and_then(|f| f.data.as_ref()).map(|f| f.findings.len());
    let one = |tab: Tab, name: &str, count: Option<usize>| {
        let open = page.tab == tab;
        let ink = if open { t.text } else { t.quiet };
        let font = if open {
            theme::md().strong()
        } else {
            theme::md()
        };
        let says = count.map_or(name.to_string(), |n| format!("{name}, {n}"));
        let words = row()
            .h(38.0)
            .items_center()
            .gap(8.0)
            .child(
                text(name.to_string())
                    .font(font)
                    .color(ink)
                    .group_color(t.text)
                    .nowrap(),
            )
            .children(count.map(|n| text(n.to_string()).font(theme::md()).color(t.quiet)));
        let under = el().w_full().h(2.0);
        let under = if open { under.fill(t.text) } else { under };
        col()
            .key(format!("time.tab/{name}"))
            .role("tab")
            .label(says)
            .a11y_selected(open)
            .focusable(true)
            .focus_ring(2.0, -2.0, t.focus)
            .cursor(Cursor::Pointer)
            .hover_group()
            .hover_motion(QUICK, QUICK)
            .on_press(move |s: &mut App, _: &mut Tx| turn(s, tab))
            .child(words)
            .child(under)
    };
    let line = one(Tab::Timeline, "Timeline", None);
    let line = match page.order {
        Some(_) => line,
        None => line
            .opacity(0.5)
            .disabled(true)
            .help("Pick one piece of work to see its timeline"),
    };
    let list = row()
        .role("tablist")
        .label("Ways to look at the time")
        .focus_group()
        .gap(16.0)
        .child(line)
        .child(one(Tab::Breakdown, "Breakdown", None))
        .child(one(Tab::Findings, "Insights", found));

    let quiet = |words: &str| {
        text(words.to_string())
            .font(theme::xs())
            .color(t.quiet)
            .nowrap()
    };
    let (error, drawn) = page.status();
    let status = match error {
        Some(_) if away(s) && drawn => Some(vec![
            text(OFFLINE)
                .font(theme::xs())
                .color(t.warning)
                .truncate()
                .min_w(0.0),
        ]),
        Some(e) if drawn => {
            let what = match page.tab {
                Tab::Timeline => "steps",
                Tab::Findings => "insights",
                _ => "figures",
            };
            let words = format!("Showing last {what} · {}", why(e));
            let again = button(
                cx,
                "time.reread",
                "Try again",
                Kind::Ghost,
                |s: &mut App| look(s),
            );
            Some(vec![
                dot(t.danger, 6.0),
                text(words)
                    .font(theme::xs())
                    .color(t.text)
                    .truncate()
                    .min_w(0.0),
                again.build(),
            ])
        }
        None if away(s) && drawn => Some(vec![crate::screens::factory::offline(t)]),
        None if page.waiting && !away(s) => Some(vec![quiet(if drawn {
            "Refreshing…"
        } else {
            "Loading…"
        })]),
        _ => None,
    };
    let status = status.map(|parts| {
        row()
            .role("status")
            .items_center()
            .gap(8.0)
            .min_w(0.0)
            .children(parts)
    });
    row()
        .w_full()
        .h(40.0)
        .px(16.0)
        .gap(12.0)
        .items_center()
        .child(list)
        .child(el().grow(1.0))
        .children(status)
}
