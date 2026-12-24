//! How Get started looks: sign-in's column carried on, with the bot and the title where it left them, and the steps
//! under them. The open step is the only filled surface.

use link::calls::models::Company as Theirs;
use link::calls::start::Company;
use link::model::Bot;
use rune::{Align, Cx, El, Icon, IntoTextStr, LineCap, Span, Tx, TxHandler, canvas, col, el, row, text, text_input};

use super::model::{self, Computer, Model, Run};
use super::{Here, Owner, Pay, RepoIs, STEPS, Shown, StartIs, State, Step, Trip};
use crate::State as App;
use crate::face::{self, Look, Mood};
use crate::glyph::{Glyph, glyph};
use crate::icons::{self, icon};
use crate::kit::{self, Kind, Selects};
use crate::screens::admin::money::money;
use crate::screens::newbot::merges_switch;
use crate::screens::{connections, models};
use crate::screens::settings::{self, Page};
use crate::screens::{Place, go};
use crate::shell;
use crate::theme::{self, QUICK, Theme, Weight, radius};

const FIND: &str = "start.find";
const COPY: &str = "start.copy";
/// How many repos fit without a search.
const FEW: usize = 6;
/// The reads are in by then, on most days: a word that it waits would only flash.
const PATIENCE: i64 = 400;
/// A start is slow from here on.
const SLOW: i64 = 5;

/// As GitHub gives it.
static GITHUB: Icon = Icon {
    name: "GitHub",
    view: 16.0,
    body: r#"<path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/>"#,
};

/// What the window's size makes of the page.
struct Room {
    /// Beside it, above and below it, and over the bot.
    side: f32,
    edge: f32,
    top: f32,
    /// Over the steps.
    steps: f32,
    /// Beside a step's words.
    pad: f32,
    /// Its words begin under its title.
    indent: f32,
}

fn room(cx: &Cx<App>) -> Room {
    let (w, h) = cx.window_size();
    let mut out = Room {
        side: 24.0,
        edge: 32.0,
        top: (h * 0.17).clamp(32.0, 200.0),
        steps: 32.0,
        pad: 16.0,
        indent: 32.0,
    };
    if w <= 560.0 {
        out = Room {
            side: 16.0,
            edge: 24.0,
            top: (h * 0.08).clamp(24.0, 80.0),
            pad: 12.0,
            indent: 0.0,
            ..out
        };
    }
    if h <= 760.0 {
        (out.edge, out.top, out.steps) = (16.0, 0.0, 16.0);
    }
    out
}

pub fn view(s: &App, cx: &mut Cx<App>) -> El {
    let t = theme::of(cx);
    let room = room(cx);
    let shown = super::shown(s);
    let (title, lead, steps, left) = match &shown {
        Shown::Unsure => ("Get started".into(), None, unsure(s, cx, t), 1),
        Shown::Owner(o) => {
            let lead = (o.open() == Step::Repo).then_some("Pick a repo for your first bot to work on.");
            let mut steps = Vec::new();
            for step in STEPS {
                steps.push(part(s, cx, t, &room, o, step));
            }
            ("Get started".into(), lead, steps, o.left())
        }
        Shown::Team => {
            let team = s.workspaces.iter().find(|w| w.id == s.workspace).map(|w| &*w.name);
            let title = team.map_or("Welcome".into(), |team| format!("Welcome to {team}"));
            let github = github(s, cx, t, &room);
            let left = usize::from(github.is_some() && super::account(s).is_none());
            (title, None, [bots(s, cx, t, &room)].into_iter().chain(github).collect(), left)
        }
    };
    let mut big = theme::xl().strong();
    big.tracking = -0.015;
    let look = Look::new("fleetd", "", "");
    let head = col()
        .w_full()
        .items_center()
        .child(face::bot(cx, &look, mood(&shown, s.screens.start.trip), 64.0).a11y_hidden())
        .child(text(title).font(big).color(t.text).role("heading").level(1).wrap().align(Align::Center).mt(16.0))
        .children(lead.map(|l| words(l, t.quiet).align(Align::Center).max_w(380.0).mt(8.0)));
    let (label, out): (_, fn(&mut App, &mut Tx)) = match left {
        0 => ("Back to the app", |s, _| s.turn(super::Screen::Chat)),
        _ => ("Skip for now", |s, _| super::skip(s)),
    };
    let foot = kit::button(cx, "start.skip", label, Kind::Quiet, out).build();
    let column = col()
        .w_full()
        .max_w(480.0)
        .pt(room.top)
        .child(head)
        .child(col().w_full().mt(room.steps).gap(4.0).role("list").children(steps))
        .child(row().w_full().justify_center().mt(24.0).child(foot));
    // Only the window's root is told of it, so it is seen here and followed up at the next tick.
    let front = cx.window_focused();
    if s.screens.start.front.replace(front) != front && front {
        s.screens.start.returned.set(true);
        cx.wake_at_unix(cx.unix_ms());
    }
    let page = col().w_full().items_center().px(room.side).py(room.edge).child(column);
    col()
        .key("start")
        .role("main")
        .w_full()
        .h_full()
        .fill(t.bg)
        .scroll(rune::ScrollSpec::default())
        .child(page)
}

