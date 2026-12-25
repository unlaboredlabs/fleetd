//! A recording of a screen that is over: its bar to play it by, what was done in it step by step, and the page as it
//! was after any of them.

use std::time::{Duration, Instant};

use link::calls::screens::{Ask, File, FrameBox, Session};
use link::conn::CallError;
use rune::{
    Color, Cx, Drag, El, GrowthSpec, Key, KeyEvent, Mods, Phase, ScrollSpec, Shape, Tx, canvas_with, col, el, memo, row, text,
};

use super::dom::{Outline, Row};
use super::film::Film;
use super::{live, own};
use super::model::{self, Stands};
use super::step::{Does, Tone};
use super::tape::{Known, Tape, Told};
use super::wall::{self, digits};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{Kind, button, icon_button};
use crate::theme::{self, Theme, Weight, radius};

const SPEEDS: [(f32, &str); 3] = [(1.0, "1×"), (2.0, "2×"), (4.0, "4×")];
/// How often a recording without a video moves on.
const BEAT: Duration = Duration::from_millis(100);
/// What Left and Right move by.
const NUDGE: f64 = 1000.0;
/// The bar under the picture, and the space above it.
const BAR: f32 = 28.0;
const ABOVE: f32 = 12.0;
/// The steps stand beside the picture from this width on, and under it below.
const BESIDE: f32 = 640.0;
const GAP: f32 = 12.0;
/// As narrow as a bar still has room for all of it.
const LEAST: f32 = 440.0;

const SCRUB: &str = "replay.scrub";
const STEPS: &str = "replay.steps";
const PAGE: &str = "replay.page";
const BACK: &str = "replay.back";

/// The size of its picture, and how much of it is here in hundredths.
type Seen = (Option<(u32, u32)>, Option<u32>);

pub(super) struct Replay {
    tape: Tape,
    /// Its video, if it has one: then that one's clock leads.
    film: Option<Film>,
    /// Why the video isn't seen: it can't be played here, or none of it could be read.
    pub broken: Option<&'static str>,
    /// What the window last showed of the video.
    seen: Seen,
    pub known: Known,
    /// Why one of its files can't be read, until it can.
    why: Vec<(File, CallError)>,
    /// How long it is, in ms.
    pub length: f64,
    /// Where it is, in ms.
    pub at: f64,
    /// When it last moved on by itself, while it plays.
    plays: Option<Instant>,
    speed: f32,
    /// A thumb that is let go plays on.
    resume: bool,
    /// The list of its steps is open.
    pub steps: bool,
    /// The step whose page is read in the list's place.
    pub page: Option<usize>,
    /// The step the list last came to by itself.
    reached: Option<usize>,
}

fn file(x: &Session, file: &File) -> bool {
    x.files.iter().any(|f| f.file == *file)
}

fn video(x: &Session) -> Option<File> {
    [File::Mp4, File::Video].into_iter().find(|f| file(x, f))
}

/// Whether a screen has anything to play.
fn plays(x: &Session) -> bool {
    Stands::of(x) == Stands::Ended && (file(x, &File::Actions) || file(x, &File::Dom) || video(x).is_some())
}

impl Replay {
    fn new(s: &App, x: &Session) -> Replay {
        let waker = s.screens.chat.pictures.waker.clone();
        let tape = Tape::new(&x.id, waker.clone());
        let film = video(x).map(|of| {
            ask(s, &x.id, of.clone());
            Film::new(of, waker)
        });
        for of in [File::Actions, File::Dom] {
            if file(x, &of) { ask(s, &x.id, of) } else { tape.without(&of) }
        }
        Replay {
            tape,
            broken: None,
            seen: Seen::default(),
            known: Known::default(),
            why: Vec::new(),
            length: x.ended.map_or(0, |e| (e.0 - x.started.0).max(0)) as f64,
            at: 0.0,
            plays: None,
            speed: 1.0,
            resume: false,
            // Without a video they are all there is to see.
            steps: film.is_none(),
            page: None,
            reached: None,
            film,
        }
    }

    /// Its video, while that can be seen.
    pub fn film(&self) -> Option<&Film> {
        self.film.as_ref().filter(|_| self.broken.is_none())
    }

