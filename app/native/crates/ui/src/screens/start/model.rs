//! What each step waits on, from what the workspace said. Nothing here is drawn, so every state is tested below.

use link::calls::admin::{Billing, Offer};
use link::calls::projects::Found;
use link::calls::repo;
use link::calls::start::{Company, Facts, KeyIs, Kept, Machine, Paid, Reach, Repos};
use link::model::Bot;
use link::wire::Time;

use crate::screens::admin::billing;
use crate::screens::admin::money::money;
use crate::words;

/// What fleetd cloud runs bots on, as people read it.
pub const COMPUTERS: &str = "fleetd's computers";

/// What a company is called here, as in Settings › AI & models.
pub fn name(company: Company) -> &'static str {
    match company {
        Company::Claude => "Claude",
        Company::Google => "Google Antigravity",
        Company::OpenAi => "OpenAI",
        Company::Xai => "Grok Build",
    }
}

/// Whether agents reach a company's models.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum CompanyIs {
    #[default]
    Open,
    Testing,
    /// Its key, and why.
    Refused(String),
    /// By what, in a word or two.
    Done(String),
}

/// Until when a plan's sign-in is put off.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Later {
    Checkout,
    Computer,
}

/// What the agents think with.
#[derive(Clone, Debug, PartialEq)]
pub struct Model {
    /// The person's pick, else the one connected, else Claude.
    pub picked: Company,
    pub each: [CompanyIs; 4],
    /// An added endpoint they run on with none of the companies.
    pub endpoint: Option<String>,
    /// Opened again with Change.
    change: bool,
    /// A plan's sign-in has nowhere to run before the payment.
    pub later_ok: bool,
    pub later: Option<Later>,
}

impl Model {
    pub fn at(&self, company: Company) -> &CompanyIs {
        &self.each[company as usize]
    }

    fn has(&self, company: Company) -> bool {
        matches!(self.at(company), CompanyIs::Done(_))
    }

    /// The one Continue goes on with.
    pub fn connected(&self) -> Option<Company> {
        let first = || Company::ALL.into_iter().find(|c| self.has(*c));
        Some(self.picked).filter(|c| self.has(*c)).or_else(first)
    }

    /// Agents have a model.
    pub fn ready(&self) -> bool {
        self.has(self.picked) || self.endpoint.is_some()
    }

    pub fn done(&self) -> bool {
        self.ready() && !self.change
    }

    pub fn testing(&self) -> bool {
        self.each.contains(&CompanyIs::Testing)
    }

    /// What the step ended on.
    pub fn what(&self) -> String {
        let company = name(self.picked);
        match (self.later, self.at(self.picked), &self.endpoint) {
            (Some(Later::Checkout), ..) => format!("{company} · sign in after checkout"),
            (Some(Later::Computer), ..) => format!("{company} · sign in on your computer"),
            (None, CompanyIs::Done(what), _) => format!("{company} · {what}"),
            (None, _, Some(endpoint)) => endpoint.clone(),
            _ => company.into(),
        }
    }
}

/// `machines`: the workspace's own.
fn company(which: Company, reach: Option<&Reach>, facts: &Facts, machines: &[&Machine]) -> CompanyIs {
    let done = |what: &str| CompanyIs::Done(what.into());
    let Some(reach) = reach else {
        return CompanyIs::Open;
    };
    if reach.key == KeyIs::Works {
        return done("Workspace key");
    }
    let plan = reach.plan.as_ref().map(|plan| match plan {
        Paid::Theirs => "The owner's plan".into(),
        Paid::Mine(_) if which == Company::Xai => "Your Grok subscription".into(),
        Paid::Mine(None) => "Your plan".into(),
        Paid::Mine(Some(name)) => format!("Your {name}"),
    });
    let key = match &reach.key {
        KeyIs::Testing => CompanyIs::Testing,
        KeyIs::Failed(why) => CompanyIs::Refused(why.clone()),
        _ => CompanyIs::Open,
    };
    if which == Company::Claude {
        // Its key comes before all else once it is saved, so one that fails is in the way of a sign-in.
        if reach.key != KeyIs::None {
            return key;
        }
        let online = || machines.iter().filter(|m| m.status == "online");
        let on = online().find(|m| m.claude.as_deref() == Some("logged_in"));
        // One whose fleetd doesn't say counts, one that couldn't tell doesn't.
        let on = on.or_else(|| online().find(|m| m.claude.is_none()));
        let on = on.map(|m| format!("Logged in on {}", m.name));
        return on.or(plan).map_or(CompanyIs::Open, CompanyIs::Done);
    }
    let on = reach.on.as_ref().map(|id| {
        let all = facts.fleet.iter().flat_map(|f| &f.machines);
        let machine = all.into_iter().find(|m| m.id == *id);
        format!("Signed in on {}", match machine {
            Some(m) if m.runner => COMPUTERS,
            Some(m) => &m.name,
            None => id,
        })
    });
    plan.or(on).map_or(key, CompanyIs::Done)
}