fn mood(shown: &Shown, trip: Trip) -> Mood {
    let Shown::Owner(o) = shown else {
        return Mood::Idle;
    };
    match o.start {
        StartIs::Adding(..) => Mood::Working,
        StartIs::Pay(_) => Mood::Thinking,
        _ if o.model.testing() || trip != Trip::No => Mood::Thinking,
        _ if o.done(Step::Repo) && o.done(Step::Model) => Mood::Done,
        _ => Mood::Idle,
    }
}

fn words(words: impl IntoTextStr, color: rune::Color) -> El {
    text(words).font(theme::md()).color(color).wrap()
}

fn small(words: impl IntoTextStr, color: rune::Color) -> El {
    text(words).font(theme::sm()).color(color).wrap()
}

fn problem(t: &Theme, says: &str) -> El {
    kit::said(t, says, theme::sm(), t.danger).wrap().wrap_anywhere().selects(t).role("alert")
}

/// What it waits on.
fn waits(t: &Theme, mark: Glyph, says: impl IntoTextStr) -> El {
    let dots = row().center().w(14.0).h(20.0).child(glyph(t, mark, "start", 3.0));
    row().key("waits").w_full().gap(8.0).role("status").child(dots).child(words(says, t.quiet).grow(1.0).min_w(0.0))
}

/// Buttons in a line, on two when they must.
fn line(all: impl IntoIterator<Item = El>) -> El {
    row().w_full().flex_wrap().items_center().gap(8.0).children(all)
}

fn link(cx: &Cx<App>, key: &str, label: &str, press: impl Fn(&mut App, &mut Tx) + 'static) -> El {
    row().child(kit::button(cx, key, label, Kind::Link, press).build())
}

/// The whole of it is the button.
fn choice(t: &Theme, key: String, height: f32, press: TxHandler) -> El {
    row()
        .key(key)
        .w_full()
        .h(height)
        .px(8.0)
        .gap(12.0)
        .items_center()
        .radius(radius::SM)
        .hover_motion(QUICK, QUICK)
        .hover(t.hover)
        .press(t.selected)
        .role("button")
        .focusable(true)
        .on_press(press)
}

/// Rows whose words line up with the text over them, and whose box is wider.
fn rows(all: impl IntoIterator<Item = El>) -> El {
    col().mx(-8.0).children(all)
}

fn unsure(s: &App, cx: &Cx<App>, t: &'static Theme) -> Vec<El> {
    let until = s.screens.start.since + PATIENCE;
    if settings::parts::live(s) && cx.unix_ms() < until {
        cx.wake_at_unix(until);
        return Vec::new();
    }
    let says = match settings::parts::live(s) {
        true => "Looking at what this workspace has",
        false => "Not connected. This goes on once the workspace is back.",
    };
    vec![row().w_full().justify_center().child(row().child(waits(t, Glyph::Thinking, says)))]
}

