//! One screen, large: whose it is and where it stands, what it asks for, its picture, and the page or the phone itself
//! once it is in a person's hands.

use std::cell::Cell;
use std::time::Duration;

use link::calls::screens::{Act, Ask, FrameBox, Input, Session};
use rune::{
    Align, Color, Cx, El, Key, KeyEvent, Pixels, SurfaceFit, TextEdit, Tx, col, el, row, text, text_input,
};

use super::gauge;
use super::hands::{self, Hands, PAGE};
use super::model::{self, Stands};
use super::phone::{self, Zoom};
use super::replay;
use super::wall::{self, digits, kind_icon, said, state};
use super::{Where, act, files, now, own};
use crate::State as App;
use crate::commands::{self, Command};
use crate::glyph::Glyph;
use crate::icons::{self, icon};
use crate::kit::{Kind, button, icon_button};
use crate::screens::{Place, Screen};
use crate::theme::{self, Theme, Weight, radius};

const TOP: f32 = 48.0;
/// Its head beside a chat.
const HEAD: f32 = 40.0;
const PAD: f32 = 16.0;
const BAR: f32 = 32.0;
/// The line under a picture and the space above it.
const BELOW: f32 = 26.0;
/// What a browser's page is measured in, whatever size its video has.
const FRAME: (f32, f32) = (1280.0, 800.0);
const ADDRESS: &str = "screen.address";

const MAC_WARNING: &str = "This is the agents’ shared Mac, not your account. Agents can read and draw anything on it, a \
                           fake sign-in dialog included: never type your own passwords or an admin password here.";

/// What only the open screen has: a new one starts it anew.
#[derive(Default)]
pub(super) struct Here {
    pub hands: Hands,
    pub look: Zoom,
    /// What of the window the picture's place doesn't get, as last laid out.
    chrome: Option<(f32, f32)>,
    /// How wide its picture was drawn.
    wide: Cell<f32>,
    /// The page's address, or what is being typed over it.
    pub address: TextEdit,
    pub typing: bool,
    /// It was just gone into: all of it is to be chosen, as in any browser.
    choose: bool,
    /// A phone's place is being chosen, and the one typed.
    pub placing: bool,
    pub place: TextEdit,
    /// It was in a person's hands at the last look.
    had: bool,
    /// Where the arrow leads: the chat it was opened from, or all screens.
    pub back: Screen,
}

impl Here {
    /// The picture's place is another: measured when it is next laid out.
    pub(super) fn refit(&mut self) {
        self.chrome = None;
    }
}

/// At each wake: the keys go to a screen as it becomes the person's, and none stays down once it isn't. Says whether
/// the window looks different for it.
pub(super) fn tick(s: &mut App, tx: &mut Tx) -> bool {
    let has = hands::takes(s);
    let here = &mut s.screens.sessions.here;
    let choose = std::mem::take(&mut here.choose) && here.typing;
    if choose {
        (here.address.anchor, here.address.focus) = (0, here.address.text.len());
    }
    if std::mem::replace(&mut here.had, has) == has {
        return choose;
    }
    if has {
        tx.focus(PAGE, false);
    } else {
        here.hands = Hands::default();
        here.typing = false;
        here.placing = false;
        here.look.inspect = false;
    }
    true
}

/// The page's address as the hub says it, unless another is being typed.
pub(super) fn addressed(here: &mut Here, url: Option<&str>) {
    let url = url.filter(|u| *u != "about:blank").unwrap_or_default();
    if !here.typing && here.address.text != url {
        here.address = TextEdit::new(url);
    }
}

pub(super) fn hand_back(s: &mut App) {
    let Some(id) = yours(s).map(|x| x.id.clone()) else {
        return;
    };
    hands::let_go(s);
    act(s, Act::HandBack(id));
}

pub(super) fn end(s: &mut App) {
    if let Some(id) = own(s).map(|x| x.id.clone()) {
        act(s, Act::End(id));
    }
}

