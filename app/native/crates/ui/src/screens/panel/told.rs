//! What an agent was started with: the prompts that were pinned, the tools it never gets, and its first message.

use std::rc::Rc;

use link::calls::agents::{Ask, Prompt, Thread, Told};
use link::conn::CallError;
use link::model::BotId;
use rune::{Cx, El, Tx, col, row, text};

use super::look::Look;
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, Button, Dialog, Kind, Selects};
use crate::screens::chat::markdown::{self, Block};
use crate::screens::chat::prose::{self, Ink};
use crate::theme::{self, QUICK, Weight, radius};

/// The dialog that is open.
pub struct Open {
    bot: BotId,
    thread: Thread,
    /// "writer".
    role: String,
    got: Option<Result<Box<Told>, CallError>>,
    /// Its first message as it is set.
    first: Rc<[Block]>,
    defaults: bool,
    raw: bool,
    why: bool,
}

pub fn open(s: &mut App, bot: BotId, thread: Thread, role: String) {
    s.send(Ask::Told { bot: bot.clone(), thread: thread.clone() }.into());
    s.screens.panel.told_open = Some(Open {
        bot,
        thread,
        role,
        got: None,
        first: Rc::new([]),
        defaults: false,
        raw: false,
        why: false,
    });
}

pub fn heard(s: &mut App, thread: &str, got: Result<Box<Told>, CallError>) {
    let open = s.screens.panel.told_open.as_mut();
    if let Some(open) = open.filter(|o| o.thread.id == thread) {
        if let Ok(told) = &got {
            open.first = markdown::read(&told.of.text).into();
        }
        open.got = Some(got);
    }
}

const GROUPS: [(&str, &str); 5] = [
    ("lead", "Lead"),
    ("tasks", "Tasks"),
    ("reviews_and_checks", "Reviews and checks"),
    ("messages", "Messages"),
    ("one_shots", "One-shots"),
];

/// What fleetd keeps from every agent, in words, and why.
const NEVER: [(&str, &str, &[&str]); 5] = [
    (
        "Subagents and workflows",
        "fleetd runs every agent itself, within the limit on agents at once, so each one stays visible and counted.",
        &["Task", "Workflow"],
    ),
    (
        "Asking at the terminal",
        "Nobody sits at an agent’s terminal; it asks the bot, and the bot asks you in the chat.",
        &["AskUserQuestion"],
    ),
    (
        "Plan mode",
        "Nobody approves a plan at the terminal, so a run would stall there; plans go through the bot.",
        &["EnterPlanMode", "ExitPlanMode"],
    ),
    (
        "Scheduling",
        "fleetd schedules the work (tasks, and when each agent starts again); one claude process may be stopped or restarted at any time.",
        &["CronCreate", "CronDelete", "CronList", "ScheduleWakeup"],
    ),
    (
        "Separate working copies",
        "fleetd keeps one working copy of the code for each agent that changes it; a session that moves its own folder can’t be resumed.",
        &["EnterWorktree", "ExitWorktree"],
    ),
];

fn capital(words: &str) -> String {
    let words = words.replace(['_', '-'], " ");
    let mut chars = words.chars();
    let first = chars.next().map(|c| c.to_uppercase().to_string());
    first.unwrap_or_default() + chars.as_str()
}

/// A prompt the hub gave no title: "wake.task_result" as "Wake: task result", and the group it belongs in.
fn from_id(id: &str) -> (String, &'static str) {
    let (head, rest) = id.split_once('.').unwrap_or((id, ""));
    let group = match head {
        "lead" => "lead",
        "task" => "tasks",
        "review" | "judge" => "reviews_and_checks",
        "router" | "retro" | "status" => "one_shots",
        _ => "messages",
    };
    let rest = rest.replace(['_', '-', '.'], " ");
    let title = if rest.is_empty() { capital(head) } else { format!("{}: {rest}", capital(head)) };
    (title, group)
}

struct Pinned {
    group: String,
    title: String,
    scope: String,
    of: String,
}

/// The pinned prompts by group: those a person changed, or those that are fleetd's own.
fn pinned(told: &Told, changed: bool) -> Vec<(String, Vec<Pinned>)> {
    let mut out: Vec<(String, Vec<Pinned>)> = Vec::new();
    for p in told.of.prompts.iter().filter(|p| (p.scope != "default") == changed) {
        let known: Option<&Prompt> = told.prompts.iter().find(|k| k.id == p.id);
        let (title, group) = match known {
            Some(k) => (k.title.clone(), k.group.clone()),
            None => {
                let (title, group) = from_id(&p.id);
                (title, group.into())
            }
        };
        let one = Pinned { group: group.clone(), title, scope: p.scope.clone(), of: p.of.clone() };
        match out.iter_mut().find(|(g, _)| *g == one.group) {
            Some((_, rows)) => rows.push(one),
            None => out.push((group, vec![one])),
        }
    }
    let rank = |g: &str| GROUPS.iter().position(|(id, _)| *id == g).unwrap_or(GROUPS.len());
    out.sort_by(|(a, _), (b, _)| (rank(a), a).cmp(&(rank(b), b)));
    out
}

