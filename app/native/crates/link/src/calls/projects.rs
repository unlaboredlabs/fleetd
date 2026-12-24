//! Making a bot, and what a person does to one: what it can be made of, its repos coming in, and a new name, the
//! archive and its end.
//!
//! A repo is added with one call. A clone goes on after its answer and says how far it is in events that carry the
//! answer's id; one can come before that answer. The window hears each step under the key it gave the repo.

use std::path::PathBuf;
use std::time::Duration;

use super::Desk;
use super::dropped::{self, Dropped};
use super::shown::unread;
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::{BotId, Trouble};
use crate::row::id_json;
use crate::wire::{Shape, Time, Wire};
use crate::{names, wire};

/// Making a bot and adding a repo ask GitHub first.
const SLOW: Duration = Duration::from_secs(120);
const REMOVE: Duration = Duration::from_secs(20);
/// After the link was down: how long a clone may stay silent before it counts as lost. Git says how far it is far
/// more often.
const SILENT: Duration = Duration::from_secs(20);
/// Events that came before the answer naming them.
const EARLY: usize = 64;

wire! {
    HubInfo = "HubInfoOutput" { admin "admin": Option<bool>, me "me": Option<Me>, left_out "leftOut": Vec<String> }
    Me = "Person" { role "role": String }

    /// What a bot can be made of.
    Found = "ProjectDiscoverOutput" { best "best": Option<String>, github "github": GitHub, machines "machines": Vec<Place> }
    GitHub = "GitHubRepos" { problem "problem": Option<Problem>, repos "repos": Vec<Remote> }
    Remote = "GitHubCandidate" {
        repo "repo": String,
        about "description": Option<String>,
        checkouts "checkouts": Vec<Checkout>,
    }
    Checkout = "Checkout" { machine "machineId": String, project "projectId": Option<String> }
    Place = "MachineRepos" {
        machine "machineId": String,
        online "online": bool,
        /// Where a new bot's folder goes; a machine whose fleetd can't make one doesn't say.
        root "projectsRoot": Option<String>,
        problem "problem": Option<Problem>,
        repos "repos": Vec<Folder>,
    }
    Folder = "FoundRepo" {
        name "name": String,
        path "path": String,
        project "projectId": Option<String>,
        remote "remote": Option<String>,
        repo "repo": Option<String>,
    }
    Problem = "ProjectProblem" { message "message": String, fix "fix": Option<String> }

    Listed = "ProjectGetOutput" { bots "projects": Vec<Known> }
    /// A bot, archived or not, by the folder it has.
    Known = "ProjectSummary" {
        machine "machineId": String,
        project "projectId": String,
        title "title": String,
        root "workspaceRoot": String,
        archived "archivedAt": Option<Time>,
        repos "repos": Vec<Repo>,
    }
    Repos = "ProjectRepoListOutput" { repos "repos": Vec<Repo> }
    Repo = "ProjectRepo" { checkout "checkout": Ref, key "repoKey": Option<String>, path "path": Option<String> }
    Ref = "ProjectRef" { machine "machineId": String, project "projectId": String }

    Apps = "HostAppGetOutput" { apps "apps": Vec<App> }
    App = "HostApp" { host "host": String, name "name": String, state "state": AppState }
    /// What the workspace's app reaches on GitCafe or Origin.
    Host = "HostAppReposOutput" {
        problem "problem": Option<String>,
        refused "refused": Vec<Refused>,
        repos "repos": Vec<HostRepo>,
    }
    HostRepo = "HostAppRepo" { repo "repo": String }
    /// One that can't be added from there: a copy of a GitHub repo.
    Refused = "HostAppRefused" { repo "repo": String, why "why": String }

    AddOut = "ProjectAddOutput" { machine "machineId": String, project "projectId": Option<String>, path "path": String }
    RepoOut = "ProjectRepoAddOutput" {
        path "path": String,
        add "addId": Option<String>,
        repo "repo": Option<Repo>,
        archived "archived": Option<Ref>,
        beside "separateFrom": Option<String>,
    }
    Progress = "CloneProgressData" { phase "phase": Phase, percent "percent": Option<u64>, detail "detail": Option<String> }
    Failure = "ProjectAddFailedData" { code "code": String, message "message": String, fix "fix": Option<String> }
    Added = "ProjectAddedData" { path "path": String }

    SettingsOut = "ProjectSettingsGetOutput" { settings "settings": Settings }
    Settings = "ProjectSettings" {
        root "workspaceRoot": String,
        copies "worktrees": Option<Copies>,
        unknown "worktreesUnknown": Option<String>,
    }
    Copies = "ProjectWorktrees" { all "worktrees": Vec<Copy> }
    /// A working copy one of its agents has.
    Copy = "ProjectWorktree" { path "path": String, branch "branch": Option<String>, unsaved "uncommitted": bool }
}

