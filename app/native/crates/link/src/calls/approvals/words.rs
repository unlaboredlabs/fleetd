//! What a card says about how it stands: whether it can be answered now, its buttons, and the one line it ends on.
//! The same words as `app/desktop/src/renderer/screens/inline/{request,toolPreview}.ts`.

use super::{About, Action, By, Class, Item, Now, Run, Sink, State, login};
use crate::model::Machine;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Quiet,
    Success,
    Warning,
    Danger,
}

pub type Outcome = (Tone, String);

pub const SAVE_OFFLINE: &str = "Offline: save it once the workspace is back.";
pub const APPROVE_OFFLINE: &str = "Offline: approve once the workspace is back.";
pub const IMPORT_OFFLINE: &str = "Offline: import once the workspace is back.";
pub const NO_SEAL_TO: &str =
    "This workspace can't take a sign-in form yet. Update fleetd on the workspace's machine.";
/// A state from a newer hub: no raw word, just what to do.
const NEWER: &str = "Changed in a newer fleetd. Update the app to see it.";

/// Whom a secret is sealed to, or why it can't be given now and what to do.
#[derive(Clone, Debug, PartialEq)]
pub enum Target<'a> {
    Ready {
        machine: &'a str,
        key: &'a str,
    },
    /// No machine is known without a connection.
    Offline,
    No(String),
}

pub fn target<'a>(machines: &'a [Machine], sink: &Sink, live: bool) -> Target<'a> {
    let Some(id) = sink.machine() else {
        return Target::No(
            "The lead didn't say where this secret goes. Tell the lead in the chat; it can ask again with a destination.".into(),
        );
    };
    if !live {
        return Target::Offline;
    }
    let Some(m) = machines.iter().find(|m| m.id == id) else {
        return Target::No(format!(
            "fleetd doesn't know the machine {id}. Add that machine first, or tell the lead in the chat."
        ));
    };
    let name = &m.name;
    if m.agents_mac {
        Target::No(format!(
            "{name} is the agents' Mac, which takes no secret. Tell the lead in the chat: a secret goes to the machine its agents run on, never to the Mac."
        ))
    } else if m.box_pub_key.is_empty() {
        Target::No(format!(
            "{name} can't store secrets yet: its fleetd has no encryption key. Update fleetd on {name}, then save it."
        ))
    } else if m.status == "offline" {
        Target::No(format!(
            "{name} is offline. Save it once {name} is back online."
        ))
    } else {
        Target::Ready {
            machine: name,
            key: &m.box_pub_key,
        }
    }
}

/// A computer by the name the person gave it.
pub fn machine<'a>(machines: &'a [Machine], id: &'a str) -> &'a str {
    machines.iter().find(|m| m.id == id).map_or(id, |m| &m.name)
}

/// The machines a person's own token is kept on: every one agents run on.
pub fn boxes(machines: &[Machine]) -> Vec<(String, String)> {
    let takes = |m: &&Machine| !m.agents_mac && !m.box_pub_key.is_empty();
    machines
        .iter()
        .filter(takes)
        .map(|m| (m.id.clone(), m.box_pub_key.clone()))
        .collect()
}

/// `8s`, `1m05s`, `2h03m`.
fn elapsed(ms: i64) -> String {
    let s = ms / 1000;
    match s {
        0..60 => format!("{s}s"),
        60..3600 => format!("{}m{:02}s", s / 60, s % 60),
        _ => format!("{}h{:02}m", s / 3600, s % 3600 / 60),
    }
}

fn act_words(action: &Action) -> &'static str {
    match action {
        Action::Send => "a send",
        Action::Delete => "a delete",
        Action::Share => "a share",
        Action::Spend => "a payment",
        Action::Confirm => "a click on a site",
        Action::Write | Action::Other(_) => "a change",
    }
}

