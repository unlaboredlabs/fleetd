//! How many of a bot's agents run at once: a slider that takes effect when it is let go, and what that does.

use link::calls::bots::{Act, Boxes, Fleet, OfMachine, Slots};
use link::model::BotId;
use rune::{Cx, El, Tx, row, text};

use super::super::settings::parts::{Tone, live, notice, said, setting, words_button};
use super::super::settings::{self, Page};
use super::bits::{Slid, Slider, slider};
use super::words::{count, hosted, provider};
use super::{ADMINS, act, boxes, doing, fleet, may, settings_of};
use crate::State as App;
use crate::kit::{self, Kind};
use crate::theme;
use crate::wake;

/// After the last press of an arrow, the value counts as chosen.
const REST: f64 = 0.6;
/// The most the workspace's own limit may be.
const MOST: u64 = 1000;

#[derive(Default)]
pub struct State {
    /// Where the slider stands while it moves, and until the workspace has it.
    draft: Option<u64>,
    /// An arrow moved it since the last frame.
    keyed: bool,
    rests: Option<f64>,
    /// The change asked for last, for what is said of it and its Undo.
    last: Option<Change>,
    /// How many agents it stopped, once it is done.
    done: Option<usize>,
}

#[derive(Clone, Copy)]
struct Change {
    from: u64,
    /// It stood on the default before.
    from_default: bool,
    to: u64,
    to_default: bool,
    pause: bool,
    undo: bool,
}

/// One that gives computers, or a machine, and how many agents it runs.
#[derive(Clone, Debug, PartialEq)]
struct Limit {
    name: String,
    most: u64,
}

/// Where a bot's agents go once its machine is full.
#[derive(Clone, Debug, Default, PartialEq)]
struct Then {
    on: Vec<Limit>,
    /// A plan holds them: the workspace is on fleetd's own computers.
    plan: bool,
}

/// A bot's numbers, as `now` of the workspace has them.
#[derive(Clone, Debug, PartialEq)]
struct Numbers {
    running: u64,
    queued: u64,
    most: u64,
    /// What it follows without a number of its own.
    default: u64,
    /// What its machine and those after it run.
    room: u64,
    own_machine: u64,
    top: u64,
    /// How many could start this moment.
    free: u64,
    /// It has a number of its own.
    own: bool,
    machine: String,
    then: Then,
    /// The workspace's limit for all bots is what the default comes from.
    by_all: bool,
    hosted: bool,
}

fn then(s: &App, slots: &Slots, own_only: bool, boxes: Option<&Boxes>) -> Then {
    let named = |id: &str, most| Limit { name: provider(id).into(), most };
    if own_only {
        return Then::default();
    }
    if settings::cloud(s) && boxes.is_none() {
        let most = slots.hosted.iter().map(|h| h.limit).sum();
        return Then { on: vec![named("boat", most)], plan: true };
    }
    let first = boxes.and_then(|b| b.linux.as_deref()).unwrap_or("ours_first");
    let places = boxes.map(|b| b.places.as_slice()).unwrap_or_default();
    let on = places.iter().filter(|p| p.connected && (first == "ours_first" || first == p.provider));
    Then { on: on.map(|p| named(&p.provider, p.limit)).collect(), plan: false }
}

fn numbers(fleet: &Fleet, slots: &Slots, bot: &BotId, then: Then) -> Numbers {
    let of = slots.bots.iter().find(|b| b.bot == *bot);
    let machines = slots.machines.as_deref();
    let machine: Option<&OfMachine> = machines.and_then(|all| all.iter().find(|m| m.id == bot.machine));
    let hosted = hosted(bot);
    let own_machine = if hosted { 0 } else { machine.map_or(slots.cap, |m| m.cap) };
    let room = own_machine + then.on.iter().map(|l| l.most).sum::<u64>();
    let default = room.min(slots.cap);
    let top = match machines {
        None => slots.cap,
        Some(_) => slots.fleet_cap.unwrap_or(slots.cap.max(64)),
    }
    .max(1);
    let own = of.is_some_and(|b| b.own);
    let most = of.filter(|b| b.own).map_or(default, |b| b.most.min(top));
    let using = machine.map_or(slots.used, |m| m.running);
    let free = room.saturating_sub(using).min(slots.cap.saturating_sub(slots.used));
    let called = fleet.machines.iter().find(|m| m.id == bot.machine);
    Numbers {
        running: of.map_or(0, |b| b.running),
        queued: of.map_or(0, |b| b.queued),
        most,
        default,
        room,
        own_machine,
        top,
        free,
        own,
        machine: called.map_or(&bot.machine, |m| &m.name).clone(),
        then,
        by_all: slots.fleet_cap.is_some_and(|cap| cap <= default),
        hosted,
    }
}