names! {
    AppState = "HostAppState" { Setup "setup", Connected "connected" }
    Phase = "ClonePhase" {
        Starting "starting",
        Receiving "receiving",
        Resolving "resolving",
        CheckingOut "checking_out",
        Inspecting "inspecting",
    }
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &[
    "host_app_get",
    "host_app_repos",
    "hub_info",
    "project_add",
    "project_archive",
    "project_discover",
    "project_get",
    "project_remove",
    "project_repo_add",
    "project_repo_list",
    "project_settings_get",
    "project_settings_set",
];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    vec![
        HubInfo::shape(),
        Found::shape(),
        Listed::shape(),
        Repos::shape(),
        Apps::shape(),
        Host::shape(),
        AddOut::shape(),
        RepoOut::shape(),
        Progress::shape(),
        Failure::shape(),
        Added::shape(),
        SettingsOut::shape(),
    ]
}

/// What a bot is made of.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct New {
    pub title: String,
    pub machine: Option<String>,
    /// The folder that becomes its own; none: its machine makes one.
    pub folder: Option<String>,
    /// Repos follow, so its new folder stays a plain one, and its lead says hello once they are in.
    pub repos: bool,
    /// Its lead reads the repo and writes first, whatever it is made of.
    pub intro: bool,
    /// What its lead runs on, when that isn't the workspace's own choice.
    pub profile: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Source {
    /// A repository of a host, by its name.
    Clone(String),
    /// A folder on the bot's machine.
    Folder(String),
}

