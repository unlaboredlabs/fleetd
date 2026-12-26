//! The one page of a bot whose panel is simple: what it needs from the person, what it works on, what is coming up and
//! what is kept. No agents, no pull requests.

use std::collections::HashSet;

use link::blocks::Block;
use link::calls::agents::{Ask, Order, Waits, What};
use link::calls::approvals::zone::{Zone, civil};
use link::calls::approvals::{About, Item};
use link::calls::automations::{Automation, Kind as Watches};
use link::calls::plan::refs;
use link::calls::screens::{Control, Session, State as Runs};
use link::conn::CallError;
use link::model::{BotId, Conn, Part, Quote};
use rune::{Align, Cx, El, ScrollSpec, TextStyle, Tx, col, el, row, text};

use super::look::Look;
use super::{Tab, frame, page, pins};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::Selects as _;
use crate::kit::{self, Kind, Toast, dot};
use crate::screens::chat::{blocks, bubble, waiting};
use crate::screens::settings::{self, Page};
use crate::screens::{Place, files, go, sessions, stop};
use crate::theme::{self, QUICK, Weight, radius};
use crate::words;

/// A list of the hub's: what was last read stays while it can't be read again.
struct Read<T> {
    list: Option<(BotId, Vec<T>)>,
    /// The workspace couldn't give it. Without a connection it wasn't asked, and will be.
    failed: bool,
}

impl<T> Default for Read<T> {
    fn default() -> Self {
        Read { list: None, failed: false }
    }
}

impl<T> Read<T> {
    fn hear(&mut self, bot: BotId, got: Result<Vec<T>, CallError>) {
        self.failed = got.as_ref().is_err_and(|e| !e.unheard());
        match got {
            Ok(list) => self.list = Some((bot, list)),
            Err(_) => self.list = self.list.take().filter(|(of, _)| *of == bot),
        }
    }

    fn of(&self, bot: &BotId) -> Option<&[T]> {
        self.list.as_ref().filter(|(of, _)| of == bot).map(|(_, list)| &list[..])
    }
}

#[derive(Default)]
pub struct Simple {
    /// The link was told that it is on show.
    pub on: bool,
    /// What is seen in its place, until the person goes back to it.
    pub saved: Option<Tab>,
    asks: Read<Request>,
    orders: Read<(String, String)>,
    coming: Read<Automation>,
    /// The tasks whose words are open.
    open: HashSet<String>,
    /// Questions on their way out, by their message and bubble.
    dismissing: HashSet<(String, u32)>,
    /// Whether the person is an admin was asked for.
    asked: bool,
}

/// What stands between a request and the person besides whom it is for.
enum Gate {
    None,
    Admin,
    /// Its card, which may be answered in the chat meanwhile.
    Card(Box<Item>),
}

/// One thing that the bot needs, as the page has it.
struct Request {
    message: String,
    whom: Option<String>,
    gate: Gate,
    /// The bubble, for a question.
    part: Option<u32>,
    title: String,
    /// The bubble before a card that asks.
    context: String,
    /// The answers that it offers; none: it is answered in the chat.
    options: Vec<String>,
    action: &'static str,
}

fn card(item: &Item, text: &str) -> (String, &'static str) {
    let review = "Review in chat";
    let title = match &item.about {
        About::Purchase(p) => {
            let title = format!("{} · {} {}", p.shop.name, p.total.amount, p.total.currency);
            return (title, "Review purchase");
        }
        About::SignIn { field, .. } => format!("Sign in to {}", field.site),
        About::Secret { field: Some(f), .. } | About::Fill(f) => format!("Provide a private detail for {}", f.site),
        About::Secret { text, .. } => text.clone(),
        About::Command(c) => c.run.reason.clone(),
        _ => bubble::plain(text),
    };
    (if title.trim().is_empty() { "Review a request".into() } else { title }, review)
}

