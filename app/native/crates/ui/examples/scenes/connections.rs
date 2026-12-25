//! Connections and the hosts of the code, out of today's app's own made-up workspaces: `FLEETD_FIXTURE` names one
//! (`qa/connections.ts` writes them with today's times), and `FLEETD_PRESS` what is pressed first, by its keys and
//! with a space between: `type:words` types, with `_` for a space, and `escape` is that key.
//!
//! What the window asks is answered by that workspace, as today's app is answered by it.

use std::sync::mpsc::{Receiver, channel};

use link::calls::connections::{Ask, Heard, What, agents::Agents, told};
use link::calls::settings as about;
use link::calls::{Ask as AnyAsk, Heard as Any};
use link::json::Json;
use link::model::{Cause, Command, Conn, Event, Machine, Person, Trouble, Why, Workspace};
use link::shapes::MachineIn;
use link::wire::Wire;
use rune::{Env, Key, KeyEvent, Runtime};
use ui::State;
use ui::screens::settings::{self, Page};
use ui::screens::{Place, go};

use crate::fixture;

const SIZE: (f32, f32) = (1180.0, 820.0);

/// How the made-up workspace answers.
#[derive(Clone, Copy, PartialEq)]
enum Hub {
    Up,
    /// Nothing yet.
    Silent,
    /// Each with a refusal.
    Refuses,
}

struct Fixture(Vec<u8>, Hub);

impl Fixture {
    /// What it answers to `tool`, by the input that names `of` when it has several.
    fn answer<'a>(json: &Json<'a>, tool: &str, of: Option<&str>) -> Result<Json<'a>, Trouble> {
        let calls = json
            .get("calls")
            .and_then(Json::items)
            .into_iter()
            .flatten();
        let ours = |c: &Json<'a>| {
            let name = c.get("tool").and_then(Json::str);
            let input = c.get("input");
            let input = input.and_then(|i| i.get("name").or_else(|| i.get("host"))?.str());
            name.as_deref() == Some(tool)
                && (of.is_none() || input.is_none() || input.as_deref() == of)
        };
        let outcome = calls.filter(ours).last().and_then(|c| c.get("outcome"));
        let output = outcome.as_ref().and_then(|o| o.get("output"));
        output.ok_or_else(|| Trouble {
            message: "This made-up workspace doesn't answer that.".into(),
            ..Trouble::default()
        })
    }

    fn said(&self, ask: &Ask, updated: &str) -> Option<Heard> {
        let json = Json::parse(&self.0).expect("JSON");
        let (tool, of) = match ask {
            Ask::Show(What::Agents) => {
                let list = json.get("cloud").and_then(|c| c.get("connector"));
                let list = list.and_then(Agents::wire);
                return Some(Heard::Agents(list.ok_or_else(Trouble::default)));
            }
            Ask::Show(what) => {
                let tool = match what {
                    What::Servers => "mcp_servers_get",
                    What::SignIns => "sign_ins_get",
                    What::Tailnet => "tailnet_get",
                    What::Hosts => "host_app_get",
                    What::GitHub => "github_app_get",
                    What::Items => "vault_list",
                    _ => return None,
                };
                (tool, None)
            }
            Ask::Test(place) => ("mcp_server_test", Some(place.name.as_str())),
            Ask::HostGuide(_) => ("host_app_guide", None),
            Ask::HostRepos(host) => ("host_app_repos", Some(host.as_str())),
            _ => return None,
        };
        match self.1 {
            Hub::Up => told(ask, updated, Self::answer(&json, tool, of)),
            Hub::Silent => None,
            Hub::Refuses => told(
                ask,
                updated,
                Err(Trouble {
                    message: "The workspace couldn't open its database.".into(),
                    fix: Some("Free some disk space on devbox.".into()),
                    ..Trouble::default()
                }),
            ),
        }
    }
}

/// The window over the made-up workspace.
struct Window {
    rt: Runtime<State>,
    hub: Fixture,
    sent: Receiver<Command>,
    at: f64,
}

impl Window {
    fn frames(&mut self) {
        for _ in 0..8 {
            self.at += 0.1;
            let now = self.at;
            self.rt.update_if(|s, tx| ui::poll(s, now, tx));
            let asked: Vec<_> = self.sent.try_iter().collect();
            for command in asked {
                let Command::Ask(AnyAsk::Connections(ask)) = command else {
                    continue;
                };
                let updated = match &ask {
                    Ask::Test(_) => "2026-11-22T09:00:00.000Z",
                    _ => "",
                };
                if let Some(it) = self.hub.said(&ask, updated) {
                    self.rt.state.apply(Event::Heard(Any::Connections(it)));
                    self.rt.invalidate();
                }
            }
            self.rt.frame(now);
        }
    }

