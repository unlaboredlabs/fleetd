//! What the palette reaches: a row for each bot, place, command, agent, pull request, file, machine and setting. A row
//! is there only while it leads somewhere, so what another folder of screens adds shows up here by itself.

use std::collections::BTreeSet;
use std::rc::Rc;

use link::calls::find::{Agent, File, Heard, Other, Pull};
use link::model::{BotId, Command as Send, Conn, HIDDEN};
use rune::{ColorScheme, Tx};

use super::Group;
use crate::State;
use crate::commands::{self, Command, On};
use crate::screens::panel::Tab;
use crate::screens::settings::{self, Page, pages};
use crate::screens::updates::{Ask, Step};
use crate::screens::{Act, Place, Screen, chat, go, has, plan};
use crate::shell::order::{BOTS, section_of};
use crate::shell::place;

/// One thing the palette reaches.
pub struct Item {
    /// Kept with how often it ran, so the same after a restart.
    pub id: String,
    pub title: String,
    pub detail: String,
    pub group: Group,
    /// Other words that find it.
    pub also: Vec<String>,
    /// Shown only once something is typed.
    pub typed_only: bool,
    /// The command it is, whose keys it shows.
    pub command: Option<Command>,
    /// The bot it is, whose further actions ⌘K lists.
    pub bot: Option<At>,
    pub run: Act,
}

/// A bot, and the workspace it is in.
#[derive(Clone, PartialEq)]
pub struct At {
    pub workspace: String,
    pub bot: BotId,
}

impl At {
    pub fn id(&self) -> String {
        format!("bot:{}:{}", self.workspace, self.bot)
    }
}

/// Another thing to do with a row.
pub struct Action {
    pub title: &'static str,
    pub run: Act,
}

/// What waits for another workspace to be on show.
pub(super) struct Pending {
    at: At,
    since: i64,
    run: Act,
}

/// A workspace that takes longer than this to come opens as it was: the person has gone on by then.
const PATIENCE_MS: i64 = 15_000;

/// What the link found beyond what the window holds: rows made once, when it answers, for they can be thousands.
#[derive(Default)]
pub struct Reach {
    /// The workspace that is on show in it.
    of: String,
    others: Vec<Rc<Item>>,
    agents: Vec<Rc<Item>>,
    /// Those of the agents.
    pulls: Vec<Rc<Item>>,
    /// The open bot's, by the bot: its own list has them all, under their own titles.
    here: Option<(BotId, Vec<Rc<Item>>)>,
    files: Option<(BotId, Vec<Rc<Item>>)>,
}

fn act(run: impl Fn(&mut State, &mut Tx) + 'static) -> Act {
    Rc::new(run)
}

impl Item {
    fn new(id: impl Into<String>, group: Group, title: impl Into<String>, run: Act) -> Item {
        Item {
            id: id.into(),
            title: title.into(),
            detail: String::new(),
            group,
            also: Vec::new(),
            typed_only: false,
            command: None,
            bot: None,
            run,
        }
    }
    fn detail(self, detail: impl Into<String>) -> Item {
        let detail = detail.into();
        Item { detail, ..self }
    }
    fn also(self, also: &[&str]) -> Item {
        let also = also.iter().map(|w| w.to_string()).collect();
        Item { also, ..self }
    }
    fn typed_only(self) -> Item {
        Item {
            typed_only: true,
            ..self
        }
    }

    /// `workspace`: its name, when there are several.
    pub(super) fn bot(at: At, title: &str, workspace: Option<&str>) -> Item {
        let project = at.bot.project.clone();
        let detail = match workspace {
            Some(name) => format!("Chat with the lead · {name}"),
            None => "Chat with the lead".into(),
        };
        let run = there(at.clone(), |s, bot, tx| {
            tx.instant();
            s.open_chat(bot, None);
            tx.focus_when_shown(chat::composer::FIELD, false);
        });
        let item = Item::new(at.id(), Group::Bots, title, run)
            .detail(detail)
            .also(&[&project, workspace.unwrap_or_default()]);
        Item {
            bot: Some(at),
            ..item
        }
    }
}