/// The open one while it is this person's to give back to its agent.
pub(super) fn yours(s: &App) -> Option<&Session> {
    let shown = s.screens.sessions.shown();
    shown.filter(|x| Stands::of(x) == Stands::Yours && x.opened_by.is_none())
}

/// The open one while it is one a person opened, to end.
pub(super) fn own(s: &App) -> Option<&Session> {
    let shown = s.screens.sessions.shown();
    shown.filter(|x| Stands::of(x).is_live() && x.opened_by.is_some())
}

pub(super) fn view(s: &App, cx: &mut Cx<App>, at: Where) -> El {
    let me = &s.screens.sessions;
    let page = col().w_full().h_full();
    let Some(x) = me.shown() else {
        let read = me.open.as_ref().is_some_and(|o| me.lists.contains_key(&o.bot));
        let failed = me.open.as_ref().and_then(|o| me.failed.get(&o.bot)).filter(|_| !read);
        let page = page.child(head(s, cx, at, Vec::new()));
        return match failed {
            Some(why) => page.child(said(cx, Glyph::Failed, "Couldn’t read this screen", wall::reason(why))),
            None if read => page.child(missing(cx)),
            None => page,
        };
    };
    let words = title(s, cx, x, at);
    let page = page.child(head(s, cx, at, words));
    let stands = Stands::of(x);
    let mut body = col().w_full().grow(1.0).min_h(0.0).padding(PAD).gap(12.0);
    let mut over = 0.0;
    if stands == Stands::Asking {
        body = body.child(asks(cx, s, x));
        over = 64.0;
    } else if x.ended_asking.is_some() {
        body = body.child(asked(cx, s, x));
        over = 64.0;
    }
    // Known once it was laid out; until then as large as it will nearly be.
    let (w, h) = (place(s, cx, at), cx.window_size().1);
    let top = if at == Where::Beside { HEAD } else { TOP };
    let counts = gauge::on(s) && gauge::can(s);
    let under = (counts && w <= gauge::NARROW).then(|| ((h - top) * 0.38).floor());
    let side = if counts && under.is_none() { gauge::WIDE } else { 0.0 };
    let files = if counts { 0.0 } else { files::high(s, x) };
    let less = (2.0 * PAD + side, top + 2.0 * PAD + over + files + under.unwrap_or_default());
    let less = me.here.chrome.unwrap_or(less);
    let room = ((w - less.0).max(160.0), (h - less.1).max(120.0));
    let stage = col()
        .key("screen.stage")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .items_center()
        .on_layout_tx(move |s: &mut App, [_, _, sw, sh]: [f32; 4], tx: &mut Tx| {
            let less = (w - sw, h - sh);
            let known = s.screens.sessions.here.chrome.replace(less);
            if known.is_some_and(|k| (k.0 - less.0).abs() < 0.5 && (k.1 - less.1).abs() < 0.5) {
                tx.live_only();
            }
        })
        .child(if let Some(replay) = &me.replay {
            replay::view(s, replay, cx, x, room)
        } else if model::is_phone(model::kind(x)) {
            phone::view(s, cx, x, room)
        } else {
            page_window(s, cx, x, room).0
        });
    let place = me.here.placing.then(|| phone::location(s, cx, x)).into_iter().flatten();
    let body = body.child(stage);
    if !counts {
        return page.child(body).children(files::view(s, cx, x)).children(place);
    }
    let gauge = gauge::view(s, cx, x, me.here.wide.get() * cx.env().scale, under);
    let whole = if under.is_some() { col() } else { row() };
    let body = if under.is_some() { body } else { body.w(0.0).min_w(0.0).h_full() };
    page.child(whole.w_full().grow(1.0).min_h(0.0).child(body).child(gauge)).children(place)
}

