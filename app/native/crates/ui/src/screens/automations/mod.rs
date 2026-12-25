//! What a bot does by itself, and its skills: two pages of the bot's settings.
//!
//! The link reads the list and the runs while they are on show (`tick` says which) and again when one changes. An act is
//! in `doing` until it is answered, one at a time for each automation; what came of it stands under its row.

mod cron;
mod edit;
mod form;
mod list;
mod runs;
pub mod skills;
mod watch;
mod words;

use std::collections::BTreeMap;

use link::calls::automations::{
    Ask, Automation, Did, Heard, Kind, List, Run, State as RunState,
};
use link::model::BotId;
use rune::{Cx, El, Tx};

use self::form::{Form, Watcher};
use super::Part;
use super::settings::parts::{Kept, Leaf, leaf, note, said};
use super::settings::{self, Page};
use crate::State as App;
use crate::kit::Toast;

#[derive(Default)]
pub struct State {
    skills: skills::State,
    /// Whose list the link was told is on show.
    told: Option<BotId>,
    /// Whose `list` is, which stays when the page is left.
    of: Option<BotId>,
    list: Kept<List>,
    open: Open,
    runs: Kept<Vec<Run>>,
    form: Form,
    watcher: Watcher,
    /// By the automation, or the request that makes one, with the bot it is for.
    doing: BTreeMap<String, (BotId, Doing)>,
    /// What came of the last act with it, and whether it went well.
    echo: BTreeMap<String, (bool, String)>,
    /// Webhooks made just now. Each is shown this once: they stay until the person has them.
    addresses: Vec<Address>,
    deleting: Option<Deleting>,
    /// The check-ins turned on that the list of their bot doesn't have yet, each with its request.
    check_in: Vec<(BotId, String)>,
}

/// What the page shows.
#[derive(Clone, Debug, Default, PartialEq)]
enum Open {
    #[default]
    List,
    Runs {
        id: String,
        name: String,
    },
    /// `form` is on show.
    Edit,
    /// `watcher` is.
    Watch,
}

#[derive(Clone, Debug, PartialEq)]
enum Doing {
    Pause(bool),
    Run,
    Rotate,
    Delete,
    /// The editor's, by the name it had.
    Save(String),
    CheckIn,
}

struct Address {
    bot: BotId,
    /// Its automation's.
    id: String,
    name: String,
    url: String,
    copied: i64,
}

struct Deleting {
    id: String,
    name: String,
    what: What,
    error: Option<String>,
}

#[derive(Clone, Copy, PartialEq)]
enum What {
    Automation,
    Watcher,
    CheckIn,
}

impl State {
    fn is(&self, id: &str) -> Option<&Doing> {
        self.doing.get(id).map(|(_, doing)| doing)
    }

    fn find(&self, id: &str) -> Option<&Automation> {
        self.list.last.as_ref()?.automations.iter().find(|a| a.id == id)
    }

    /// The SKILL.md in the editor, as it stands.
    pub fn typed_skill(&self) -> String {
        self.skills.draft.text.to_string()
    }

    pub fn skill_is_off(&self, origin: &str, name: &str) -> bool {
        let mut all = self.skills.list.last.iter().flat_map(|l| &l.skills);
        all.any(|x| x.origin.as_str() == origin && x.name == name && x.off)
    }

    /// What the last act with it came to.
    pub fn echo(&self, id: &str) -> Option<&(bool, String)> {
        self.echo.get(id)
    }

    pub fn is_paused(&self, id: &str) -> bool {
        self.find(id).is_some_and(|a| self.paused(a))
    }

    /// Whether it is paused, or is about to be.
    fn paused(&self, a: &Automation) -> bool {
        match self.is(&a.id) {
            Some(Doing::Pause(to)) => *to,
            _ => a.paused,
        }
    }

