//! The list: those that need a look, what merges now, the line behind it, the other open ones, and the merged and closed
//! ones folded. A row opens its pull request in the list's place.

use std::time::Duration;

use link::calls::pulls::{Pull, Row};
use link::model::Conn;
use rune::{
    Cx, El, GrowthSpec, Key, PointerPress, ScrollSpec, Side, Tx, col, el, row, text,
};

use super::model::{self, Item, Moving, Stage};
use super::words::{self, Hint, Tone};
use super::{Held, Look, ahead, more, open, retry};
use crate::State as App;
use crate::glyph::{Glyph, glyph};
use crate::icons::{self, icon};
use crate::kit::{self, Button, Kind, Menu, button, dot, item};
use crate::theme::{self, QUICK, Theme, Weight, radius};

const LIST: &str = "pulls";
/// How long a row is rested on before what it opens is asked for.
const REST: Duration = Duration::from_millis(80);

pub fn view(s: &App, cx: &Cx<App>, look: Look) -> El {
    let t = look.t;
    let p = &s.screens.pulls;
    let live = matches!(s.conn, Conn::Live { .. });
    let page = col().w_full().h_full();
    let held = s.open.as_ref().and_then(|b| p.bots.get(b));
    let Some(held) = held.filter(|h| h.read) else {
        return page.child(if live {
            skeleton(t)
        } else {
            quiet(t, "Pull requests show once you’re connected.")
        });
    };
    if held.failed.is_some() && held.rows.is_empty() {
        let again = button(cx, "pulls.retry", "Retry", Kind::Secondary, retry).into();
        let title = "Couldn’t read the pull requests";
        return page.child(kit::empty(cx, title, "", vec![again]).role("alert"));
    }
    let line = |words: &str| {
        row()
            .items_center()
            .gap(8.0)
            .pt(4.0)
            .px(16.0)
            .child(dot(t.warning, 8.0))
            .child(text(words.to_string()).font(theme::xs()).color(t.text))
    };
    let page = page
        .children((!live).then(|| line("Not live: reconnecting").role("status")))
        .children(host(held, cx))
        .children(held.train_failed.then(|| {
            let again = button(cx, "pulls.train.retry", "Retry", Kind::Quiet, retry);
            line("Couldn’t read what merges now")
                .role("alert")
                .child(again.build())
        }));
    if held.items.is_empty() {
        let older = held.next.is_some().then(|| load_more(held, look));
        return page.child(
            kit::empty(
                cx,
                "No pull requests yet",
                "The pull requests the agents open show here.",
                older.into_iter().collect(),
            )
            .grow(1.0)
            .min_h(0.0),
        );
    }
    page.child(rows(held, look))
}

fn quiet(t: &Theme, words: &str) -> El {
    let words = text(words.to_string()).font(theme::md()).color(t.quiet);
    row().w_full().px(16.0).py(16.0).child(words.wrap())
}

/// The site didn't answer the hub: what the list is missing, why, and another try.
fn host(held: &Held, cx: &Cx<App>) -> Option<El> {
    let t = theme::of(cx);
    let why = held.host_error.as_ref()?;
    let mut names: Vec<_> = held.rows.iter().map(|r| words::host(&r.repo)).collect();
    names.sort_unstable();
    names.dedup();
    let names = if names.is_empty() {
        "GitHub".into()
    } else {
        names.join(" and ")
    };
    let says = words::unanswered(held.rows.iter(), &names);
    let words = col()
        .grow(1.0)
        .min_w(0.0)
        .gap(2.0)
        .child(text(says).font(theme::sm()).color(t.warning).wrap())
        .child(kit::said(t, why, theme::xs(), t.quiet).wrap());
    let again = button(cx, "pulls.host.retry", "Retry", Kind::Quiet, retry);
    Some(
        row()
            .items_center()
            .gap(12.0)
            .py(8.0)
            .px(16.0)
            .border_sides([0.0, 0.0, 1.0, 0.0], t.hairline)
            .role("status")
            .child(words)
            .child(again.build()),
    )
}

/// The outlines of rows while the list is read; nothing shimmers.
fn skeleton(t: &Theme) -> El {
    let bar = |wide: f32, fill| el().w_frac(wide).h(10.0).radius(5.0).fill(fill);
    let one = |wide| {
        let title = bar(wide, t.selected);
        col().gap(8.0).child(title).child(bar(0.44, t.hover))
    };
    col()
        .gap(16.0)
        .px(16.0).py(16.0)
        .busy(true)
        .label("Loading the pull requests")
        .children([0.72, 0.58, 0.8, 0.72].map(one))
}