    fn press(&mut self, key: &str) {
        for _ in 0..40 {
            let place = self.rt.presented(key);
            let [x, y, w, h] = place.unwrap_or_else(|| panic!("no {key}")).0;
            let (x, y) = (x + w / 2.0, y + h / 2.0);
            if y < SIZE.1 - 60.0 {
                self.rt.pointer_down(x, y);
                self.rt.pointer_up(x, y);
                return self.frames();
            }
            self.rt.wheel(x, SIZE.1 / 2.0, -100.0);
            self.frames();
        }
        panic!("{key} is never on show");
    }
}

fn machine(m: MachineIn) -> Machine {
    Machine {
        id: m.id,
        name: m.name,
        box_pub_key: m.box_pub_key.unwrap_or_default(),
        status: m.status,
        agents_mac: m.agents_mac,
        runner: m.runner,
    }
}

fn on(s: &mut State, open: impl Fn(&mut State, &mut rune::Tx) + 'static) {
    over(s, Hub::Up, open);
}

fn over(s: &mut State, how: Hub, open: impl Fn(&mut State, &mut rune::Tx) + 'static) {
    let name = std::env::var("FLEETD_FIXTURE").unwrap_or("connections-google-two".into());
    *s = fixture::load(&name, "storefront");
    let hub = Fixture(fixture::read(&name), how);
    let json = Json::parse(&hub.0).expect("JSON");
    let state = json.get("state");
    let address = state.as_ref().and_then(|s| s.get("hub")?.str());
    let address = address.unwrap_or_default().into_owned();
    let cloud = json.get("cloud").is_some();
    s.apply(Event::Conn(Conn::Live {
        hub: address,
        protocol: link::PROTOCOL,
    }));
    let snapshot = json
        .get("frames")
        .and_then(|f| f.items()?.next()?.get("snapshot"));
    let machines = snapshot.and_then(|s| s.get("machines")?.items());
    let machines = machines.into_iter().flatten().filter_map(MachineIn::wire);
    s.apply(Event::Machines(machines.map(machine).collect()));
    let info = Fixture::answer(&json, "hub_info", None).expect("hub_info");
    let mine = |key| info.get("me").and_then(|me| me.get(key)?.str());
    let me = Person {
        id: mine("personId").unwrap_or_default().into(),
        name: mine("name").unwrap_or_default().into(),
        picture: None,
    };
    let name = if cloud { "acme" } else { "devbox" };
    let one = Workspace {
        id: name.into(),
        name: name.into(),
        ..Workspace::default()
    };
    s.apply(Event::Workspaces {
        all: vec![one],
        current: name.into(),
        me,
    });
    let about = about::About {
        version: "0.9.4".into(),
        admin: info.get("admin").and_then(Json::bool) == Some(true),
        without: if cloud {
            vec!["sandboxes".into()]
        } else {
            Vec::new()
        },
    };
    settings::heard(s, about::Heard::About(about));

    let (link, sent) = channel();
    s.link = Some(link);
    let rt = Runtime::new(std::mem::take(s), ui::view, SIZE, Env::new(false, 1.0));
    let mut w = Window {
        rt,
        hub,
        sent,
        at: 0.0,
    };
    w.frames();
    w.rt.update_if(|s, tx| {
        open(s, tx);
        true
    });
    w.frames();
    let steps = std::env::var("FLEETD_PRESS").unwrap_or_default();
    for step in steps.split_whitespace() {
        match step.strip_prefix("type:") {
            Some(words) => {
                w.rt.paste(words.replace('_', " "));
                w.frames();
            }
            None if step == "escape" => {
                w.rt.key(KeyEvent {
                    key: Key::Escape,
                    mods: Default::default(),
                });
                w.frames();
            }
            None => w.press(step),
        }
    }
    *s = std::mem::take(&mut w.rt.state);
    s.link = None;
    // Closes what stands open here: a sheet that never goes would count as over the page in the real window too, and the
    // faces there would stand still for good.
    w.rt.invalidate();
    w.frames();
    w.frames();
}

fn sheet(s: &mut State, tx: &mut rune::Tx) {
    go(s, Place::Connections, tx);
}

fn offline(s: &mut State) {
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

pub const ALL: &[crate::Scene] = &[
    ("connections", |s| on(s, sheet)),
    ("connections-hosts", |s| {
        on(s, |s, _| settings::show(s, Page::Hosts))
    }),
    ("connections-account", |s| {
        on(s, |s, _| settings::show(s, Page::Account))
    }),
    ("connections-loading", |s| over(s, Hub::Silent, sheet)),
    ("connections-refused", |s| over(s, Hub::Refuses, sheet)),
    ("connections-offline", |s| {
        on(s, sheet);
        offline(s);
    }),
    ("connections-never", |s| {
        over(s, Hub::Silent, sheet);
        offline(s);
    }),
    ("connections-hosts-loading", |s| {
        over(s, Hub::Silent, |s, _| settings::show(s, Page::Hosts))
    }),
    ("connections-hosts-refused", |s| {
        over(s, Hub::Refuses, |s, _| settings::show(s, Page::Hosts))
    }),
    ("connections-hosts-offline", |s| {
        on(s, |s, _| settings::show(s, Page::Hosts));
        offline(s);
    }),
];
