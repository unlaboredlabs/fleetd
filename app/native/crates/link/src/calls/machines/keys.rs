//! What lets someone in: a provider's key, the code that ends a sign-in on a machine, and the lines and codes a new
//! machine joins with. A typed one goes from its field into the call; one the workspace made is a [`Once`], shown while
//! its page is open. Neither is in a change ([`super::Act`]), in what is kept, or in a log.

use crate::json::{Json, Obj, quote};
use crate::seal::{self, Refused, Secret};
use crate::wire::{Shape, Time, Wire};
use crate::{names, wire};

use super::super::admin::Once;
use super::super::admin::openable;
use super::By;

names! {
    /// How a Mac's code stands.
    CodeState = "MacCodeState" { Open "open", Expired "expired", Used "used", Revoked "revoked", Closed "closed" }
}

wire! {
    /// The command that joins a machine, good for one.
    Line = "MachineJoinOutput" {
        line "line": Once,
        until "expiresAt": Time,
        machine "machineId": Option<String>,
        /// Where the machine reaches the workspace.
        address "hubUrl": String,
        commits_as "gitIdentity": Option<String>,
    }
    /// Six digits a Mac joins with.
    Code = "MacCodeCreateOutput" {
        code "code": Once,
        until "expiresAt": Time,
        machine "machineId": String,
        address "hubUrl": Option<String>,
        next "next": Option<String>,
    }
    CodeIs = "MacCodeStatusOutput" { state "state": Option<CodeState> }
    ByClaude = "MachineClaudeLoginOutput" { url "loginUrl": Option<Once>, message "message": String, done "loggedIn": bool }
    ByGoogle = "MachineAntigravityLoginOutput" { url "loginUrl": Option<Once>, message "message": String, plan "signedIn": Option<String> }
}

/// A sign-in on a machine, where it stands.
#[derive(Clone, Debug, PartialEq)]
pub struct SignIn {
    pub machine: String,
    pub by: By,
    /// Where to sign in, for the browser.
    pub url: Option<Once>,
    pub message: String,
    /// It is signed in; Google's says on which plan.
    pub done: Option<String>,
}

pub(super) fn sign_in(machine: &str, by: By, j: Json<'_>) -> Option<SignIn> {
    let (url, message, done) = match by {
        By::Claude => {
            let it = ByClaude::wire(j)?;
            (it.url, it.message, it.done.then(String::new))
        }
        By::Google => {
            let it = ByGoogle::wire(j)?;
            (it.url, it.message, it.plan)
        }
    };
    Some(SignIn {
        machine: machine.into(),
        by,
        url: url.filter(|url| openable(&url.0)),
        message,
        done,
    })
}

/// What the machine is sent to end its sign-in, or to start one.
pub(super) fn signing(machine: &str, code: Option<&Secret>) -> String {
    let o = Obj::new().str("machineId", machine);
    o.maybe(code, |o, code| o.str("code", code.words().trim())).end()
}

/// What the workspace is sent: the provider's key sealed to `to`, its own.
pub(super) fn connecting(to: &str, provider: &str, key: &Secret) -> Result<String, Refused> {
    let words = key.words().trim();
    if words.is_empty() {
        return Err(Refused {
            message: "Paste the provider's key.",
            fix: "",
        });
    }
    // Room for the longest it can get, so it never moves and leaves a copy behind.
    let mut json = String::with_capacity(words.len() * 6 + 16);
    json.push_str("{\"key\":");
    quote(&mut json, words);
    json.push('}');
    let sealed = seal::seal(to, &Secret::from(json))?;
    let o = Obj::new().str("provider", provider);
    Ok(o.str("sealed", &sealed).end())
}

pub(super) fn shapes() -> Vec<Shape> {
    vec![
        Line::shape(),
        Code::shape(),
        CodeIs::shape(),
        ByClaude::shape(),
        ByGoogle::shape(),
    ]
}
