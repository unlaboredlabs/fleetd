//! A person opens a screen of their own for a bot: which kind, on which computer, what goes in it. It opens with them in
//! control. One that has to start first (an iPhone, a pull request's build going in) is followed here until it is theirs.

use link::calls::pulls;
use link::calls::screens::{Act, Ask, Host, Kind, New, Stage};
use link::conn::CallError;
use link::model::{BotId, Machine};
use rune::{Color, Cursor, Cx, El, Tx, col, el, row, text};

use super::pick::{self, Fix};
use super::{act, has, wall};
use crate::State as App;
use crate::glyph::{Glyph, glyph};
use crate::icons::{self, icon};
use crate::kit::{self, Dialog, Item, Kind as Look, Menu, button, item};
use crate::screens::panel::Tab;
use crate::screens::settings::{self, Page};
use crate::screens::{Place, go};
use crate::theme::{self, QUICK, Theme, Weight, radius};

/// The workspace opens screens for people.
const OPENS: &str = "screen_open";
/// An open this quick needs no words.
const SLOW: f64 = 1.2;
/// How long a screen the answer left out is waited for in the list.
const FOLLOWS: f64 = 15.0;
const BETWEEN: f32 = 16.0;

/// What the dialog is for.
pub enum Asked {
    /// The workspace has no bot yet, which a screen needs.
    NoBot,
    /// New bot is making the first; then this goes on.
    Making,
    Pick(Box<Pick>),
}

pub struct Pick {
    bot: BotId,
    /// Of every bot, from the page of all screens: which one is a choice too.
    any: bool,
    kind: Kind,
    host: Option<String>,
    model: Option<String>,
    system: Option<String>,
    pr: Option<(String, u64)>,
    builds: Option<Result<pulls::List, CallError>>,
    /// The bot whose pull requests were asked for.
    asked: Option<BotId>,
    error: Option<CallError>,
    at: At,
    /// The workspace's computers, when these were last asked what they host.
    machines: Vec<Machine>,
}

#[derive(Default)]
enum At {
    #[default]
    Picking,
    Opening(Box<Opening>),
    /// Started, and in a line until it is the person's.
    Coming {
        wait: String,
        thread: Option<String>,
        pr: Option<u64>,
        on: String,
        title: String,
        before: Vec<String>,
    },
}

struct Opening {
    new: New,
    on: String,
    title: String,
    /// The screens and the waits there were: the one this opens is another.
    before: Option<[Vec<String>; 2]>,
    /// When it was asked for, on the window's clock, and when that was answered.
    since: Option<f64>,
    answered: Option<Option<f64>>,
    slow: bool,
}

pub(super) fn can(s: &App) -> bool {
    has(s, OPENS)
}

/// For the bot whose chat or screen is on show, or for any from the page of all screens.
pub(super) fn open(s: &mut App) {
    let me = &s.screens.sessions;
    let page = super::on_page(s);
    let own = me.open.as_ref().filter(|o| if page { o.at == super::Where::Page } else { o.at == super::Where::Beside }).map(|o| &o.bot);
    let own = own.or(s.open.as_ref().filter(|_| !page)).cloned();
    let bot = own.clone().or_else(|| s.bots.first().map(|b| b.id.clone()));
    let Some(bot) = bot else {
        s.screens.sessions.new = Some(Asked::NoBot);
        return;
    };
    picks(s, bot, own.is_none());
}

fn picks(s: &mut App, bot: BotId, any: bool) {
    s.menu = None;
    s.screens.sessions.new = Some(Asked::Pick(Box::new(Pick {
        bot,
        any,
        kind: Kind::Browser,
        host: None,
        model: None,
        system: None,
        pr: None,
        builds: None,
        asked: None,
        error: None,
        at: At::Picking,
        machines: s.machines.clone(),
    })));
    s.send(Ask::Hosts.into());
    if !settings::admin(s) {
        s.send(Ask::Admins.into());
    }
}

