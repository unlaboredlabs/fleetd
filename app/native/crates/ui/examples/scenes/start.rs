//! Get started, each state of its steps, on the same made-up workspaces as today's own samples
//! (`#/start?sample=<name>`). A scene's name begins with its part's: "start-…".

use link::calls::Heard as Any;
use link::calls::admin::Billing;
use link::calls::settings::{About, Heard as Settings};
use link::calls::start::{Facts, Fleet, Heard, Kept, KeyIs, Machine, Paid, Reach, Remote, Repos};
use link::json::Json;
use link::model::{Bot, BotId, Conn, Event, Person, Trouble, Workspace};
use link::wire::{Time, Wire};
use ui::State;
use ui::screens::{settings, start};

const NOW: &str = "2026-11-24T12:00:00Z";
const REPO: &str = "sam-dev/notes-api";
const LINE: &str = "curl -fsSL https://fleetd.sh | FLEETD_JOIN_CODE=fle_q7k4m2xdw9pt3vbn6hc8rj5ysa2ezu4gkf7lwo3xmd6ncp sh -s -- --join https://sam.fleetd.dev";
const NONE_BOUGHT: &str = r#"{"setUp":true,"providedOn":true,"currency":"usd","credits":{"leftCents":0},"usage":{"from":"2026-11-01T00:00:00Z","to":"2026-12-01T00:00:00Z","seconds":0,"cents":0,"bySize":[]},"held":"none","canBuy":true,"plans":[{"key":"solo","name":"Solo","priceCents":2000,"creditsCents":3000,"agentsAtOnce":25},{"key":"team","name":"Team","priceCents":5000,"creditsCents":7500,"agentsAtOnce":100},{"key":"scale","name":"Scale","priceCents":20000,"creditsCents":30000,"agentsAtOnce":300}],"topUps":[],"rates":[]}"#;
const SOLO: &str = r#""credits":{"leftCents":3000},"held":null,"plan":{"key":"solo","name":"Solo","status":"active","priceCents":2000,"creditsCents":3000,"renews":true}"#;

pub const ALL: &[crate::Scene] = &[
    ("start-repo", |s| {
        cloud(s, |_, _| {});
        hear(s, Heard::Repos(Ok(None)));
    }),
    // Skipped for now: the chat's empty place leads back to it.
    ("start-skipped", |s| {
        cloud(s, |_, _| {});
        s.turn(ui::screens::Screen::Chat);
    }),
    ("start-repo-reading", |s| cloud(s, |_, _| {})),
    ("start-repo-pick", |s| {
        cloud(s, |_, _| {});
        hear(s, Heard::Repos(Ok(Some(repos()))));
    }),
    ("start-repo-none", |s| {
        cloud(s, |_, _| {});
        hear(
            s,
            Heard::Repos(Ok(Some(Repos {
                all: Vec::new(),
                cut: false,
            }))),
        );
    }),
    ("start-model", |s| {
        cloud(s, |k, _| k.repo = Some(REPO.into()))
    }),
    ("start-model-testing", |s| {
        cloud(s, |k, f| {
            k.repo = Some(REPO.into());
            f.reach[0] = Some(Reach {
                key: KeyIs::Testing,
                ..Reach::default()
            });
            f.reach[2] = Some(Reach {
                key: KeyIs::Failed("OpenAI refused this key.".into()),
                ..Reach::default()
            });
        });
    }),
    ("start-start", |s| cloud(s, picked)),
    ("start-without-repo", |s| {
        cloud(s, |k, f| {
            picked(k, f);
            k.repo = Some(String::new());
        });
    }),
    ("start-member", |s| {
        cloud(s, |k, f| {
            picked(k, f);
            f.billing = Some(Some(Box::new(billing(
                "\"canBuy\":true",
                "\"canBuy\":false",
            ))));
        });
    }),
    ("start-held", |s| {
        cloud(s, |k, f| {
            picked(k, f);
            f.billing = Some(Some(Box::new(billing(
                "\"held\":\"none\"",
                "\"held\":\"credits\"",
            ))));
        });
    }),
    ("start-paying", |s| {
        cloud(s, picked);
        hear(s, Heard::Bought(None));
    }),
    ("start-paid", |s| cloud(s, paid)),
    ("start-failed", |s| {
        cloud(s, paid);
        let why = "fleetd's computers can't start right now, and fleetd has been told. Try again in a few minutes.";
        hear(s, Heard::Bought(Some(trouble(why))));
    }),
    // Paid with Start pressed: it goes by itself.
    ("start-adding", |s| {
        cloud(s, |k, f| {
            paid(k, f);
            k.starting = true;
            let machines = &mut f.fleet.as_mut().expect("a fleet").machines;
            machines.push(machine("runner", "online", true));
        });
    }),
    ("start-own", |s| own(s, None)),
    ("start-own-offline", |s| own(s, Some("offline"))),
    ("start-own-ready", |s| own(s, Some("online"))),
    ("start-self-model", |s| {
        workspace(s, false, |k, _| k.repo = Some(REPO.into()))
    }),
    ("start-self-start", |s| {
        workspace(s, false, |k, f| {
            k.repo = Some(REPO.into());
            f.reach[1] = Some(Reach {
                on: Some("devbox".into()),
                ..Reach::default()
            });
        });
    }),
    ("start-offline", |s| {
        cloud(s, paid);
        s.apply(Event::Conn(Conn::Connecting {
            hub: "sam".into(),
            attempt: 2,
        }));
    }),
    ("start-unsure", |s| {
        workspace(s, true, |_, f| *f = Facts::default());
    }),
    ("start-team", |s| {
        cloud(s, |_, _| {});
        s.apply(Event::Workspaces {
            all: vec![workspace_named("inkwell")],
            current: "inkwell".into(),
            me: Person::default(),
        });
        about(s, true, false);
        hear(s, Heard::Kept(Box::default()));
        let bot = |name: &str, agents, days: i64| Bot {
            id: BotId {
                machine: "devbox".into(),
                project: name.into(),
            },
            title: name.into(),
            agents,
            at: at(NOW) - days * 86_400_000,
            ..Bot::default()
        };
        s.apply(Event::Bots(vec![
            bot("billing", 3, 0),
            bot("design-system", 0, 1),
            bot("website", 1, 0),
        ]));
        start::open(s);
        let fleet = Some(Fleet {
            machines: Vec::new(),
            bots: Vec::new(),
        });
        hear(
            s,
            Heard::Facts(Box::new(Facts {
                fleet,
                ..Facts::default()
            })),
        );
    }),
];

