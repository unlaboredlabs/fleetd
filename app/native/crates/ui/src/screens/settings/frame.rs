//! The sheet: the sidebar with its search, and the page on show with its title, way back and scrolling. A page brings
//! only its `Leaf`.

use link::model::Conn;
use rune::{
    Current, Cx, El, Key, KeyEvent, Spring, SpringPair, TextStyle, Transition, Tx, col, el, row, text,
    text_input,
};

use super::pages::{self, At, Entry, Hit, PAGES, Page, Section};
use super::parts::{Back, Leaf, leaf, note, tight};
use super::{bot, bot_id, close, open, show};
use crate::State as App;
use crate::face::{self, Look};
use crate::icons::{self, icon};
use crate::theme::{self, QUICK, Theme, Weight, drop, radius, ring};

pub(super) const SHEET: &str = "settings";
const SEARCH: &str = "settings.search";

/// How much room the window leaves: today's two steps down.
#[derive(Clone, Copy)]
struct Room {
    narrow: bool,
    low: bool,
}

pub(super) fn sheet(s: &App, cx: &mut Cx<App>) -> El {
    let t = theme::of(cx);
    let (w, h) = cx.window_size();
    let room = Room {
        narrow: w <= 1024.0,
        low: h <= 770.0,
    };
    let side = if room.narrow { 8.0 } else { 48.0 };
    let foot = if room.narrow || room.low {
        8.0
    } else {
        ((h - 758.0) / 2.0).clamp(8.0, 40.0)
    };
    // A Mac's window buttons stay clear of it.
    let top = if cfg!(target_os = "macos") { 48.0 } else { foot };
    let (wide, high) = ((w - side * 2.0).min(1032.0), (h - top - foot).min(758.0));

    let mine = &s.screens.settings;
    let entry = pages::entry(mine.refused.unwrap_or(mine.page));
    let leaf = match mine.refused {
        Some(_) => refused(s, cx),
        None => (entry.view)(s, cx),
    };
    let index = match pages::row_of(entry.page).at {
        At::Bot => bot_index(s, cx, t, room, entry, leaf.back.as_ref()),
        _ => index(s, cx, t, room, entry, leaf.back.as_ref()),
    };
    let still = cx.is_reduced_motion();
    // Has the keyboard at first, and after a press with the pointer, which takes it from where it was: Tab goes on to
    // the search, and nothing wears a ring. The sheet's first stop, as the first is what gets a lost keyboard. Beside
    // the page and not around it, as every field in a focused element wears its own ring with it.
    let held = el()
        .key("settings.held")
        .absolute(0.0, 0.0)
        .size(1.0, 1.0)
        .focusable(true)
        .focus_ring(0.0, 0.0, rune::Color::TRANSPARENT)
        .autofocus();
    let inside = row()
        .key("settings.inside")
        .w_full()
        .h_full()
        .items_stretch()
        .fill(t.settings_canvas)
        // Not a clip: drawing the whole sheet through one on each turn of the wheel cost a third of a scroll's work.
        .radius(radius::SHEET)
        .child(held)
        .child(index)
        .child(page(s, cx, t, room, entry, leaf));
    let sheet = el()
        .key(SHEET)
        .role("dialog")
        .label("Settings")
        .size(wide, high)
        .radius(radius::SHEET)
        .hit()
        .child(inside)
        .modal(true, |s: &mut App| {
            if s.screens.settings.typed.text.is_empty() {
                close(s);
            } else {
                s.screens.settings.typed.clear();
            }
        });
    let over = el()
        .key("settings.over")
        .absolute(0.0, 0.0)
        .size(w, h)
        .fill(t.settings_scrim)
        .on_press(close);
    // Less motion: whole in one picture. A layer that only doesn't move would leave what is in it to fade in by itself.
    let over = if still {
        over.transition(Transition::none()).mount_whole()
    } else {
        over.transition(theme::fade())
    };
    let at = col().w_full().h_full().pt(top).pb(foot).center();
    crate::kit::covers(over.child(at.child(lift(t, sheet).transition(rise(still)))))
}

