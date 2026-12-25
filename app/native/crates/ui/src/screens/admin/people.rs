//! Who is in the workspace: their role, their devices and what their work runs on, and the invites on their way.

use link::calls::admin::{Act, EmailInvite, Github, Invite, Link, People, Person, PersonLimit, Role};
use link::calls::admin::{Pause, Runs, Whose};
use rune::{Cx, El, Tx, col, el, row, text};

use super::{
    Over, act, busy, copy_button, failed, limits, money, over, select, shut, signin, wrong,
};
use crate::State as App;
use crate::icons;
use crate::kit::menu::{Item, item};
use crate::kit::{self, Dialog, Kind, Selects};
use crate::screens::settings::{self, Page, cloud};
use crate::screens::settings::parts::{
    Leaf, Tone, card, choice, entry, leaf, list, live, more_button, note, notice, plain_card,
    words_button,
};
use crate::theme::{self, Weight};

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;
const STOPPED: &str =
    "Their work on fleetd's computers is stopped until next month, or until the limit is raised.";

pub(super) fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    let mine = &s.screens.admin;
    let on = live(s);
    let invite = match cloud(s) {
        true => kit::button(cx, "hub.invite", "Invite by email", Kind::Secondary, |s: &mut App| {
            over(s, Over::Email { admin: false, sent: None }, "")
        }),
        false => kit::button(cx, "hub.invite", "Invite someone", Kind::Secondary, |s: &mut App| {
            over(s, Over::Invite { admin: false }, "")
        }),
    };
    let invite = invite.icon(&icons::PLUS);
    let mut page = leaf().aside(invite.disabled(!on || mine.people.last.is_none()));
    let old = mine.people.trouble.as_ref().is_some_and(|why| &*why.code == "unknown_tool");
    if old && mine.people.last.is_none() {
        let words = "Update fleetd on this workspace to manage people here. The other Workspace pages work as they are.";
        let note = note(cx, words);
        return leaf().child(card(cx, "Members").reveal("hub.invites").child(note));
    }
    let rows = mine.people.view(s, cx, "who is here", super::again, |all| members(s, cx, all));
    page = page.child(card(cx, "Members").reveal("hub.invites").children(rows));
    if let Some(all) = &mine.people.last {
        page = page.children(waiting(s, cx, all));
    }
    if cloud(s) {
        page = page.children(by_email(s, cx));
        let hint = "Which ways people may sign in, and whose email lets them join by itself.";
        let row = entry(cx, "people.signin", "Sign-in").hint(hint);
        let mut row = row.opens(|s: &mut App| settings::show(s, Page::SignIn));
        if let Some(it) = &mine.signin.last {
            row = row.meta(signin::word(signin::google(it)));
        }
        page = page.child(plain_card(cx).child(row));
    }
    page
}

/// Someone here and what the person looking may do about them.
struct Who<'a> {
    person: &'a Person,
    devices: Vec<&'a str>,
    you: bool,
    /// Not here yet: an open invite and no device.
    invite: Option<&'a Invite>,
    roles: &'static [Role],
    removable: bool,
    why: &'static str,
}

fn me(all: &People) -> Option<&Person> {
    let id = all.me.as_ref()?;
    all.people.iter().find(|p| p.id == *id)
}

/// The person looking, by the workspace's own list.
pub(super) fn mine(s: &App) -> Option<&Person> {
    me(s.screens.admin.people.last.as_ref()?)
}

/// Only an owner makes, unmakes or removes an owner, and nobody changes or removes themselves: so the workspace always
/// keeps an owner. The hub holds to it too; this only keeps the page from offering what it would refuse.
fn everyone(all: &People) -> Vec<Who<'_>> {
    let me = me(all);
    let owner = me.is_some_and(|p| p.role == Role::Owner);
    let admin = owner || me.is_some_and(|p| p.role == Role::Admin);
    let here = all.people.iter().filter(|p| p.removed.is_none());
    here.map(|person| {
        let theirs = |d: &&link::calls::admin::Device| {
            d.revoked.is_none() && d.person.as_ref().is_some_and(|p| p.id == person.id)
        };
        let devices: Vec<_> = all.devices.iter().filter(theirs).map(|d| &*d.name).collect();
        let you = me.is_some_and(|p| p.id == person.id);
        let (roles, why): (&'static [Role], _) = match (admin, you) {
            (false, _) => (&[], ""),
            (_, true) => (&[], "Someone else changes your own role."),
            _ if person.role == Role::Owner && !owner => (&[], "Only an owner changes an owner."),
            _ if owner => (&[Role::Owner, Role::Admin, Role::Member], ""),
            _ => (&[Role::Admin, Role::Member], ""),
        };
        let invite = open(all).find(|i| i.person.id == person.id);
        Who {
            person,
            you,
            invite: invite.filter(|_| devices.is_empty()),
            devices,
            removable: !roles.is_empty(),
            roles,
            why,
        }
    })
    .collect()
}

