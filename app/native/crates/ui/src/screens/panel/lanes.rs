//! Over the composer: a capsule with what the bot does for the person now and how many agents it has in play, and the
//! card that it opens: a row for each of them, what wants attention first.

use link::calls::agents::{Agent, Lane, Pr, Role, Spark, Status};
use link::model::BotId;
use rune::{Align, Color, Cx, El, ScrollSpec, Shape, Side, Tx, canvas, col, el, row, text};

use super::look::Look;
use super::words::{self, On, Tone};
use super::{Tab, list, simple};
use crate::State as App;
use crate::glyph::{Glyph, glyph_in};
use crate::kit::{dot, said};
use crate::screens::chat::capsule;
use crate::screens::{Place, Screen, go, plan, shown};
use crate::theme::{self, Weight, radius};

pub const PILL: &str = "lanes";
const CARD: &str = "lanes.card";
/// The row over the composer that the pill stands in: the card stands on it.
pub const BAND: &str = "chat.band";

const WIDE: f32 = 600.0;
const HIGH: f32 = 420.0;
/// A card less wide than this leaves the models to the rows' tooltips: beside them no title would fit.
const MODELS: f32 = 420.0;
/// A longer model's name is cut.
const MODEL: f32 = 150.0;
const TOOK: f32 = 56.0;

/// The buckets of an agent's last work that its mark draws, each of this many ms.
const COLS: usize = 8;
const BUCKET: i64 = 2000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Group {
    Attention,
    Working,
    Waiting,
}

impl Group {
    fn word(self) -> &'static str {
        match self {
            Group::Attention => "Needs attention",
            Group::Working => "Working",
            Group::Waiting => "Waiting",
        }
    }
}

/// An agent as the card has it.
struct One<'a> {
    agent: &'a Agent,
    group: Group,
    /// What it does or waits for, in a few words, and whole.
    doing: String,
    whole: String,
    model: &'a str,
    /// Of its one pull request's checks, how many are done.
    checks: Option<(u64, u64)>,
    /// At work since, or waiting since.
    since: Option<i64>,
    thinking: bool,
}

/// How far a pull request is that an agent waits for, by where the train has it.
fn merge(lane: &Lane, wait: Option<&str>, prs: &[Pr]) -> Option<String> {
    let waits = match lane.status {
        Status::Idle => words::ci_waits(lane.reason.as_deref()),
        _ => Vec::new(),
    };
    let place = |number, pr: Option<&Pr>| words::merge_words(number, pr.map(|p| &*p.state), pr.and_then(|p| p.place));
    match (&waits[..], &lane.pr) {
        // Another repository may have one of the same number.
        ([one], _) if one.on == On::Merge => {
            let number = one.pr?;
            Some(place(number, prs.iter().find(|p| one.is_of(p))))
        }
        ([], Some(pr)) if wait == Some(&*format!("#{} to merge", pr.number)) => Some(place(pr.number, Some(pr))),
        _ => None,
    }
}

fn one<'a>(s: &App, agent: &'a Agent, prs: &[Pr], now: i64) -> One<'a> {
    let lane = &agent.lane;
    let line = list::line(s, lane);
    let working = words::at_work(&lane.status);
    let tone = line.clone().at(now).tone;
    let group = match (&lane.status, tone) {
        (Status::Waiting | Status::Stalled, _) | (_, Tone::Warning | Tone::Danger) => Group::Attention,
        _ if working => Group::Working,
        _ => Group::Waiting,
    };
    let doing = if working {
        words::doing(lane, &line)
    } else {
        let wait = words::wait_words(lane, &line);
        merge(lane, wait.as_deref(), prs).or(wait).unwrap_or(line.words.clone())
    };
    let live = lane.live.as_ref();
    let paused = || {
        let now = live.and_then(|l| l.now.as_ref()).filter(|_| lane.status == Status::Parked);
        now.map(|n| n.since.0)
    };
    One {
        agent,
        group,
        doing,
        whole: line.whole(),
        model: words::ran_name(lane.model_name.as_deref(), lane.model.as_deref()),
        checks: words::checks_done(lane.reason.as_deref().filter(|_| lane.status == Status::Idle)),
        since: if working {
            lane.started.map(|t| t.0)
        } else {
            line.since.or(lane.waiting.map(|t| t.0)).or_else(paused)
        },
        thinking: line.thinking,
    }
}

