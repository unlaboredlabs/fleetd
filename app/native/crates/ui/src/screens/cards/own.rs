//! What the person did on a card and typed for it, until the hub knows.

use std::collections::BTreeSet;
use std::time::Instant;

use link::calls::approvals::words::Tried;
use link::calls::approvals::{Now, Picker};
use rune::TextEdit;

/// One card's own state.
pub struct Own {
    /// The answer on its way: nothing else goes until it lands.
    pub acting: Option<Tried>,
    /// What didn't go through, and the error's code.
    pub failed: Option<(Tried, String)>,
    /// Why, where the workspace itself says it.
    pub why: Option<String>,
    /// It asked once more, about this: a command's confirmation, or nothing for what has none.
    pub confirming: Option<String>,
    /// When it did. A second click of a double click lands where "Yes" now is.
    pub asked: Option<Instant>,
    /// The answer the hub took, and the read it is newer than.
    pub sent: Option<Now>,
    pub after: u64,
    /// An answered one, folded: the card is out.
    pub opened: bool,
    /// What the card's toggle opens.
    pub more: bool,
    pub secret: TextEdit,
    pub username: TextEdit,
    pub password: TextEdit,
    pub otp: TextEdit,
    /// The login goes in the vault too.
    pub keep: bool,
    /// What failed came from the form behind "Other ways": the card's own fields hold nothing to send again.
    pub from_form: bool,
    /// The items of an import that are to stay where they are.
    pub unticked: BTreeSet<String>,
}

impl Default for Own {
    fn default() -> Self {
        Self {
            acting: None,
            failed: None,
            why: None,
            confirming: None,
            asked: None,
            sent: None,
            after: 0,
            opened: false,
            more: false,
            secret: hidden(),
            username: plain(),
            password: hidden(),
            otp: plain(),
            keep: true,
            from_form: false,
            unticked: BTreeSet::new(),
        }
    }
}

/// Typed for the vault or a site: hidden, never copied, wiped as it goes.
fn hidden() -> TextEdit {
    TextEdit::new("").secure()
}

/// The same, but it shows.
fn plain() -> TextEdit {
    hidden().revealed(true)
}

impl Own {
    /// Answered, here or elsewhere: what was typed for it goes, and so does what didn't go through.
    pub fn over(&mut self) {
        self.failed = None;
        self.confirming = None;
        self.clear();
    }

    pub fn clear(&mut self) {
        self.secret = hidden();
        self.username = plain();
        self.password = hidden();
        self.otp = plain();
    }
}

/// The form behind a sign-in's "Other ways": the login's authenticator secret, and 1Password.
pub struct Form {
    /// The sign-in it is for; none while it is closed.
    pub request: Option<String>,
    pub username: TextEdit,
    pub password: TextEdit,
    pub otp: TextEdit,
    pub totp: TextEdit,
    pub shown: bool,
    pub keep: bool,
    pub picker: Option<Picker>,
    pub token: TextEdit,
    /// The code for a login 1Password gave.
    pub code: TextEdit,
}

impl Default for Form {
    fn default() -> Self {
        Self {
            request: None,
            username: plain(),
            password: hidden(),
            otp: plain(),
            totp: hidden(),
            shown: false,
            keep: true,
            picker: None,
            token: hidden(),
            code: plain(),
        }
    }
}

impl Form {
    pub fn is_for(&self, request: &str) -> bool {
        self.request.as_deref() == Some(request)
    }

    pub fn open(request: &str) -> Self {
        Self {
            request: Some(request.into()),
            ..Self::default()
        }
    }

    /// Its sign-in is answered: it closes, and what was typed goes.
    pub fn over(&mut self, request: &str) {
        if self.is_for(request) {
            *self = Self::default();
        }
    }

    /// Where 1Password is, for a picker still open. True: the login is being filled in.
    pub fn heard(&mut self, request: &str, now: Picker) -> bool {
        if !self.is_for(request) || self.picker.is_none() {
            return false;
        }
        let fills = now == Picker::Filling;
        self.picker = Some(now);
        fills
    }

    /// A login 1Password gave didn't fill this form.
    pub fn failed(&mut self, request: &str) {
        if self.is_for(request) && self.picker == Some(Picker::Filling) {
            self.picker = Some(Picker::Failed(
                "The login was imported but couldn’t fill this form. Try another login or enter it by hand.",
            ));
        }
    }
}