fn open(all: &People) -> impl Iterator<Item = &Invite> {
    let open = |i: &&Invite| i.state == link::calls::admin::Fresh::Open;
    all.invites.iter().filter(open)
}

fn members(s: &App, cx: &Cx<App>, all: &People) -> Vec<El> {
    let who = everyone(all);
    let limited = |w: &Who| limits::of_person(s, &w.person.id);
    let menus = who.iter().any(|w| w.removable || limited(w).is_some());
    let rows = who.iter().map(|w| member(s, cx, all, w, limited(w), menus));
    vec![list("People", rows.collect::<Vec<_>>())]
}

fn member(
    s: &App,
    cx: &Cx<App>,
    all: &People,
    w: &Who,
    limit: Option<&PersonLimit>,
    menus: bool,
) -> El {
    let (t, now) = (theme::of(cx), cx.unix_ms());
    let id = &w.person.id;
    let moving = busy(s, |a| match a {
        Act::Role { person, .. } | Act::Remove(person) => person == id,
        Act::Revoke(invite) => w.invite.is_some_and(|i| i.id == *invite),
        _ => false,
    });
    let able = live(s) && !moving;

    let mut meta = Vec::new();
    if w.you {
        meta.push("You".into());
    }
    match w.invite {
        Some(invite) => {
            meta.push(format!("Invited {}", by(all, invite)));
            meta.push(expires(invite.until.0, now).to_lowercase());
        }
        None => meta.push(devices(w.devices.len())),
    }
    if let Some(limit) = limit {
        meta.push(format!("spent {}", money::against(limit.spent, limit.limit, limits::currency(s))));
    }
    let mut out = entry(cx, format!("person.{id}"), &*w.person.name)
        .picture(kit::person(t, &w.person.name, 28.0))
        .line(meta.join(" · "));
    if w.invite.is_none() {
        let said = [Some(names(&w.devices)), accounts(s, id)];
        let said: Vec<_> = said.into_iter().flatten().filter(|w| !w.is_empty()).collect();
        if !said.is_empty() {
            out = out.hint(said.join(". "));
        }
    }
    if limit.is_some_and(|l| l.stopped) {
        let words = format!("Reached their spend limit. {STOPPED}");
        out = out.below(notice(cx, Tone::Warning, words, None));
    }
    for pause in &s.screens.admin.pauses {
        if matches!(&pause.whose, Whose::Person(p) if p == id) {
            out = out.below(paused(s, cx, pause));
        }
    }
    let of = |a: &Act| match a {
        Act::Role { person, .. } => person == id,
        Act::Revoke(invite) => w.invite.is_some_and(|i| i.id == *invite),
        _ => false,
    };
    if let Some(why) = failed(s, of) {
        let what = if w.invite.is_some() { "revoked" } else { "changed" };
        out = out.below(notice(cx, Tone::Danger, format!("Not {what}: {why}"), None));
    }

    out = out.control(match w.roles {
        [] => {
            let word = text(word(&w.person.role)).font(theme::md()).color(t.quiet);
            if w.why.is_empty() { word } else { word.help(w.why) }
        }
        roles => {
            let (whose, is) = (id.clone(), w.person.role.clone());
            let label = format!("{}'s role", w.person.name);
            select(cx, format!("role.{id}"), label, word(&w.person.role), able, move |_| {
                let one = |role: &Role| {
                    let (whose, is, to) = (whose.clone(), is.clone(), role.clone());
                    let on = to == is;
                    let set = move |s: &mut App, _: &mut Tx| match &to {
                        to if *to == is => {}
                        Role::Owner => over(s, Over::Owner(whose.clone()), ""),
                        to => act(s, Act::Role { person: whose.clone(), role: to.clone() }),
                    };
                    item(word(role), set).more(help(role)).checked(on).into()
                };
                roles.iter().map(one).collect()
            })
        }
    });
    let limited = limit.map(|l| money::field(l.limit));
    if !w.removable && limited.is_none() {
        let room = el().size(28.0, 28.0);
        return if menus { out.control(room).into() } else { out.into() };
    }
    let (whose, invite, removable) = (id.clone(), w.invite.map(|i| i.id.clone()), w.removable);
    out.control(more_button(cx, format!("person.{id}.more"), &*w.person.name, move |s| {
        let off = !live(s);
        let mut items: Vec<Item> = Vec::new();
        if let Some(limit) = limited.clone() {
            let whose = whose.clone();
            let set = move |s: &mut App, _: &mut Tx| over(s, Over::Limit(whose.clone()), &limit);
            items.push(item("Spend limit…", set).disabled(off).into());
        }
        let end = match invite.clone() {
            _ if !removable => return items,
            Some(id) => item("Revoke invite", move |s, _| act(s, Act::Revoke(id.clone()))),
            None => {
                let whose = whose.clone();
                item("Remove from workspace…", move |s, _| over(s, Over::Remove(whose.clone()), ""))
            }
        };
        items.push(end.danger().disabled(off).into());
        items
    }))
    .into()
}

