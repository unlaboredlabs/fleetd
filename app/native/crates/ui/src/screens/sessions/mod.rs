//! The browsers, computers and phones agents use: watched, steered, and their recordings.
//!
//! A screen opens in one of two places: on a page of its own (`Screen::Sessions`, which without one lists them all),
//! or beside its bot's chat, in the place of the panel's list ([`pane`]), or in a window of its own.

mod asks;
mod body;
mod dom;
mod feed;
mod files;
mod film;
mod gauge;
mod hands;
mod live;
mod model;
mod new;
mod own;
mod perf;
mod phone;
mod pick;
mod replay;
mod rows;
mod shot;
mod step;
mod tape;
#[cfg(test)]
mod tests;
mod wall;
mod webm;

use std::collections::BTreeMap;
use std::rc::Rc;
use std::time::Duration;

use link::calls::screens::{Act, Agent, Ask, Heard, Host, List, Live, Session};
use link::conn::CallError;
use link::model::BotId;
use rune::{Cx, El, Tx};

use super::panel::Tab;
use super::palette::Group;
use super::{Offer, Part, Place, Screen};
use crate::State as App;
use crate::commands::{Command, On};
use crate::kit::Toast;
use feed::Feed;
use live::Here;
pub(super) use model::Stands;

pub use asks::{Asked, ask, asks, live};
pub(crate) use own::KEY as WINDOW;
pub use rows::{group, row, small};

/// Where the open screen stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Where {
    /// In the place of the chat.
    Page,
    /// In the panel beside its bot's chat.
    Beside,
    /// In a window of its own.
    Window,
}

/// Which screen is open, and where.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Open {
    bot: BotId,
    session: String,
    at: Where,
}

/// What the link was last asked to keep coming.
#[derive(Default)]
struct Sent {
    bots: Vec<BotId>,
    steps: bool,
    thumbs: bool,
    watch: Option<String>,
    /// The one whose pictures are counted.
    counts: Option<String>,
}

#[derive(Default)]
pub struct State {
    lists: BTreeMap<BotId, List>,
    /// Why a bot's couldn't be read, until they can.
    failed: BTreeMap<BotId, CallError>,
    agents: Vec<Agent>,
    open: Option<Open>,
    /// The window of its own is to come in front.
    front: bool,
    /// What it was last called.
    titled: String,
    /// The panel's tab on show, where that is one with these rows in it: the agents', or the lent phone's.
    tab: Option<Tab>,
    /// How many times more of the ended were asked for on the wall.
    more: usize,
    /// Of the watched one, as its last picture said.
    live: Option<Live>,
    /// Its measures of the last second, while they show.
    now: Option<perf::Now>,
    /// The computer the watched one waits for.
    away: Option<String>,
    /// Asked of the hub and not answered yet.
    doing: Vec<Act>,
    /// The downloads that went to the chat.
    gone: Vec<Act>,
    sent: Sent,
    /// A person is opening one.
    new: Option<new::Asked>,
    /// What the computers can host, as last heard.
    pub hosts: Option<Result<Vec<Host>, CallError>>,
    /// Who runs the workspace, by name.
    admins: Vec<String>,
    /// The bot's ended ones are unfolded in the panel.
    ended: bool,
    held: asks::Held,
    /// Only the open one's: a person's hands, how close they look, what they type.
    here: Here,
    feed: Feed,
    /// Of the open one, once it is over and its recording is here.
    replay: Option<replay::Replay>,
    shots: shot::Shots,
    /// The second the times on show were drawn at.
    drawn: i64,
}

impl State {
    /// What a bot has, newest first, as last heard.
    pub fn of(&self, bot: &BotId) -> &[Session] {
        self.lists.get(bot).map_or(&[], |l| &l.sessions)
    }

    fn all(&self) -> impl Iterator<Item = &Session> {
        self.lists.values().flat_map(|l| &l.sessions)
    }