fn mine(s: &mut App) -> Option<&mut Pick> {
    match &mut s.screens.sessions.new {
        Some(Asked::Pick(pick)) => Some(pick),
        _ => None,
    }
}

/// Goes on to a kind, as a press on it does.
pub(super) fn at(s: &mut App, kind: Kind) {
    change(s, |p| p.kind = kind);
}

/// The bot whose list it follows.
pub(super) fn bot(s: &App) -> Option<&BotId> {
    match &s.screens.sessions.new {
        Some(Asked::Pick(pick)) => Some(&pick.bot),
        _ => None,
    }
}

fn change(s: &mut App, change: impl FnOnce(&mut Pick)) {
    if let Some(pick) = mine(s) {
        change(pick);
        pick.error = None;
    }
}

fn close(s: &mut App) {
    // One that failed is said here: its row goes with it.
    let failed = match &s.screens.sessions.new {
        Some(Asked::Pick(pick)) => match &pick.at {
            At::Coming { wait, .. } => stage(s, &pick.bot, wait).filter(|w| w.stage == Some(Stage::Failed)),
            _ => None,
        },
        _ => None,
    };
    let failed = failed.map(|w| w.id.clone());
    s.screens.sessions.new = None;
    if let Some(wait) = failed {
        act(s, Act::GiveUp(wait));
    }
}

fn stage<'a>(s: &'a App, bot: &BotId, wait: &str) -> Option<&'a link::calls::screens::Wait> {
    s.screens.sessions.lists.get(bot)?.waits.iter().find(|w| w.id == wait)
}

pub(super) fn builds(s: &mut App, bot: &BotId, list: Result<pulls::List, CallError>) {
    if let Some(pick) = mine(s).filter(|p| p.bot == *bot) {
        pick.builds = Some(list);
    }
}

/// How an open went. False: the dialog isn't there to say it any more.
pub(super) fn answered(s: &mut App, new: &New, how: &Result<(), CallError>) -> bool {
    let Some(pick) = mine(s) else { return false };
    let At::Opening(opening) = &mut pick.at else {
        return false;
    };
    if opening.new != *new {
        return false;
    }
    match how {
        Ok(()) => opening.answered = Some(None),
        Err(why) => {
            pick.error = Some(why.clone());
            pick.at = At::Picking;
            // It may have filled up meanwhile.
            s.send(Ask::Hosts.into());
        }
    }
    true
}

/// Goes on with what waits: a bot being made, a list to read first, a screen to come. When to look again.
pub(super) fn tick(s: &mut App, now: f64, tx: &mut Tx) -> (bool, Option<f64>) {
    match &s.screens.sessions.new {
        None | Some(Asked::NoBot) => return (false, None),
        Some(Asked::Making) => {
            if crate::screens::newbot::at_work(s) {
                return (false, None);
            }
            s.screens.sessions.new = None;
            if let Some(bot) = s.bots.first().map(|b| b.id.clone()) {
                picks(s, bot, true);
            }
            return (true, None);
        }
        Some(Asked::Pick(_)) => {}
    }
    reads(s);
    let found = match follow(s, now) {
        Next::Wait(again) => return (false, again),
        Next::Draw(again) => return (true, again),
        Next::Show(session) => session,
    };
    let Some(pick) = mine(s) else {
        return (false, None);
    };
    let bot = pick.bot.clone();
    s.screens.sessions.new = None;
    let place = match found {
        Some(session) => Place::Live(bot, session),
        None => Place::Tab(bot, Tab::Agents),
    };
    go(s, place, tx);
    (true, None)
}

/// Asks for what the choices need, once for each.
fn reads(s: &mut App) {
    let all = &s.machines;
    if matches!(&s.screens.sessions.new, Some(Asked::Pick(pick)) if pick.machines != *all) {
        let all = all.clone();
        if let Some(pick) = mine(s) {
            pick.machines = all;
        }
        s.send(Ask::Hosts.into());
    }
    let hosts = s.screens.sessions.hosts.as_ref().and_then(|h| h.as_ref().ok());
    let Some(Asked::Pick(pick)) = &s.screens.sessions.new else {
        return;
    };
    let takes = pick.kind == Kind::Android
        && hosts.is_some_and(|h| !pick::choices(h, &pick.kind, &pick.bot.machine).is_empty());
    if takes && pick.asked.as_ref() != Some(&pick.bot) {
        let bot = pick.bot.clone();
        if let Some(pick) = mine(s) {
            (pick.asked, pick.builds) = (Some(bot.clone()), None);
        }
        s.send(Ask::Builds(bot).into());
    }
}

