//! A new bot: a dialog over the window, with a name and its repos, and then each repo as it comes in. Hidden, it goes
//! on and says in a toast how it ended. And what a person does to a bot later, in `manage`.

mod discovery;
mod flow;
pub mod manage;
mod view;

use std::path::PathBuf;

use link::calls::dropped::{self, Dropped};
use link::calls::projects::{Act, Ask, Found, Heard, Host, Known, Step, Use};
use link::calls::repo::{self, tilde};
use link::model::{BotId, Machine, Trouble};
use rune::{Cx, El, TextEdit, Tx};

use self::discovery::{Block, Finds, Repo, Search};
use self::flow::{Flow, Phase, Row};
pub(super) use self::view::merges_switch;
use super::settings::{self, Page};
use super::{Part, Place};
use crate::State as App;
use crate::commands::{Command, On};
use crate::kit::{Toast, chosen};

const NAME_MOST: usize = 80;

/// Whether it is fleetd's computers, not a machine of the team's.
pub(crate) fn ours(machine: &str) -> bool {
    machine == "hosted"
}

#[derive(Default)]
pub struct State {
    open: bool,
    flow: Flow,
    form: Form,
    known: Knows,
    /// The bot just made: its chat opens once the workspace lists it.
    goes: Option<BotId>,
    /// Something it can use is held over the window.
    over: bool,
    manage: manage::State,
}

/// What is typed and picked.
#[derive(Default)]
struct Form {
    name: TextEdit,
    repos: Vec<Repo>,
    /// The field for one more, while it is open, and what it lists.
    adding: Option<Search>,
    text: TextEdit,
    picked: usize,
    /// About the repos: where a dropped one came from, or why one can't be added.
    note: Option<Note>,
    /// Why Create didn't go, until the next edit.
    refused: Option<String>,
    /// fleetd merges its pull requests.
    merges: bool,
    /// Create waits for the machines to be known.
    looking: bool,
}

#[derive(Clone, Debug, PartialEq)]
struct Note {
    says: String,
    problem: bool,
}

/// What the workspace said, kept while the dialog is closed.
#[derive(Default)]
struct Knows {
    /// This computer's name.
    computer: String,
    answer: Option<Result<Found, Trouble>>,
    bots: Vec<Known>,
    /// The hosts beside GitHub, by name, and what each has.
    hosts: Vec<String>,
    has: Vec<Host>,
    machines: Vec<Machine>,
    /// All of it together, once there is an answer.
    finds: Option<Finds>,
}

/// What it opens with.
#[derive(Default)]
struct Prefill {
    /// An address or a path.
    text: String,
    note: Option<Note>,
    machine: Option<String>,
}

impl Part for State {
    fn tick(s: &mut App, _: f64, tx: &mut Tx) -> bool {
        manage::copies(s, tx);
        let mine = &mut s.screens.newbot;
        // A machine that came back changes what can be picked.
        let mut again = false;
        if mine.known.answer.is_some() && mine.known.machines != s.machines {
            mine.known.machines.clone_from(&s.machines);
            found(s);
            again = true;
        }
        let goes = s.screens.newbot.goes.as_ref();
        if let Some(bot) = goes.filter(|id| s.bots.iter().any(|b| b.id == **id)) {
            let bot = bot.clone();
            s.screens.newbot.goes = None;
            s.open_chat(bot, None);
            again = true;
        }
        again
    }

    fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
        let mine = &s.screens.newbot;
        if mine.over {
            return Some(view::drop_here(cx));
        }
        if mine.open {
            return Some(view::dialog(s, cx));
        }
        manage::layer(s, cx)
    }

    fn on(s: &App, command: Command) -> On {
        match command {
            Command::NewBot if can(s) => On::Yes,
            Command::NewBot => On::Grey,
            _ => On::Hidden,
        }
    }

    fn run(s: &mut App, _: Command, _: &mut Tx) {
        open(s, None);
    }

    fn takes(place: &Place) -> bool {
        *place == Place::NewBot
    }

    fn go(s: &mut App, _: Place, _: &mut Tx) {
        open(s, None);
    }
}

/// It needs a workspace under it.
fn can(s: &App) -> bool {
    super::trouble::missing(s).is_none() && super::shown(s) != super::Screen::SignIn
}