/// Work of theirs that waits for a usage limit, and the way to have it go on now.
fn paused(s: &App, cx: &Cx<App>, pause: &Pause) -> El {
    resumes(s, cx, pause, format!("Paused on {}{}.", place(s, &pause.machine), until(cx, pause)))
}

/// Why a machine's agents wait, on its own page: its own pause before one of a person's sign-in there.
#[allow(dead_code)] // Machines shows it, once it is here.
pub(crate) fn paused_on(s: &App, cx: &Cx<App>, machine: &str) -> Option<El> {
    let mut all: Vec<_> = s.screens.admin.pauses.iter().filter(|p| p.machine == machine).collect();
    all.sort_by_key(|p| p.whose != Whose::Machine);
    let first = *all.first()?;
    let why = if first.why.is_none() { ": Claude usage limit" } else { "" };
    let more = match all.len() - 1 {
        0 => String::new(),
        1 => " 1 more login is paused here too.".into(),
        n => format!(" {n} more logins are paused here too."),
    };
    let words = format!("Agents here are paused{}{why}.{more}", until(cx, first));
    Some(resumes(s, cx, first, words))
}

fn resumes(s: &App, cx: &Cx<App>, pause: &Pause, words: String) -> El {
    let resume = Act::Resume(pause.machine.clone());
    let going = busy(s, |a| *a == resume);
    let key = format!("resume.{}", pause.machine);
    let label = if going { "Resuming…" } else { "Resume" };
    let button = kit::button(cx, key, label, Kind::Link, move |s: &mut App| {
        act(s, resume.clone())
    });
    notice(cx, Tone::Warning, words, Some(button.disabled(going || !live(s)).build()))
}

/// A machine by its name; the one agents of fleetd's own computers are on isn't one of the workspace's.
pub(crate) fn place(s: &App, machine: &str) -> String {
    if machine == "hosted" {
        return "fleetd's computers".into();
    }
    let named = s.machines.iter().find(|m| m.id == machine);
    named.map_or_else(|| machine.into(), |m| m.name.clone())
}

/// " until 3:00 PM: usage limit reached", as much of it as is known.
pub(crate) fn until(cx: &Cx<App>, pause: &Pause) -> String {
    let (now, h24) = (cx.unix_ms(), cx.uses_24_hour_time());
    let until = pause.until.map(|at| {
        let day = crate::words::day(at) != crate::words::day(now);
        let clock = if day { format!(" {}", crate::words::clock(at, h24)) } else { String::new() };
        format!(" until {}{clock}", crate::words::when(at, now, h24))
    });
    let why = pause.why.as_deref().map(|w| format!(": {}", w.trim().trim_end_matches('.')));
    until.unwrap_or_default() + &why.unwrap_or_default()
}