/// In place of an admin's page: why it isn't there.
fn refused(s: &App, cx: &Cx<App>) -> Leaf {
    let words = match &s.screens.settings.about {
        Some(_) => "This page is for the workspace's owners and admins. Ask one of them for what you need.",
        None if matches!(s.conn, Conn::Starting | Conn::Connecting { .. } | Conn::Live { .. }) => "Loading…",
        None => "Connect to a workspace to see and change this.",
    };
    leaf().child(note(cx, words).role("status"))
}

fn lift(t: &Theme, el: El) -> El {
    let hex = rune::Color::srgba;
    let (edge, near, far) = if t.dark {
        (0xffff_ff17, 0x0000_0066, 0x0000_00b3)
    } else {
        (0x0f17_201a, 0x0f17_200a, 0x0f17_2040)
    };
    let near = if t.dark {
        drop(1.0, 2.0, 0.0, hex(near))
    } else {
        drop(2.0, 4.0, 0.0, hex(near))
    };
    el.box_shadow(ring(hex(edge)))
        .box_shadow(near)
        .box_shadow(drop(24.0, 64.0, -12.0, hex(far)))
}

/// It rises eight points as it comes, and is gone at once.
fn rise(still: bool) -> Transition {
    if still {
        return Transition::none();
    }
    let mut out = theme::pop(false);
    out.insertion.offset = rune::Vec2::new(0.0, 8.0);
    out.insertion.scale = 0.985;
    out.springs = SpringPair::new(
        Spring::from_response(0.24, 1.0),
        Spring::from_response(0.1, 1.0),
    );
    out
}

/// A row of the sidebar, as the keys walk them.
struct Line {
    key: String,
    el: El,
}

fn index(
    s: &App,
    cx: &Cx<App>,
    t: &'static Theme,
    room: Room,
    now: &'static Entry,
    back: Option<&Back>,
) -> El {
    let title = tight(TextStyle::new(18.0, 400.0).lh(20.0).strong(), -0.03);
    let title = text("Settings").font(title).color(t.text).role("heading");
    let head = row().h(36.0).mb(-6.0).px(10.0).items_center().child(title);
    let mut out = side(room).child(head);

    let typed = &s.screens.settings.typed.text;
    if !typed.trim().is_empty() {
        let found = pages::search(s, typed);
        let lines: Vec<Line> = found.into_iter().map(|hit| result(t, hit)).collect();
        out = out.child(search(s, cx, t, lines.first().map(|l| l.key.clone())));
        if lines.is_empty() {
            let none = text("No setting is called that.");
            let none = none.font(theme::md()).color(t.quiet).wrap();
            let none = none.px(8.0).py(4.0).role("status");
            return out.child(none);
        }
        let group = col().w_full().gap(1.0).role("group").label("Results");
        return out.child(group.children(walked(t, lines, true)));
    }

    let mut lines = Vec::new();
    let mut groups = Vec::new();
    let current = pages::row_of(now.page).page;
    for section in Section::ALL {
        let mine = |e: &&Entry| e.at == At::Index(section) && (e.shows)(s);
        let rows: Vec<&'static Entry> = PAGES.iter().filter(mine).collect();
        if !rows.is_empty() {
            groups.push((section.name(), rows.len()));
        }
        for entry in rows {
            lines.push(item(t, room, entry, entry.page == current, now, back));
        }
    }
    if crate::screens::start::offered(s) {
        lines.push(setup(t, room));
    }
    out = out.child(search(s, cx, t, lines.first().map(|l| l.key.clone())));
    let mut lines = walked(t, lines, true).into_iter();
    for (name, count) in groups {
        let mut style = theme::sm().lh(19.0);
        style.weight = 550.0;
        let words = t.text.alpha(0.56);
        let title = text(name).font(style).color(words).px(10.0).pb(4.0);
        let group = col().w_full().gap(1.0).role("group").label(name);
        out = out.child(group.child(title).children(lines.by_ref().take(count)));
    }
    // At the sidebar's foot, while there is room.
    let foot = lines.next().map(|guide| col().w_full().grow(1.0).shrink_by(0.0).justify_end().child(guide));
    out.children(foot)
}

