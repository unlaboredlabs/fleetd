//! Settings, its pages one by one. A scene's name begins with its part's: "settings-…".

pub mod admin;

use link::calls::admin::What;
use link::calls::settings::{About, Code, Device, Heard};
use link::model::{
    AccountTakes, Cause, Conn, Event, Invitation, Person, SignInStep, Taken, Trouble, Why,
    Workspace,
};
use link::wire::Time;
use rune::{Env, Runtime};
use ui::State;
use ui::screens::settings::{self, Page};
use ui::screens::updates::Step;

use crate::fixture;

/// The sheet over the made-up workspace, its asker an admin there.
pub fn on(s: &mut State, page: Page) {
    *s = fixture::load("typical", "storefront");
    let about = About {
        version: "0.9.4+20261123.5877c50".into(),
        admin: true,
        without: Vec::new(),
    };
    settings::heard(s, Heard::About(about));
    s.screens.updates.version = "0.1.42".into();
    s.screens.updates.step = Step::Current;
    settings::show(s, page);
}

fn at(time: &str) -> i64 {
    Time::parse(time).expect("a time").0
}

fn sam(s: &State, all: Vec<Workspace>) -> Event {
    Event::Workspaces {
        all,
        current: s.workspace.clone(),
        me: Person {
            id: "p_aaaaaaaa".into(),
            name: "Sam Rivera".into(),
            picture: None,
        },
    }
}

/// What today's app's fixtures give Sam.
fn two() -> Vec<Device> {
    let device = |key: &str, name: &str, used: &str, here| Device {
        key: key.into(),
        name: name.into(),
        paired: at("2026-09-01T08:00:00.000Z"),
        used: Some(at(used)),
        here: Some(here),
    };
    vec![
        device(
            "fld_samaaa",
            "Sam's MacBook",
            "2026-10-19T10:21:00.000Z",
            true,
        ),
        device(
            "fld_sambbb",
            "Sam's phone",
            "2026-10-18T19:02:00.000Z",
            false,
        ),
    ]
}

fn refused(s: &mut State, told: bool) {
    *s = fixture::load("typical", "storefront");
    if told {
        settings::heard(s, Heard::About(About::default()));
    }
    settings::show(s, Page::People);
}

fn account(s: &mut State) {
    on(s, Page::General);
    let me = sam(s, s.workspaces.clone());
    s.apply(me);
    settings::show(s, Page::Account);
}

fn devices(s: &mut State) {
    account(s);
    settings::heard(s, Heard::Devices(Ok(two())));
}

/// Two workspaces, as in today's `sidebar-hubs`.
fn both(s: &mut State) {
    devices(s);
    let mut all = s.workspaces.clone();
    (all[0].name, all[0].color) = ("Personal".into(), "green".into());
    all.push(Workspace {
        id: "acme".into(),
        name: "Acme".into(),
        color: "amber".into(),
        ..Workspace::default()
    });
    let me = sam(s, all);
    s.apply(me);
}

/// A workspace of fleetd cloud where an admin set a spend limit for this person.
fn limited(s: &mut State, spent: u32) {
    devices(s);
    let mut all = s.workspaces.clone();
    (all[0].name, all[0].cloud) = ("Acme".into(), true);
    let me = sam(s, all);
    s.apply(me);
    let billing = format!(
        r#"{{"setUp":true,"providedOn":true,"currency":"eur","canBuy":false,"customer":true,"plans":[],"topUps":[],"rates":[],
        "credits":{{"leftCents":4218}},"usage":{{"from":"2026-09-01T00:00:00.000Z","to":"2026-10-01T00:00:00.000Z","seconds":0,"cents":0,"bySize":[]}},
        "limits":{{"members":[{{"personId":"{}","name":"Sam","limitCents":2500,"spentCents":{spent},"stopped":{}}}],"bots":[]}}}}"#,
        s.me.id,
        spent >= 2500,
    );
    let told = link::calls::admin::told(
        What::Billing,
        link::json::Json::parse_str(&billing).ok_or_else(Trouble::default),
    );
    s.apply(Event::Heard(link::calls::Heard::Admin(
        told.expect("billing"),
    )));
}

fn trouble(message: &str, fix: &str) -> Trouble {
    Trouble {
        code: "internal".into(),
        message: message.into(),
        fix: Some(fix.into()),
    }
}

pub fn offline(s: &mut State) {
    s.apply(Event::Conn(Conn::Offline {
        hub: "http://devbox:4790".into(),
        cloud: false,
        cause: Cause {
            why: Why::Refused,
            was_open: true,
            known: true,
        },
        retry_at: s.shell.now.unwrap_or_default() + 8_000,
    }));
}

/// In fleetd cloud, or in a build that could be: Sam's workspace came with the account.
fn fleetd(s: &mut State, signed: bool) {
    devices(s);
    s.workspaces[0].name = "Acme".into();
    s.workspaces[0].cloud = signed;
    s.apply(Event::Cloud {
        available: true,
        email: signed.then(|| "sam@example.com".into()),
    });
}

fn signing(s: &mut State, step: SignInStep) {
    fleetd(s, false);
    press(s, &["hubs.account.in"]);
    s.apply(Event::SignIn(step));
}

fn arrived(invited: bool) -> SignInStep {
    let one = Invitation {
        name: "Northwind".into(),
        invited_by: Some("ada@example.com".into()),
        role: "member".into(),
    };
    SignInStep::Arrived {
        email: "sam@example.com".into(),
        invitations: invited.then_some(one).into_iter().collect(),
        can_make: !invited,
    }
}