fn missing(cx: &mut Cx<App>) -> El {
    let all = |s: &mut App, tx: &mut Tx| {
        if own::out(s) {
            tx.close_window();
        }
        s.screens.sessions.open = None;
    };
    said(
        cx,
        Glyph::Queued,
        "This screen isn’t here",
        "It may be from before the workspace kept screens, or from another bot.".into(),
    )
    .child(button(cx, "screen.missing", "All screens", Kind::Secondary, all).build().mt(12.0))
}

/// The bar over it: back, then what `title` made.
fn head(s: &App, cx: &mut Cx<App>, at: Where, words: Vec<El>) -> El {
    let t = theme::of(cx);
    let beside = at == Where::Beside;
    let shut = (s.shell.closed() && at == Where::Page).then(|| {
        let open = |s: &mut App, _: &mut Tx| s.shell.close(false);
        icon_button(cx, "sidebar.show", &icons::PANEL_LEFT, "Show the sidebar", 32.0, open).help("Show the sidebar")
    });
    let chat = !beside && s.screens.sessions.here.back == Screen::Chat;
    let label = match beside {
        true => "Back to the list",
        false if chat => "Back to the chat",
        false => "All screens",
    };
    let back = move |s: &mut App, tx: &mut Tx| {
        tx.instant();
        s.screens.sessions.open = None;
        if chat {
            s.turn(Screen::Chat);
        }
    };
    let left = match at {
        Where::Page if s.shell.closed() => cx.chrome_insets().leading.max(8.0),
        Where::Window => PAD,
        _ => 8.0,
    };
    // A window of its own leads nowhere: it is closed.
    let back = icon_button(cx, "screen.back", &icons::CHEVRON_LEFT, label, 28.0, back).help(label);
    let back = (at != Where::Window).then_some(back);
    let line = row()
        .w_full()
        .h(if beside { HEAD } else { TOP })
        .pl(left)
        .pr(12.0)
        .gap(8.0)
        .items_center()
        .border_sides([0.0, 0.0, 1.0, 0.0], t.hairline)
        .children(shut)
        .children(back)
        .children(words);
    if at == Where::Page { crate::shell::moves(line) } else { line }
}

/// How wide the place of an open one is.
fn place(s: &App, cx: &mut Cx<App>, at: Where) -> f32 {
    match at {
        Where::Page => wall::wide(s, cx),
        Where::Beside => crate::screens::panel::width(s, cx),
        Where::Window => cx.window_size().0,
    }
}

fn title(s: &App, cx: &mut Cx<App>, x: &Session, at: Where) -> Vec<El> {
    let t = theme::of(cx);
    let name = if x.purpose.is_empty() { model::kind_word(model::kind(x)) } else { &x.purpose };
    let started = crate::words::clock(x.started.0, cx.uses_24_hour_time());
    let logins = x.logins.filter(|n| *n > 0);
    let help = match logins {
        Some(1) => format!("started {started} · 1 login filled from the vault"),
        Some(n) => format!("started {started} · {n} logins filled from the vault"),
        None => format!("started {started}"),
    };
    let time = row()
        .gap(4.0)
        .items_center()
        .children(logins.map(|_| icon(&icons::KEY_ROUND, 11.0, t.faint)))
        .child(text(model::time(x, now(s))).font(digits(theme::xs())).color(t.faint))
        .help(help);
    let mut all = vec![
        text(name.to_string())
            .font(theme::md().strong())
            .color(t.text)
            .truncate()
            .min_w(48.0)
            .role("heading"),
        state(t, x).ml(4.0),
    ];
    // The buttons go before whose it is, which its row in the list says too.
    let room = place(s, cx, at) >= 520.0;
    let agent = model::owner(x, &s.screens.sessions.agents).agent.and_then(|a| a.task.clone());
    all.extend(wall::whose(s, t, x).filter(|_| room).map(|w| {
        let w = w.min_w(124.0).max_w(196.0).shrink();
        let Some(id) = agent else { return w };
        let place = Place::Agent(x.bot.clone(), id);
        w.key("screen.agent")
            .role("button")
            .label("Its agent")
            .help("Open its agent")
            .focusable(true)
            .focus_ring(2.0, 2.0, t.focus)
            .radius(radius::XS)
            .cursor(rune::Cursor::Pointer)
            .on_press(move |s: &mut App, tx: &mut Tx| own::go(s, place.clone(), tx))
    }));
    all.push(time);
    all.push(el().grow(1.0).min_w(8.0));
    all.extend(gauge::toggle(s, cx));
    all.extend(own::button(s, cx, x));
    all.extend(controls(s, cx, x));
    all
}