fn ask(s: &App, ask: Ask) {
    s.send(ask.into());
}

/// Opens it: from the sidebar's +, the palette, the menu, or with what was dropped.
fn open(s: &mut App, prefill: Option<Prefill>) {
    let here = s.screens.newbot.this_one().map(|m| m.id.clone());
    let mine = &mut s.screens.newbot;
    // One made while the dialog was hidden is done with. One refused shows why, with the way back to what was typed.
    if !mine.flow.busy() {
        if matches!(mine.flow.phase, Phase::Made(_)) {
            mine.fresh();
        }
        if let Some(prefill) = prefill {
            mine.flow = Flow::default();
            mine.form.refused = None;
            mine.form.note = prefill.note;
            let repo = discovery::reads(&prefill.text);
            let repo = repo.map(|r| r.on(prefill.machine.or(here)));
            mine.form.take(repo);
        }
    }
    show(s);
}

fn show(s: &mut App) {
    s.menu = None;
    if !std::mem::replace(&mut s.screens.newbot.open, true) {
        ask(s, Ask::Look);
    }
}

/// The dialog is up, or the bot it made isn't listed yet.
pub(crate) fn at_work(s: &App) -> bool {
    s.screens.newbot.open || s.screens.newbot.goes.is_some()
}

/// One still adding goes on out of sight; else the next one begins anew.
fn close(s: &mut App) {
    let mine = &mut s.screens.newbot;
    mine.open = false;
    if !mine.flow.busy() {
        mine.fresh();
    }
    ask(s, Ask::Leave);
}

impl Form {
    fn take(&mut self, repo: Option<Repo>) {
        let new = |r: &Repo| self.repos.iter().all(|have| have.key() != r.key());
        self.repos.extend(repo.filter(new));
    }

    fn close_field(&mut self) {
        self.adding = None;
        self.text = TextEdit::default();
        self.picked = 0;
    }
}

impl State {
    fn fresh(&mut self) {
        self.flow = Flow::default();
        self.form = Form::default();
    }

    /// This computer, when it is one of the workspace's machines.
    fn this_one(&self) -> Option<&Machine> {
        discovery::this_one(&self.known.machines, &self.known.computer)
    }

    /// The machine its first folder is on.
    fn picked(&self) -> Option<&str> {
        flow::own(&self.form.repos)?.machine()
    }

    fn search(&mut self) {
        let form = &mut self.form;
        if form.adding.is_some() {
            let new = discovery::search(&form.text.text, self.known.finds.as_ref(), &form.repos);
            if form.adding.as_ref() != Some(&new) {
                form.picked = 0;
                form.adding = Some(new);
            }
        }
    }

    fn block(&self) -> Option<Block> {
        let finds = self.known.finds.as_ref()?;
        let text = self.form.adding.as_ref().map(|_| &*self.form.text.text);
        discovery::block(finds, finds.target(self.picked()), &self.form.repos, text)
    }

    /// Why a folder can't be added: it is a bot already, or on another machine than the bot will be.
    fn not_here(&self, path: &str, machine: Option<&str>) -> Option<String> {
        let to = || Some(&*self.known.finds.as_ref()?.target(self.picked())?.id);
        if let Some(bot) = discovery::bot_at(&self.known.bots, machine.or_else(to), path) {
            return Some(discovery::is_already(path, bot));
        }
        let (own, there) = (self.picked()?, machine?);
        let name = |id: &str| {
            let all = &mut self.known.machines.iter();
            all.find(|m| m.id == id).map_or(id.into(), |m| m.name.clone())
        };
        (own != there).then(|| {
            let (path, there, own) = (tilde(path), name(there), name(own));
            format!("{path} is on {there}, and this bot will be on {own}. Add it by its repo's address instead.")
        })
    }
}

/// An edit takes back what was said about the one before.
fn edited(s: &mut App) {
    let mine = &mut s.screens.newbot;
    (mine.form.note, mine.form.refused) = (None, None);
    mine.search();
}

/// The + beside the repos.
fn add_field(s: &mut App, tx: &mut Tx) {
    let form = &mut s.screens.newbot.form;
    form.adding.get_or_insert_default();
    edited(s);
    tx.focus(view::ADD, true);
}

fn close_field(s: &mut App, tx: &mut Tx) {
    s.screens.newbot.form.close_field();
    edited(s);
    tx.focus(view::PLUS, false);
}