fn rows(held: &Held, look: Look) -> El {
    let build = move |s: &App, i: usize| {
        let held = s.open.as_ref().and_then(|b| s.screens.pulls.bots.get(b));
        let Some((held, item)) = held.and_then(|h| Some((h, *h.items.get(i)?))) else {
            return el();
        };
        match item {
            Item::Group(label, count) => kit::group(look.t, label, count, None),
            Item::Card(at) => card(s, &held.cards[at], held.cards.len() > 1, look),
            Item::Row(at) => pull(&held.rows[at], look),
            Item::Fold(label, count) => {
                kit::fold(look.t, "pulls.fold", label, count, held.rest, unfold)
            }
            Item::Nothing => kit::note(look.t, "Nothing open."),
            Item::More => load_more(held, look),
        }
    };
    let list = col()
        .key("pulls.rows")
        .w_full()
        .growth(GrowthSpec::default())
        .virtual_rows(held.items.len(), 62.0, |s: &App, i| key(s, i).into(), build)
        .virtual_rows_version((
            held.version,
            look.t.dark,
            look.h24,
            look.now / 60_000,
            look.still,
        ))
        .role("list");
    col()
        .key(LIST)
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .px(8.0)
        .scroll(ScrollSpec::default())
        .role("group")
        .label("Pull requests")
        .child(list)
}

fn key(s: &App, i: usize) -> String {
    let held = s.open.as_ref().and_then(|b| s.screens.pulls.bots.get(b));
    let Some((held, item)) = held.and_then(|h| Some((h, *h.items.get(i)?))) else {
        return String::new();
    };
    match item {
        Item::Group(label, _) => format!("group.{label}"),
        Item::Card(at) => held.cards[at].key(),
        // The list puts this key over the row's own: arrows and a card's Back find a row by it.
        Item::Row(at) => focus_key(&held.rows[at].pull()),
        Item::Fold(..) => "fold".into(),
        Item::Nothing => "nothing".into(),
        Item::More => "more".into(),
    }
}

fn unfold(s: &mut App, tx: &mut Tx) {
    if let Some(held) = super::here(s) {
        held.rest = !held.rest;
        held.fold();
        tx.instant();
    }
}

fn load_more(held: &Held, look: Look) -> El {
    let t = look.t;
    let words = if held.loading {
        "Loading…"
    } else {
        "Load more"
    };
    let load = Button::new(t, look.still, "pulls.more", words, Kind::Quiet, more);
    let failed = held.more_failed.as_ref();
    row()
        .items_center()
        .gap(8.0)
        .py(12.0)
        .px(4.0)
        .child(load.disabled(held.loading).build())
        .children(failed.map(|why| {
            let why = text(why.clone()).font(theme::xs()).color(t.danger);
            why.wrap().min_w(0.0).role("alert")
        }))
}

/// The key that has the focus of a row, in the list or in a card.
fn focus_key(pull: &Pull) -> String {
    format!("pull.{}#{}", pull.repo, pull.number)
}

/// Up and down go from row to row, in a card or not.
fn step(s: &App, from: &Pull, down: bool) -> Option<String> {
    let held = s.screens.pulls.bots.get(s.open.as_ref()?)?;
    let mut all = Vec::new();
    for item in &held.items {
        match item {
            Item::Row(at) => all.push(focus_key(&held.rows[*at].pull())),
            Item::Card(at) => {
                all.extend(held.cards[*at].members.iter().map(|m| focus_key(&m.pull)));
            }
            _ => {}
        }
    }
    let from = focus_key(from);
    let at = all.iter().position(|k| *k == from)?;
    let to = if down { at + 1 } else { at.checked_sub(1)? };
    all.get(to).cloned()
}

/// What every row does: it opens its own, and reads it ahead.
fn opens(el: El, t: &'static Theme, pull: Pull) -> El {
    let (rest, key) = (pull.clone(), pull.clone());
    el.key(focus_key(&pull))
        .role("link")
        .radius(radius::ROW)
        .hover_fill(t.hover)
        .hover_motion(QUICK, QUICK)
        .focusable(true)
        .focus_ring(2.0, -2.0, t.focus)
        .hover_delays(REST, Duration::ZERO)
        .on_hover_change(move |s: &mut App, over, _| {
            if over {
                ahead(s, &rest);
            }
        })
        .on_key(move |s: &mut App, e: &rune::KeyEvent, tx: &mut Tx| {
            let down = match e.key {
                Key::Down => true,
                Key::Up => false,
                _ => return false,
            };
            let Some(to) = step(s, &key, down) else {
                return false;
            };
            tx.scroll_into_view(to.clone());
            tx.focus(to, true);
            true
        })
        .on_press(move |s: &mut App, tx: &mut Tx| open(s, Some(pull.clone()), tx))
}

