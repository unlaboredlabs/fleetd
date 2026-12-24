//! The agent connector of a fleetd cloud workspace: outside apps and agents (Claude, ChatGPT, a script) that may write
//! to the bots a person picked. It is asked of the workspace's own address, not over the link. A key and a webhook's
//! secret come once, in the answer that made them, and are kept nowhere.

use std::fmt;

use super::wires::BotRef;
use crate::json::{Json, Obj};
use crate::model::{BotId, Trouble};
use crate::pair::trouble;
use crate::wire::{Time, Wire};
use crate::{names, wire};

const PATH: &str = "/accounts/v1/connections";

#[derive(Clone, Debug, PartialEq)]
pub enum Ask {
    Make {
        name: String,
        send: bool,
        bots: Option<Vec<BotId>>,
    },
    Access {
        id: String,
        send: bool,
    },
    /// None: every bot, new ones too.
    Bots {
        id: String,
        bots: Option<Vec<BotId>>,
    },
    Disconnect(String),
    /// None: it is told nothing any more.
    Webhook {
        id: String,
        url: Option<String>,
    },
    Test(String),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Did {
    /// The key, and the words to hand an agent with the key in them.
    Made {
        agent: Agent,
        key: Once,
        prompt: Once,
    },
    Changed(Agent),
    Disconnected,
    /// The secret its events are signed with, when the address is new.
    Webhook(Agent, Option<Once>),
    Tested {
        ok: bool,
        said: Option<String>,
    },
}

/// Words shown once, on purpose: they are in no log and no crash record.
#[derive(Clone, PartialEq, Eq)]
pub struct Once(String);

impl Once {
    pub fn new(words: String) -> Self {
        Once(words)
    }
    pub fn words(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Once {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Once(…)")
    }
}

impl Drop for Once {
    fn drop(&mut self) {
        let mut words = std::mem::take(&mut self.0).into_bytes();
        crate::seal::wipe(&mut words);
    }
}

wire! {
    /// No definition of the hub's: fleetd cloud answers these.
    Agents = "" { address "address": String, manage "canManage": bool, all "connections": Vec<Agent> }
    Agent = "" {
        id "id": String,
        /// The app it signed in from, or the key's name.
        name "name": String,
        via "via": String,
        access "access": Access,
        bots "bots": Option<Vec<BotRef>>,
        created "createdAt": Time,
        used "lastUsedAt": Option<Time>,
        webhook "webhook": Option<Webhook>,
    }
    Webhook = "" { url "url": String, stopped "stopped": Option<String>, error "lastError": Option<String> }
}
names! {
    Access = "" { Send "send", Read "read" }
}

/// The path and the body; no body reads.
pub fn list() -> (String, Option<String>) {
    (PATH.into(), None)
}

pub fn request(ask: &Ask) -> Option<(String, String)> {
    let access = |send: &bool| if *send { "send" } else { "read" };
    let bots = |bots: &Option<Vec<BotId>>| bots.as_ref().map_or("null".into(), |b| super::bots(b));
    let at = |id: &str, more: &str| {
        let plain = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
        let good = (1..=64).contains(&id.len()) && id.chars().all(plain);
        good.then(|| format!("{PATH}/{id}{more}"))
    };
    Some(match ask {
        Ask::Make { name, send, bots: b } => {
            let body = Obj::new().str("name", name).str("access", access(send));
            (PATH.into(), body.raw("bots", &bots(b)).end())
        }
        Ask::Access { id, send } => (at(id, "")?, Obj::new().str("access", access(send)).end()),
        Ask::Bots { id, bots: b } => (at(id, "")?, Obj::new().raw("bots", &bots(b)).end()),
        Ask::Disconnect(id) => (at(id, "/disconnect")?, "{}".into()),
        Ask::Webhook { id, url } => {
            let body = match url {
                Some(url) => Obj::new().str("url", url),
                None => Obj::new().raw("url", "null"),
            };
            (at(id, "/webhook")?, body.end())
        }
        Ask::Test(id) => (at(id, "/webhook/test")?, "{}".into()),
    })
}

pub fn odd() -> Trouble {
    trouble(
        "invalid",
        "The workspace answered with something this app can't read.",
        "Update the app.",
    )
}

pub fn read(body: &[u8]) -> Result<Agents, Trouble> {
    let list = Json::parse(body).and_then(Agents::wire);
    list.filter(|l| l.address.starts_with("https://")).ok_or_else(odd)
}

/// What the workspace answered to `ask`; an answer without what it should bring is no answer.
pub fn did(ask: &Ask, body: &[u8]) -> Result<Did, Trouble> {
    let it = Json::parse(body).ok_or_else(odd)?;
    let agent = || it.get("connection").and_then(Agent::wire);
    let once = |key: &str| {
        let words = it.get(key).and_then(Json::str)?;
        (!words.is_empty()).then(|| Once(words.into_owned()))
    };
    let did = || {
        Some(match ask {
            Ask::Make { .. } => Did::Made {
                agent: agent()?,
                key: once("key")?,
                prompt: once("prompt").unwrap_or(Once(String::new())),
            },
            Ask::Access { .. } | Ask::Bots { .. } => Did::Changed(agent()?),
            Ask::Disconnect(_) => Did::Disconnected,
            Ask::Webhook { .. } => Did::Webhook(agent()?, once("secret")),
            Ask::Test(_) => Did::Tested {
                ok: it.get("ok").and_then(Json::bool)?,
                said: it.get("message").and_then(Json::str).map(Into::into),
            },
        })
    };
    did().ok_or_else(odd)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ONE: &str = r#"{"id":"c1","name":"Claude","via":"oauth","access":"send","bots":null,"createdAt":"2026-12-01T10:00:00Z","lastUsedAt":null,"webhook":null}"#;

    #[test]
    fn asks_the_workspace_as_todays_app_does() {
        let bot = BotId {
            machine: "devbox".into(),
            project: "p1".into(),
        };
        let make = Ask::Make {
            name: "Nightly".into(),
            send: true,
            bots: Some(vec![bot]),
        };
        let (path, body) = request(&make).unwrap();
        assert_eq!(path, "/accounts/v1/connections");
        assert_eq!(
            body,
            r#"{"name":"Nightly","access":"send","bots":[{"machineId":"devbox","projectId":"p1"}]}"#
        );
        let every = Ask::Bots {
            id: "c1".into(),
            bots: None,
        };
        assert_eq!(request(&every).unwrap().1, r#"{"bots":null}"#);
        // An id that would name another path.
        assert!(request(&Ask::Test("../x".into())).is_none());
    }

    #[test]
    fn a_key_comes_once_and_is_never_printed() {
        let make = Ask::Make {
            name: "Nightly".into(),
            send: true,
            bots: None,
        };
        let body = format!(r#"{{"connection":{ONE},"key":"fk_made_up","prompt":"Use fk_made_up"}}"#);
        let got = did(&make, body.as_bytes()).unwrap();
        assert!(!format!("{got:?}").contains("fk_"));
        let Did::Made { key, .. } = got else { panic!() };
        assert_eq!(key.words(), "fk_made_up");
        assert!(did(&make, format!(r#"{{"connection":{ONE}}}"#).as_bytes()).is_err());
        let list = format!(r#"{{"address":"https://acme.fleetd.dev/mcp","canManage":true,"connections":[{ONE}]}}"#);
        assert_eq!(read(list.as_bytes()).unwrap().all[0].access, Access::Send);
        assert!(read(br#"{"address":"http://x","connections":[]}"#).is_err());
    }
}