fn pick(s: &mut App, repo: Repo, tx: &mut Tx) {
    let mine = &mut s.screens.newbot;
    if let Repo::Folder { path, machine, .. } = &repo {
        let no = if path.starts_with('/') {
            mine.not_here(path, machine.as_deref())
        } else {
            Some(discovery::FULL_PATH.into())
        };
        if let Some(says) = no {
            mine.form.note = Some(Note {
                says,
                problem: true,
            });
            return;
        }
    }
    mine.form.take(Some(repo));
    close_field(s, tx);
}

/// A folder of this computer.
fn browse(_: &mut App, tx: &mut Tx) {
    let options = rune::FileDialogOptions {
        title: "Add a bot".into(),
        confirm_label: Some("Add".into()),
        ..Default::default()
    };
    tx.open_folder(options, |s: &mut App, picked, tx| {
        let Some(path) = chosen(s, picked) else {
            return;
        };
        let here = s.screens.newbot.this_one().map(|m| m.id.clone());
        pick(s, Repo::folder(path.to_string_lossy(), here), tx);
    });
}

fn leave_out(s: &mut App, key: &str) {
    s.screens.newbot.form.repos.retain(|r| r.key() != key);
    edited(s);
}

/// What is wrong with the name; an empty one says nothing yet.
fn name_problem(name: &str) -> Option<&'static str> {
    if name.trim().chars().count() > NAME_MOST {
        return Some("Keep it under 80 characters");
    }
    name.contains(['\r', '\n']).then_some("One line")
}

fn create(s: &mut App) {
    let mine = &mut s.screens.newbot;
    if name_problem(&mine.form.name.text).is_some() || mine.form.looking {
        return;
    }
    match start(mine) {
        Ok(Some(create)) => ask(s, create),
        Ok(None) => mine.form.looking = true,
        Err(why) => mine.form.refused = Some(why),
    }
}

/// The bot as it stands, with a repo typed and not yet added; nothing while the machines aren't known.
fn start(mine: &mut State) -> Result<Option<Ask>, String> {
    let typed = mine.form.adding.as_ref().map(|_| &*mine.form.text.text);
    let typed = typed.and_then(discovery::typed).transpose()?;
    if let Some(Repo::Folder { path, machine, .. }) = &typed
        && let Some(no) = mine.not_here(path, machine.as_deref())
    {
        return Err(no);
    }
    let Some(finds) = &mine.known.finds else {
        return Ok(None);
    };
    if let Some(no) = finds.refuses(mine.form.repos.iter().chain(&typed)) {
        return Err(no);
    }
    match mine.block() {
        Some(Block::Says(why)) => return Err(why),
        Some(Block::Nothing) => {
            let why = "No machine is online: start fleetd on one of your computers, or connect one in Settings › \
                       Workspace › Machines.";
            return Err(why.into());
        }
        None => {}
    }
    let to = finds.target(mine.picked()).map(|w| w.id.clone());
    let form = &mut mine.form;
    if typed.is_some() {
        form.take(typed);
        form.close_field();
        form.note = None;
    }
    let name = flow::name(&form.name.text, &form.repos);
    if name.is_empty() {
        return Err("Name it, or add a repo.".into());
    }
    Ok(Some(mine.flow.start(name, to, &form.repos, false)))
}

/// Get started's bot.
pub(super) struct First {
    /// When there is no repo to take it from.
    pub name: Option<String>,
    /// `owner/name`.
    pub repo: Option<String>,
    /// Its checkout, and the machine that has it.
    pub folder: Option<(String, String)>,
    pub merges: bool,
}

/// Makes a bot without the dialog: Get started says how it goes.
pub(super) fn begin(s: &mut App, first: First) {
    let mine = &mut s.screens.newbot;
    if mine.flow.busy() {
        return;
    }
    mine.fresh();
    let repo = match (first.folder, first.repo) {
        (Some((path, machine)), _) => Some(Repo::folder(path, Some(machine))),
        (None, repo) => repo.map(Repo::Clone),
    };
    mine.form.merges = first.merges;
    mine.form.take(repo);
    let repos = &mine.form.repos;
    let name = flow::name(first.name.as_deref().unwrap_or_default(), repos);
    let create = mine.flow.start(name, None, repos, !repos.is_empty());
    ask(s, create);
}

