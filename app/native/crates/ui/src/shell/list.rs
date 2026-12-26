//! The bots: pins on top, then a row each. One box as high as the list, in which every thing has its place and glides to
//! a new one; a drag only changes places, so nothing is measured on the way.

use std::hash::{Hash, Hasher};

use link::model::{Bot, HIDDEN, Section};
use rune::{Color, Cx, El, Key, KeyEvent, PointerPress, Span, Tx, col, el, memo, rich, row, text};

use super::order::{self, BOTS, Dot, Line};
use super::place::{self, Lift, Over, Placed, Thing, What};
use super::section;
use crate::State;
use crate::face::{self, Look, Mood};
use crate::icons::{self, icon};
use crate::kit::{Item, Menu, dot, item, submenu};
use crate::screens::Screen;
use crate::screens::chat::{self, beside};
use crate::theme::{self, TRAVEL, Theme, Weight, radius};
use crate::words;

/// Everything a row is drawn from beside its bot.
struct Drawn<'a> {
    s: &'a State,
    t: &'static Theme,
    now: i64,
    h24: bool,
    stale: bool,
}

/// What the list is drawn from, all of it: nothing else makes it be built again, a word of an answer least of all.
struct Input<'a>(&'a State, [bool; 3], i64);

impl Hash for Input<'_> {
    fn hash<H: Hasher>(&self, h: &mut H) {
        let Input(s, flags, day) = self;
        let shell = &s.shell;
        (&s.bots, &s.sections, &s.open, flags, day).hash(h);
        let open = s
            .open
            .as_ref()
            .and_then(|id| s.bots.iter().find(|b| b.id == *id));
        open.and_then(|b| beside::start(s, b)).hash(h);
        (s.screen == Screen::Chat, shell.width.to_bits()).hash(h);
        (
            shell.by_name,
            shell.compact,
            &shell.folded,
            &shell.held,
            shell.jump,
            s.screens.chat.pictures.portraits(),
        )
            .hash(h);
        if let Some(lift) = &shell.lift {
            (
                lift.by.map(f32::to_bits),
                format!("{:?}{:?}", lift.what, lift.over),
            )
                .hash(h);
        }
    }
}

pub fn view(s: &State, cx: &mut Cx<State>, t: &'static Theme) -> El {
    let now = s.shell.now.unwrap_or_else(|| cx.unix_ms());
    let h24 = cx.uses_24_hour_time();
    let stale = !matches!(
        s.conn,
        link::model::Conn::Live { .. } | link::model::Conn::Starting
    );
    if s.shell.now.is_none() {
        // "9:14 AM" becomes "Yesterday" then.
        cx.wake_at_unix(words::midnight(now));
    }
    let input = Input(s, [t.dark, h24, stale], words::day(now));
    let look = Drawn {
        s,
        t,
        now,
        h24,
        stale,
    };
    memo("bots", &input, || build(&look))
}

fn build(l: &Drawn) -> El {
    let s = l.s;
    let layout = place::layout(s);
    let numbers: Vec<_> = if s.shell.jump {
        order::shown(s)
            .iter()
            .take(9)
            .map(|b| b.id.clone())
            .collect()
    } else {
        Vec::new()
    };
    let number = |b: &Bot| numbers.iter().position(|id| *id == b.id).map(|i| i + 1);
    // A section in the hand takes its rows along.
    let shift = s.shell.lift.as_ref().and_then(|lift| {
        let stands = layout.things.iter().find(|p| is(&lift.what, &p.what))?.at;
        Some([0, 1].map(|i| lift.from[i] + lift.by[i] - stands[i]))
    });
    let things = layout.things.iter().map(|p| {
        let el = match &p.what {
            Thing::Pin(bot) => pin(l, bot, number(bot), p),
            Thing::Line(Line::Bot { bot, .. }) => bot_row(l, bot, number(bot), p),
            Thing::Line(Line::Label {
                id,
                name,
                folded,
                count,
                dot,
            }) => label(l, id, name, *folded, *count, *dot, p),
            Thing::Zone => zone(l),
        };
        let el = el.absolute(p.at[0], p.at[1]).w(p.size[0]).h(p.size[1]);
        let held = s
            .shell
            .lift
            .as_ref()
            .is_some_and(|lift| along(&lift.what, &p.what));
        match shift {
            Some([x, y]) if held => el.motion(rune::Spring::NONE).offset(x, y).raise(),
            _ => el.motion(TRAVEL).offset(0.0, 0.0).offset_motion(TRAVEL),
        }
    });
    let things: Vec<El> = things.collect();
    col()
        .key("bots")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .role("listbox")
        .label("Bots")
        .focus_group()
        .scroll(rune::ScrollSpec::default())
        .on_hover_change(|s: &mut State, over, _| {
            let ids = |s: &State| order::shown(s).iter().map(|b| b.id.clone()).collect();
            s.shell.held = over.then(|| ids(s));
        })
        .child(el().w_full().h(layout.height).shrink().children(things))
}