/// The cards first, then the questions, each in the chat's order.
fn requests(waits: Vec<Waits>) -> Vec<Request> {
    let (mut out, mut asks) = (Vec::new(), Vec::new());
    for Waits { message, whom, what } in waits {
        let new = |gate, title: String, action| Request {
            message: message.clone(),
            whom: whom.clone(),
            gate,
            part: None,
            title,
            context: String::new(),
            options: Vec::new(),
            action,
        };
        match what {
            What::Import => out.push(new(Gate::None, "Review a vault import".into(), "Review in chat")),
            What::Memory => out.push(new(Gate::Admin, "Review a new memory".into(), "Review in chat")),
            What::Card { item, text } => {
                let (title, action) = card(&item, &text);
                out.push(new(Gate::Card(item), title, action));
            }
            What::Says(parts) => {
                for (part, title, context, options) in questions(&parts) {
                    asks.push(Request {
                        part: Some(part as u32),
                        context,
                        options,
                        ..new(Gate::None, title, "Reply in chat")
                    });
                }
            }
        }
    }
    out.append(&mut asks);
    out
}

/// Which bubbles ask: the cards that do, else the words.
fn questions(parts: &[(Part, Option<bool>)]) -> Vec<(usize, String, String, Vec<String>)> {
    let is_card = |p: &Part| matches!(p.block, Some(Block::Ask { .. }));
    let cards = parts.iter().any(|(p, _)| is_card(p));
    let mut out = Vec::new();
    for (i, (part, marked)) in parts.iter().enumerate() {
        match &part.block {
            Some(Block::Ask { question, options, answered: None }) if !part.dismissed => {
                let before = i.checked_sub(1).map(|b| &parts[b].0).filter(|p| p.block.is_none());
                let context = before.map(|p| bubble::plain(&p.text)).unwrap_or_default();
                let options = if options.is_empty() {
                    vec!["Approve".into(), "Deny".into()]
                } else {
                    options.clone()
                };
                out.push((i, question.clone(), context, options));
            }
            None if !cards
                && *marked != Some(false)
                && waiting::questions(&part.text, *marked == Some(true)) > 0 =>
            {
                out.push((i, bubble::plain(&part.text), String::new(), Vec::new()));
            }
            _ => {}
        }
    }
    out
}

pub fn waits(s: &mut App, bot: BotId, got: Result<Vec<Waits>, CallError>) {
    let mine = &mut s.screens.panel.simple;
    mine.dismissing.clear();
    mine.asks.hear(bot, got.map(requests));
}

pub fn coming(s: &mut App, bot: BotId, got: Result<Vec<Automation>, CallError>) {
    s.screens.panel.simple.coming.hear(bot, got);
}

/// The bot's orders came, or couldn't.
pub fn orders(s: &mut App, bot: BotId, got: Result<&[Order], CallError>) {
    let mine = &mut s.screens.panel.simple.orders;
    mine.failed = got.as_ref().is_err_and(|e| !e.unheard());
    if let Ok(all) = got {
        let open = all.iter().filter(|o| o.state == "open");
        mine.list = Some((bot, open.map(|o| (o.id.clone(), o.title.clone())).collect()));
    }
}

/// Puts a question away, from the chat's card or from here.
pub fn dismiss(s: &mut App, bot: &BotId, message: &str, part: u32) {
    s.screens.panel.simple.dismissing.insert((message.to_string(), part));
    redraw(s, message);
    s.send(Ask::Dismiss { bot: bot.clone(), message: message.to_string(), part }.into());
}

/// It was asked to go, and the hub hasn't said yet.
pub fn is_going(s: &App, message: &str, part: u32) -> bool {
    s.screens.panel.simple.dismissing.iter().any(|(m, p)| m == message && *p == part)
}

/// The chat keeps what it drew of a message until it is told.
fn redraw(s: &mut App, message: &str) {
    if let Some(m) = s.messages.iter().find(|m| m.id == message) {
        s.screens.chat.redraw(m);
    }
}

pub fn not_dismissed(s: &mut App, why: CallError) {
    for (message, _) in std::mem::take(&mut s.screens.panel.simple.dismissing) {
        redraw(s, &message);
    }
    let more = [Some(why.message), why.fix].into_iter().flatten().collect::<Vec<_>>().join(" ");
    s.toast = Some(Toast::new("Couldn’t dismiss that question", more).bad());
}