/// Invites for someone already here: one more device of theirs.
fn waiting(s: &App, cx: &Cx<App>, all: &People) -> Option<El> {
    let shown: Vec<_> = everyone(all).iter().filter_map(|w| w.invite.map(|i| &*i.id)).collect();
    let mut left: Vec<_> = open(all).filter(|i| !shown.contains(&&*i.id)).collect();
    left.sort_by_key(|i| std::cmp::Reverse(i.created.0));
    if left.is_empty() {
        return None;
    }
    let now = cx.unix_ms();
    let rows = left.into_iter().map(|i| {
        let role = all.people.iter().find(|p| p.id == i.person.id).map(|p| word(&p.role));
        let line = format!("{} · invited {}", expires(i.until.0, now), by(all, i));
        sent(s, cx, Act::Revoke(i.id.clone()), &i.person.name, role, line)
    });
    let hint = "Invites for someone already here to add another device.";
    let card = card(cx, "Waiting to join").hint(hint);
    Some(card.child(list("Open invites", rows.collect::<Vec<_>>())).into())
}

fn by_email(s: &App, cx: &Cx<App>) -> Option<El> {
    let invites = &s.screens.admin.invites;
    let some = invites.last.as_ref().is_some_and(|all| !all.is_empty());
    // Who is invited is a card only once someone is: nothing says that it is still being read.
    if !some && (invites.trouble.is_none() || !live(s)) {
        return None;
    }
    let now = cx.unix_ms();
    let show = |all: &Vec<EmailInvite>| {
        let row = |i: &EmailInvite| {
            let revoke = Act::RevokeEmail(i.id.clone());
            sent(s, cx, revoke, &i.email, Some(word(&i.role)), expires(i.until.0, now))
        };
        vec![list("Invited by email", all.iter().map(row).collect::<Vec<_>>())]
    };
    let rows = invites.view(s, cx, "the invites by email", super::again, show);
    let hint = "They join when they sign in with that email.";
    Some(card(cx, "Invited by email").hint(hint).children(rows).into())
}

/// An invite on its way, and Revoke.
fn sent(s: &App, cx: &Cx<App>, revoke: Act, name: &str, role: Option<&str>, line: String) -> El {
    let (Act::Revoke(id) | Act::RevokeEmail(id)) = &revoke else {
        return el();
    };
    let mut out = entry(cx, format!("invite.{id}"), name).icon(&icons::MAIL).line(line);
    if let Some(role) = role {
        out = out.meta(role);
    }
    if let Some(why) = failed(s, |a| *a == revoke) {
        out = out.below(notice(cx, Tone::Danger, format!("Not revoked: {why}"), None));
    }
    let able = live(s) && !busy(s, |a| *a == revoke);
    let key = format!("invite.{id}.revoke");
    let press = move |s: &mut App| act(s, revoke.clone());
    out.control(words_button(cx, key, "Revoke", Tone::Quiet, able, press)).into()
}

// ---- Words ----

pub(super) fn word(role: &Role) -> &str {
    match role {
        Role::Owner => "Owner",
        Role::Admin => "Admin",
        Role::Member => "Member",
        Role::Other(word) => word,
    }
}

fn help(role: &Role) -> &'static str {
    match role {
        Role::Owner => "Everything an admin does, and makes or removes owners.",
        Role::Admin => "Invites and removes people, and changes workspace-wide settings.",
        _ => "Works in every bot, but can't see the Workspace pages in Settings.",
    }
}

fn devices(n: usize) -> String {
    match n {
        0 => "No device yet".into(),
        1 => "1 device".into(),
        n => format!("{n} devices"),
    }
}

/// Each once, with how many: "Chrome on Mac ×2, Ada's iPhone".
fn names(all: &[&str]) -> String {
    let mut once: Vec<(&str, usize)> = Vec::new();
    for name in all {
        match once.iter_mut().find(|(n, _)| n == name) {
            Some((_, n)) => *n += 1,
            None => once.push((name, 1)),
        }
    }
    let said = once.iter().map(|(name, n)| match n {
        1 => name.to_string(),
        n => format!("{name} ×{n}"),
    });
    said.collect::<Vec<_>>().join(", ")
}

fn by(all: &People, i: &Invite) -> String {
    match &i.by {
        None => "from the workspace's machine".into(),
        Some(p) if all.me.as_ref() == Some(&p.id) => "by you".into(),
        Some(p) => format!("by {}", p.name),
    }
}