/// Runs with the bot's workspace on show: at once, or when it has come.
fn there(at: At, run: impl Fn(&mut State, BotId, &mut Tx) + 'static) -> Act {
    let run = Rc::new(run);
    act(move |s, tx| {
        if s.workspace == at.workspace {
            return run(s, at.bot.clone(), tx);
        }
        let (bot, run) = (at.bot.clone(), run.clone());
        s.palette.pending = Some(Pending {
            at: at.clone(),
            since: crate::now(),
            run: act(move |s, tx| run(s, bot.clone(), tx)),
        });
        s.send(Send::Switch(at.workspace.clone()));
    })
}

/// What waited for a workspace runs once that shows a chat of its own: until then the link still says which.
pub(super) fn arrive(s: &mut State, tx: &mut Tx) {
    let Some(waits) = &s.palette.pending else {
        return;
    };
    let late = crate::now() - waits.since > PATIENCE_MS;
    let listed = |bot: &BotId| s.bots.iter().any(|b| b.id == *bot);
    let came = s.workspace == waits.at.workspace && s.open.as_ref().is_some_and(listed);
    if !late && !came {
        return;
    }
    let Some(waits) = s.palette.pending.take() else {
        return;
    };
    if came && s.bots.iter().any(|b| b.id == waits.at.bot) {
        (waits.run)(s, tx);
    }
}

/// ⌘K on a row: more to do with it.
pub fn actions(s: &State, item: &Item) -> Vec<Action> {
    let Some(at) = &item.bot else {
        return Vec::new();
    };
    let mut out = Vec::new();
    if has(&Place::Tab(at.bot.clone(), Tab::Shipping)) && !simple(s, &at.bot) {
        out.push(Action {
            title: "Pull requests in this bot",
            run: there(at.clone(), |s, bot, tx| {
                go(s, Place::Tab(bot, Tab::Shipping), tx);
            }),
        });
    }
    for (title, page) in [
        ("Settings for this bot", Page::Bot),
        ("Memory for this bot", Page::BotMemory),
    ] {
        if !pages::entry(page).to_come {
            let run = move |s: &mut State, bot, _: &mut Tx| settings::open_bot(s, bot, page);
            let run = there(at.clone(), run);
            out.push(Action { title, run });
        }
    }
    // What its menu in the sidebar has, for hands that stay on the keys.
    if let Some(bot) = s
        .bots
        .iter()
        .find(|b| b.id == at.bot && s.workspace == at.workspace)
    {
        let hidden = section_of(&s.sections, &bot.id) == HIDDEN;
        if !hidden {
            let pinned = bot.pin.is_some();
            out.push(Action {
                title: if pinned { "Unpin" } else { "Pin to top" },
                run: there(at.clone(), move |s, bot, _| match pinned {
                    true => place::unpin(s, &bot),
                    false => place::pin(s, &bot, usize::MAX),
                }),
            });
        }
        out.push(Action {
            title: if hidden { "Unhide" } else { "Hide" },
            run: there(at.clone(), move |s, bot, _| {
                place::join(s, &bot, if hidden { BOTS } else { HIDDEN });
            }),
        });
    }
    out
}

/// A command as the palette words it, for `commands::ALL` has the menus' words.
struct Row(
    Command,
    Group,
    &'static str,
    &'static str,
    &'static [&'static str],
);

use Command as C;
use Group::{Actions, Bots, GoTo, Settings};