/// A step: open with its words and controls, else its title and what it ended on.
fn part(s: &App, cx: &mut Cx<App>, t: &'static Theme, room: &Room, o: &Owner, step: Step) -> El {
    let open = o.open() == step;
    let done = o.done(step);
    let (key, title) = match step {
        Step::Repo => ("repo", "Pick a repo"),
        Step::Model => ("model", "Connect a model"),
        Step::Start => ("start", "Start"),
    };
    // One without a repo is passed, not done.
    let ticked = done && (step != Step::Repo || o.picked().is_some());
    let mark = row().center().size(20.0, 20.0).radius(10.0).a11y_hidden();
    let mark = if ticked {
        mark.fill(t.success.alpha(0.14)).child(tick(t.success, 12.0))
    } else {
        let n = (step as usize + 1).to_string();
        let n = text(n).font(theme::xs().weighing(open).features("'tnum' 1"));
        match open {
            true => mark.fill(t.accent_fill).child(n.color(t.on_accent)),
            false => mark.border(1.0, t.border).child(n.color(t.quiet)),
        }
    };
    let title = text(title)
        .font(theme::md().weighing(open))
        .color(if open || done { t.text } else { t.quiet })
        .role("heading")
        .level(2);
    let head = row().w_full().min_h(if open { 52.0 } else { 40.0 }).gap(12.0).items_center().child(mark).child(title);
    let head = if open { head } else { head.children(ended(cx, t, o, step)) };
    let out = col()
        .key(format!("start.{key}"))
        .role("listitem")
        .w_full()
        .px(room.pad)
        .radius(radius::CARD)
        .child(head);
    if !open {
        return out;
    }
    let body = match step {
        Step::Repo => repo(s, cx, t, o),
        Step::Model => model(s, cx, t, &o.model),
        Step::Start => start(s, cx, t, o),
    };
    let body = col().key(format!("start.{key}.body")).w_full().pl(room.indent).gap(12.0).children(body);
    out.pb(16.0).fill(t.group).child(body.transition(theme::fade()))
}

fn tick(color: rune::Color, size: f32) -> El {
    let shape = rune::Shape::new().view_box(24.0, 24.0).stroke_svg("M20 6 9 17l-5-5", 2.5 * size / 24.0, LineCap::Round, color);
    canvas(shape).size(size, size)
}

trait Weighing {
    fn weighing(self, strong: bool) -> Self;
}

impl Weighing for rune::TextStyle {
    fn weighing(self, strong: bool) -> Self {
        if strong { self.strong() } else { self }
    }
}

/// What a step ended on, with the way back to it.
fn ended(cx: &Cx<App>, t: &'static Theme, o: &Owner, step: Step) -> Option<El> {
    let (what, key, change): (String, _, fn(&mut App)) = match (step, &o.repo) {
        (Step::Repo, RepoIs::Picked(repo)) => {
            let what = repo.clone().unwrap_or_else(|| "No repo".into());
            (what, "start.repo.change", super::change_repo)
        }
        (Step::Model, _) if o.model.done() || o.model.later.is_some() => {
            (o.model.what(), "start.model.change", super::change_model)
        }
        _ => return None,
    };
    let what = text(what.clone()).font(theme::md()).color(t.quiet).truncate().help_when_truncated(what);
    // Once its bot is there, or on its way, another repo changes nothing.
    let fixed = step == Step::Repo && matches!(o.start, StartIs::Made | StartIs::Adding(..));
    let label = if step == Step::Repo { "Change the repo" } else { "Change the model" };
    let change = (!fixed).then(|| kit::button(cx, key, "Change", Kind::Link, move |s: &mut App, _: &mut Tx| change(s)));
    let change = change.map(|c| c.build().label(label));
    let end = row().grow(1.0).min_w(0.0).justify_end().items_center().gap(8.0);
    Some(end.child(what.min_w(0.0).shrink()).children(change))
}

// The repo.

