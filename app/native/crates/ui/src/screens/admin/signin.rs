//! How people sign in to a workspace on fleetd cloud, and whose email lets them in by itself.

use link::calls::admin::{Act, SignIn};
use rune::{Cx, El, Tx};

use super::{act, again, busy, fail_line, failed, in_front, boxed};
use crate::State as App;
use crate::kit::menu::item;
use crate::kit::{self, Kind};
use crate::screens::settings::parts::{Leaf, Tone, card, entry, leaf, list, live, setting};

const OWNERS: &str = "Owners are let in however they sign in, so nobody gets locked out. A change applies from each person's next sign-in; anyone already signed in stays signed in.";

pub(super) fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    let mine = &s.screens.admin;
    if mine.signin.last.is_none() {
        let rows = mine.signin.view(s, cx, "how people sign in", again, |_| Vec::new());
        return leaf().child(card(cx, "Sign-in").children(rows));
    }
    let rows = mine.signin.view(s, cx, "how people sign in", again, |it| vec![with(s, cx, it)]);
    let mut page = leaf().child(in_front(s, cx, card(cx, "Sign-in").children(rows)));
    if let Some(it) = &mine.signin.last {
        page = page.child(domains(s, cx, it));
    }
    page
}

/// How they do, in two words.
pub(super) fn word(google: bool) -> &'static str {
    if google { "Google only" } else { "Any method" }
}
pub(super) fn google(it: &SignIn) -> bool {
    it.require.as_deref() == Some("google")
}

fn with(s: &App, cx: &Cx<App>, it: &SignIn) -> El {
    let google = google(it);
    let now = match google {
        true => "Admins and members sign in with their Google account only; any other way is refused.",
        false => "Everyone signs in with Google, GitHub or an emailed code.",
    };
    let of = |a: &Act| matches!(a, Act::Require(_));
    let able = live(s) && !busy(s, of);
    let pick = boxed(cx, "signin.with", "Sign in with", word(google), able, move |_| {
        let one = |to: bool| {
            let set = move |s: &mut App, _: &mut Tx| {
                if to != google {
                    act(s, Act::Require(to.then(|| "google".into())));
                }
            };
            item(word(to), set).checked(to == google).into()
        };
        vec![one(false), one(true)]
    });
    let row = setting(cx, "Sign in with").hint(format!("{now} {OWNERS}")).control(pick);
    let row = fail_line(cx, row, failed(s, of));
    row.into()
}

/// "@acme.com, @acme.io and @acme.dev".
fn at(all: &[&str]) -> String {
    let all: Vec<_> = all.iter().map(|d| format!("@{d}")).collect();
    match all.split_last() {
        Some((last, [])) => last.clone(),
        Some((last, rest)) => format!("{} and {last}", rest.join(", ")),
        None => String::new(),
    }
}

fn domains(s: &App, cx: &Cx<App>, it: &SignIn) -> El {
    let opening = busy(s, |a| *a == Act::Domain);
    let add = |label: &str| {
        let label = if opening { "Opening…" } else { label };
        let open = |s: &mut App| act(s, Act::Domain);
        let out = kit::button(cx, "signin.domain", label, Kind::Secondary, open);
        out.disabled(opening || !live(s)).build()
    };
    let hint = "Each one is verified with a DNS record, so only the company that owns a domain can claim it.";
    let mut out = card(cx, "Email domains").hint(hint);
    if it.domains.is_empty() {
        let row = setting(cx, "Email domain").line("None yet").control(add("Add domain"));
        out = out.child(row);
    } else {
        let rows = it.domains.iter().map(|d| {
            let (word, tone) = match &*d.state {
                "verified" => ("Verified", Tone::Success),
                "pending" => ("Waiting for its DNS record", Tone::Quiet),
                _ => ("Not verified", Tone::Danger),
            };
            entry(cx, format!("domain.{}", d.name), &*d.name).state(word, tone).into()
        });
        let rows = list("Email domains", rows.collect::<Vec<El>>());
        out = out.aside(add("Manage domains")).child(rows);
    }
    let verified: Vec<_> = it.domains.iter().filter(|d| d.state == "verified").map(|d| &*d.name).collect();
    let none = verified.is_empty();
    let title = match none {
        true => "Join by email domain".into(),
        false => format!("People with {} join automatically", at(&verified)),
    };
    let of = |a: &Act| matches!(a, Act::DomainJoin(_));
    let off = !live(s) || busy(s, of) || (none && !it.join);
    let to = !it.join;
    let toggle = move |s: &mut App| act(s, Act::DomainJoin(to));
    let switch = kit::switch(cx, "signin.join", title.clone(), it.join, off, toggle);
    let hint = "They join as members the first time they sign in, with no invite. When this is off, only invited people can join.";
    let mut join = setting(cx, title).hint(hint).control(switch);
    if none {
        join = join.line("Needs a verified email domain.");
    }
    let join = fail_line(cx, join, failed(s, of));
    out.child(join).into()
}

#[cfg(test)]
mod tests {
    #[test]
    fn domains_in_words() {
        let at = super::at;
        assert_eq!(at(&["a.com"]), "@a.com");
        assert_eq!(at(&["a.com", "b.io", "c.dev"]), "@a.com, @b.io and @c.dev");
    }
}