/// The open bot's agents, in the card's order.
fn all<'a>(s: &'a App, bot: &BotId, now: i64) -> Vec<One<'a>> {
    let prs = s.screens.panel.prs.as_ref().filter(|(of, _)| of == bot);
    let prs = prs.map_or(&[][..], |(_, prs)| prs);
    let agents = list::mine(s, bot).into_iter();
    let mut out: Vec<One> = agents.map(|a| one(s, a, prs, now)).collect();
    out.sort_by_key(|o| o.group);
    out
}

#[cfg(test)]
pub fn ids(s: &App) -> Vec<String> {
    let all = all(s, s.open.as_ref().expect("a bot"), 0);
    all.into_iter().map(|o| o.agent.lane.id.clone()).collect()
}

/// The pull requests the agents are on, the lowest number first.
fn on<'a>(s: &'a App, bot: &BotId) -> Vec<&'a Pr> {
    let agents = list::mine(s, bot);
    let is = |lane: &Lane, pr: &Pr| {
        let checks = matches!(lane.role, Role::Reviewer | Role::Verifier | Role::Qa);
        let own = !checks && pr.task.is_some() && lane.task == pr.task;
        own || lane.pr.as_ref().is_some_and(|p| p.number == pr.number && p.repo == pr.repo)
    };
    let prs = s.screens.panel.prs.iter().filter(|(of, _)| of == bot);
    let mut out: Vec<&Pr> = prs
        .flat_map(|(_, prs)| prs)
        .filter(|pr| agents.iter().any(|a| is(&a.lane, pr)))
        .collect();
    out.sort_by_key(|p| (p.number, &p.repo));
    out.dedup_by_key(|p| (p.number, &p.repo));
    out
}

/// What each of the last buckets held as of `now`: an agent gone quiet runs down to nothing.
fn work(spark: &Spark, now: i64) -> [u32; COLS] {
    let gone = usize::try_from((now - spark.end.0) / BUCKET).unwrap_or(0).min(COLS);
    let mut out = [0; COLS];
    let held = spark.samples.iter().rev().take(COLS - gone);
    for (i, sample) in held.enumerate() {
        out[COLS - 1 - gone - i] = *sample;
    }
    out
}

/// Three rows of cells, each column lit from the bottom: a call is worth 16, a word or two less.
fn strip(color: Color, work: [u32; COLS]) -> El {
    let mut shape = Shape::new();
    for (x, sample) in work.into_iter().enumerate() {
        let lit = match sample {
            0 => 0,
            1..16 => 1,
            16..32 => 2,
            _ => 3,
        };
        for y in 0..3 {
            let on = 3 - y <= lit;
            let at = [x as f32 * 4.0, y as f32 * 4.0, 3.0, 3.0];
            shape = shape.rect(at, color.alpha(if on { 1.0 } else { 0.1 }));
        }
    }
    canvas(shape).size(31.0, 11.0).a11y_hidden()
}

/// One row of cells, as many lit as are done.
fn steps(color: Color, (done, total): (u64, u64)) -> El {
    let part = done.min(total) as f32 / total.max(1) as f32;
    let lit = (part * COLS as f32).round() as usize;
    let shape = (0..COLS).fold(Shape::new(), |shape, x| {
        let alpha = if x < lit { 0.85 } else { 0.22 };
        shape.rect([x as f32 * 4.0, 0.0, 3.0, 3.0], color.alpha(alpha))
    });
    canvas(shape).size(31.0, 3.0).a11y_hidden()
}