#[rustfmt::skip]
static ROWS: [Row; 21] = [
    Row(C::NextNeedsYou, Bots, "Next bot that needs you", "", &["waiting", "reply", "approve", "secret", "blocked", "attention"]),
    Row(C::Factory, GoTo, "Factory", "What your bots got done: merges per day, time from order to merge, your own minutes, and the share fleetd did", &["metrics", "merged", "throughput", "lead time", "dashboard", "status"]),
    Row(C::AgentTime, GoTo, "Agent time", "Where the time went, for all work or one piece of work", &["time", "timeline", "inspector", "breakdown", "insights", "slow", "critical path"]),
    Row(C::Settings, Settings, "Settings", "You, your bots, and the workspace", &["preferences", "administration"]),
    Row(C::NewBot, Actions, "New bot…", "Start a chat with its own lead: in a new folder, a git repo copied onto a machine, or a folder already on one", &["add bot", "new", "clone", "repo", "github", "folder", "project"]),
    Row(C::Find, Actions, "Find in this chat", "Search the whole conversation", &["search", "find", "look up"]),
    Row(C::FocusComposer, Actions, "Focus the composer", "", &["write", "message"]),
    Row(C::Attach, Actions, "Attach a file", "", &["upload", "image"]),
    Row(C::HandBack, Actions, "Hand back the page", "Give the page you took over back to its agent", &[]),
    Row(C::ScreenPerformance, Actions, "Show or hide the screen’s performance", "Frames, delay and the machine behind the screen, shown beside it", &[]),
    Row(C::ToggleSidebar, Actions, "Toggle sidebar", "", &["hide", "show"]),
    Row(C::TogglePanel, Actions, "Toggle the panel", "", &["panel", "right", "agents", "prs", "checklist", "hide", "show"]),
    Row(C::CheckForUpdates, Actions, "Check for updates", "", &["update", "upgrade", "version"]),
    // From here on, only once something is typed.
    Row(C::PreviousBot, Bots, "Previous bot", "", &[]),
    Row(C::NextBot, Bots, "Next bot", "", &[]),
    Row(C::PreviousWorkspace, GoTo, "Previous workspace", "", &["hub", "switch", "space"]),
    Row(C::NextWorkspace, GoTo, "Next workspace", "", &["hub", "switch", "space"]),
    Row(C::Shortcuts, Actions, "Keyboard shortcuts", "", &["keys", "hotkeys", "help"]),
    Row(C::FullScreen, Actions, "Toggle full screen", "", &["window"]),
    Row(C::Docs, Actions, "Docs", "", &["help", "manual"]),
    Row(C::Website, Actions, "fleetd on GitHub", "", &["website"]),
];
const LISTED: usize = 13;

/// The rest, in the menus' own words.
const QUIET: [Command; 6] = [
    C::ReportProblem,
    C::RevealLogs,
    C::CopyDiagnostics,
    C::Licences,
    C::About,
    C::Quit,
];

/// Its id, tab, name, detail, what the hub must serve for it, and its other names.
type List = (
    &'static str,
    Tab,
    &'static str,
    &'static str,
    &'static str,
    &'static [&'static str],
);

/// The panel's lists, each under the name a person looks for.
#[rustfmt::skip]
static TABS: [List; 9] = [
    ("agents", Tab::Agents, "Agents", "This bot’s agents at work", "", &["live", "work", "running", "orders"]),
    ("prs", Tab::Shipping, "Pull requests", "This bot’s PRs: checks, reviews and changes", "", &["pr", "prs", "pull", "diff", "changes", "review"]),
    ("train", Tab::Shipping, "Merge train", "What merges now, what waits, what landed", "", &["merge", "queue", "merging", "ci", "batch", "landed", "train"]),
    ("checklist", Tab::Plan, "Checklist", "The lead’s to-do list for this bot", "", &["todo", "to-do", "tasks", "progress", "plan", "list"]),
    ("artifacts", Tab::Artifacts, "Artifacts", "Reports the lead and its agents published in this chat, every version kept", "artifacts", &["report", "reports", "files", "document", "page", "html", "markdown", "published", "versions"]),
    ("pinned", Tab::Pinned, "Pinned", "The messages pinned in this chat", "chat_find_pins", &["pin", "pins", "saved", "bookmark"]),
    ("activity", Tab::History, "History", "What happened in this bot while you were away", "", &["activity", "events", "feed", "log", "recent", "away"]),
    ("decisions", Tab::History, "Decisions", "What the lead and you decided in this bot", "", &["decided", "choices", "settled", "why", "revoke"]),
    ("asked", Tab::Plan, "Asked work", "The work this bot’s lead asked your other bots for, and how each order is going", "", &["asked", "orders", "requests", "delegated", "factory"]),
];

/// The row that looks for what is typed in the chat on show.
pub const WORDS: &str = "chat.find.words";

