//! What the hub's answers make New bot list, and what it says about them.

use link::calls::projects::{Found, Known, Refused};
use link::calls::repo::{self, tilde};
use link::model::{Machine, Trouble};

use crate::screens::trouble::explain::sentence;

/// One repo in the list: a host's to clone, or a folder already on a machine.
#[derive(Clone, Debug, PartialEq)]
pub enum Repo {
    Clone(String),
    Folder {
        path: String,
        machine: Option<String>,
        /// What it is a checkout of.
        repo: Option<String>,
    },
}

impl Repo {
    pub fn folder(path: impl Into<String>, machine: Option<String>) -> Repo {
        Repo::Folder {
            path: trimmed(&path.into()).into(),
            machine,
            repo: None,
        }
    }

    /// On a machine, unless it says one itself.
    pub fn on(self, at: Option<String>) -> Repo {
        match self {
            Repo::Folder {
                path,
                machine,
                repo,
            } => Repo::Folder {
                path,
                machine: machine.or(at),
                repo,
            },
            clone => clone,
        }
    }

    /// The same for the same repo, however it was typed.
    pub fn key(&self) -> String {
        match self {
            Repo::Clone(repo) => format!("gh:{}", repo.to_lowercase()),
            Repo::Folder { path, .. } => format!("dir:{}", trimmed(path)),
        }
    }

    /// Which machine a folder is on, once that is known.
    pub fn machine(&self) -> Option<&str> {
        match self {
            Repo::Clone(_) => None,
            Repo::Folder { machine, .. } => machine.as_deref(),
        }
    }

    pub fn shown(&self) -> String {
        match self {
            Repo::Clone(repo) => repo::text(repo),
            Repo::Folder { path, .. } => tilde(path),
        }
    }

    /// The last part of its name, which names the bot when nobody does.
    pub fn base(&self) -> &str {
        let (Repo::Clone(name) | Repo::Folder { path: name, .. }) = self;
        let name = name.trim_end_matches('/');
        name.rsplit('/').next().unwrap_or(name)
    }
}

/// A path without the slashes at its end.
pub fn trimmed(path: &str) -> &str {
    match path.trim_end_matches('/') {
        "" if !path.is_empty() => "/",
        path => path,
    }
}

/// A machine a bot can live on.
#[derive(Clone, Debug, PartialEq)]
pub struct Worker {
    pub id: String,
    pub name: String,
    pub online: bool,
    /// It can make a folder for a new bot.
    pub makes: bool,
}

#[derive(Clone, Debug, PartialEq)]
struct Find {
    name: String,
    /// What a search also looks at: a checkout's repository, or what is shown.
    about: String,
    /// Quiet words after the name.
    detail: String,
    repo: Repo,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Problem {
    pub says: String,
    /// GitHub's repos weren't listed.
    pub github: bool,
}

/// Everything found, ready to be searched. What is a bot already isn't in it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Finds {
    pub workers: Vec<Worker>,
    /// The hub's own pick of them.
    best: Option<String>,
    found: Vec<Find>,
    pub problems: Vec<Problem>,
    refused: Vec<Refused>,
}

pub fn problem(message: &str, fix: Option<&str>) -> String {
    match fix.map(str::trim).filter(|f| !f.is_empty()) {
        Some(fix) => format!("{} {}", sentence(message), sentence(fix)),
        None => sentence(message),
    }
}