    fn find(&self, bot: &BotId, session: &str) -> Option<&Session> {
        self.of(bot).iter().find(|s| s.id == session)
    }

    fn shown(&self) -> Option<&Session> {
        self.open.as_ref().and_then(|o| self.find(&o.bot, &o.session))
    }

    fn opened(&self, session: &str) -> bool {
        self.open.as_ref().is_some_and(|o| o.session == session)
    }

    fn put(&mut self, session: Session) {
        let Some(list) = self.lists.get_mut(&session.bot) else {
            return;
        };
        match list.sessions.iter_mut().find(|s| s.id == session.id) {
            Some(known) => *known = session,
            None => list.sessions.insert(0, session),
        }
    }
}

/// The time shown, held still in pictures.
fn now(s: &App) -> i64 {
    s.shell.now.unwrap_or_else(crate::now)
}

fn has(s: &App, feature: &str) -> bool {
    s.features.iter().any(|f| f == feature)
}

fn on_page(s: &App) -> bool {
    super::shown(s) == Screen::Sessions
}

/// The open screen, where it can be seen now.
fn large(s: &App) -> Option<&Open> {
    let me = &s.screens.sessions;
    me.open.as_ref().filter(|o| match o.at {
        Where::Page => on_page(s),
        Where::Beside => me.tab == Some(home(s, o)),
        Where::Window => true,
    })
}

/// The page of all of them.
fn all(s: &mut App) {
    let me = &mut s.screens.sessions;
    me.open = me.open.take().filter(|o| o.at == Where::Window);
    s.turn(Screen::Sessions);
}

/// Whether the workspace couldn't give a bot's.
pub fn lost(s: &App, bot: &BotId) -> bool {
    s.screens.sessions.failed.get(bot).is_some_and(|e| !e.unheard())
}

/// The panel's tab that a screen beside the chat stands in: a real phone has its own.
fn home(s: &App, open: &Open) -> Tab {
    let one = s.screens.sessions.find(&open.bot, &open.session);
    super::panel::home(s, one.is_some_and(|x| x.phone))
}

/// Opens a screen: live while it runs, then its recording.
pub fn show(s: &mut App, bot: &BotId, session: &str) {
    let from = super::shown(s);
    let me = &mut s.screens.sessions;
    let same = me.open.as_ref().is_some_and(|o| o.at == Where::Page && o.bot == *bot && o.session == session);
    if !same || from != Screen::Sessions {
        me.open(bot, session, Where::Page);
        if own::out(s) {
            return;
        }
        s.screens.sessions.here.back = from;
    }
    s.turn(Screen::Sessions);
}

impl State {
    /// While one stands in a window of its own, the next one shows there too, wherever it was to open.
    fn open(&mut self, bot: &BotId, session: &str, at: Where) {
        let out = self.open.take().filter(|o| o.at == Where::Window);
        self.front = out.is_some();
        let same = out.as_ref().is_some_and(|o| o.bot == *bot && o.session == session);
        self.open = Some(Open {
            bot: bot.clone(),
            session: session.into(),
            at: out.map_or(at, |o| o.at),
        });
        if same {
            return;
        }
        self.live = None;
        self.now = None;
        self.away = None;
        self.here = Here::default();
    }
}

/// Has the hub do something, once until it answers.
fn act(s: &mut App, act: Act) {
    let doing = &mut s.screens.sessions.doing;
    if !doing.contains(&act) {
        doing.push(act.clone());
        s.send(Ask::Do(act).into());
    }
}

