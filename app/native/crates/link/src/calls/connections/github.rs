//! A trip to GitHub in the browser, and back to a port of this app's own. For a workspace of a person's own it makes
//! the workspace's App from a manifest, installs it on the repositories they pick and signs them in to it, all in one
//! tab; for anyone it signs their own account in. GitHub's codes come here and go on to the workspace, which trades
//! them with what never reaches this computer: the App's keys and its client secret.

use std::time::{Duration, Instant};

use super::port::{Knock, NOT_HERE, Port};
use super::wires::{GitHub, GitHubApp};
use crate::cloud;
use crate::http::{escape, query};

/// Reading GitHub's pages, picking repositories, an organization's own sign-in.
const TRIP: Duration = Duration::from_secs(30 * 60);
/// A sign-in alone.
const SIGN_IN: Duration = Duration::from_secs(10 * 60);
const CALLBACK: &str = "/github/callback";

/// How a trip ended other than well: a word for the code, and one line for the person.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct End {
    pub code: &'static str,
    pub line: String,
}

fn end(code: &'static str, line: &str) -> End {
    let line = line.to_owned();
    End { code, line }
}

pub fn cancelled() -> End {
    end("cancelled", "GitHub was cancelled before it finished.")
}
pub fn late() -> End {
    end("timeout", "GitHub didn't finish in time.")
}
fn approval() -> End {
    end("approval", "An owner of the organization has to approve fleetd on GitHub first.")
}

/// Whether the workspace's words for a failed App say that GitHub has the name already.
pub fn refused(message: &str) -> End {
    let low = message.to_lowercase();
    let after = |word: &str| low.find(word).map(|at| &low[at..]);
    let named = after("name").or_else(|| after("slug"));
    let taken = ["taken", "already", "exists", "in use"];
    if named.is_some_and(|rest| taken.iter().any(|t| rest.contains(t))) {
        return end("taken", "GitHub already has an App with that name.");
    }
    end("failed", message)
}

pub struct Trip {
    port: Port,
    pub until: Instant,
    /// The person's account alone, not the workspace's App.
    pub account: bool,
    state: String,
    first: First,
    /// The sign-in fleetd opened itself, with a state and a verifier of its own; GitHub's after an install has neither.
    own: Option<(String, String)>,
    /// Where people sign in to the App, and its client id.
    at: Option<(String, String)>,
}

enum First {
    /// GitHub's form for a new App, posted at once.
    Page(String),
    Go(String),
    SignIn,
}

/// What a browser at the door is for.
pub enum Next {
    /// It was answered.
    Done,
    /// `github_app_create`, then `made`.
    Create(Knock, String),
    /// `github_connect` with this code and, for fleetd's own sign-in, its verifier; then `connected`. `asked`: owners
    /// of an organization have to approve the install.
    Connect {
        knock: Knock,
        code: String,
        verifier: Option<String>,
        asked: bool,
    },
    End(End),
}

impl Trip {
    /// To make the App: its form comes with `manifest`.
    pub fn create() -> Option<Self> {
        Self::new(First::SignIn, None, false)
    }

    /// For a workspace whose App is made: to its install page, or its sign-in when it is installed. `None`: this
    /// computer lets nothing listen.
    pub fn to(app: &GitHubApp, authorize: &str, account: bool) -> Option<Self> {
        let first = if account || !app.installations.is_empty() {
            First::SignIn
        } else {
            First::Go(format!("{}/installations/new", app.html_url))
        };
        Self::new(first, Some((authorize.into(), app.client_id.clone())), account)
    }

    fn new(first: First, at: Option<(String, String)>, account: bool) -> Option<Self> {
        Some(Trip {
            port: Port::open()?,
            until: Instant::now() + if account { SIGN_IN } else { TRIP },
            account,
            state: cloud::random::<16>()?,
            first,
            own: None,
            at,
        })
    }

    pub fn port(&self) -> &Port {
        &self.port
    }
    /// The page the browser opens first.
    pub fn url(&self) -> String {
        format!("{}/", self.port.base())
    }
    /// Where the manifest's form comes back to.
    pub fn redirect(&self) -> String {
        format!("{}/created", self.port.base())
    }
    pub fn callback(&self) -> String {
        format!("{}{CALLBACK}", self.port.base())
    }

    /// GitHub's form for the App, as the workspace made it.
    pub fn manifest(&mut self, post_to: &str, manifest: &str) {
        let to = cloud::html(&format!("{post_to}?state={}", escape(&self.state)));
        self.first = First::Page(format!(
            "<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>fleetd</title>\
             <style>:root{{color-scheme:light dark}}body{{margin:0;height:90vh;display:grid;place-items:center;font:13px/20px system-ui,sans-serif}}</style>\
             <form id=\"f\" method=\"post\" action=\"{to}\"><input type=\"hidden\" name=\"manifest\" value=\"{}\">\
             <p>Taking you to GitHub…</p><button>Continue to GitHub</button></form>\
             <script>document.getElementById(\"f\").submit()</script>",
            cloud::html(manifest)
        ));
    }