impl Finds {
    /// `machines`: as the window knows them now, which is newer than the answer: after the hub restarts, a machine it
    /// saw offline is back a moment later.
    pub fn new(
        answer: &Result<Found, Trouble>,
        hosts: &[link::calls::projects::Host],
        machines: &[Machine],
    ) -> Finds {
        let one = |id: &str| machines.iter().find(|m| m.id == id);
        let name = |id: &str| one(id).map_or_else(|| id.to_string(), |m| m.name.clone());
        // The Mac that agents share is no home for a bot.
        let home = |id: &str| one(id).is_none_or(|m| !m.agents_mac);
        let on = |m: &Machine| m.status != "offline";
        let homes = || {
            let homes = machines.iter().filter(|m| !m.agents_mac);
            homes.map(|m| Worker {
                id: m.id.clone(),
                name: m.name.clone(),
                online: on(m),
                makes: false,
            })
        };
        let mut out = Finds::default();
        let answer = match answer {
            Ok(answer) => answer,
            Err(why) => {
                out.workers = homes().collect();
                out.problems.push(Problem {
                    says: problem(&why.message, why.fix.as_deref()),
                    github: false,
                });
                return out;
            }
        };
        let places: Vec<_> = answer.machines.iter().filter(|m| home(&m.machine)).collect();
        // One path can be there on two machines, so with more than one each folder says where it is.
        let several = places.iter().filter(|p| p.repos.iter().any(|f| f.project.is_none())).count() > 1;
        for place in &places {
            let online = one(&place.machine).map_or(place.online, on);
            // What was said of a machine that was offline then is old once it is back.
            if let Some(p) = place.problem.as_ref().filter(|_| place.online || !online) {
                out.problems.push(Problem {
                    says: problem(&p.message, p.fix.as_deref()),
                    github: false,
                });
            }
            for folder in place.repos.iter().filter(|f| f.project.is_none()) {
                let of = || folder.remote.as_deref().and_then(repo::of_key);
                let of = folder.repo.clone().or_else(of);
                let about = match (&of, &folder.remote) {
                    (Some(of), _) => repo::text(of),
                    (None, Some(remote)) => remote.clone(),
                    (None, None) => "no remote".into(),
                };
                out.found.push(Find {
                    name: folder.name.clone(),
                    about,
                    detail: if several {
                        format!("{} on {}", tilde(&folder.path), name(&place.machine))
                    } else {
                        tilde(&folder.path)
                    },
                    repo: Repo::Folder {
                        path: folder.path.clone(),
                        machine: Some(place.machine.clone()),
                        repo: of,
                    },
                });
            }
            out.workers.push(Worker {
                id: place.machine.clone(),
                name: name(&place.machine),
                online,
                makes: place.root.is_some(),
            });
        }
        if out.workers.is_empty() {
            out.workers = homes().collect();
        }
        if let Some(p) = &answer.github.problem {
            out.problems.push(Problem {
                says: problem(&p.message, p.fix.as_deref()),
                github: true,
            });
        }
        let clone = |repo: &str, detail: String| Find {
            name: repo.into(),
            about: detail.clone(),
            detail,
            repo: Repo::Clone(repo.into()),
        };
        for there in &answer.github.repos {
            let mut copies = there.checkouts.iter().filter(|c| home(&c.machine));
            if copies.clone().any(|c| c.project.is_some()) {
                continue;
            }
            let detail = match copies.next() {
                Some(copy) => format!("checked out on {}", name(&copy.machine)),
                None => there.about.clone().unwrap_or_default(),
            };
            out.found.push(clone(&there.repo, detail));
        }
        for there in hosts.iter().flat_map(|h| &h.repos) {
            let copies = places.iter().flat_map(|m| {
                let same = |f: &&link::calls::projects::Folder| f.repo.as_ref() == Some(&there.repo);
                m.repos.iter().filter(same).map(|f| (&m.machine, &f.project))
            });
            let copies: Vec<_> = copies.collect();
            if copies.iter().any(|(_, bot)| bot.is_some()) {
                continue;
            }
            let detail = match copies.first() {
                Some((machine, _)) => format!("checked out on {}", name(machine)),
                None => from(&there.repo),
            };
            out.found.push(clone(&there.repo, detail));
        }
        out.problems.extend(hosts.iter().filter_map(|h| {
            Some(Problem {
                says: sentence(h.problem.as_deref()?),
                github: false,
            })
        }));
        out.refused = hosts.iter().flat_map(|h| h.refused.clone()).collect();
        out.best = answer.best.clone().filter(|b| home(b));
        out
    }