impl Numbers {
    /// The one place it runs on when it has no machine of its own.
    fn place(&self) -> &str {
        self.then.on.first().map_or(provider("boat"), |l| &l.name)
    }

    fn source(&self) -> String {
        match self {
            it if it.own => format!("Set for this bot. The default is {}.", it.default),
            it if it.by_all => "Uses the default: the workspace's limit for all bots together.".into(),
            it if it.then.plan => "Uses the default: the workspace's plan.".into(),
            it if it.hosted => format!("Uses the default: the limit of {}.", it.place()),
            _ => "Uses the default: its machine's limit.".into(),
        }
    }

    /// Why it won't run as many as `value`, and where that is changed.
    fn held(&self, value: u64) -> Option<(String, String, Page)> {
        let (n, machine) = (self.room, &self.machine);
        if value <= n {
            return None;
        }
        let runs = format!("so this bot runs {n} until an admin");
        Some(match self {
            it if it.then.plan => {
                let words = match n {
                    0 => "No agent runs until the workspace has credits or a plan: an admin adds them in Billing.".into(),
                    _ => format!("This workspace's plan runs {n} agents at once, {runs} picks a bigger plan in Billing."),
                };
                (words, "Billing".into(), Page::Billing)
            }
            it if it.hosted => {
                let place = it.place();
                let words = format!("{} run at most {n} agents at once, {runs} raises their limit.", super::bits::capital(place));
                (words, "Machines".into(), Page::Machines)
            }
            it if !it.then.on.is_empty() => {
                let on: Vec<String> = it.then.on.iter().map(|l| format!("{} {}", l.name, l.most)).collect();
                let words = format!(
                    "{machine} runs at most {} agents at once, then {}, {runs} raises one of them.",
                    it.own_machine,
                    on.join(", ")
                );
                (words, "Machines".into(), Page::Machines)
            }
            _ => {
                let words = format!("{machine} runs at most {n} agents at once, {runs} raises {machine}.");
                (words, "Machines".into(), Page::Machines)
            }
        })
    }

    /// The slider is at its end, and only the workspace's own limit keeps it there.
    fn at_top(&self, value: u64, admin: bool) -> Option<String> {
        let top = self.top;
        let ends = value >= top && top < MOST && value <= self.room;
        let who = if admin { "raise" } else { "an admin raises" };
        ends.then(|| format!("To go past {top}, {who} the workspace's limit for all bots in Machines."))
    }

    /// What letting go at `next` does.
    fn change(&self, next: u64) -> Option<String> {
        let (running, queued) = (self.running, self.queued);
        if next == self.most {
            let now = format!("{} running now", count(running, "agent"));
            return match (running, queued) {
                (0, 0) => None,
                (_, 0) => Some(format!("{now}.")),
                _ => Some(format!("{now}, {queued} queued.")),
            };
        }
        let over = running.saturating_sub(next);
        if over > 0 {
            let until = match next {
                1 => "until none is running".to_string(),
                _ => format!("until fewer than {next} run"),
            };
            return Some(format!(
                "{running} running now, {over} over the new max: they finish their current work, and new agents wait {until}."
            ));
        }
        if next < self.most {
            return Some(format!("Up to {next} at once. New agents wait while {next} run."));
        }
        if queued == 0 {
            return Some(format!("Up to {next} at once. Queued agents start as soon as there is room."));
        }
        let wanted = next - running;
        let start = queued.min(wanted.min(self.free));
        let holder = if self.default < self.room { "the whole fleet" } else { "its machine" };
        Some(match start {
            0 => format!(
                "Up to {next} at once, but {holder} runs {} at most: the {queued} queued wait for it.",
                self.default
            ),
            _ => {
                let rest = if start < queued && self.free < wanted { format!("; the rest wait for {holder}") } else { String::new() };
                format!("Up to {next} at once. {start} of the {queued} queued can start now{rest}.")
            }
        })
    }
}

fn now(s: &App, bot: &BotId) -> Option<Numbers> {
    let fleet = fleet(s)?;
    let slots = fleet.slots.as_ref()?;
    let own_only = settings_of(s, bot).and_then(|it| it.own_machines) == Some(true);
    let then = then(s, slots, own_only, boxes(s));
    Some(numbers(fleet, slots, bot, then))
}

fn mine(s: &mut App) -> &mut State {
    &mut s.screens.bots.general.agents
}

fn ask(s: &mut App, bot: &BotId, change: Change) {
    let state = mine(s);
    state.last = Some(change);
    state.done = None;
    state.draft = Some(change.to);
    act(s, Act::Agents(bot.clone(), (!change.to_default).then_some(change.to), change.pause));
}