/// Asks the link for what shows now, and no more for what doesn't.
fn sync(s: &mut App) {
    let page = on_page(s);
    let me = &s.screens.sessions;
    let tab = me.tab.is_some();
    let open = large(s);
    let alone = open.filter(|o| o.at == Where::Window).map(|o| &o.bot);
    let open = open.filter(|_| alone.is_none());
    let one = match open {
        Some(open) => Some(&open.bot),
        None => s.open.as_ref().filter(|_| tab && !page || super::shown(s) == Screen::Chat),
    };
    let wall = page && open.is_none();
    let can = has(s, "browser_sessions");
    // The one a new screen opens for, too.
    let other = new::bot(s).filter(|b| one != Some(b));
    let alone = alone.filter(|b| one != Some(b) && other != Some(b));
    let few = || one.into_iter().chain(other).chain(alone);
    let (same, count) = if !can {
        (me.sent.bots.is_empty(), 0)
    } else if wall {
        (me.sent.bots.iter().eq(s.bots.iter().map(|b| &b.id)), s.bots.len())
    } else {
        (me.sent.bots.iter().eq(few()), few().count())
    };
    // The chat's cards and its pill say nothing of what an agent does.
    let steps = count > 0 && (page || tab || other.is_some() || own::out(s));
    if !same || me.sent.steps != steps {
        let bots: Vec<_> = if wall {
            s.bots.iter().map(|b| b.id.clone()).collect()
        } else {
            few().cloned().collect()
        };
        let bots = if can { bots } else { Vec::new() };
        s.send(Ask::Lists { bots: bots.clone(), steps }.into());
        let sent = &mut s.screens.sessions.sent;
        (sent.bots, sent.steps) = (bots, steps);
    }

    let me = &s.screens.sessions;
    let rows = tab && !page && large(s).is_none_or(|o| o.at == Where::Window);
    let thumbs = (wall || rows || asks::pictures(s)) && has(s, "screen_thumbs");
    if thumbs != me.sent.thumbs {
        me.feed.wakes(s.screens.chat.pictures.waker.clone());
        me.feed.wall(thumbs);
        s.send(Ask::Thumbs(thumbs.then(|| me.feed.sink())).into());
        s.screens.sessions.sent.thumbs = thumbs;
    }

    let me = &s.screens.sessions;
    let open = large(s);
    let watch = open
        .and_then(|o| me.find(&o.bot, &o.session))
        .filter(|x| Stands::of(x).is_live())
        .map(|x| &x.id);
    if watch != me.sent.watch.as_ref() {
        let watch = watch.cloned();
        me.feed.wakes(s.screens.chat.pictures.waker.clone());
        // One that has just ended keeps its last picture until its recording shows.
        if watch.is_some() || open.is_none() {
            me.feed.watch(watch.as_deref());
        }
        let ask = watch.clone().map(|id| (id, me.feed.sink()));
        s.send(Ask::Watch(ask, has(s, "frame_acks")).into());
        s.screens.sessions.sent.watch = watch;
    }

    let me = &s.screens.sessions;
    let counts = me.sent.watch.as_ref().filter(|_| gauge::on(s) && me.away.is_none());
    if counts != me.sent.counts.as_ref() {
        let counts = counts.cloned();
        me.feed.measure(counts.is_some());
        let me = &mut s.screens.sessions;
        (me.sent.counts, me.now) = (counts, None);
    }

    let shows = large(s).is_some();
    replay::sync(s, shows);
}

impl Part for State {
    fn wide(s: &App, tab: Tab) -> bool {
        let open = s.screens.sessions.open.as_ref().filter(|o| o.at == Where::Beside);
        open.is_some_and(|o| tab == home(s, o))
    }

    fn back(s: &mut App, tab: Tab, tx: &mut Tx) -> bool {
        let open = Self::wide(s, tab);
        if open && !replay::back(s, tx) {
            s.screens.sessions.open = None;
        }
        open
    }

    fn left(s: &mut App) {
        let me = &mut s.screens.sessions;
        me.open = me.open.take().filter(|o| o.at != Where::Page);
        me.more = 0;
    }

    fn bot(s: &mut App) {
        let me = &mut s.screens.sessions;
        me.open = me.open.take().filter(|o| o.at != Where::Beside);
    }