fn pull(r: &Row, look: Look) -> El {
    let t = look.t;
    let (is_open, meta) = (words::open(r), model::meta(r));
    let color = if is_open { t.text } else { t.quiet };
    let title = text(words::title(r).into_owned())
        .font(theme::md())
        .color(color)
        .wrap()
        .max_lines(2)
        .grow(1.0)
        .min_w(0.0);
    let at = r.merged.unwrap_or(r.updated).0;
    let when = text(words::when(at, look.now, look.h24))
        .font(theme::xs().features("'tnum' 1"))
        .color(t.faint)
        .nowrap()
        .pt(2.0);
    let mut says = Vec::new();
    if r.urgent && is_open {
        says.push(
            text("urgent")
                .font(theme::xs().medium())
                .color(t.text)
                .nowrap(),
        );
    }
    let needs_you = meta
        .review
        .as_ref()
        .is_some_and(|h| h.tone == Tone::NeedsYou);
    if meta.stands.word != "open" && !needs_you {
        let (style, color) = match meta.stands.tone {
            Tone::Failed => (theme::xs().medium(), t.danger),
            Tone::NeedsYou => (theme::xs().medium(), t.warning),
            _ => (theme::xs(), t.quiet),
        };
        says.push(text(meta.stands.word).font(style).color(color).nowrap());
    }
    if let Some(checks) = &meta.checks {
        let all = r.checks.as_ref().and_then(words::checks_word);
        let mark = checks_mark(t, checks, theme::xs(), t.quiet);
        says.push(match all {
            Some(all) => mark.label(all.text),
            None => mark,
        });
    }
    if let Some(h) = &meta.review {
        says.push(hint(t, h));
    }
    let name = words::short_ref(&r.repo, r.number);
    let name = match &r.branch {
        Some(branch) => format!("{name} · {branch}"),
        None => name,
    };
    let help = match &meta.why {
        Some(why) => format!("{why}\n{name}"),
        None => name,
    };
    let el = col()
        .w_full()
        .gap(2.0)
        .px(8.0).py(8.0)
        .child(
            row()
                .items_start()
                .gap(12.0)
                .child(title)
                .child(when),
        )
        .children((!says.is_empty()).then(|| {
            row()
                .flex_wrap()
                .items_center()
                .gaps(2.0, 12.0)
                .children(says)
        }))
        .help(help)
        .help_side(Side::Left);
    let (of, url, branch) = (r.pull(), r.url.clone(), r.branch.clone());
    opens(el, t, r.pull()).on_secondary_press(move |s: &mut App, p: PointerPress, _: &mut Tx| {
        s.menu = Some(menu(p, of.clone(), url.clone(), branch.clone()));
    })
}

fn menu(p: PointerPress, of: Pull, url: String, branch: Option<String>) -> Menu {
    Menu::at(p, "Pull request", move |_| {
        let (here, there, link) = (of.clone(), url.clone(), url.clone());
        let mut items = vec![
            item("Open", move |s, tx| open(s, Some(here.clone()), tx)).into(),
            item(
                format!("Open on {}", words::host(&of.repo)),
                move |_, tx| crate::screens::chat::prose::open(&there, tx),
            )
            .into(),
            kit::Item::Line,
            item("Copy URL", move |_, tx| tx.copy(link.clone())).into(),
        ];
        if let Some(branch) = branch.clone() {
            items.push(item("Copy branch", move |_, tx| tx.copy(branch.clone())).into());
        }
        items
    })
}

pub(super) fn checks_mark(
    t: &'static Theme,
    h: &Hint,
    style: rune::TextStyle,
    plain: rune::Color,
) -> El {
    let color = if h.tone == Tone::Failed {
        t.danger
    } else {
        plain
    };
    row()
        .items_center()
        .gap(4.0)
        .child(check_icon(t, h.tone))
        .child(
            text(h.text.clone())
                .font(style.features("'tnum' 1"))
                .color(color)
                .nowrap(),
        )
}

/// Passed, failed, or running and what didn't run.
pub(super) fn check_icon(t: &Theme, tone: Tone) -> El {
    match tone {
        Tone::Failed => icon(&icons::CIRCLE_X, 13.0, t.danger),
        Tone::Done => icon(&icons::CIRCLE_CHECK, 13.0, t.success),
        _ => icon(&icons::CIRCLE_DASHED, 13.0, t.quiet),
    }
}

