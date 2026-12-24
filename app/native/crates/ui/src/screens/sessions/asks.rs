//! A screen that waits for a person, as its bot's chat shows it: a card where it asked, and over the message box how
//! many of the bot's screens are live, which opens a strip of them.

use link::calls::screens::{Act, Control, Session, State as Runs};
use link::model::BotId;
use rune::{Align, Cx, El, SurfaceFit, Tx, col, el, row, text};

use super::model::{self, Stands};
use super::wall::{digits, kind_icon, rim, state};
use super::{act, has};
use crate::State as App;
use crate::glyph::{Glyph, glyph};
use crate::icons::{self, icon};
use crate::kit::{self, button};
use crate::screens::cards::frame::{self, WIDTH};
use crate::screens::{Place, Screen};
use crate::theme::{self, QUICK, Weight, radius};

pub(super) const PILL: &str = "screens.live";
/// How high the chat's band of capsules is, and one of them.
const BAND: f32 = 36.0;
const HIGH: f32 = 28.0;
const TILE: f32 = 152.0;
/// The chat's margin at either side.
const SIDE: f32 = 16.0;

/// A screen's card in its bot's chat: before the first message newer than `at`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Asked {
    pub session: String,
    /// When this ask began, in ms.
    pub at: i64,
}

/// What the open chat has shown of its bot's asks: these keep their place while it is open.
#[derive(Default)]
pub(super) struct Held {
    bot: Option<BotId>,
    asks: Vec<Asked>,
    /// The pill's strip is open.
    pub strip: bool,
}

fn asked(x: &Session) -> Asked {
    Asked {
        session: x.id.clone(),
        at: x.asked.as_ref().map_or(x.started, |a| a.at).0,
    }
}

/// It waits for a person, or ended before one came and wasn't asked for again.
fn waits(x: &Session) -> bool {
    match &x.ended_asking {
        Some(over) if x.state != Runs::Live => over.again.is_none(),
        _ => Stands::of(x) == Stands::Asking,
    }
}

/// The bot whose chat is on show.
fn chat(s: &App) -> Option<&BotId> {
    s.open.as_ref().filter(|_| crate::screens::shown(s) == Screen::Chat)
}

/// Holds what asks now; another chat, or this one opened again, begins with nothing held.
pub(super) fn tick(s: &mut App) {
    let bot = chat(s).cloned();
    let me = &mut s.screens.sessions;
    if me.held.bot != bot {
        me.held = Held { bot, ..Held::default() };
    }
    let Some(list) = me.held.bot.as_ref().and_then(|b| me.lists.get(b)) else {
        return;
    };
    for x in list.sessions.iter().filter(|x| waits(x)) {
        let ask = asked(x);
        if !me.held.asks.contains(&ask) {
            me.held.asks.push(ask);
        }
    }
    me.held.strip &= list.sessions.iter().any(capsuled);
}

/// The open bot's screens with a card in its chat, the first to ask first.
pub fn asks(s: &App) -> Vec<Asked> {
    let me = &s.screens.sessions;
    let Some(bot) = &s.open else { return Vec::new() };
    let held = |ask: &Asked| me.held.bot.as_ref() == Some(bot) && me.held.asks.contains(ask);
    let all = me.of(bot).iter().map(|x| (waits(x), asked(x)));
    let mut all: Vec<_> = all.filter(|(waits, ask)| *waits || held(ask)).map(|(_, ask)| ask).collect();
    all.sort_by_key(|a| a.at);
    all
}

/// Whether small pictures show in the chat: in the strip, or on the card of one still live.
pub(super) fn pictures(s: &App) -> bool {
    let me = &s.screens.sessions;
    let Some(bot) = chat(s) else { return false };
    let live = |a: Asked| me.find(bot, &a.session).is_some_and(|x| Stands::of(x).is_live());
    me.held.strip || asks(s).into_iter().any(live)
}

/// A real phone that is lent has a place of its own.
fn capsuled(x: &Session) -> bool {
    Stands::of(x).is_live() && !x.phone
}

fn watch(x: &Session) -> impl Fn(&mut App, &mut Tx) + Clone + 'static {
    let (bot, id) = (x.bot.clone(), x.id.clone());
    move |s, tx| {
        s.screens.sessions.held.strip = false;
        crate::screens::go(s, Place::Live(bot.clone(), id.clone()), tx);
    }
}

/// Takes it, and opens it for the person who did.
fn take(s: &App, cx: &Cx<App>, x: &Session, key: String) -> kit::Button {
    let (take, watch) = (Act::Take(x.id.clone()), watch(x));
    let busy = s.screens.sessions.doing.contains(&take);
    let press = move |s: &mut App, tx: &mut Tx| {
        act(s, take.clone());
        watch(s, tx);
    };
    button(cx, key, "Take over", kit::Kind::Primary, press).busy(busy)
}