/// The workspace's own machines: neither the Mac its agents share nor fleetd's.
pub fn listed(facts: &Facts) -> Vec<&Machine> {
    let all = facts.fleet.iter().flat_map(|f| &f.machines);
    all.filter(|m| !m.mac && !m.runner).collect()
}

/// A computer of the person's own.
#[derive(Clone, Debug, PartialEq)]
pub enum Computer {
    /// None joined yet.
    Line,
    Offline(String),
    /// It joined, and agents can't run there.
    Unusable { name: String, why: String },
    Ready { id: String, name: String },
}

pub fn computer(machines: &[&Machine]) -> Computer {
    // Logged out of Claude, it still runs every other company's.
    let logged_out = |m: &Machine| m.reason.as_ref().is_some_and(|r| r.to_lowercase().contains("not logged in"));
    let at = |status: &'static str| machines.iter().filter(move |m| m.status == status);
    let ready = at("online").next().or_else(|| at("degraded").find(|m| logged_out(m)));
    if let Some(m) = ready {
        return Computer::Ready { id: m.id.clone(), name: m.name.clone() };
    }
    if let Some(m) = at("degraded").next() {
        let why = m.reason.clone().unwrap_or_else(|| format!("Agents can't run on {} yet.", m.name));
        return Computer::Unusable { name: m.name.clone(), why };
    }
    machines.first().map_or(Computer::Line, |m| Computer::Offline(m.name.clone()))
}

/// Where the bot will run.
#[derive(Clone, Debug, PartialEq)]
pub enum Run {
    /// On fleetd's computers, and what they are paid with.
    Fleetd(String),
    Buy {
        plans: Vec<Offer>,
        picked: String,
        currency: String,
        /// An owner or an admin.
        may: bool,
        /// Why they stopped, when they ran before.
        stopped: Option<String>,
    },
    /// `fleetd`: its computers are the other way.
    Own { computer: Computer, fleetd: bool },
    /// Self-hosted: on the workspace's machines.
    Machine,
}

impl Run {
    pub fn ready(&self) -> bool {
        match self {
            Run::Fleetd(_) | Run::Machine => true,
            Run::Buy { .. } => false,
            Run::Own { computer, .. } => matches!(computer, Computer::Ready { .. }),
        }
    }
}

/// `cloud`: the workspace is on fleetd cloud.
pub fn run(cloud: bool, kept: &Kept, facts: &Facts) -> Run {
    if !cloud {
        return Run::Machine;
    }
    let billing = facts.billing.as_ref().and_then(|b| b.as_deref());
    let sold = billing.filter(|b| b.provided == Some(true));
    let machines = listed(facts);
    let Some(b) = sold.filter(|_| machines.is_empty() && !kept.own) else {
        let fleetd = sold.is_some() && machines.is_empty();
        return Run::Own { computer: computer(&machines), fleetd };
    };
    let Some((_, stopped, _)) = billing::stands(b) else {
        return Run::Fleetd(paid_with(b));
    };
    let picked = b.plans.iter().find(|p| Some(&p.key) == kept.plan.as_ref()).or(b.plans.first());
    Run::Buy {
        picked: picked.map(|p| p.key.clone()).unwrap_or_default(),
        plans: b.plans.clone(),
        currency: b.currency.clone(),
        may: b.may,
        // One never bought just isn't bought yet.
        stopped: (b.held.as_deref() != Some("none")).then_some(stopped),
    }
}

fn paid_with(b: &Billing) -> String {
    let cash = |cents: i64| money(cents.max(0), &b.currency);
    match (&b.plan, &b.free) {
        (Some(plan), _) => format!("{} plan", plan.name),
        (_, Some(f)) if f.left >= f.grant => format!("free {} to start", cash(f.grant as i64)),
        (_, Some(f)) => format!("{} of your free {} left", cash(f.left as i64), cash(f.grant as i64)),
        _ => format!("{} of credits", cash(b.credits.left)),
    }
}

