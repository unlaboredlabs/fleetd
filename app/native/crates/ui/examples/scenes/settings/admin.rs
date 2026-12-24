//! The administration pages as one of the workspace's people sees them: `qa/admin.ts` writes the file that
//! `FLEETD_FIXTURE` names, and today's app reads the same one.

use std::cell::RefCell;
use std::sync::mpsc::{Receiver, channel};

use link::calls::admin::{Heard, What, told};
use link::calls::machines::{self, Act};
use link::calls::settings as about;
use link::calls::{Ask as Asked, Heard as Any};
use link::json::Json;
use link::model::{Command, Conn, Event, Machine, Person, Trouble, Workspace};
use link::shapes::MachineIn;
use link::wire::{Time, Wire};
use ui::State;
use ui::screens::settings::{self, Page};

use crate::fixture;

/// The hub's calls, and where the fixture has what fleetd cloud answers.
const HUB: &[(What, &str)] = &[
    (What::People, "people_list"),
    (What::Claude, "claude_accounts_get"),
    (What::Github, "github_app_get"),
    (What::Pauses, "usage_status"),
    (What::Browser, "browser_egress_get"),
    (What::Shares, "share_links_list"),
    (What::Usage, "workspace_usage"),
    (What::Slow, "timings_get"),
    (What::Audit, "audit_list"),
    (What::Ran, "project_approvals"),
];
/// What the Machines pages read.
const MACHINES: &[(machines::What, &str)] = &[
    (machines::What::Status, "fleetd_status"),
    (machines::What::Roles, "machine_roles"),
    (machines::What::Checks, "doctor_list"),
    (machines::What::Setup, "setup_list"),
    (machines::What::Boxes, "sandbox_get"),
    (machines::What::Update, "hub_update_status"),
    (machines::What::Hosts, "machine_hosts"),
    (machines::What::Runs, "machine_add_status"),
    (machines::What::Move, "hub_move_status"),
];
const CLOUD: &[(What, &str)] = &[(What::Billing, "billing"), (What::SignIn, "signin")];

fn machine(m: MachineIn) -> Machine {
    Machine {
        id: m.id,
        name: m.name,
        box_pub_key: m.box_pub_key.unwrap_or_default(),
        status: m.status,
        agents_mac: m.agents_mac,
    }
}

pub fn on(s: &mut State, page: Page) {
    over(s, page, 30);
}

/// With Usage's period.
pub fn over(s: &mut State, page: Page, days: u64) {
    let name = std::env::var("FLEETD_FIXTURE").expect("the file qa/admin.ts wrote");
    *s = fixture::load(&name, "storefront");
    let bytes = fixture::read(&name);
    let json = Json::parse(&bytes).expect("JSON");
    let calls: Vec<Json> = json
        .get("calls")
        .and_then(Json::items)
        .expect("calls")
        .collect();
    // Whose actions without asking are shown until another is picked.
    let first = s.bots.iter().min_by_key(|b| b.title.to_lowercase());
    let first = first.map(|b| b.id.project.clone());
    let answer = |tool: &str| {
        let mut all = calls.iter();
        let period = |c: &Json| c.get("input").and_then(|i| i.get("days")?.u64());
        let call = all.find(|c| {
            let tool_is = c.get("tool").and_then(Json::str).as_deref() == Some(tool);
            let of = c.get("input").and_then(|i| i.get("projectId")?.str());
            let first = of.is_none_or(|id| Some(&*id) == first.as_deref());
            tool_is && first && period(c).is_none_or(|d| d == days)
        });
        call.and_then(|c| c.get("outcome")?.get("output"))
    };
    let snapshot = json
        .get("frames")
        .and_then(|f| f.items()?.next()?.get("snapshot"));
    let machines = snapshot.and_then(|s| s.get("machines")?.items());
    let machines = machines.into_iter().flatten().filter_map(MachineIn::wire);
    s.apply(Event::Machines(machines.map(machine).collect()));
    let cloud = json.get("cloud");
    let hub = json.get("state").and_then(|s| s.get("hub")?.str());
    let hub = hub.unwrap_or_default().into_owned();
    s.apply(Event::Conn(Conn::Live {
        hub,
        protocol: link::PROTOCOL,
    }));
    let info = answer("hub_info").expect("hub_info");
    let mine = |key| info.get("me").and_then(|me| me.get(key)?.str());
    let me = Person {
        id: mine("personId").unwrap_or_default().into(),
        name: mine("name").unwrap_or_default().into(),
        picture: None,
    };
    s.apply(Event::Workspaces {
        all: vec![Workspace {
            id: "acme".into(),
            name: "acme".into(),
            ..Workspace::default()
        }],
        current: "acme".into(),
        me,
    });
    let without = info
        .get("leftOut")
        .and_then(Json::items)
        .into_iter()
        .flatten();
    let info = about::About {
        version: info
            .get("version")
            .and_then(Json::str)
            .unwrap_or_default()
            .into(),
        admin: info.get("admin").and_then(Json::bool) == Some(true),
        without: without.filter_map(Json::str).map(Into::into).collect(),
    };
    settings::heard(s, about::Heard::About(info));
    let no = || Trouble {
        message: "Not in the fixture.".into(),
        ..Trouble::default()
    };
    let hub = HUB.iter().map(|(w, tool)| (*w, answer(tool)));
    let team = CLOUD
        .iter()
        .map(|(w, key)| (*w, cloud.and_then(|c| c.get(key))));
    let mut all: Vec<Heard> = hub
        .chain(team)
        .filter_map(|(what, got)| told(what, got.ok_or_else(no)))
        .collect();
    if let Some(cloud) = cloud {
        // The fixture has the list alone.
        all.extend(told(What::Invites, Ok(cloud)));
    }
    for heard in all {
        s.apply(Event::Heard(Any::Admin(heard)));
    }
    // An app that can sign in to fleetd cloud, on a workspace that isn't there.
    if cloud.is_some_and(|c| c.get("hub").is_none()) {
        s.apply(Event::Cloud {
            available: true,
            email: None,
        });
    }
    for (what, tool) in MACHINES {
        let got = answer(tool).and_then(|got| machines::told(*what, Ok(got)));
        if let Some(heard) = got {
            s.apply(Event::Heard(Any::Machines(heard)));
        }
    }
    if page == Page::Machines {
        let (link, sent) = channel();
        s.link = Some(link);
        ASKED.with(|asked| *asked.borrow_mut() = Some((sent, bytes.clone())));
    }
    s.shell.keep("usage.days", days.to_string());
    settings::show(s, page);
}

