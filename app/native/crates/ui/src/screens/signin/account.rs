//! The fleetd account in Settings: who is signed in to fleetd cloud, signing in from there and out again, and deleting
//! the account for good.

use link::model::{AccountTakes, Command, Event, Taken, Trouble};
use rune::{Cx, El, TextEdit, col, el, row, text};

use super::{Step, answer, begin, finish, invitation_line, invitation_title, no_team_line, stop};
use crate::State as App;
use crate::kit::{self, Dialog, Kind, Toast, dialog};
use crate::screens::settings::parts::{Row, Tone, input, said, setting, words_button};
use crate::theme::{self, Weight, radius};

pub(super) struct State {
    /// Who is signed in.
    email: Option<String>,
    out: Out,
    deleting: Option<Deleting>,
    /// The address typed back in that question.
    typed: TextEdit,
}

impl Default for State {
    fn default() -> Self {
        State {
            email: None,
            out: Out::No,
            deleting: None,
            typed: TextEdit::new(""),
        }
    }
}

#[derive(PartialEq)]
enum Out {
    No,
    Asked,
    Going,
}

/// The question before the account goes, open.
#[derive(Default)]
struct Deleting {
    /// What it would take, read anew each time.
    takes: Option<Result<AccountTakes, Trouble>>,
    busy: bool,
    error: Option<Trouble>,
}

/// This build can sign in to fleetd cloud.
pub fn offered(s: &App) -> bool {
    s.screens.signin.cloud == Some(true)
}

/// Signed in, with a workspace of the account here: the cloud is asked there, so without one there is nowhere to ask.
pub fn deletable(s: &App) -> bool {
    offered(s) && s.screens.signin.account.email.is_some() && s.workspaces.iter().any(|w| w.cloud)
}

fn mine(s: &mut App) -> &mut State {
    &mut s.screens.signin.account
}

pub(super) fn heard(s: &mut App, event: &Event) {
    let mine = mine(s);
    match event {
        Event::Cloud { email, .. } => {
            mine.email.clone_from(email);
            mine.out = Out::No;
        }
        Event::AccountTakes(takes) => {
            if let Some(it) = &mut mine.deleting {
                it.takes = Some(takes.clone());
            }
        }
        Event::AccountDeleted(None) => {
            mine.deleting = None;
            s.toast = Some(Toast::new("Your fleetd account is deleted", ""));
        }
        Event::AccountDeleted(why) => {
            if let Some(it) = &mut mine.deleting {
                (it.busy, it.error) = (false, why.clone());
            }
        }
        _ => {}
    }
}

/// The page is left: a sign-in begun on it ends, as nobody would see it go on.
pub fn left(s: &mut App) {
    if !matches!(s.screens.signin.step, Step::Finishing) {
        stop(s);
    }
    let mine = mine(s);
    if mine.out == Out::Asked {
        mine.out = Out::No;
    }
    if mine.deleting.as_ref().is_some_and(|d| !d.busy) {
        mine.deleting = None;
    }
}

/// Its rows on the Account page; none in a build that can't sign in.
pub fn rows(s: &App, cx: &Cx<App>) -> Vec<El> {
    if !offered(s) {
        return Vec::new();
    }
    let rows = [Some(signed(s, cx)), deletable(s).then(|| delete(s, cx))];
    rows.into_iter().flatten().map(El::from).collect()
}

fn begun(s: &App) -> bool {
    !matches!(s.screens.signin.step, Step::Start | Step::Ended(_))
}

fn signed(s: &App, cx: &Cx<App>) -> Row {
    let signin = &s.screens.signin;
    let mine = &signin.account;
    let email = mine.email.as_deref();
    let line = match (&signin.step, email) {
        (Step::Finishing, _) => "Connecting your workspaces…".into(),
        (Step::Waiting(_), _) => "Continue in your browser.".into(),
        (_, None) => "Not signed in.".into(),
        (_, Some(_)) => match hosted(s) {
            Some(names) => format!("Signed in. fleetd hosts {names} for this account."),
            None => "Signed in.".into(),
        },
    };
    // Sign in and Cancel are one to the keyboard, which stays where it was pressed.
    let control = if matches!(signin.step, Step::Waiting(_)) {
        words_button(cx, "hubs.account.in", "Cancel", Tone::Quiet, true, |s: &mut App| stop(s))
    } else if email.is_none() {
        // Not while its workspaces connect: a second one would start under it.
        let go = |s: &mut App| begin(s);
        kit::button(cx, "hubs.account.in", "Sign in", Kind::Primary, go).disabled(begun(s)).into()
    } else {
        let going = mine.out == Out::Going;
        let words = if going { "Signing out…" } else { "Sign out…" };
        let ask = |s: &mut App| self::mine(s).out = Out::Asked;
        let out = kit::button(cx, "hubs.account.out", words, Kind::Secondary, ask);
        out.busy(going).disabled(begun(s)).into()
    };
    let mut out = setting(cx, email.unwrap_or("fleetd cloud")).reveal("hubs.account.signin");
    if email.is_none() {
        out = out.hint(
            "fleetd runs your workspace for you, and its agents run on fleetd's computers or your own. Signing in adds \
             your fleetd cloud workspaces to this app.",
        );
    }
    out = out.says(Tone::Quiet, line).control(control);
    let t = theme::of(cx);
    let note = |words: String, color, role: &'static str| {
        kit::said(t, &words, theme::sm(), color).wrap().role(role)
    };
    if let Step::Ended(why) = &signin.step {
        out = out.below(if super::no_error(why) {
            note(said(why), t.quiet, "status")
        } else {
            note(said(why), t.danger, "alert")
        });
    }
    if email.is_some() {
        for (_, why) in &signin.missed {
            out = out.below(note(said(why), t.warning, "status"));
        }
    }
    if begun(s) && let Some(line) = super::keyring_asks(s, cx) {
        out = out.below(line);
    }
    out
}