pub fn model(cloud: bool, kept: &Kept, facts: &Facts, run: &Run) -> Model {
    let machines = listed(facts);
    let each = Company::ALL.map(|c| company(c, facts.reach[c as usize].as_ref(), facts, &machines));
    let mut done = Company::ALL.into_iter().filter(|c| matches!(each[*c as usize], CompanyIs::Done(_)));
    let only = done.next().filter(|_| done.next().is_none());
    let mut out = Model {
        picked: kept.model.or(only).or(facts.runs.flatten()).unwrap_or(Company::Claude),
        each,
        endpoint: facts.endpoint.clone().flatten(),
        change: kept.change,
        later_ok: matches!(run, Run::Buy { .. }),
        later: None,
    };
    if kept.after && !out.ready() {
        let alone = cloud && machines.is_empty() && matches!(run, Run::Own { .. });
        out.later = if out.later_ok { Some(Later::Checkout) } else { alone.then_some(Later::Computer) };
    }
    out
}

/// Whether enough was heard to say which step is next: less, and a step ticked a moment later would jump.
pub fn told(cloud: bool, admin: bool, kept: &Kept, facts: &Facts) -> bool {
    if facts.fleet.is_none() {
        return false;
    }
    if !admin {
        return true;
    }
    let all = facts.reach.iter().all(Option::is_some) && facts.endpoint.is_some() && facts.runs.is_some();
    // The one it would pick is connected: the others change nothing.
    let first = kept.model.or(facts.runs.flatten()).filter(|_| facts.runs.is_some());
    let machines = listed(facts);
    let first = first.is_some_and(|c| {
        matches!(company(c, facts.reach[c as usize].as_ref(), facts, &machines), CompanyIs::Done(_))
    });
    (all || first) && (!cloud || facts.billing.is_some())
}

/// A repo to pick.
#[derive(Clone, Debug, PartialEq)]
pub struct Repo {
    pub owner: String,
    pub name: String,
    /// When it was last pushed to, or which machine it is on.
    pub at: String,
    /// The checkout, and its machine.
    pub folder: Option<(String, String)>,
}

impl Repo {
    pub fn full(&self) -> String {
        format!("{}/{}", self.owner, self.name)
    }
}

/// What the machines have, and what GitHub's command line lists there. `name` says a machine, `None` one that is no
/// home for a bot.
pub fn local(found: &Found, name: impl Fn(&str) -> Option<String>, now: i64) -> Vec<Repo> {
    let mut out: Vec<Repo> = Vec::new();
    let new = |out: &[Repo], r: &Repo| out.iter().all(|o| (&o.owner, &o.name) != (&r.owner, &r.name));
    for place in &found.machines {
        let Some(at) = name(&place.machine) else {
            continue;
        };
        for folder in place.repos.iter().filter(|r| r.project.is_none()) {
            let mut of_path = folder.path.rsplit('/').skip(1);
            let of_repo = folder.repo.as_deref().map(repo::path).and_then(|p| p.split_once('/'));
            let (owner, name) = of_repo.unwrap_or_else(|| (of_path.next().unwrap_or(""), &folder.name));
            let repo = Repo {
                owner: owner.into(),
                name: name.into(),
                at: format!("On {at}"),
                folder: Some((folder.path.clone(), place.machine.clone())),
            };
            if new(&out, &repo) {
                out.push(repo);
            }
        }
    }
    for remote in &found.github.repos {
        let (owner, name) = repo::path(&remote.repo).split_once('/').unwrap_or(("", &remote.repo));
        let repo = Repo {
            owner: owner.into(),
            name: name.into(),
            at: remote.pushed.as_deref().and_then(Time::parse).map(|t| pushed(t.0, now)).unwrap_or_default(),
            folder: None,
        };
        if new(&out, &repo) {
            out.push(repo);
        }
    }
    out
}

/// What fleetd's GitHub app reaches.
pub fn reached(repos: &Repos, now: i64) -> Vec<Repo> {
    let one = |r: &link::calls::start::Remote| Repo {
        owner: r.owner.clone(),
        name: r.name.clone(),
        at: r.pushed.map(|t| pushed(t.0, now)).unwrap_or_default(),
        folder: None,
    };
    repos.all.iter().map(one).collect()
}

/// The words of the search in a repo's name or its owner's.
pub fn matches(repo: &Repo, query: &str) -> bool {
    repo.full().to_lowercase().contains(&query.trim().to_lowercase())
}

