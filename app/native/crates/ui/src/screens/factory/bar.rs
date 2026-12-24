//! What stands over the page: its name, its two tabs, and the one row of filters.

use rune::{Cx, El, Tx, col, el, row, text};

use super::filters::{Filters, Range};
use super::parts::{quiet, xs};
use super::{Dialog, OFFLINE, TABS};
use crate::State as App;
use crate::icons;
use crate::kit::{self, Item, Kind, Menu, button, icon_button, item};
use crate::screens::{Place, Screen};
use crate::screens::time::custom::Custom;
use crate::screens::time::format::stamp;
use crate::theme::{self, Theme, Weight};

/// A page's row at the window's top edge: the way back, its name, a word about it, and what it has at the end.
pub(crate) fn top(
    s: &App,
    cx: &Cx<App>,
    back: Vec<El>,
    title: String,
    about: &str,
    end: Vec<El>,
) -> El {
    let t = theme::of(cx);
    let mut bar = crate::shell::moves(row())
        .w_full()
        .h(48.0)
        .px(12.0)
        .gap(8.0)
        .items_center();
    if s.shell.closed() {
        let left = cx.chrome_insets().leading;
        let show = icon_button(
            cx,
            "sidebar.show",
            &icons::PANEL_LEFT,
            "Show the sidebar",
            32.0,
            |s: &mut App, _: &mut Tx| s.shell.close(false),
        );
        bar = bar.pl(left.max(12.0)).child(show.help("Show the sidebar"));
    }
    // A page's own name keeps its room and the quiet words give way; an order's title may be cut.
    let short = title.chars().count() <= 24;
    let name = text(title)
        .font(theme::body().strong())
        .color(t.text)
        .role("heading")
        .level(1)
        .pl(12.0);
    // Cut to a letter or two they say nothing, so a narrow page goes without.
    let page = cx.window_size().0 - s.shell.room();
    let about = (page >= 680.0).then(|| about.to_string());
    bar.children(back)
        .child(if short {
            name.nowrap()
        } else {
            name.truncate()
        })
        .children(about.map(|words| {
            text(words)
                .font(theme::xs())
                .color(t.quiet)
                .truncate()
                .min_w(0.0)
        }))
        .child(el().grow(1.0))
        .children(end)
}

/// Output and Agent time; none where there is only one of them: in a workspace from before the figures, or an app whose
/// Agent time isn't built.
pub(crate) fn tabs(s: &App, cx: &Cx<App>, on: Screen) -> Option<El> {
    if s.screens.factory.has == Some(false) || !crate::screens::has(&Place::Time(None)) {
        return None;
    }
    let at = |screen| TABS.iter().find(|(s, ..)| *s == screen).map_or("", |t| t.1);
    let turn = |s: &mut App, to: &str, tx: &mut Tx| {
        tx.instant();
        if let Some((to, ..)) = TABS.iter().find(|(_, name)| *name == to) {
            s.turn(*to);
        }
    };
    let names = TABS.map(|(_, name)| (name, name));
    let t = theme::of(cx);
    Some(kit::segmented(
        t,
        "factory.tabs",
        "Factory",
        &names,
        at(on),
        turn,
    ))
}

/// That it isn't connected, beside figures that are still there.
pub(crate) fn offline(t: &Theme) -> El {
    text(OFFLINE)
        .font(theme::xs())
        .color(t.warning)
        .role("status")
        .truncate()
        .min_w(0.0)
}

fn set(s: &mut App, change: impl FnOnce(&mut Filters)) {
    change(&mut s.screens.factory.filters);
    let kept = s.screens.factory.filters.text();
    s.shell.keep(super::KEPT, &kept);
    super::look(s);
}

pub fn compare(s: &mut App) {
    set(s, |f| f.compare = !f.compare);
}

pub fn custom(s: &mut App, span: (i64, Option<i64>), _: &mut Tx) {
    set(s, |f| (f.range, f.custom) = (Range::Custom, Some(span)));
}

fn ranges(s: &App) -> Vec<Item> {
    let on = s.screens.factory.filters.range;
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
            let page = &mut s.screens.factory;
            page.custom = Custom::of(page.filters.custom, page.now);
            page.dialog = Some(Dialog::Range);
        };
        item(label, run).checked(r == on).into()
    };
    Range::ALL.into_iter().map(one).collect()
}

fn bots(s: &App) -> Vec<Item> {
    let on = s.screens.factory.bot.clone();
    let mut bots: Vec<_> = s.bots.iter().collect();
    bots.sort_by_key(|b| (b.title.to_lowercase(), b.id.clone()));
    let all = item("All bots", |s, _| super::of_bot(s, None)).checked(on.is_none());
    let mut out = vec![all.into(), Item::Line];
    out.extend(bots.into_iter().map(|b| {
        let id = b.id.clone();
        let run = move |s: &mut App, _: &mut Tx| super::of_bot(s, Some(id.clone()));
        item(b.title.clone(), run)
            .checked(on.as_ref() == Some(&b.id))
            .into()
    }));
    out
}

fn opens(s: &mut App, key: &'static str, label: &'static str, items: fn(&App) -> Vec<Item>) {
    s.menu = Some(Menu::under(key, label, items));
}

/// The range first, then the bot, then the period before.
pub fn filters(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let page = &s.screens.factory;
    let f = page.filters;
    let open = |key: &str| s.menu.as_ref().is_some_and(|m| m.is_at(key));
    let bot = page
        .bot
        .as_ref()
        .map_or("All bots".into(), |b| super::bot_title(s, b));
    let (since, until) = f.period(page.now);
    let words = format!("{} to {}", stamp(since), until.map_or("now".into(), stamp));
    let (kind, label) = if f.compare {
        (Kind::Secondary, "Comparing with the period before")
    } else {
        (Kind::Ghost, "Compare with the period before")
    };
    let range = kit::chip(
        t,
        "factory.range",
        f.range.label(),
        open("factory.range"),
        |s: &mut App| opens(s, "factory.range", "Range", ranges),
    );
    let bot = kit::chip(t, "factory.bot", bot, open("factory.bot"), |s: &mut App| {
        opens(s, "factory.bot", "Bot", bots)
    });
    let press = |s: &mut App| compare(s);
    let bar = row()
        .role("toolbar")
        .label("Filters")
        .w_full()
        .flex_wrap()
        .items_center()
        .gap(8.0)
        .py(8.0)
        .px(16.0)
        .child(range)
        .child(bot)
        .child(
            button(cx, "factory.compare", label, kind, press)
                .build()
                .checked(f.compare),
        )
        .child(el().grow(1.0))
        .child(quiet(t, words).font(xs()));
    col()
        .w_full()
        .child(bar)
        .child(el().w_full().h(1.0).fill(t.hairline))
}
