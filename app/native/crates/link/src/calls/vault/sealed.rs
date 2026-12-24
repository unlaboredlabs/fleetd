//! An item's values: typed here and sealed before they leave, or sealed to this app and opened here once the person
//! has shown that they are there. Every type in this file prints nothing of what it holds and wipes it when dropped.

use std::fmt;
use std::sync::OnceLock;

use crate::conn::CallError;
use crate::json::{Json, quote};
use crate::seal::{Refused, Secret, wipe};

/// The fields of an item as they were typed, by the hub's names for them.
#[derive(Clone, Debug, Default)]
pub struct Fields(Vec<(&'static str, Secret)>);

impl Fields {
    /// Copies the words; the caller still owns, and wipes, its own. Empty ones tell the hub to drop the field.
    pub fn put(&mut self, name: &'static str, words: &str) {
        self.0.retain(|(n, _)| *n != name);
        self.0.push((name, Secret::new(words)));
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn names(&self) -> impl Iterator<Item = &'static str> {
        self.0.iter().map(|(name, _)| *name)
    }

    /// The JSON the hub opens; none when a value can't be in it.
    pub(super) fn json(&self) -> Option<Secret> {
        let whole = |v: &Secret| !v.bytes().contains(&0);
        let all = self.0.iter().map(|(name, value)| (*name, value));
        self.0.iter().all(|(_, v)| whole(v)).then(|| object(all))
    }
}

/// `{"name":"value",…}`, with room from the start for the longest it can get: it never moves, so it leaves no copy.
pub(super) fn object<'a>(fields: impl Iterator<Item = (&'a str, &'a Secret)> + Clone) -> Secret {
    let long = fields.clone().map(|(k, v)| k.len() + v.bytes().len() * 6 + 6);
    let mut json = String::with_capacity(2 + long.sum::<usize>());
    json.push('{');
    for (i, (name, value)) in fields.enumerate() {
        json.push_str(if i == 0 { "" } else { "," });
        quote(&mut json, name);
        json.push(':');
        quote(&mut json, value.words());
    }
    json.push('}');
    Secret::from(json)
}

/// An item's opened values, by the hub's names for them.
#[derive(Clone)]
pub struct Values(Vec<(Box<str>, Secret)>);

impl Values {
    /// What an opened box holds: an object of strings, anything else in it left out.
    pub(super) fn read(opened: &Secret) -> Option<Self> {
        let all = Json::parse(opened.bytes())?.entries()?;
        let own = |(name, value): (&str, Json<'_>)| {
            // An escaped value is unescaped into a text of its own, which the secret takes over.
            Some((name.into(), Secret::from(value.str()?.into_owned())))
        };
        Some(Self(all.filter_map(own).collect()))
    }

    pub fn get(&self, name: &str) -> Option<&str> {
        let found = self.0.iter().find(|(n, _)| **n == *name)?;
        Some(found.1.words())
    }

    /// A value as the person knows it: a card's expiry is its month and its year's last two digits.
    pub fn shown(&self, field: &str) -> Option<Secret> {
        if field != "expiry" {
            return self.get(field).map(Secret::new);
        }
        let (month, year) = (self.get("month")?, self.get("year")?);
        let short = year.get(year.len().saturating_sub(2)..).unwrap_or(year);
        Some(Secret::from(format!("{month}/{short}")))
    }

    /// Of these fields and values, for a test or a picture; the app itself has them only from a sealed box.
    pub fn made_up(fields: &[(&str, &str)]) -> Self {
        let own = |(name, value): &(&str, &str)| ((*name).into(), Secret::new(value));
        Self(fields.iter().map(own).collect())
    }
}

impl fmt::Debug for Values {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Values(…)")
    }
}

impl PartialEq for Values {
    fn eq(&self, other: &Self) -> bool {
        let mut pairs = self.0.iter().zip(&other.0);
        self.0.len() == other.0.len()
            && pairs.all(|(a, b)| a.0 == b.0 && a.1.bytes() == b.1.bytes())
    }
}

/// One value on its way to the clipboard, which is told that it is a secret.
#[derive(Clone)]
pub struct Copied(pub(super) Secret);

impl Copied {
    /// For a test; the app itself has one only from a sealed box.
    pub fn made_up(words: &str) -> Self {
        Self(Secret::new(words))
    }

    pub fn words(&self) -> &str {
        self.0.words()
    }
}

impl fmt::Debug for Copied {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Copied(…)")
    }
}

impl PartialEq for Copied {
    fn eq(&self, other: &Self) -> bool {
        self.0.bytes() == other.0.bytes()
    }
}

/// Whether the person is there: Touch ID or the system's question.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Checked {
    Yes,
    /// They said no, or closed it.
    No,
    /// It couldn't be asked, so nothing is shown: what stands in the way, in words to show.
    Cant(&'static str),
}

/// Asks, and waits for the answer: on a thread of its own, never on the window's or the link's. The words say what
/// for: "show Amazon", "copy Amazon's password".
pub type Check = fn(&str) -> Checked;

static CHECK: OnceLock<Check> = OnceLock::new();

/// The program gives its computer's check once, as it starts. Without one nothing is ever shown.
pub fn check_with(check: Check) {
    let _ = CHECK.set(check);
}

pub(super) fn check() -> Check {
    CHECK.get().copied().unwrap_or(|_| Checked::Cant(NO_CHECK))
}

const NO_CHECK: &str = "This app can’t ask here whether it’s you, so it shows no secret.";

/// A service account's token as it was pasted, without the spaces and quotes around it; none when it isn't one.
pub(super) fn token(pasted: &Secret) -> Option<Secret> {
    let text = pasted.words().trim();
    let text = text.strip_prefix(['"', '\'']).unwrap_or(text);
    let text = text.strip_suffix(['"', '\'']).unwrap_or(text);
    let odd = |c: char| c.is_whitespace() || c == '\0';
    let whole = text.len() > 4 && text.starts_with("ops_") && !text.contains(odd);
    whole.then(|| Secret::new(text))
}

pub(super) fn refused(of: Refused) -> CallError {
    invalid(of.message, of.fix)
}

pub(super) fn invalid(message: &str, fix: &str) -> CallError {
    CallError {
        code: "invalid".into(),
        message: message.into(),
        fix: Some(fix.into()),
        reason: None,
    }
}

/// Wipes a text that held a value.
pub fn forget(text: &mut String) {
    let mut bytes = std::mem::take(text).into_bytes();
    wipe(&mut bytes);
}