enum Next {
    Wait(Option<f64>),
    Draw(Option<f64>),
    /// Done: the screen, or the list its wait is in.
    Show(Option<String>),
}

fn follow(s: &mut App, now: f64) -> Next {
    let me = &mut s.screens.sessions;
    let Some(Asked::Pick(pick)) = &mut me.new else {
        return Next::Wait(None);
    };
    let list = me.lists.get(&pick.bot);
    let opening = match &mut pick.at {
        At::Picking => return Next::Wait(None),
        At::Opening(opening) => opening,
        At::Coming { wait, thread, before, .. } => {
            let Some(list) = list.filter(|l| !l.waits.iter().any(|w| w.id == *wait)) else {
                return Next::Wait(None);
            };
            let theirs = match thread {
                Some(thread) => {
                    let mut all = list.sessions.iter();
                    all.find(|x| x.thread == *thread && super::Stands::of(x).is_live())
                }
                None => pick::fresh(&list.sessions, &pick.kind, before),
            };
            return theirs.map_or(Next::Wait(None), |x| Next::Show(Some(x.id.clone())));
        }
    };
    let since = *opening.since.get_or_insert(now);
    // What is there now is read before the press goes out: the one it opens is the one that wasn't.
    let Some(before) = &opening.before else {
        let failed = me.failed.contains_key(&pick.bot);
        if list.is_some() || failed {
            let ids = list.map(|l| {
                let sessions = l.sessions.iter().map(|x| x.id.clone()).collect();
                [sessions, l.waits.iter().map(|w| w.id.clone()).collect()]
            });
            opening.before = Some(ids.unwrap_or_default());
            let new = opening.new.clone();
            act(s, Act::Open(new));
        }
        return Next::Wait(Some(SLOW));
    };
    let Some(answered) = &mut opening.answered else {
        let slow = now - since >= SLOW;
        let turned = slow && !std::mem::replace(&mut opening.slow, slow);
        let again = (!slow).then_some(SLOW - (now - since));
        return if turned { Next::Draw(again) } else { Next::Wait(again) };
    };
    if let Some(list) = list {
        if let Some(x) = pick::fresh(&list.sessions, &pick.kind, &before[0]) {
            return Next::Show(Some(x.id.clone()));
        }
        if let Some(wait) = list.waits.iter().find(|w| !before[1].contains(&w.id)) {
            let past = !matches!(wait.stage, None | Some(Stage::Waiting));
            let pr = opening.new.pr.as_ref().map(|p| p.1);
            if pick.kind != Kind::Ios && (pr.is_none() || !past) {
                return Next::Show(None);
            }
            pick.at = At::Coming {
                wait: wait.id.clone(),
                thread: wait.thread.clone(),
                pr,
                on: std::mem::take(&mut opening.on),
                title: std::mem::take(&mut opening.title),
                before: before[0].clone(),
            };
            return Next::Draw(None);
        }
    }
    let left = FOLLOWS - (now - *answered.get_or_insert(now));
    if left <= 0.0 { Next::Show(None) } else { Next::Wait(Some(left)) }
}

/// Everything the choices come to now.
struct Now<'a> {
    all: Vec<pick::Choice<'a>>,
    on: Option<pick::Choice<'a>>,
    models: Vec<&'a link::calls::screens::SimModel>,
    model: Option<&'a link::calls::screens::SimModel>,
    system: Option<&'a link::calls::screens::SimRuntime>,
}