fn expires(at: i64, now: i64) -> String {
    let left = at - now;
    match left / HOUR {
        _ if left <= 0 => "Expired".into(),
        0 => "Expires within the hour".into(),
        h if h < 48 => format!("Expires in {h} h"),
        // To the nearest: one just sent reads 7 days, never 6.
        _ => format!("Expires in {} days", (left + DAY / 2) / DAY),
    }
}

/// What their work runs on in Claude, and the GitHub their pull requests open as; as much of it as the hub says.
fn accounts(s: &App, id: &str) -> Option<String> {
    let mine = &s.screens.admin;
    let claude = mine.claude.iter().find(|c| c.person == id).map(|c| {
        let runs = match c.runs {
            Runs::Machine if s.machines.is_empty() => "Not connected",
            Runs::Machine => "Machine's own login",
            Runs::Workspace => "Workspace API key",
            Runs::Own => "Own subscription",
            Runs::Nothing => "Nothing to run on",
        };
        let failed = c.failed && c.runs == Runs::Own;
        format!("Claude: {runs}{}", if failed { ", its last test failed" } else { "" })
    });
    let github = mine.github.iter().flatten().find(|g| g.person == id).map(|g: &Github| {
        match &g.account {
            None => "GitHub: not connected".into(),
            Some(a) if a.lapsed => format!("GitHub: {}, needs connecting again", a.login),
            Some(a) => format!("GitHub: {}", a.login),
        }
    });
    let said: Vec<_> = claude.into_iter().chain(github).collect();
    (!said.is_empty()).then(|| said.join(" · "))
}

// ---- Dialogs ----

fn cancel(cx: &Cx<App>) -> El {
    kit::button(cx, "admin.cancel", "Cancel", Kind::Ghost, shut).build()
}

/// Someone the open dialog is about; none once they are gone, and the dialog with them.
fn whom<'a>(s: &'a App, id: &str) -> Option<(&'a Person, usize)> {
    let all = s.screens.admin.people.last.as_ref()?;
    let who = everyone(all).into_iter().find(|w| w.person.id == id)?;
    Some((who.person, who.devices.len()))
}

pub(super) fn owning(s: &App, cx: &Cx<App>, id: &str) -> Option<El> {
    let (person, _) = whom(s, id)?;
    let make = Act::Role { person: id.into(), role: Role::Owner };
    let words = "Owners manage everything here, other owners included. Only an owner can change it back.";
    let yes = kit::button(cx, "admin.owner", "Make owner", Kind::Primary, move |s: &mut App| {
        // Its row says how it goes.
        shut(s);
        act(s, make.clone());
    });
    let d = Dialog {
        title: format!("Make {} an owner?", person.name),
        words: Some(words.into()),
        body: Vec::new(),
        foot: vec![cancel(cx), yes.disabled(!live(s)).build()],
        width: 420.0,
    };
    Some(kit::dialog(cx, "admin.dialog", d, shut))
}

pub(super) fn removing(s: &App, cx: &Cx<App>, id: &str) -> Option<El> {
    let (person, n) = whom(s, id)?;
    let first = match n {
        0 => "They have no device yet, and their open invites close.".into(),
        1 => "Their 1 device is signed out at once.".into(),
        n => format!("Their {n} devices are signed out at once."),
    };
    let rest = "What they did and the bots they made stay, and anything waiting for their answer goes to the workspace's owner.";
    let remove = Act::Remove(id.into());
    let going = busy(s, |a| *a == remove);
    let why = failed(s, |a| *a == remove);
    let label = if going { "Removing…".into() } else { format!("Remove {}", person.name) };
    let yes = kit::button(cx, "admin.remove", label, Kind::Danger, move |s: &mut App| {
        act(s, remove.clone())
    });
    let d = Dialog {
        title: format!("Remove {}?", person.name),
        words: Some(format!("{first} {rest}")),
        body: wrong(cx, why).into_iter().collect(),
        foot: vec![cancel(cx), yes.disabled(going || !live(s)).build()],
        width: 420.0,
    };
    Some(kit::dialog(cx, "admin.dialog", d, shut))
}