fn repo(s: &App, cx: &Cx<App>, t: &'static Theme, o: &Owner) -> Vec<El> {
    let mine = &s.screens.start;
    let without = |s: &mut App, _: &mut Tx| super::pick(s, None);
    if o.repo == RepoIs::GitHub {
        let signed = super::account(s).is_some();
        let says = match signed {
            true => "Signed in to GitHub. No repositories connected.",
            false => "Choose on GitHub which repositories fleetd may work on.",
        };
        let none = kit::button(cx, "start.without", "Start without a repo", Kind::Quiet, without).tall().build();
        if mine.trip != Trip::No {
            let mut out = at_github(cx, t, mine.trip);
            out.push(line([none]));
            return out;
        }
        let label = if signed { "Choose repositories" } else { "Connect GitHub" };
        let connect = |s: &mut App, _: &mut Tx| super::to_github(s, false);
        let connect = kit::button(cx, "start.github", label, Kind::Primary, connect).icon(&GITHUB).tall();
        let connect = connect.disabled(!settings::parts::live(s)).build();
        let wrong = mine.trip_wrong.as_deref().map(|why| problem(t, why).key("start.github.wrong"));
        return [words(says, t.quiet)].into_iter().chain(wrong).chain([line([connect, none])]).collect();
    }
    // Which of them fleetd's app reaches.
    let to_github = |label| {
        if mine.trip != Trip::No {
            return col().w_full().gap(8.0).children(at_github(cx, t, mine.trip));
        }
        let wrong = mine.trip_wrong.as_deref().map(|why| problem(t, why).key("start.github.wrong"));
        let more = link(cx, "start.choose", label, |s, _| super::to_github(s, true));
        col().w_full().gap(8.0).children(wrong).child(more)
    };
    let mut out = Vec::new();
    let query = &mine.query.text;
    let repos = mine.repos.as_ref();
    let all = repos.map_or(&[][..], |r| &r.all);
    if all.len() > FEW {
        out.push(find(t, &mine.query));
    }
    let reading = repos.is_none();
    let hits: Vec<_> = all.iter().filter(|r| model::matches(r, query)).take(FEW).collect();
    if reading && settings::parts::live(s) {
        out.push(waits(t, Glyph::Thinking, "Reading your repositories"));
    } else if reading {
        out.push(waits(t, Glyph::Thinking, "Not connected. Your repositories show once the workspace is back."));
    } else if let Some(why) = repos.and_then(|r| r.problem.as_deref()) {
        out.push(problem(t, why));
        out.push(link(cx, "start.repos.again", "Try again", |s, _| super::repos_again(s)));
    } else if all.is_empty() && o.cloud {
        let says = words("Signed in to GitHub. No repositories connected.", t.quiet);
        out.push(col().w_full().child(says).child(to_github("Choose repositories")));
    } else if all.is_empty() {
        let says = "No repositories on this workspace's machines yet, and GitHub's command line lists none. Clone one \
                    into `~/src`, or start without one.";
        out.push(kit::said(t, says, theme::md(), t.quiet).wrap());
    } else if hits.is_empty() {
        out.push(words(format!("No repository matches “{}”.", query.trim()), t.quiet).role("status"));
    }
    let picks = hits.into_iter().enumerate().map(|(i, r)| {
        let full = r.full();
        let from = r.owner.len() + 1;
        let press = full.clone();
        let press = TxHandler::new(move |s: &mut App, _: &mut Tx| super::pick(s, Some(&press)));
        let name = text(full.clone())
            .spans(vec![Span::new(0, from).color(t.quiet)])
            .font(theme::md())
            .color(t.text)
            .truncate()
            .help_when_truncated(full.clone())
            .grow(1.0)
            .min_w(0.0);
        let label = if r.at.is_empty() { full } else { format!("{full}, {}", r.at) };
        let at = text(r.at.clone()).font(theme::xs()).color(t.quiet);
        choice(t, format!("start.repo.{i}"), 32.0, press).label(label).child(name).child(at)
    });
    let none = choice(t, "start.without".into(), 32.0, TxHandler::new(without))
        .label("Start without a repo")
        .gap(8.0)
        .child(icon(&icons::PLUS, 14.0, t.quiet))
        .child(text("Start without a repo").font(theme::md()).color(t.quiet));
    out.push(rows(picks.chain([none])));
    match repos {
        Some(r) if !o.cloud && r.no_github => {
            let says = "GitHub isn't connected, so only the repos on your machines are listed. It's needed before the \
                        first pull request.";
            out.push(small(says, t.quiet));
            out.push(link(cx, "start.hosts", "Connect GitHub", |s, _| super::to_settings(s, Page::Hosts)));
        }
        Some(r) if r.cut => out.push(small("Only your most recently pushed repositories are listed.", t.quiet)),
        Some(_) if o.cloud && !all.is_empty() => out.push(to_github("Not listed? Choose more on GitHub")),
        _ => {}
    }
    out
}