fn stands<'a>(s: &'a App, pick: &'a Pick) -> Now<'a> {
    let hosts = known(s).unwrap_or_default();
    let all = pick::choices(hosts, &pick.kind, &pick.bot.machine);
    let on = pick::chosen(&all, pick.host.as_deref());
    let models = on.filter(|_| pick.kind == Kind::Ios).map_or(Vec::new(), |c| pick::models(c.host));
    let model = pick::model(&models, pick.model.as_deref());
    let system = model.and_then(|m| pick::system(m, pick.system.as_deref()));
    Now {
        all,
        on,
        models,
        model,
        system,
    }
}

fn known(s: &App) -> Option<&[Host]> {
    s.screens.sessions.hosts.as_ref()?.as_ref().ok().map(Vec::as_slice)
}

fn press(s: &mut App) {
    let Some(Asked::Pick(pick)) = &s.screens.sessions.new else {
        return;
    };
    let now = stands(s, pick);
    let Some(on) = now.on.filter(|_| matches!(pick.at, At::Picking)) else {
        return;
    };
    let new = New {
        bot: pick.bot.clone(),
        machine: on.host.id.clone(),
        kind: pick.kind.clone(),
        sim: now.model.map(|m| (m.id.clone(), now.system.map(|r| r.id.clone()))),
        pr: pick.pr.clone().filter(|_| pick.kind == Kind::Android),
        waits: on.full(),
    };
    let title = match pick.kind {
        Kind::Ios => now.model.map_or("iPhone simulator".into(), |m| m.name.clone()),
        _ => "New screen".into(),
    };
    let opening = Opening {
        new,
        on: on.host.name.clone(),
        title,
        before: None,
        since: None,
        answered: None,
        slow: false,
    };
    change(s, |p| p.at = At::Opening(Box::new(opening)));
}

pub(super) fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
    let pick = match s.screens.sessions.new.as_ref()? {
        Asked::NoBot => return Some(no_bot(cx)),
        Asked::Making => return None,
        Asked::Pick(pick) => pick,
    };
    if let At::Coming { wait, pr, on, title, .. } = &pick.at {
        return Some(coming(cx, stage(s, &pick.bot, wait), *pr, on, title));
    }
    Some(picking(s, cx, pick))
}

fn words(t: &Theme, says: impl Into<String>) -> El {
    text(says.into()).font(theme::sm()).color(t.text).wrap()
}

fn small(says: impl Into<String>, color: Color) -> El {
    text(says.into()).font(theme::xs()).color(color).wrap()
}

/// What went wrong, and what to do about it.
fn wrong(t: &Theme, why: &CallError) -> El {
    col()
        .role("alert")
        .child(text(why.message.clone()).font(theme::sm()).color(t.danger).wrap())
        .children(why.fix.clone().map(|fix| text(fix).font(theme::sm()).color(t.quiet).wrap()))
}

fn no_bot(cx: &mut Cx<App>) -> El {
    let t = theme::of(cx);
    let make = |s: &mut App, tx: &mut Tx| {
        s.screens.sessions.new = Some(Asked::Making);
        go(s, Place::NewBot, tx);
    };
    let says = "A screen opens for a bot, and this workspace has none yet. Make one, then pick its screen.";
    let d = Dialog {
        title: "New screen".into(),
        words: None,
        body: vec![words(t, says)],
        foot: vec![
            button(cx, "screen.cancel", "Cancel", Look::Quiet, |s: &mut App, _: &mut Tx| close(s)).build(),
            button(cx, "screen.bot", "New bot", Look::Primary, make).icon(&icons::PLUS).build().autofocus(),
        ],
        width: 520.0,
    };
    kit::dialog(cx, "screen.new", d, |s: &mut App, _: &mut Tx| close(s))
}

