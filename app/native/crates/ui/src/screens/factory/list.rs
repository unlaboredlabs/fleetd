//! Every merge on show, one row each: the table each chart's numbers can be read from, and what is copied from it.

use link::calls::factory::Merge;
use rune::{Align, Cursor, El, GrowthSpec, Shape, Tx, col, el, memo, row, text};

use super::columns::ink;
use super::model::{self, Key, ROUTES, Sort};
use super::page::Rows;
use super::parts::{Paper, quiet, say, title, turn, xs};
use super::requests::took;
use super::{Listed, slow};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{Button, Kind, Toast};
use crate::screens::time::format::{ms, plural, stamp};
use crate::theme::{self, Weight, radius};

const HEADS: [(Key, &str); 9] = [
    (Key::Date, "Merged"),
    (Key::Change, "Change"),
    (Key::Route, "Route"),
    (Key::Order, "Order"),
    (Key::ToMerged, "Order to merge"),
    (Key::PrOpen, "PR open to merged"),
    (Key::Ci, "CI"),
    (Key::Lines, "Lines"),
    (Key::Touches, "Your acts"),
];
/// Under this a row's numbers go on a line of their own.
const NARROW: f32 = 860.0;
const ROW: f32 = 45.0;
/// Where a row's second line and what it opens begin: after its chevron.
const IN: f32 = 20.0;

/// The width of each column. The numbers keep theirs, the words share the rest.
fn widths(wide: f32) -> [f32; 9] {
    let fixed = [108.0, 136.0, 76.0, 84.0, 72.0, 92.0, 60.0];
    let rest = (wide - fixed.iter().sum::<f32>()).max(0.0);
    let [date, route, merge, open, ci, lines, acts] = fixed;
    [
        date,
        rest * 0.62,
        route,
        rest * 0.38,
        merge,
        open,
        ci,
        lines,
        acts,
    ]
}

pub fn row_key(m: &Merge) -> String {
    let which = match (m.number, &m.sha) {
        (Some(n), _) => n.to_string(),
        (None, Some(sha)) => sha.clone(),
        (None, None) => m.merged_at.0.to_string(),
    };
    format!("list/{}#{which}", m.repo)
}

fn copy(s: &mut App, tx: &mut Tx) {
    let page = &s.screens.factory;
    let Listed::Rows(rows) = &page.listed else {
        return;
    };
    let all = rows.all.iter().map(|i| &rows.from.merges[*i]);
    tx.copy(model::csv(all, &|id| rows.orders.get(id).cloned()));
    let n = rows.all.len() as u32;
    s.toast = Some(Toast::new(format!("{} copied as CSV", plural(n, "row")), "").good());
}

fn sort(s: &mut App, key: Key) {
    let page = &mut s.screens.factory;
    let down = if page.sort.key == key {
        !page.sort.down
    } else {
        key == Key::Date
    };
    page.sort = Sort { key, down };
    page.list();
}

pub fn view(p: &Paper) -> El {
    let t = p.t;
    let picked = p.s.picked.map(|i| &p.page.columns[i]);
    let name = match picked {
        Some(c) => format!("Merges on {}", c.label),
        None => "Every merge".into(),
    };
    let rows: Option<&Rows> = match &p.s.listed {
        Listed::Rows(rows) => Some(rows),
        _ => None,
    };
    let n = rows.map_or(0, |r| r.all.len());
    let total = p.page.total(p.s.picked) as usize;
    let count = rows.map(|_| {
        quiet(
            t,
            if total > n {
                format!("the latest {n} of {total}")
            } else {
                n.to_string()
            },
        )
    });
    let all = p.s.picked.map(|i| {
        let press = move |s: &mut App, tx: &mut Tx| super::pick(s, i, tx);
        Button::new(
            t,
            p.still,
            "factory.list.all",
            "Show all",
            Kind::Ghost,
            press,
        )
        .build()
    });
    let mut csv = Button::new(
        t,
        p.still,
        "factory.list.copy",
        "Copy as table",
        Kind::Ghost,
        copy,
    );
    if n == 0 {
        csv = csv.disabled(true);
    }
    let head = row()
        .w_full()
        .flex_wrap()
        .items_center()
        .gap(8.0)
        .child(title(t, name).nowrap())
        .children(count)
        .children(all)
        .child(el().grow(1.0))
        .child(csv.build());
    let out = col().w_full().gap(8.0).child(head);
    match &p.s.listed {
        Listed::Loading => out.child(say(t, "Loading merges…").color(t.quiet).role("status")),
        Listed::Failed => out.child(
            say(
                t,
                "Couldn’t load the merges of this interval. Select it again to retry.",
            )
            .role("alert"),
        ),
        Listed::Rows(_) => out.child(table(p, n)),
    }
}