    /// The page is left, or another bot's comes: what was open on it closes.
    fn fresh(&mut self) {
        (self.open, self.deleting) = (Open::List, None);
        (self.form, self.watcher) = (Form::default(), Watcher::default());
        self.echo.clear();
        self.check_in.retain(|(_, id)| self.doing.contains_key(id));
    }

    /// The request that adds the check-in to the open bot.
    fn adding(&self) -> Option<&str> {
        let mut all = self.check_in.iter();
        all.find(|(bot, _)| Some(bot) == self.of.as_ref()).map(|(_, id)| &**id)
    }
}

fn mine(s: &mut App) -> &mut State {
    &mut s.screens.automations
}

/// One act with one automation at a time.
fn act(s: &mut App, id: &str, doing: Doing, ask: Ask) {
    let mine = mine(s);
    let Some(bot) = mine.of.clone() else { return };
    if mine.doing.contains_key(id) {
        return;
    }
    mine.doing.insert(id.into(), (bot, doing));
    mine.echo.remove(id);
    s.send(ask.into());
}

fn pause(s: &mut App, id: &str, paused: bool) {
    act(s, id, Doing::Pause(paused), Ask::Pause(id.into(), paused));
}

fn run(s: &mut App, id: &str) {
    act(s, id, Doing::Run, Ask::Run(id.into()));
}

/// Its runs, in the list's place.
fn show_runs(s: &mut App, id: &str) {
    let Some(name) = mine(s).find(id).map(|a| a.name.clone()) else {
        return;
    };
    let id = String::from(id);
    s.send(Ask::Runs(Some(id.clone())).into());
    mine(s).runs = Kept::default();
    mine(s).open = Open::Runs { id, name };
}

fn back(s: &mut App) {
    if matches!(mine(s).open, Open::Runs { .. }) {
        s.send(Ask::Runs(None).into());
    }
    mine(s).open = Open::List;
}

impl Part for State {
    fn tick(s: &mut App, _: f64, _: &mut Tx) -> bool {
        let settings = &s.screens.settings;
        let on = settings.open && settings.page == Page::Automations;
        let want = on.then(|| settings::bot_id(s)).flatten();
        if want != s.screens.automations.told {
            let mine = mine(s);
            mine.fresh();
            if want.is_some() && want != mine.of {
                (mine.list, mine.of) = (Kept::default(), want.clone());
            }
            mine.told = want.clone();
            s.send(Ask::Show(want).into());
            s.send(Ask::Runs(None).into());
        }
        skills::tick(s);
        false
    }

    fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
        if !s.screens.settings.open {
            return None;
        }
        match &s.screens.automations.deleting {
            Some(deleting) => Some(list::deleting(s, cx, deleting)),
            None => skills::layer(s, cx),
        }
    }
}

/// What the link says.
pub(crate) fn heard(s: &mut App, heard: Heard) {
    let mine = mine(s);
    match heard {
        Heard::List { bot, list } if mine.of.as_ref() == Some(&bot) => {
            mine.list.heard(list);
            if mine.list.last.iter().any(|l| l.automations.iter().any(list::checks_in)) {
                mine.check_in.retain(|(of, _)| *of != bot);
            }
        }
        Heard::Runs { id, runs } if matches!(&mine.open, Open::Runs { id: on, .. } if *on == id) => {
            mine.runs.heard(runs);
        }
        Heard::List { .. } | Heard::Runs { .. } => {}
        Heard::Did { id, out } => {
            if let Some((bot, doing)) = mine.doing.remove(&id) {
                did(s, bot, id, doing, out);
            }
        }
    }
}