fn coming(
    cx: &mut Cx<App>,
    wait: Option<&link::calls::screens::Wait>,
    pr: Option<u64>,
    on: &str,
    title: &str,
) -> El {
    let t = theme::of(cx);
    let stage = wait.map(|w| w.stage.as_ref().unwrap_or(&Stage::Starting));
    let failed = stage == Some(&Stage::Failed);
    let mark = match stage {
        Some(Stage::Failed) => Glyph::Failed,
        Some(Stage::Waiting) => Glyph::Queued,
        _ => Glyph::Working,
    };
    let says = text(pick::coming(stage, pr, on));
    let says = says.font(theme::sm()).color(if failed { t.danger } else { t.text });
    let line = row()
        .gap(8.0)
        .items_center()
        .role(if failed { "alert" } else { "status" })
        .child(glyph(t, mark, "screen.new", 3.0))
        .child(says.wrap().shrink().min_w(0.0));
    let why = wait.filter(|_| failed).and_then(|w| w.error.clone());
    let why = why.map(|why| text(why).font(theme::sm()).color(t.quiet).wrap());
    let (look, help) = if failed {
        (Look::Primary, "Its row under Screens goes with it.")
    } else {
        (Look::Quiet, "It carries on under Screens until it’s yours.")
    };
    let shut = |s: &mut App, _: &mut Tx| close(s);
    let d = Dialog {
        title: title.into(),
        words: None,
        body: std::iter::once(line).chain(why).collect(),
        foot: vec![button(cx, "screen.close", "Close", look, shut).build().help(help)],
        width: 520.0,
    };
    kit::dialog(cx, "screen.new", d, shut)
}