/// The trip to GitHub, which goes on in the browser.
fn at_github(cx: &Cx<App>, t: &'static Theme, trip: Trip) -> Vec<El> {
    let (says, label, key, press): (_, _, _, fn(&mut App, &mut Tx)) = match trip {
        Trip::Repos { .. } => (
            "Choose the repositories on GitHub, open in your browser, then come back here.",
            "Open GitHub again",
            "start.github.again",
            |s, _| super::to_github(s, true),
        ),
        _ => (
            "Waiting for GitHub. The sign-in is open in your browser.",
            "Cancel",
            "start.github.cancel",
            |s, _| super::not_to_github(s),
        ),
    };
    vec![waits(t, Glyph::Thinking, says), link(cx, key, label, press)]
}

fn find(t: &'static Theme, query: &rune::TextEdit) -> El {
    let field = text_input(query, theme::md())
        .key(FIND)
        .label("Find a repository")
        .single_line()
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .placeholder("Find a repository", t.faint)
        .on_edit(|s: &mut App| &mut s.screens.start.query)
        .w_full()
        .h(36.0)
        .pl(32.0)
        .pr(12.0)
        .py(8.0)
        .radius(10.0)
        .fill(t.raised)
        .border(1.0, t.field_border)
        .hover_border(t.field_border_hover)
        .focus_border(t.field_border_focus)
        .focus_ring(3.0, 0.0, t.field_border_focus.alpha(if t.dark { 0.3 } else { 0.22 }))
        .focus_ring_always();
    let glass = icon(&icons::SEARCH, 14.0, t.faint).absolute(11.0, 11.0);
    el().w_full().h(36.0).child(field).child(glass)
}

// The model.

fn model(s: &App, cx: &mut Cx<App>, t: &'static Theme, m: &Model) -> Vec<El> {
    let choose = models::Choose {
        picked: m.connected().map(theirs),
        run: |s, c| super::use_model(s, Some(ours(c))),
        // A sign-in needs a computer to run on, and there is none before the payment; a key doesn't.
        later: if m.later_ok { Some(|s, c| super::after(s, ours(c))) } else { None },
    };
    let mut out = vec![col().w_full().children(models::companies(s, cx, Some(choose)))];
    let connected = m.connected();
    if connected.is_some() || m.endpoint.is_some() {
        let go = move |s: &mut App, _: &mut Tx| super::use_model(s, connected);
        out.push(line([kit::button(cx, "start.model.go", "Continue", Kind::Primary, go).tall().build()]));
    } else if m.later_ok {
        let says = "To sign in with your plan, pick the company now: the sign-in comes after checkout. A key works at once.";
        out.push(small(says, t.quiet));
    }
    out
}

/// The company as the page of models has it, and back.
fn theirs(c: Company) -> Theirs {
    Theirs::of(c.word()).unwrap_or(Theirs::Claude)
}

fn ours(c: Theirs) -> Company {
    let mut all = Company::ALL.into_iter();
    all.find(|o| o.word() == c.id()).unwrap_or(Company::Claude)
}

// Start.

fn start(s: &App, cx: &Cx<App>, t: &'static Theme, o: &Owner) -> Vec<El> {
    let mut out = Vec::new();
    if let Some(repo) = o.picked() {
        out.push(words(format!("Your bot reads {repo} and says hello in chat."), t.text).wrap_anywhere());
        let toggle: fn(&mut App, &mut Tx) = |s, _| s.screens.start.merges = !s.screens.start.merges;
        if o.start != StartIs::Made {
            out.push(merges_switch(cx, "start.merges", " on GitHub", s.screens.start.merges, toggle));
        }
    }
    out.extend(runs(s, cx, t, &o.run));
    let live = settings::parts::live(s);
    match &o.start {
        StartIs::Adding(what, since) => {
            let now = cx.unix_ms();
            let past = (now - since) / 1000;
            cx.wake_at_unix(since + (past + 1) * 1000);
            let says = match past {
                SLOW.. => format!("Starting {what} · {past} s"),
                _ => format!("Starting {what}"),
            };
            out.push(waits(t, Glyph::Working, says));
            return out;
        }
        StartIs::Pay(Pay::Waiting) => {
            out.push(waits(t, Glyph::Thinking, "Waiting for your payment. Checkout is open in your browser."));
            let again = kit::button(cx, "start.pay", "Open checkout again", Kind::Quiet, |s: &mut App, _: &mut Tx| {
                super::start(s);
            });
            out.push(line([again.tall().disabled(!live).build(), own(cx)]));
            return out;
        }
        StartIs::Made => {
            let go = kit::button(cx, "start.chat", "Open the chat", Kind::Primary, |s: &mut App, _: &mut Tx| {
                s.turn(super::Screen::Chat);
            });
            out.push(line([go.tall().build()]));
            return out;
        }
        StartIs::Todo(why) => out.extend(why.as_deref().map(|why| problem(t, why))),
        StartIs::Pay(_) => {}
    }
    let opening = o.start == StartIs::Pay(Pay::Opening);
    let buying = matches!(o.run, Run::Buy { .. });
    let blocked = match &o.run {
        Run::Buy { may, .. } => !may,
        run => !run.ready(),
    };
    if blocked {
        return out;
    }
    if !live {
        out.push(small("Not connected. You can start once the workspace is back.", t.warning).role("status"));
    }
    let label = match &o.start {
        _ if opening => "Opening checkout…",
        _ if buying => "Subscribe and start",
        StartIs::Todo(Some(_)) => "Try again",
        _ if o.picked().is_none() => "Start chatting",
        _ => "Start",
    };
    let go = kit::button(cx, "start.go", label, Kind::Primary, |s: &mut App, _: &mut Tx| super::start(s));
    let go = go.tall().disabled(opening || !live).build();
    out.push(line([go].into_iter().chain((buying && !opening).then(|| own(cx)))));
    out
}