/// The clone's folder already holds that repo.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Use {
    Same,
    Separate,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Ask {
    /// New bot opened: what a bot can be made of, read anew.
    Look,
    /// It closed.
    Leave,
    /// Something was dropped on the window.
    Drop(PathBuf),
    Create(New),
    Add {
        bot: BotId,
        /// The window's own word for it.
        key: String,
        source: Source,
        using: Option<Use>,
    },
    /// Its row was taken out.
    Forget(BotId, String),
    /// fleetd merges its pull requests.
    Merges(BotId),
    Rename(BotId, String),
    /// Into the archive, or out of it.
    Archive(BotId, bool),
    /// What its end would take with it.
    Holds(BotId),
    /// Its end; `folder`: its folder too.
    Remove {
        bot: BotId,
        folder: bool,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    /// What this computer calls itself.
    Computer(String),
    Dropped(Dropped),
    Team(Team),
    Found(Result<Found, Trouble>),
    Bots(Vec<Known>),
    /// The hosts beside GitHub that the workspace is connected to, by name.
    Hosts(Vec<String>),
    /// One of them.
    Host(Host),
    Made(Result<Made, Trouble>),
    Step {
        bot: BotId,
        key: String,
        step: Step,
    },
    Holds {
        bot: BotId,
        holds: Result<Holds, Trouble>,
    },
    Did {
        bot: BotId,
        act: Act,
        out: Result<(), Trouble>,
    },
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Team {
    /// The person may change the workspace.
    pub admin: bool,
    /// It is one of fleetd's cloud, not a hub of their own.
    pub cloud: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Made {
    /// None: the hub made it and didn't say which.
    pub bot: Option<BotId>,
    pub path: String,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    /// `separate`: a copy beside a folder that was taken.
    Started {
        separate: bool,
    },
    Cloning(Progress),
    /// The link went before the hub answered.
    Unsure,
    Added {
        path: String,
        /// The bot that folder was until now; an older hub archives it.
        archived: Option<BotId>,
    },
    Failed {
        why: Trouble,
        there: Option<There>,
    },
}

/// Its folder is there already and holds the same repo.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum There {
    /// And the hub knows that no bot has it.
    Free,
    Unsaid,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Holds {
    pub path: String,
    /// It is a plain folder: no checkout, no branches.
    pub plain: bool,
    /// Its working copies with changes that were never committed, by branch or path; or why they can't be told.
    pub unsaved: Result<Vec<String>, Option<String>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Act {
    Merges,
    Renamed,
    Archived,
    Back,
    Removed { folder: bool },
}

pub enum Tag {
    Dropped(Option<Dropped>),
    Info,
    Found,
    Bots,
    Apps { cloud: bool },
    Host,
    Made,
    Added(BotId, String),
    /// The bot's repos, read after the link was down; `last`: what isn't there by now is lost.
    Repos(BotId, bool),
    Silent(BotId),
    Settings(BotId),
    Plain(BotId, Settings),
    Did(BotId, Act),
}

/// A repo on its way to a bot.
struct Job {
    bot: BotId,
    key: String,
    source: Source,
    add: Option<String>,
    /// Its call is out.
    asked: bool,
    /// Something was heard of it since the link is back.
    heard: bool,
}

#[derive(Default)]
pub struct Area {
    looking: bool,
    creating: bool,
    jobs: Vec<Job>,
    early: Vec<(String, Step)>,
}

fn at<A: super::Area>(desk: &mut dyn Desk<A>, tool: &str, input: &str, tag: A::Tag) {
    desk.call(tool, input, CALL_TIMEOUT, tag);
}

fn of(bot: &BotId) -> Obj {
    Obj::new()
        .str("machineId", &bot.machine)
        .str("projectId", &bot.project)
}

fn read<T: Wire>(answer: Result<Json<'_>, CallError>) -> Result<T, Trouble> {
    let got = answer.and_then(|j| T::wire(j).ok_or_else(unread));
    got.map_err(Into::into)
}

impl Area {
    fn look(&self, desk: &mut dyn Desk<Self>) {
        at(desk, "hub_info", "{}", Tag::Info);
        at(desk, "project_discover", "{}", Tag::Found);
        at(desk, "project_get", "{}", Tag::Bots);
    }

    /// A step of the job at `i`. Over, it is no longer followed.
    fn step(&mut self, desk: &mut dyn Desk<Self>, i: usize, step: Step) {
        let over = matches!(step, Step::Added { .. } | Step::Failed { .. });
        let job = &mut self.jobs[i];
        job.heard = true;
        let (bot, key) = (job.bot.clone(), job.key.clone());
        if over {
            self.jobs.remove(i);
        }
        desk.say(Heard::Step { bot, key, step });
        if !self.jobs.iter().any(|j| j.asked) {
            self.early.clear();
        }
    }

    fn find(&self, bot: &BotId, key: &str) -> Option<usize> {
        self.jobs
            .iter()
            .position(|j| j.bot == *bot && j.key == key)
    }

    fn listed(&mut self, desk: &mut dyn Desk<Self>, bot: &BotId, repos: &[Repo], last: bool) {
        for i in (0..self.jobs.len()).rev() {
            let job = &self.jobs[i];
            if job.bot != *bot || job.asked {
                continue;
            }
            if let Some(path) = repos.iter().find_map(|r| r.is(&job.source)) {
                let archived = None;
                self.step(desk, i, Step::Added { path, archived });
            } else if last && !job.heard {
                let why = Trouble {
                    code: "lost".into(),
                    message: "The connection dropped, and the workspace doesn't have it.".into(),
                    fix: None,
                };
                self.step(desk, i, Step::Failed { why, there: None });
            }
        }
        if !last && self.jobs.iter().any(|j| j.bot == *bot && !j.asked) {
            desk.later(SILENT, Tag::Silent(bot.clone()));
        }
    }

    fn repos(&self, desk: &mut dyn Desk<Self>, bot: BotId, last: bool) {
        let input = of(&bot).end();
        at(desk, "project_repo_list", &input, Tag::Repos(bot, last));
    }
}

impl Repo {
    /// Where it is, when it is this one.
    fn is(&self, source: &Source) -> Option<String> {
        let path = self.path.as_deref()?;
        let name = |s: &str| s.rsplit('/').next().unwrap_or(s).to_lowercase();
        let same = match (source, &self.key) {
            (Source::Folder(folder), _) => folder == path,
            (Source::Clone(repo), Some(key)) => {
                let (repo, key) = (repo.to_lowercase(), key.to_lowercase());
                key == repo || key.strip_prefix("github.com/") == Some(&repo)
            }
            (Source::Clone(repo), None) => name(path) == name(repo),
        };
        same.then(|| path.into())
    }
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        match ask {
            Ask::Look => {
                self.looking = true;
                desk.say(Heard::Computer(computer()));
                self.look(desk);
            }
            Ask::Leave => self.looking = false,
            Ask::Drop(path) => {
                desk.say(Heard::Computer(computer()));
                let read = move || Tag::Dropped(dropped::read(&path));
                desk.aside("drop", Box::new(read));
            }
            Ask::Create(new) => {
                if std::mem::replace(&mut self.creating, true) {
                    return;
                }
                let plain = new.folder.is_none() && new.repos;
                let input = Obj::new()
                    .maybe(new.machine, |o, v| o.str("machineId", &v))
                    .str("title", &new.title);
                let mut input = match &new.folder {
                    Some(path) => input.str("path", path),
                    None => input.bool("create", true),
                };
                if plain {
                    input = input.bool("gitInit", false);
                }
                if plain || new.intro {
                    input = input.bool("intro", true);
                }
                let input = input.maybe(new.profile, |o, v| o.str("leadProfile", &v));
                desk.call("project_add", &input.end(), SLOW, Tag::Made);
            }
            Ask::Add {
                bot,
                key,
                source,
                using,
            } => {
                let input = match &source {
                    Source::Clone(repo) => of(&bot).str("url", repo),
                    Source::Folder(path) => of(&bot).str("path", path),
                };
                let input = match using {
                    None => input,
                    Some(Use::Same) => input.bool("useExisting", true),
                    Some(Use::Separate) => input.bool("copy", true),
                };
                if let Some(i) = self.find(&bot, &key) {
                    if self.jobs[i].asked {
                        return;
                    }
                    self.jobs.remove(i);
                }
                self.jobs.push(Job {
                    bot: bot.clone(),
                    key: key.clone(),
                    source,
                    add: None,
                    asked: true,
                    heard: true,
                });
                desk.call("project_repo_add", &input.end(), SLOW, Tag::Added(bot, key));
            }
            Ask::Forget(bot, key) => self.jobs.retain(|j| j.bot != bot || j.key != key),
            Ask::Merges(bot) => {
                let input = of(&bot).str("merges", "fleetd").end();
                at(desk, "project_settings_set", &input, Tag::Did(bot, Act::Merges));
            }
            Ask::Rename(bot, title) => {
                let input = of(&bot).str("title", &title).end();
                at(desk, "project_settings_set", &input, Tag::Did(bot, Act::Renamed));
            }
            Ask::Archive(bot, archived) => {
                let input = of(&bot).bool("archived", archived).end();
                let act = if archived { Act::Archived } else { Act::Back };
                at(desk, "project_archive", &input, Tag::Did(bot, act));
            }
            Ask::Holds(bot) => {
                let input = id_json(&bot);
                at(desk, "project_settings_get", &input, Tag::Settings(bot));
            }
            Ask::Remove { bot, folder } => {
                let mut input = of(&bot).bool("removeWorktrees", true);
                if folder {
                    input = input.bool("removeFolder", true);
                }
                let tag = Tag::Did(bot, Act::Removed { folder });
                desk.call("project_remove", &input.end(), REMOVE, tag);
            }
        }
    }

    fn answer(&mut self, desk: &mut dyn Desk<Self>, tag: Tag, answer: Result<Json<'_>, CallError>) {
        match tag {
            Tag::Info => {
                // An older hub has no `me`, a newer one no `admin`; without an answer nobody may.
                let Ok(info) = read::<HubInfo>(answer) else {
                    return;
                };
                let role = info.me.is_none_or(|m| m.role == "owner" || m.role == "admin");
                let cloud = !info.left_out.is_empty();
                let admin = role && info.admin != Some(false);
                desk.say(Heard::Team(Team { admin, cloud }));
                if !info.left_out.iter().any(|t| t == "host_app_get") {
                    at(desk, "host_app_get", "{}", Tag::Apps { cloud });
                }
            }
            Tag::Found => desk.say(Heard::Found(read(answer))),
            Tag::Bots => {
                if let Ok(got) = read::<Listed>(answer) {
                    desk.say(Heard::Bots(got.bots));
                }
            }
            Tag::Apps { cloud } => {
                let mut apps = read::<Apps>(answer).map(|a| a.apps).unwrap_or_default();
                apps.retain(|a| a.state == AppState::Connected);
                desk.say(Heard::Hosts(apps.iter().map(|a| a.name.clone()).collect()));
                for app in apps.iter().filter(|_| !cloud) {
                    let input = Obj::new().str("host", &app.host).end();
                    at(desk, "host_app_repos", &input, Tag::Host);
                }
            }
            Tag::Host => {
                if let Ok(host) = read(answer) {
                    desk.say(Heard::Host(host));
                }
            }
            Tag::Made => {
                self.creating = false;
                let made = read::<AddOut>(answer).map(|o| Made {
                    bot: o.project.map(|project| BotId {
                        machine: o.machine,
                        project,
                    }),
                    path: o.path,
                });
                desk.say(Heard::Made(made));
            }
            Tag::Added(bot, key) => {
                let Some(i) = self.find(&bot, &key) else {
                    return;
                };
                self.jobs[i].asked = false;
                let out = match answer.and_then(|j| RepoOut::wire(j).ok_or_else(unread)) {
                    Ok(out) => out,
                    Err(e) if matches!(&*e.code, "disconnected" | "offline" | "timeout") => {
                        // It may have come through: its events or the bot's repos tell.
                        self.jobs[i].heard = false;
                        self.step(desk, i, Step::Unsure);
                        self.jobs[i].heard = false;
                        if e.code == "timeout" {
                            self.repos(desk, bot, false);
                        }
                        return;
                    }
                    Err(e) => {
                        let free = e.reason.as_deref() == Some("same_repo_there");
                        let why = Trouble::from(e);
                        let there = if free { Some(There::Free) } else { there(&why) };
                        return self.step(desk, i, Step::Failed { why, there });
                    }
                };
                let Some(add) = out.add else {
                    let path = out.repo.and_then(|r| r.path).unwrap_or(out.path);
                    let archived = out.archived.map(|r| BotId {
                        machine: r.machine,
                        project: r.project,
                    });
                    return self.step(desk, i, Step::Added { path, archived });
                };
                let separate = out.beside.is_some();
                self.jobs[i].add = Some(add.clone());
                let mine: Vec<_> = self.early.extract_if(.., |e| e.0 == add).collect();
                self.step(desk, i, Step::Started { separate });
                for (_, step) in mine {
                    if let Some(i) = self.find(&bot, &key) {
                        self.step(desk, i, step);
                    }
                }
            }
            Tag::Repos(bot, last) => {
                if let Ok(got) = read::<Repos>(answer) {
                    self.listed(desk, &bot, &got.repos, last);
                }
            }
            Tag::Settings(bot) => match read::<SettingsOut>(answer) {
                Ok(out) => {
                    let input = id_json(&bot);
                    at(desk, "project_repo_list", &input, Tag::Plain(bot, out.settings));
                }
                Err(why) => desk.say(Heard::Holds {
                    bot,
                    holds: Err(why),
                }),
            },
            Tag::Plain(bot, settings) => {
                let own = |r: &Repo| {
                    r.checkout.machine == bot.machine && r.checkout.project == bot.project
                };
                let plain = read::<Repos>(answer).is_ok_and(|r| !r.repos.iter().any(own));
                let unsaved = match settings.copies {
                    Some(copies) => Ok(copies
                        .all
                        .into_iter()
                        .filter(|c| c.unsaved)
                        .map(|c| c.branch.unwrap_or(c.path))
                        .collect()),
                    None => Err(settings.unknown),
                };
                let holds = Ok(Holds {
                    path: settings.root,
                    plain,
                    unsaved,
                });
                desk.say(Heard::Holds { bot, holds });
            }
            Tag::Did(bot, act) => {
                let out = answer.map(|_| ()).map_err(Into::into);
                desk.say(Heard::Did { bot, act, out });
            }
            Tag::Silent(_) | Tag::Dropped(_) => {}
        }
    }

    fn event(&mut self, desk: &mut dyn Desk<Self>, kind: &str, event: Json<'_>) {
        let Some(data) = event.get("data") else {
            return;
        };
        let step = match kind {
            "project.clone_progress" => Progress::wire(data).map(Step::Cloning),
            "project.added" => Added::wire(data).map(|a| Step::Added {
                path: a.path,
                archived: None,
            }),
            "project.add_failed" => Failure::wire(data).map(|f| {
                let why = Trouble {
                    code: f.code,
                    message: f.message,
                    fix: f.fix,
                };
                let there = if why.code == "dest_exists" { there(&why) } else { None };
                Step::Failed { why, there }
            }),
            _ => return,
        };
        let (Some(step), Some(add)) = (step, data.get("addId").and_then(Json::str)) else {
            return;
        };
        let repo = data.get("repo").and_then(Json::str);
        let lost = |j: &Job| {
            !j.asked
                && j.add.is_none()
                && matches!((&j.source, &repo), (Source::Clone(a), Some(b)) if a.eq_ignore_ascii_case(b))
        };
        let known = self
            .jobs
            .iter()
            .position(|j| j.add.as_deref() == Some(&add))
            .or_else(|| self.jobs.iter().position(lost));
        if let Some(i) = known {
            self.jobs[i].add = Some(add.into());
            self.step(desk, i, step);
        } else if self.jobs.iter().any(|j| j.asked) && self.early.len() < EARLY {
            self.early.push((add.into(), step));
        }
    }

    fn connected(&mut self, desk: &mut dyn Desk<Self>, resumed: bool) {
        if self.looking {
            self.look(desk);
        }
        let mut bots: Vec<BotId> = Vec::new();
        for job in &mut self.jobs {
            // The events missed come by themselves when they are resumed.
            if job.asked || resumed && job.add.is_some() {
                continue;
            }
            job.heard = false;
            if !bots.contains(&job.bot) {
                bots.push(job.bot.clone());
            }
        }
        for bot in bots {
            self.repos(desk, bot, false);
        }
    }

    fn back(&mut self, desk: &mut dyn Desk<Self>, tag: Tag) {
        match tag {
            Tag::Silent(bot) if self.jobs.iter().any(|j| j.bot == bot && !j.heard) => {
                self.repos(desk, bot, true);
            }
            Tag::Dropped(Some(what)) => desk.say(Heard::Dropped(what)),
            _ => {}
        }
    }
}

fn computer() -> String {
    let system = rustix::system::uname();
    system.nodename().to_string_lossy().into_owned()
}

/// An older hub says it only in what to do about it.
fn there(why: &Trouble) -> Option<There> {
    let fix = why.fix.as_deref()?;
    fix.contains("useExisting").then_some(There::Unsaid)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calls::trial::Trial;

    fn bot() -> BotId {
        BotId {
            machine: "devbox".into(),
            project: "shop".into(),
        }
    }

    fn add(repo: &str) -> Ask {
        Ask::Add {
            bot: bot(),
            key: repo.into(),
            source: Source::Clone(format!("acme/{repo}")),
            using: None,
        }
    }

    fn steps(t: &mut Trial<Area>) -> Vec<Step> {
        let said = std::mem::take(&mut t.table.said);
        said.into_iter()
            .filter_map(|h| match h {
                Heard::Step { step, .. } => Some(step),
                _ => None,
            })
            .collect()
    }

    fn event(t: &mut Trial<Area>, kind: &str, data: &str) {
        t.event(&format!(r#"{{"type":"project.{kind}","data":{data}}}"#));
    }

    #[test]
    fn a_bot_is_made_once_in_a_folder_of_its_own_or_the_one_named() {
        let mut t = Trial::<Area>::default();
        let new = New {
            title: "Shop".into(),
            machine: Some("devbox".into()),
            ..New::default()
        };
        t.ask(Ask::Create(new.clone()));
        t.ask(Ask::Create(new.clone()));
        let asked = t.answer(
            "project_add",
            r#"{"machineId":"devbox","path":"/p/shop","projectId":"shop","created":true}"#,
        );
        assert_eq!(asked, r#"{"machineId":"devbox","title":"Shop","create":true}"#);
        assert!(t.table.calls.is_empty(), "a second press makes no second bot");
        assert!(matches!(&t.table.said[..], [Heard::Made(Ok(m))] if m.bot == Some(bot())));

        t.ask(Ask::Create(New {
            repos: true,
            ..new.clone()
        }));
        let asked = t.refuse("project_add", CallError::offline());
        assert!(asked.ends_with(r#""create":true,"gitInit":false,"intro":true}"#));
        t.ask(Ask::Create(New {
            folder: Some("/src/shop".into()),
            repos: true,
            ..new
        }));
        let asked = t.refuse("project_add", CallError::offline());
        assert!(asked.ends_with(r#""title":"Shop","path":"/src/shop"}"#));
    }

    #[test]
    fn a_clone_is_followed_also_when_it_speaks_before_its_answer() {
        let mut t = Trial::<Area>::default();
        t.ask(add("api"));
        event(
            &mut t,
            "clone_progress",
            r#"{"addId":"a1","phase":"receiving","percent":40,"path":"/src/api"}"#,
        );
        event(&mut t, "added", r#"{"addId":"other","path":"/src/x"}"#);
        assert!(t.table.said.is_empty());
        t.answer("project_repo_add", r#"{"path":"/src/api","addId":"a1"}"#);
        assert!(matches!(
            &steps(&mut t)[..],
            [Step::Started { separate: false }, Step::Cloning(p)] if p.percent == Some(40)
        ));
        event(&mut t, "added", r#"{"addId":"a1","path":"/src/api"}"#);
        event(&mut t, "added", r#"{"addId":"a1","path":"/src/api"}"#);
        assert_eq!(steps(&mut t).len(), 1);
    }

    #[test]
    fn a_folder_in_the_way_says_what_can_be_done() {
        let mut t = Trial::<Area>::default();
        let there = |t: &mut Trial<Area>| match steps(t).pop() {
            Some(Step::Failed { there, .. }) => there,
            other => panic!("{other:?}"),
        };
        let mut e = CallError {
            code: "invalid".into(),
            message: "devbox already has a copy of acme/api at /src/api".into(),
            fix: None,
            reason: Some("same_repo_there".into()),
        };
        t.ask(add("api"));
        t.refuse("project_repo_add", e.clone());
        assert_eq!(there(&mut t), Some(There::Free));
        (e.reason, e.fix) = (None, Some("Pass useExisting to use it".into()));
        t.ask(add("api"));
        t.refuse("project_repo_add", e);
        assert_eq!(there(&mut t), Some(There::Unsaid));
        t.ask(Ask::Add {
            bot: bot(),
            key: "api".into(),
            source: Source::Clone("acme/api".into()),
            using: Some(Use::Separate),
        });
        let asked = t.answer("project_repo_add", r#"{"path":"/src/api-2","addId":"a2"}"#);
        assert!(asked.ends_with(r#""url":"acme/api","copy":true}"#));
        event(
            &mut t,
            "add_failed",
            r#"{"addId":"a2","code":"clone_failed","message":"No access","path":"/src/api-2"}"#,
        );
        assert_eq!(there(&mut t), None);
    }

    #[test]
    fn what_the_link_lost_is_found_again_or_said_to_be_lost() {
        let mut t = Trial::<Area>::default();
        for repo in ["api", "web", "docs"] {
            t.ask(add(repo));
            t.refuse("project_repo_add", CallError::offline());
        }
        assert_eq!(steps(&mut t), [Step::Unsure, Step::Unsure, Step::Unsure]);
        t.connected(false);
        // One was added meanwhile, one is still being cloned, one never came through.
        t.answer(
            "project_repo_list",
            r#"{"repos":[{"checkout":{"machineId":"devbox","projectId":"c1"},"name":"api","repoId":"r1",
                "repoKey":"github.com/Acme/api","path":"/src/api"}]}"#,
        );
        assert!(matches!(&steps(&mut t)[..], [Step::Added { path, .. }] if path == "/src/api"));
        event(
            &mut t,
            "clone_progress",
            r#"{"addId":"a9","phase":"resolving","repo":"acme/web","path":"/src/web"}"#,
        );
        assert!(matches!(steps(&mut t)[..], [Step::Cloning(_)]));
        t.back();
        t.answer("project_repo_list", r#"{"repos":[]}"#);
        assert!(matches!(&steps(&mut t)[..], [Step::Failed { why, .. }] if why.code == "lost"));
        assert_eq!(t.area.jobs.len(), 1);
        event(&mut t, "added", r#"{"addId":"a9","path":"/src/web"}"#);
        assert!(t.area.jobs.is_empty());
    }

    #[test]
    fn who_may_and_which_hosts_are_told_by_the_workspace() {
        let mut t = Trial::<Area>::default();
        let team = |t: &mut Trial<Area>, info: &str| {
            t.ask(Ask::Look);
            t.answer("hub_info", info);
            t.table.calls.retain(|c| c.0 == "host_app_get");
            match t.table.said.pop() {
                Some(Heard::Team(team)) => (team.admin, team.cloud, t.table.calls.len()),
                other => panic!("{other:?}"),
            }
        };
        let me = |role: &str| format!(r#""me":{{"role":"{role}"}}"#);
        let cloud = format!(r#"{{{},"leftOut":["host_app_get"]}}"#, me("member"));
        assert_eq!(team(&mut t, &cloud), (false, true, 0));
        let own = format!(r#"{{{},"admin":false}}"#, me("owner"));
        assert_eq!(team(&mut t, &own), (false, false, 1));
        t.table.calls.clear();
        assert_eq!(team(&mut t, "{}"), (true, false, 1));
        t.answer(
            "host_app_get",
            r#"{"apps":[{"host":"gitcafe","name":"GitCafe","state":"connected"},
                {"host":"origin","name":"Origin","state":"setup"}]}"#,
        );
        assert_eq!(t.table.said.pop(), Some(Heard::Hosts(vec!["GitCafe".into()])));
        let asked = t.answer("host_app_repos", r#"{"repos":[{"repo":"git.cafe/acme/x"}],"refused":[]}"#);
        assert_eq!(asked, r#"{"host":"gitcafe"}"#);
    }

    #[test]
    fn its_end_says_first_what_is_lost() {
        let mut t = Trial::<Area>::default();
        t.ask(Ask::Holds(bot()));
        t.answer(
            "project_settings_get",
            r#"{"settings":{"workspaceRoot":"/src/shop","worktrees":{"dir":"/w","worktrees":[
                {"path":"/w/1","branch":"fix","uncommitted":true},{"path":"/w/2","uncommitted":true},
                {"path":"/w/3","uncommitted":false}]}}}"#,
        );
        t.answer("project_repo_list", r#"{"repos":[]}"#);
        let Some(Heard::Holds { holds: Ok(h), .. }) = t.table.said.pop() else {
            panic!("nothing said");
        };
        assert_eq!(h.unsaved, Ok(vec!["fix".into(), "/w/2".into()]));
        assert!(h.plain);
        t.ask(Ask::Remove {
            bot: bot(),
            folder: true,
        });
        let asked = t.answer("project_remove", r#"{"ok":true}"#);
        assert!(asked.ends_with(r#""removeWorktrees":true,"removeFolder":true}"#));
        assert!(matches!(
            t.table.said.pop(),
            Some(Heard::Did { act: Act::Removed { folder: true }, out: Ok(()), .. })
        ));
    }
}