fn picking(s: &App, cx: &mut Cx<App>, pick: &Pick) -> El {
    let t = theme::of(cx);
    let width = 640f32.min(cx.window_size().0 - 64.0);
    let hosts = known(s);
    let now = stands(s, pick);
    let opening = match &pick.at {
        At::Opening(opening) => Some(opening),
        _ => None,
    };
    let busy = opening.is_some();
    let home = &pick.bot.machine;

    let mut body = col().w_full().gap(BETWEEN).child(kinds(cx, hosts, pick, busy, width - 32.0));
    if pick.any {
        let title = s.bots.iter().find(|b| b.id == pick.bot).map_or("", |b| &b.title);
        let items = |s: &App| {
            let now = self::bot(s);
            let one = |b: &link::model::Bot| {
                let (id, on) = (b.id.clone(), Some(&b.id) == now);
                entry(&b.title, on, move |p| {
                    (p.bot, p.host, p.pr) = (id.clone(), None, None);
                })
            };
            s.bots.iter().map(one).collect()
        };
        body = body.child(field(t, "Bot", select(cx, "screen.for", "Bot", title, !busy, width, items)));
    }
    let machine = match (hosts, &s.screens.sessions.hosts) {
        (Some(hosts), _) if now.all.is_empty() => off(s, cx, hosts, pick),
        (Some(_), _) => {
            let rows = now.all.iter().map(|c| {
                let (id, on) = (c.host.id.clone(), now.on.is_some_and(|o| o.host.id == c.host.id));
                let color = if c.full() && c.host.online { t.warning } else { t.quiet };
                let enabled = c.host.online && !busy;
                let label = c.host.name.clone();
                radio(t, format!("screen.on/{id}"), label, c.says(), color, on, enabled, move |s: &mut App| {
                    change(s, |p| p.host = Some(id.clone()));
                })
            });
            let rows: Vec<_> = rows.collect();
            col().w_full().gap(8.0).role("radiogroup").label("Machine").focus_group().children(rows)
        }
        (None, Some(Err(why))) => {
            let again = |s: &mut App, _: &mut Tx| {
                s.screens.sessions.hosts = None;
                s.send(Ask::Hosts.into());
            };
            row()
                .w_full()
                .gap(12.0)
                .items_center()
                .child(wrong(t, why).grow(1.0).shrink().min_w(0.0))
                .child(button(cx, "screen.again", "Try again", Look::Secondary, again).build())
        }
        _ => text("Reading machines…").font(theme::sm()).color(t.quiet),
    };
    body = body.child(field(t, "Machine", machine));
    if let Some(model) = now.model {
        let models = |s: &App| {
            let Some(Asked::Pick(pick)) = &s.screens.sessions.new else { return Vec::new() };
            let now = stands(s, pick);
            let chosen = now.model.map(|m| m.id.clone());
            let one = |m: &&link::calls::screens::SimModel| {
                let id = m.id.clone();
                entry(&m.name, chosen.as_ref() == Some(&id), move |p| p.model = Some(id.clone()))
            };
            now.models.iter().map(one).collect()
        };
        let systems = |s: &App| {
            let Some(Asked::Pick(pick)) = &s.screens.sessions.new else { return Vec::new() };
            let now = stands(s, pick);
            let chosen = now.system.map(|r| r.id.clone());
            let one = |r: &link::calls::screens::SimRuntime| {
                let id = r.id.clone();
                entry(&r.name, chosen.as_ref() == Some(&id), move |p| p.system = Some(id.clone()))
            };
            now.model.map_or(Vec::new(), |m| m.runtimes.iter().map(one).collect())
        };
        let half = (width - 32.0 - 12.0) / 2.0;
        let system = now.system.map_or("", |r| &r.name);
        let part = |el: El| el.w(half);
        let sim = select(cx, "screen.model", "Model", &model.name, !busy, half, models);
        let os = select(cx, "screen.os", "OS", system, !busy, half, systems);
        body = body.child(
            row()
                .w_full()
                .gap(12.0)
                .child(part(field(t, "Model", sim)))
                .child(part(field(t, "OS", os))),
        );
    }
    let takes = pick.kind == Kind::Android && !now.all.is_empty();
    if takes {
        body = body.child(build(cx, pick, busy, width));
    }
    body = body.children(pick.error.as_ref().map(|why| wrong(t, why)));

    let slow = opening.filter(|o| o.slow).map(|_| {
        let says = text(pick::starting(&pick.kind)).font(theme::sm()).color(t.quiet);
        row().grow(1.0).items_center().role("status").child(says)
    });
    let pr = pick.pr.as_ref().filter(|_| takes);
    let first = pr.map_or(String::new(), |(_, n)| format!("#{n}’s newest CI build goes in first. "));
    let idle = pick::idle(now.on.map(|c| c.host), &pick.kind);
    let help = format!("{first}It ends when you close it or {idle}.");
    let full = now.on.is_some_and(|c| c.full());
    let label = match (busy, full) {
        (true, _) => "Opening…",
        (_, true) => "Wait for a free screen",
        _ => "Open screen",
    };
    let shut = |s: &mut App, _: &mut Tx| close(s);
    let cancel = button(cx, "screen.cancel", "Cancel", Look::Quiet, shut).build();
    let go = button(cx, "screen.go", label, Look::Primary, |s: &mut App, _: &mut Tx| press(s))
        .disabled(busy || now.on.is_none() || known_off(hosts, pick, home))
        .build()
        .help(help);
    let d = Dialog {
        title: "New screen".into(),
        words: None,
        body: vec![body],
        foot: slow.into_iter().chain([cancel, go]).collect(),
        width: 640.0,
    };
    kit::dialog(cx, "screen.new", d, shut)
}

fn known_off(hosts: Option<&[Host]>, pick: &Pick, home: &str) -> bool {
    hosts.is_none_or(|h| pick::choices(h, &pick.kind, home).is_empty())
}

fn field(t: &Theme, label: &str, control: El) -> El {
    col().w_full().min_w(0.0).gap(8.0).child(small(label, t.quiet).a11y_hidden()).child(control)
}

/// One of a menu's choices.
fn entry(label: &str, on: bool, choose: impl Fn(&mut Pick) + 'static) -> Item {
    item(label, move |s: &mut App, _: &mut Tx| change(s, &choose)).checked(on).into()
}