fn is(what: &What, thing: &Thing) -> bool {
    match (what, thing) {
        (What::Bot(id), Thing::Pin(b) | Thing::Line(Line::Bot { bot: b, .. })) => b.id == *id,
        (What::Section(id), Thing::Line(Line::Label { id: x, .. })) => x == id,
        _ => false,
    }
}

fn along(what: &What, thing: &Thing) -> bool {
    is(what, thing)
        || matches!((what, thing), (What::Section(id), Thing::Line(Line::Bot { section, .. })) if section == id)
}

/// Lets a thing be taken by the hand. Rune gives a draggable's presses to the drag, so one that never travelled runs
/// `press` here; a key press runs it by itself.
fn grab(
    el: El,
    what: What,
    at: [f32; 2],
    press: impl Fn(&mut State, &mut Tx) + Clone + 'static,
) -> El {
    let pressed = press.clone();
    el.on_press(press)
        .on_drag(move |s: &mut State, d, tx| match d.phase {
            rune::Phase::Down => {}
            rune::Phase::Move => {
                if s.shell.lift.is_none() {
                    if d.dx.hypot(d.dy) < 5.0 {
                        return;
                    }
                    s.shell.lift = Some(Lift {
                        what: what.clone(),
                        from: at,
                        by: [0.0, 0.0],
                        over: Over::None,
                    });
                }
                let Some(lift) = &mut s.shell.lift else {
                    return;
                };
                lift.by = [d.dx, d.dy];
                let point = [
                    lift.from[0] + d.start_x + d.dx,
                    lift.from[1] + d.start_y + d.dy,
                ];
                let over = place::over(s, &what, point);
                if let Some(lift) = &mut s.shell.lift
                    && lift.over != over
                {
                    lift.over = over;
                    tx.animated();
                }
            }
            rune::Phase::Up if s.shell.lift.is_none() => {
                let inside = (0.0..d.w).contains(&d.x) && (0.0..d.h).contains(&d.y);
                if inside && !d.cancelled() {
                    pressed(s, tx);
                }
            }
            rune::Phase::Up => {
                if d.cancelled() {
                    s.shell.lift = None;
                } else {
                    place::drop(s);
                }
                s.shell.held = None;
                tx.animated();
            }
        })
}

pub(crate) fn mood(b: &Bot) -> Mood {
    match b {
        _ if b.needs_you || b.merges > 0 => Mood::Needs,
        _ if b.blocked || b.stopped => Mood::Error,
        _ if b.working || b.agents > 0 => Mood::Working,
        _ if b.unread > 0 => Mood::Done,
        _ => Mood::Idle,
    }
}

fn face(l: &Drawn, b: &Bot, size: f32) -> El {
    let own = l.s.screens.chat.pictures.portrait(b.picture.as_ref(), size);
    if let Some(own) = own {
        return own;
    }
    let look = Look::new(&b.id.to_string(), &b.color, &b.shape);
    face::worn(l.t, &look, mood(b), size).a11y_hidden()
}

fn mark(l: &Drawn, d: Dot, size: f32) -> Option<El> {
    match d {
        Dot::None => None,
        Dot::New => Some(dot(l.t.accent, size)),
        Dot::You => Some(dot(l.t.warning, size)),
    }
}

/// Its line, but for the bold words before it. One at work says first where its computer's start stands.
fn line<'a>(s: &State, b: &'a Bot) -> &'a str {
    let works = b.preview_lead.is_empty() && b.preview == link::row::WORKING;
    let start = beside::start(s, b).filter(|_| works);
    start.unwrap_or(&b.preview)
}

/// What a row says to someone who hears it: its mark, its line, its time.
fn said(l: &Drawn, b: &Bot) -> String {
    let mut parts = Vec::new();
    match order::dot(b) {
        Dot::You => parts.push("Needs you".to_string()),
        Dot::New if b.unread == 1 => parts.push("1 new message".into()),
        Dot::New => parts.push(format!("{} new messages", b.unread)),
        Dot::None => {}
    }
    parts.push(
        format!("{} {}", b.preview_lead, line(l.s, b))
            .trim()
            .to_string(),
    );
    if b.at > 0 {
        let of = if l.stale { "as of " } else { "" };
        parts.push(format!("{of}{}", words::short(b.at, l.now, l.h24)));
    }
    parts.retain(|p| !p.is_empty());
    parts.join(", ")
}