    /// Where a clone or a new folder goes: the machine picked, else the hub's pick, else the first that is online.
    pub fn target(&self, picked: Option<&str>) -> Option<&Worker> {
        let id = picked.or(self.best.as_deref());
        let mut on = self.workers.iter().filter(|w| w.online);
        on.clone().find(|w| Some(w.id.as_str()) == id).or_else(|| on.next())
    }

    /// Why one of `repos` can't be added from its host.
    pub fn refuses<'a>(&self, repos: impl IntoIterator<Item = &'a Repo>) -> Option<String> {
        repos.into_iter().find_map(|r| match r {
            Repo::Clone(repo) => {
                let no = self.refused.iter().find(|x| x.repo.eq_ignore_ascii_case(repo));
                no.map(refusal)
            }
            Repo::Folder { .. } => None,
        })
    }
}

fn from(repo: &str) -> String {
    format!("from {}", repo::host(repo).name())
}

fn refusal(no: &Refused) -> String {
    format!("{}: {}", repo::text(&no.repo), no.why)
}

/// What the text of the add field reads as by itself. A path begins as one.
pub fn reads(text: &str) -> Option<Repo> {
    let t = text.trim();
    if t.starts_with(['/', '~', '.']) {
        return Some(Repo::folder(t, None));
    }
    repo::pasted(t).map(Repo::Clone)
}

pub const FULL_PATH: &str = "Type the folder's full path, starting with /.";

/// What the text adds as it stands, for a Create pressed before it was added, or why it can't yet.
pub fn typed(text: &str) -> Option<Result<Repo, String>> {
    let t = text.trim();
    if t.is_empty() {
        return None;
    }
    Some(match (other_host(t), reads(t)) {
        (Some(why), _) => Err(why),
        (None, Some(Repo::Folder { path, .. })) if !path.starts_with('/') => Err(FULL_PATH.into()),
        (None, Some(repo)) => Ok(repo),
        (None, None) => Err(format!(
            "\"{t}\" isn't a repo yet: pick one from the list, or clear the field."
        )),
    })
}

/// What to do about an address fleetd can't clone from.
pub fn other_host(text: &str) -> Option<String> {
    let t = text.trim();
    let rest = ["https://", "http://", "ssh://", "git@"]
        .iter()
        .find_map(|p| t.strip_prefix(p))?;
    if repo::pasted(t).is_some() {
        return None;
    }
    let host = rest.split(['/', ':']).next().unwrap_or_default();
    let host = host.strip_prefix("git@").unwrap_or(host).to_lowercase();
    if host == "github.com" || host == "www.github.com" {
        return None;
    }
    let ours: Vec<_> = repo::HOSTS.iter().map(|h| h.name()).collect();
    Some(format!(
        "fleetd clones from {}. For a repo on {host}, clone it yourself on a computer that runs agents, then type \
         the folder's path here.",
        ours.join(", ")
    ))
}

/// How well `query`, small letters without spaces, fits `text`: found early beats found late, and that beats its letters
/// in their order.
fn score(query: &str, text: &str) -> Option<f32> {
    if query.is_empty() {
        return Some(0.0);
    }
    let text = text.to_lowercase();
    if let Some(at) = text.find(query) {
        return Some(1000.0 - at as f32);
    }
    let mut left = query.chars().peekable();
    for c in text.chars() {
        left.next_if_eq(&c);
    }
    let longer = text.len() as f32 - query.len() as f32;
    left.peek().is_none().then(|| 100.0 - longer / 10.0)
}

#[derive(Clone, Debug, PartialEq)]
pub struct Pick {
    pub repo: Repo,
    pub name: String,
    pub detail: String,
}

/// What the add field lists for its text.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Search {
    pub list: Vec<Pick>,
    /// Why a repo that fits isn't in it.
    pub refused: Option<String>,
    /// Nothing fits, and nothing went wrong that would say why.
    pub empty: Option<&'static str>,
}

const MOST: usize = 6;