/// The line an answered card ends on; none while it waits.
pub fn outcome(item: &Item, now: &Now) -> Option<Outcome> {
    let of = |tone, text: &str| Some((tone, text.to_string()));
    let quiet = |text| of(Tone::Quiet, text);
    match (&item.about, &now.state) {
        (_, State::Open) => None,
        (About::SignIn { asks, .. }, State::Stored) => {
            let code = login::code_only(asks);
            of(
                Tone::Success,
                match (now.held, code, now.saved) {
                    (true, true, _) => "Code passed to the agent, sealed",
                    (true, false, _) => "Passed to the agent, sealed",
                    // A code's form saves only the authenticator secret.
                    (_, true, true) => "Code filled in, secret saved to Vault",
                    (_, true, false) => "Code filled in",
                    (_, false, true) => "Filled in, saved to Vault",
                    (_, false, false) => "Filled in",
                },
            )
        }
        (About::Secret { field, .. }, State::Stored) => of(
            Tone::Success,
            if field.is_some() {
                "Entered and filled in"
            } else {
                "Secret saved"
            },
        ),
        (About::SignIn { .. } | About::Secret { .. }, State::Withdrawn) => {
            quiet(match (now.by, &item.about) {
                (Some(By::Person), About::SignIn { .. }) => "Dismissed",
                (Some(By::Person), _) => "Skipped",
                _ => "Request withdrawn",
            })
        }
        (About::SignIn { .. } | About::Secret { .. }, _) => quiet(NEWER),
        (About::Import { .. }, State::Denied) => quiet("Not imported"),
        (About::Import { .. }, State::Stored) => {
            let said = match now.imported {
                None => "Imported into the vault".into(),
                Some(1) => "Imported 1 item into the vault".into(),
                Some(n) => format!("Imported {n} items into the vault"),
            };
            match &now.missed {
                None => quiet(&said),
                Some(missed) => of(Tone::Danger, &format!("{said}. {missed}")),
            }
        }
        (About::Import { .. }, _) => quiet(NEWER),
        // What asked had stopped, and no person said no.
        (_, State::Denied) if now.by == Some(By::Hub) => quiet("Expired"),
        _ if item.action().is_some() => {
            // What the person decided, never "Sent": the hub knows the answer, not how the tool did.
            let act = act_words(item.action()?);
            match now.state {
                State::Approved | State::Ran => quiet(&format!("Approved: {act}")),
                State::Failed => of(Tone::Danger, &format!("Approved, didn't run: {act}")),
                State::Denied => quiet(&format!("Declined: {act}")),
                _ => quiet(NEWER),
            }
        }
        (About::Site { .. }, State::Approved | State::Ran) if !item.blocked() => quiet("Allowed"),
        (About::Site { .. }, State::Denied) if !item.blocked() => quiet("Not allowed"),
        // A session's tool prompt runs in the session, which shows how it went.
        (About::Site { .. } | About::Tool { .. }, State::Approved) => quiet("Approved"),
        (_, State::Approved) => quiet("Approved, running…"),
        (_, State::Ran) => {
            let took = now
                .answered_at
                .zip(now.finished_at)
                .map(|(from, to)| to.0 - from.0)
                .filter(|t| *t >= 0)
                .map(elapsed);
            let ran = took.as_ref().map_or("Approved and ran".into(), |t| {
                format!("Approved, ran in {t}")
            });
            match now.exit_code {
                // A signal or the timeout ended it.
                None => of(
                    Tone::Warning,
                    &took.map_or("Approved, stopped before it finished".into(), |t| {
                        format!("Approved, stopped after {t}")
                    }),
                ),
                Some(0) => Some((Tone::Success, ran)),
                Some(code) => Some((Tone::Danger, format!("{ran}, exit {code}"))),
            }
        }
        (_, State::Failed) => of(Tone::Danger, "Approved, didn't run"),
        (_, State::Denied) => quiet("Denied, nothing ran"),
        _ => quiet(NEWER),
    }
}

impl Item {
    /// What a call through a connection does; none for anything else.
    fn action(&self) -> Option<&Action> {
        match &self.about {
            About::Call { action, .. } | About::Google { action, .. } => Some(action),
            About::Click { .. } => Some(&Action::Confirm),
            About::Bot(_) => Some(&Action::Write),
            _ => None,
        }
    }