/// Member or admin: an owner is made afterwards, by one.
fn role(cx: &Cx<App>, admin: bool, pick: fn(&mut App, bool)) -> El {
    let t = theme::of(cx);
    let all = [(false, "Member"), (true, "Admin")];
    let label = text("Role").font(theme::md().medium()).color(t.text);
    let help = help(if admin { &Role::Admin } else { &Role::Member });
    let help = text(help).font(theme::xs()).color(t.quiet).wrap();
    let pick = choice(cx, "admin.role", "Role", &all, admin, pick);
    col().w_full().items_start().gap(6.0).child(label).child(pick).child(help)
}

/// This workspace's name, when there is another it could be taken for.
fn named(s: &App) -> Option<&str> {
    let here = s.workspaces.iter().find(|w| w.id == s.workspace)?;
    (s.workspaces.len() > 1).then_some(&here.name)
}

fn name_wrong(name: &str) -> Option<&'static str> {
    match name.trim() {
        "" => Some("Give them a name."),
        name if name.contains(['\r', '\n']) => Some("One line."),
        name if name.chars().count() > 80 => Some("80 characters at most."),
        _ => None,
    }
}

pub(super) fn inviting(s: &App, cx: &Cx<App>, admin: bool) -> El {
    let mine = &s.screens.admin;
    let going = busy(s, |a| matches!(a, Act::Invite { .. }));
    let why = failed(s, |a| matches!(a, Act::Invite { .. }));
    let create = |s: &mut App| {
        let Some(Over::Invite { admin }) = &s.screens.admin.over else {
            return;
        };
        let role = if *admin { Role::Admin } else { Role::Member };
        s.screens.admin.tried = true;
        let name = s.screens.admin.typed.text.trim().to_string();
        if name_wrong(&name).is_none() && live(s) && !busy(s, |a| matches!(a, Act::Invite { .. })) {
            act(s, Act::Invite { name, role });
        }
    };
    let field = kit::field::field(cx, "admin.name", "Name", &mine.typed, |s| &mut s.screens.admin.typed)
        .placeholder("Alice")
        .error(name_wrong(&mine.typed.text).filter(|_| mine.tried))
        .autofocus()
        .on_submit(move |s, _| create(s))
        .build();
    let mut body = vec![field];
    body.push(role(cx, admin, |s, admin| s.screens.admin.over = Some(Over::Invite { admin })));
    body.extend(wrong(cx, why.map(|why| format!("Couldn't make the invite: {why}"))));
    let label = match named(s) {
        _ if going => "Creating…".into(),
        Some(name) => format!("Create invite link to {name}"),
        None => "Create invite link".into(),
    };
    let yes = kit::button(cx, "admin.invite", label, Kind::Primary, create);
    let words = "A link they open in the fleetd app to join this workspace as themselves. It works once, within 7 days.";
    let d = Dialog {
        title: "Invite someone".into(),
        words: Some(words.into()),
        body,
        foot: vec![cancel(cx), yes.disabled(going || !live(s)).build()],
        width: 440.0,
    };
    kit::dialog(cx, "admin.dialog", d, shut)
}

/// Whether only the workspace's own computer can reach this address.
fn local(url: &str) -> bool {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let host = rest.split('/').next().unwrap_or_default();
    let host = match host.strip_prefix('[') {
        Some(six) => six.split(']').next().unwrap_or_default(),
        None => host.split(':').next().unwrap_or_default(),
    };
    host == "localhost"
        || host.ends_with(".localhost")
        || host.starts_with("127.")
        || matches!(host, "::1" | "::" | "0.0.0.0")
}

pub(super) fn made(s: &App, cx: &Cx<App>, link: &Link) -> El {
    let t = theme::of(cx);
    let name = &link.invite.person.name;
    let shown = text(link.link.0.clone()).font(theme::xs().mono().lh(20.0)).color(t.text);
    let shown = row()
        .w_full()
        .items_center()
        .gap(8.0)
        .pl(12.0)
        .pr(6.0)
        .py(6.0)
        .radius(theme::radius::MD)
        .fill(t.inset)
        .border(1.0, t.hairline)
        .child(shown.truncate().selects(t).grow(1.0).min_w(0.0))
        .child(copy_button(s, cx, "admin.copy-link", "Copy link", &link.link.0));
    let words = format!(
        "Send it to {name}; their fleetd app opens it and joins the workspace. Without the link, they enter {} and the code {}.",
        link.hub, link.code.0
    );
    let mut body = vec![shown, text(words).font(theme::sm()).color(t.quiet).wrap().selects(t)];
    if local(&link.hub) {
        let words = format!(
            "{name} can't open it yet: the workspace's address is {}, which only its own computer can reach. Give it an address other computers reach (on your Tailscale or local network) with fleetd init --listen on the workspace's computer (Settings › Machines shows its address now), then make the invite again.",
            link.hub
        );
        body.push(notice(cx, Tone::Warning, words, None));
    }
    let done = kit::button(cx, "admin.done", "Done", Kind::Secondary, shut).build();
    let d = Dialog {
        title: format!("Invite link for {name}"),
        words: Some("You see it only now.".into()),
        body,
        foot: vec![done],
        width: 480.0,
    };
    kit::dialog(cx, "admin.dialog", d, shut)
}