/// What the text itself reads as comes first, then what was found, the best first; nothing that is listed already.
pub fn search(text: &str, finds: Option<&Finds>, taken: &[Repo]) -> Search {
    let t = text.trim();
    let taken: Vec<_> = taken.iter().map(Repo::key).collect();
    let mut list: Vec<Pick> = Vec::new();
    let itself = reads(t);
    let path = matches!(itself, Some(Repo::Folder { .. }));
    if let Some(repo) = itself {
        let (name, detail) = match &repo {
            Repo::Clone(repo) => (repo::path(repo).into(), from(repo)),
            folder => (folder.base().into(), String::new()),
        };
        list.push(Pick { repo, name, detail });
    }
    if let Some(finds) = finds.filter(|_| !path) {
        let query: String = t.to_lowercase().split_whitespace().collect();
        let fits = |f: &Find| {
            let name = score(&query, &f.name);
            let about = score(&query, &f.about).map(|n| n / 2.0);
            name.into_iter().chain(about).reduce(f32::max)
        };
        let mut found: Vec<_> = finds.found.iter().filter_map(|f| Some((fits(f)?, f))).collect();
        found.sort_by(|a, b| b.0.total_cmp(&a.0));
        for (_, f) in found {
            if list.len() > MOST + taken.len() {
                break;
            }
            let same = |r: &Repo| r.key() == f.repo.key() && r.machine() == f.repo.machine();
            if list.iter().any(|p| same(&p.repo)) {
                continue;
            }
            let name = match &f.repo {
                Repo::Clone(repo) if f.detail == from(repo) => repo::path(repo).into(),
                Repo::Clone(repo) => repo::text(repo),
                folder => folder.base().into(),
            };
            list.push(Pick {
                repo: f.repo.clone(),
                name,
                detail: f.detail.clone(),
            });
        }
    }
    list.retain(|p| !taken.contains(&p.repo.key()));
    list.truncate(MOST);
    let no = finds.and_then(|f| refused(t, f, list.is_empty()));
    if let Some(no) = no {
        let same = |r: &Repo| matches!(r, Repo::Clone(r) if r.eq_ignore_ascii_case(&no.repo));
        list.retain(|p| !same(&p.repo));
        return Search {
            list,
            refused: Some(refusal(no)),
            empty: None,
        };
    }
    let nothing = list.is_empty() && finds.is_some_and(|f| f.problems.is_empty());
    let empty = nothing.then_some(match t {
        "" => "No repos available.",
        _ => "No matching repos.",
    });
    Search {
        list,
        refused: None,
        empty,
    }
}

/// The one that can't be added and was typed whole, or is all that fits (`alone`).
fn refused<'a>(text: &str, finds: &'a Finds, alone: bool) -> Option<&'a Refused> {
    let t = text.to_lowercase();
    if t.is_empty() {
        return None;
    }
    let whole = match reads(text) {
        Some(Repo::Clone(repo)) => repo.to_lowercase(),
        _ => t.clone(),
    };
    let named = |r: &&Refused| {
        r.repo.to_lowercase() == whole || repo::path(&r.repo).to_lowercase() == t
    };
    let near = |r: &&Refused| alone && r.repo.to_lowercase().contains(&t);
    let all = &finds.refused;
    all.iter().find(named).or_else(|| all.iter().find(near))
}

/// Why the bot can't be made as things stand.
#[derive(Clone, Debug, PartialEq)]
pub enum Block {
    /// Nothing at all runs agents.
    Nothing,
    Says(String),
}