pub(super) fn words(typed: &str) -> Item {
    let words = typed.to_string();
    let run = act(move |s, tx| {
        // Its place is in the chat under Settings.
        settings::close(s);
        super::find::look_for(s, &words, tx);
    });
    Item::new(WORDS, Group::Chat, format!("Find “{typed}”"), run)
}

/// Everything there is to go to now. The link's own part of it comes with `Reach`.
pub fn all(s: &State) -> Vec<Rc<Item>> {
    let mut out = Vec::new();
    commands(s, &mut out);
    places(s, &mut out);
    bots(s, &mut out);
    out.extend(crate::screens::offers(s).into_iter().map(|o| {
        Item::new(o.id, o.group, o.title, o.run)
            .detail(o.detail)
            .also(o.also)
    }));
    let mut out: Vec<Rc<Item>> = out.into_iter().map(Rc::new).collect();
    s.palette.reach.rows(s, &mut out);
    out
}

fn commands(s: &State, out: &mut Vec<Item>) {
    let command = |c: Command, group, title: &str, typed_only| {
        let entry = commands::ALL.iter().find(|e| e.command == c)?;
        if commands::on(s, c) != On::Yes {
            return None;
        }
        let run = act(move |s, tx| {
            commands::run(s, c, tx);
        });
        Some(Item {
            typed_only,
            command: Some(c),
            ..Item::new(entry.id, group, title, run)
        })
    };
    for (i, Row(c, group, title, detail, also)) in ROWS.iter().enumerate() {
        if let Some(mut item) = command(*c, *group, title, i >= LISTED) {
            item.detail = detail.to_string();
            item.also = also.iter().map(|w| w.to_string()).collect();
            out.push(item);
        }
    }
    for c in QUIET {
        let entry = commands::ALL.iter().find(|e| e.command == c);
        let title = entry.map(|e| super::sentence(e.title)).unwrap_or_default();
        if let Some(mut item) = command(c, Actions, &title, true) {
            item.also = vec!["help".into(), "version".into()];
            out.push(item);
        }
    }
    for n in 1..=9 {
        let title = format!("Open bot {n} in the sidebar");
        out.extend(command(C::OpenBot(n), Bots, &title, true));
    }
}

/// Its panel is one page: what is at work, pull requests, the plan and the history are no places of their own there.
fn simple(s: &State, bot: &BotId) -> bool {
    s.bots.iter().any(|b| b.id == *bot && b.simple)
}

