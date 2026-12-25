//! Get started as a new person goes through it, from a workspace with nothing in it to the first bot's chat: what the
//! window asks of the workspace at each press, and that no step leaves the person without a way on.

use std::sync::mpsc::{Receiver, channel};

use link::calls::admin::Billing;
use link::calls::connections::{Act, Ask as Connect, GitHub, Heard as Connections, What};
use link::calls::models::{self, Company as Whose, Status};
use link::calls::projects::{self, Made};
use link::calls::settings::{About, Heard as Settings};
use link::calls::start::{
    Ask, Company, Facts, Fleet, Heard, Kept, KeyIs, Machine, Paid, Reach, Remote, Repos,
};
use link::calls::{Ask as Any, Heard as AnyHeard};
use link::json::Json;
use link::model::{Bot, BotId, Command, Conn, Event, Person, Trouble, Workspace};
use link::wire::Wire;
use rune::{Env, Runtime};
use ui::State;
use ui::screens::{Screen, settings};

const PLANS: &str = r#"{"setUp":true,"providedOn":true,"currency":"usd","credits":{"leftCents":LEFT},"usage":{"from":"2026-11-01T00:00:00Z","to":"2026-12-01T00:00:00Z","seconds":0,"cents":0,"bySize":[]},HELD,"canBuy":true,"plans":[{"key":"solo","name":"Solo","priceCents":2000,"creditsCents":3000,"agentsAtOnce":25},{"key":"team","name":"Team","priceCents":5000,"creditsCents":7500,"agentsAtOnce":100}],"topUps":[],"rates":[]}"#;
const SOLO: &str = r#""held":null,"plan":{"key":"solo","name":"Solo","status":"active","priceCents":2000,"creditsCents":3000,"renews":true}"#;

struct Window {
    rt: Runtime<State>,
    sent: Receiver<Command>,
    at: f64,
}

fn read<T: Wire>(json: &str) -> T {
    Json::parse_str(json).and_then(T::wire).expect(json)
}

