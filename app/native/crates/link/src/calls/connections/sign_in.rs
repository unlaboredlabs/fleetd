//! One sign-in as the person follows it, and what the workspace's servers say of it: that it holds, why it doesn't, or
//! nothing yet.

use super::wires::{Known, Oauth, Place, Server};
use super::Servers;
use crate::model::Trouble;

/// What is signed in to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Of {
    Server(Place),
    /// The account of this server again; none adds one.
    Google(Option<String>),
}

impl Of {
    pub fn name(&self) -> &str {
        match self {
            Of::Server(place) => &place.name,
            Of::Google(server) => server.as_deref().unwrap_or("google"),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Signing {
    pub of: Of,
    pub step: Step,
    pub why: Option<Trouble>,
    /// The service sends people back to an https address only, and the workspace has none.
    pub https: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    /// The Composio key is asked for, or is being tried.
    Key,
    Saving,
    /// It can begin, or begin again.
    Ready,
    Starting,
    /// The service lets no app sign up by itself: the person's own OAuth app, which has to allow `redirect`. `known`:
    /// the workspace has one, and only the address changed.
    Client {
        redirect: String,
        issuer: String,
        known: Option<Known>,
    },
    /// Its page is open in the browser.
    Waiting { host: String },
    Testing,
    Done,
}

pub struct Follow {
    pub turn: u64,
    pub now: Signing,
    /// Where the browser ends, at this app.
    pub to: Option<String>,
    pub url: String,
    /// The step that asked for the person's own app, and the key its secret is sealed to.
    pub client: Option<(Step, String)>,
    me: String,
    /// The server it signs in, where that stood, and when each account signed in last.
    server: String,
    mark: Mark,
    before: Vec<(String, Option<String>)>,
}

#[derive(Default)]
struct Mark {
    signed_in: Option<String>,
    problem: Option<String>,
    /// The workspace was seen waiting for the browser.
    seen: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Waiting,
    Connected,
    Failed(String),
}

const NOT: &str = "The sign-in didn't finish. Try again.";

/// `accounts.google.com` of an address.
pub fn host_of(url: &str) -> String {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let host = rest.split(['/', '?', '#']).next().unwrap_or(rest);
    host.rsplit('@').next().unwrap_or(host).into()
}

/// The server that signs in under this name: a bot's own is the team's from its sign-in on.
fn oauth<'a>(servers: &'a Servers, name: &str) -> Option<&'a Oauth> {
    let mut all = servers.own.iter().chain(&servers.team);
    all.find(|s| s.name == name && s.oauth.is_some())?.oauth.as_ref()
}

fn googles(servers: &Servers) -> impl Iterator<Item = &Server> {
    servers.team.iter().filter(|s| s.provider.is_some())
}

impl Follow {
    pub fn new(turn: u64, of: Of, me: String) -> Self {
        Follow {
            turn,
            server: of.name().into(),
            now: Signing {
                of,
                step: Step::Starting,
                why: None,
                https: false,
            },
            to: None,
            url: String::new(),
            client: None,
            me,
            mark: Mark::default(),
            before: Vec::new(),
        }
    }

    /// The page is known, and from here on the servers say when it is over. `server`: which one the workspace signs in,
    /// where only it knows.
    pub fn wait(&mut self, url: String, server: Option<String>, servers: &Servers) {
        self.url = url;
        if let Some(server) = server {
            self.server = server;
        }
        let was = oauth(servers, &self.server);
        self.mark = Mark {
            signed_in: was.and_then(|o| o.signed_in.clone()),
            problem: was.and_then(|o| o.problem.clone()),
            seen: false,
        };
        let at = |s: &Server| (s.name.clone(), signed_in(s));
        self.before = googles(servers).map(at).collect();
        self.now.https = false;
    }

    /// Whose page the person finishes on.
    pub fn host(&self, servers: &Servers) -> String {
        let issuer = oauth(servers, &self.server).map(|o| &*o.issuer);
        host_of(issuer.filter(|i| !i.is_empty()).unwrap_or(&self.url))
    }

    /// `None`: it doesn't wait.
    pub fn outcome(&mut self, servers: &Servers) -> Option<Outcome> {
        if !matches!(self.now.step, Step::Waiting { .. }) {
            return None;
        }
        let row = oauth(servers, &self.server);
        let own = self.own(row);
        if matches!(self.now.of, Of::Server(_)) || own == Outcome::Connected {
            return Some(own);
        }
        if row.is_some_and(|o| o.signing == Some(true)) {
            return Some(own);
        }
        // An address that was connected already signs that one in again instead, and the server this was for is gone or
        // as it was. Someone else's sign-in meanwhile says nothing of this one.
        let still = row.is_none_or(|o| o.signed_in.is_none() || o.problem.is_some());
        if matches!(own, Outcome::Failed(_)) && row.is_some() && still {
            return Some(own);
        }
        let joined = googles(servers).any(|s| {
            let was = self.before.iter().find(|b| b.0 == s.name);
            s.name != self.server
                && s.by.as_deref() == Some(&*self.me)
                && s.signed_in()
                && signed_in(s) != was.and_then(|b| b.1.clone())
        });
        if joined {
            return Some(Outcome::Connected);
        }
        if row.is_none() && self.mark.seen {
            return Some(Outcome::Failed(NOT.into()));
        }
        Some(match own {
            // The account it was to replace is as it was.
            Outcome::Failed(why) => {
                let account = row.filter(|o| o.status == "connected");
                let account = account.and_then(|o| o.account.as_ref());
                let still = account.map(|a| format!("{why} {a} is still connected."));
                Outcome::Failed(still.unwrap_or(why))
            }
            own => own,
        })
    }

    fn own(&mut self, row: Option<&Oauth>) -> Outcome {
        let Some(row) = row else {
            return Outcome::Waiting;
        };
        if row.signing == Some(true) {
            self.mark.seen = true;
            return Outcome::Waiting;
        }
        let again = row.signed_in != self.mark.signed_in;
        if !(self.mark.seen || again || row.problem != self.mark.problem) {
            return Outcome::Waiting;
        }
        // Connected as before: the one that was to replace it came to nothing.
        if row.status == "connected" && row.problem.is_none() && again {
            return Outcome::Connected;
        }
        Outcome::Failed(row.problem.clone().unwrap_or_else(|| NOT.into()))
    }
}

fn signed_in(s: &Server) -> Option<String> {
    s.oauth.as_ref()?.signed_in.clone()
}
