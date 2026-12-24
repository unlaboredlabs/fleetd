//! General, devices and notifications: what the workspace is and what this person may change in it, their devices, a
//! code to pair a phone with, and the minute by minute word that the app is in use.

use super::{Desk, Reading};
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::{BotId, Trouble};
use crate::shapes::PersonRef;
use crate::wire::{Shape, Time, Wire};
use crate::{names, wire};

#[derive(Debug)]
pub enum Ask {
    /// Settings is on show: keep its lists fresh from now on. Again after a failure: read them once more.
    Devices,
    /// Signs a device out, by its key's id.
    SignOut(String),
    /// A code for a phone.
    Pair,
    /// The person's own name.
    Name(String),
    /// The app is in front, with this bot's chat; `input`: a key or a click in the last minute.
    Presence { input: bool, bot: Option<BotId> },
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    About(About),
    /// The person's own, the oldest first.
    Devices(Result<Vec<Device>, Trouble>),
    /// Which one, and why it is still signed in.
    SignedOut(String, Option<Trouble>),
    Code(Result<Code, Trouble>),
    /// Why the name didn't change.
    Named(Option<Trouble>),
}

/// The workspace, as far as Settings goes by it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct About {
    pub version: String,
    /// Its people, machines, billing and models are this person's to change.
    pub admin: bool,
    /// The calls it doesn't take.
    pub without: Vec<String>,
}