    fn reel(&mut self) -> Option<&mut Film> {
        self.film.as_mut().filter(|_| self.broken.is_none())
    }

    /// Without its video, its steps are what there is to see.
    fn breaks(&mut self, why: &'static str) {
        (self.broken, self.steps) = (Some(why), true);
        self.plays = self.plays.map(|_| Instant::now());
    }

    /// The last step done by now.
    pub fn step(&self) -> Option<usize> {
        self.known.steps.partition_point(|s| s.at as f64 <= self.at).checked_sub(1)
    }

    /// Where the step was done whose page is read, as its browser measures.
    pub fn mark(&self) -> Option<&FrameBox> {
        self.known.steps.get(self.page?)?.place.as_ref()
    }

    /// When a person had it, in ms.
    fn yours(&self) -> Vec<(f64, f64)> {
        let mut all: Vec<(f64, f64)> = Vec::new();
        let mut from = None;
        for step in &*self.known.steps {
            match step.does {
                Does::Take => from = from.or(Some(step.at as f64)),
                Does::HandBack => all.extend(from.take().map(|from| (from, step.at as f64))),
                _ => {}
            }
        }
        all.extend(from.map(|from| (from, self.length)));
        all
    }

    /// The page's address by now: of the step's page, or of a later one that was read before the next step.
    pub fn url(&self) -> Option<&str> {
        let of = self.known.steps[..self.step()? + 1].iter().rev().find_map(|s| s.page);
        let read = self.known.pages.iter().rposition(|p| p.at as f64 <= self.at);
        let page = if self.page.is_some() { of } else { of.max(read) };
        Some(self.known.pages[page?].url.as_str()).filter(|u| !u.is_empty() && *u != "about:blank")
    }

    /// What is seen, in a few words.
    pub fn note(&self) -> String {
        if let Some(step) = self.page.and_then(|i| self.known.steps.get(i)) {
            return format!("The page at {}", model::elapsed(step.at as i64));
        }
        let yours = self.yours().iter().any(|(from, to)| (*from..*to).contains(&self.at));
        if yours { "You had the page" } else { "Recording" }.into()
    }

    /// Follows its video. Says whether the window looks different.
    fn watch(&mut self) -> bool {
        let Some(film) = self.reel() else { return false };
        if let Some(why) = film.failed() {
            self.breaks(why);
            return true;
        }
        let (moved, plays) = (film.moved(), film.plays);
        let seen = (film.size(), film.loaded().map(|part| (part * 100.0) as u32));
        let mut news = std::mem::replace(&mut self.seen, seen) != seen;
        if let Some((at, ended)) = moved {
            let at = if ended { self.length } else { at.min(self.length) };
            news |= std::mem::replace(&mut self.at, at) != at;
            news |= plays != self.plays.is_some();
            self.plays = self.plays.filter(|_| plays);
        }
        news
    }

    /// Some of it is still on its way.
    fn comes(&self) -> bool {
        !self.known.whole || self.film.as_ref().is_some_and(|f| f.loaded().is_some())
    }

    fn to(&mut self, at: f64) {
        self.at = at.clamp(0.0, self.length);
        self.plays = self.plays.map(|_| Instant::now());
        let at = self.at;
        if let Some(film) = self.reel() {
            film.seek(at);
        }
    }

    fn play(&mut self, on: bool) {
        if on && self.at >= self.length {
            self.to(0.0);
        }
        self.plays = on.then(Instant::now);
        if let Some(film) = self.reel() {
            film.play(on);
        }
    }
}

fn ask(s: &App, session: &str, file: File) {
    let read = Ask::Read {
        session: session.into(),
        file,
        from: 0,
        whole: true,
    };
    s.send(read.into());
}

fn at(s: &mut App) -> Option<&mut Replay> {
    s.screens.sessions.replay.as_mut()
}