fn deleting(s: &mut State, blocked: &[&str]) {
    fleetd(s, true);
    press(s, &["hubs.account.delete.ask"]);
    let acme = Taken {
        name: "Acme".into(),
        plan: Some("solo".into()),
        credits: 1_250,
        refundable: true,
        paid: Some(true),
    };
    s.apply(Event::AccountTakes(Ok(AccountTakes {
        deletes: vec![acme],
        leaves: vec!["Northwind".into()],
        blocked: blocked.iter().map(|n| (*n).into()).collect(),
    })));
}

/// A person's own presses, one after the other.
fn press(s: &mut State, keys: &[&str]) {
    let env = Env::new(false, 1.0);
    let mut rt = Runtime::new(std::mem::take(s), ui::view, (1180.0, 820.0), env);
    let mut at = 0.0;
    let mut frames = |rt: &mut Runtime<State>| {
        for _ in 0..8 {
            at += 0.1;
            rt.frame(at);
        }
    };
    frames(&mut rt);
    for key in keys {
        let [x, y, w, h] = rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0;
        rt.pointer_down(x + w / 2.0, y + h / 2.0);
        rt.pointer_up(x + w / 2.0, y + h / 2.0);
        frames(&mut rt);
    }
    *s = std::mem::take(&mut rt.state);
}

pub const ALL: &[crate::Scene] = &[
    ("settings-general", |s| on(s, Page::General)),
    ("settings-update", |s| {
        on(s, Page::General);
        s.screens.updates.step = Step::Ready("0.1.43".into());
    }),
    ("settings-setup", |s| {
        on(s, Page::General);
        s.apply(Event::Bots(Vec::new()));
        s.toast = Some(ui::kit::Toast::new("Archived “Shop”", "").action("Undo", |_, _| ()));
    }),
    ("settings-bot", |s| on(s, Page::Bot)),
    ("settings-people", |s| admin::on(s, Page::People)),
    ("settings-signin", |s| admin::on(s, Page::SignIn)),
    ("settings-billing", |s| admin::on(s, Page::Billing)),
    ("settings-machines", |s| admin::on(s, Page::Machines)),
    ("settings-browser", |s| admin::on(s, Page::Browser)),
    ("settings-share", |s| admin::on(s, Page::Share)),
    ("settings-audit", |s| admin::on(s, Page::Audit)),
    ("settings-usage", |s| admin::on(s, Page::Usage)),
    ("settings-usage-90", |s| admin::over(s, Page::Usage, 90)),
    // To someone who isn't an admin, and to one the workspace has said nothing to yet.
    ("settings-refused", |s| refused(s, true)),
    ("settings-refused-loading", |s| refused(s, false)),
    ("settings-refused-offline", |s| {
        refused(s, false);
        offline(s);
    }),
    // Answers what each page asks, as it is opened.
    ("settings-live", admin::live),
    ("settings-account", devices),
    ("settings-account-loading", account),
    ("settings-account-failed", |s| {
        account(s);
        let why = trouble(
            "The workspace took too long to answer.",
            "Try again in a moment.",
        );
        settings::heard(s, Heard::Devices(Err(why)));
    }),
    ("settings-account-offline", |s| {
        devices(s);
        offline(s);
    }),
    ("settings-account-new", |s| {
        account(s);
        offline(s);
    }),
    ("settings-account-many", |s| {
        account(s);
        let mut all = two();
        for n in 1..=24 {
            all.push(Device {
                key: format!("fld_{n:02}"),
                name: format!(
                    "Build Mac {n}, the one in the far corner of the second floor by the window"
                ),
                paired: at("2025-10-12T09:00:00.000Z"),
                used: (n % 5 != 0).then(|| at("2026-10-12T09:40:00.000Z")),
                here: Some(false),
            });
        }
        settings::heard(s, Heard::Devices(Ok(all)));
    }),
    ("settings-account-two", both),
    ("settings-account-limit", |s| limited(s, 1240)),
    ("settings-account-stopped", |s| limited(s, 2500)),
    ("settings-account-name", |s| {
        devices(s);
        press(s, &["hubs.devbox.more", "menu-0"]);
    }),
    ("settings-account-pair", |s| {
        devices(s);
        press(s, &["devices.pair"]);
        let code = Code {
            code: "R4TN-8HQC".into(),
            hub: "http://devbox:4790".into(),
            link: "fleetd://pair?hub=http%3A%2F%2Fdevbox%3A4790&code=R4TN-8HQC".into(),
            until: s.shell.now.unwrap_or_default() + 15 * 60_000,
        };
        settings::heard(s, Heard::Code(Ok(code)));
    }),
    ("settings-account-out", |s| {
        devices(s);
        press(s, &["device.fld_sambbb.out"]);
    }),
    ("settings-fleetd", |s| fleetd(s, true)),
    ("settings-fleetd-in", |s| fleetd(s, false)),
    ("settings-fleetd-waiting", |s| {
        let url = "https://accounts.example.com".into();
        signing(s, SignInStep::Waiting { url });
    }),
    ("settings-fleetd-failed", |s| {
        let why = trouble(
            "fleetd cloud didn't answer.",
            "Check your connection, then sign in again.",
        );
        signing(s, SignInStep::Failed(why));
    }),
    ("settings-fleetd-invited", |s| signing(s, arrived(true))),
    ("settings-fleetd-none", |s| signing(s, arrived(false))),
    ("settings-fleetd-out", |s| {
        fleetd(s, true);
        press(s, &["hubs.account.out"]);
    }),
    ("settings-fleetd-delete", |s| deleting(s, &[])),
    ("settings-fleetd-blocked", |s| deleting(s, &["Acme"])),
];