impl About {
    /// Whether the workspace takes this call at all: what stands on one it doesn't isn't shown.
    pub fn serves(&self, tool: &str) -> bool {
        !self.without.iter().any(|w| w == tool)
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Device {
    pub key: String,
    pub name: String,
    pub paired: i64,
    pub used: Option<i64>,
    /// This app, as far as the workspace says which that is.
    pub here: Option<bool>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Code {
    pub code: String,
    /// The address a phone reaches the workspace at.
    pub hub: String,
    /// Both in one, for a QR code.
    pub link: String,
    pub until: i64,
}

pub enum Tag {
    About,
    Devices,
    SignOut(String),
    Pair,
    Name,
}

wire! {
    Me = "Person" { role "role": Role }
    Info = "HubInfoOutput" { version "version": String, admin "admin": Option<bool>, me "me": Option<Me>, without "leftOut": Vec<String> }
    Key = "AgentKeyInfo" {
        id "keyId": String,
        name "name": String,
        person "person": Option<PersonRef>,
        created "createdAt": Time,
        used "lastUsedAt": Option<Time>,
        revoked "revokedAt": Option<Time>,
    }
    List = "PeopleListOutput" { me "me": Option<String>, devices "devices": Vec<Key>, here "thisDevice": Option<String> }
    Made = "PairCodeCreateOutput" { code "code": String, hub "hubUrl": String, link "link": String, until "expiresAt": Time }
}
names! {
    Role = "HubRole" { Owner "owner", Admin "admin" }
}

#[derive(Default)]
pub struct Area {
    shown: bool,
    about: Reading,
    devices: Reading,
}

impl Area {
    fn read_about(&mut self, desk: &mut dyn Desk<Self>) {
        if self.about.want() {
            desk.call("hub_info", "{}", CALL_TIMEOUT, Tag::About);
        }
    }
    fn read_devices(&mut self, desk: &mut dyn Desk<Self>) {
        if self.devices.want() {
            desk.call("people_list", "{}", CALL_TIMEOUT, Tag::Devices);
        }
    }
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        match ask {
            Ask::Devices => {
                self.shown = true;
                self.read_devices(desk);
            }
            Ask::SignOut(key) => {
                let input = Obj::new().str("keyId", &key).end();
                desk.call("device_revoke", &input, CALL_TIMEOUT, Tag::SignOut(key));
            }
            Ask::Pair => {
                // The workspace puts it in the link, unless only this computer reaches it there.
                let hub = desk.address().to_owned();
                let hub = (!hub.is_empty()).then_some(hub);
                let input = Obj::new().maybe(hub, |o, hub| o.str("hubUrl", &hub)).end();
                desk.call("pair_code_create", &input, CALL_TIMEOUT, Tag::Pair);
            }
            Ask::Name(name) => {
                let input = Obj::new().str("name", &name).end();
                desk.call("person_name_set", &input, CALL_TIMEOUT, Tag::Name);
            }
            Ask::Presence { input, bot } => {
                let bot = bot.map(|b| {
                    let it = Obj::new().str("machineId", &b.machine);
                    it.str("projectId", &b.project).end()
                });
                let frame = Obj::new()
                    .str("t", "presence")
                    .str("id", "presence")
                    .bool("focused", true)
                    .bool("input", input)
                    .maybe(bot, |o, bot| o.raw("project", &bot));
                desk.send(&frame.end());
            }
        }
    }

    fn answer(&mut self, desk: &mut dyn Desk<Self>, tag: Tag, got: Result<Json<'_>, CallError>) {
        match tag {
            Tag::About => {
                if let Some(info) = got.ok().and_then(Info::wire) {
                    desk.say(Heard::About(about(info)));
                }
                if self.about.came() {
                    desk.call("hub_info", "{}", CALL_TIMEOUT, Tag::About);
                }
            }
            Tag::Devices => {
                desk.say(Heard::Devices(read(got, List::wire).map(yours)));
                if self.devices.came() {
                    desk.call("people_list", "{}", CALL_TIMEOUT, Tag::Devices);
                }
            }
            Tag::SignOut(key) => {
                let why = got.err().map(trouble);
                if why.is_none() {
                    self.read_devices(desk);
                }
                desk.say(Heard::SignedOut(key, why));
            }
            Tag::Pair => desk.say(Heard::Code(read(got, Made::wire).map(|m| Code {
                code: m.code,
                hub: m.hub,
                link: m.link,
                until: m.until.0,
            }))),
            Tag::Name => desk.say(Heard::Named(got.err().map(trouble))),
        }
    }

    fn event(&mut self, desk: &mut dyn Desk<Self>, kind: &str, _: Json<'_>) {
        if kind == "people.changed" {
            self.read_about(desk);
        }
        if self.shown && matches!(kind, "people.changed" | "key.paired") {
            self.read_devices(desk);
        }
    }

    fn connected(&mut self, desk: &mut dyn Desk<Self>, _: bool) {
        // Nothing of the link before is still on its way.
        (self.about, self.devices) = Default::default();
        self.read_about(desk);
        if self.shown {
            self.read_devices(desk);
        }
    }
}

/// An owner or an admin whose device may do as much. A workspace from before people says only what the device may.
fn about(info: Info) -> About {
    let may = info.me.is_none_or(|me| me.role == Role::Owner || me.role == Role::Admin);
    About {
        version: info.version,
        admin: may && info.admin != Some(false),
        without: info.without,
    }
}

fn yours(list: List) -> Vec<Device> {
    let List { me, devices, here } = list;
    let mine = |k: &Key| me.is_some() && k.person.as_ref().map(|p| &p.id) == me.as_ref();
    let kept = devices.into_iter().filter(|k| mine(k) && k.revoked.is_none());
    kept.map(|k| Device {
        here: here.as_ref().map(|here| *here == k.id),
        key: k.id,
        name: k.name,
        paired: k.created.0,
        used: k.used.map(|t| t.0),
    })
    .collect()
}

/// The answer, or in the workspace's own words why there is none.
fn read<T>(
    got: Result<Json<'_>, CallError>,
    wire: impl Fn(Json<'_>) -> Option<T>,
) -> Result<T, Trouble> {
    let odd = || Trouble {
        message: "The workspace's answer couldn't be read.".into(),
        fix: Some("Update fleetd on this computer or on the workspace.".into()),
        ..Trouble::default()
    };
    got.map_err(trouble).and_then(|json| wire(json).ok_or_else(odd))
}

fn trouble(e: CallError) -> Trouble {
    Trouble {
        code: e.code,
        message: e.message,
        fix: e.fix,
    }
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &[
    "hub_info",
    "people_list",
    "device_revoke",
    "pair_code_create",
    "person_name_set",
];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    vec![Info::shape(), List::shape(), Made::shape()]
}

#[cfg(test)]
mod tests {
    use super::super::trial::Trial;
    use super::*;

    const PEOPLE: &str = r#"{"me":"p1","thisDevice":"k1","people":[],"invites":[],"devices":[
        {"keyId":"k1","name":"Laptop","person":{"personId":"p1","name":"Ada"},"createdAt":"2026-11-01T09:00:00Z","lastUsedAt":"2026-12-01T09:00:00Z"},
        {"keyId":"k2","name":"Phone","person":{"personId":"p1","name":"Ada"},"createdAt":"2026-11-02T09:00:00Z"},
        {"keyId":"k3","name":"Old","person":{"personId":"p1","name":"Ada"},"createdAt":"2026-11-02T09:00:00Z","revokedAt":"2026-11-03T09:00:00Z"},
        {"keyId":"k4","name":"Theirs","person":{"personId":"p2","name":"Bo"},"createdAt":"2026-11-02T09:00:00Z"}]}"#;

    #[test]
    fn a_persons_devices_are_theirs_alone_and_read_again_when_they_change() {
        let mut t = Trial::<Area>::default();
        t.event(r#"{"type":"key.paired"}"#);
        assert!(t.table.calls.is_empty(), "nothing is read that isn't shown");
        t.ask(Ask::Devices);
        t.answer("people_list", PEOPLE);
        let Some(Heard::Devices(Ok(all))) = t.table.said.pop() else {
            panic!()
        };
        let names: Vec<_> = all.iter().map(|d| (d.name.as_str(), d.here)).collect();
        assert_eq!(names, [("Laptop", Some(true)), ("Phone", Some(false))]);
        t.event(r#"{"type":"key.paired"}"#);
        t.refuse("people_list", CallError::offline());
        assert!(matches!(&t.table.said[..], [Heard::Devices(Err(why))] if why.code == "offline"));
    }

    #[test]
    fn signing_one_out_reads_the_list_again_unless_it_failed() {
        let mut t = Trial::<Area>::default();
        t.ask(Ask::SignOut("k2".into()));
        let input = t.refuse("device_revoke", CallError::offline());
        assert_eq!(input, r#"{"keyId":"k2"}"#);
        assert!(t.table.calls.is_empty());
        t.ask(Ask::SignOut("k2".into()));
        t.answer("device_revoke", "{}");
        assert_eq!(t.table.said.pop(), Some(Heard::SignedOut("k2".into(), None)));
        t.answer("people_list", PEOPLE);
    }

    #[test]
    fn who_may_change_the_workspace() {
        let admin = |json: &str| about(Json::parse_str(json).and_then(Info::wire).unwrap()).admin;
        let me = |role: &str, more: &str| {
            admin(&format!(r#"{{"version":"1","leftOut":[],"me":{{"role":"{role}"}}{more}}}"#))
        };
        assert!(me("owner", "") && me("admin", r#","admin":true"#));
        assert!(!me("member", "") && !me("owner", r#","admin":false"#));
        assert!(admin(r#"{"version":"1"}"#) && !admin(r#"{"version":"1","admin":false}"#));
    }

    #[test]
    fn a_code_is_asked_for_at_the_address_the_app_uses() {
        let mut t = Trial::<Area>::default();
        t.ask(Ask::Pair);
        let made = r#"{"code":"AB12","hubUrl":"https://devbox.example","link":"fleetd://pair?x","expiresAt":"1970-01-01T00:00:01Z"}"#;
        let input = t.answer("pair_code_create", made);
        assert_eq!(input, r#"{"hubUrl":"https://devbox.example"}"#);
        assert!(matches!(&t.table.said[..], [Heard::Code(Ok(c))] if c.until == 1000));
    }

    #[test]
    fn presence_says_three_things() {
        let mut t = Trial::<Area>::default();
        let bot = BotId {
            machine: "devbox".into(),
            project: "a".into(),
        };
        t.ask(Ask::Presence {
            input: true,
            bot: Some(bot),
        });
        assert_eq!(
            t.table.sent,
            [r#"{"t":"presence","id":"presence","focused":true,"input":true,"project":{"machineId":"devbox","projectId":"a"}}"#]
        );
    }
}
