//! A bot on its way: made first, then its repos one by one. It goes on while its dialog is hidden.

use link::calls::projects::{Ask, Made, New, Phase as Git, Progress, Source, Step, There, Use};
use link::calls::repo::tilde;
use link::model::{BotId, Trouble};

use super::discovery::{Repo, trimmed};
use crate::screens::trouble::explain::sentence;

#[derive(Clone, Debug, Default, PartialEq)]
pub enum Phase {
    #[default]
    Form,
    /// The hub was asked for it.
    Creating { title: String },
    /// It wasn't made; the form is as it was.
    Failed {
        title: String,
        message: String,
        fix: Option<String>,
    },
    Made(Bot),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Bot {
    pub id: BotId,
    pub title: String,
    pub path: String,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Row {
    /// For the bot.
    Waiting,
    /// `part`: of 1, once git counts.
    Adding { says: String, part: Option<f32> },
    /// `archived`: the bot whose folder it was until now.
    Added { archived: Option<BotId> },
    Failed { says: String, copy: Option<Copy> },
}

/// A copy of the same repo that was in the clone's way.
#[derive(Clone, Debug, PartialEq)]
pub struct Copy {
    pub at: Option<String>,
    /// The hub knows that no bot has it.
    pub free: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Job {
    pub key: String,
    pub repo: Repo,
    pub row: Row,
}

impl Job {
    fn over(&self) -> bool {
        matches!(self.row, Row::Added { .. } | Row::Failed { .. })
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Flow {
    pub phase: Phase,
    pub jobs: Vec<Job>,
}

const LOST: &str = "Lost the connection to the workspace before it answered.";
const LOST_FIX: &str = "If the bot was made, it shows in the sidebar once the workspace is back; else create it again.";
const UNSAID: &str = "The workspace made it but sent no details.";
const UNSAID_FIX: &str = "Find it in the sidebar; if it isn't there, create it again.";

/// As typed, else its first repo's; empty when neither.
pub fn name(typed: &str, repos: &[Repo]) -> String {
    match (typed.trim(), repos.first()) {
        ("", Some(first)) => first.base().into(),
        (typed, _) => typed.into(),
    }
}

/// The one whose folder becomes the bot's own.
pub fn own(repos: &[Repo]) -> Option<&Repo> {
    repos.iter().find(|r| matches!(r, Repo::Folder { .. }))
}

/// What its lead is asked to do at first, and on what: Get started's.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct First {
    pub intro: bool,
    pub profile: Option<String>,
}

impl Flow {
    /// Something is still being made or added: closing the dialog leaves it to it.
    pub fn busy(&self) -> bool {
        match self.phase {
            Phase::Creating { .. } => true,
            Phase::Made(_) => self.jobs.iter().any(|j| !j.over()),
            _ => false,
        }
    }

    pub fn failures(&self) -> bool {
        self.jobs.iter().any(|j| matches!(j.row, Row::Failed { .. }))
    }

    pub fn title(&self) -> String {
        match &self.phase {
            Phase::Form => "New bot".into(),
            Phase::Creating { title } => format!("Creating {title}"),
            Phase::Failed { title, .. } => format!("Couldn't create {title}"),
            Phase::Made(bot) if self.busy() => format!("Adding {}'s repos", bot.title),
            Phase::Made(bot) if self.failures() => bot.title.clone(),
            Phase::Made(bot) => format!("{} is ready", bot.title),
        }
    }

    /// `machine`: where its own folder is, when the repo doesn't say.
    pub fn start(&mut self, title: String, machine: Option<String>, repos: &[Repo], first: First) -> Ask {
        let mut jobs: Vec<Job> = Vec::new();
        for repo in repos {
            let key = repo.key();
            if jobs.iter().all(|j| j.key != key) {
                jobs.push(Job {
                    key,
                    repo: repo.clone(),
                    row: Row::Waiting,
                });
            }
        }
        let (folder, at) = match own(repos) {
            Some(Repo::Folder { path, machine, .. }) => (Some(path.clone()), machine.clone()),
            _ => (None, None),
        };
        let new = New {
            title: title.clone(),
            // With no folder of its own the hub picks the machine that is best then.
            machine: folder.as_ref().and(at.or(machine)),
            folder,
            repos: !jobs.is_empty(),
            intro: first.intro,
            profile: first.profile,
        };
        *self = Flow {
            phase: Phase::Creating { title },
            jobs,
        };
        Ask::Create(new)
    }

    /// The hub answered: what is asked next.
    pub fn made(&mut self, out: Result<Made, Trouble>) -> Vec<Ask> {
        let Phase::Creating { title } = &self.phase else {
            return Vec::new();
        };
        let title = title.clone();
        let failed = |message: &str, fix: Option<&str>| Phase::Failed {
            title: title.clone(),
            message: sentence(message),
            fix: fix.filter(|f| !f.trim().is_empty()).map(sentence),
        };
        let (id, path) = match out {
            Ok(Made { bot: Some(id), path }) => (id, path),
            Ok(_) => {
                self.phase = failed(UNSAID, Some(UNSAID_FIX));
                return Vec::new();
            }
            Err(why) if matches!(&*why.code, "disconnected" | "offline" | "timeout") => {
                self.phase = failed(LOST, Some(LOST_FIX));
                return Vec::new();
            }
            Err(why) => {
                self.phase = failed(&why.message, why.fix.as_deref());
                return Vec::new();
            }
        };
        let folder = |j: &&mut Job| matches!(j.repo, Repo::Folder { .. });
        if let Some(own) = self.jobs.iter_mut().find(folder) {
            own.row = Row::Added { archived: None };
        }
        let jobs = self.jobs.iter_mut().filter(|j| j.row == Row::Waiting);
        let asks = jobs.map(|j| add(&id, j, None)).collect();
        self.phase = Phase::Made(Bot { id, title, path });
        asks
    }

    pub fn step(&mut self, bot: &BotId, key: &str, step: Step) {
        let ours = matches!(&self.phase, Phase::Made(b) if b.id == *bot);
        let job = self.jobs.iter_mut().find(|j| ours && j.key == key);
        let Some(job) = job else {
            return;
        };
        let adding = |says: &str| Row::Adding {
            says: says.into(),
            part: None,
        };
        job.row = match step {
            Step::Started { separate: true } => adding("Making a separate copy"),
            Step::Started { separate: false } => adding("Starting the clone"),
            Step::Cloning(p) => cloning(&p),
            Step::Unsure => adding("Lost the connection: it shows here once the workspace is back."),
            Step::Added { archived, .. } => Row::Added { archived },
            Step::Failed { why, there } => failed(&why, there),
        };
    }

    /// A failed one again.
    pub fn retry(&mut self, key: &str, using: Option<Use>) -> Option<Ask> {
        let Phase::Made(bot) = &self.phase else {
            return None;
        };
        let failed = |j: &&mut Job| j.key == key && matches!(j.row, Row::Failed { .. });
        let job = self.jobs.iter_mut().find(failed)?;
        Some(add(&bot.id, job, using))
    }

    /// A failed one is left out; nothing changes in the hub.
    pub fn dismiss(&mut self, key: &str) -> Option<Ask> {
        self.jobs.retain(|j| j.key != key || !j.over());
        match &self.phase {
            Phase::Made(bot) => Some(Ask::Forget(bot.id.clone(), key.into())),
            _ => None,
        }
    }

    /// How its repos ended, for a toast while the dialog is hidden, and whether one failed; nothing while any is on
    /// its way.
    pub fn outcome(&self) -> Option<(String, bool)> {
        let Phase::Made(bot) = &self.phase else {
            return None;
        };
        if self.busy() {
            return None;
        }
        let bad = self.jobs.iter().filter(|j| matches!(j.row, Row::Failed { .. }));
        let bad: Vec<_> = bad.map(|j| j.repo.base()).collect();
        let title = &bot.title;
        Some(match (bad.len(), self.jobs.len()) {
            (0, 1) => (format!("{title} has its repo"), false),
            (0, n) => (format!("{title} has its {n} repos"), false),
            _ => (format!("Couldn't add {} to {title}", bad.join(", ")), true),
        })
    }
}

fn add(bot: &BotId, job: &mut Job, using: Option<Use>) -> Ask {
    let (says, source) = match &job.repo {
        Repo::Clone(repo) => ("Asking the workspace", Source::Clone(repo.clone())),
        Repo::Folder { path, .. } => ("Reading the folder", Source::Folder(path.clone())),
    };
    job.row = Row::Adding {
        says: says.into(),
        part: None,
    };
    Ask::Add {
        bot: bot.clone(),
        key: job.key.clone(),
        source,
        using,
    }
}

fn cloning(p: &Progress) -> Row {
    let (mut says, counts) = match p.phase {
        Git::Starting => ("Starting the clone".to_string(), false),
        Git::Receiving => ("Receiving objects".into(), true),
        Git::Resolving => ("Resolving deltas".into(), true),
        Git::CheckingOut => ("Checking out files".into(), true),
        _ => ("Reading the default branch, CI and merge rules".into(), false),
    };
    let percent = p.percent.filter(|_| counts);
    if let Some(n) = percent {
        says += &format!(" {n}%");
    }
    if let Some(more) = p.detail.as_deref().filter(|d| !d.is_empty()) {
        says += &format!(" · {more}");
    }
    Row::Adding {
        says,
        part: percent.map(|n| (n as f32 / 100.0).min(1.0)),
    }
}

fn failed(why: &Trouble, there: Option<There>) -> Row {
    let Some(there) = there else {
        let mut says = sentence(&why.message);
        if let Some(fix) = why.fix.as_deref().filter(|f| !f.trim().is_empty()) {
            says += &format!(" {}", sentence(fix));
        }
        return Row::Failed { says, copy: None };
    };
    // The hub's words name its own fields; the row says it plainly, and its two buttons do them.
    let at = at(&why.message);
    let says = match &at {
        Some(at) => format!("There's already a copy at {}.", tilde(at)),
        None => "There's already a copy of it on that machine.".into(),
    };
    let free = there == There::Free;
    Row::Failed {
        says,
        copy: Some(Copy { at, free }),
    }
}

/// The folder in "devbox already has a checkout of acme/api at /src/api".
fn at(message: &str) -> Option<String> {
    let message = message.trim();
    let path = message.rsplit_once(" at /")?.1;
    let path = path.strip_suffix('.').unwrap_or(path);
    (!path.contains(char::is_whitespace)).then(|| trimmed(&format!("/{path}")).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bot() -> BotId {
        BotId {
            machine: "devbox".into(),
            project: "api".into(),
        }
    }

    fn made() -> Result<Made, Trouble> {
        Ok(Made {
            bot: Some(bot()),
            path: "/p/api".into(),
        })
    }

    fn trouble(code: &str, message: &str) -> Trouble {
        Trouble {
            code: code.into(),
            message: message.into(),
            fix: None,
        }
    }

    fn clone(repo: &str) -> Repo {
        Repo::Clone(repo.into())
    }

    fn started(repos: &[Repo]) -> (Flow, New) {
        let mut flow = Flow::default();
        let ask = flow.start(name("", repos), Some("spare".into()), repos, First::default());
        let Ask::Create(new) = ask else { panic!() };
        (flow, new)
    }

    #[test]
    fn a_folder_is_its_own_and_every_other_repo_follows() {
        let folder = Repo::folder("/src/ledger", Some("devbox".into()));
        let repos = [clone("acme/api"), folder.clone(), clone("Acme/API")];
        let (mut flow, new) = started(&repos);
        assert_eq!((&*new.title, new.folder.as_deref()), ("api", Some("/src/ledger")));
        assert_eq!((new.machine.as_deref(), new.repos), (Some("devbox"), true));
        assert_eq!(flow.title(), "Creating api");
        assert!(flow.busy());

        let asks = flow.made(made());
        let source = Source::Clone("acme/api".into());
        let ask = |using| Ask::Add {
            bot: bot(),
            key: "gh:acme/api".into(),
            source: source.clone(),
            using,
        };
        assert_eq!(asks, [ask(None)]);
        assert_eq!(flow.title(), "Adding api's repos");
        assert_eq!(flow.jobs[1].row, Row::Added { archived: None });

        flow.step(&bot(), "gh:acme/api", Step::Cloning(Progress {
            phase: Git::Receiving,
            percent: Some(40),
            detail: Some("12 MB".into()),
        }));
        let says = "Receiving objects 40% · 12 MB".to_string();
        assert_eq!(flow.jobs[0].row, Row::Adding { says, part: Some(0.4) });
        assert_eq!(flow.outcome(), None);

        let why = trouble("dest_exists", "devbox already has a checkout of acme/api at /home/dev/src/api.");
        let there = Some(There::Free);
        flow.step(&bot(), "gh:acme/api", Step::Failed { why, there });
        let copy = Copy { at: Some("/home/dev/src/api".into()), free: true };
        let says = "There's already a copy at ~/src/api.".into();
        assert_eq!(flow.jobs[0].row, Row::Failed { says, copy: Some(copy) });
        assert_eq!(flow.outcome(), Some(("Couldn't add api to api".into(), true)));
        assert_eq!(flow.title(), "api");
        assert_eq!(flow.retry("gh:acme/api", Some(Use::Same)), Some(ask(Some(Use::Same))));

        let (path, archived) = ("/p".into(), None);
        flow.step(&bot(), "gh:acme/api", Step::Added { path, archived });
        assert_eq!(flow.outcome(), Some(("api has its 2 repos".into(), false)));
        assert_eq!(flow.title(), "api is ready");
        assert_eq!(flow.retry("gh:acme/api", None), None);
    }

    #[test]
    fn without_a_folder_the_hub_picks_where_it_lives() {
        let (mut flow, new) = started(&[clone("acme/api")]);
        assert_eq!((new.machine, new.folder, new.repos), (None, None, true));
        flow.made(made());
        flow.step(&bot(), "gh:acme/api", Step::Failed { why: trouble("x", "no access"), there: None });
        assert_eq!(flow.jobs[0].row, Row::Failed { says: "no access.".into(), copy: None });
        assert!(flow.dismiss("gh:acme/api").is_some());
        assert!(flow.jobs.is_empty());
    }

    #[test]
    fn a_bot_that_was_not_made_says_why() {
        let fails = |out| {
            let (mut flow, _) = started(&[]);
            assert!(flow.made(out).is_empty());
            let Phase::Failed { message, fix, .. } = flow.phase else { panic!() };
            (message, fix)
        };
        let lost = fails(Err(trouble("timeout", "x")));
        assert_eq!(lost, (LOST.into(), Some(LOST_FIX.into())));
        assert_eq!(fails(Err(trouble("taken", "It holds files"))).0, "It holds files.");
        let (bot, path) = (None, String::new());
        assert_eq!(fails(Ok(Made { bot, path })).0, UNSAID);
    }
}