fn at(time: &str) -> i64 {
    Time::parse(time).expect("a time").0
}

fn trouble(message: &str) -> Trouble {
    Trouble {
        message: message.into(),
        ..Trouble::default()
    }
}

fn hear(s: &mut State, heard: Heard) {
    s.apply(Event::Heard(Any::Start(heard)));
}

/// The one nothing was bought in, with something in it changed.
fn billing(from: &str, to: &str) -> Billing {
    let mut json = NONE_BOUGHT.replace(from, to);
    if to == SOLO {
        json = json.replace(r#""credits":{"leftCents":0},"#, "");
    }
    Json::parse_str(&json)
        .and_then(Billing::wire)
        .expect("billing")
}

fn machine(id: &str, status: &str, runner: bool) -> Machine {
    let json = format!(
        r#"{{"machineId":"{id}","name":"{id}","status":"{status}","runner":{runner},"claudeLogin":"logged_out"}}"#
    );
    Json::parse_str(&json)
        .and_then(Machine::wire)
        .expect("a machine")
}

/// A repo and the person's plan.
fn picked(k: &mut Kept, f: &mut Facts) {
    k.repo = Some(REPO.into());
    f.reach[0] = Some(Reach {
        plan: Some(Paid::Mine(None)),
        ..Reach::default()
    });
}

fn paid(k: &mut Kept, f: &mut Facts) {
    picked(k, f);
    f.billing = Some(Some(Box::new(billing("\"held\":\"none\"", SOLO))));
}

fn own(s: &mut State, joined: Option<&str>) {
    cloud(s, |k, f| {
        picked(k, f);
        k.own = true;
        let machines = joined.map(|status| machine("devbox", status, false));
        f.fleet = Some(Fleet {
            machines: machines.into_iter().collect(),
            bots: Vec::new(),
        });
    });
    // It is asked for once the page is up.
    ui::poll(s, 0.0, &mut rune::Tx::default());
    hear(s, Heard::Line(Ok(LINE.into())));
}

fn repos() -> Repos {
    let one = |repo: &str, pushed: &str| {
        let (owner, name) = repo.split_once('/').expect("owner/name");
        Remote {
            owner: owner.into(),
            name: name.into(),
            pushed: Time::parse(pushed),
        }
    };
    let all = vec![
        one("sam-dev/notes-api", "2026-11-24T09:00:00Z"),
        one("sam-dev/website", "2026-11-23T09:00:00Z"),
        one("sam-dev/mobile", "2026-11-20T09:00:00Z"),
        one("inkwell-labs/billing", "2026-11-09T09:00:00Z"),
        one("inkwell-labs/design-system", "2026-10-28T09:00:00Z"),
        one("sam-dev/dotfiles", "2026-09-14T09:00:00Z"),
        one("sam-dev/advent-2025", "2025-12-14T09:00:00Z"),
    ];
    Repos { all, cut: false }
}

fn workspace_named(name: &str) -> Workspace {
    Workspace {
        id: name.into(),
        name: name.into(),
        ..Workspace::default()
    }
}

fn about(s: &mut State, cloud: bool, admin: bool) {
    let without = if cloud {
        vec!["machine_restart".into()]
    } else {
        Vec::new()
    };
    settings::heard(
        s,
        Settings::About(About {
            version: "0.9.4".into(),
            admin,
            without,
        }),
    );
}

fn cloud(s: &mut State, change: impl FnOnce(&mut Kept, &mut Facts)) {
    workspace(s, true, change);
}

/// A new one, its owner on Get started, with nothing done yet but `change`.
fn workspace(s: &mut State, cloud: bool, change: impl FnOnce(&mut Kept, &mut Facts)) {
    let name = if cloud { "sam" } else { "devbox" };
    s.shell.now = Some(at(NOW));
    s.apply(Event::Conn(Conn::Live {
        hub: name.into(),
        protocol: link::PROTOCOL,
    }));
    s.apply(Event::Workspaces {
        all: vec![workspace_named(name)],
        current: name.into(),
        me: Person::default(),
    });
    about(s, cloud, true);
    s.apply(Event::Bots(Vec::new()));
    let machines = if cloud {
        Vec::new()
    } else {
        vec![machine("devbox", "online", false)]
    };
    let mut kept = Kept::default();
    let mut facts = Facts {
        fleet: Some(Fleet {
            machines,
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
        billing: Some(cloud.then(|| Box::new(billing("", "")))),
    };
    change(&mut kept, &mut facts);
    hear(s, Heard::Kept(Box::new(kept)));
    start::open(s);
    hear(s, Heard::Facts(Box::new(facts)));
}