    /// The safety check said no.
    pub fn blocked(&self) -> bool {
        self.checker.as_ref().is_some_and(|c| c.blocked)
    }

    /// The buttons: yes, and no.
    pub fn buttons(&self, now: &Now) -> (String, &'static str) {
        let (yes, no) = match &self.about {
            _ if self.blocked() => ("Approve anyway", "Keep it blocked"),
            About::Site { .. } => ("Allow this site", "Not now"),
            About::Purchase(p) => {
                return (
                    format!("Pay {}", money(&p.total.amount, &p.total.currency)),
                    "Don't pay",
                );
            }
            About::Google { ask, .. } => return (ask.yes.into(), ask.no),
            _ => match self.action() {
                Some(Action::Send) => ("Send it", "Don't send"),
                Some(Action::Share) => ("Share it", "Don't share"),
                Some(Action::Delete) => ("Delete it", "Don't delete"),
                Some(Action::Spend) => ("Pay", "Don't pay"),
                Some(Action::Confirm) => ("Click it", "Don't click"),
                Some(Action::Write | Action::Other(_)) => ("Do it", "Don't"),
                None if now.note.is_some() => ("Approve again", "Deny"),
                None => ("Approve", "Deny"),
            },
        };
        (yes.into(), no)
    }

    /// Where the buttons were on a call the person refused.
    pub fn refused(&self) -> Option<&'static str> {
        Some(match self.action()? {
            Action::Send => "Not sent",
            Action::Share => "Not shared",
            Action::Delete => "Not deleted",
            Action::Spend => "Not paid",
            Action::Confirm => "Not clicked",
            Action::Write | Action::Other(_) => "Not done",
        })
    }

    /// What it asks once more before it runs, and the button that says yes; none when one yes is enough. `computer`:
    /// the name of the one it runs on.
    pub fn confirm(&self, run: Option<&Run>, computer: &str) -> Option<(String, &'static str)> {
        if let Some(run) = run {
            let undone = run.class == Class::Irreversible;
            return if run.confirmation.is_some() {
                let last = if undone { " It can't be undone." } else { "" };
                Some((
                    format!("Run this command on {computer}?{last}"),
                    "Yes, run it",
                ))
            } else {
                undone.then(|| {
                    (
                        format!("Run this on {computer}? It can't be undone."),
                        "Yes, run it",
                    )
                })
            };
        }
        match self.action()? {
            Action::Delete => Some(("Delete it? It can't be undone.".into(), "Yes, delete it")),
            Action::Spend => Some((
                "Spend this money? It can't be taken back here.".into(),
                "Yes, pay",
            )),
            _ => None,
        }
    }
}

/// The computer a command runs on, by name and, when that is another, the id its yes names.
pub fn runs_on(run: &Run, machine: &str) -> String {
    match &run.confirmation {
        Some((_, name, id)) if name == id => id.clone(),
        Some((_, name, id)) => format!("{name} ({id})"),
        None => machine.into(),
    }
}

/// What the person tried.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tried {
    Approve,
    Deny,
    Save,
    Fill,
    Dismiss,
    Skip,
    /// A new bot.
    Create,
    Decline,
    /// Items of the person's 1Password.
    Import,
    DismissImport,
}