/// Whether the bot on show has this page.
pub fn is(s: &App) -> bool {
    let open = s.open.as_ref();
    s.bots.iter().any(|b| b.simple && Some(&b.id) == open)
}

/// Another bot is on show.
pub fn left(s: &mut App) {
    let mine = &mut s.screens.panel.simple;
    mine.saved = None;
    mine.open.clear();
    mine.dismissing.clear();
}

/// Tells the link whether it is on show.
pub fn tick(s: &mut App, on: bool) {
    if s.screens.panel.simple.on != on {
        s.screens.panel.simple.on = on;
        s.send(Ask::Simple(on).into());
    }
    let mine = &mut s.screens.panel.simple;
    let asks = mine.asks.list.as_ref().map_or(&[][..], |(_, list)| list);
    if on && !mine.asked && asks.iter().any(|r| matches!(r.gate, Gate::Admin)) {
        mine.asked = true;
        s.send(link::calls::settings::Ask::About.into());
    }
}

/// What waits for this person, not for somebody else.
fn mine<'a>(s: &'a App, bot: &BotId) -> Vec<&'a Request> {
    let all = s.screens.panel.simple.asks.of(bot).unwrap_or_default();
    let me = &s.me.id;
    let is = |r: &&Request| {
        let whose = me.is_empty() || r.whom.as_ref().is_none_or(|w| w == me);
        whose
            && match &r.gate {
                Gate::None => true,
                Gate::Admin => settings::about(s).admin,
                Gate::Card(item) => s.cards.waits(item),
            }
    };
    all.iter().filter(is).collect()
}

/// The screens on which an agent waits for a person, or that ended while it did.
fn screens<'a>(s: &'a App, bot: &BotId) -> Vec<&'a Session> {
    let asks = |x: &&Session| match x.state {
        Runs::Live => !matches!(x.control, Control::Human | Control::HandingBack) && x.wants.is_some(),
        _ => x.ended_asking.as_ref().is_some_and(|e| e.again.is_none()),
    };
    s.screens.sessions.of(bot).iter().filter(asks).collect()
}

/// What runs by itself next, the soonest first.
fn upcoming(all: &[Automation]) -> Vec<(&Automation, i64)> {
    let next = |a: &Automation| {
        let watches = a.watch.as_ref().is_some_and(|w| w.kind != Watches::CheckIn);
        (!a.paused && a.done.is_none() && !watches).then_some(a.next?.0)
    };
    let mut out: Vec<_> = all.iter().filter_map(|a| Some((a, next(a)?))).collect();
    out.sort_by_key(|(_, at)| *at);
    out
}

fn day(at: i64, now: i64) -> String {
    match words::day(at) - words::day(now) {
        0 => "Today".into(),
        1 => "Tomorrow".into(),
        _ => words::date(at, now),
    }
}

/// Time, day, and (only when `tz` differs from `here`) the schedule's zone, formatted on that zone's clock.
fn when_in_zone(at: i64, now: i64, tz: Option<&str>, here: &str, h24: bool) -> (String, String, Option<String>) {
    let tz = tz.map(str::trim).filter(|z| !z.is_empty() && *z != here);
    if let Some(name) = tz
        && let Some(z) = Zone::named(name)
        && let (Some(off_at), Some(off_now)) = (z.offset(at.div_euclid(1000)), z.offset(now.div_euclid(1000)))
    {
        let wall_at = at.div_euclid(1000) + off_at;
        let wall_now = now.div_euclid(1000) + off_now;
        let day_at = wall_at.div_euclid(86_400);
        let day_now = wall_now.div_euclid(86_400);
        let sec = wall_at.rem_euclid(86_400);
        let (hour, minute) = ((sec / 3600) as u32, ((sec % 3600) / 60) as u32);
        let clock = if h24 {
            format!("{hour:02}:{minute:02}")
        } else {
            let half = if hour < 12 { "AM" } else { "PM" };
            format!("{}:{minute:02} {half}", (hour + 11) % 12 + 1)
        };
        let day = match day_at - day_now {
            0 => "Today".into(),
            1 => "Tomorrow".into(),
            _ => {
                let (y, m, d) = civil(day_at);
                let (ny, _, _) = civil(day_now);
                let month = words::MONTHS[(m - 1) as usize % 12];
                if y == ny {
                    format!("{d} {month}")
                } else {
                    format!("{d} {month} {:02}", y.rem_euclid(100))
                }
            }
        };
        return (clock, day, Some(name.into()));
    }
    (words::clock(at, h24), day(at, now), None)
}