/// Its last small picture, or its sort's sign in the place of one.
fn picture(s: &App, cx: &Cx<App>, x: &Session, frame: El) -> El {
    let t = theme::of(cx);
    let kind = model::kind(x);
    match s.screens.sessions.feed.small(&x.id) {
        None => frame.fill(t.hover).center().child(icon(kind_icon(kind), 16.0, t.faint)),
        Some(pixels) if model::is_phone(kind) => frame.fill(t.inset).pixels_fit(&pixels, SurfaceFit::Fit),
        Some(pixels) => frame
            .fill(t.inset)
            .pixels_fit(&pixels, SurfaceFit::Fill)
            .surface_anchor(Align::Center, Align::Start),
    }
}

/// Whose it is: the lead's by the bot's name, an agent's by its sort first, so that a long title is what is cut.
fn title(s: &App, x: &Session) -> String {
    let kind = model::noun(model::kind(x));
    let owner = model::owner(x, &s.screens.sessions.agents);
    if owner.person {
        return format!("Your {kind}");
    }
    if owner.is_lead() {
        return format!("{}’s {kind}", model::bot_title(&s.bots, x));
    }
    let mut first = kind.chars();
    let upper = first.next().map(|c| c.to_ascii_uppercase());
    let kind: String = upper.into_iter().chain(first).collect();
    format!("{kind} · {}", owner.title)
}

/// The card of a screen that asked in the open chat, 520 points wide at most: its picture, why its agent asks, and Take
/// over. It stays as it was while the chat is open, with how it went in the button's place.
pub fn ask(s: &App, session: &str, cx: &mut Cx<App>) -> Option<El> {
    let t = theme::of(cx);
    let x = s.screens.sessions.find(s.open.as_ref()?, session)?;
    let (stands, waits) = (Stands::of(x), waits(x));
    let kind = model::noun(model::kind(x));
    let owner = model::owner(x, &s.screens.sessions.agents);
    let head = frame::head(s, t, cx, |say| {
        say.own(if waits { "needs" } else { "needed" });
        if owner.is_lead() {
            say.own(&format!(" you in its {kind}"));
        } else if owner.agent.is_none() {
            say.own(&format!(" you in the {kind} of an agent"));
        } else {
            say.own(&format!(" you in the {kind} of ")).quote(owner.title);
        }
    });

    let side = if s.shell.closed { 0.0 } else { s.shell.width };
    let wide = cx.window_size().0 - side - crate::screens::panel::width(s, cx) - 2.0 * SIDE;
    let shown = el().w_full().h((wide.min(WIDTH) / 2.6).round());
    let shown = picture(s, cx, x, shown);
    let drawn = s.screens.sessions.feed.small(&x.id).is_some();
    let shown = if waits && stands.is_live() || !drawn { shown } else { shown.grayscale(0.6).opacity(0.72) };
    let title = title(s, x);
    let shown = row()
        .w_full()
        .key(format!("ask.{}.picture", x.id))
        .role("button")
        .label(format!("{} {title}", if stands.is_live() { "Watch" } else { "Open" }))
        .focusable(true)
        .focus_ring(2.0, -2.0, t.focus)
        .cursor(rune::Cursor::Pointer)
        .on_press(watch(x))
        .child(shown);
    let why = x.wants.as_ref().or(x.asked.as_ref().map(|a| &a.reason)).unwrap_or(&x.purpose);
    let words = col().w_full().gap(6.0).pt(14.0).px(16.0).pb(16.0);
    let sheet = frame::paper(t).child(
        col()
            .grow(1.0)
            .min_w(0.0)
            .child(shown)
            .child(el().w_full().h(1.0).fill(t.hairline))
            .child(words.children(frame::said(t, !waits, why, false))),
    );

    let again = Act::AskAgain(x.id.clone());
    let busy = s.screens.sessions.doing.contains(&again);
    let (press, says) = match (stands, &x.ended_asking) {
        (Stands::Asking, _) => (Some(take(s, cx, x, format!("ask.{}.take", x.id))), None),
        (_, Some(over)) if !stands.is_live() => {
            let press = move |s: &mut App, _: &mut Tx| act(s, again.clone());
            let press = button(cx, format!("ask.{}.again", x.id), "Ask again", kit::Kind::Primary, press);
            match over.again {
                None => (Some(press.busy(busy)), Some(model::ended_asking(x))),
                Some(_) => (None, Some("Its agent was asked to open a new one and ask you again".into())),
            }
        }
        (Stands::Yours, _) => (None, Some("You’re in control".into())),
        _ if x.control == Control::HandingBack || stands.is_live() => (None, Some("Handed back".into())),
        _ => (None, Some("Ended".into())),
    };
    let open = (stands == Stands::Yours)
        .then(|| button(cx, format!("ask.{}.open", x.id), "Open", kit::Kind::Quiet, watch(x)).build());
    let foot = row()
        .w_full()
        .min_h(28.0)
        .gap(12.0)
        .items_center()
        .children(press.map(kit::Button::build))
        .children(says.map(|w| {
            let word = text(w).font(theme::md().lh(18.0)).color(t.quiet).wrap().max_lines(2);
            word.role("status").grow(1.0).shrink().min_w(0.0).my(-4.0)
        }))
        .children(open);
    Some(
        col()
            .key(format!("ask.{}", x.id))
            .role("group")
            .label(title)
            .w_full()
            .max_w(WIDTH)
            .py(12.0)
            .gap(8.0)
            .children([head, sheet, foot]),
    )
}