/// Reads the open one's recording once it has one, and none any more that isn't shown.
pub(super) fn sync(s: &mut App, shows: bool) {
    let open = s.screens.sessions.shown().filter(|x| shows && plays(x));
    let same = |r: &Replay| open.is_some_and(|x| x.id == r.tape.session);
    if s.screens.sessions.replay.as_ref().is_some_and(same) {
        return;
    }
    let next = open.map(|x| Replay::new(s, x));
    if let Some(was) = std::mem::replace(&mut s.screens.sessions.replay, next)
        && was.comes()
    {
        for file in [Some(File::Actions), Some(File::Dom), was.film.as_ref().map(|f| f.file.clone())].into_iter().flatten() {
            let session = was.tape.session.clone();
            s.send(Ask::Stop { session, file }.into());
        }
    }
}

pub(super) fn came(s: &mut App, session: &str, file: &File, at: u64, total: u64, bytes: Vec<u8>) {
    let me = s.screens.sessions.replay.as_mut();
    let Some(r) = me.filter(|r| r.tape.session == session) else {
        return;
    };
    match &mut r.film {
        Some(film) if film.file == *file => {
            let first = !film.begun();
            film.add(at, total, bytes);
            if first {
                film.rate(r.speed);
                if r.at > 0.0 {
                    film.seek(r.at);
                }
                film.play(r.plays.is_some());
            }
        }
        _ => r.tape.add(file, at, total, bytes),
    }
}

pub(super) fn unread(s: &mut App, session: &str, file: File, why: CallError) {
    let me = s.screens.sessions.replay.as_mut();
    if let Some(r) = me.filter(|r| r.tape.session == session) {
        // What came of it is still worth seeing.
        match &r.film {
            Some(film) if film.file == file => {
                film.over();
                if !film.begun() {
                    r.breaks("Its video isn’t here.");
                }
            }
            _ => r.tape.without(&file),
        }
        r.why.retain(|(of, _)| *of != file);
        r.why.push((file, why));
    }
}

/// Waits for what was read, for a picture of the window or a test.
pub(super) fn settle(s: &mut App) {
    if let Some(r) = at(s) {
        r.tape.settle();
        r.known = r.tape.known();
    }
}

/// At each wake. Says whether the window looks different, and how soon it will again.
pub(super) fn tick(s: &mut App, tx: &mut Tx) -> (bool, Option<Duration>) {
    let here = own::here(s, tx.window_key());
    let Some(r) = at(s) else {
        return (false, None);
    };
    let mut news = r.tape.news();
    if news {
        r.known = r.tape.known();
        let last = r.known.steps.last().map_or(0.0, |s| s.at as f64);
        r.length = if r.length == 0.0 { last } else { r.length };
    }
    news |= r.watch();
    if let Some(since) = r.plays.filter(|_| r.film().is_none()) {
        let now = Instant::now();
        let gone = now.duration_since(since);
        if gone + Duration::from_millis(5) >= BEAT {
            r.at = (r.at + gone.as_secs_f64() * 1000.0 * f64::from(r.speed)).min(r.length);
            r.plays = (r.at < r.length).then_some(now);
            news = true;
        }
    }
    let step = r.step();
    // Its list follows in the window it is in: the other one leaves that to it.
    if here && r.steps && r.page.is_none() && r.reached != step && !r.known.steps.is_empty() {
        r.reached = step;
        if let Some(step) = step {
            tx.scroll_into_view_in(STEPS, row_key(step));
        }
    }
    let soon = match r.film() {
        Some(film) => film.soon(BEAT),
        None => r.plays.map(|since| BEAT.saturating_sub(since.elapsed())),
    };
    (news, soon)
}

fn wake(tx: &mut Tx) {
    tx.wake_after_key(crate::wake::SCREENS, Duration::ZERO);
}

fn seek(s: &mut App, to: f64, tx: &mut Tx) {
    if let Some(r) = at(s) {
        close(r);
        r.to(to);
        wake(tx);
    }
}

fn toggle(s: &mut App, tx: &mut Tx) {
    if let Some(r) = at(s) {
        close(r);
        r.play(r.plays.is_none());
        wake(tx);
    }
}

fn close(r: &mut Replay) -> bool {
    r.reached = r.reached.filter(|_| r.page.is_none());
    r.page.take().is_some()
}

/// Closes the page that is read, if one is.
pub(super) fn back(s: &mut App, tx: &mut Tx) -> bool {
    let closed = at(s).is_some_and(close);
    if closed {
        wake(tx);
    }
    closed
}