/// The line height of the page's reading text.
const LINE: f32 = 22.2;

fn quiet(look: &Look, words: impl Into<String>) -> El {
    text(words.into()).font(theme::md().lh(20.7)).color(look.t.quiet).align(Align::Start).wrap().max_w_full()
}

fn heading(look: &Look, first: bool, words: &str) -> El {
    text(words.to_string())
        .font(theme::lg().strong().lh(26.6).tracking(-0.36))
        .color(look.t.text)
        .role("heading")
        .mb(8.0)
        // Under the settings' button.
        .mr(if first { 32.0 } else { 0.0 })
}

/// A link with an arrow out of this page.
fn link(look: &Look, key: String, words: &str, press: impl Fn(&mut App, &mut Tx) + 'static) -> El {
    let t = look.t;
    row()
        .key(key)
        .role("link")
        .label(words.to_string())
        .focusable(true)
        .h(28.0)
        .items_center()
        .gap(6.0)
        .radius(radius::XS)
        .focus_ring(2.0, 1.0, t.focus)
        .on_press(press)
        .child(text(words.to_string()).font(theme::md()).color(t.link).nowrap())
        .child(icon(&icons::ARROW_UP_RIGHT, 15.0, t.link))
}

/// An answer: as tall as its words need.
fn choice(look: &Look, key: String, words: &str, off: bool, press: impl Fn(&mut App, &mut Tx) + 'static) -> El {
    let t = look.t;
    let el = row()
        .key(key)
        .role("button")
        .label(words.to_string())
        .focusable(true)
        .center()
        .min_h(34.0)
        .max_w_full()
        .px(10.0)
        .py(7.0)
        .radius(radius::BUBBLE)
        .fill(t.raised)
        .border(1.0, t.text.alpha(0.13))
        .hover_motion(QUICK, QUICK);
    let color = if off { t.faint } else { t.text };
    let el = el.child(text(words.to_string()).font(theme::md().medium()).color(color).wrap().min_w(0.0));
    if off { el.disabled(true) } else { el.hover_fill(t.hover).focus_ring(2.0, 1.0, t.focus).on_press(press) }
}

/// Large words, with the space to the one before.
fn title(look: &Look, words: String) -> El {
    text(words)
        .font(theme::xl().medium().lh(26.4).tracking(-0.5))
        .color(look.t.text)
        .align(Align::Start)
        .wrap()
        .max_w_full()
}

/// `busy`: nothing can be sent now.
fn request(s: &App, look: &Look, bot: &BotId, r: &Request, busy: bool) -> El {
    let t = look.t;
    let named = |words: &str| refs::named(words, |id| super::name(s, id));
    let key = format!("simple.{}.{}", r.message, r.part.unwrap_or(0));
    let mut out = col().key(key.clone()).w_full().items_start().gap(8.0).child(title(look, named(&r.title)));
    if !r.context.is_empty() {
        out = out.child(quiet(look, named(&r.context)));
    }
    if let Some(part) = r.part.filter(|_| !r.options.is_empty()) {
        let going = is_going(s, &r.message, part);
        let off = busy || going;
        let choices = r.options.iter().enumerate().map(|(i, words)| {
            let quote = Quote { id: r.message.clone(), part, text: r.title.clone(), by: None };
            let said = words.clone();
            choice(look, format!("{key}.{i}"), words, off, move |s, tx| {
                blocks::answer(s, &quote.id, &quote, &said, tx);
            })
        });
        let (bot, message) = (bot.clone(), r.message.clone());
        let away = kit::Button::new(t, look.still, format!("{key}.off"), "Dismiss", Kind::Quiet, move |s: &mut App, _: &mut Tx| {
            dismiss(s, &bot, &message, part);
        });
        let away = away.disabled(off).build().h(34.0).radius(radius::BUBBLE);
        return out.child(row().w_full().flex_wrap().gap(8.0).mt(8.0).children(choices).child(away));
    }
    let (bot, message) = (bot.clone(), r.message.clone());
    out.child(link(look, format!("{key}.go"), r.action, move |s, _| {
        s.open_chat(bot.clone(), Some(message.clone()));
    }))
}