/// How many of the open bot's screens are live, over the message box, with a dot while one asks; nothing while none is.
/// The strip it opens is as wide as the band of capsules it stands in: give that band both.
pub fn live(s: &App, cx: &mut Cx<App>) -> Vec<El> {
    let t = theme::of(cx);
    let me = &s.screens.sessions;
    let Some(bot) = s.open.as_ref().filter(|_| has(s, "browser_sessions")) else {
        return Vec::new();
    };
    let split = model::split(me.of(bot).iter().filter(|x| capsuled(x)));
    let asking = split.asking.len();
    let all: Vec<&Session> = split.asking.into_iter().chain(split.live).collect();
    if all.is_empty() {
        return Vec::new();
    }
    let open = me.held.strip;
    let mut label = format!("{} live screen{}", all.len(), if all.len() == 1 { "" } else { "s" });
    if asking > 0 {
        label += &format!(", {asking} asking for you");
    }
    let edge = if open { t.glass_edge_open } else { t.glass_edge };
    let pill = row()
        .key(PILL)
        .h(HIGH)
        .pl(12.0)
        .pr(16.0)
        .gap(6.0)
        .items_center()
        .radius(radius::PILL)
        .fill(t.raised)
        .border(1.0, edge)
        .hover_fill(frame::tint(t))
        .hover_motion(QUICK, QUICK)
        .role("button")
        .label(label)
        .expanded(open)
        .focusable(true)
        .focus_ring(2.0, -2.0, t.focus)
        .cursor(rune::Cursor::Pointer)
        .on_press(|s: &mut App, _: &mut Tx| s.screens.sessions.held.strip ^= true)
        .child(glyph(t, Glyph::Screen, "", 3.0))
        .child(
            row()
                .gap(3.0)
                .child(text(all.len().to_string()).font(digits(theme::xs())).color(t.text))
                .child(text("live").font(theme::xs()).color(t.quiet)),
        )
        .children((asking > 0).then(|| el().size(6.0, 6.0).ml(2.0).radius(radius::PILL).fill(t.warning)));
    let strip = open.then(|| {
        let tiles: Vec<_> = all.into_iter().map(|x| tile(s, cx, x)).collect();
        let strip = row()
            .key("screens.strip")
            .pin(Some(0.0), None, Some(0.0), Some(BAND + 4.0))
            .role("group")
            .label("Live screens")
            .modal(true, |s: &mut App| s.screens.sessions.held.strip = false)
            .modal_wheel_outside(true)
            .focus_return(PILL)
            .padding(12.0)
            .gap(12.0)
            .items_start()
            .scroll_x()
            .radius(12.0)
            .fill(t.raised)
            .border(1.0, t.glass_edge)
            .children(tiles);
        t.glass_lift(strip).transition(theme::pop(cx.is_reduced_motion())).instant_changes()
    });
    [Some(t.glass_lift(pill)), strip].into_iter().flatten().collect()
}

/// One live screen of the strip: its picture, whose it is, where it stands; asking, why, and Take over.
fn tile(s: &App, cx: &mut Cx<App>, x: &Session) -> El {
    let t = theme::of(cx);
    let asks = Stands::of(x) == Stands::Asking;
    let frame = el()
        .size(TILE, TILE / 1.6)
        .radius(radius::SM);
    let edge = if asks { t.warning.alpha(0.55) } else { t.hairline };
    let rim = rim(radius::SM, edge).group_border(if asks { edge } else { t.border });
    let title = title(s, x);
    let state = if asks {
        row()
            .gap(5.0)
            .items_center()
            .child(icon(&icons::HAND, 12.0, t.warning))
            .child(text("needs you").font(theme::xs().strong()).color(t.warning))
    } else {
        state(t, x)
    };
    let open = col()
        .w_full()
        .gap(2.0)
        .key(format!("strip.{}", x.id))
        .role("button")
        .label(format!("Watch {title}, {}", Stands::of(x).word()))
        .focusable(true)
        .focus_ring(2.0, 2.0, t.focus)
        .radius(radius::XS)
        .hover_group()
        .cursor(rune::Cursor::Pointer)
        .on_press(watch(x))
        .child(picture(s, cx, x, frame).child(rim).mb(4.0))
        .child(text(title.clone()).font(theme::xs().medium()).color(t.text).truncate().help_when_truncated(title))
        .child(state);
    let why = x.wants.clone().filter(|_| asks);
    let why = why.map(|why| text(why).font(theme::xs()).color(t.text).wrap().max_lines(2).w_full());
    let take = asks.then(|| {
        row().child(take(s, cx, x, format!("strip.{}.take", x.id)).icon(&icons::HAND).build())
    });
    col().w(TILE).gap(4.0).child(open).children(why).children(take)
}