fn delete(s: &App, cx: &Cx<App>) -> Row {
    let can = !begun(s) && s.screens.signin.account.out != Out::Going;
    let ask = |s: &mut App| {
        let mine = mine(s);
        (mine.deleting, mine.typed) = (Some(Deleting::default()), TextEdit::new(""));
        s.send(Command::AccountLook);
    };
    setting(cx, "Delete account")
        .reveal("hubs.account.delete")
        .hint("Deletes your fleetd account and everything of yours in it, for good.")
        .control(words_button(cx, "hubs.account.delete.ask", "Delete account…", Tone::Danger, can, ask))
}

/// The account's workspaces in this app, by name.
fn hosted(s: &App) -> Option<String> {
    let names: Vec<&str> = s.workspaces.iter().filter(|w| w.cloud).map(|w| &*w.name).collect();
    (!names.is_empty()).then(|| list(&names))
}

/// "A, B and C".
fn list(names: &[&str]) -> String {
    match names {
        [all @ .., last] if !all.is_empty() => format!("{} and {last}", all.join(", ")),
        _ => names.concat(),
    }
}

/// What stands over Settings.
pub fn ask(s: &App, cx: &Cx<App>) -> Option<El> {
    let signin = &s.screens.signin;
    if let Some(it) = &signin.account.deleting {
        return Some(sure(cx, it, &signin.account));
    }
    if signin.account.out == Out::Asked {
        return Some(out(s, cx));
    }
    let (title, words, no, yes) = match &signin.step {
        Step::Invited { invitations, at, .. } => {
            let it = invitations.get(*at)?;
            let no = kit::button(cx, "hubs.account.later", "Not now", Kind::Secondary, |s: &mut App| answer(s, false));
            let yes = kit::button(cx, "hubs.account.join", "Join", Kind::Primary, |s: &mut App| answer(s, true));
            (invitation_title(it), invitation_line(it), no, yes)
        }
        Step::NoTeam(email) => {
            let no = |s: &mut App| finish(s, Vec::new(), false);
            let yes = |s: &mut App| finish(s, Vec::new(), true);
            let no = kit::button(cx, "hubs.account.later", "Not now", Kind::Secondary, no);
            let yes = kit::button(cx, "hubs.account.make", "Make a workspace", Kind::Primary, yes);
            ("No workspace yet".into(), no_team_line(email), no, yes)
        }
        _ => return None,
    };
    let close = |s: &mut App| match &s.screens.signin.step {
        Step::Invited { .. } => answer(s, false),
        Step::NoTeam(_) => finish(s, Vec::new(), false),
        _ => {}
    };
    Some(asks(cx, "hubs.account.asks", title, Some(words), Vec::new(), [no.into(), yes.into()], close))
}

fn asks(
    cx: &Cx<App>,
    key: &str,
    title: String,
    words: Option<String>,
    body: Vec<El>,
    foot: [El; 2],
    close: fn(&mut App),
) -> El {
    let d = Dialog {
        title,
        words,
        body,
        foot: foot.into(),
        width: 520.0,
    };
    dialog(cx, key, d, close)
}

fn out(s: &App, cx: &Cx<App>) -> El {
    let names = hosted(s).unwrap_or_else(|| "your fleetd workspaces".into());
    let words = format!(
        "This app signs out of {names} and stops showing their work. Agents keep running, and your own workspaces stay as \
         they are."
    );
    let close = |s: &mut App| mine(s).out = Out::No;
    let go = |s: &mut App| {
        mine(s).out = Out::Going;
        s.send(Command::AccountOut);
    };
    let foot = [
        kit::button(cx, "hubs.account.out.cancel", "Cancel", Kind::Secondary, close).into(),
        kit::button(cx, "hubs.account.out.sure", "Sign out", Kind::Danger, go).into(),
    ];
    asks(cx, "hubs.account.out.ask", "Sign out of fleetd?".into(), Some(words), Vec::new(), foot, close)
}

const TYPED: &str = "hubs.account.typed";