/// A failed answer as one plain sentence, by the error's code: the hub's own message never shows, since it can name
/// anything. And whether trying again can help.
pub fn failure(tried: Tried, code: &str, machine: &str) -> (String, bool) {
    let not = match tried {
        Tried::Approve => "Not approved",
        Tried::Deny => "Not denied",
        Tried::Save => "Not saved",
        Tried::Fill => "Not filled in",
        Tried::Dismiss => "Not dismissed",
        Tried::Skip => "Not skipped",
        Tried::Create => "Not created",
        Tried::Decline => "Not answered",
        Tried::Import => "Not imported",
        Tried::DismissImport => "Not dismissed",
    };
    match (code, tried) {
        ("offline" | "disconnected", _) => (format!("{not}: you're offline."), true),
        ("timeout", _) => (format!("{not}: no answer in time."), true),
        ("machine_offline", _) => (format!("{not}: {machine} is offline."), true),
        ("forbidden", _) => (format!("{not}: this computer can't answer for {machine}."), false),
        ("not_found", _) => (format!("{not}: it's no longer open."), false),
        ("invalid", Tried::Fill) => (
            "Not filled in: the workspace couldn't pass this on, so nothing was typed and nothing was kept. Try again, or dismiss it and the agent is told.".into(),
            true,
        ),
        ("invalid", Tried::Save) => ("Not saved: check the value and try again.".into(), true),
        ("invalid", _) => (format!("{not}: it was already answered."), false),
        _ => (format!("{not}: something went wrong."), true),
    }
}

/// How it went, with why, on a card that stays where it was answered. `had`: the line it showed while it waited.
pub fn went(outcome: &str, note: Option<&str>, had: Option<&str>) -> String {
    let Some(note) = note.filter(|n| Some(*n) != had) else {
        return outcome.into();
    };
    let starts = |word: &str| {
        let rest = note
            .get(..word.len())
            .filter(|s| s.eq_ignore_ascii_case(word))
            .map(|_| &note[word.len()..]);
        rest.is_some_and(|r| !r.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_'))
    };
    if starts("not run") || starts("not saved") {
        format!("N{}", &note[1..])
    } else {
        format!("{outcome}: {note}")
    }
}

/// A reason as one sentence: its own final stop, or one added.
pub fn sentence(text: &str) -> String {
    let text = text.trim();
    format!(
        "{text}{}",
        if text.ends_with(['.', '!', '?']) {
            ""
        } else {
            "."
        }
    )
}

/// An amount as its currency is written: `$1,204.50`, `¥900`; as it came when it isn't one.
pub fn money(amount: &str, currency: &str) -> String {
    let as_is = || format!("{amount} {currency}");
    let code = currency.to_ascii_uppercase();
    let (minus, digits) = amount
        .trim()
        .strip_prefix('-')
        .map_or(("", amount.trim()), |d| ("-", d));
    let (whole, part) = digits.split_once('.').unwrap_or((digits, ""));
    let counts = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    if code.len() != 3
        || !code.bytes().all(|b| b.is_ascii_uppercase())
        || whole.is_empty()
        || !counts(whole)
        || !counts(part)
    {
        return as_is();
    }
    let places = match &*code {
        "JPY" | "KRW" | "VND" | "CLP" | "ISK" | "UGX" | "XAF" | "XOF" | "XPF" | "PYG" | "RWF" => 0,
        "BHD" | "IQD" | "JOD" | "KWD" | "LYD" | "OMR" | "TND" => 3,
        _ => 2,
    };
    let part = part.trim_end_matches('0');
    // More than the currency has: shown whole, never rounded to what isn't asked for.
    if part.len() > places {
        return as_is();
    }
    let whole = whole.trim_start_matches('0');
    let whole = if whole.is_empty() { "0" } else { whole };
    let mut said = String::new();
    for (i, digit) in whole.chars().enumerate() {
        if i > 0 && (whole.len() - i) % 3 == 0 {
            said.push(',');
        }
        said.push(digit);
    }
    if places > 0 {
        said.push_str(&format!(".{part:0<places$}"));
    }
    let sign = match &*code {
        "USD" => "$",
        "EUR" => "€",
        "GBP" => "£",
        "JPY" => "¥",
        "INR" => "₹",
        "CNY" => "CN¥",
        "KRW" => "₩",
        "CAD" => "CA$",
        "AUD" => "A$",
        "NZD" => "NZ$",
        "HKD" => "HK$",
        "MXN" => "MX$",
        "BRL" => "R$",
        "ILS" => "₪",
        "VND" => "₫",
        "TWD" => "NT$",
        "PHP" => "₱",
        _ => return format!("{minus}{code}\u{a0}{said}"),
    };
    format!("{minus}{sign}{said}")
}