/// How the bot being made is doing.
pub(super) enum Going {
    No,
    Creating(String),
    Failed(String),
}

pub(super) fn going(s: &App) -> Going {
    let mine = &s.screens.newbot;
    match &mine.flow.phase {
        Phase::Creating { title } => Going::Creating(title.clone()),
        Phase::Failed { message, fix, .. } => Going::Failed(discovery::problem(message, fix.as_deref())),
        // Its chat opens once the workspace lists it.
        Phase::Made(bot) if mine.goes.is_some() => Going::Creating(bot.title.clone()),
        _ => Going::No,
    }
}

/// What the machines and GitHub had, as it was last heard.
pub(super) fn answer(s: &App) -> Option<&Result<Found, Trouble>> {
    s.screens.newbot.known.answer.as_ref()
}

/// This computer, when it is one of the workspace's machines.
pub(super) fn computer(s: &App) -> Option<&Machine> {
    s.screens.newbot.this_one()
}

/// Somebody else is done looking at what was found.
pub(super) fn looked(s: &App) {
    if !s.screens.newbot.open {
        ask(s, Ask::Leave);
    }
}

/// Everything found, put together anew.
fn found(s: &mut App) {
    let mine = &mut s.screens.newbot;
    let known = &mut mine.known;
    known.finds = known.answer.as_ref().map(|a| Finds::new(a, &known.has, &known.machines));
    mine.search();
    if mine.known.finds.is_some() && std::mem::take(&mut mine.form.looking) {
        create(s);
    }
}

fn retry(s: &mut App, key: &str, using: Option<Use>) {
    if let Some(again) = s.screens.newbot.flow.retry(key, using) {
        ask(s, again);
    }
}

fn dismiss(s: &mut App, key: &str) {
    if let Some(forget) = s.screens.newbot.flow.dismiss(key) {
        ask(s, forget);
    }
}

/// From what went wrong to the form, as it was.
fn back(s: &mut App) {
    s.screens.newbot.flow = Flow::default();
}

/// A toast with the dialog behind it.
fn trouble(title: String, more: String) -> Toast {
    Toast::new(title, more).bad().action("Show", |s, _| show(s))
}

fn made(s: &mut App, out: Result<link::calls::projects::Made, Trouble>) {
    let mine = &mut s.screens.newbot;
    for next in mine.flow.made(out) {
        ask(s, next);
    }
    let mine = &mut s.screens.newbot;
    match &mine.flow.phase {
        Phase::Made(bot) => {
            mine.goes = Some(bot.id.clone());
            let (id, title) = (bot.id.clone(), bot.title.clone());
            if mine.form.merges {
                ask(s, Ask::Merges(id));
            }
            if s.screens.newbot.flow.jobs.iter().all(|j| matches!(j.row, Row::Added { .. })) {
                // Nothing is left to show.
                if s.screens.newbot.open {
                    close(s);
                } else {
                    s.screens.newbot.fresh();
                }
                s.toast = Some(Toast::new(format!("{title} is ready"), "").good());
            }
        }
        // Get started says it itself.
        Phase::Failed { title, message, .. } if !mine.open && s.screen != super::Screen::Start => {
            s.toast = Some(trouble(format!("Couldn't create {title}"), message.clone()));
        }
        _ => {}
    }
}

fn step(s: &mut App, bot: &BotId, key: &str, step: Step) {
    let mine = &mut s.screens.newbot;
    let before = mine.flow.outcome();
    mine.flow.step(bot, key, step);
    if mine.open || before.is_some() {
        return;
    }
    match mine.flow.outcome() {
        Some((title, true)) => s.toast = Some(trouble(title, String::new())),
        Some((title, false)) => {
            mine.fresh();
            s.toast = Some(Toast::new(title, "").good());
        }
        None => {}
    }
}