fn did(s: &mut App, bot: BotId, id: String, doing: Doing, out: Result<Did, link::model::Trouble>) {
    let mine = mine(s);
    let why = match out {
        Err(why) => said(&why),
        Ok(out) => {
            let all = mine.list.last.iter_mut().flat_map(|l| &mut l.automations);
            match (&doing, out) {
                // As it is now, before the list is read again: the switch doesn't step back meanwhile.
                (Doing::Pause(to), _) => all.filter(|a| a.id == id).for_each(|a| a.paused = *to),
                (Doing::Delete, _) => {
                    mine.deleting.take_if(|d| d.id == id);
                    if let Some(l) = &mut mine.list.last {
                        l.automations.retain(|a| a.id != id);
                    }
                }
                // Its row stays on until the list has it.
                (Doing::CheckIn, _) => {}
                (_, Did::Ran(run)) => {
                    let of = mine.find(&id).and_then(|a| a.watch.as_ref()).map(|w| w.kind.clone());
                    mine.echo.insert(id.clone(), ran(&run, of.as_ref()));
                }
                (doing, out) => {
                    if let Did::Address { id: of, name, url } = out {
                        mine.addresses.retain(|a| a.id != of);
                        mine.addresses.push(Address {
                            bot,
                            id: of,
                            name,
                            url,
                            copied: 0,
                        });
                    }
                    if matches!(doing, Doing::Save(_)) && mine.saves(&id) {
                        mine.open = Open::List;
                    }
                }
            }
            return;
        }
    };
    match doing {
        Doing::Save(_) if mine.saves(&id) => match mine.open {
            Open::Watch => mine.watcher.error = Some(why),
            _ => mine.form.error = Some(why),
        },
        // Its editor was left meanwhile, with what was typed.
        Doing::Save(name) => s.toast = Some(Toast::new(format!("“{name}” isn't saved"), why).bad()),
        Doing::Delete if mine.deleting.as_ref().is_some_and(|d| d.id == id) => {
            mine.deleting.iter_mut().for_each(|d| d.error = Some(why.clone()));
        }
        // Another bot's page is open by now: nothing of it stays.
        Doing::CheckIn if mine.adding() != Some(&*id) => mine.check_in.retain(|(_, of)| *of != id),
        Doing::CheckIn => {
            mine.echo.insert(CHECK_IN.into(), (false, why));
        }
        _ => {
            mine.echo.insert(id, (false, why));
        }
    }
}

/// Where a check-in that couldn't be added says so: it has no id yet.
const CHECK_IN: &str = "checkin";

impl State {
    /// Whether this save is the open editor's.
    fn saves(&self, id: &str) -> bool {
        match self.open {
            Open::Edit => self.form.id() == id,
            Open::Watch => self.watcher.id() == id,
            _ => false,
        }
    }
}

/// What a press on "Run now" came to.
fn ran(run: &Run, watches: Option<&Kind>) -> (bool, String) {
    let state = words::state(&run.state).to_lowercase();
    let why = run.why.as_deref().map_or(state, cron::capital);
    let why = why.trim_end_matches('.');
    // Only an automation's run opens an order; a watcher just looks.
    let runs = match watches {
        None => run.order.is_some(),
        Some(_) => run.state == RunState::Running,
    };
    match (runs, watches) {
        (true, None) => (true, "Running. Follow it in the chat.".into()),
        (true, Some(Kind::CheckIn)) => {
            let says = "Checking in. An offer comes in the chat only if something waits.";
            (true, says.into())
        }
        (true, Some(_)) => {
            let says = "Looking. It speaks in the chat only if something is off.";
            (true, says.into())
        }
        (false, None) => (false, format!("Not run: {why}.")),
        (false, Some(_)) => (false, format!("Not now: {why}.")),
    }
}

/// The same, about skills.
pub(crate) use self::skills::heard as learned;

/// Automations of the open bot, as a page of Settings.
pub fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    let Some(bot) = settings::bot_id(s) else {
        return leaf().child(note(cx, "Automations belong to a bot: make one first."));
    };
    match &s.screens.automations.open {
        Open::List => list::page(s, cx, &bot),
        Open::Runs { id, name } => runs::page(s, cx, &bot, id, name),
        Open::Edit => edit::page(s, cx),
        Open::Watch => watch::page(s, cx),
    }
}