/// The kinds side by side; three in a row where five don't fit.
fn kinds(cx: &Cx<App>, hosts: Option<&[Host]>, pick: &Pick, busy: bool, width: f32) -> El {
    let t = theme::of(cx);
    let columns = if width < 520.0 { 3.0 } else { 5.0 };
    let one = ((width - 8.0 * (columns - 1.0)) / columns).floor();
    let tiles = pick::KINDS.iter().map(|(kind, name, line, mark)| {
        let on = pick.kind == *kind;
        let off = hosts.and_then(|h| pick::why_not(h, kind, &pick.bot.machine));
        let dim = if off.is_some() { 0.55 } else { 1.0 };
        let (says, color) = off.map_or((*line, t.quiet), |why| (why.short, t.warning));
        let ink = if on { t.accent } else { t.quiet };
        let out = col()
            .key(format!("screen.kind/{}", kind.as_str()))
            .role("radio")
            .label(format!("{name}, {says}"))
            .checked(on)
            .focusable(true)
            .focus_ring(2.0, 1.0, t.focus)
            .w(one)
            .padding(12.0)
            .gap(2.0)
            .items_start()
            .radius(radius::CARD)
            .fill(if on { t.accent.alpha(0.08) } else { t.hover.alpha(0.0) })
            .border(1.0, if on { t.accent } else { t.hairline })
            .hover_motion(QUICK, QUICK)
            .child(row().pb(4.0).opacity(dim).child(icon(mark, 18.0, ink)))
            .child(text(*name).font(theme::sm().strong()).color(t.text).opacity(dim))
            .child(small(says, color));
        if busy {
            return out.opacity(0.45).disabled(true);
        }
        let out = if on { out } else { out.hover(t.hover) };
        out.on_press(move |s: &mut App| change(s, |p| p.kind = kind.clone()))
    });
    row()
        .w_full()
        .gap(8.0)
        .flex_wrap()
        .items_stretch()
        .role("radiogroup")
        .label("Kind of screen")
        .focus_group()
        .children(tiles)
}

/// Why this kind can't open, and the one thing to do about it: a button for who runs the workspace, else whom to ask.
fn off(s: &App, cx: &mut Cx<App>, hosts: &[Host], pick: &Pick) -> El {
    let t = theme::of(cx);
    let Some(why) = pick::why_not(hosts, &pick.kind, &pick.bot.machine) else {
        return el();
    };
    let admin = settings::admin(s);
    let ask = pick::asks(&why, &pick.kind, &s.screens.sessions.admins).filter(|_| !admin);
    let fix = Some(why.fix).filter(|f| admin && *f != Fix::None).and_then(Fix::label);
    let fix = fix.map(|label| {
        button(cx, "screen.fix", label, Look::Secondary, |s: &mut App, _: &mut Tx| {
            close(s);
            settings::show(s, Page::Machines);
        })
        .build()
    });
    let says = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .child(words(t, why.says))
        .children(ask.map(|ask| small(ask, t.quiet)));
    row()
        .w_full()
        .gap(12.0)
        .items_center()
        .padding(12.0)
        .radius(radius::CARD)
        .fill(t.hover)
        .child(says)
        .children(fix)
}

/// Whose build an Android gets.
fn build(cx: &mut Cx<App>, pick: &Pick, busy: bool, width: f32) -> El {
    let t = theme::of(cx);
    let list = pick.builds.as_ref();
    let open = |p: &&pulls::Row| p.state == "open" || p.state == "draft";
    let label = |p: &pulls::Row| format!("#{} {}", p.number, p.title);
    let same = |p: &pulls::Row, of: &Option<(String, u64)>| {
        of.as_ref().is_some_and(|(repo, n)| p.repo == *repo && u64::from(p.number) == *n)
    };
    let read = list.and_then(|l| l.as_ref().ok());
    let chosen = read.and_then(|l| l.rows.iter().find(|p| same(p, &pick.pr)));
    let items = move |s: &App| {
        let Some(Asked::Pick(pick)) = &s.screens.sessions.new else { return Vec::new() };
        let none = entry("None", pick.pr.is_none(), |p| p.pr = None);
        let rows = pick.builds.iter().flatten().flat_map(|l| &l.rows).filter(open).map(|p| {
            let it = (p.repo.clone(), u64::from(p.number));
            entry(&label(p), same(p, &pick.pr), move |p| p.pr = Some(it.clone()))
        });
        std::iter::once(none).chain(rows).collect()
    };
    let says = chosen.map_or("None".into(), label);
    let control = select(cx, "screen.pr", "PR build", &says, !busy && read.is_some(), width, items);
    let under = match list {
        None => Some(small("Reading the bot’s PRs…", t.quiet)),
        Some(Err(why)) => {
            let again = |s: &mut App, _: &mut Tx| change(s, |p| p.asked = None);
            let says = small(format!("The bot’s PRs couldn’t be read: {}", wall::reason(why)), t.danger);
            Some(
                row()
                    .w_full()
                    .gap(8.0)
                    .items_center()
                    .role("alert")
                    .child(says.grow(1.0).shrink().min_w(0.0))
                    .child(button(cx, "screen.pr.again", "Try again", Look::Quiet, again).build()),
            )
        }
        Some(Ok(list)) if !list.rows.iter().any(|p| open(&p)) => {
            let says = list.host_error.clone();
            Some(small(says.unwrap_or("The bot has no open PRs.".into()), t.quiet))
        }
        _ => None,
    };
    let out = col().w_full().gap(8.0).child(control).children(under);
    field(t, "PR build", out)
}