    fn tab(s: &mut App, tab: Option<Tab>) {
        s.screens.sessions.tab = tab.filter(|t| matches!(t, Tab::Agents | Tab::Phone));
    }

    fn tick(s: &mut App, now: f64, tx: &mut Tx) -> bool {
        // Its dialog is in the app's own window, and goes by that window's clock.
        let own = tx.window_key() == Some(own::KEY);
        let (opens, later) = if own { (false, None) } else { new::tick(s, now, tx) };
        // The keys go to the window it is in, which looks at it itself.
        let chosen = own::here(s, tx.window_key()) && live::tick(s, tx);
        if std::mem::take(&mut s.screens.sessions.front) {
            own::show(tx);
        }
        asks::tick(s);
        sync(s);
        let (moved, next) = replay::tick(s, tx);
        let news = s.screens.sessions.feed.news() | shot::tick(s, tx) | chosen | moved | opens;
        let soon = hands::tick(s).into_iter().chain(next).chain(later.map(Duration::from_secs_f64)).min();
        // Its time runs while a live one shows; a held clock doesn't.
        let me = &s.screens.sessions;
        let shows = on_page(s) || me.tab.is_some() || own::out(s);
        if !shows || s.shell.now.is_some() || !me.all().any(|x| Stands::of(x).is_live()) {
            if let Some(soon) = soon {
                tx.wake_after_key(crate::wake::SCREENS, soon);
            }
            return news;
        }
        let ms = crate::now();
        let left = Duration::from_millis((1002 - ms.rem_euclid(1000)) as u64);
        tx.wake_after_key(crate::wake::SCREENS, soon.map_or(left, |soon| soon.min(left)));
        let second = ms / 1000;
        let me = &mut s.screens.sessions;
        let turned = std::mem::replace(&mut me.drawn, second) != second;
        if turned && me.sent.counts.is_some() {
            me.now = me.feed.second();
        }
        turned || news
    }

    fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
        new::layer(s, cx)
    }

    fn on(s: &App, command: Command) -> On {
        match command {
            Command::HandBack if live::yours(s).is_some() => On::Yes,
            Command::HandBack => On::Grey,
            Command::ScreenPerformance if gauge::can(s) => On::Yes,
            Command::ScreenPerformance => On::Grey,
            _ => On::Hidden,
        }
    }

    fn run(s: &mut App, command: Command, _: &mut Tx) {
        match command {
            Command::HandBack => live::hand_back(s),
            Command::ScreenPerformance => gauge::turn(s),
            _ => {}
        }
    }

    fn takes(place: &Place) -> bool {
        matches!(place, Place::Live(..) | Place::Screens)
    }

    fn go(s: &mut App, place: Place, tx: &mut Tx) {
        tx.instant();
        match place {
            // From a chat it opens beside it, where there is room.
            Place::Live(bot, session) if super::shown(s) == Screen::Chat && super::panel::holds_page(s) => {
                let phone = s.screens.sessions.find(&bot, &session).is_some_and(|x| x.phone);
                super::go(s, Place::Tab(bot.clone(), super::panel::home(s, phone)), tx);
                s.screens.sessions.open(&bot, &session, Where::Beside);
            }
            Place::Live(bot, session) => show(s, &bot, &session),
            _ => {
                all(s);
            }
        }
    }

    fn offers(s: &App) -> Vec<Offer> {
        let offer = |id: &str, title: &str, detail: &str, also, run: fn(&mut App)| Offer {
            id: id.into(),
            title: title.into(),
            detail: detail.into(),
            group: Group::Actions,
            also,
            run: Rc::new(move |s, _| run(s)),
        };
        let back = live::yours(s).map(|_| {
            let what = "Give the page you took over back to its agent";
            offer("screen:give", "Hand back the page", what, &["return", "control"], live::hand_back)
        });
        let end = live::own(s).map(|_| {
            let what = "Close the screen you opened; its recording goes to the workspace";
            offer("screen:end", "End this screen", what, &["close", "stop"], live::end)
        });
        let counts = gauge::can(s).then(|| {
            let what = "Frames, delay and the machine behind the screen, shown beside it";
            let also = &["fps", "speed", "slow", "stats"];
            offer("screen:performance", "Show or hide the screen’s performance", what, also, gauge::turn)
        });
        let new = new::can(s).then(|| {
            let what = "Open a browser, an iPhone, an Android, a desktop or the agents’ Mac’s screen";
            let also = &["browser", "iphone", "ios", "simulator", "ipad", "android", "emulator", "linux", "desktop", "mac"];
            offer("screen:new", "New screen…", what, also, new::open)
        });
        back.into_iter().chain(end).chain(counts).chain(new).collect()
    }
}

