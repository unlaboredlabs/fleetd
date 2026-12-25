//! Approvals, asks, sealed secrets and sign-ins: what a message carries, what the person does with it, what comes back.
//!
//! A message's `item` becomes one [`Item`], read once: what it is about never changes, and how it stands is the hub's
//! request, which a [`Heard`] brings anew each time it changes. [`Approvals`] makes the calls.

pub mod call;
mod calls;
pub mod google;
pub mod hidden;
mod item;
pub mod login;
mod picker;
pub mod proposal;
#[cfg(test)]
mod tests;
pub mod value;
pub mod words;
pub mod zone;

pub use calls::{Approvals, Calls, Done};
pub use item::{
    About, Action, By, Checker, Class, Command, Field, FileTool, Item, Now, Purchase, Request, Run,
    SignInField, Sink, State, Tool, shapes,
};
pub use picker::{Found, Picker};

use crate::seal::Secret;
pub use crate::shapes::ImportItem;
use login::Login;

/// What the person did with a card. A secret in it is wiped once it is sealed, or once it can't be.
#[derive(Debug)]
pub enum Act {
    Answer {
        request: String,
        yes: bool,
        /// The exact command it says yes to, for one that has a `confirmation`.
        confirmation: Option<String>,
    },
    /// `seal_to`: the workspace's own key when the request names one, else its machine's.
    Give {
        request: String,
        seal_to: String,
        value: Secret,
    },
    SignIn {
        request: String,
        seal_to: String,
        login: Login,
        save: bool,
    },
    /// Nothing is given, for good: who asked hears it.
    End { request: String },
    /// Brings these of a lead's import, `(where it is in 1Password, its title)`, into the vault.
    Import {
        request: String,
        items: Vec<(String, String)>,
    },
    /// Brings none of them.
    Dismiss { request: String },
    /// Looks in the person's 1Password for a login of `site`.
    Search { request: String, site: String },
    /// First a service account token, sealed to every machine agents run on (`(id, key)`).
    Connect {
        request: String,
        site: String,
        token: Secret,
        machines: Vec<(String, String)>,
    },
    /// Fills in the login found at `item`. `code`: the sign-in asks for a one-time code too.
    Pick {
        request: String,
        item: String,
        code: bool,
        seal_to: String,
    },
}

/// What came back.
#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    /// Another workspace: request ids start over, and what was typed goes.
    Cleared,
    /// The requests the hub holds, its newest hundred, as they were when read number `read` went out.
    Requests {
        read: u64,
        all: Vec<Request>,
    },
    /// The hub took an answer. Only a read numbered above `after` knows more.
    Took {
        request: String,
        after: u64,
        now: Now,
    },
    /// It didn't, or nobody knows: the error's code, the hub's or the link's. `why`: an import's, in words.
    Failed {
        request: String,
        code: String,
        why: Option<String>,
    },
    /// An import ended, here or elsewhere: its message says so, no request does.
    Ended {
        request: String,
        now: Now,
    },
    Picker {
        request: String,
        now: Picker,
    },
}