fn does(s: &App, act: &Act) -> bool {
    s.screens.sessions.doing.contains(act)
}

fn controls(s: &App, cx: &mut Cx<App>, x: &Session) -> Vec<El> {
    let stands = Stands::of(x);
    let mut all = Vec::new();
    if !stands.is_live() {
        return all;
    }
    let own = x.opened_by.is_some();
    if matches!(stands, Stands::Running | Stands::Asking | Stands::HandingBack) {
        let (label, help) = if own {
            ("Take control", "Drive it yourself: your clicks and keys go to it")
        } else {
            ("Take over", "Its agent waits while you have the page")
        };
        let kind = if stands == Stands::Asking { None } else { Some(Kind::Secondary) };
        // One that asks has the button beside why it does.
        if let Some(kind) = kind {
            let take = Act::Take(x.id.clone());
            let busy = does(s, &take);
            let run = move |s: &mut App, _: &mut Tx| act(s, take.clone());
            all.push(button(cx, "screen.take", label, kind, run).icon(&icons::HAND).busy(busy).build().help(help));
        }
    }
    if stands == Stands::Yours && !own {
        let keys = commands::ALL.iter().find(|c| c.command == Command::HandBack).and_then(|c| c.display());
        let help = "Give it back to its agent, which waits and sees the page as you leave it";
        let help = keys.map_or(help.into(), |k| format!("{help} · {k}"));
        let busy = does(s, &Act::HandBack(x.id.clone()));
        let run = |s: &mut App, _: &mut Tx| hand_back(s);
        let back = button(cx, "screen.give", "Hand back", Kind::Secondary, run);
        all.push(back.icon(&icons::CORNER_UP_LEFT).busy(busy).build().help(help));
    }
    if own {
        let busy = does(s, &Act::End(x.id.clone()));
        let run = |s: &mut App, _: &mut Tx| end(s);
        let label = if busy { "Ending…" } else { "End" };
        let done = button(cx, "screen.end", label, Kind::Quiet, run).icon(&icons::SQUARE).busy(busy);
        all.push(done.build().help("End this screen; its recording goes to the workspace"));
    }
    all
}

fn band(t: &Theme, words: El, action: Option<El>) -> El {
    row()
        .w_full()
        .gap(12.0)
        .px(12.0)
        .py(8.0)
        .items_center()
        .radius(radius::CARD)
        .fill(t.warning.alpha(0.09))
        .child(words.grow(1.0).min_w(0.0).gap(2.0))
        .children(action)
}

fn asks(cx: &Cx<App>, s: &App, x: &Session) -> El {
    let t = theme::of(cx);
    let words = col()
        .child(text("It asks you to take over").font(theme::xs().strong()).color(t.warning))
        .children(x.wants.clone().map(|why| text(why).font(theme::sm()).color(t.text).wrap().max_lines(3)));
    let take = Act::Take(x.id.clone());
    let busy = does(s, &take);
    let run = move |s: &mut App, _: &mut Tx| act(s, take.clone());
    let take = button(cx, "screen.take", "Take over", Kind::Primary, run).icon(&icons::HAND).busy(busy);
    band(t, words, Some(take.build()))
}