fn places(s: &State, out: &mut Vec<Item>) {
    let here = s.open.as_ref().filter(|_| s.screen == Screen::Chat);
    if let Some(bot) = here {
        let simple = simple(s, bot);
        let tabs = TABS
            .iter()
            .filter(|t| !simple || matches!(t.1, Tab::Artifacts | Tab::Pinned))
            .filter(|t| t.4.is_empty() || s.features.iter().any(|f| f == t.4));
        for (id, tab, title, detail, _, also) in tabs {
            let place = Place::Tab(bot.clone(), *tab);
            if has(&place) {
                let run = act(move |s, tx| {
                    go(s, place.clone(), tx);
                    // The History tab holds both.
                    match *id {
                        "activity" => plan::activity(s),
                        "decisions" => plan::decisions(s),
                        _ => {}
                    }
                });
                let item = Item::new(format!("go:{id}"), GoTo, *title, run);
                out.push(item.detail(*detail).also(also));
            }
        }
        if !pages::entry(Page::Bot).to_come {
            let bot = bot.clone();
            let run = act(move |s, _| settings::open_bot(s, bot.clone(), Page::Bot));
            out.push(
                Item::new(
                    "chat.projectSettings",
                    Actions,
                    "Settings for this bot",
                    run,
                )
                .detail("Its connections, sign-ins, approvals and memory")
                .also(&["preferences", "configure"]),
            );
        }
    }
    if let Some(bot) = chat::stoppable(s) {
        let title = format!("Stop {} and its agents", bot.title);
        out.push(
            Item::new("lead.stop", Actions, title, act(|s, _| chat::stop(s)))
                .detail("Ends the bot’s turn and stops its agents"),
        );
    }
    if matches!(s.conn, Conn::Connecting { attempt, .. } if attempt > 1) {
        let run = act(|s, _| s.send(Send::Retry));
        out.push(Item::new("hub.retry", Actions, "Reconnect now", run).also(&["offline", "retry"]));
    }
    if matches!(s.screens.updates.step, Step::Ready(_)) {
        let run = act(|s, _| s.screens.updates.ask(Ask::Restart));
        let also = &["update", "install", "version"];
        out.push(Item::new("app.restartToUpdate", Actions, "Restart to update", run).also(also));
    }
    let run = act(|s, _| s.turn(Screen::SignIn));
    out.push(
        Item::new("go:onboarding", Actions, "Connect to a workspace…", run)
            .detail("Pair this app with a fleetd workspace")
            .also(&["pair", "add a workspace", "sign in"]),
    );
    for w in s.workspaces.iter().filter(|w| w.id != s.workspace) {
        let id = w.id.clone();
        let run = act(move |s, _| s.send(Send::Switch(id.clone())));
        let title = format!("Switch to {}", w.name);
        out.push(
            Item::new(format!("workspace:{}", w.id), GoTo, title, run)
                .detail("Workspace")
                .also(&[&w.name]),
        );
    }
    let looks = [
        (
            ColorScheme::Dark,
            "dark",
            "Switch to dark theme",
            "dark mode",
        ),
        (
            ColorScheme::Light,
            "light",
            "Switch to light theme",
            "light mode",
        ),
        (
            ColorScheme::System,
            "system",
            "Match the system theme",
            "auto",
        ),
    ];
    for (look, id, title, also) in looks {
        if look != s.shell.look {
            let run = act(move |s, _| s.shell.look = look);
            let item = Item::new(format!("theme:{id}"), Actions, title, run);
            out.push(item.also(&[also, "appearance"]).typed_only());
        }
    }
    if !pages::entry(Page::Machines).to_come {
        for m in &s.machines {
            let run = act(|s, tx| go(s, Place::Settings(Page::Machines), tx));
            let item = Item::new(format!("machine:{}", m.id), Group::Machines, &*m.name, run);
            out.push(
                item.detail(capital(&m.status))
                    .also(&["machine", "computer"]),
            );
        }
    }
}

fn capital(word: &str) -> String {
    let mut letters = word.chars();
    let first = letters.next().map(char::to_uppercase);
    first.into_iter().flatten().chain(letters).collect()
}

/// As the sidebar has them, then those a folded section holds.
fn bots(s: &State, out: &mut Vec<Item>) {
    let several = s.workspaces.len() > 1;
    let here = s.workspaces.iter().find(|w| w.id == s.workspace);
    let name = here.filter(|_| several).map(|w| w.name.as_str());
    let shown = crate::shell::order::shown(s);
    let folded = s.bots.iter().filter(|b| shown.iter().all(|o| o.id != b.id));
    for bot in shown.iter().copied().chain(folded) {
        let at = At {
            workspace: s.workspace.clone(),
            bot: bot.id.clone(),
        };
        out.push(Item::bot(at, &bot.title, name));
    }
}

impl Reach {
    /// What it knows of the workspace on show; the last word, while a newer is on its way.
    fn rows(&self, s: &State, out: &mut Vec<Rc<Item>>) {
        if self.of != s.workspace {
            return;
        }
        let open = |of: &&(BotId, Vec<Rc<Item>>)| Some(&of.0) == s.open.as_ref();
        let own = |of: &Option<(BotId, Vec<Rc<Item>>)>| {
            of.as_ref()
                .filter(open)
                .map(|of| of.1.clone())
                .unwrap_or_default()
        };
        out.extend(self.others.iter().cloned());
        out.extend(self.agents.iter().cloned());
        let here = own(&self.here);
        let twice: BTreeSet<&str> = here.iter().map(|i| i.id.as_str()).collect();
        let rest = self.pulls.iter().filter(|p| !twice.contains(p.id.as_str()));
        out.extend(rest.cloned());
        out.extend(here.iter().cloned());
        out.extend(own(&self.files));
    }
}