/// What the link says.
pub(crate) fn heard(s: &mut App, heard: Heard) {
    let me = &mut s.screens.sessions;
    match heard {
        Heard::Listed(bot, Ok(list)) => {
            me.failed.remove(&bot);
            me.lists.insert(bot, list);
        }
        Heard::Listed(bot, Err(why)) => {
            me.failed.insert(bot, why);
        }
        Heard::Agents(all) => me.agents = all,
        Heard::Session(session) => me.put(*session),
        Heard::Wait(wait) => {
            if let Some(list) = me.lists.get_mut(&wait.bot) {
                list.waits.retain(|w| w.id != wait.id);
                list.waits.push(*wait);
            }
        }
        // Of one that was open before, it says nothing of this one.
        Heard::Live(Live { session, .. }) | Heard::Away { session, .. } if !me.opened(&session) => {}
        Heard::Live(live) => {
            me.away = None;
            live::addressed(&mut me.here, live.url.as_deref());
            me.live = Some(live);
        }
        Heard::Away { machine, .. } => me.away = Some(machine),
        Heard::Did(act, how) => {
            me.doing.retain(|a| *a != *act);
            if let Act::Open(opened) = &*act
                && new::answered(s, opened, &how)
            {
                return;
            }
            if how.is_ok() && matches!(*act, Act::SendDownload { .. }) {
                s.screens.sessions.gone.push((*act).clone());
            }
            if let Some(toast) = said(s, &act, how) {
                s.toast = Some(toast);
            }
        }
        Heard::Shot { session, bytes, .. } => shot::came(s, &session, bytes),
        Heard::Piece {
            session,
            file,
            at,
            total,
            bytes,
        } => replay::came(s, &session, &file, at, total, bytes),
        Heard::Unread { session, file, why } => replay::unread(s, &session, file, why),
        Heard::Hosts(Err(_)) if matches!(me.hosts, Some(Ok(_))) => {}
        Heard::Hosts(hosts) => me.hosts = Some(hosts),
        Heard::Phone(mac, how) => super::panel::lent(s, &mac, how),
        Heard::Builds(bot, list) => new::builds(s, &bot, list),
        Heard::Admins(names) => me.admins = names,
    }
}

/// What a person hears of something they did: why it didn't work, or what they wouldn't see.
fn said(s: &App, act: &Act, how: Result<(), CallError>) -> Option<Toast> {
    let Err(why) = how else {
        return match act {
            Act::AskAgain(_) => {
                Some(Toast::new("Asked its agent again", "Its new browser asks you here when it’s ready."))
            }
            _ => None,
        };
    };
    let failed = |id: &str| {
        let mut waits = s.screens.sessions.lists.values().flat_map(|l| &l.waits);
        waits.any(|w| w.id == *id && w.stage == Some(link::calls::screens::Stage::Failed))
    };
    if let Act::Press { press, .. } = act {
        return Some(Toast::new(format!("{} didn’t work", phone::word(press)), why.message).bad());
    }
    if let Act::SendDownload { name, .. } = act {
        return Some(Toast::new(format!("Couldn’t send {name}"), why.message).bad());
    }
    let what = match act {
        Act::Take(_) => "Couldn’t take over",
        Act::HandBack(_) => "Couldn’t hand back",
        Act::AskAgain(_) => "Couldn’t ask again",
        Act::End(_) => "Couldn’t end the screen",
        Act::GiveUp(id) if failed(id) => "Couldn’t clear it",
        Act::GiveUp(_) => "Couldn’t cancel the wait",
        Act::SendDownload { .. } | Act::Press { .. } => "That didn’t work",
        Act::Open(_) => "Couldn’t open the screen",
    };
    Some(Toast::new(what, why.message).bad())
}