/// It ended while its agent waited for a person: another can be asked for.
fn asked(cx: &Cx<App>, s: &App, x: &Session) -> El {
    let t = theme::of(cx);
    let again = x.ended_asking.as_ref().is_some_and(|a| a.again.is_some());
    let color = if again { t.quiet } else { t.warning };
    let more = match &x.asked {
        _ if again => "Its agent was asked to open a new one and ask you again.".into(),
        Some(ask) => format!("It asked: {}", ask.reason),
        None => "Ask its agent to open a new one and ask you again.".into(),
    };
    let words = col()
        .child(text(model::ended_asking(x)).font(theme::xs().strong()).color(color))
        .child(text(more).font(theme::sm()).color(t.text).wrap().max_lines(3));
    let ask = Act::AskAgain(x.id.clone());
    let busy = does(s, &ask);
    let run = move |s: &mut App, _: &mut Tx| act(s, ask.clone());
    let ask = button(cx, "screen.again", "Ask again", Kind::Primary, run).icon(&icons::ROTATE_CCW).busy(busy);
    band(t, words, (!again).then(|| ask.build()))
}

/// The size of its pictures, once one is here.
pub(super) fn size(s: &App, x: &Session) -> Option<(u32, u32)> {
    let me = &s.screens.sessions;
    if let Some(film) = me.replay.as_ref().and_then(replay::Replay::film) {
        return film.size();
    }
    let live = me.live.as_ref().filter(|l| l.session == x.id && l.width > 0 && l.height > 0);
    me.feed.large(&x.id).map(|p| p.size()).or_else(|| live.map(|l| (l.width, l.height)))
}

/// What its agent does, under the picture.
pub(super) fn below(t: &Theme, x: &Session) -> Option<El> {
    let stands = Stands::of(x);
    let shows = stands == Stands::HandingBack || (stands == Stands::Running && x.opened_by.is_none());
    shows.then(|| {
        text(model::now_line(x))
            .font(theme::xs())
            .color(t.quiet)
            .truncate()
            .max_w(560.0)
            .mt(BELOW - 17.0)
            .role("status")
    })
}

/// What stands in the picture's place, or over the last one: why there is none, or none new.
pub(super) fn caption(s: &App, x: &Session) -> Option<String> {
    let me = &s.screens.sessions;
    if !Stands::of(x).is_live() {
        return match &me.replay {
            Some(replay) if replay.film().is_some() => None,
            Some(replay) => {
                let none = || x.note.clone().unwrap_or_else(|| "This recording has no video.".into());
                Some(replay.broken.map_or_else(none, String::from))
            }
            None => Some(model::no_recording(x)),
        };
    }
    if let Some(away) = &me.away {
        return Some(format!("Waiting for {}…", model::machine(&s.machines, away)));
    }
    me.feed.large(&x.id).is_none().then(|| model::waiting_for(x))
}

/// Its last picture, faded once it is over, with why there is no newer one.
pub(super) fn picture(s: &App, t: &'static Theme, x: &Session, (w, h): (f32, f32)) -> El {
    if let Some(film) = s.screens.sessions.replay.as_ref().and_then(replay::Replay::film) {
        let mark = s.screens.sessions.replay.as_ref().and_then(replay::Replay::mark);
        let place = |b: &FrameBox| {
            let (by, up) = (w / FRAME.0, h / FRAME.1);
            el().absolute(b.x as f32 * by - 4.0, b.y as f32 * up - 4.0)
                .size(b.width as f32 * by + 8.0, b.height as f32 * up + 8.0)
                .radius(radius::XS)
                .border(2.0, Color::WHITE)
                .box_shadow(theme::ring(Color::BLACK.alpha(0.6)))
        };
        let mark = mark.filter(|_| model::is_page(x)).map(place);
        return el().size(w, h).fill(t.hover).clip_corners([0.0; 4]).children(film.view((w, h))).children(mark);
    }
    s.screens.sessions.here.wide.set(w);
    let live = Stands::of(x).is_live();
    let pixels: Option<Pixels> = s.screens.sessions.feed.large(&x.id);
    let frame = el().size(w, h);
    let shown = match &pixels {
        Some(p) if live => frame.pixels_fit(p, SurfaceFit::Fill),
        Some(p) => frame
            .pixels_fit(p, SurfaceFit::Fill)
            .grayscale(0.6)
            .opacity(if t.dark { 0.55 } else { 0.72 }),
        None => frame.fill(t.hover),
    };
    let Some(words) = caption(s, x) else {
        return shown;
    };
    let lost = Stands::of(x) == Stands::Lost;
    // A phone's display without a picture is black in both looks.
    let dark = pixels.is_none() && model::is_phone(model::kind(x));
    let color = match lost {
        _ if dark => Color::WHITE.alpha(0.72),
        true => t.danger,
        false => t.quiet,
    };
    let words = text(words)
        .font(theme::xs())
        .color(color)
        .align(Align::Center)
        .wrap()
        .role("status");
    let words = if pixels.is_some() {
        let pill = words
            .px(8.0)
            .py(4.0)
            .radius(radius::SM)
            .fill(t.bg)
            .box_shadow(theme::ring(t.hairline))
            .max_w(w - 24.0);
        col().size(w, h).items_center().justify_end().pb(12.0).child(pill)
    } else {
        col().size(w, h).center().px(16.0).child(words.max_w((w - 32.0).min(360.0)))
    };
    el().size(w, h).child(shown.absolute(0.0, 0.0)).child(words.absolute(0.0, 0.0))
}