/// "Today", "Yesterday", "Friday" this week, else "9 Nov".
pub fn pushed(at: i64, now: i64) -> String {
    const DAYS: [&str; 7] = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
    match words::day(now) - words::day(at) {
        ..=0 => "Today".into(),
        1 => "Yesterday".into(),
        2..=6 => DAYS[(words::day(at) + 3).rem_euclid(7) as usize].into(),
        _ => words::date(at, now),
    }
}

/// How a bot of the workspace is, in a teammate's list.
pub fn quiet(bot: &Bot, now: i64) -> String {
    match bot.agents {
        1 => return "1 agent at work".into(),
        2.. => return format!("{} agents at work", bot.agents),
        0 if bot.working => return "At work".into(),
        0 => {}
    }
    match pushed(bot.at, now) {
        _ if bot.at == 0 => "Quiet".into(),
        when if when == "Today" => "Quiet today".into(),
        when if when == "Yesterday" => "Quiet since yesterday".into(),
        when => format!("Quiet since {when}"),
    }
}

#[cfg(test)]
mod tests {
    use link::calls::start::Fleet;
    use link::json::Json;
    use link::wire::Wire;

    use super::*;

    fn machine(name: &str, status: &str) -> Machine {
        Machine {
            id: name.into(),
            name: name.into(),
            status: status.into(),
            mac: false,
            runner: false,
            reason: None,
            claude: Some("logged_out".into()),
        }
    }

    fn with(machines: Vec<Machine>) -> Facts {
        let none = || Some(Reach::default());
        Facts {
            fleet: Some(Fleet { machines, bots: Vec::new() }),
            reach: [none(), none(), none(), none()],
            runs: Some(None),
            endpoint: Some(None),
            billing: Some(None),
        }
    }