pub(super) fn emailing(s: &App, cx: &Cx<App>, admin: bool, sent: Option<&str>) -> El {
    let mine = &s.screens.admin;
    let t = theme::of(cx);
    let going = busy(s, |a| matches!(a, Act::Email { .. }));
    let why = failed(s, |a| matches!(a, Act::Email { .. }));
    let send = |s: &mut App| {
        let Some(Over::Email { admin, sent }) = &mut s.screens.admin.over else {
            return;
        };
        let role = if *admin { Role::Admin } else { Role::Member };
        *sent = None;
        s.screens.admin.tried = true;
        let to = s.screens.admin.typed.text.trim().to_string();
        if !to.is_empty() && live(s) && !busy(s, |a| matches!(a, Act::Email { .. })) {
            act(s, Act::Email { to, role });
        }
    };
    let empty = mine.tried && mine.typed.text.trim().is_empty();
    let field = kit::field::field(cx, "admin.email", "Email", &mine.typed, |s| &mut s.screens.admin.typed)
        .placeholder("alex@example.com")
        .error(why.or_else(|| empty.then(|| "Type the person's email.".into())))
        .autofocus()
        .on_change(|s, _| {
            let mine = &mut s.screens.admin;
            mine.failed.retain(|(a, _)| !matches!(a, Act::Email { .. }));
        })
        .on_submit(move |s, _| send(s))
        .build();
    let mut body = vec![field];
    body.push(role(cx, admin, |s, to| {
        if let Some(Over::Email { admin, .. }) = &mut s.screens.admin.over {
            *admin = to;
        }
    }));
    if let Some(to) = sent {
        let words = format!("Invite sent to {to}. They get an email, and join by signing in with it.");
        body.push(text(words).font(theme::sm()).color(t.success).wrap().role("status"));
    }
    let label = match named(s) {
        _ if going => "Inviting…".into(),
        Some(name) => format!("Invite to {name}"),
        None => "Invite".into(),
    };
    let yes = kit::button(cx, "admin.send", label, Kind::Primary, send);
    let words = "fleetd emails them an invite. They join by signing in with that address; it works for 7 days.";
    let close = match sent {
        Some(_) => kit::button(cx, "admin.cancel", "Done", Kind::Ghost, shut).build(),
        None => cancel(cx),
    };
    let d = Dialog {
        title: "Invite by email".into(),
        words: Some(words.into()),
        body,
        foot: vec![close, yes.disabled(going || !live(s)).build()],
        width: 440.0,
    };
    kit::dialog(cx, "admin.dialog", d, shut)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invites_and_devices_in_words() {
        assert_eq!(expires(7 * DAY - 5_000, 0), "Expires in 7 days");
        assert_eq!(expires(47 * HOUR, 0), "Expires in 47 h");
        assert_eq!(expires(HOUR - 1, 0), "Expires within the hour");
        assert_eq!(expires(0, 0), "Expired");
        assert_eq!(names(&["Chrome on Mac", "iPhone", "Chrome on Mac"]), "Chrome on Mac ×2, iPhone");
    }

    #[test]
    fn an_address_only_its_own_computer_reaches() {
        for url in ["http://localhost:4400", "http://a.localhost/", "http://127.0.0.1:1", "http://[::1]:4400", "0.0.0.0:1"] {
            assert!(local(url), "{url}");
        }
        for url in ["https://devbox.example", "http://10.0.0.4:4400", "http://localhost.example"] {
            assert!(!local(url), "{url}");
        }
    }
}