fn own(cx: &Cx<App>) -> El {
    let press = |s: &mut App, _: &mut Tx| super::own(s, true);
    kit::button(cx, "start.own", "Use my own computer, free", Kind::Quiet, press).tall().build()
}

/// Where it runs.
fn runs(s: &App, cx: &Cx<App>, t: &'static Theme, run: &Run) -> Vec<El> {
    let group = |all: Vec<El>| vec![col().w_full().gap(8.0).children(all)];
    match run {
        Run::Fleetd(what) => vec![small(format!("Runs on {} · {what}", model::COMPUTERS), t.quiet)],
        Run::Machine => vec![small("Runs on your machines", t.quiet)],
        Run::Own { computer, fleetd } => {
            let mut all = place(s, cx, t, computer);
            if *fleetd {
                all.push(link(cx, "start.fleetds", "Use fleetd's computers instead", |s, _| super::own(s, false)));
            }
            group(all)
        }
        Run::Buy { plans, picked, currency, may, stopped } => {
            let mut all = vec![small("It runs on fleetd's computers, on a plan:", t.quiet)];
            all.extend(stopped.as_ref().map(|why| small(why.clone(), t.warning).role("status")));
            let cards = plans.iter().map(|p| plan(cx, t, p, currency, p.key == *picked, *may));
            all.push(row().w_full().gap(8.0).role("radiogroup").label("Plan").children(cards));
            if let Some(p) = plans.iter().find(|p| p.key == *picked) {
                let time = money(p.credits as i64, currency);
                all.push(small(format!("Includes {time} of computer time a month. Cancel any time."), t.quiet));
            }
            if !may {
                all.push(small("An owner or admin of the workspace picks a plan.", t.quiet));
                return group(all);
            }
            let business = s.screens.start.business;
            if business {
                all.push(small("Stripe asks for your VAT number, business name and address.", t.quiet));
            }
            let label = match business {
                true => "Buying as a person",
                false => "Buying for a business? Add your VAT number",
            };
            let flip = |s: &mut App, _: &mut Tx| s.screens.start.business = !s.screens.start.business;
            all.push(link(cx, "start.business", label, flip));
            group(all)
        }
    }
}

fn plan(cx: &Cx<App>, t: &'static Theme, p: &link::calls::admin::Offer, currency: &str, on: bool, may: bool) -> El {
    let key = p.key.clone();
    let press = TxHandler::new(move |s: &mut App, _: &mut Tx| {
        let key = key.clone();
        super::keep(s, |k| k.plan = Some(key));
    });
    let price = format!("{} a month", money(p.price as i64, currency));
    let agents = p.agents.map(|n| format!("{n} agents"));
    let label = [Some(p.name.clone()), Some(price.clone()), agents.clone()];
    let label: Vec<_> = label.into_iter().flatten().collect();
    let card = col()
        .key(format!("start.plan.{}", p.key))
        .grow(1.0)
        .flex_basis(0.0)
        .min_w(0.0)
        .px(12.0)
        .py(8.0)
        .gap(2.0)
        .radius(radius::CARD)
        .role("radio")
        .label(label.join(", "))
        .checked(on)
        .hover_motion(QUICK, QUICK)
        .child(text(p.name.clone()).font(theme::md().strong()).color(t.text).truncate())
        .child(small(price, t.quiet))
        .children(agents.map(|a| small(a, t.quiet)));
    let card = match on {
        // Drawn inside, so that the words stay where they are when it is picked.
        true => card.fill(t.raised).border(1.5, t.accent),
        false => card.border(1.0, t.hairline).hover(t.hover),
    };
    if !may {
        return card.disabled(true);
    }
    let _ = cx;
    card.focusable(true).on_press(press)
}