/// Reads a picture at once, for a picture of the window.
pub fn still(s: &App, picture: link::calls::screens::Picture) {
    if picture.watched {
        s.screens.sessions.feed.watch(Some(&picture.session));
    }
    s.screens.sessions.feed.still(picture);
}

/// Has the open one's recording read, for a picture of the window: `file` gives what the workspace has of it.
pub fn recorded(s: &mut App, file: impl Fn(&str) -> Option<Vec<u8>>, step: Option<usize>) {
    use link::calls::screens::File;
    sync(s);
    let Some(id) = s.screens.sessions.shown().map(|x| x.id.clone()) else {
        return;
    };
    for of in [File::Actions, File::Dom, File::Video, File::Mp4] {
        if let Some(bytes) = file(of.as_str()) {
            replay::came(s, &id, &of, 0, bytes.len() as u64, bytes);
        }
    }
    replay::settle(s);
    if let Some(step) = step {
        replay::show(s, step);
        replay::settle(s);
    }
}

/// Opens New screen at a kind, for a picture of it.
pub fn choosing(s: &mut App, kind: link::calls::screens::Kind) {
    new::open(s);
    new::at(s, kind);
}

/// What the open chat shows of its screens, their strip open or not, for a picture of it.
pub fn met(s: &mut App, strip: bool) {
    asks::tick(s);
    s.screens.sessions.held.strip = strip;
    crate::screens::chat::refresh(s);
}

/// Opens the performance panel after a minute of seconds that each made and showed so many frames, for a picture of it.
pub fn measured(s: &mut App, perf: &link::calls::screens::Perf, seconds: impl Iterator<Item = (u64, u64)>) {
    if !gauge::on(s) {
        gauge::turn(s);
    }
    sync(s);
    let mut meter = perf::Meter::default();
    let mut seq = 0;
    for (second, (made, shown)) in seconds.enumerate() {
        let from = second as f64 * 1_000.0;
        for i in 0..made {
            seq += 1;
            let mut perf = perf.clone();
            (perf.seq, perf.sent) = (seq, seq);
            let perf = (i == 0).then(|| Box::new(perf));
            let count = link::calls::screens::Count { seq, link: 1, perf };
            meter.came(&count, 4_500, from + i as f64 * 1_000.0 / made as f64);
            if i < shown {
                meter.drew(seq, (1_280, 800), 3.2);
            }
        }
        s.screens.sessions.now = Some(meter.second(from + 999.0));
    }
}

/// Opens the menu or the choice of places a phone has, for a picture of it.
pub fn place(s: &mut App) {
    s.screens.sessions.here.placing = true;
}

pub fn view(s: &App, cx: &mut Cx<App>) -> El {
    let page = match &s.screens.sessions.open {
        Some(open) if open.at == Where::Page => live::view(s, cx, Where::Page),
        _ => wall::view(s, cx),
    };
    // It stands there at once, as it goes at once.
    page.instant_changes().transition(rune::Transition::none())
}

/// The screen opened beside its bot's chat, in the place of that tab's list; none while none is.
pub fn pane(s: &App, cx: &mut Cx<App>, tab: Tab) -> Option<El> {
    <State as Part>::wide(s, tab).then(|| live::view(s, cx, Where::Beside))
}