pub fn block(finds: &Finds, to: Option<&Worker>, repos: &[Repo], text: Option<&str>) -> Option<Block> {
    let Some(to) = to else {
        if finds.workers.is_empty() {
            return Some(Block::Nothing);
        }
        if finds.workers.iter().all(|w| super::ours(&w.id)) {
            let words = "fleetd's computers aren't answering. Try again in a few minutes.";
            return Some(Block::Says(words.into()));
        }
        let names: Vec<_> = finds.workers.iter().map(|w| w.name.as_str()).collect();
        let names = listed(&names, "or");
        return Some(Block::Says(format!("No machine is online: start fleetd on {names}.")));
    };
    let is_folder = |r: &Repo| matches!(r, Repo::Folder { .. });
    let typed = text.and_then(typed).and_then(Result::ok);
    if to.makes || repos.iter().chain(&typed).any(is_folder) {
        return None;
    }
    let name = &to.name;
    Some(Block::Says(format!(
        "{name} needs a fleetd update to make a bot with no folder: update fleetd there, or add a folder that's \
         already on {name}."
    )))
}

/// The bot whose own folder this is: it isn't added, for that would take the bot's place.
pub fn bot_at<'a>(bots: &'a [Known], machine: Option<&str>, path: &str) -> Option<&'a Known> {
    let here = |b: &&Known| Some(b.machine.as_str()) == machine && trimmed(&b.root) == trimmed(path);
    bots.iter().find(here)
}

pub fn is_already(path: &str, bot: &Known) -> String {
    let (path, title) = (tilde(path), &bot.title);
    format!("{path} is already the bot {title}: open it from the sidebar.")
}

/// Where its pull requests are, as "GitHub or GitCafe"; nothing when a folder says none.
pub fn hosts(repos: &[Repo]) -> String {
    let mut names: Vec<&str> = Vec::new();
    for r in repos {
        let (Repo::Clone(repo) | Repo::Folder { repo: Some(repo), .. }) = r else {
            return String::new();
        };
        let name = repo::host(repo).name();
        if !names.contains(&name) {
            names.push(name);
        }
    }
    if repos.is_empty() {
        return "GitHub".into();
    }
    names.join(" or ")
}

/// "a, b and c", or another word before the last.
pub fn listed(names: &[&str], word: &str) -> String {
    match names {
        [] => String::new(),
        [one] => (*one).into(),
        [rest @ .., last] => format!("{} {word} {last}", rest.join(", ")),
    }
}

/// This computer among the workspace's machines: by its name, or by the id a machine takes from it.
pub fn this_one<'a>(machines: &'a [Machine], host: &str) -> Option<&'a Machine> {
    let id = machine_id(host);
    let me = |m: &&Machine| m.name.eq_ignore_ascii_case(host) || m.id == id;
    machines.iter().filter(|_| !host.is_empty()).find(me)
}

fn machine_id(host: &str) -> String {
    let label = host.rsplit('@').next().unwrap_or(host);
    let label = label.split('.').next().unwrap_or(label).to_lowercase();
    let mut id = String::new();
    let mut other = false;
    for c in label.chars() {
        let plain = c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-';
        if plain {
            id.push(c);
        } else if !other {
            id.push('-');
        }
        other = !plain;
    }
    id.trim_matches('-').chars().take(32).collect()
}

#[cfg(test)]
mod tests {
    use link::calls::projects::{Checkout, Folder, GitHub, Host, HostRepo, Place, Remote};

    use super::*;

    fn machine(id: &str, status: &str) -> Machine {
        Machine {
            id: id.into(),
            name: id.into(),
            box_pub_key: String::new(),
            status: status.into(),
            agents_mac: id == "mac",
            runner: false,
        }
    }

    fn folder(name: &str, repo: Option<&str>, bot: Option<&str>) -> Folder {
        Folder {
            name: name.into(),
            path: format!("/home/dev/src/{name}"),
            project: bot.map(Into::into),
            remote: None,
            repo: repo.map(Into::into),
        }
    }

    fn place(id: &str, online: bool, repos: Vec<Folder>) -> Place {
        let problem = (!online).then(|| link::calls::projects::Problem {
            message: format!("{id} is offline"),
            fix: Some("start fleetd there".into()),
        });
        Place {
            machine: id.into(),
            online,
            root: Some("/p".into()),
            problem,
            repos,
        }
    }