/// A computer of the person's own.
fn place(s: &App, cx: &Cx<App>, t: &'static Theme, computer: &Computer) -> Vec<El> {
    let mine = &s.screens.start;
    let warning = |says: String| words(says, t.warning).role("status");
    match computer {
        Computer::Ready { name, .. } => {
            let says = words(format!("Runs on {name}"), t.text).grow(1.0).min_w(0.0);
            return vec![row().w_full().items_center().gap(8.0).child(tick(t.success, 14.0)).child(says)];
        }
        Computer::Offline(name) => {
            return vec![
                warning(format!("{name} is offline. Turn it on, or start fleetd on it.")),
                waits(t, Glyph::Thinking, format!("Waiting for {name}")),
            ];
        }
        Computer::Unusable { name, why } => {
            return vec![
                warning(format!("{name} joined, but agents can't run there yet.")),
                kit::said(t, why, theme::md(), t.quiet).wrap().wrap_anywhere().selects(t),
                waits(t, Glyph::Thinking, format!("Waiting for {name} to be ready")),
            ];
        }
        Computer::Line => {}
    }
    let this = if cfg!(target_os = "macos") { "this Mac" } else { "this computer" };
    if mine.here == Here::Opened {
        let says = "The terminal is installing fleetd and joining. This page moves on by itself when it has.";
        // Closed too early, it never joins.
        let again = |s: &mut App, _: &mut Tx| s.screens.start.here = Here::Todo;
        return vec![
            waits(t, Glyph::Thinking, format!("Connecting {this}")),
            words(says, t.quiet),
            link(cx, "start.here.again", "Closed the terminal? Start over", again),
        ];
    }
    let opening = mine.here == Here::Opening;
    let label = if opening { "Opening a terminal…".into() } else { format!("Connect {this}") };
    let press = |s: &mut App, _: &mut Tx| super::here(s);
    let here = kit::button(cx, "start.here", label, Kind::Primary, press).tall();
    let here = here.disabled(opening || !settings::parts::live(s)).build();
    let failed = match &mine.here {
        Here::Failed(why) => Some(problem(t, why)),
        _ => None,
    };
    let here = col().w_full().gap(8.0).pb(12.0).child(line([here])).children(failed);
    let mut out = vec![
        here,
        el().w_full().h(1.0).fill(t.hairline),
        small("Or paste this in a terminal on another Mac or Linux computer of yours.", t.quiet).pt(4.0),
    ];
    match &mine.line {
        Some(Ok(join)) => out.extend([joins(cx, t, join, mine), waits(t, Glyph::Thinking, "Waiting for it to connect")]),
        Some(Err(why)) => out.push(problem(t, why)),
        None => out.push(waits(t, Glyph::Thinking, "Making the command to paste")),
    }
    out
}

/// The line that joins a computer, to take from here.
fn joins(cx: &Cx<App>, t: &'static Theme, join: &str, mine: &State) -> El {
    let whole = join.to_string();
    let label = if mine.copied.as_deref() == Some(join) { "Copied" } else { "Copy" };
    let copy = kit::button(cx, COPY, label, Kind::Secondary, move |s: &mut App, tx: &mut Tx| {
        tx.copy(whole.clone());
        s.screens.start.copied = Some(whole.clone());
    });
    row()
        .w_full()
        .items_center()
        .gap(12.0)
        .pl(12.0)
        .pr(8.0)
        .py(8.0)
        .radius(radius::ROW)
        .fill(t.raised)
        .border(1.0, t.hairline)
        .child(
            text(join.to_string())
                .font(theme::sm().mono())
                .color(t.text)
                .wrap()
                .wrap_anywhere()
                .selects(t)
                .grow(1.0)
                .min_w(0.0),
        )
        .child(copy.build())
}