/// A browser's or a computer's picture under a bar with its address or its name, and how wide it is.
pub(super) fn page_window(s: &App, cx: &mut Cx<App>, x: &Session, room: (f32, f32)) -> (El, f32) {
    let t = theme::of(cx);
    let (pw, ph) = size(s, x).unwrap_or((16, 10));
    let aspect = pw as f32 / ph.max(1) as f32;
    let under = below(t, x);
    let tall = room.1 - BAR - if under.is_some() { BELOW } else { 0.0 };
    let w = room.0.min(tall * aspect).max(160.0).floor();
    let size = (w, (w / aspect).round());
    let shown = picture(s, t, x, size);
    let shown = if hands::takes(s) { hands::on(shown, size, "The page") } else { shown };
    let window = col()
        .w(w)
        .radius(radius::MD)
        .fill(t.raised)
        .box_shadow(theme::ring(t.hairline))
        .box_shadow(theme::drop(1.0, 2.0, 0.0, rune::Color::BLACK.alpha(0.06)))
        .box_shadow(theme::drop(16.0, 36.0, -18.0, t.shadow))
        .child(bar(s, cx, x))
        .child(el().size(size.0, size.1).clip_corners([0.0, 0.0, radius::MD, radius::MD]).child(shown));
    (col().w_full().items_center().child(window).children(under), w)
}

fn bar(s: &App, cx: &mut Cx<App>, x: &Session) -> El {
    let t = theme::of(cx);
    let line = row()
        .w_full()
        .h(BAR)
        .px(8.0)
        .gap(8.0)
        .items_center()
        .border_sides([0.0, 0.0, 1.0, 0.0], t.hairline);
    let quiet = |words: String| text(words).font(theme::xs().mono()).color(t.quiet);
    match model::kind(x) {
        link::calls::screens::Kind::Mac => line.child(
            row()
                .grow(1.0)
                .gap(6.0)
                .center()
                .min_w(0.0)
                .child(icon(&icons::LAPTOP, 12.0, t.warning))
                .child(
                    text("Agents’ Mac · not your account: never type your own passwords here")
                        .font(theme::xs().medium())
                        .color(t.warning)
                        .truncate(),
                )
                .help(MAC_WARNING),
        ),
        link::calls::screens::Kind::Linux => {
            line.child(row().grow(1.0).center().child(quiet("Linux desktop".into())))
        }
        kind => {
            let me = &s.screens.sessions;
            if hands::takes(s) && model::is_page(x) && super::has(s, "browser_navigate") {
                return address(line, s, cx, x);
            }
            let url = me.live.as_ref().filter(|l| l.session == x.id).and_then(|l| l.url.as_deref());
            let url = match &me.replay {
                Some(replay) => replay.url(),
                None => url.filter(|u| *u != "about:blank" && !u.is_empty()),
            };
            let url = url.map(String::from);
            let note = me.replay.as_ref().map(replay::Replay::note);
            let note = note.map(|n| text(n).font(digits(theme::xs())).color(t.faint).nowrap().pr(4.0));
            line.child(match url {
                Some(url) => row().grow(1.0).min_w(0.0).center().child(quiet(url).truncate_middle().shrink().min_w(0.0).max_w(560.0)),
                None => row().grow(1.0).center().child(icon(kind_icon(kind), 12.0, t.faint)),
            })
            .children(note)
        }
    }
}