/// Quiet words, coloured when they failed or wait for you.
pub(super) fn hint(t: &Theme, h: &Hint) -> El {
    let color = match h.tone {
        Tone::Failed => t.danger,
        Tone::NeedsYou => t.warning,
        _ => t.quiet,
    };
    text(h.text.clone()).font(theme::xs()).color(color).wrap()
}

/// What merges now on one repo's train: its stage and since when, its pull requests, a lone one's checks.
fn card(s: &App, m: &Moving, named: bool, look: Look) -> El {
    let t = look.t;
    let words = |words: String, color| {
        text(words)
            .font(theme::xs().features("'tnum' 1"))
            .color(color)
            .nowrap()
    };
    let stage = row()
        .key(format!("{}.stage", m.key()))
        .items_center()
        .gap(8.0)
        .focusable(true)
        .help(m.line())
        .help_side(Side::Bottom)
        .child(glyph(t, Glyph::Working, &m.key(), 2.0))
        .child(text(m.word()).font(theme::xs().medium()).color(t.text));
    let n = m.members.len();
    let since = format!("since {}", super::words::when(m.since, look.now, look.h24));
    let since = words(since, t.faint);
    // At the panel's narrowest the time goes on a line of its own.
    let top = row()
        .w_full()
        .min_h(20.0)
        .flex_wrap()
        .items_center()
        .gaps(0.0, 12.0)
        .px(8.0)
        .child(stage)
        .children((n > 1).then(|| words(format!("{n} merging together"), t.quiet)))
        .children(named.then(|| {
            words(super::words::name(&m.repo).into(), t.quiet)
                .truncate()
                .min_w(0.0)
        }))
        .child(row().key(format!("{}.since", m.key())).grow(1.0).justify_end().child(since));
    let member = |x: &model::Member| {
        let title = text(x.title.clone())
            .font(theme::md())
            .color(t.text)
            .wrap()
            .max_lines(2);
        let el = col()
            .w_full()
            .px(8.0).py(8.0)
            .child(title)
            .help(super::words::short_ref(&x.pull.repo, x.pull.number))
            .help_side(Side::Left);
        opens(el, t, x.pull.clone())
    };
    let lone = m.members.first().filter(|_| n == 1);
    let one = lone.and_then(|x| s.screens.pulls.kept(&x.pull)?.one.as_deref());
    let band = (m.stage == Stage::Ci).then(|| {
        let band = s.screens.pulls.band.view(t.accent, m.key());
        band.h(2.0).absolute(0.0, 0.0).w_frac(1.0)
    });
    let card = col()
        .w_full()
        .pt(8.0)
        .pb(4.0)
        .radius(radius::ROW)
        .clip_rounded(radius::ROW)
        .fill(t.hover)
        .children(band)
        .child(top)
        .children(m.members.iter().map(member))
        .children(
            one.filter(|o| !o.checks.is_empty())
                .map(|o| checks(t, &o.checks)),
        );
    // Its room is the row's own: a margin of a virtual row isn't counted.
    col().w_full().pt(2.0).child(card)
}

fn checks(t: &'static Theme, all: &[link::calls::pulls::Check]) -> El {
    let (shown, more) = model::checks(all);
    let line = |(c, says): (&link::calls::pulls::Check, Hint)| {
        let mark = match says.tone {
            Tone::Failed => Glyph::Failed,
            Tone::Working => Glyph::Working,
            Tone::Done => Glyph::Done,
            _ => Glyph::Queued,
        };
        let color = if says.tone == Tone::Failed {
            t.danger
        } else {
            t.faint
        };
        row()
            .items_center()
            .gap(8.0)
            .role("listitem")
            .child(glyph(t, mark, &c.name, 2.0))
            .child(
                text(c.name.clone())
                    .font(theme::xs())
                    .color(t.text)
                    .truncate()
                    .help_when_truncated(c.name.clone())
                    .grow(1.0)
                    .min_w(0.0),
            )
            .child(text(says.text).font(theme::xs()).color(color).nowrap())
    };
    let rest = (more > 0).then(|| {
        text(format!("{more} more"))
            .font(theme::xs())
            .color(t.faint)
    });
    col()
        .w_full()
        .gap(4.0)
        .px(8.0)
        .pb(8.0)
        .role("list")
        .label("Checks")
        .children(shown.into_iter().map(line))
        .children(rest)
}