/// Letters sit a little closer in a name; not in scripts whose letters join.
fn name(content: &str, style: rune::TextStyle, tracking: f32) -> El {
    let mut style = style;
    if content.chars().all(|c| c < '\u{590}') {
        style.tracking = tracking;
    }
    text(content.to_string()).font(style).truncate().min_w(0.0)
}

fn time(l: &Drawn, b: &Bot, number: Option<usize>) -> Option<El> {
    let t = l.t;
    if let Some(n) = number {
        return Some(
            text(n.to_string())
                .font(theme::xs().strong().features("'tnum' 1"))
                .color(t.accent),
        );
    }
    (b.at > 0).then(|| {
        text(words::short(b.at, l.now, l.h24))
            .font(theme::xs().features("'tnum' 1"))
            .color(t.faint)
    })
}

fn row_line(t: &Theme) -> Color {
    theme::toward(t.quiet, t.faint, 0.4)
}

fn bot_row(l: &Drawn, b: &Bot, number: Option<usize>, p: &Placed) -> El {
    let (s, t) = (l.s, l.t);
    let on = s.screen == Screen::Chat && s.open.as_ref() == Some(&b.id);
    let mark = mark(l, order::dot(b), 8.0);
    let strong = b.unread > 0;
    let lift = s
        .shell
        .lift
        .as_ref()
        .filter(|x| x.what == What::Bot(b.id.clone()));
    // In the hand and over a section: where it goes, said in the time's place.
    let into = lift.and_then(|lift| match &lift.over {
        Over::Section(id) => Some(section_name(&s.sections, id)),
        _ => None,
    });
    let into = into.map(|name| {
        row()
            .items_center()
            .gap(4.0)
            .max_w(p.size[0] / 2.0)
            .child(icon(&icons::ARROW_RIGHT, 12.0, t.quiet))
            .child(
                text(name)
                    .font(theme::xs())
                    .color(t.text)
                    .truncate()
                    .min_w(0.0),
            )
    });
    let end = into.or_else(|| time(l, b, number));
    let base = row()
        .key(format!("row.{}", b.id))
        .role("option")
        .focusable(true)
        .checked(on)
        .label(b.title.clone())
        .description(said(l, b))
        .items_center()
        .fill(if on { t.row_on } else { t.row_on.alpha(0.0) })
        .hover_fill(if on { t.row_on } else { t.row_hover })
        .press(t.row_on)
        .focus_ring(2.0, -2.0, t.focus);
    let el = if s.shell.compact {
        base.gap(8.0)
            .px(8.0)
            .radius(radius::SM)
            .child(face(l, b, 22.0))
            .child(
                name(
                    &b.title,
                    if on || strong {
                        theme::md().strong()
                    } else {
                        theme::md().medium()
                    },
                    -0.1,
                )
                .color(t.text)
                .grow(1.0),
            )
            .children(if number.is_some() { end } else { mark.or(end) })
    } else {
        let title = if strong {
            theme::body().strong()
        } else {
            theme::body().medium()
        };
        let line = if b.preview_lead.is_empty() {
            text(line(s, b).to_string())
        } else {
            let lead = b.preview_lead.len();
            rich(
                format!("{} {}", b.preview_lead, b.preview)
                    .trim_end()
                    .to_string(),
                vec![Span::new(0, lead).weight(500.0)],
            )
        };
        base.gap(10.0)
            .pl(8.0)
            .pr(10.0)
            .radius(radius::ROW)
            .child(face(l, b, 34.0))
            .child(
                col()
                    .grow(1.0)
                    .min_w(0.0)
                    .gap(1.0)
                    .child(
                        row()
                            .items_center()
                            .gap(8.0)
                            .child(
                                name(&b.title, title.lh(20.0), -0.15)
                                    .color(t.text)
                                    .grow(1.0),
                            )
                            .children(end),
                    )
                    .child(
                        row()
                            .items_center()
                            .h(18.0)
                            .gap(8.0)
                            .child(
                                line.font(theme::md().lh(18.0))
                                    .color(row_line(t))
                                    .truncate()
                                    .grow(1.0)
                                    .min_w(0.0),
                            )
                            .children(mark.map(|m| {
                                row().h(18.0).w(18.0).items_center().justify_end().child(m)
                            })),
                    ),
            )
    };
    let el = if lift.is_some() {
        el.fill(t.raised)
            .hover_fill(t.raised)
            .press(t.raised)
            .box_shadow(theme::drop(2.0, 8.0, 0.0, t.shadow))
            .box_shadow(theme::ring(t.hairline))
    } else {
        el
    };
    acts(el, b, p.at)
}