/// The tools it was kept from, in words.
fn never(told: &Told) -> Vec<(&'static str, &'static str, Vec<&str>)> {
    let all: Vec<&str> = told.of.never.iter().map(String::as_str).collect();
    let mut out = Vec::new();
    let mut known = Vec::new();
    for (label, why, names) in NEVER {
        known.extend(names);
        let names: Vec<&str> = names.iter().copied().filter(|n| all.contains(n)).collect();
        if !names.is_empty() {
            out.push((label, why, names));
        }
    }
    let rest: Vec<&str> = all.into_iter().filter(|n| !known.contains(n)).collect();
    if !rest.is_empty() {
        out.push(("Kept from this bot", "This bot’s policy turns these off.", rest));
    }
    out
}

fn section(look: &Look, label: &str) -> El {
    let label = text(label.to_string()).font(theme::xs().strong()).color(look.t.quiet).role("heading");
    row().w_full().items_center().gap(12.0).min_h(28.0).pt(12.0).child(label)
}

/// Its name; a press copies what it stands for.
fn copies(look: &Look, key: &str, label: &str, id: String) -> El {
    let t = look.t;
    row()
        .key(key.to_string())
        .role("button")
        .label(format!("Copy: {label}"))
        .help(format!("{id}\nClick to copy"))
        .focusable(true)
        .hover_group()
        .radius(radius::XS)
        .focus_ring(2.0, 2.0, t.focus)
        .on_press(move |_: &mut App, tx: &mut Tx| tx.copy(id.clone()))
        .child(
            text(label.to_string())
                .font(theme::xs())
                .color(t.quiet)
                .group_color(t.text)
                .hover_motion(QUICK, QUICK)
                .nowrap(),
        )
}

fn groups(look: &Look, told: &Told, changed: bool) -> Vec<El> {
    let t = look.t;
    let one = |(group, rows): (String, Vec<Pinned>)| {
        let label = GROUPS.iter().find(|(id, _)| *id == group).map(|(_, label)| label.to_string());
        let label = label.unwrap_or_else(|| capital(&group));
        let rows = rows.into_iter().map(|p| {
            let level = match &*p.scope {
                "default" => "fleetd’s default",
                "global" => "your workspace-wide edit",
                _ => "your edit for this bot",
            };
            let ink = if changed { t.text } else { t.quiet };
            row()
                .w_full()
                .items_baseline()
                .gap(12.0)
                .pl(12.0)
                .py(2.0)
                .child(text(p.title).font(theme::sm()).color(t.text).help(p.of).truncate().min_w(0.0).grow(1.0))
                .child(text(level).font(theme::xs()).color(ink).nowrap())
        });
        let label = text(label).font(theme::xs().strong()).color(t.quiet);
        col().w_full().pt(4.0).child(label).children(rows)
    };
    pinned(told, changed).into_iter().map(one).collect()
}