/// What the link says.
pub(crate) fn heard(s: &mut App, heard: Heard) {
    let known = &mut s.screens.newbot.known;
    match heard {
        Heard::Computer(name) => {
            known.computer = name;
            known.machines.clone_from(&s.machines);
        }
        Heard::Dropped(what) => dropped(s, what),
        Heard::Found(answer) => {
            known.answer = Some(answer);
            known.machines.clone_from(&s.machines);
            found(s);
            super::start::found(s);
        }
        Heard::Bots(bots) => known.bots = bots,
        Heard::Hosts(names) => {
            known.hosts = names;
            known.has.clear();
            found(s);
        }
        Heard::Host(host) => {
            known.has.push(host);
            found(s);
        }
        Heard::Made(out) => made(s, out),
        Heard::Step { bot, key, step: at } => step(s, &bot, &key, at),
        Heard::Path(out) => manage::path(s, out),
        Heard::Holds { bot, holds } => manage::holds(s, &bot, holds),
        Heard::Did { bot, act, out } => match (act, out) {
            (Act::Merges, Ok(())) => {}
            (Act::Merges, Err(why)) => merges_not(s, &bot, &why),
            (act, out) => manage::did(s, &bot, act, out),
        },
    }
}

fn title(s: &App, bot: &BotId) -> String {
    if let Phase::Made(b) = &s.screens.newbot.flow.phase
        && b.id == *bot
    {
        return b.title.clone();
    }
    manage::known(s, bot).unwrap_or_else(|| "the bot".into())
}

fn merges_not(s: &mut App, bot: &BotId, why: &Trouble) {
    let title = title(s, bot);
    let why = discovery::problem(&why.message, why.fix.as_deref());
    let more = format!("{why} Change it in Settings › Bots › {title} › Rules & access › Who merges.");
    s.toast = Some(Toast::new(format!("You still merge {title}'s PRs"), more).bad());
}

/// Takes what is dropped on `root` and could be a bot: a folder, a file that links to a repo, an address.
pub fn drops(root: El) -> El {
    root.on_drop_files(|s: &mut App, paths: &[PathBuf], _: &mut Tx| {
        s.screens.newbot.over = false;
        if let Some(path) = paths.first() {
            ask(s, Ask::Drop(path.clone()));
        }
    })
    .accepts_files(dropped::may_be)
    .accepts_drag(|s: &App, _: &[PathBuf]| can(s))
    .on_drop_text(|s: &mut App, text: &str, _: &mut Tx| {
        s.screens.newbot.over = false;
        address(s, text);
    })
    .on_drop_hover(|s: &mut App, over: bool, _: &mut Tx| s.screens.newbot.over = over && can(s))
}

fn address(s: &mut App, text: &str) {
    if !can(s) {
        return;
    }
    let problem = |says| Note {
        says,
        problem: true,
    };
    let prefill = match repo::first(text).or_else(|| repo::pasted(text.trim())) {
        Some(repo) => Prefill {
            text: repo,
            ..Prefill::default()
        },
        None => match discovery::other_host(text) {
            Some(why) => Prefill {
                note: Some(problem(why)),
                ..Prefill::default()
            },
            None => return,
        },
    };
    open(s, Some(prefill));
}

fn dropped(s: &mut App, what: Dropped) {
    let here = s.screens.newbot.this_one().map(|m| m.name.clone());
    let (text, says, problem) = match (what, here) {
        (Dropped::Link { file, repo }, _) => (repo, format!("From {file}."), false),
        (Dropped::Folder { path, git: true, .. }, Some(here)) => {
            (path, format!("A folder on this computer, which is {here}."), false)
        }
        (Dropped::Folder { path, .. }, Some(_)) => {
            let at = tilde(&path);
            let says = "isn't a git checkout yet: run git init there first, or pick its repo's folder.";
            (path, format!("{at} {says}"), true)
        }
        (Dropped::Folder { repo: Some(repo), .. }, None) => {
            let (name, host) = (repo::path(&repo), repo::host(&repo).name());
            let says = "This computer isn't one of your machines, so fleetd clones";
            let says = format!("{says} {name} from {host} instead.");
            (repo, says, false)
        }
        (Dropped::Folder { path, .. }, None) => {
            let says = format!(
                "{} is on this computer, which isn't one of your machines, and fleetd couldn't find a remote it can \
                 clone. Paste the repo's URL, or add this computer with `fleetd machine add --local`.",
                tilde(&path)
            );
            (String::new(), says, true)
        }
    };
    let prefill = Prefill {
        text,
        note: Some(Note { says, problem }),
        machine: None,
    };
    open(s, Some(prefill));
}

/// Settings, instead of the dialog.
fn to_settings(s: &mut App, page: Page) {
    close(s);
    settings::show(s, page);
}