/// The mark of agents at work, held still: none works.
fn still(color: Color) -> El {
    let shape = (0..9).fold(Shape::new(), |shape, i| {
        let at = [(i % 3) as f32 * 4.0, (i / 3) as f32 * 4.0, 3.0, 3.0];
        shape.rect(at, color.alpha(if i % 2 == 1 { 1.0 } else { 0.3 }))
    });
    canvas(shape).size(11.0, 11.0).a11y_hidden()
}

/// A name cut once in its middle, so that its start and its extension both show.
fn cut(name: &str, most: usize) -> String {
    let count = name.chars().count();
    if count <= most {
        return name.into();
    }
    let head = (most - 1).div_ceil(2);
    let start = name.chars().take(head);
    let end = name.chars().skip(count - (most - 1 - head));
    start.chain(['…']).chain(end).collect()
}

fn capital(words: &str) -> String {
    let mut chars = words.chars();
    chars.next().map_or(String::new(), |c| c.to_uppercase().chain(chars).collect())
}

/// What the bot does for the person now, with a file's or a command's name apart, when its words say more than its
/// avatar's motion; nothing on a turn of its own, nor while it stands in the reply's place and says so there.
fn step(s: &App, bot: &BotId) -> Option<(String, Option<String>)> {
    let chat = &s.screens.chat;
    let works = s.bots.iter().any(|b| b.id == *bot && b.working);
    if !works || !chat.own || chat.beside.row() {
        return None;
    }
    let lead = s.screens.panel.lead(bot)?;
    let live = lead.live.as_ref().and_then(|l| l.now.as_ref())?;
    let line = list::line(s, lead);
    let bare = ["working", "thinking", "writing"].contains(&&*line.words) && line.machine.is_none();
    (live.activity.kind != "starting" && !bare).then(|| (capital(&line.words), line.machine))
}

fn warning<'a>(s: &'a App, bot: &BotId) -> Option<&'a str> {
    s.turns.get(bot)?.warning.as_deref().filter(|w| !w.is_empty())
}

/// How many messages the bot's agents wrote to each other, in words.
fn letters(s: &App, bot: &BotId) -> Option<String> {
    let (of, count) = s.screens.panel.letters.as_ref()?;
    let count = *count;
    let what = if count == 1 { "DM" } else { "DMs" };
    (of == bot && count > 0).then(|| format!("{} {what} between agents", words::grouped(count)))
}

/// The capsule in the band over the composer, which is `wide`; `beside` another one that needs its room.
pub fn pill(s: &App, cx: &mut Cx<App>, wide: f32, beside: bool) -> Option<El> {
    let mine = &s.screens.panel;
    mine.composer.set(wide);
    let bot = s.open.as_ref()?;
    let t = theme::of(cx);
    // A simple bot's panel says nothing of agents, so its chat doesn't either.
    let (agents, warning) = if simple::is(s) { Default::default() } else { (list::mine(s, bot), warning(s, bot)) };
    let step = step(s, bot);
    if agents.is_empty() && warning.is_none() && step.is_none() {
        return None;
    }
    let word = if agents.len() == 1 { "agent" } else { "agents" };
    let mut label: Vec<String> = Vec::new();
    let small = |words: String, color: Color| text(words).font(theme::xs()).color(color).nowrap();
    let step = step.map(|(words, machine)| {
        let whole = machine.as_ref().map_or(words.clone(), |m| format!("{words} {m}"));
        let most = if beside || wide < 480.0 { 16 } else { 32 };
        let says = match &machine {
            Some(m) => said(t, &format!("{words} `{}`", cut(m, most)), theme::xs(), t.text),
            None => small(words, t.text),
        };
        label.push(whole);
        says.truncate().min_w(0.0).shrink()
    });
    let fleet = (!agents.is_empty()).then(|| {
        let busy = agents.iter().any(|a| words::at_work(&a.lane.status));
        let mark = if busy { glyph_in(t.text, Glyph::AtWork, PILL, 3.0) } else { still(t.text) };
        let count = agents.len().to_string();
        label.push(format!("{count} {word}"));
        row()
            .items_center()
            .gap(3.0)
            .child(mark.mr(3.0))
            .child(small(count, t.text).font(theme::xs().features("'tnum' 1")))
            .child(small(word.into(), t.quiet))
    });
    let red = warning.map(|_| {
        // Beside others the dot is enough; alone it would say nothing.
        let says = label.is_empty().then(|| small("Checks fail on main".into(), t.text));
        label.push("checks fail on main".into());
        row().items_center().gap(6.0).child(dot(t.danger_fill, 7.0)).children(says)
    });
    let opens = any(s);
    let el = capsule(t, row())
        .key(PILL)
        .label(label.join(", "))
        .h(28.0)
        .px(12.0)
        .gap(12.0)
        .min_w(0.0)
        .children(step)
        .children(fleet)
        .children(red);
    if !opens {
        return Some(el.role("status"));
    }
    let el = if mine.card { el.border(1.0, t.glass_edge_open) } else { el };
    Some(
        el.role("button")
            .focusable(true)
            .expanded(mine.card)
            .focus_ring(2.0, -2.0, t.focus)
            .on_press(|s: &mut App, tx: &mut Tx| {
                s.screens.panel.card = !s.screens.panel.card;
                tx.animated();
            }),
    )
}