/// One of several, behind a field as wide as its place.
fn select(
    cx: &Cx<App>,
    key: &'static str,
    label: &'static str,
    chosen: &str,
    enabled: bool,
    width: f32,
    items: impl Fn(&App) -> Vec<Item> + Clone + 'static,
) -> El {
    let t = theme::of(cx);
    let out = row()
        .key(key)
        .role("combobox")
        .label(label)
        .a11y_value(chosen.to_string())
        .focusable(true)
        .focus_ring(3.0, 0.0, t.field_border_focus.alpha(if t.dark { 0.3 } else { 0.22 }))
        .w_full()
        .h(36.0)
        .pl(12.0)
        .pr(8.0)
        .gap(8.0)
        .items_center()
        .radius(10.0)
        .fill(t.field_bg)
        .border(1.0, t.field_border)
        .child(
            text(chosen.to_string())
                .font(theme::md())
                .color(t.text)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
        .child(icon(&icons::CHEVRON_DOWN, 14.0, t.quiet));
    if !enabled {
        return out.opacity(0.5).disabled(true);
    }
    let width = width.min(480.0);
    out.hover_border(t.field_border_hover)
        .focus_border(t.field_border_focus)
        .on_press(move |s: &mut App| {
            s.menu = Some(Menu::under(key, label, items.clone()).min_w(width));
        })
}

/// One of a few, with a quiet line under it.
#[allow(clippy::too_many_arguments)]
fn radio(
    t: &'static Theme,
    key: String,
    label: String,
    more: String,
    color: Color,
    on: bool,
    enabled: bool,
    press: impl Fn(&mut App) + 'static,
) -> El {
    let (fill, edge) = match (on, enabled) {
        (true, true) => (t.accent_fill, t.accent_fill),
        (true, false) => (t.faint, t.faint),
        (false, true) => (t.bg, t.control_border),
        (false, false) => (t.hover, t.hairline),
    };
    let dot = on.then(|| el().size(6.0, 6.0).radius(radius::PILL).fill(t.on_accent));
    let mark = row()
        .center()
        .size(16.0, 16.0)
        .mt(2.0)
        .radius(radius::PILL)
        .fill(fill)
        .border(1.0, edge)
        .children(dot);
    let ink = if enabled { t.text } else { t.faint };
    let out = row()
        .key(key)
        .items_start()
        .gap(8.0)
        .role("radio")
        .label(format!("{label}, {more}"))
        .checked(on)
        .focusable(true)
        .focus_ring(2.0, 2.0, t.focus)
        .radius(radius::SM)
        .child(mark)
        .child(
            col()
                .child(text(label).font(theme::md()).color(ink))
                .child(text(more).font(wall::digits(theme::xs())).color(if enabled { color } else { t.faint })),
        );
    if !enabled {
        return out.disabled(true);
    }
    out.cursor(Cursor::Default).on_press(press)
}