fn open(s: &mut App, step: usize, tx: &mut Tx) {
    show(s, step);
    tx.focus_when_shown(BACK, false);
    tx.scroll_into_view_in(PAGE, "target");
}

/// Shows the page of a step, in the list's place.
pub(super) fn show(s: &mut App, step: usize) {
    let Some(r) = at(s) else { return };
    r.play(false);
    r.to(r.known.steps.get(step).map_or(0.0, |s| s.at as f64));
    (r.steps, r.page) = (true, Some(step));
    r.tape.open(step);
}

fn row_key(step: usize) -> String {
    format!("step.{step}")
}

pub(super) fn view(s: &App, r: &Replay, cx: &mut Cx<App>, x: &Session, (w, h): (f32, f32)) -> El {
    let beside = w >= BESIDE;
    let list = if beside { (w * 0.34).max(240.0).floor() } else { w };
    let (pw, ph) = match r.steps {
        false => (w, h),
        true if beside => (w - list - GAP, h),
        true => (w, ((h - GAP) * 0.6).floor()),
    };
    let why: Vec<_> = r.why.iter().map(|(file, why)| failed(cx, file, why)).collect();
    let over = why.len() as f32 * (BAR + 8.0);
    let room = (pw, (ph - ABOVE - BAR - over).max(80.0));
    let (picture, wide) = if model::is_phone(model::kind(x)) {
        (super::phone::view(s, cx, x, room), 0.0)
    } else {
        live::page_window(s, cx, x, room)
    };
    let wide = wide.max(LEAST).min(pw);
    let bar = bar(cx, r, x, wide).w(wide);
    let player = col()
        .w(pw)
        .h(ph)
        .items_center()
        .child(picture)
        .children(why.into_iter().map(|w| w.mt(8.0)))
        .child(bar.mt(ABOVE));
    if !r.steps {
        return player;
    }
    let side = match r.page.and_then(|i| Some((i, r.known.steps.get(i)?))) {
        Some((i, step)) => page(cx, r, i, step),
        None => steps(cx, r),
    };
    let side = side.w(list).h(if beside { h } else { h - ph - GAP });
    let whole = if beside { row().items_start() } else { col() };
    whole.w(w).h(h).gap(GAP).child(player).child(side)
}

fn failed(cx: &Cx<App>, file: &File, why: &CallError) -> El {
    let t = theme::of(cx);
    let what = match file {
        File::Actions => "its steps",
        File::Dom => "its pages",
        _ => "its video",
    };
    let words = format!("Couldn’t read {what} from the workspace: {}", wall::reason(why));
    let of = file.clone();
    let again = move |s: &mut App, tx: &mut Tx| {
        let Some(r) = at(s) else { return };
        r.why.retain(|(file, _)| *file != of);
        match r.film.as_mut().filter(|f| f.file == of) {
            Some(film) => {
                film.again();
                (r.broken, r.steps) = (None, false);
            }
            None => r.tape.again(&of),
        }
        let session = r.tape.session.clone();
        ask(s, &session, of.clone());
        wake(tx);
    };
    row()
        .h(BAR)
        .gap(8.0)
        .items_center()
        .role("alert")
        .child(text(words).font(theme::sm()).color(t.danger).truncate().min_w(0.0))
        .child(button(cx, format!("replay.again.{}", file.as_str()), "Try again", Kind::Secondary, again).build())
}