/// Whether the card, once open, has anything to show.
pub fn any(s: &App) -> bool {
    let has = |bot| !list::mine(s, bot).is_empty() || warning(s, bot).is_some() || letters(s, bot).is_some();
    shown(s) == Screen::Chat && !simple::is(s) && s.open.as_ref().is_some_and(has)
}

fn follow(place: Place) -> impl Fn(&mut App, &mut Tx) {
    move |s, tx| {
        s.screens.panel.card = false;
        go(s, place.clone(), tx);
    }
}

/// "on #9, #10 and #11", each of them the way to it, and at the end the way to the whole list.
fn head(look: &Look, bot: &BotId, prs: &[&Pr]) -> El {
    let t = look.t;
    let quiet = |words: &str| text(words.to_string()).font(theme::xs()).color(t.quiet).nowrap();
    let link = |key: String, el: El, color: Color| {
        row()
            .key(key)
            .role("link")
            .focusable(true)
            .radius(radius::XS)
            .focus_ring(2.0, 1.0, t.focus)
            .hover_group()
            .child(el.color(color).group_color(t.text).nowrap())
    };
    let mut says = row().items_center().min_w(0.0);
    if prs.is_empty() {
        says = says.child(quiet("Agents"));
    } else {
        let named = if prs.len() > 4 { 3 } else { prs.len() };
        let rest = prs.len() - named;
        says = says.child(quiet("on\u{a0}"));
        for (i, pr) in prs[..named].iter().enumerate() {
            if i > 0 {
                let last = rest == 0 && i + 1 == named;
                says = says.child(quiet(if last { "\u{a0}and\u{a0}" } else { ",\u{a0}" }));
            }
            let place = Place::Pull(bot.clone(), pr.repo.clone(), pr.number);
            let name = text(format!("#{}", pr.number)).font(theme::xs().medium());
            let name = link(format!("lanes.pr.{}.{}", pr.repo, pr.number), name, t.text);
            says = says.child(name.on_press(follow(place)));
        }
        if rest > 0 {
            says = says.child(quiet(&format!("\u{a0}and {rest} more")));
        }
    }
    let every = link("lanes.all".into(), text("All agents").font(theme::xs()), t.faint);
    let every = every
        .help("Open the agents list in the panel")
        .on_press(follow(Place::Tab(bot.clone(), Tab::Agents)));
    row()
        .w_full()
        .min_h(28.0)
        .items_center()
        .justify_between()
        .gap(12.0)
        .px(12.0)
        .pt(4.0)
        .child(says)
        .child(every)
}

/// What the card's rows share.
struct Columns {
    doing: f32,
    /// None: there is no room for the models.
    model: Option<f32>,
}