/// The way back to Get started, until the workspace has its first bot.
fn setup(t: &'static Theme, room: Room) -> Line {
    let name = pages::entry(Page::Setup).name;
    let el = plain(t).min_h(if room.low { 30.0 } else { 33.0 }).label(name);
    Line {
        key: "settings.setup".into(),
        el: el.child(words(t, name, false).grow(1.0)).on_press(|s: &mut App| {
            close(s);
            crate::screens::start::open(s);
        }),
    }
}

/// A bot's own pages, in the other's place.
fn bot_index(
    s: &App,
    cx: &Cx<App>,
    t: &'static Theme,
    room: Room,
    now: &'static Entry,
    back: Option<&Back>,
) -> El {
    let style = tight(TextStyle::new(16.0, 400.0).lh(20.0).strong(), 0.0);
    let all = Line {
        key: "settings.bots".into(),
        el: row()
            .w_full()
            .h(34.0)
            .px(8.0)
            .gap(9.0)
            .items_center()
            .radius(radius::SM)
            .role("button")
            .label("All bots")
            .hover(t.hover)
            .hover_motion(QUICK, QUICK)
            .child(icon(&icons::ARROW_LEFT, 15.0, t.quiet))
            .child(text("All bots").font(theme::md()).color(t.quiet))
            .on_press(|s: &mut App, tx: &mut Tx| {
                show(s, Page::Bots);
                keep_ring(tx, "page.Bots");
            }),
    };
    let mut lines = vec![all];
    let current = pages::row_of(now.page).page;
    let own = PAGES.iter().filter(|e| e.at == At::Bot);
    lines.extend(own.map(|e| item(t, room, e, e.page == current, now, back)));
    let mut lines = walked(t, lines, false).into_iter();
    let out = side(room).children(lines.next());
    let known = bot(s);
    let id = bot_id(s);
    let archived = || crate::screens::bots::title(s, id.as_ref()?);
    let Some(name) = known.map(|b| b.title.clone()).or_else(archived) else {
        return out.children(lines);
    };
    let face = match known {
        Some(bot) => {
            let look = Look::new(&bot.id.to_string(), &bot.color, &bot.shape);
            let own = s.screens.chat.pictures.portrait(bot.picture.as_ref(), 36.0);
            own.unwrap_or_else(|| face::bot(cx, &look, crate::shell::mood(bot), 36.0))
        }
        None => {
            let id = id.map(|id| id.to_string()).unwrap_or_default();
            face::bot(cx, &Look::new(&id, "", ""), face::Mood::default(), 36.0)
        }
    };
    let words = text(name.clone()).font(style).color(t.text).truncate();
    let title = row().w_full().px(8.0).gap(9.0).items_center();
    let title = title.child(face.a11y_hidden()).child(words.min_w(0.0).shrink());
    let group = col().w_full().gap(1.0).role("group").label(name);
    out.child(title).child(group.children(lines))
}

fn side(room: Room) -> El {
    let y = if room.low { (18.0, 18.0) } else { (26.0, 18.0) };
    col()
        .key("settings.index")
        .role("navigation")
        .label("Settings")
        .w(if room.narrow { 202.0 } else { 224.0 })
        .shrink_by(0.0)
        .h_full()
        .gap(if room.low { 14.0 } else { 19.0 })
        .pt(y.0)
        .pb(y.1)
        .pl(if room.narrow { 12.0 } else { 20.0 })
        .pr(8.0)
        .scroll(rune::ScrollSpec::default())
}