fn bar(cx: &Cx<App>, r: &Replay, x: &Session, wide: f32) -> El {
    let t = theme::of(cx);
    let on = r.plays.is_some();
    let (glyph, word) = if on { (&icons::PAUSE, "Pause") } else { (&icons::PLAY, "Play") };
    let play = icon_button(cx, "replay.play", glyph, word, BAR, toggle).help(word);
    let time = format!("{} / {}", model::elapsed(r.at as i64), model::elapsed(r.length as i64));
    let speeds = SPEEDS.map(|(speed, word)| {
        let chosen = r.speed == speed;
        let one = row()
            .key(format!("replay.speed.{speed}"))
            .h(20.0)
            .px(6.0)
            .center()
            .radius(radius::XS)
            .role("button")
            .label(format!("Play at {word}"))
            .a11y_selected(chosen)
            .focusable(true)
            .on_press(move |s: &mut App, _: &mut Tx| {
                if let Some(r) = at(s) {
                    r.speed = speed;
                    if let Some(film) = r.film() {
                        film.rate(speed);
                    }
                }
            });
        let style = digits(theme::xs());
        if chosen {
            one.fill(t.raised)
                .box_shadow(theme::ring(t.hairline))
                .child(text(word).font(style.medium()).color(t.text))
        } else {
            one.hover_group().child(text(word).font(style).color(t.quiet).group_color(t.text))
        }
    });
    let speeds = row()
        .padding(2.0)
        .gap(1.0)
        .radius(radius::SM)
        .fill(t.hover)
        .role("group")
        .label("Speed")
        .children(speeds);
    let kind = if r.steps { Kind::Secondary } else { Kind::Quiet };
    let list = |s: &mut App, tx: &mut Tx| {
        if let Some(r) = at(s) {
            r.steps = !r.steps;
            (r.page, r.reached) = (None, None);
            wake(tx);
        }
    };
    // The line between them keeps its length on a narrow bar.
    let steps = if wide < LEAST {
        icon_button(cx, "replay.list", &icons::LIST_ORDERED, "Steps", BAR, list)
    } else {
        button(cx, "replay.list", "Steps", kind, list).icon(&icons::LIST_ORDERED).build()
    };
    let help = if r.steps { "Hide the steps" } else { "What was done in it, step by step" };
    let save = r.film.as_ref().map(|film| {
        let word = "Save its video";
        let here = film.loaded().is_none();
        let button = icon_button(cx, "replay.save", &icons::DOWNLOAD, word, BAR, save).help(word);
        if here { button } else { button.opacity(0.4) }
    });
    row()
        .h(BAR)
        .gap(8.0)
        .items_center()
        .child(play)
        .child(scrub(t, r, model::is_phone(model::kind(x))))
        .child(text(time).font(digits(theme::xs())).color(t.quiet).nowrap())
        .child(speeds)
        .child(steps.a11y_selected(r.steps).help(help))
        .children(save)
}

/// Keeps its video in a file, once all of it is here.
fn save(s: &mut App, tx: &mut Tx) {
    let me = &s.screens.sessions;
    let film = me.replay.as_ref().and_then(|r| r.film.as_ref());
    let (Some(film), Some(x)) = (film, me.shown()) else { return };
    match film.whole() {
        Some((bytes, ext)) => {
            let of = if x.purpose.is_empty() { model::kind_word(model::kind(x)) } else { &x.purpose };
            let name = super::shot::name(of, x.started.0, ext);
            super::shot::save(&name, &bytes.into(), tx);
        }
        None => s.toast = Some(crate::kit::Toast::new("Its video is still coming", "It can be saved once all of it is here.")),
    }
}