// Someone who joined, or a workspace that runs.

fn bots(s: &App, cx: &Cx<App>, t: &'static Theme, room: &Room) -> El {
    let title = text("Open a bot").font(theme::md().strong()).color(t.text).role("heading").level(2);
    let now = s.shell.now.unwrap_or_else(|| cx.unix_ms());
    let all = s.bots.iter().map(|b| bot(s, t, b, now));
    let new = s.bots.is_empty().then(|| {
        let press = |s: &mut App, tx: &mut Tx| go(s, Place::NewBot, tx);
        choice(t, "start.new".into(), 32.0, TxHandler::new(press))
            .label("New bot")
            .gap(8.0)
            .child(icon(&icons::PLUS, 14.0, t.quiet))
            .child(text("New bot").font(theme::md()).color(t.quiet))
    });
    col()
        .key("start.bots")
        .w_full()
        .px(room.pad)
        .pb(16.0)
        .radius(radius::CARD)
        .fill(t.group)
        .child(row().w_full().h(52.0).items_center().child(title))
        .child(rows(all.chain(new)))
}

/// The person's own account on GitHub, where the bots work on repositories of it.
fn github(s: &App, cx: &Cx<App>, t: &'static Theme, room: &Room) -> Option<El> {
    let mine = &s.screens.start;
    let hosted = mine.facts.fleet.iter().flat_map(|f| &f.bots).flat_map(|b| &b.repos).any(|r| r.key.is_some());
    let app = connections::github(s).is_some_and(|g| g.app.is_some());
    if !settings::cloud(s) || !hosted || !app {
        return None;
    }
    let me = super::account(s);
    let title = text("Connect GitHub").font(theme::md()).color(if me.is_some() { t.text } else { t.quiet });
    let end = match (me, mine.trip) {
        (Some(me), _) => {
            let name = text(me.login.clone()).font(theme::md()).color(t.quiet).truncate();
            row().min_w(0.0).items_center().gap(8.0).child(tick(t.success, 12.0)).child(name)
        }
        (None, Trip::No) => {
            let press = |s: &mut App, _: &mut Tx| super::to_github(s, false);
            let connect = kit::button(cx, "start.github", "Connect", Kind::Secondary, press).icon(&GITHUB);
            connect.disabled(!settings::parts::live(s)).build().label("Connect GitHub")
        }
        (None, _) => {
            let press = |s: &mut App, _: &mut Tx| super::not_to_github(s);
            let waits = text("In your browser").font(theme::md()).color(t.quiet).role("status");
            let cancel = kit::button(cx, "start.github.cancel", "Cancel", Kind::Link, press);
            row().items_center().gap(8.0).child(waits).child(cancel.build())
        }
    };
    let head = row().w_full().min_h(40.0).items_center().gap(12.0);
    let head = head.child(title.role("heading").level(2).grow(1.0).min_w(0.0)).child(end);
    let wrong = mine.trip_wrong.as_deref().map(|why| problem(t, why).key("start.github.wrong").pb(12.0));
    Some(col().key("start.team.github").role("listitem").w_full().px(room.pad).child(head).children(wrong))
}

fn portrait(s: &App, t: &Theme, b: &Bot) -> El {
    let own = s.screens.chat.pictures.portrait(b.picture.as_ref(), 24.0);
    own.unwrap_or_else(|| {
        let look = Look::new(&b.id.to_string(), &b.color, &b.shape);
        face::worn(t, &look, shell::mood(b), 24.0).a11y_hidden()
    })
}

fn bot(s: &App, t: &'static Theme, b: &Bot, now: i64) -> El {
    let says = model::quiet(b, now);
    let id = b.id.clone();
    let press = TxHandler::new(move |s: &mut App, _: &mut Tx| s.open_chat(id.clone(), None));
    let name = text(b.title.clone()).font(theme::md().medium()).color(t.text);
    let name = name.truncate().help_when_truncated(b.title.clone()).grow(1.0).min_w(0.0);
    choice(t, format!("start.bot.{}", b.id), 40.0, press)
        .label(format!("{}, {says}", b.title))
        .child(portrait(s, t, b))
        .child(name)
        .child(text(says).font(theme::xs()).color(t.quiet))
}