fn rows<T>(all: Vec<T>, row: impl Fn(T) -> Option<Item>) -> Vec<Rc<Item>> {
    all.into_iter().filter_map(row).map(Rc::new).collect()
}

/// What the link found to go to.
pub(super) fn reached(s: &mut State, heard: Heard) {
    if s.palette.reach.of != s.workspace {
        s.palette.reach = Reach {
            of: s.workspace.clone(),
            ..Reach::default()
        };
    }
    let title = |bot: &BotId| {
        let bot = s.bots.iter().find(|b| b.id == *bot);
        bot.map(|b| b.title.clone()).unwrap_or_default()
    };
    match heard {
        Heard::Others(all) => s.palette.reach.others = rows(all, |o| Some(other(o))),
        Heard::Agents(all) => {
            let mut met = BTreeSet::new();
            let mut pulls = Vec::new();
            for a in &all {
                let Some(pr) = &a.pr else { continue };
                if met.insert((pr.repo.clone(), pr.number)) {
                    let pull = Pull {
                        repo: pr.repo.clone(),
                        number: pr.number,
                        title: a.title.clone(),
                        state: pr.state.clone(),
                        branch: a.branch.clone(),
                        url: pr.url.clone(),
                    };
                    pulls.extend(self::pull(&a.bot, &a.bot_title, pull).map(Rc::new));
                }
            }
            s.palette.reach.pulls = pulls;
            s.palette.reach.agents = rows(all, agent);
        }
        Heard::Pulls(bot, all) => {
            let title = title(&bot);
            let all = rows(all, |p| pull(&bot, &title, p));
            s.palette.reach.here = Some((bot, all));
        }
        Heard::Files(bot, all) => {
            let title = title(&bot);
            let all = rows(all, |f| file(&bot, &title, f));
            s.palette.reach.files = Some((bot, all));
        }
        _ => {}
    }
}

fn other(o: Other) -> Item {
    let at = At {
        workspace: o.workspace,
        bot: o.bot,
    };
    Item::bot(at, &o.title, Some(&o.name))
}

/// A row that goes to a place, once this app has it.
fn to(id: String, group: Group, title: String, place: Place) -> Option<Item> {
    has(&place).then(|| {
        let run = act(move |s, tx| go(s, place.clone(), tx));
        Item::new(id, group, title, run).typed_only()
    })
}

/// Not the leads: their bots are rows already.
fn agent(a: Agent) -> Option<Item> {
    if a.role == "lead" {
        return None;
    }
    let id = a.task.unwrap_or(a.lane);
    let place = Place::Agent(a.bot.clone(), id.clone());
    let item = to(format!("agent:{}/{id}", a.bot), GoTo, a.title, place)?;
    let also = [
        "agent",
        &a.bot_title,
        a.branch.as_deref().unwrap_or_default(),
    ];
    Some(item.detail(format!("Agent · {}", a.bot_title)).also(&also))
}

fn pull(bot: &BotId, of: &str, p: Pull) -> Option<Item> {
    let number = format!("#{}", p.number);
    let place = Place::Pull(bot.clone(), p.repo.clone(), p.number);
    let id = format!("pull:{}{number}", p.repo);
    let item = to(id, Group::Pulls, p.title, place)?;
    let state = capital(&p.state);
    let also = [
        &number,
        &p.repo,
        p.branch.as_deref().unwrap_or_default(),
        "pull request",
    ];
    Some(
        item.detail(format!("{number} · {state} · {of}"))
            .also(&also),
    )
}

fn file(bot: &BotId, of: &str, f: File) -> Option<Item> {
    let (kind, place) = if f.artifact {
        ("Report", Place::Artifact(bot.clone(), f.id.clone(), None))
    } else {
        ("File", Place::Tab(bot.clone(), Tab::Artifacts))
    };
    let item = to(format!("file:{bot}/{}", f.id), Group::Files, f.title, place)?;
    let also = if f.artifact { "artifact" } else { "attachment" };
    Some(item.detail(format!("{kind} · {of}")).also(&[also]))
}