fn screen(look: &Look, bot: &BotId, x: &Session) -> El {
    let t = look.t;
    let words = x.wants.clone().unwrap_or("A screen needs your help".into());
    let place = Place::Live(bot.clone(), x.id.clone());
    col()
        .key(format!("simple.{}", x.id))
        .role("button")
        .label(format!("{words}. Open screen"))
        .focusable(true)
        .w_full()
        .items_start()
        .gap(8.0)
        .radius(radius::XS)
        .hover_fill(t.hover)
        .hover_motion(QUICK, QUICK)
        .focus_ring(2.0, 2.0, t.focus)
        .on_press(move |s: &mut App, tx: &mut Tx| go(s, place.clone(), tx))
        .child(title(look, words))
        .child(row().gap(4.0).items_center().child(quiet(look, "Open screen")).child(icon(&icons::ARROW_UP_RIGHT, 15.0, t.quiet)))
}

fn working(look: &Look, id: &str, name: &str, paused: bool) -> El {
    let (glyph, color) = if paused { (&icons::CIRCLE_PAUSE, look.t.quiet) } else { (&icons::CIRCLE_DASHED, look.t.success) };
    row()
        .key(format!("simple.{id}"))
        .role("listitem")
        .label(name.to_string())
        .w_full()
        .gap(12.0)
        .py(8.0)
        .items_start()
        .child(icon(glyph, 17.0, color).mt(3.0))
        .child(body(look, name, theme::body()).grow(1.0).shrink())
}

fn body(look: &Look, words: &str, style: TextStyle) -> El {
    text(words.to_string()).font(style.lh(LINE)).color(look.t.text).align(Align::Start).wrap().min_w(0.0)
}

/// `wide`: the page's measure.
fn task(s: &App, look: &Look, a: &Automation, at: i64, wide: f32, here: &str) -> El {
    let t = look.t;
    let open = s.screens.panel.simple.open.contains(&a.id);
    let first = (wide * 0.34).round();
    let (id, repeats) = (a.id.clone(), a.schedule.as_ref().is_some_and(|w| w.cron.is_some()));
    let (clock, day, zone) = when_in_zone(at, look.now, a.schedule.as_ref().map(|w| w.tz.as_str()), here, look.h24);
    let zoned = zone.as_deref().map_or_else(String::new, |z| format!(" ({z})"));
    let label = format!("{}, {day}, {clock}{zoned}{}", a.name, if repeats { ", repeats" } else { "" });
    let head = row()
        .key(format!("simple.{}", a.id))
        .role("button")
        .label(label)
        .expanded(open)
        .focusable(true)
        .w(wide + 16.0)
        .ml(-8.0)
        .items_start()
        .gap(12.0)
        .px(8.0)
        .py(12.0)
        .radius(radius::ROW)
        .hover_fill(t.hover)
        .hover_motion(QUICK, QUICK)
        .focus_ring(2.0, -2.0, t.focus)
        .on_press(move |s: &mut App, tx: &mut Tx| {
            let open = &mut s.screens.panel.simple.open;
            if !open.remove(&id) {
                open.insert(id.clone());
            }
            tx.animated();
        })
        .child(
            col()
                .w(first)
                .child(text(clock).font(look.figures(theme::md().lh(20.7))).color(t.text).nowrap())
                .children(zone.map(|z| text(z).font(theme::md().lh(20.7)).color(t.quiet).wrap()))
                .child(text(day).font(look.figures(theme::md().lh(20.7))).color(t.quiet).nowrap()),
        )
        .child(
            row()
                .grow(1.0)
                .min_w(0.0)
                .gap(8.0)
                .items_start()
                .child(body(look, &a.name, theme::body().medium()).shrink())
                .children(repeats.then(|| icon(&icons::REPEAT_2, 15.0, t.quiet).mt(3.5))),
        );
    let more = open.then(|| {
        let words = (a.prompt != a.name).then(|| quiet(look, bubble::plain(&a.prompt)).mt(6.0).mb(6.0).selects(t));
        let key = format!("simple.{}.set", a.id);
        let manage = kit::Button::new(t, look.still, key, "Manage schedule", Kind::Link, |s: &mut App, _: &mut Tx| {
            if let Some(bot) = s.open.clone() {
                settings::open_bot(s, bot, Page::Automations);
            }
        });
        col().w_full().pl(first + 12.0).items_start().children(words).child(manage.build().h(28.0)).transition(theme::fade())
    });
    col().w_full().child(head).children(more)
}