/// Where the slider stands is chosen.
fn choose(s: &mut App, bot: &BotId) {
    let Some(it) = now(s, bot) else { return };
    let state = mine(s);
    (state.keyed, state.rests) = (false, None);
    match state.draft {
        Some(to) if to != it.most => {
            let (from, from_default) = (it.most, !it.own);
            ask(s, bot, Change { from, from_default, to, to_default: false, pause: false, undo: false });
        }
        _ => state.draft = None,
    }
}

fn slid(s: &mut App, bot: &BotId, how: Slid) {
    let Some(it) = now(s, bot) else { return };
    let at = mine(s).draft.unwrap_or(it.most);
    let to = match how {
        Slid::To(part) => 1 + (f64::from(part) * (it.top - 1) as f64).round() as u64,
        Slid::By(by) => at.saturating_add_signed(by.into()),
        Slid::End(last) => if last { it.top } else { 1 },
        Slid::Let(true) => return choose(s, bot),
        Slid::Let(false) => return mine(s).draft = None,
    };
    s.screens.bots.failed.retain(|(it, _)| !matches!(it, Act::Agents(..)));
    let state = mine(s);
    state.keyed |= matches!(how, Slid::By(_) | Slid::End(_));
    state.draft = Some(to.clamp(1, it.top));
    (state.last, state.done) = (None, None);
}

pub(super) fn tick(s: &mut App, bot: &BotId, now: f64, tx: &mut Tx) {
    let state = mine(s);
    if std::mem::take(&mut state.keyed) {
        state.rests = Some(now + REST);
        tx.wake_after_key(wake::SETTINGS, std::time::Duration::from_secs_f64(REST));
    }
    if state.rests.is_some_and(|at| at <= now) {
        choose(s, bot);
    }
}

/// The page closes: what the arrows chose counts.
pub(super) fn leave(s: &mut App, bot: &BotId) {
    let state = mine(s);
    if state.keyed || state.rests.is_some() {
        choose(s, bot);
    }
}

pub(super) fn did(s: &mut App, stopped: usize) {
    let state = mine(s);
    state.draft = None;
    match state.last {
        Some(it) if !it.undo => state.done = Some(stopped),
        _ => state.last = None,
    }
}

fn done(change: &Change, stopped: usize, it: &Numbers) -> String {
    let what = if change.to_default { "Max agents, the default" } else { "Max agents" };
    let first = format!("{what}: {}, was {}.", it.most, change.from);
    let over = it.running.saturating_sub(it.most);
    let then = match (stopped, over) {
        (0, 0) => return first,
        (1, _) => "1 agent saved its work and waits for room.".into(),
        (0, 1) => "1 agent over it finishes its current work first.".into(),
        (0, _) => format!("{over} agents over it finish their current work first."),
        _ => format!("{stopped} agents saved their work and wait for room."),
    };
    format!("{first} {then}")
}