/// Where it is, on a line with a mark for each step and a net over what a person did.
fn scrub(t: &'static Theme, r: &Replay, phone: bool) -> El {
    let whole = r.length.max(1.0);
    let part = move |ms: f64| (ms / whole).clamp(0.0, 1.0) as f32;
    let now = part(r.at);
    let here = r.film().and_then(Film::loaded).unwrap_or_default() as f32;
    let ticks: Vec<f32> = r.known.steps.iter().map(|s| part(s.at as f64)).collect();
    let yours: Vec<_> = r.yours().into_iter().map(|(a, b)| (part(a), part(b))).collect();
    let (tw, th) = if phone { (10.0, 16.0) } else { (3.0, 14.0) };
    let line = canvas_with(move |[w, h], _| {
        let middle = h / 2.0;
        // The thumb's middle never leaves the line.
        let x = |part: f32| (tw / 2.0 + part * (w - tw)).round();
        let shape = Shape::new();
        let shape = slab(shape, (0.0, middle - 2.0), (w, 4.0), 2.0, t.hairline);
        let shape = slab(shape, (0.0, middle - 2.0), (x(here), 4.0), 2.0, t.hairline);
        let mut shape = slab(shape, (0.0, middle - 2.0), (x(now), 4.0), 2.0, t.quiet);
        for (from, to) in &yours {
            shape = net(shape, (x(*from), middle - 5.0), (x(*to) - x(*from), 10.0), t.text.alpha(0.5));
        }
        for tick in &ticks {
            shape = slab(shape, (x(*tick) - 0.5, middle - 5.0), (1.0, 10.0), 0.0, t.faint);
        }
        if phone {
            let around = (x(now) - tw / 2.0 - 2.0, middle - th / 2.0 - 2.0);
            shape = slab(shape, around, (tw + 4.0, th + 4.0), 5.0, t.raised);
        }
        slab(shape, (x(now) - tw / 2.0, middle - th / 2.0), (tw, th), if phone { 3.0 } else { 1.5 }, t.text)
    });
    el().key(SCRUB)
        .grow(1.0)
        .min_w(80.0)
        .h(BAR)
        .radius(radius::XS)
        .role("slider")
        .label(if phone {
            "Where in the recording. Left and right step one picture, space plays or pauses."
        } else {
            "Where in the recording. Left and right move one second, space plays or pauses."
        })
        .a11y_value(format!("{} of {}", model::elapsed(r.at as i64), model::elapsed(r.length as i64)))
        .range_value(r.at, 0.0, r.length)
        .range_step(NUDGE)
        .focusable(true)
        .press_on_down()
        .on_set_value(seek)
        .on_step(move |s: &mut App, steps: i32, tx: &mut Tx| {
            let frames = |r: &&mut Replay| phone && steps.abs() == 1 && r.film().is_some();
            if let Some(r) = at(s).filter(frames) {
                close(r);
                r.play(false);
                if let Some(film) = r.reel() {
                    film.step(steps);
                }
                return wake(tx);
            }
            let to = at(s).map(|r| r.at + NUDGE * f64::from(steps));
            if let Some(to) = to {
                seek(s, to, tx);
            }
        })
        .on_step_limit(|s: &mut App, end: bool, tx: &mut Tx| {
            let to = at(s).map_or(0.0, |r| if end { r.length } else { 0.0 });
            seek(s, to, tx);
        })
        .on_drag(move |s: &mut App, d: &mut Drag, tx: &mut Tx| {
            let part = f64::from(((d.x - tw / 2.0) / (d.w - tw).max(1.0)).clamp(0.0, 1.0));
            let Some(r) = at(s) else { return };
            if d.phase == Phase::Down {
                tx.focus(SCRUB, false);
                r.resume = r.plays.is_some();
                r.play(false);
            }
            let to = part * r.length;
            if d.phase == Phase::Up {
                let on = std::mem::take(&mut r.resume) && r.at < r.length;
                r.play(on);
                return wake(tx);
            }
            seek(s, to, tx);
        })
        .on_key(|s: &mut App, e: &KeyEvent, tx: &mut Tx| {
            let space = e.mods == Mods::default() && matches!(&e.key, Key::Text(t) if t == " ");
            if space {
                toggle(s, tx);
            }
            space
        })
        .child(line.absolute(0.0, 0.0).w_full().h_full())
}

pub(super) fn slab(shape: Shape, (x, y): (f32, f32), (w, h): (f32, f32), round: f32, color: Color) -> Shape {
    if w <= 0.0 {
        return shape;
    }
    let r = round.min(w / 2.0).min(h / 2.0);
    if r <= 0.0 {
        return shape.fill_crisp(vec![[x, y], [x + w, y], [x + w, y + h], [x, y + h]], color);
    }
    let corners = [(x + w - r, y + r, -90.0), (x + w - r, y + h - r, 0.0), (x + r, y + h - r, 90.0), (x + r, y + r, 180.0)];
    let arc = |(cx, cy, from): (f32, f32, f32)| {
        (0..=4).map(move |i| {
            let a = (from + 22.5 * i as f32).to_radians();
            [cx + r * a.cos(), cy + r * a.sin()]
        })
    };
    shape.fill(corners.into_iter().flat_map(arc).collect::<Vec<_>>(), color)
}

