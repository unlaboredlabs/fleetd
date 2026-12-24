//! Get started as a new person goes through it, from a workspace with nothing in it to the first bot's chat: what the
//! window asks of the workspace at each press, and that no step leaves the person without a way on.

use std::sync::mpsc::{Receiver, channel};

use link::calls::admin::Billing;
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
    w.press("start.model.0");
    w.press("menu-0");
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
    assert!(w.sees("start.model.0") && !w.sees("start.go"));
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
    assert!(w.sees("start.model.0"));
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