/// Delete account's one question: what goes, then the account's address typed back, which the cloud checks too.
fn sure(cx: &Cx<App>, it: &Deleting, mine: &State) -> El {
    let (edit, email) = (&mine.typed, mine.email.as_deref().unwrap_or_default());
    let t = theme::of(cx);
    let close = |s: &mut App| {
        let mine = self::mine(s);
        if mine.deleting.as_ref().is_some_and(|d| !d.busy) {
            mine.deleting = None;
        }
    };
    let line = |words: &str, color| text(words).font(theme::md()).color(color).wrap();
    let mut body = Vec::new();
    let mut may = false;
    match &it.takes {
        None => body.push(line("Loading…", t.quiet).role("status")),
        Some(Err(why)) => body.push(line(&said(why), t.danger).role("alert")),
        Some(Ok(takes)) => match blocked(takes) {
            Some(why) => body.push(line(&why, t.warning).role("status")),
            None => {
                may = true;
                let one = |words: &String| {
                    let words = line(words, t.text).min_w(0.0).shrink();
                    let dot = el().size(5.0, 5.0).radius(radius::PILL).fill(t.text);
                    let dot = row().size(16.0, 20.0).shrink_by(0.0).items_center().pl(3.0).child(dot);
                    row().w_full().items_start().role("listitem").child(dot).child(words)
                };
                body.push(col().w_full().gap(4.0).role("list").children(lines(takes).iter().map(one)));
                let label = format!("Type {email} to confirm");
                let field = input(cx, TYPED, &label, edit, false, typed).w_full().disabled(it.busy);
                let label = text(label).font(theme::md().strong()).color(t.text).wrap_anywhere().a11y_hidden();
                body.push(col().w_full().gap(4.0).child(label).child(field));
            }
        },
    }
    if let Some(why) = &it.error {
        let fix = why.fix.as_deref().map(|fix| line(fix, t.quiet));
        body.push(col().w_full().role("alert").child(line(&why.message, t.danger)).children(fix));
    }
    let go = |s: &mut App| {
        let mine = self::mine(s);
        let Some(it) = &mut mine.deleting else { return };
        (it.busy, it.error) = (true, None);
        let typed = mine.typed.text.trim().to_owned();
        s.send(Command::AccountDelete(typed));
    };
    let words = if it.busy { "Deleting…" } else { "Delete account" };
    let can = may && same(&edit.text, email);
    let foot = [
        kit::button(cx, "hubs.account.delete.cancel", "Cancel", Kind::Secondary, close).disabled(it.busy).into(),
        kit::button(cx, "hubs.account.delete.sure", words, Kind::Danger, go).busy(it.busy).disabled(!can).into(),
    ];
    let title = "Delete your fleetd account?".into();
    asks(cx, "hubs.account.deleting", title, Some("This can't be undone.".into()), body, foot, close)
}

fn typed(s: &mut App) -> &mut TextEdit {
    &mut mine(s).typed
}

/// As the cloud compares them.
fn same(typed: &str, email: &str) -> bool {
    let typed = typed.trim();
    !typed.is_empty() && typed.to_lowercase() == email.trim().to_lowercase()
}

/// Why it can't go ahead yet, and what to do.
fn blocked(takes: &AccountTakes) -> Option<String> {
    let names: Vec<&str> = takes.blocked.iter().map(|n| &**n).collect();
    let has = if names.len() == 1 { "has" } else { "have" };
    (!names.is_empty()).then(|| {
        format!(
            "You're the only owner of {}, which {has} other members. Make someone else an owner there, or delete the \
             workspace, then delete your account.",
            list(&names)
        )
    })
}

/// What goes, a line each, in the order it happens.
fn lines(takes: &AccountTakes) -> Vec<String> {
    let mut out = Vec::new();
    if !takes.leaves.is_empty() {
        let names: Vec<&str> = takes.leaves.iter().map(|n| &**n).collect();
        out.push(format!("You leave {}.", list(&names)));
    }
    let gone = &takes.deletes;
    let names: Vec<&str> = gone.iter().map(|d| &*d.name).collect();
    match names[..] {
        [] => {}
        [one] => out.push(format!(
            "{one} is deleted with it, as you're its only member: its bots, chats, memory and vault go for good."
        )),
        _ => out.push(format!(
            "{} are deleted with it, as you're their only member: their bots, chats, memory and vault go for good.",
            list(&names)
        )),
    }
    for it in gone.iter().filter(|d| d.plan.is_some()) {
        out.push(format!("Your plan on {} stops now, with no refund for the rest of the month.", it.name));
    }
    for it in gone.iter().filter(|d| d.credits > 0) {
        let (whole, cents) = (it.credits / 100, it.credits % 100);
        out.push(format!("${whole}.{cents:02} of credits left on {} will be lost.", it.name));
    }
    if gone.iter().any(|d| d.refundable) {
        out.push(
            "Bought some in the last 14 days? Write to support@fleetd.dev for a refund before you delete.".into(),
        );
    }
    // It paid, or a plan or an older cloud says that it may have.
    let paid = |d: &Taken| d.paid != Some(false) || d.plan.is_some();
    if gone.iter().any(paid) {
        out.push(
            "Download your invoices from Manage billing first: after this only support can send them.".into(),
        );
    }
    out.push("Your sign-in and its history are erased. Billing records the law requires are kept.".into());
    out
}