fn billing(paid: bool) -> Option<Option<Box<Billing>>> {
    let (left, held) = if paid {
        ("3000", SOLO)
    } else {
        ("0", r#""held":"none""#)
    };
    let json = PLANS.replace("LEFT", left).replace("HELD", held);
    Some(Some(Box::new(read(&json))))
}

fn machine(id: &str, runner: bool) -> Machine {
    read(&format!(
        r#"{{"machineId":"{id}","name":"{id}","status":"online","runner":{runner},"claudeLogin":"logged_out"}}"#
    ))
}

/// All was read, and nothing is there.
fn nothing(cloud: bool) -> Facts {
    Facts {
        fleet: Some(Fleet {
            machines: if cloud {
                Vec::new()
            } else {
                vec![machine("devbox", false)]
            },
            bots: Vec::new(),
        }),
        reach: [const {
            Some(Reach {
                key: KeyIs::None,
                plan: None,
                on: None,
            })
        }; 4],
        runs: Some(None),
        endpoint: Some(None),
        billing: if cloud { billing(false) } else { Some(None) },
    }
}

fn with_plan(mut facts: Facts) -> Facts {
    facts.reach[0] = Some(Reach {
        plan: Some(Paid::Mine(None)),
        ..Reach::default()
    });
    facts
}

fn trouble(message: &str) -> Trouble {
    Trouble {
        message: message.into(),
        ..Trouble::default()
    }
}

/// A repo of the first bot's, on one of fleetd's computers.
fn paid_with_a_runner(mut facts: Facts) -> Facts {
    facts.billing = billing(true);
    let fleet = facts.fleet.as_mut().expect("a fleet");
    fleet.machines.push(machine("runner", true));
    facts
}

/// fleetd's app on GitHub, on `on` of its accounts, and the person's own account there.
fn github(on: bool, me: bool) -> GitHub {
    let installed = r#"{"account":"sam-dev","allRepositories":false,"repositories":["notes-api"],"repositoryCount":1,"installationId":7}"#;
    let me = me.then_some(r#","me":{"login":"sam-dev","connectedAt":"2026-11-24T10:00:00Z"}"#);
    read(&format!(
        r#"{{"app":{{"name":"fleetd","owner":"fleetd","clientId":"made-up","htmlUrl":"https://github.example/apps/fleetd","settingsUrl":"https://github.example/settings","installations":[{}]}},"authorizeUrl":"https://github.example/login"{}}}"#,
        if on { installed } else { "" },
        me.unwrap_or_default(),
    ))
}

impl Window {
    /// Somebody's own workspace, just made: no bot, no machine but a self-hosted one's own.
    fn new(cloud: bool, admin: bool, kept: Kept) -> Window {
        let (link, sent) = channel();
        let mut s = State {
            link: Some(link),
            ..State::default()
        };
        s.apply(Event::Workspaces {
            all: vec![Workspace {
                id: "sam".into(),
                name: "sam".into(),
                ..Workspace::default()
            }],
            current: "sam".into(),
            me: Person::default(),
        });
        s.apply(Event::Conn(Conn::Live {
            hub: "sam".into(),
            protocol: link::PROTOCOL,
        }));
        if !cloud {
            s.apply(Event::Machines(vec![link::model::Machine {
                id: "devbox".into(),
                name: "devbox".into(),
                status: "online".into(),
                ..link::model::Machine::default()
            }]));
        }
        let without = if cloud {
            vec!["machine_restart".into()]
        } else {
            Vec::new()
        };
        let about = About {
            version: "0.9.4".into(),
            admin,
            without,
        };
        settings::heard(&mut s, Settings::About(about));
        // Nobody is signed in with any company, and the workspace has no key.
        for company in Whose::ALL {
            let accounts = r#"{"leadsRunOn":{"kind":"machine_login"},"me":{"mayUseHubApi":true,"person":{"personId":"p_sam","name":"Sam Rivera"},"runsOn":{"kind":"machine_login"}},"people":[],"settings":{"membersUseHubApi":true}}"#;
            let accounts = models::Heard::Accounts(company, Ok(Box::new(read(accounts))));
            let status = models::Heard::Status(company, Ok(Status::default()));
            for heard in [accounts, status] {
                s.apply(Event::Heard(AnyHeard::Models(heard)));
            }
        }
        s.apply(Event::Heard(AnyHeard::Start(Heard::Kept(Box::new(kept)))));
        s.apply(Event::Bots(Vec::new()));
        let mut rt = Runtime::new(s, ui::view, (1100.0, 900.0), Env::new(false, 1.0));
        rt.window_focus(true);
        let mut w = Window { rt, sent, at: 0.0 };
        w.pass();
        w
    }

    /// Half a second: what moves has come to rest.
    fn pass(&mut self) {
        for _ in 0..5 {
            self.at += 0.1;
            let now = self.at;
            self.rt.update(|s, tx| {
                ui::poll(s, now, tx);
            });
            self.rt.frame(now);
        }
    }

    fn sees(&self, key: &str) -> bool {
        self.rt.presented(key).is_some()
    }

    fn press(&mut self, key: &str) {
        let [x, y, w, h] = self.rt.presented(key).expect(key).0;
        let (x, y) = (x + w / 2.0, y + h / 2.0);
        self.rt.pointer_move(x, y);
        self.rt.pointer_down(x, y);
        self.rt.pointer_up(x, y);
        self.pass();
    }

    fn event(&mut self, event: Event) {
        self.rt.update(|s, _| s.apply(event));
        self.pass();
    }

    fn hear(&mut self, heard: Heard) {
        self.event(Event::Heard(AnyHeard::Start(heard)));
    }

    fn facts(&mut self, facts: Facts) {
        self.hear(Heard::Facts(Box::new(facts)));
    }

    /// What it asked since the last time: of this page's own, and of New bot's.
    fn asked(&self) -> (Vec<Ask>, Vec<projects::Ask>) {
        let (mut own, mut bots) = (Vec::new(), Vec::new());
        for c in self.sent.try_iter() {
            match c {
                Command::Ask(Any::Start(ask)) => own.push(ask),
                Command::Ask(Any::Projects(ask)) => bots.push(ask),
                _ => {}
            }
        }
        (own, bots)
    }

    fn connections(&mut self, heard: Connections) {
        self.event(Event::Heard(AnyHeard::Connections(heard)));
    }

    /// What it asked about GitHub since the last time.
    fn at_github(&self) -> Vec<Connect> {
        let all = self.sent.try_iter().filter_map(|c| match c {
            Command::Ask(Any::Connections(ask)) => Some(ask),
            _ => None,
        });
        all.collect()
    }

    /// Away to the browser, and back.
    fn comes_back(&mut self) {
        self.rt.window_focus(false);
        self.pass();
        self.rt.window_focus(true);
        self.pass();
    }

    /// The bot that Start asks for: its name, its machine and whether a repo follows.
    fn created(&self) -> projects::New {
        let (_, bots) = self.asked();
        let new = bots.into_iter().find_map(|a| match a {
            projects::Ask::Create(new) => Some(new),
            _ => None,
        });
        new.expect("a bot is asked for")
    }

    fn screen(&self) -> Screen {
        ui::screens::shown(&self.rt.state)
    }

    /// Made, and in the list: its chat is what shows.
    fn ends_in(&mut self, project: &str) {
        let id = BotId {
            machine: "devbox".into(),
            project: project.into(),
        };
        let made = projects::Heard::Made(Ok(Made {
            bot: Some(id.clone()),
            path: format!("/home/dev/fleetd/{project}"),
        }));
        self.event(Event::Heard(AnyHeard::Projects(made)));
        self.event(Event::Bots(vec![Bot {
            id: id.clone(),
            title: project.into(),
            ..Bot::default()
        }]));
        assert_eq!(self.screen(), Screen::Chat);
        assert_eq!(self.rt.state.open, Some(id));
    }
}

fn repos() -> Heard {
    let one = |name: &str| Remote {
        owner: "sam-dev".into(),
        name: name.into(),
        pushed: None,
    };
    Heard::Repos(Ok(Some(Repos {
        all: vec![one("notes-api"), one("website")],
        cut: false,
    })))
}

#[test]
fn a_new_cloud_workspace_goes_from_nothing_to_a_chat() {
    let mut w = Window::new(true, true, Kept::default());
    assert_eq!(w.screen(), Screen::Start, "it opens by itself");
    let (own, _) = w.asked();
    assert!(own.iter().any(|a| matches!(a, Ask::Show { cloud: true })));
    w.facts(nothing(true));
    assert!(w.asked().0.iter().any(|a| matches!(a, Ask::Repos)));

    // The app is on no account: a way to GitHub, and one without it.
    w.hear(Heard::Repos(Ok(None)));
    assert!(w.sees("start.github") && w.sees("start.without"));
    w.hear(repos());
    w.press("start.repo.0");
    let (own, _) = w.asked();
    assert!(
        own.iter()
            .any(|a| matches!(a, Ask::Keep(k) if k.repo.as_deref() == Some("sam-dev/notes-api")))
    );

    // Its own plan can wait until there is a computer to sign in on.
    assert!(!w.sees("start.go"));
    w.press("ai.claude.sign-in");
    let (own, _) = w.asked();
    assert!(
        own.iter()
            .any(|a| matches!(a, Ask::Keep(k) if k.after && k.model == Some(Company::Claude)))
    );

    // The payment, in the browser, on the plan that was picked.
    w.press("start.plan.team");
    w.press("start.go");
    let (own, bots) = w.asked();
    let team = |a: &Ask| matches!(a, Ask::Buy { plan, business: false } if plan == "team");
    assert!(own.iter().any(team) && bots.is_empty());
    w.hear(Heard::Bought(None));
    assert!(
        w.sees("start.pay") && w.sees("start.own"),
        "a page that was closed opens again"
    );

    // Paid: the model's sign-in is next, and then the bot starts by itself.
    let mut facts = nothing(true);
    facts.billing = billing(true);
    facts
        .fleet
        .as_mut()
        .expect("a fleet")
        .machines
        .push(machine("runner", true));
    w.facts(facts.clone());
    assert!(w.sees("ai.claude.sign-in") && !w.sees("start.go"));
    w.asked();
    w.facts(with_plan(facts));
    let new = w.created();
    assert!(new.repos && new.title == "notes-api");
    w.ends_in("notes-api");
}

#[test]
fn a_self_hosted_one_needs_a_repo_and_a_model() {
    let mut w = Window::new(false, true, Kept::default());
    assert_eq!(w.screen(), Screen::Start);
    let (_, bots) = w.asked();
    assert!(
        bots.contains(&projects::Ask::Look),
        "its own machines are looked at for repos"
    );
    w.facts(nothing(false));
    w.press("start.without");
    assert!(w.sees("ai.claude.sign-in"));
    w.facts(with_plan(nothing(false)));
    w.asked();
    w.press("start.go");
    let new = w.created();
    assert!(!new.repos && new.title == "first-bot");
    w.ends_in("first-bot");
}

#[test]
fn one_that_could_not_start_says_why_and_can_try_again() {
    let mut w = Window::new(false, true, Kept::default());
    w.facts(with_plan(nothing(false)));
    w.press("start.without");
    w.asked();
    w.press("start.go");
    w.created();
    let no = projects::Heard::Made(Err(trouble("The disk is full.")));
    w.event(Event::Heard(AnyHeard::Projects(no)));
    assert_eq!(w.screen(), Screen::Start);
    w.press("start.go");
    w.created();
}

#[test]
fn a_computer_of_ones_own_is_free_and_joins_by_a_line() {
    let mut w = Window::new(true, true, Kept::default());
    w.facts(with_plan(nothing(true)));
    w.hear(repos());
    w.press("start.repo.1");
    w.asked();
    w.press("start.own");
    assert!(w.asked().0.iter().any(|a| matches!(a, Ask::Line(true))));
    w.hear(Heard::Line(Ok("curl -fsSL https://fleetd.sh | sh".into())));
    assert!(w.sees("start.copy") && w.sees("start.here") && !w.sees("start.go"));
    w.press("start.here");
    assert!(w.asked().0.iter().any(|a| matches!(a, Ask::Here)));
    // A terminal that can't open leaves the line to paste.
    w.hear(Heard::Here(Some(trouble("No terminal was found."))));
    assert!(w.sees("start.here") && w.sees("start.copy"));

    let mut facts = with_plan(nothing(true));
    facts
        .fleet
        .as_mut()
        .expect("a fleet")
        .machines
        .push(machine("devbox", false));
    w.facts(facts);
    assert!(
        w.asked().0.iter().any(|a| matches!(a, Ask::Line(false))),
        "nobody needs the code any more"
    );
    w.press("start.go");
    let new = w.created();
    assert!(new.repos && new.title == "website");
}

#[test]
fn skipped_it_stays_away_and_the_palette_brings_it_back() {
    let mut w = Window::new(true, true, Kept::default());
    w.facts(nothing(true));
    w.asked();
    w.press("start.skip");
    let (own, _) = w.asked();
    assert!(own.iter().any(|a| matches!(a, Ask::Keep(k) if k.later)));
    assert!(own.iter().any(|a| matches!(a, Ask::Later)));
    assert_eq!(w.screen(), Screen::Chat);
    w.pass();
    assert_eq!(w.screen(), Screen::Chat);
    w.rt.update(|s, _| ui::screens::start::open(s));
    w.pass();
    assert_eq!(w.screen(), Screen::Start);

    // The next start of the app keeps to it.
    let later = Kept {
        later: true,
        ..Kept::default()
    };
    let w = Window::new(true, true, later);
    assert_eq!(w.screen(), Screen::Chat);
}

#[test]
fn a_repo_picked_can_be_changed_and_a_start_that_waits_is_called_off() {
    let mut w = Window::new(true, true, Kept::default());
    w.facts(with_plan(nothing(true)));
    w.hear(repos());
    w.press("start.repo.0");
    w.press("start.go");
    w.hear(Heard::Bought(None));
    w.press("start.repo.change");
    let mut paid = with_plan(nothing(true));
    paid.billing = billing(true);
    paid.fleet
        .as_mut()
        .expect("a fleet")
        .machines
        .push(machine("runner", true));
    w.asked();
    w.facts(paid);
    assert!(w.sees("start.repo.0"));
    assert!(
        w.asked().1.is_empty(),
        "no bot before a repo is picked again"
    );
    w.press("start.repo.1");
    assert!(w.asked().1.is_empty(), "nor before Start is pressed again");
    w.press("start.go");
    assert!(w.created().repos);
}

#[test]
fn a_model_that_is_changed_calls_off_a_start_that_waits_too() {
    let mut w = Window::new(true, true, Kept::default());
    w.facts(with_plan(nothing(true)));
    w.hear(repos());
    w.press("start.repo.0");
    w.press("start.go");
    w.hear(Heard::Bought(None));
    w.press("start.model.change");
    let mut paid = with_plan(nothing(true));
    paid.billing = billing(true);
    let fleet = paid.fleet.as_mut().expect("a fleet");
    fleet.machines.push(machine("runner", true));
    w.facts(paid);
    w.asked();
    w.press("start.model.go");
    assert!(
        w.asked().1.is_empty(),
        "no bot before Start is pressed again"
    );
    w.press("start.go");
    w.created();
}

#[test]
fn who_merges_is_only_said_for_a_bot_with_a_repo() {
    for repo in [true, false] {
        let mut w = Window::new(true, true, Kept::default());
        let mut paid = with_plan(nothing(true));
        paid.billing = billing(true);
        let fleet = paid.fleet.as_mut().expect("a fleet");
        fleet.machines.push(machine("runner", true));
        w.facts(paid);
        w.hear(repos());
        w.press("start.repo.0");
        w.press("start.merges");
        let title = if repo { "notes-api" } else { "first-bot" };
        if !repo {
            w.press("start.repo.change");
            w.press("start.without");
        }
        w.press("start.go");
        w.created();
        w.ends_in(title);
        let merges = w
            .asked()
            .1
            .iter()
            .any(|a| matches!(a, projects::Ask::Merges(_)));
        assert_eq!(merges, repo);
    }
}

#[test]
fn without_the_workspace_nothing_starts_and_what_was_picked_stays() {
    let mut w = Window::new(false, true, Kept::default());
    w.facts(with_plan(nothing(false)));
    w.press("start.without");
    w.asked();
    w.event(Event::Conn(Conn::Connecting {
        hub: "sam".into(),
        attempt: 2,
    }));
    assert!(w.sees("start.go") && w.sees("start.repo.change"));
    w.press("start.go");
    assert!(w.asked().1.is_empty());
}

#[test]
fn somebody_who_joined_is_not_led_through_it() {
    let w = Window::new(true, false, Kept::default());
    assert_eq!(w.screen(), Screen::Chat);
}

#[test]
fn github_is_connected_without_leaving_the_page() {
    let mut w = Window::new(true, true, Kept::default());
    w.facts(nothing(true));
    w.hear(Heard::Repos(Ok(None)));
    w.connections(Connections::GitHub(Ok(github(false, false))));
    w.at_github();
    w.press("start.github");
    assert!(w.at_github().iter().any(|a| matches!(a, Connect::Account)));
    assert!(w.sees("start.github.cancel") && !w.sees("start.github"));
    assert!(w.sees("start.without"), "no need to wait for it");

    // Signed in there: the page to choose the repositories on is next, by itself.
    w.connections(Connections::Did(Act::Account, None));
    let asked = w.at_github();
    assert!(asked.iter().any(|a| matches!(a, Connect::GitHubPage)));
    w.connections(Connections::GitHub(Ok(github(false, true))));
    w.connections(Connections::Did(Act::GitHubPage, None));
    assert!(w.sees("start.github.again"));
    w.asked();
    w.comes_back();
    let sent: Vec<Command> = w.sent.try_iter().collect();
    let again = |c: &Command| {
        matches!(
            c,
            Command::Ask(Any::Connections(Connect::Show(What::GitHub)))
        )
    };
    assert!(sent.iter().any(again));
    let repos_again = |c: &Command| matches!(c, Command::Ask(Any::Start(Ask::Repos)));
    assert!(sent.iter().any(repos_again));
    w.hear(repos());
    w.press("start.repo.0");
    assert!(w.sees("ai.claude.sign-in"));
}

#[test]
fn a_trip_to_github_can_be_given_up_and_a_failed_one_says_why() {
    let mut w = Window::new(true, true, Kept::default());
    w.facts(nothing(true));
    w.hear(Heard::Repos(Ok(None)));
    w.press("start.github");
    w.at_github();
    w.press("start.github.cancel");
    assert!(
        w.at_github()
            .iter()
            .any(|a| matches!(a, Connect::StopGitHub))
    );
    assert!(w.sees("start.github") && !w.sees("start.github.cancel"));
    // The answer to it comes late, and changes nothing.
    let gone = Trouble {
        code: "cancelled".into(),
        ..trouble("GitHub was cancelled before it finished.")
    };
    w.connections(Connections::Did(Act::Account, Some(gone)));
    assert!(w.sees("start.github"));

    w.press("start.github");
    w.connections(Connections::Did(
        Act::Account,
        Some(trouble("GitHub didn't finish in time.")),
    ));
    assert!(w.sees("start.github.wrong"));
    assert!(w.sees("start.github"), "and it can be tried again");
}

#[test]
fn an_account_that_lapsed_signs_in_and_goes_on_to_the_repositories() {
    let mut w = Window::new(true, true, Kept::default());
    w.facts(nothing(true));
    w.connections(Connections::GitHub(Ok(github(true, true))));
    w.hear(repos());
    w.press("start.choose");
    assert!(
        w.at_github()
            .iter()
            .any(|a| matches!(a, Connect::GitHubPage))
    );
    let first = Trouble {
        code: "409".into(),
        ..trouble("Connect your GitHub first.")
    };
    w.connections(Connections::Did(Act::GitHubPage, Some(first.clone())));
    assert!(w.at_github().iter().any(|a| matches!(a, Connect::Account)));
    w.connections(Connections::Did(Act::Account, None));
    assert!(
        w.at_github()
            .iter()
            .any(|a| matches!(a, Connect::GitHubPage))
    );
    // Once is enough: refused again, it says so.
    w.connections(Connections::Did(Act::GitHubPage, Some(first)));
    assert!(w.at_github().is_empty());
    assert!(w.sees("start.choose") && w.sees("start.repo.0"));
}

#[test]
fn a_key_is_typed_on_the_page_and_what_it_changed_is_read_again() {
    let mut w = Window::new(true, true, Kept::default());
    w.facts(nothing(true));
    w.hear(repos());
    w.press("start.repo.0");
    w.press("ai.claude.key");
    assert_eq!(w.screen(), Screen::Start);
    assert!(!w.rt.state.screens.settings.open);
    w.asked();
    let done = models::Heard::Did(
        models::Act::Test(Whose::Claude, models::Whose::Workspace),
        Ok(models::Done::Plain),
    );
    w.event(Event::Heard(AnyHeard::Models(done)));
    assert!(w.asked().0.iter().any(|a| matches!(a, Ask::Again)));
    // It answers: the start is next, with nothing more to press here.
    w.facts(paid_with_a_runner(with_plan(nothing(true))));
    assert!(w.sees("start.go") && !w.sees("ai.claude.key"));
}
