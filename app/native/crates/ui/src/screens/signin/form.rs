//! The connect form's state: what it shows and when it pairs by itself. No drawing here, so the decisions are tested.

use link::model::{PairStart, Trouble};
use link::{PROTOCOL, address};
use rune::TextEdit;

/// Where `fleetd init` puts a workspace unless told otherwise.
pub const LOCAL: &str = "http://127.0.0.1:4790";
pub const KEY_CREATE: &str = "fleetd workspace key create --human --name <device>";

/// One of this app's own, with the fix when there is one to name.
pub fn trouble(message: impl Into<String>, fix: impl Into<String>) -> Trouble {
    Trouble {
        message: message.into(),
        fix: Some(fix.into()).filter(|fix: &String| !fix.is_empty()),
        ..Trouble::default()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Field {
    Address,
    Code,
    Key,
}

impl Field {
    /// The key its text field has in the window.
    pub fn key(self) -> &'static str {
        match self {
            Self::Address => "signin.address",
            Self::Code => "signin.code",
            Self::Key => "signin.key",
        }
    }
}

#[derive(Default)]
pub struct Form {
    pub address: TextEdit,
    pub code: TextEdit,
    pub key: TextEdit,
    pub use_key: bool,
    pub busy: bool,
    /// A plain line above the fields: what was found. It stays while a code is tried, so the form doesn't jump.
    pub status: Option<String>,
    /// First run with no workspace on this computer: the welcome offers to set fleetd up here.
    pub setup_here: bool,
    pub error: Option<Trouble>,
    /// Why there is no key, when the link knows (a saved key it couldn't read).
    pub notice: Option<String>,
    /// No key saved yet: the only time app-pair.json may pair by itself.
    pub first_run: bool,
    /// The person typed the address: nothing found later replaces it.
    typed: bool,
    /// The address came from a pairing link, which any web page can open.
    by_link: bool,
    /// app-pair.json was already tried: a used code is never sent again when the window comes back to the front.
    tried: bool,
    /// The keyring stayed locked before that code was used: Connect tries it again, with nothing to type.
    unspent: bool,
}

/// How a form opens.
pub enum Open {
    FirstRun {
        note: Option<String>,
    },
    /// The workspace refused the key it had, in its words.
    Refused {
        address: String,
        message: String,
    },
    /// The key is there and couldn't be read: the form is only the second way out.
    Unread {
        address: String,
    },
}

impl Form {
    pub fn open(how: Open) -> Self {
        match how {
            Open::FirstRun { note } => Self {
                notice: note,
                first_run: true,
                ..Self::blank()
            },
            Open::Refused { address, message } => Self {
                address: TextEdit::new(address),
                error: Some(trouble(
                    message,
                    "Pair again with a code from `fleetd pair` on the workspace, or use another key.",
                )),
                ..Self::blank()
            },
            Open::Unread { address } => Self {
                address: TextEdit::new(address),
                ..Self::blank()
            },
        }
    }

    fn blank() -> Self {
        Self {
            key: TextEdit::new("").secure(),
            ..Self::default()
        }
    }

    /// A pairing link only fills the form; nothing pairs until the person presses Connect.
    pub fn linked(&mut self, address: &str, code: &str) {
        *self = Self {
            address: TextEdit::new(address),
            code: TextEdit::new(format_code(code)),
            status: Some("Check this is your workspace, then connect.".into()),
            first_run: self.first_run,
            by_link: true,
            tried: self.tried,
            ..Self::blank()
        };
    }

    /// What was found on this computer. True: pair now with the code `fleetd init` left, with no typing.
    pub fn found(&mut self, start: PairStart) -> bool {
        // A link or something typed already says what to do.
        if !self.code.text.is_empty() || self.busy || self.use_key || self.by_link {
            return false;
        }
        let left = start.app_pair;
        if let Some(left) = left.as_ref().filter(|left| !left.expired)
            && self.first_run
            && !self.tried
        {
            self.fill(&left.hub);
            self.tried = true;
            return true;
        }
        if self.error.is_none() {
            self.error = start.problem;
        }
        if let Some(left) = left.as_ref().filter(|left| left.expired) {
            self.fill(&left.hub);
            self.status = Some(
                "The code `fleetd init` left on this computer has expired. Run `fleetd pair` on the workspace for a new one."
                    .into(),
            );
            return false;
        }
        let at = start.answers.as_ref().map(|a| a.hub.as_str());
        if self.first_run {
            self.setup_here = at.is_none();
            // With nothing here the form is for a workspace elsewhere, so it starts empty.
            self.fill(at.unwrap_or(""));
        } else {
            // A refused key's form: what was found says nothing about another address than the one in the field.
            let typed = address::typed(&self.address.text).map(|o| o.to_string());
            if typed.as_deref() != Ok(at.unwrap_or(LOCAL)) {
                return false;
            }
        }
        self.status = match start.answers {
            Some(found) if found.protocol != PROTOCOL => {
                self.error = Some(mismatch(found.protocol, &found.hub));
                None
            }
            Some(found) => Some(format!(
                "Found your workspace at {}. Enter the code from `fleetd pair` to connect.",
                found.hub
            )),
            None if self.first_run => None,
            None => Some(
                "No workspace answers on this computer. Enter your workspace's address and a code from `fleetd pair` run there, or set one up here with `fleetd init`."
                    .into(),
            ),
        };
        false
    }

    fn fill(&mut self, address: &str) {
        if !self.typed && self.address.text != address {
            self.address = TextEdit::new(address);
        }
    }

    pub fn edited(&mut self, field: Field) {
        self.unspent = false;
        match field {
            Field::Address => {
                self.typed = true;
                self.by_link = false;
            }
            Field::Code => {
                let (code, caret) = format_code_at(&self.code.text, self.code.focus);
                if code != self.code.text {
                    self.code.amend_text(code);
                    self.code.anchor = caret;
                    self.code.focus = caret;
                }
            }
            Field::Key => {}
        }
    }

    pub fn by_link(&self) -> bool {
        self.by_link
    }

    /// Connect sends the code `fleetd init` left rather than one from the form.
    pub fn unspent(&self) -> bool {
        self.unspent
    }

    pub fn toggle_key(&mut self) {
        self.unspent = false;
        self.use_key = !self.use_key;
        self.error = None;
        // A key is a long-lived secret: never sent to an address a link chose; the person types it.
        if self.use_key && self.by_link {
            self.address = TextEdit::new("");
            self.by_link = false;
            self.status = None;
        }
    }

    /// What it refuses before anything is sent, and the field to go back to.
    pub fn missing(&self) -> Option<(Field, Trouble)> {
        let empty = |edit: &TextEdit| edit.text.trim().is_empty();
        if empty(&self.address) {
            let fix = format!("For a workspace on this computer, that's {LOCAL}.");
            return Some((
                Field::Address,
                trouble("Enter your workspace's address.", fix),
            ));
        }
        if let Err(why) = address::typed(&self.address.text) {
            // The refusal that already says how to write one needs no second line.
            let fix = if why == address::TYPE_ONE {
                ""
            } else {
                address::TYPE_ONE
            };
            return Some((Field::Address, trouble(why, fix)));
        }
        if self.use_key && empty(&self.key) {
            let fix = format!("On the workspace, run `{KEY_CREATE}` and paste the key it prints.");
            return Some((Field::Key, trouble("Paste a key for this device.", fix)));
        }
        if !self.use_key && !self.unspent && empty(&self.code) {
            // Where a code comes from is the hint just under the form.
            return Some((Field::Code, trouble("Enter a pairing code.", "")));
        }
        None
    }

    /// The button says it is connecting; the lines around the fields stay as they were, so nothing moves.
    pub fn sending(&mut self) {
        self.busy = true;
        self.error = None;
    }

    pub fn failed(&mut self, failure: Trouble) {
        self.busy = false;
        // Only the code from app-pair.json is ever sent with the field empty.
        self.unspent = self.tried
            && !self.use_key
            && self.code.text.is_empty()
            && failure.code == "keyring";
        self.error = Some(failure);
    }

    /// The code is used and the key is saved: neither stays in the window.
    pub fn paired(&mut self, name: &str) {
        self.busy = false;
        self.error = None;
        self.code = TextEdit::new("");
        self.key.replace_text("");
        self.status = Some(format!("Paired with {name}. Connecting…"));
    }
}

/// A code as it is typed: upper case, a dash after every fourth character. The link still normalizes what is sent.
fn format_code(input: &str) -> String {
    let mut out = String::new();
    let typed = input.chars().filter(|c| !c.is_whitespace() && *c != '-');
    for (i, c) in typed.flat_map(char::to_uppercase).enumerate() {
        if i > 0 && i % 4 == 0 {
            out.push('-');
        }
        out.push(c);
    }
    out
}

/// The formatted code, and the caret after the same characters as before.
fn format_code_at(input: &str, caret: usize) -> (String, usize) {
    let code = format_code(input);
    let before = format_code(input.get(..caret).unwrap_or(input)).len();
    let caret = before.min(code.len());
    (code, caret)
}

/// A workspace this app can't talk to, with the side that needs updating.
pub fn mismatch(protocol: u32, address: &str) -> Trouble {
    if protocol < PROTOCOL {
        trouble(
            format!(
                "The workspace at {address} runs an older fleetd than this app, so they can't work together."
            ),
            "Update the workspace: run `fleetd update` on it, then connect again.",
        )
    } else {
        trouble(
            format!(
                "This app is older than the workspace at {address}, so they can't work together."
            ),
            "Update this app, then open it again.",
        )
    }
}

#[cfg(test)]
mod tests {
    use link::model::{Answers, AppPair};

    use super::*;

    const HERE: &str = "http://100.64.0.1:4790";

    fn fresh() -> PairStart {
        PairStart {
            app_pair: Some(AppPair {
                hub: HERE.into(),
                expired: false,
            }),
            answers: Some(Answers {
                hub: HERE.into(),
                protocol: PROTOCOL,
                ..Answers::default()
            }),
            ..PairStart::default()
        }
    }

    fn first_run() -> Form {
        Form::open(Open::FirstRun { note: None })
    }

    fn type_into(form: &mut Form, field: Field, text: &str) {
        let edit = match field {
            Field::Address => &mut form.address,
            Field::Code => &mut form.code,
            Field::Key => &mut form.key,
        };
        edit.replace_text(text);
        form.edited(field);
    }

    #[test]
    fn pairs_by_itself_only_from_a_fresh_code_on_a_first_run_and_only_once() {
        let mut form = first_run();
        assert!(form.found(fresh()));
        assert_eq!(form.address.text, HERE);
        assert!(form.code.text.is_empty());
        form.sending();
        form.failed(Trouble::default());
        assert!(!form.found(fresh()));

        let mut refused = Form::open(Open::Refused {
            address: LOCAL.into(),
            message: "Unknown agent key.".into(),
        });
        assert!(!refused.found(fresh()));

        let mut expired = first_run();
        let old = PairStart {
            app_pair: Some(AppPair {
                hub: HERE.into(),
                expired: true,
            }),
            ..fresh()
        };
        assert!(!expired.found(old));
        assert!(expired.status.is_some_and(|s| s.contains("expired")));

        let mut typing = first_run();
        type_into(&mut typing, Field::Code, "wx");
        assert!(!typing.found(fresh()));
    }

    #[test]
    fn a_link_never_pairs_by_itself_and_a_key_never_goes_to_its_address() {
        let mut form = first_run();
        form.linked("http://elsewhere.example.com", "WXYZ-6789");
        assert!(!form.found(fresh()));
        assert_eq!(form.address.text, "http://elsewhere.example.com");
        form.toggle_key();
        assert!(form.use_key && form.address.text.is_empty());

        let mut typed = first_run();
        type_into(&mut typed, Field::Address, "http://devbox:4790");
        typed.toggle_key();
        assert_eq!(typed.address.text, "http://devbox:4790");
    }

    #[test]
    fn what_is_found_later_never_replaces_a_typed_address() {
        let mut form = first_run();
        type_into(&mut form, Field::Address, "devbox:4790");
        form.found(PairStart {
            app_pair: None,
            ..fresh()
        });
        assert_eq!(form.address.text, "devbox:4790");
    }

    #[test]
    fn a_code_is_grouped_as_it_is_typed_and_the_caret_stays_with_its_character() {
        assert_eq!(format_code_at("abcd2", 5), ("ABCD-2".into(), 6));
        assert_eq!(format_code_at("abXcd-2345", 3), ("ABXC-D234-5".into(), 3));
        assert_eq!(format_code("abcd 2345 wxyz-6789"), "ABCD-2345-WXYZ-6789");
    }
}