fn pin(l: &Drawn, b: &Bot, number: Option<usize>, p: &Placed) -> El {
    let (s, t) = (l.s, l.t);
    let on = s.screen == Screen::Chat && s.open.as_ref() == Some(&b.id);
    let lift = s
        .shell
        .lift
        .as_ref()
        .filter(|x| x.what == What::Bot(b.id.clone()));
    let before = match number {
        Some(_) => time(l, b, number),
        None => mark(l, order::dot(b), 7.0),
    };
    let mut el = col()
        .key(format!("pin.{}", b.id))
        .role("option")
        .focusable(true)
        .checked(on)
        .label(b.title.clone())
        .description(format!("Pinned. {}", said(l, b)))
        .items_center()
        .gap(4.0)
        .pt(8.0)
        .px(2.0)
        .pb(6.0)
        .radius(radius::ROW)
        .fill(if on { t.row_on } else { t.row_on.alpha(0.0) })
        .hover_fill(if on { t.row_on } else { t.row_hover })
        .press(t.row_on)
        .focus_ring(2.0, -2.0, t.focus)
        .child(face(l, b, 36.0))
        .child(
            row()
                .h(18.0)
                .max_w_full()
                .min_w(0.0)
                .px(4.0)
                .gap(4.0)
                .items_center()
                .justify_center()
                .children(before)
                .child(
                    name(&b.title, theme::xs().strong().lh(18.0), -0.065)
                        .color(t.text)
                        .shrink(),
                ),
        );
    if let Some(lift) = lift {
        el = el
            .fill(t.raised)
            .hover_fill(t.raised)
            .press(t.raised)
            .box_shadow(theme::drop(2.0, 8.0, 0.0, t.shadow))
            .box_shadow(theme::ring(t.hairline))
            .opacity(if lift.over == Over::Unpin { 0.6 } else { 1.0 });
    }
    acts(el, b, p.at)
}

/// Where the first pin goes.
fn zone(l: &Drawn) -> El {
    let t = l.t;
    let would = matches!(&l.s.shell.lift, Some(lift) if matches!(lift.over, Over::Pin(_)));
    row()
        .key("pins.zone")
        .center()
        .gap(8.0)
        .radius(radius::PILL)
        .fill(if would { t.selected } else { t.hover })
        .child(icon(&icons::PIN, 12.0, t.quiet))
        .child(text("Drop here to pin").font(theme::xs()).color(t.quiet))
        .transition(theme::fade())
}

fn section_name(sections: &[Section], id: &str) -> String {
    match id {
        BOTS => "Bots".into(),
        HIDDEN => "Hidden".into(),
        _ => sections
            .iter()
            .find(|x| x.id == id)
            .map_or_else(String::new, |x| x.name.clone()),
    }
}

/// A press opens the chat, a right-click what can be done with the bot.
fn acts(el: El, b: &Bot, at: [f32; 2]) -> El {
    let (id, title) = (b.id.clone(), b.title.clone());
    let open = b.id.clone();
    let el = grab(el, What::Bot(b.id.clone()), at, move |s, tx| {
        tx.instant();
        s.open_chat(open.clone(), None);
    });
    let el = match b.pin {
        Some(_) => el.on_key(moves(b)),
        None => el,
    };
    el.on_secondary_press(move |s: &mut State, p: PointerPress, _| {
        let (id, name) = (id.clone(), title.clone());
        s.menu = Some(Menu::at(p, title.clone(), move |s| bot_menu(s, &id, &name)));
    })
}

/// Alt and an arrow move a pin among the others.
fn moves(b: &Bot) -> impl Fn(&mut State, &KeyEvent, &mut Tx) -> bool + 'static {
    let (id, title) = (b.id.clone(), b.title.clone());
    move |s, e, tx| {
        let line = order::columns(order::pins(s).len()) as isize;
        let by = match e.key {
            Key::Left => -1,
            Key::Right => 1,
            Key::Up => -line,
            Key::Down => line,
            _ => return false,
        };
        if !e.mods.alt || e.mods.cmd || e.mods.ctrl || e.mods.shift {
            return false;
        }
        if !place::step(s, &id, by) {
            let end = if by < 0 { "first" } else { "last" };
            tx.announce(
                format!("{title} is already {end}"),
                rune::LiveRegion::Polite,
            );
        }
        true
    }
}

/// The same menu under the name over its chat.
pub(crate) fn bot_menu_under(key: &str, id: &link::model::BotId, title: &str) -> Menu {
    let (id, name) = (id.clone(), title.to_string());
    Menu::under(key, title, move |s| bot_menu(s, &id, &name))
}