fn heads(p: &Paper) -> El {
    let t = p.t;
    let narrow = p.wide < NARROW;
    let w = widths(p.wide);
    let one = |(i, (key, name)): (usize, &(Key, &'static str))| {
        let on = p.s.sort.key == *key;
        let arrow = if p.s.sort.down {
            &icons::ARROW_DOWN
        } else {
            &icons::ARROW_UP
        };
        let key = *key;
        let words = text(*name)
            .font(theme::xs())
            .color(if on { t.text } else { t.quiet })
            .group_color(t.text);
        // A name of two lines ends at the right, like the numbers under it.
        let words = if narrow {
            words.nowrap()
        } else {
            words
                .wrap()
                .max_w(w[i] - if on { 30.0 } else { 16.0 })
                .align(if i > 3 { Align::End } else { Align::Start })
        };
        let button = row()
            .key(format!("factory.sort/{name}"))
            .role("columnheader")
            .label(match (on, p.s.sort.down) {
                (false, _) => format!("Sort by {name}"),
                (true, true) => format!("{name}, most first"),
                (true, false) => format!("{name}, least first"),
            })
            .checked(on)
            .focusable(true)
            .focus_ring(2.0, 0.0, t.focus)
            .radius(radius::XS)
            .cursor(Cursor::Pointer)
            .hover_group()
            .on_press(move |s: &mut App, _: &mut Tx| sort(s, key))
            .items_center()
            .gap(2.0)
            .min_w(0.0)
            .child(words)
            .children(on.then(|| icon(arrow, 12.0, t.text)));
        if narrow {
            return button.px(4.0).py(2.0);
        }
        let cell = row().w(w[i]).px(8.0).py(4.0).child(button);
        if i > 3 { cell.justify_end() } else { cell }
    };
    let line = row()
        .role("row")
        .w_full()
        .border_sides([0.0, 0.0, 1.0, 0.0], t.hairline)
        .children(HEADS.iter().enumerate().map(one));
    if narrow {
        line.flex_wrap().gap(8.0).px(4.0).pb(4.0)
    } else {
        line.items_end()
    }
}

fn table(p: &Paper, n: usize) -> El {
    let (t, still, wide, version) = (p.t, p.still, p.wide, p.s.version);
    let key_of = |s: &App, i: usize| match &s.screens.factory.listed {
        Listed::Rows(rows) => rows
            .all
            .get(i)
            .map_or(String::new(), |at| row_key(&rows.from.merges[*at])),
        _ => String::new(),
    };
    let rows = col()
        .key("factory.list")
        .role("rowgroup")
        .w_full()
        .growth(GrowthSpec::default())
        .virtual_rows(
            n,
            if wide < NARROW { 90.0 } else { ROW },
            move |s: &App, i| key_of(s, i).into(),
            move |s: &App, i| {
                let state = &s.screens.factory;
                let (Some(page), Listed::Rows(rows)) = (&state.page, &state.listed) else {
                    return el();
                };
                let Some(at) = rows.all.get(i) else {
                    return el();
                };
                let m = &rows.from.merges[*at];
                let key = row_key(m);
                let dark = std::ptr::from_ref(t).addr();
                memo(key.clone(), (version, wide.to_bits(), dark), || {
                    let p = Paper {
                        t,
                        still,
                        wide,
                        page,
                        s: state,
                    };
                    one(&p, m, key).w_full()
                })
            },
        )
        .virtual_rows_version((version, wide.to_bits()))
        .virtual_overscan(1.0, 0.5);
    col().role("table").w_full().child(heads(p)).child(rows)
}

fn one(p: &Paper, m: &Merge, key: String) -> El {
    let t = p.t;
    let narrow = p.wide < NARROW;
    let w = widths(p.wide);
    let style = || xs().lh(20.0);
    let open = p.s.open.contains(&key);
    let change = model::change(m, &p.page.data.coverage.repos);
    let id = key.clone();
    let name = row()
        .key(format!("{key}/name"))
        .role("button")
        .label(format!("{change}: its times"))
        .expanded(open)
        .focusable(true)
        .focus_ring(2.0, 0.0, t.focus)
        .radius(radius::XS)
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut App, _: &mut Tx| s.screens.factory.toggle(&id))
        .min_w(0.0)
        .items_center()
        .gap(IN - 12.0)
        .child(turn(t, open))
        .child(
            text(change)
                .font(style().medium())
                .color(t.text)
                .truncate()
                .min_w(0.0),
        );
    let under = m
        .title
        .clone()
        .filter(|t| !t.trim().is_empty())
        .map(|words| {
            text(words.clone())
                .font(theme::xs())
                .color(t.quiet)
                .truncate()
                .min_w(0.0)
                .help_when_truncated(words)
        });
    let route = model::route(&m.route);
    let mark = route.map_or(t.faint, |i| ink(t, i));
    let route = row()
        .items_start()
        .min_w(0.0)
        .gap(6.0)
        .child(
            el().size(10.0, 10.0)
                .shape(Shape::new().rounded_rect([0.0, 0.0, 10.0, 10.0], 2.0, mark))
                .mt(5.0),
        )
        .child(
            text(route.map_or("Merged", |i| ROUTES[i].0))
                .font(style())
                .color(t.text)
                .wrap()
                .max_w(if narrow { p.wide * 0.5 } else { w[2] - 32.0 }),
        );
    let order = match &m.order {
        None => text("No order").font(style()).color(t.quiet).nowrap(),
        Some(id) => {
            let known = match &p.s.listed {
                Listed::Rows(rows) => rows.orders.get(id).cloned(),
                _ => None,
            };
            let label = known.clone().unwrap_or_else(|| "An order".into());
            let said = text(label.clone())
                .font(style())
                .color(t.text)
                .truncate()
                .min_w(0.0)
                .help_when_truncated(label.clone());
            match m.bot.clone() {
                Some(bot) => said
                    .key(format!("{}/order", row_key(m)))
                    .role("link")
                    .label(label)
                    .color(t.link)
                    .focusable(true)
                    .cursor(Cursor::Pointer)
                    .on_press(move |s: &mut App, _: &mut Tx| s.open_chat(bot.clone(), None)),
                None => said,
            }
        }
    };
    let lines = match (m.additions, m.deletions) {
        (None, None) => "—".into(),
        (a, d) => format!("+{} −{}", a.unwrap_or(0), d.unwrap_or(0)),
    };
    let acts = if m.touches == 0 {
        "—".into()
    } else {
        m.touches.to_string()
    };
    let ci = took(m.pipeline.as_ref().and_then(|p| p.wall));
    let number = |words: String| text(words).font(style()).color(t.text).nowrap();
    let date = text(stamp(m.merged_at.0))
        .font(style())
        .color(t.quiet)
        .nowrap();
    let cells = if narrow {
        let mut said = vec![
            format!("Order to merge {}", took(m.to_merged)),
            format!("PR open {}", took(m.pr_open)),
            format!("CI {ci}"),
            lines,
        ];
        if m.touches > 0 {
            said.push(plural(m.touches, "act"));
        }
        said.retain(|words| !words.ends_with('—'));
        col()
            .w_full()
            .px(8.0)
            .py(6.0)
            .child(
                row()
                    .w_full()
                    .gap(8.0)
                    .child(name.grow(1.0).flex_basis(0.0))
                    .child(date),
            )
            .child(
                col()
                    .pl(IN)
                    .children(under)
                    .child(row().w_full().gap(16.0).child(route).child(order))
                    .child(quiet(t, said.join(" · "))),
            )
    } else {
        let cell = |i: usize| row().w(w[i]).px(8.0).py(4.0);
        let right = |i: usize, words: String| cell(i).justify_end().child(number(words));
        row()
            .w_full()
            .items_start()
            .child(cell(0).child(date))
            .child(
                col()
                    .w(w[1])
                    .px(8.0)
                    .py(4.0)
                    .child(name)
                    .children(under.map(|u| row().pl(IN).child(u))),
            )
            .child(cell(2).child(route))
            .child(cell(3).child(order))
            .child(right(4, took(m.to_merged)))
            .child(right(5, took(m.pr_open)))
            .child(match hint(m) {
                Some(hint) => right(6, ci).help(hint),
                None => right(6, ci),
            })
            .child(right(7, lines))
            .child(right(8, acts))
    };
    let from = if narrow { 8.0 + IN } else { w[0] + 8.0 + IN };
    let more = open.then(|| {
        let wide = (p.wide - from - 8.0).max(120.0);
        row()
            .pl(from)
            .child(slow::timings(p, m, wide).w(wide))
            .pb(4.0)
    });
    col()
        .role("row")
        .border_sides([0.0, 0.0, 1.0, 0.0], t.hairline)
        .child(cells)
        .children(more)
}

/// What the CI time is made of.
fn hint(m: &Merge) -> Option<String> {
    let p = m.pipeline.as_ref()?;
    let red = if p.red > 0 {
        format!(", {} red", p.red)
    } else {
        String::new()
    };
    let mut said: Vec<String> = p
        .runner
        .map(|v| format!("{} runner time", ms(v)))
        .into_iter()
        .collect();
    said.push(format!("{}{red}", plural(p.runs, "CI run")));
    said.push(format!(
        "{}, {}",
        plural(p.reviews, "review"),
        plural(p.blocking, "blocking finding")
    ));
    match p.sent_back.conflicts + p.sent_back.red {
        0 => {}
        1 => said.push("sent back once".into()),
        n => said.push(format!("sent back {n} times")),
    }
    Some(said.join(" · "))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_columns_fill_the_page() {
        for wide in [860.0, 936.0, 1280.0] {
            let all = widths(wide);
            assert!((all.iter().sum::<f32>() - wide).abs() < 0.1);
            assert!(all.iter().all(|w| *w >= 60.0), "{all:?}");
        }
    }
}