fn lane(look: &Look, at: &Columns, bot: &BotId, one: &One) -> El {
    let (t, lane) = (look.t, &one.agent.lane);
    let took = one.since.map(|since| look.now - since);
    let mark = match one.group {
        Group::Attention => {
            let state = list::mark(&lane.status, one.thinking, false);
            // A warning isn't yet a wait for the person: only that is a whole block.
            glyph_in(t.warning, state, &lane.id, 2.0)
        }
        group => {
            let spark = lane.live.as_ref().and_then(|l| l.spark.as_ref());
            let work = spark.map(|s| work(s, look.now)).filter(|w| w.iter().any(|n| *n > 0));
            match (group, work, one.checks) {
                (Group::Working, Some(work), _) => strip(t.text, work),
                (Group::Working, None, _) => glyph_in(t.text, Glyph::AtWork, &lane.id, 3.0),
                (_, _, Some(checks)) => steps(t.quiet, checks),
                _ => glyph_in(t.quiet, Glyph::OnYou, &lane.id, 3.0),
            }
        }
    };
    let small = |words: String, color: Color| text(words).font(look.figures(theme::xs())).color(color).truncate().min_w(0.0);
    let title = if one.group == Group::Waiting { t.text.alpha(0.78) } else { t.text };
    let mut whole = one.whole.clone();
    if let Some((done, total)) = one.checks {
        whole += &format!(", {done} of {total} done");
    }
    if let Some(took) = took {
        let took = words::waited_words(took);
        whole += &match one.group {
            Group::Working => format!(", for {took}"),
            _ => format!(", {took} so far"),
        };
    }
    let mut help = format!("{}\n{whole}", lane.title);
    let model = words::whole_id(lane.model.as_deref()).unwrap_or(one.model);
    if !model.is_empty() {
        let level = lane.effort.as_ref().filter(|e| !e.is_empty());
        help += &level.map_or(format!("\n{model}"), |l| format!("\n{model}, {l}"));
    }
    row()
        .key(format!("l.{}", lane.id))
        .role("link")
        .label(format!("{}, {}", lane.title, whole))
        .help(help)
        .help_side(Side::Right)
        .focusable(true)
        .w_full()
        .h(28.0)
        .items_center()
        .gap(12.0)
        .px(8.0)
        .radius(radius::SM)
        .hover_fill(t.text.alpha(0.05))
        .focus_ring(2.0, -2.0, t.focus)
        .on_press(follow(Place::Agent(bot.clone(), lane.id.clone())))
        .child(row().size(31.0, 28.0).center().child(mark))
        .child(small(lane.title.clone(), title).grow(1.0))
        .child(row().w(at.doing).child(small(one.doing.clone(), t.quiet)))
        .children(at.model.map(|w| row().w(w).child(small(one.model.into(), t.faint.alpha(0.8)))))
        .child(
            row()
                .w(TOOK)
                .justify_end()
                .child(small(took.map(words::tick).unwrap_or_default(), t.faint).nowrap()),
        )
}