/// Every other square of two points.
fn net(mut shape: Shape, (x, y): (f32, f32), (w, h): (f32, f32), color: Color) -> Shape {
    for i in 0..(w / 2.0).max(1.0) as usize {
        for j in (i % 2..(h / 2.0) as usize).step_by(2) {
            shape = slab(shape, (x + 2.0 * i as f32, y + 2.0 * j as f32), (2.0, 2.0), 0.0, color);
        }
    }
    shape
}

fn tone(t: &Theme, tone: Tone) -> Color {
    match tone {
        Tone::Plain => t.text,
        Tone::Quiet => t.quiet,
        Tone::Warning => t.warning,
        Tone::Danger => t.danger,
    }
}

fn steps(cx: &Cx<App>, r: &Replay) -> El {
    let t = theme::of(cx);
    let count = r.known.steps.len();
    let head = row()
        .w_full()
        .h(BAR)
        .px(8.0)
        .gap(6.0)
        .items_center()
        .border_sides([0.0, 0.0, 1.0, 0.0], t.hairline)
        .child(text("Steps").font(theme::xs().strong()).color(t.quiet).role("heading"))
        .children((count > 0).then(|| text(count.to_string()).font(digits(theme::xs())).color(t.faint)));
    let side = col().child(head);
    if count == 0 {
        let failed = r.why.iter().any(|(file, _)| *file == File::Actions);
        let words = if r.known.whole { "Nothing was written down of what was done in it." } else { "Reading its steps…" };
        let words = text(words).font(theme::xs()).color(t.quiet).wrap().padding(8.0).role("status");
        return side.children((!failed).then_some(words));
    }
    let (rev, now) = (r.known.rev, r.step());
    let build = move |s: &App, i: usize| {
        let known = s.screens.sessions.replay.as_ref().and_then(|r| r.known.steps.get(i));
        let Some(step) = known else { return el() };
        memo(row_key(i), (rev, now == Some(i), t.dark), || one(t, i, step, now == Some(i)))
    };
    let list = col()
        .w_full()
        .role("list")
        .growth(GrowthSpec::default())
        .virtual_rows(count, 28.0, |_: &App, i| row_key(i).into(), build)
        .virtual_rows_version((u64::from(rev) << 32) | now.map_or(0, |n| n as u64 + 1));
    side.child(
        col()
            .key(STEPS)
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .pt(4.0)
            .scroll(ScrollSpec { stick_bottom: false })
            .child(list),
    )
}

/// The words of a step, with the key it was a login by.
fn words(t: &Theme, step: &Told, strong: bool) -> El {
    let style = if strong { theme::xs().medium() } else { theme::xs() };
    let line = text(step.line.words.clone()).font(style).color(tone(t, step.line.tone)).wrap().shrink().min_w(0.0);
    let key = (step.does == Does::Login).then(|| el().pt(2.0).child(icon(&icons::KEY_ROUND, 12.0, t.quiet)));
    row().grow(1.0).min_w(0.0).gap(4.0).items_start().children(key).child(line.max_lines(2))
}

fn one(t: &'static Theme, i: usize, step: &Told, now: bool) -> El {
    let at = step.at;
    let time = text(model::elapsed(at as i64))
        .font(digits(theme::xs()))
        .color(if now { t.text } else { t.faint })
        .align(rune::Align::End)
        .w(36.0);
    let said = words(t, step, now || step.by_person);
    let seek_to = move |s: &mut App, tx: &mut Tx| {
        if let Some(r) = self::at(s) {
            // The row is where the pointer is already.
            r.reached = Some(i);
        }
        seek(s, at as f64, tx);
    };
    let page = step.page.map(|_| {
        let label = format!("The page at {}", model::elapsed(at as i64));
        row()
            .key(format!("page.{i}"))
            .size(22.0, 22.0)
            .center()
            .radius(radius::XS)
            .hover_fill(t.text.alpha(0.1))
            .role("button")
            .label(label)
            .help("The page at this step")
            .focusable(true)
            .on_press(move |s: &mut App, tx: &mut Tx| open(s, i, tx))
            .child(icon(&icons::LIST_TREE, 13.0, if now { t.quiet } else { t.faint }))
    });
    let line = row()
        .key(row_key(i))
        .w_full()
        .px(8.0)
        .py(3.0)
        .gap(8.0)
        .items_start()
        .radius(radius::SM)
        .role("button")
        .a11y_selected(now)
        .focusable(true)
        .on_press(seek_to)
        .child(time)
        .child(said)
        .children(page);
    let line = if now { line.fill(t.selected) } else { line.hover_fill(t.hover) };
    if step.target.is_empty() { line } else { line.help(step.target.clone()) }
}