fn kept(look: &Look, tab: Tab, words: &str, glyph: &'static rune::Icon) -> El {
    kit::Button::new(look.t, look.still, format!("simple.{tab:?}"), words, Kind::Quiet, move |s: &mut App, tx: &mut Tx| {
        frame::show(s, tab);
        tx.focus("simple.back", false);
        tx.animated();
    })
    .icon(glyph)
    .build()
}

/// The page. `width`: the panel's.
pub fn view(s: &App, cx: &mut Cx<App>, look: Look, width: f32) -> El {
    let Some(bot) = &s.open else { return el() };
    let t = look.t;
    let mine_ = &s.screens.panel.simple;
    let live = matches!(s.conn, Conn::Live { .. });
    let (asks, screens) = (mine(s, bot), screens(s, bot));
    let orders = mine_.orders.of(bot);
    let coming = mine_.coming.of(bot);
    let wide = width - 48.0;
    if s.shell.now.is_none() && coming.is_some_and(|c| !c.is_empty()) {
        // "Tomorrow" is today then.
        cx.wake_at_unix(words::midnight(look.now) - s.screens.panel.ahead);
    }
    let lost = live && sessions::lost(s, bot);
    let mut all: Vec<El> = Vec::new();
    let note = |words: &str| page::note(&look, words).role("alert").mr(32.0);
    if live && (mine_.asks.failed || lost) {
        all.push(note("Some requests couldn’t load. Check the chat."));
    }
    let section = |key: &str| col().key(format!("simple.{key}")).w_full().items_start();
    let mut first = true;
    let stop = stop::of(s, bot);
    let wants = |words: String| {
        row()
            .role("heading")
            .label(words.clone())
            .items_center()
            .gap(8.0)
            .mb(8.0)
            .child(dot(t.warning, 8.0))
            .child(text(words).font(theme::md().strong().lh(20.7)).color(t.warning))
    };
    if let Some(stop) = stop {
        let line = title(&look, stop.line.clone()).mt(4.0);
        let way = stop::way(s, cx, "simple.stopped.open", stop).map(|el| el.h(28.0));
        all.push(section("stopped").role("status").child(wants("Stopped".into())).child(line).children(way));
        first = false;
    }
    let count = asks.len() + screens.len();
    if count > 0 {
        let sending = s.messages.iter().any(|m| m.mine && m.seq == 0 && m.failed.is_none());
        let words = if count > 1 { format!("Needs you ({count})") } else { "Needs you".into() };
        let head = wants(words);
        let asks = asks.into_iter().map(|r| request(s, &look, bot, r, !live || sending));
        let screens = screens.into_iter().map(|x| screen(&look, bot, x));
        let rows = asks.chain(screens).enumerate().map(|(i, el)| el.mt(if i == 0 { 4.0 } else { 24.0 }));
        all.push(section("needs").child(head).children(rows));
        first = false;
    }
    if let Some(orders) = orders.filter(|o| !o.is_empty()) {
        let rows = orders.iter().map(|(id, name)| working(&look, id, name, stop.is_some()));
        let words = if stop.is_some() { "Paused" } else { "In progress" };
        all.push(section("orders").child(heading(&look, first, words)).children(rows));
        first = false;
    }
    let next = upcoming(coming.unwrap_or_default());
    if !next.is_empty() {
        let here = link::outbox::time_zone().unwrap_or_else(|| "UTC".into());
        let rows = next.iter().map(|(a, at)| task(s, &look, a, *at, wide, &here));
        all.push(section("coming").child(heading(&look, first, "Coming up")).children(rows));
        first = false;
    }
    if live && (mine_.orders.failed || mine_.coming.failed) {
        all.push(note("Some tasks couldn’t load."));
    }
    let known = mine_.asks.of(bot).is_some() && orders.is_some() && coming.is_some();
    let fine = !(mine_.asks.failed || mine_.orders.failed || mine_.coming.failed || lost);
    if first && known && (fine || !live) {
        let name = s.bots.iter().find(|b| b.id == *bot).map_or("the bot", |b| &b.title);
        let line = format!(
            "Ask {name} to build a small tool, research something, or check a page every morning. You’ll see it here."
        );
        all.push(section("none").child(heading(&look, first, "Nothing pending")).child(quiet(&look, line)));
        first = false;
    } else if first && !known && !live && s.conn != Conn::Starting {
        all.push(note("What the bot needs and plans shows once you’re connected."));
    }
    let files = files::count(s).unwrap_or(0) > 0;
    let pinned = pins::any(s, bot);
    if files || pinned {
        all.push(
            section("saved")
                .child(heading(&look, first, "Saved"))
                .child(
                    // Their marks under the heading's first letter.
                    row()
                        .flex_wrap()
                        .gap(4.0)
                        .ml(-10.0)
                        .children(files.then(|| kept(&look, Tab::Artifacts, "Files and reports", &icons::FILE_TEXT)))
                        .children(pinned.then(|| kept(&look, Tab::Pinned, "Pinned messages", &icons::PIN))),
                ),
        );
    }
    let page = col()
        .w_full()
        .px(24.0)
        .pt(24.0)
        .pb(40.0)
        .gap(32.0)
        .children(all)
        .child(frame::gear(cx).pin(None, Some(16.0), Some(16.0), None));
    col()
        .key("simple.page")
        .w_full()
        .h_full()
        .busy(live && !known)
        .scroll(ScrollSpec::default())
        .child(page)
}