pub fn card(s: &App, cx: &mut Cx<App>) -> Option<El> {
    if !s.screens.panel.card || !any(s) {
        return None;
    }
    let bot = s.open.as_ref()?;
    let look = Look::of(s, cx);
    let t = look.t;
    let wide = s.screens.panel.composer.get().min(WIDE);
    let agents = all(s, bot, look.now);
    if s.shell.now.is_none() && !agents.is_empty() {
        // The times go on, and each agent's last work.
        cx.wake_at_unix((cx.unix_ms() / 1000 + 1) * 1000);
    }
    let mut body = col()
        .key(CARD)
        .role("dialog")
        .label("The bot’s agents")
        .focus_group()
        .py(4.0)
        .max_h(HIGH.min(cx.window_size().1 / 2.0))
        .radius(radius::CARD)
        .fill(t.raised)
        .border(1.0, t.glass_edge)
        .hit()
        .on_press(|_: &mut App, tx: &mut Tx| tx.live_only());
    let only = agents.is_empty() && warning(s, bot).is_none();
    if !only {
        body = body.w(wide);
    }
    if let Some(words) = warning(s, bot) {
        body = body.child(
            row()
                .w_full()
                .items_start()
                .gap(8.0)
                .py(8.0)
                .pl(16.0)
                .pr(12.0)
                .child(row().size(7.0, 17.0).center().child(dot(t.danger_fill, 7.0)))
                .child(said(t, words, theme::xs(), t.text).wrap().min_w(0.0).grow(1.0)),
        );
    }
    if !agents.is_empty() {
        let longest = |of: for<'a> fn(&'a One) -> &'a str| {
            let each = agents.iter().map(|o| rune::text::measure(of(o), &[], look.figures(theme::xs()), None).0);
            each.fold(0.0, f32::max).ceil()
        };
        let model = longest(|o| o.model).min(MODEL);
        let at = Columns {
            doing: longest(|o| &o.doing).min((wide - 24.0) * 0.36),
            model: (wide >= MODELS && model > 0.0).then_some(model),
        };
        let mut rows = col().key("lanes.rows").w_full().px(4.0).shrink().min_h(0.0).scroll(ScrollSpec::default());
        for group in [Group::Attention, Group::Working, Group::Waiting] {
            let of: Vec<&One> = agents.iter().filter(|o| o.group == group).collect();
            if of.is_empty() {
                continue;
            }
            let word = |w: String| text(w).font(look.figures(theme::xs().medium())).color(t.quiet);
            let count = word(of.len().to_string()).font(look.figures(theme::xs())).color(t.faint);
            rows = rows
                .child(
                    row()
                        .key(group.word())
                        .role("heading")
                        .gap(6.0)
                        .pt(8.0)
                        .pb(2.0)
                        .px(8.0)
                        .child(word(group.word().into()))
                        .child(count),
                )
                .children(of.into_iter().map(|o| lane(&look, &at, bot, o)));
        }
        body = body.child(head(&look, bot, &on(s, bot))).child(rows);
    }
    let bot = bot.clone();
    let dms = letters(s, &bot).map(|words| {
        row()
            .key("lanes.dms")
            .role("link")
            .focusable(true)
            .items_center()
            .min_h(if only { 20.0 } else { 28.0 })
            .px(12.0)
            .focus_ring(2.0, -2.0, t.focus)
            .hover_group()
            .on_press(move |s: &mut App, tx: &mut Tx| {
                follow(Place::Tab(bot.clone(), Tab::History))(s, tx);
                plan::messages(s);
            })
            .child(text(words).font(look.figures(theme::xs())).color(t.quiet).group_color(t.text).nowrap())
    });
    // It floats over the chat, further than a capsule does.
    let line = (dms.is_some() && !only).then(|| el().w_full().h(1.0).fill(t.hairline));
    let body = body.children(line).children(dms).box_shadow(theme::drop(24.0, 56.0, -20.0, Color::BLACK.alpha(0.3)));
    let body = t.glass_lift(body).child(el().h(0.0));
    Some(
        body.modal(true, |s: &mut App| s.screens.panel.card = false)
            .anchored_fit(BAND, Side::Top, Align::Center, 4.0)
            .focus_return(PILL)
            .transition(theme::pop(look.still)),
    )
}

#[cfg(test)]
mod tests {
    use link::wire::Time;

    use super::*;

    #[test]
    fn work_runs_down_once_it_ends() {
        let spark = Spark {
            end: Time(100_000),
            samples: (1..=10).collect(),
        };
        assert_eq!(work(&spark, 99_000), [3, 4, 5, 6, 7, 8, 9, 10], "this clock may be behind");
        assert_eq!(work(&spark, 104_500), [5, 6, 7, 8, 9, 10, 0, 0]);
        assert_eq!(work(&spark, 900_000), [0; COLS]);
        let short = Spark { samples: vec![7], ..spark };
        assert_eq!(work(&short, 102_000), [0, 0, 0, 0, 0, 0, 7, 0]);
    }

    #[test]
    fn a_long_name_keeps_both_its_ends() {
        assert_eq!(cut("rounding.ts", 16), "rounding.ts");
        assert_eq!(cut("a-very-long-file-name.test.ts", 16), "a-very-l…test.ts");
        assert_eq!(cut("a-very-long-file-name.test.ts", 16).chars().count(), 16);
    }
}