    fn remote(repo: &str, about: &str, on: &[(&str, Option<&str>)]) -> Remote {
        let copy = |(m, p): &(&str, Option<&str>)| Checkout {
            machine: (*m).into(),
            project: p.map(Into::into),
        };
        Remote {
            repo: repo.into(),
            about: Some(about.into()),
            pushed: None,
            checkouts: on.iter().map(copy).collect(),
        }
    }

    fn found() -> Result<Found, Trouble> {
        Ok(Found {
            best: Some("devbox".into()),
            github: GitHub {
                on: None,
                problem: None,
                repos: vec![
                    remote("acme/ledger", "The books", &[("devbox", None)]),
                    remote("acme/shop", "", &[("devbox", Some("shop"))]),
                    remote("acme/checkout", "The till", &[]),
                ],
            },
            machines: vec![
                place("mac", true, vec![folder("secret", None, None)]),
                place(
                    "devbox",
                    true,
                    vec![
                        folder("notes", None, None),
                        folder("shop", Some("acme/shop"), Some("shop")),
                        folder("mine", Some("git.cafe/me/mine"), None),
                    ],
                ),
                place("spare", false, vec![]),
            ],
        })
    }

    fn finds() -> Finds {
        let machines = [machine("devbox", "online"), machine("mac", "online"), machine("spare", "offline")];
        let host = Host {
            problem: Some("GitCafe took too long".into()),
            refused: vec![Refused {
                repo: "git.cafe/me/mirror".into(),
                why: "It copies a GitHub repo.".into(),
            }],
            repos: vec![
                HostRepo { repo: "git.cafe/me/mine".into() },
                HostRepo { repo: "git.cafe/me/other".into() },
            ],
        };
        Finds::new(&found(), &[host], &machines)
    }

    fn rows(text: &str, taken: &[Repo]) -> Vec<(String, String)> {
        let list = search(text, Some(&finds()), taken).list;
        list.into_iter().map(|p| (p.name, p.detail)).collect()
    }

    fn row(name: &str, detail: &str) -> (String, String) {
        (name.into(), detail.into())
    }

    #[test]
    fn folders_come_first_then_the_hosts_and_never_a_bot_or_the_agents_mac() {
        assert_eq!(
            rows("", &[]),
            [
                row("notes", "~/src/notes"),
                row("mine", "~/src/mine"),
                row("acme/ledger", "checked out on devbox"),
                row("acme/checkout", "The till"),
                row("me/mine on GitCafe", "checked out on devbox"),
                row("me/other", "from GitCafe"),
            ]
        );
        assert_eq!(rows("check", &[])[0], row("acme/checkout", "The till"));
        assert_eq!(rows("aldgr", &[]), [row("acme/ledger", "checked out on devbox")]);
        let taken = [Repo::Clone("Acme/Checkout".into())];
        assert!(!rows("", &taken).contains(&row("acme/checkout", "The till")));
    }

    #[test]
    fn a_folder_on_two_machines_is_there_twice_and_says_where() {
        let mut two = found().unwrap();
        two.machines[2] = place("spare", true, vec![folder("notes", None, None)]);
        let machines = [machine("devbox", "online"), machine("spare", "online")];
        let list = search("notes", Some(&Finds::new(&Ok(two), &[], &machines)), &[]).list;
        let says: Vec<_> = list.iter().map(|p| (&*p.detail, p.repo.machine())).collect();
        assert_eq!(
            says,
            [("~/src/notes on devbox", Some("devbox")), ("~/src/notes on spare", Some("spare"))]
        );
    }

    #[test]
    fn what_is_typed_is_offered_as_it_reads() {
        assert_eq!(rows("https://github.com/acme/api", &[])[0], row("acme/api", "from GitHub"));
        assert_eq!(rows("/home/dev/src/api/", &[]), [row("api", "")]);
        assert_eq!(typed(" "), None);
        assert_eq!(typed("~/api"), Some(Err(FULL_PATH.into())));
        assert_eq!(typed("/srv/api/"), Some(Ok(Repo::folder("/srv/api", None))));
        assert!(typed("api").unwrap().unwrap_err().starts_with("\"api\" isn't a repo yet"));
        let other = typed("git@gitlab.com:a/b.git").unwrap().unwrap_err();
        assert!(other.contains("For a repo on gitlab.com, clone it yourself"), "{other}");
        assert_eq!(other_host("https://github.com/acme"), None);
    }