fn on(change: impl Fn(&mut Open) + 'static) -> impl Fn(&mut App, &mut Tx) + 'static {
    move |s, _| {
        if let Some(open) = &mut s.screens.panel.told_open {
            change(open);
        }
    }
}

fn whole(s: &App, look: &Look, open: &Open, told: &Told) -> Vec<El> {
    let t = look.t;
    let quiet = |words: String| text(words).font(theme::xs()).color(t.quiet).wrap();
    let bot = s.bots.iter().find(|b| b.id == open.bot).map(|b| b.title.clone());
    let mut about: Vec<String> = bot.into_iter().chain([open.role.clone()]).collect();
    about.push(format!("started {}", crate::words::when(told.of.started.0, look.now, look.h24)));
    let thread = format!("{}/{}", open.thread.machine, open.thread.id);
    let top = row()
        .w_full()
        .flex_wrap()
        .gap(8.0)
        .items_baseline()
        .child(quiet(about.join(" · ")))
        .child(copies(look, "told.thread", "Session id", thread))
        .child(copies(look, "told.text", "Text version", told.of.sha.clone()));
    let changed = groups(look, told, true);
    let defaults = told.of.prompts.iter().filter(|p| p.scope == "default").count();
    let fold = (defaults > 0).then(|| {
        let which = if changed.is_empty() { "All" } else { "The other" };
        let turn = if open.defaults { std::f32::consts::FRAC_PI_2 } else { 0.0 };
        row()
            .key("told.defaults")
            .role("button")
            .expanded(open.defaults)
            .label("Prompts as fleetd has them")
            .focusable(true)
            .hover_group()
            .items_center()
            .gap(4.0)
            .radius(radius::XS)
            .focus_ring(2.0, 2.0, t.focus)
            .on_press(on(|o| o.defaults = !o.defaults))
            .child(icon(&icons::CHEVRON_RIGHT, 12.0, t.quiet).rotate(turn).rotate_motion(QUICK))
            .child(
                text(format!("{which} {defaults} prompts: fleetd’s defaults"))
                    .font(theme::xs())
                    .color(t.quiet)
                    .group_color(t.text),
            )
    });
    let mut pins = col().w_full().gap(4.0).child(section(look, "Prompts pinned at its start")).children(changed);
    pins = pins.children(fold);
    if open.defaults {
        pins = pins.children(groups(look, told, false));
    }
    let note = "Changes to built-in prompts apply when a lead restarts or a task starts a new attempt.";
    let pins = pins.child(quiet(note.into()).mt(4.0));
    let tools = never(told);
    let tools = (!tools.is_empty()).then(|| {
        let one = |(label, why, names): (&str, &str, Vec<&str>)| {
            let label = text(label.to_string()).font(theme::sm().medium()).color(t.text).help(names.join(", "));
            col().w_full().gap(2.0).py(4.0).items_start().child(label).child(quiet(why.into()))
        };
        col().w_full().child(section(look, "Tools it never gets")).children(tools.into_iter().map(one))
    });
    let label = if open.raw { "Formatted" } else { "Raw" };
    let turn = Button::new(t, look.still, "told.raw", label, Kind::Quiet, on(|o| o.raw = !o.raw)).build();
    let says = if open.raw { "Exactly as sent." } else { "Raw shows it exactly as sent." };
    let head = section(look, "First message").child(quiet(says.into()).grow(1.0)).child(turn);
    let first = if open.raw {
        // A paragraph is one line of it, so its lines wrap, unlike code's.
        let words = text(told.of.text.clone()).font(theme::sm().mono()).color(t.text).wrap().selects(t);
        let ground = col().key("told.first").w_full().px(12.0).py(8.0).radius(radius::MD);
        ground.fill(t.inset).border(1.0, t.hairline).child(words)
    } else {
        prose::blocks(Ink::page(t, s.screens.chat.flips()), "told.", &open.first, theme::md())
    };
    let first = col().w_full().gap(4.0).child(head).child(first);
    let parts = [("told.head", Some(top)), ("told.pins", Some(pins)), ("told.tools", tools), ("told.words", Some(first))];
    parts.into_iter().filter_map(|(key, part)| Some(part?.key(key))).collect()
}

pub fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
    let open = s.screens.panel.told_open.as_ref()?;
    let look = Look::of(s, cx);
    let t = look.t;
    let quiet = |words: &str| text(words.to_string()).font(theme::sm()).color(t.quiet).wrap();
    let body = match &open.got {
        None => vec![quiet("Loading what it was sent…").key("told.wait").role("status")],
        Some(Err(e)) => {
            let (bot, thread) = (open.bot.clone(), open.thread.clone());
            let again = Button::new(t, look.still, "told.again", "Retry", Kind::Quiet, move |s: &mut App, _: &mut Tx| {
                s.send(Ask::Told { bot: bot.clone(), thread: thread.clone() }.into());
                if let Some(open) = &mut s.screens.panel.told_open {
                    (open.got, open.why) = (None, false);
                }
            });
            let label = if open.why { "Hide details" } else { "Details" };
            let why = Button::new(t, look.still, "told.why", label, Kind::Quiet, on(|o| o.why = !o.why));
            let line = row().items_center().gap(4.0).child(quiet("Couldn’t load what it was sent.").mr(8.0));
            let mut out = vec![line.role("alert").child(again.build()).child(why.build())];
            if open.why {
                out.push(quiet(&e.message).selects(t));
            }
            out
        }
        Some(Ok(told)) => whole(s, &look, open, told),
    };
    let dialog = Dialog {
        title: format!("What the {} was told", open.role),
        words: None,
        body,
        foot: Vec::new(),
        width: 760.0,
    };
    Some(kit::dialog(cx, "told", dialog, |s: &mut App, _: &mut Tx| s.screens.panel.told_open = None))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_prompt_without_a_title_reads_as_words() {
        assert_eq!(from_id("wake.task_result"), ("Wake: task result".into(), "messages"));
        assert_eq!(from_id("task.write").1, "tasks");
        assert_eq!(from_id("judge").0, "Judge");
    }
}