/// Over what is kept: the way back to the page.
pub fn back(cx: &Cx<App>) -> El {
    let back = kit::button(cx, "simple.back", "Back", Kind::Quiet, |s: &mut App, tx: &mut Tx| {
        frame::escape(s, tx);
    });
    crate::shell::moves(row())
        .w_full()
        .min_h(32.0)
        .items_center()
        .px(8.0)
        .pt(4.0)
        .child(back.icon(&icons::CHEVRON_LEFT).build())
}

#[cfg(test)]
mod tests {
    use super::when_in_zone;

    #[test]
    fn shows_zone_only_when_it_differs_from_here_including_dst() {
        // Winter CET (UTC+1): 2026-12-21T08:00:00Z is 09:00 Europe/Amsterdam.
        let now_winter = 1_797_760_800_000; // 2026-12-20T10:00:00Z
        let at_winter = 1_797_840_000_000; // 2026-12-21T08:00:00Z
        assert_eq!(when_in_zone(at_winter, now_winter, Some("Europe/Amsterdam"), "Europe/Amsterdam", true).2, None);
        assert_eq!(
            when_in_zone(at_winter, now_winter, Some("Europe/Amsterdam"), "UTC", true),
            ("09:00".into(), "Tomorrow".into(), Some("Europe/Amsterdam".into()))
        );
        assert_eq!(
            when_in_zone(at_winter, now_winter, Some("UTC"), "Europe/Amsterdam", true),
            ("08:00".into(), "Tomorrow".into(), Some("UTC".into()))
        );
        // Summer CEST (UTC+2): 2026-07-06T07:00:00Z is 09:00 Europe/Amsterdam.
        let now_summer = 1_783_245_600_000; // 2026-07-05T10:00:00Z
        let at_summer = 1_783_321_200_000; // 2026-07-06T07:00:00Z
        assert_eq!(
            when_in_zone(at_summer, now_summer, Some("Europe/Amsterdam"), "UTC", false),
            ("9:00 AM".into(), "Tomorrow".into(), Some("Europe/Amsterdam".into()))
        );
    }
}