fn bot_menu(s: &State, id: &link::model::BotId, title: &str) -> Vec<Item> {
    let mine = order::section_of(&s.sections, id);
    let pinned = s.bots.iter().any(|b| b.id == *id && b.pin.is_some());
    let mut to: Vec<Item> = Vec::new();
    let own: Vec<_> = s.sections.iter().filter(|x| x.id != HIDDEN).collect();
    for section in &own {
        let (id, to_id) = (id.clone(), section.id.clone());
        to.push(
            item(section.name.clone(), move |s, _| {
                place::join(s, &id, &to_id)
            })
            .checked(section.id == mine)
            .into(),
        );
    }
    if !own.is_empty() {
        let id = id.clone();
        to.push(
            item("No section", move |s, _| place::join(s, &id, BOTS))
                .checked(mine == BOTS)
                .into(),
        );
        to.push(Item::Line);
    }
    let (new_id, new_title) = (id.clone(), title.to_string());
    to.push(
        item("New section…", move |s, _| {
            section::new(s, new_id.clone(), &new_title)
        })
        .into(),
    );
    let (open, pin, hide) = (id.clone(), id.clone(), id.clone());
    let mut out = Vec::new();
    if s.screen != Screen::Chat || s.open.as_ref() != Some(id) {
        out.push(
            item("Open", move |s, tx| {
                tx.instant();
                s.open_chat(open.clone(), None);
            })
            .into(),
        );
    }
    let hidden = mine == HIDDEN;
    if !hidden {
        out.push(
            item(if pinned { "Unpin" } else { "Pin to top" }, move |s, _| {
                if pinned {
                    place::unpin(s, &pin);
                } else {
                    place::pin(s, &pin, usize::MAX);
                }
            })
            .into(),
        );
        out.push(submenu("Move to section", to).into());
    }
    out.push(
        item(if hidden { "Unhide" } else { "Hide" }, move |s, _| {
            place::join(s, &hide, if hidden { BOTS } else { HIDDEN });
        })
        .into(),
    );
    out.extend(crate::screens::newbot::manage::items(s, id));
    if chat::stoppable(s).is_some_and(|b| b.id == *id) {
        out.push(Item::Line);
        out.push(item(format!("Stop {title} and its agents"), |s, _| chat::stop(s)).into());
    }
    out
}

fn label(l: &Drawn, id: &str, title: &str, folded: bool, count: usize, d: Dot, p: &Placed) -> El {
    let (s, t) = (l.s, l.t);
    let own = id != BOTS && id != HIDDEN;
    let key = format!("label.{id}");
    // A bot in the hand would go in here.
    let target = matches!(&s.shell.lift, Some(Lift { over: Over::Section(x), .. }) if x == id);
    let color = if target { t.text } else { row_line(t) };
    let turn = if folded {
        -std::f32::consts::FRAC_PI_2
    } else {
        0.0
    };
    let (fold, tools) = (id.to_string(), id.to_string());
    let press = move |s: &mut State, tx: &mut Tx| {
        s.shell.fold(&fold);
        s.shell.held = None;
        tx.animated();
    };
    let mut el = row()
        .key(key.clone())
        .role("button")
        .focusable(true)
        .expanded(!folded)
        .label(title.to_string())
        .items_center()
        .gap(4.0)
        .pl(8.0)
        .pr(14.0)
        .radius(radius::XS)
        .fill(if target { t.hover } else { t.hover.alpha(0.0) })
        .hover_group()
        .focus_ring(2.0, -2.0, t.focus)
        .child(
            text(title.to_string())
                .font(theme::xs())
                .color(color)
                .group_color(t.text)
                .truncate()
                .min_w(0.0)
                .shrink(),
        )
        .child(
            icon(&icons::CHEVRON_DOWN, 12.0, t.faint)
                .icon_rotation(turn)
                .motion(TRAVEL),
        );
    if folded {
        el = el.child(
            text(count.to_string())
                .font(theme::xs().features("'tnum' 1"))
                .color(t.faint),
        );
        el = el.children(mark(l, d, 8.0).map(|m| {
            row().grow(1.0).justify_end().child(m).description(match d {
                Dot::You => "Needs you",
                _ => "New messages",
            })
        }));
    }
    if own {
        el = el.on_secondary_press(move |s: &mut State, p: PointerPress, _| {
            let id = tools.clone();
            s.menu = Some(Menu::at(p, "Section options", move |s| {
                section::menu(s, &id)
            }));
        });
        return grab(el, What::Section(id.to_string()), p.at, press);
    }
    el.on_press(press)
}