    #[test]
    fn a_copy_of_a_github_repo_says_why_it_is_not_offered() {
        let says = Some("me/mirror on GitCafe: It copies a GitHub repo.".to_string());
        let typed = search("git.cafe/me/mirror", Some(&finds()), &[]);
        assert_eq!((typed.list.len(), typed.refused), (0, says.clone()));
        assert_eq!(search("mirr", Some(&finds()), &[]).refused, says);
        assert_eq!(finds().refuses(&[Repo::Clone("git.cafe/me/mirror".into())]), says);
    }

    #[test]
    fn nothing_found_is_said_only_once_it_is_known_and_nothing_went_wrong() {
        assert_eq!(search("missing", None, &[]).empty, None);
        let none = Finds::default();
        assert_eq!(search("missing", Some(&none), &[]).empty, Some("No matching repos."));
        assert_eq!(search("", Some(&none), &[]).empty, Some("No repos available."));
        assert_eq!(search("acme/shop", Some(&none), &[]).empty, None);
        assert_eq!(search("zzz", Some(&finds()), &[]).empty, None);
    }

    #[test]
    fn a_machine_that_is_back_has_no_problem_any_more() {
        let says = |f: &Finds| f.problems.iter().map(|p| p.says.clone()).collect::<Vec<_>>();
        assert_eq!(says(&finds()), ["spare is offline. start fleetd there.", "GitCafe took too long."]);
        let back = Finds::new(&found(), &[], &[machine("spare", "online")]);
        assert!(back.problems.is_empty());
        assert_eq!(back.target(Some("spare")).unwrap().id, "spare");
        assert_eq!(finds().target(Some("spare")).unwrap().id, "devbox");
    }

    #[test]
    fn what_keeps_a_bot_from_being_made_is_said() {
        let mut f = Finds::default();
        assert_eq!(block(&f, None, &[], None), Some(Block::Nothing));
        f.workers = finds().workers;
        f.workers[0].online = false;
        let says = "No machine is online: start fleetd on devbox or spare.";
        assert_eq!(block(&f, None, &[], None), Some(Block::Says(says.into())));
        let mut ours = Finds { workers: f.workers[..1].to_vec(), ..Finds::default() };
        ours.workers[0].id = "hosted".into();
        let says = "fleetd's computers aren't answering. Try again in a few minutes.";
        assert_eq!(block(&ours, None, &[], None), Some(Block::Says(says.into())));
        f.workers[0].makes = false;
        let to = f.workers[0].clone();
        assert!(block(&f, Some(&to), &[], Some("acme/api")).is_some());
        assert!(block(&f, Some(&to), &[], Some("/srv/api")).is_none());
        assert!(block(&f, Some(&to), &[Repo::folder("/a", None)], None).is_none());
    }

    #[test]
    fn this_computer_is_known_by_its_name_or_the_id_made_of_it() {
        let all = [machine("anna-s-laptop", "online"), machine("devbox", "online")];
        assert_eq!(this_one(&all, "Anna's Laptop.local").unwrap().id, "anna-s-laptop");
        assert_eq!(this_one(&all, "DEVBOX").unwrap().id, "devbox");
        assert_eq!(this_one(&all, ""), None);
        assert_eq!(this_one(&all, "other"), None);
    }

    #[test]
    fn who_merges_names_the_hosts_only_when_all_have_one() {
        let github = Repo::Clone("acme/api".into());
        let cafe = Repo::Clone("git.cafe/me/x".into());
        assert_eq!(hosts(&[]), "GitHub");
        assert_eq!(hosts(&[github.clone(), cafe]), "GitHub or GitCafe");
        assert_eq!(hosts(&[github, Repo::folder("/a", None)]), "");
    }
}