pub(super) fn row_of(s: &App, cx: &mut Cx<App>, bot: &BotId) -> El {
    let out = setting(cx, "Agents at once").reveal("agents.project");
    let about = "The most agents this bot runs at once. At 1, the lead works through its tasks in order.";
    let Some(it) = now(s, bot) else {
        return out.hint(about).into();
    };
    let t = theme::of(cx);
    let state = &s.screens.bots.general.agents;
    let (admin, may) = (settings::admin(s), may(s, bot));
    let busy = doing(s, bot, |act| matches!(act, Act::Agents(..)).then_some(())).is_some();
    let value = state.draft.unwrap_or(it.most).clamp(1, it.top);
    let mut out = out.hint(format!("{about} {}", it.source()));
    if !may {
        out = out.line(ADMINS);
    }
    if it.own && may {
        let (of, to) = (bot.clone(), it.default);
        let from = it.most;
        let back = words_button(cx, "agents.default", "Use the default", Tone::Quiet, live(s) && !busy, move |s: &mut App| {
            ask(s, &of, Change { from, from_default: false, to, to_default: true, pause: false, undo: false });
        });
        out = out.control(back);
    }
    let of = bot.clone();
    let track = Slider {
        key: "agents.slider",
        label: "Agents at once",
        said: count(value, "agent"),
        value: value as f64,
        min: 1.0,
        max: it.top as f64,
        width: 200.0,
        enabled: live(s) && may && it.top > 1,
    };
    let of = std::rc::Rc::new(of);
    out = out.control(slider(cx, track, move |s, how, _| slid(s, &of, how)));
    let number = text(value.to_string()).font(theme::md()).color(t.text);
    out = out.control(row().w(28.0).justify_end().child(number));
    if let Some((words, place, page)) = it.held(value) {
        let go = admin.then(|| {
            kit::button(cx, "agents.where", format!("Open {place}"), Kind::Secondary, move |s: &mut App| settings::show(s, page)).into()
        });
        out = out.below(notice(cx, Tone::Warning, words, go));
    } else if let Some(words) = it.at_top(value, admin) {
        out = out.below(quiet(cx, words));
    }
    let lost = s.screens.bots.failed.iter().find(|(act, _)| matches!(act, Act::Agents(..)));
    if let (Some((_, why)), Some(change)) = (lost, state.last) {
        let of = bot.clone();
        let again = kit::button(cx, "agents.again", "Try again", Kind::Secondary, move |s: &mut App| ask(s, &of, change));
        let words = format!("Not changed. {}", said(why));
        return out.below(notice(cx, Tone::Danger, words, Some(again.disabled(!live(s)).into()))).into();
    }
    match (state.done, state.last) {
        (Some(stopped), Some(change)) => {
            let over = it.running.saturating_sub(it.most);
            let mut foot = row().w_full().items_center().gap(8.0).role("status");
            foot = foot.child(quiet(cx, done(&change, stopped, &it)).grow(1.0).min_w(0.0));
            if change.to < change.from && stopped == 0 && over > 0 {
                let words = match over {
                    1 => "Pause the extra one now".into(),
                    _ => format!("Pause the {over} extras now"),
                };
                let of = bot.clone();
                foot = foot.child(kit::button(cx, "agents.pause", words, Kind::Secondary, move |s: &mut App| {
                    ask(s, &of, Change { pause: true, ..change });
                }).disabled(!live(s) || busy).build());
            }
            let of = bot.clone();
            let undo = kit::button(cx, "agents.undo", "Undo", Kind::Secondary, move |s: &mut App| {
                let (from, to) = (change.to, change.from);
                ask(s, &of, Change { from, from_default: change.to_default, to, to_default: change.from_default, pause: false, undo: true });
            });
            out.below(foot.child(undo.disabled(!live(s) || busy).build())).into()
        }
        _ => match it.change(value).filter(|_| state.draft.is_some() || it.running + it.queued > 0) {
            Some(words) => out.below(quiet(cx, words).role("status")).into(),
            None => out.into(),
        },
    }
}

fn quiet(cx: &Cx<App>, words: String) -> El {
    text(words).font(theme::sm()).color(theme::of(cx).quiet).wrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn numbers() -> Numbers {
        Numbers {
            running: 4,
            queued: 3,
            most: 6,
            default: 8,
            room: 8,
            own_machine: 8,
            top: 64,
            free: 2,
            own: true,
            machine: "devbox".into(),
            then: Then::default(),
            by_all: false,
            hosted: false,
        }
    }

    #[test]
    fn a_change_says_what_it_does_before_it_is_made() {
        let it = numbers();
        let said = |n| it.change(n).unwrap();
        assert_eq!(said(6), "4 agents running now, 3 queued.");
        assert_eq!(
            said(1),
            "4 running now, 3 over the new max: they finish their current work, and new agents wait until none is running."
        );
        assert_eq!(said(5), "Up to 5 at once. New agents wait while 5 run.");
        assert_eq!(said(12), "Up to 12 at once. 2 of the 3 queued can start now; the rest wait for its machine.");
        let full = Numbers { free: 0, ..numbers() };
        assert!(full.change(12).unwrap().ends_with("its machine runs 8 at most: the 3 queued wait for it."));
        let idle = Numbers { running: 0, queued: 0, ..numbers() };
        assert_eq!(idle.change(6), None);
    }

    #[test]
    fn more_than_its_machine_runs_says_so() {
        let it = numbers();
        assert_eq!(it.held(8), None);
        let (words, _, page) = it.held(9).unwrap();
        assert_eq!(words, "devbox runs at most 8 agents at once, so this bot runs 8 until an admin raises devbox.");
        assert_eq!(page, Page::Machines);
        let on = vec![Limit { name: "fleetd's computers".into(), most: 0 }];
        let plan = Numbers { room: 0, hosted: true, then: Then { on, plan: true }, ..numbers() };
        assert_eq!(plan.held(1).unwrap().2, Page::Billing);
    }

    #[test]
    fn what_was_done_says_who_goes_on() {
        let change = Change { from: 6, from_default: false, to: 3, to_default: false, pause: false, undo: false };
        let it = Numbers { most: 3, ..numbers() };
        assert_eq!(done(&change, 0, &it), "Max agents: 3, was 6. 1 agent over it finishes its current work first.");
        assert_eq!(done(&change, 2, &it), "Max agents: 3, was 6. 2 agents saved their work and wait for room.");
        let change = Change { to_default: true, ..change };
        assert!(done(&change, 0, &it).starts_with("Max agents, the default: 3, was 6."));
    }
}