    fn sold(more: &str) -> Facts {
        let plan = |key, name, price, agents| {
            format!(r#"{{"key":"{key}","name":"{name}","priceCents":{price},"creditsCents":3000,"agentsAtOnce":{agents}}}"#)
        };
        let json = format!(
            r#"{{"setUp":true,"providedOn":true,"currency":"usd","credits":{{"leftCents":0}},"usage":{{"from":"2026-12-01T00:00:00Z","to":"2026-12-24T00:00:00Z","seconds":0,"cents":0,"bySize":[]}},"canBuy":true,"plans":[{},{}],"topUps":[],"rates":[]{more}}}"#,
            plan("solo", "Solo", 2000, 25),
            plan("team", "Team", 5000, 100),
        );
        let bill = Json::parse_str(&json).and_then(Billing::wire).expect("a bill");
        Facts { billing: Some(Some(Box::new(bill))), ..with(Vec::new()) }
    }

    fn of(facts: &Facts, kept: &Kept, cloud: bool) -> Model {
        model(cloud, kept, facts, &run(cloud, kept, facts))
    }

    fn done(what: &str) -> CompanyIs {
        CompanyIs::Done(what.into())
    }

    #[test]
    fn claude_is_there_by_a_key_that_works_a_login_or_a_plan() {
        let kept = Kept::default();
        let mut facts = with(vec![machine("spare", "online"), machine("devbox", "offline")]);
        let claude = |f: &Facts| of(f, &kept, false).each[0].clone();
        assert_eq!(claude(&facts), CompanyIs::Open);

        facts.reach[0].as_mut().unwrap().plan = Some(Paid::Theirs);
        assert_eq!(claude(&facts), done("The owner's plan"));
        facts.fleet.as_mut().unwrap().machines[1].claude = Some("logged_in".into());
        assert_eq!(claude(&facts), done("The owner's plan"), "that one is offline");
        facts.fleet.as_mut().unwrap().machines[1].status = "online".into();
        assert_eq!(claude(&facts), done("Logged in on devbox"));

        for (key, is) in [
            (KeyIs::Works, done("Workspace key")),
            (KeyIs::Testing, CompanyIs::Testing),
            (KeyIs::Failed("no".into()), CompanyIs::Refused("no".into())),
        ] {
            facts.reach[0].as_mut().unwrap().key = key;
            assert_eq!(claude(&facts), is);
        }
    }

    #[test]
    fn the_others_by_a_key_a_plan_or_a_sign_in() {
        let kept = Kept::default();
        let mut runner = machine("r1", "online");
        runner.runner = true;
        let mut facts = with(vec![runner, machine("devbox", "online")]);
        let on = |id: &str| Some(Reach { on: Some(id.into()), ..Reach::default() });
        facts.reach[1] = on("r1");
        let plan = |name: Option<&str>| Some(Reach { plan: Some(Paid::Mine(name.map(Into::into))), ..Reach::default() });
        facts.reach[2] = plan(Some("ChatGPT Pro"));
        facts.reach[3] = plan(None);
        let m = of(&facts, &kept, false);
        let expected = ["Signed in on fleetd's computers", "Your ChatGPT Pro", "Your Grok subscription"];
        assert_eq!(m.each[1..], expected.map(done));
        assert_eq!(m.picked, Company::Claude, "of several none is picked for the person");
        assert_eq!((m.ready(), m.connected()), (false, Some(Company::Google)));

        facts.reach[1] = on("devbox");
        facts.reach[2] = Some(Reach { key: KeyIs::Failed("no".into()), ..plan(None).unwrap() });
        assert_eq!(of(&facts, &kept, false).each[1..3], ["Signed in on devbox", "Your plan"].map(done));
    }

    #[test]
    fn the_step_ends_on_the_one_connected() {
        let mut facts = with(Vec::new());
        let works = || Some(Reach { key: KeyIs::Works, ..Reach::default() });
        facts.reach[2] = works();
        let m = of(&facts, &Kept::default(), false);
        assert_eq!((m.done(), &*m.what()), (true, "OpenAI · Workspace key"));
        let m = of(&facts, &Kept { change: true, ..Kept::default() }, false);
        assert_eq!((m.done(), m.connected()), (false, Some(Company::OpenAi)));
        // The person's own pick stands, connected or not.
        let m = of(&facts, &Kept { model: Some(Company::Xai), ..Kept::default() }, false);
        assert_eq!((m.done(), m.picked), (false, Company::Xai));
        facts.reach[3] = works();
        facts.runs = Some(Some(Company::Xai));
        assert_eq!(of(&facts, &Kept::default(), false).picked, Company::Xai);

        let facts = Facts { endpoint: Some(Some("OpenRouter".into())), ..with(Vec::new()) };
        let m = of(&facts, &Kept::default(), false);
        assert_eq!((m.done(), m.connected(), &*m.what()), (true, None, "OpenRouter"));
    }

    #[test]
    fn it_runs_on_fleetds_computers_once_they_are_paid_for() {
        let mut kept = Kept::default();
        let not_yet = sold(r#","held":"none""#);
        let Run::Buy { picked, stopped, may, .. } = run(true, &kept, &not_yet) else { panic!() };
        assert_eq!((&*picked, stopped, may), ("solo", None, true));
        kept.plan = Some("team".into());
        let used_up = sold(r#","held":"empty""#);
        let Run::Buy { picked, stopped, .. } = run(true, &kept, &used_up) else { panic!() };
        assert_eq!(picked, "team");
        assert!(stopped.unwrap().starts_with("No credits left"));

        let paid = |more: &str| run(true, &Kept::default(), &sold(more));
        let left = |n: i64| format!(r#","credits":{{"leftCents":{n}}}"#);
        assert_eq!(paid(&left(1250)), Run::Fleetd("$12.50 of credits".into()));
        let free = |n: i64| format!(r#"{},"free":{{"grantCents":100,"leftCents":{n}}}"#, left(n));
        assert_eq!(paid(&free(100)), Run::Fleetd("free $1 to start".into()));
        assert_eq!(paid(&free(40)), Run::Fleetd("$0.40 of your free $1 left".into()));
        assert_eq!(run(false, &kept, &not_yet), Run::Machine);
    }

    #[test]
    fn or_on_a_computer_of_the_persons_own() {
        let own = Kept { own: true, ..Kept::default() };
        let line = |fleetd| Run::Own { computer: Computer::Line, fleetd };
        assert_eq!(run(true, &own, &sold(r#","held":"none""#)), line(true));
        assert_eq!(run(true, &Kept::default(), &with(Vec::new())), line(false));

        let at = |machines: Vec<Machine>| match run(true, &Kept::default(), &with(machines)) {
            Run::Own { computer, .. } => computer,
            other => panic!("{other:?}"),
        };
        let mut logged_out = machine("mini", "degraded");
        logged_out.reason = Some("claude is not logged in".into());
        let mut broken = machine("old", "degraded");
        broken.reason = Some("tmux isn't installed.".into());
        let off = machine("devbox", "offline");
        let ready = Computer::Ready { id: "mini".into(), name: "mini".into() };
        assert_eq!(at(vec![off.clone(), broken.clone(), logged_out]), ready);
        let why = "tmux isn't installed.".into();
        assert_eq!(at(vec![off.clone(), broken]), Computer::Unusable { name: "old".into(), why });
        let mac = Machine { mac: true, ..machine("mac", "online") };
        assert_eq!(at(vec![mac, off]), Computer::Offline("devbox".into()));
    }

    #[test]
    fn a_plans_sign_in_waits_for_somewhere_to_run() {
        let after = Kept { after: true, model: Some(Company::Claude), ..Kept::default() };
        let m = of(&sold(r#","held":"none""#), &after, true);
        assert_eq!((m.done(), m.later), (false, Some(Later::Checkout)));
        assert_eq!(m.what(), "Claude · sign in after checkout");
        let own = Kept { own: true, ..after.clone() };
        assert_eq!(of(&sold(""), &own, true).later, Some(Later::Computer));
        // Once there is one, it is asked for.
        assert_eq!(of(&with(vec![machine("devbox", "online")]), &own, true).later, None);
        assert_eq!(of(&sold(r#","credits":{"leftCents":500}"#), &after, true).later, None);
    }

    #[test]
    fn no_step_is_shown_before_it_is_sure() {
        let kept = Kept::default();
        let all = with(vec![machine("devbox", "online")]);
        assert!(told(false, true, &kept, &all));
        assert!(told(true, false, &kept, &Facts { fleet: all.fleet.clone(), ..Facts::default() }));
        let mut some = all.clone();
        some.reach[3] = None;
        assert!(!told(false, true, &kept, &some));
        some.runs = Some(Some(Company::OpenAi));
        some.reach[2] = Some(Reach { key: KeyIs::Works, ..Reach::default() });
        assert!(told(false, true, &kept, &some), "the others change nothing");
        some.billing = None;
        assert!(!told(true, true, &kept, &some));
        assert!(!told(false, true, &kept, &Facts::default()));
    }

    #[test]
    fn a_checkout_comes_before_the_same_repo_on_github() {
        let folder = |path: &str, repo: &str| format!(r#"{{"name":"{}","path":"{path}"{repo}}}"#, path.rsplit('/').next().unwrap());
        let json = format!(
            r#"{{"github":{{"ghOn":"a","repos":[{{"repo":"acme/api","checkouts":[]}},{{"repo":"acme/web","pushedAt":"2026-12-23T10:00:00Z","checkouts":[]}}]}},"machines":[{{"machineId":"a","online":true,"repos":[{},{},{}]}},{{"machineId":"b","online":true,"repos":[{}]}},{{"machineId":"mac","online":true,"repos":[{}]}}]}}"#,
            folder("/home/dev/src/api", r#","repo":"acme/api""#),
            folder("/home/dev/src/notes", ""),
            folder("/home/dev/src/taken", r#","projectId":"p""#),
            folder("/srv/api", r#","repo":"acme/api""#),
            folder("/m/x", ""),
        );
        let found = Json::parse_str(&json).and_then(Found::wire).expect("found");
        let name = |id: &str| (id != "mac").then(|| format!("machine {id}"));
        let now = 1_798_106_400_000; // 24 December 2026
        let all = local(&found, name, now);
        let said: Vec<_> = all.iter().map(|r| (r.full(), &*r.at)).collect();
        assert_eq!(said, [
            ("acme/api".into(), "On machine a"),
            ("src/notes".into(), "On machine a"),
            ("acme/web".into(), "Yesterday"),
        ]);
        assert_eq!(all[0].folder, Some(("/home/dev/src/api".into(), "a".into())));
        assert!(matches(&all[2], " ME/W") && !matches(&all[0], "web"));
    }

    #[test]
    fn a_push_is_a_day() {
        let now = 1_798_106_400_000;
        let day = 86_400_000;
        assert_eq!(pushed(now, now), "Today");
        assert_eq!(pushed(now - 3 * day, now), "Monday");
        assert_eq!(pushed(now - 40 * day, now), "14 Nov");
        assert_eq!(pushed(now - 380 * day, now), "9 Dec 25");
        let bot = |agents, working, at| Bot { agents, working, at, ..Bot::default() };
        assert_eq!(quiet(&bot(3, true, now), now), "3 agents at work");
        assert_eq!(quiet(&bot(0, true, now), now), "At work");
        assert_eq!(quiet(&bot(0, false, now), now), "Quiet today");
        assert_eq!(quiet(&bot(0, false, now - day), now), "Quiet since yesterday");
        assert_eq!(quiet(&bot(0, false, now - 3 * day), now), "Quiet since Monday");
        assert_eq!(quiet(&bot(0, false, 0), now), "Quiet");
    }
}