    pub fn knock(&mut self, knock: Knock) -> Next {
        match &*knock.path {
            "/" => match &self.first {
                First::Page(html) => knock.show(html),
                First::Go(url) => knock.go(&with_state(url, &self.state), None),
                First::SignIn => return self.sign_in(knock),
            },
            "/created" if !self.account => {
                if query(&knock.query, "state").as_deref() != Some(&*self.state) {
                    knock.say((
                        "400 Bad Request",
                        "This isn't fleetd's page",
                        "Go back to fleetd and press Connect GitHub again.",
                    ));
                    return Next::Done;
                }
                let code = query(&knock.query, "code").filter(|c| !c.is_empty());
                return match code {
                    Some(code) => Next::Create(knock, code),
                    None => not(knock, end("failed", "GitHub sent no App back.")),
                };
            }
            CALLBACK => return self.back(knock),
            _ => knock.say(NOT_HERE),
        }
        Next::Done
    }

    /// The App is made: on to the page that installs it.
    pub fn made(&mut self, knock: Knock, app: &GitHubApp, install: Option<&str>) {
        let origin = app.html_url.splitn(4, '/').take(3).collect::<Vec<_>>().join("/");
        self.at = Some((format!("{origin}/login/oauth/authorize"), app.client_id.clone()));
        let install = install.map_or_else(|| format!("{}/installations/new", app.html_url), Into::into);
        knock.go(&with_state(&install, &self.state), None);
        // A page opened again carries on from there.
        self.first = First::Go(install);
    }

    /// fleetd's own sign-in to the App: with PKCE, back to this port.
    fn sign_in(&mut self, knock: Knock) -> Next {
        let at = self.at.as_ref();
        let own = || Some((cloud::random::<16>()?, cloud::random::<32>()?));
        let (Some((authorize, client)), Some((state, verifier))) = (at, own()) else {
            return not(knock, end("failed", "GitHub didn't say who signed in."));
        };
        let url = format!(
            "{authorize}?client_id={}&redirect_uri={}&state={state}&code_challenge={}&code_challenge_method=S256",
            escape(client),
            escape(&self.callback()),
            cloud::challenge(&verifier)
        );
        self.own = Some((state, verifier));
        knock.go(&url, None);
        Next::Done
    }

    fn back(&mut self, knock: Knock) -> Next {
        let ask = |name: &str| query(&knock.query, name).filter(|v| !v.is_empty());
        if let Some(error) = ask("error") {
            let why = if error == "access_denied" {
                end("cancelled", "The sign-in was cancelled on GitHub.")
            } else {
                end("failed", &format!("GitHub answered {error}."))
            };
            return not(knock, why);
        }
        let (code, state) = (ask("code"), ask("state"));
        let asked = ask("setup_action").as_deref() == Some("request");
        let own = self.own.as_ref().filter(|o| state.as_ref() == Some(&o.0));
        let theirs = !self.account && state.as_ref() == Some(&self.state);
        match code {
            Some(code) if own.is_some() || theirs => Next::Connect {
                verifier: own.map(|o| o.1.clone()),
                knock,
                code,
                asked,
            },
            // A member of an organization asked its owners to install it: nothing more happens until one approves.
            None if asked => waits(knock),
            // An answer to a page of another trip: this one goes on.
            _ if self.account => {
                knock.say((
                    "400 Bad Request",
                    "This isn't fleetd's sign-in",
                    "Go back to fleetd and press Connect again.",
                ));
                Next::Done
            }
            // GitHub may not pass the install's state on, so the code isn't surely this trip's: fleetd's own sign-in,
            // once, which GitHub answers at once for who just allowed the App.
            _ if self.own.is_none() => self.sign_in(knock),
            _ => not(knock, end("failed", "GitHub's sign-in didn't come back.")),
        }
    }
}

/// The workspace has the person's account, or said why not: how the trip ends, `None` when it went well.
pub fn connected(knock: Knock, asked: bool, why: Option<&str>) -> Option<End> {
    let next = match why {
        Some(why) => not(knock, end("failed", why)),
        None if asked => waits(knock),
        None => {
            let line = "You can close this tab and go back to fleetd.";
            knock.say(("200 OK", "GitHub is connected", line));
            Next::Done
        }
    };
    match next {
        Next::End(end) => Some(end),
        _ => None,
    }
}

/// Ends it, in the browser too.
pub fn not(knock: Knock, why: End) -> Next {
    let line = format!("{} Go back to fleetd to try again.", why.line);
    knock.say(("200 OK", "Not connected", &line));
    Next::End(why)
}

fn waits(knock: Knock) -> Next {
    let why = approval();
    let line = format!("{} Once they have, connect GitHub again in fleetd.", why.line);
    knock.say(("200 OK", "Waiting for approval", &line));
    Next::End(why)
}

fn with_state(url: &str, state: &str) -> String {
    let and = if url.contains('?') { '&' } else { '?' };
    format!("{url}{and}state={}", escape(state))
}

/// Whether there is nowhere to go: the App is made and installed, and the person signed in to it.
pub fn there(got: &GitHub) -> bool {
    let app = got.app.as_ref().is_some_and(|a| !a.installations.is_empty());
    app && got.me.as_ref().is_some_and(|m| m.lapsed != Some(true))
}