/// The page as it was after a step, a line for each thing on it.
fn page(cx: &Cx<App>, r: &Replay, i: usize, step: &Told) -> El {
    let t = theme::of(cx);
    let list = |s: &mut App, tx: &mut Tx| {
        back(s, tx);
    };
    let head = row()
        .w_full()
        .h(BAR)
        .gap(4.0)
        .items_center()
        .child(button(cx, BACK, "Steps", Kind::Quiet, list).icon(&icons::CHEVRON_LEFT).build())
        .child(
            text(format!("The page at {}", model::elapsed(step.at as i64)))
                .font(digits(theme::xs()).strong())
                .color(t.quiet)
                .role("heading"),
        );
    let said = row()
        .w_full()
        .padding(8.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], t.hairline)
        .child(words(t, step, false));
    let page = r.known.open.as_ref().filter(|(of, _)| *of == i).map(|(_, page)| page);
    let body = match page {
        None => el(),
        Some(page) if page.rows.is_empty() => {
            text("The page had nothing to read.").font(theme::xs()).color(t.quiet).padding(8.0)
        }
        Some(page) => tree(t, page, step),
    };
    col()
        .on_key(|s: &mut App, e: &KeyEvent, tx: &mut Tx| e.key == Key::Escape && back(s, tx))
        .child(head)
        .child(said)
        .child(
            col()
                .key(PAGE)
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .py(4.0)
                .scroll(ScrollSpec { stick_bottom: false })
                .child(body),
        )
}

fn did(step: &Told) -> Option<&'static str> {
    Some(match step.does {
        Does::Click => "clicked",
        Does::Type => "typed in",
        Does::Login => "filled",
        Does::Read => "read",
        Does::Wait => "waited for",
        _ => return None,
    })
}

fn tree(t: &'static Theme, page: &Outline, step: &Told) -> El {
    let first = page.targets.first().copied();
    let lines = page.rows.iter().enumerate().map(|(i, line)| {
        let hit = page.targets.contains(&i);
        let el = item(t, line, step, hit);
        if first == Some(i) { el.key("target") } else { el }
    });
    col().w_full().role("list").label("The page’s structure").children(lines)
}

fn item(t: &Theme, line: &Row, step: &Told, hit: bool) -> El {
    let style = theme::xs().mono();
    let style = if hit { style.medium() } else { style };
    let quiet = |words: String, color| text(words).font(style).color(color).nowrap();
    let hidden = line.secret.then(|| {
        let vault = hit && step.does == Does::Login;
        let words = if vault { "from the vault" } else { "hidden" };
        row()
            .gap(4.0)
            .items_center()
            .shrink()
            .min_w(0.0)
            .child(icon(&icons::KEY_ROUND, 11.0, t.faint))
            .child(text(words).font(theme::xs()).color(t.faint).truncate().shrink().min_w(0.0))
    });
    let name = line.name.as_ref().map(|n| text(format!("“{n}”")).font(style).color(t.text).wrap().shrink().min_w(0.0));
    let value = line.value.as_ref().map(|v| text(v.clone()).font(style).color(t.faint).truncate().shrink().min_w(24.0));
    let did = did(step).filter(|_| hit && !line.secret).map(|did| {
        let word = text(did).font(theme::xs().medium()).color(t.text).nowrap();
        el().grow(1.0).min_w(0.0).child(row().w_full().justify_end().child(word))
    });
    let row = row()
        .w_full()
        .pl(8.0 + 14.0 * line.depth.min(12) as f32)
        .pr(8.0)
        .py(2.0)
        .gap(8.0)
        .items_start()
        .radius(radius::XS)
        .child(quiet(line.role.clone(), t.quiet))
        .children(name)
        .children(value)
        .children(hidden)
        .children(did);
    if hit { row.fill(t.selected) } else { row }
}