fn search(s: &App, _: &Cx<App>, t: &'static Theme, down: Option<String>) -> El {
    let edge = |alpha: f32| t.text.alpha(alpha);
    let glyph = icon(&icons::SEARCH, 14.0, t.quiet).absolute(10.0, 9.5);
    let field = text_input(&s.screens.settings.typed, theme::md())
        .key(SEARCH)
        .label("Search settings")
        .role("searchbox")
        .placeholder("Search settings", t.quiet)
        .single_line()
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .on_edit(|s: &mut App| &mut s.screens.settings.typed)
        .on_submit(|s: &mut App, tx: &mut Tx| {
            let hits = pages::search(s, &s.screens.settings.typed.text);
            if let Some(hit) = hits.first() {
                open(s, *hit, tx);
            }
        })
        .on_input_key(move |s: &mut App, e: &KeyEvent, tx: &mut Tx| match e.key {
            Key::Down if bare(e) => {
                down.iter().for_each(|key| tx.focus(key.clone(), true));
                true
            }
            Key::Escape if !s.screens.settings.typed.text.is_empty() => {
                s.screens.settings.typed.clear();
                true
            }
            _ => false,
        })
        .w_full()
        .h(33.0)
        .pl(32.0)
        .pr(8.0)
        .py(6.5)
        .radius(radius::MD)
        .fill(t.sheet)
        .border(1.0, edge(0.16))
        .box_shadow(drop(1.0, 2.0, 0.0, rune::Color::srgba(0x1013_1809)))
        .hover_border(t.field_border_hover)
        .focus_border(t.field_border_focus)
        .focus_ring(3.0, 0.0, t.field_border_focus.alpha(if t.dark { 0.3 } else { 0.22 }))
        .focus_ring_always();
    el().mx(2.0).mb(2.0).h(33.0).child(field).child(glyph)
}

fn bare(e: &KeyEvent) -> bool {
    !(e.mods.shift || e.mods.alt || e.mods.cmd || e.mods.ctrl)
}

fn plain(t: &Theme) -> El {
    row()
        .w_full()
        .px(10.0)
        .gap(8.0)
        .items_center()
        .radius(radius::SM)
        .role("button")
        .hover_motion(QUICK, QUICK)
        .hover(t.hover)
}

fn words(t: &Theme, words: &'static str, on: bool) -> El {
    let mut style = tight(theme::md(), -0.007);
    style.weight = if on { 550.0 } else { 450.0 };
    let color = if on { t.text } else { t.text.alpha(0.86) };
    text(words).font(style).color(color).truncate().min_w(0.0)
}

fn item(
    t: &'static Theme,
    room: Room,
    entry: &'static Entry,
    on: bool,
    now: &'static Entry,
    back: Option<&Back>,
) -> Line {
    let page = entry.page;
    // The page on show closes the item open on it.
    let back = back.filter(|_| on && now.page == page).cloned();
    let mut row = plain(t)
        .min_h(if room.low { 30.0 } else { 33.0 })
        .label(entry.name)
        .child(words(t, entry.name, on).grow(1.0));
    if on {
        row = row.fill(t.settings_current).hover(t.settings_current).current(Current::Page);
    }
    let el = row.on_press(move |s: &mut App, tx: &mut Tx| {
        if let Some(back) = &back {
            (back.press)(s, tx);
        }
        show(s, page);
    });
    Line {
        key: format!("page.{page:?}"),
        el,
    }
}

fn result(t: &'static Theme, hit: Hit) -> Line {
    let place = hit.place();
    let where_ = place.clone().map(|w| text(w).font(theme::sm()).color(t.quiet).truncate());
    let label = match place {
        Some(place) => format!("{}, {place}", hit.label()),
        None => hit.label().into(),
    };
    let both = col().min_w(0.0).grow(1.0).child(words(t, hit.label(), false));
    let el = plain(t)
        .min_h(30.0)
        .py(4.0)
        .label(label)
        .child(both.children(where_))
        .on_press(move |s: &mut App, tx: &mut Tx| open(s, hit, tx));
    Line {
        key: format!("found.{}", hit.key()),
        el,
    }
}

/// Up and Down walk the rows, Home and End go to their ends; Up from the first is the search again.
fn walked(t: &Theme, lines: Vec<Line>, search: bool) -> Vec<El> {
    let keys: Vec<String> = lines.iter().map(|l| l.key.clone()).collect();
    let last = keys.len().saturating_sub(1);
    let ink = t.focus;
    let line = |(at, line): (usize, Line)| {
        let above = match at {
            0 => search.then(|| SEARCH.into()),
            _ => Some(keys[at - 1].clone()),
        };
        let below = keys.get(at + 1).cloned();
        let (first, end) = (keys[0].clone(), keys[last].clone());
        line.el
            .key(line.key)
            .focusable(true)
            .focus_ring(2.0, -2.0, ink)
            .on_key(move |_: &mut App, e: &KeyEvent, tx: &mut Tx| {
                let to = match e.key {
                    Key::Up => above.clone(),
                    Key::Down => below.clone(),
                    Key::Home => Some(first.clone()),
                    Key::End => Some(end.clone()),
                    _ => return false,
                };
                if !bare(e) {
                    return false;
                }
                if let Some(to) = to {
                    tx.scroll_into_view(to.clone());
                    tx.focus(to, true);
                }
                true
            })
    };
    lines.into_iter().enumerate().map(line).collect()
}