/// A page's own bar, for whoever has it: back, forward, again, and where to.
fn address(line: El, s: &App, cx: &mut Cx<App>, x: &Session) -> El {
    let t = theme::of(cx);
    let here = &s.screens.sessions.here;
    let go = |key: &'static str, glyph, label: &'static str, input: Input| {
        let id = x.id.clone();
        row()
            .size(20.0, 20.0)
            .center()
            .radius(radius::XS)
            .hover_fill(t.text.alpha(0.16))
            .role("button")
            .label(label)
            .help(label)
            .key(key)
            .focusable(true)
            .on_press(move |s: &mut App, tx: &mut Tx| {
                s.send(Ask::Input(id.clone(), input.clone()).into());
                tx.focus(PAGE, false);
            })
            .child(icon(glyph, 14.0, t.quiet))
    };
    let field = text_input(&here.address, theme::xs().mono().lh(20.0))
        .key(ADDRESS)
        .label("The page’s address")
        .placeholder("Type an address", t.quiet.alpha(0.6))
        .single_line()
        .color(if here.typing { t.text } else { t.quiet })
        .caret(t.text, t.link.alpha(0.28))
        .on_edit(|s: &mut App| &mut s.screens.sessions.here.address)
        .on_focus_change(|s: &mut App, on: bool, tx: &mut Tx| {
            if on {
                hands::let_go(s);
                // Once the click that brought the keys has put its caret down.
                s.screens.sessions.here.choose = true;
                tx.wake_after_key(crate::wake::SCREENS, Duration::ZERO);
            }
            s.screens.sessions.here.typing = on;
            if !on {
                known(s);
            }
        })
        .on_input_key(|s: &mut App, e: &KeyEvent, tx: &mut Tx| {
            let leave = e.key == Key::Escape;
            if leave {
                s.screens.sessions.here.typing = false;
                known(s);
                tx.focus(PAGE, false);
            }
            leave
        })
        .on_submit(submit)
        .grow(1.0)
        .min_w(0.0)
        .h(20.0)
        .ml(4.0)
        .px(8.0)
        .radius(radius::XS)
        .no_focus_ring()
        .fill(t.text.alpha(if here.typing { 0.12 } else { 0.06 }));
    line.gap(2.0)
        .child(go("page.back", &icons::ARROW_LEFT, "Back", Input::Back))
        .child(go("page.forward", &icons::ARROW_RIGHT, "Forward", Input::Forward))
        .child(go("page.reload", &icons::ROTATE_CW, "Reload", Input::Reload))
        .child(field)
}

/// The address is again the one the page is at.
pub(super) fn known(s: &mut App) {
    let me = &mut s.screens.sessions;
    let url = me.live.as_ref().and_then(|l| l.url.clone());
    addressed(&mut me.here, url.as_deref());
}

fn submit(s: &mut App, tx: &mut Tx) {
    let typed = model::address(&s.screens.sessions.here.address.text);
    s.screens.sessions.here.typing = false;
    match typed {
        Some(url) if hands::takes(s) => {
            if let Some(id) = s.screens.sessions.shown().map(|x| x.id.clone()) {
                s.send(Ask::Input(id, Input::Go(url)).into());
            }
        }
        _ => known(s),
    }
    tx.focus(PAGE, false);
}