thread_local! {
    /// What the Machines pages ask for, and the file that answers.
    static ASKED: RefCell<Option<(Receiver<Command>, Vec<u8>)>> = const { RefCell::new(None) };
}

/// The answers to what was pressed in Add machine.
pub fn poll(s: &mut State) -> bool {
    let heard = ASKED.with(|asked| {
        let asked = asked.borrow();
        let Some((sent, file)) = asked.as_ref() else {
            return Vec::new();
        };
        let asks = sent.try_iter().filter_map(|it| match it {
            Command::Ask(Asked::Machines(ask)) => Some(ask),
            _ => None,
        });
        let mut all = Vec::new();
        for ask in asks {
            match ask {
                machines::Ask::Do(act) => {
                    all.extend(said(&act, file));
                    all.push(machines::Heard::Done(act, Ok(None)));
                }
                machines::Ask::Targets => all.push(machines::Heard::Targets(targets(file))),
                machines::Ask::Show(what) if what.contains(&machines::What::Here) => {
                    all.push(machines::Heard::Here(this_computer()));
                }
                _ => {}
            }
        }
        all
    });
    let some = !heard.is_empty();
    for it in heard {
        s.apply(Event::Heard(Any::Machines(it)));
    }
    some
}

/// The one the pictures are of is no machine of any workspace.
fn this_computer() -> machines::Here {
    machines::Here {
        own: false,
        holds: machines::Holds::Nothing,
        id: "laptop".into(),
    }
}

fn said(act: &Act, file: &[u8]) -> Option<machines::Heard> {
    let json = Json::parse(file)?;
    let answer = |tool: &str| {
        let mut calls = json.get("calls")?.items()?;
        let call = calls.find(|c| c.get("tool").and_then(Json::str).as_deref() == Some(tool))?;
        call.get("outcome")?.get("output")
    };
    Some(match act {
        Act::Plan(_) => machines::Heard::Plan(Wire::wire(answer("machine_add_plan")?)?),
        Act::Add(_) => machines::Heard::Run(Wire::wire(answer("machine_add")?.get("run")?)?),
        Act::Line { .. } => machines::Heard::Line(Wire::wire(answer("machine_join")?)?),
        Act::Code { .. } => machines::Heard::Code(Wire::wire(answer("mac_code_create")?)?),
        _ => return None,
    })
}

/// The account's workspaces that Move to the cloud could go into.
fn targets(file: &[u8]) -> Vec<machines::Target> {
    let json = Json::parse(file);
    let all = json.and_then(|j| j.get("cloud")?.get("moveTargets")?.items());
    let one = |t: Json| {
        let word = |key| t.get(key).and_then(Json::str).unwrap_or_default();
        let at = |key| Some(Time(t.get(key)?.f64()? as i64));
        machines::Target {
            id: word("hub").into(),
            hub: word("hub").into(),
            name: word("name").into(),
            address: word("address").into(),
            bots: t.get("bots").and_then(Json::u64),
            people: t.get("people").and_then(Json::u64),
            used: at("usedMs"),
            joined: at("joinedMs"),
            made: t.get("made").and_then(Json::bool) == Some(true),
            takes: match &*word("takes") {
                "yes" => machines::Takes::Yes,
                "has_data" => machines::Takes::HasData,
                _ => machines::Takes::Offline,
            },
        }
    };
    all.into_iter().flatten().map(one).collect()
}