/// The keyboard goes on at `key`, seen only when it was in use.
fn keep_ring(tx: &mut Tx, key: &str) {
    if tx.by_keys() {
        tx.focus_when_shown(key, true);
    }
}

fn page(s: &App, cx: &Cx<App>, t: &'static Theme, room: Room, entry: &'static Entry, leaf: Leaf) -> El {
    let title = leaf.title.unwrap_or_else(|| entry.name.into());
    let (start_side, end_side) = if room.narrow { (24.0, 24.0) } else { (32.0, 54.0) };
    // The scrolling column keeps eight points on both sides for its bar; the title stands over the cards.
    let column = |el: El| col().w_full().px(8.0).items_center().child(el.w_full().max_w(780.0));

    let style = tight(TextStyle::new(26.0, 400.0).lh(32.0).strong(), -0.036);
    let words = text(title.clone()).font(style).color(t.text).truncate();
    let words = words.role("heading").min_w(0.0).shrink();
    let back = leaf.back.map(|b| {
        let press = move |s: &mut App, tx: &mut Tx| {
            (b.press)(s, tx);
            tx.scroll_into_view(b.from.clone());
            tx.focus_when_shown(b.from.clone(), tx.by_keys());
        };
        arrow(cx, &b.to, press)
    });
    let back = back.or_else(|| match entry.at {
        At::Under(over) if (pages::entry(over).shows)(s) => {
            let press = move |s: &mut App, _: &mut Tx| show(s, over);
            Some(arrow(cx, pages::entry(over).name, press))
        }
        _ => None,
    });
    let start = row()
        .key("settings.start")
        .min_w(0.0)
        .shrink()
        .gap(8.0)
        .items_center()
        .children(back.map(|b| b.ml(-8.0)))
        .child(row().min_w(0.0).shrink().gap(12.0).items_center().children(leaf.mark).child(words));
    let head = row().min_h(32.0).gap(16.0).items_center().justify_between();
    let head = head.child(start).children(leaf.aside);
    let head = head.pl(start_side).pr(if room.narrow { 56.0 } else { end_side });
    let (above, below) = if room.low { (20.0, 12.0) } else { (28.0, 20.0) };
    let cross = super::parts::glyph_in(
        cx,
        "settings.close",
        &icons::X,
        t.quiet,
        "Close settings",
        true,
        |s: &mut App| close(s),
    );
    let cross = row()
        .pin(None, Some(if room.low { 22.0 } else { 30.0 }), Some(26.0), None)
        .child(cross.help("Close (Esc)"));

    // Another page, or an item of this one, begins at its top, and stands there in one picture: nothing fades or slides,
    // neither its cards nor the line of its title.
    let name = format!("{:?}.{title}", entry.page);
    let at_once = |el: El, part: &str| {
        el.key(format!("settings.{part}.{name}")).instant_changes().transition(rune::Transition::none())
    };
    let head = at_once(col().w_full().pt(above).pb(below).child(column(head)), "title");
    let cards = col().gap(22.0).pt(10.0).pb(48.0).pl(start_side).pr(end_side).children(leaf.items);
    let list = at_once(col(), "page")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .scroll(rune::ScrollSpec::default())
        .child(column(cards));
    col()
        .grow(1.0)
        .min_w(0.0)
        .h_full()
        .role("region")
        .label(title)
        .child(head)
        .child(list)
        .child(cross)
}

fn arrow(cx: &Cx<App>, to: &str, press: impl Fn(&mut App, &mut Tx) + 'static) -> El {
    let label = format!("Back to {to}");
    super::parts::glyph_button(cx, "settings.back", &icons::ARROW_LEFT, label, true, press)
}
