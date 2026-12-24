//! What only owners and admins have: people, usage, billing, the audit log. Pages of Settings.
//!
//! What a page shows is read while it is on show (`State::tick` tells the link which), and a change is an [`Act`]: on its
//! way it is in `busy`, and what went wrong with it stands at its own row until it is tried again.

mod audit;
pub(crate) mod billing;
mod browser;
mod limits;
pub(crate) mod money;
pub(crate) mod people;
mod share;
mod signin;
#[cfg(test)]
mod tests;
mod usage;

pub(crate) use self::usage::model::ago;

use link::calls::admin::{Act, Ask, Heard, Of, Once, What};
use link::calls::admin::{Billing, EmailInvite, Github, Link, Pause, People, RunsOn, SignIn};
use link::model::{BotId, Command, Trouble};
use rune::{Cx, El, TextEdit, Tx, row, text, text_input};

use super::Part;
use super::settings::parts::{Kept, Leaf, Row, Tone, notice, said};
use super::settings::{self, Page, admin, cloud};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, Kind, Toast};
use crate::kit::menu::{At, Item, Menu};
use crate::theme::{self, QUICK, radius};

#[derive(Default)]
pub struct State {
    /// What the link was told is on show.
    shows: &'static [What],
    people: Kept<People>,
    claude: Vec<RunsOn>,
    github: Option<Vec<Github>>,
    pauses: Vec<Pause>,
    invites: Kept<Vec<EmailInvite>>,
    billing: Kept<Billing>,
    signin: Kept<SignIn>,
    browser: browser::Mine,
    share: share::Mine,
    usage: usage::Mine,
    audit: audit::Mine,
    /// On their way.
    busy: Vec<Act>,
    failed: Vec<(Act, Trouble)>,
    over: Option<Over>,
    /// In the dialog's field.
    typed: TextEdit,
    /// Return or its button was pressed with something wrong in it.
    tried: bool,
    /// In Billing's own field, while it is edited.
    cap: Option<TextEdit>,
    /// The same of a bot's limit, on its page.
    limit: Option<(String, TextEdit)>,
    /// What is bought next is for a business.
    business: bool,
    /// Whose Copy was pressed, and when.
    copied: Option<(&'static str, i64)>,
    /// Whether this workspace has a Billing at all was asked, by its id.
    asked: Option<String>,
    /// For the browser, which only a frame can open.
    opens: Option<Once>,
}

/// The dialog over Settings.
#[derive(Clone, Debug, PartialEq)]
pub(super) enum Over {
    Invite { admin: bool },
    /// The link just made, shown this once.
    Made(Link),
    Email { admin: bool, sent: Option<String> },
    /// Of a person, by their id.
    Owner(String),
    Remove(String),
    Limit(String),
    Delete,
}

const COPIED_MS: i64 = 2000;

const PEOPLE: &[What] = &[What::People, What::Claude, What::Github, What::Pauses];
const TEAM: &[What] = &[
    What::People,
    What::Claude,
    What::Github,
    What::Pauses,
    What::Invites,
    What::Billing,
    What::SignIn,
];

/// What the page on show reads.
fn shows(s: &App) -> &'static [What] {
    let settings = &s.screens.settings;
    if !settings.open {
        return &[];
    }
    match settings.page {
        Page::People if cloud(s) => TEAM,
        Page::People => PEOPLE,
        Page::SignIn => &[What::SignIn],
        // Who may delete the workspace, at its foot.
        Page::Billing => &[What::Billing, What::People],
        // The people, for what Billing's foot has where there is no Billing.
        Page::Usage => &[What::Usage, What::Slow, What::People],
        // The people and the bots are what it is narrowed to.
        Page::Audit => &[What::Audit, What::Ran, What::People],
        Page::Browser => &[What::Browser],
        Page::Share => &[What::Shares],
        // On a machine's own page.
        Page::Machines => &[What::Pauses],
        // A bot's own limit, and the person's.
        Page::Rules | Page::Account if cloud(s) => &[What::Billing],
        _ => &[],
    }
}

impl Part for State {
    fn tick(s: &mut App, _: f64, tx: &mut Tx) -> bool {
        let settings = &s.screens.settings;
        if settings.open && cloud(s) && admin(s) {
            // Billing is a page only once fleetd's computers are on for the workspace: what says so is read once.
            if s.screens.admin.asked.as_ref() != Some(&s.workspace) {
                s.screens.admin.asked = Some(s.workspace.clone());
                s.send(Ask::Read(What::Billing).into());
            }
            let off = s.screens.admin.billing.last.as_ref().is_some_and(|b| !money::on(b));
            if settings.page == Page::Billing && off {
                settings::show(s, Page::Usage);
            }
        }
        let now = shows(s);
        let mine = &mut s.screens.admin;
        if let Some(url) = mine.opens.take() {
            let _ = tx.open_url(&url.0);
        }
        let turned = mine.shows != now;
        if turned {
            mine.shows = now;
            (mine.over, mine.cap, mine.limit) = (None, None, None);
            mine.browser.clear();
            mine.share.clear();
            mine.usage.clear();
            mine.audit.clear();
            mine.failed.clear();
            if now.contains(&What::Usage) {
                s.send(Ask::Period(usage::days(s)).into());
            }
            if now.contains(&What::Audit) {
                audit::opens(s);
            }
            s.send(Ask::Show(now).into());
        }
        let other = now.contains(&What::Audit) && audit::tick(s);
        turned || other
    }

    /// Reads it again when the window is back in front: what these two show is also changed in the browser.
    fn front(s: &mut App, on: bool, _: &mut Tx) {
        let settings = &s.screens.settings;
        if on && settings.open && matches!(settings.page, Page::SignIn | Page::Billing) {
            again(s);
        }
    }

    fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
        if !s.screens.settings.open {
            return None;
        }
        let Some(over) = s.screens.admin.over.as_ref() else {
            return usage::layer(s, cx);
        };
        match over {
            Over::Invite { admin } => Some(people::inviting(s, cx, *admin)),
            Over::Made(link) => Some(people::made(s, cx, link)),
            Over::Email { admin, sent } => Some(people::emailing(s, cx, *admin, sent.as_deref())),
            Over::Owner(id) => people::owning(s, cx, id),
            Over::Remove(id) => people::removing(s, cx, id),
            Over::Limit(id) => limits::dialog(s, cx, id),
            Over::Delete => Some(billing::deleting(s, cx)),
        }
    }
}

/// What the link says.
pub(crate) fn heard(s: &mut App, heard: Heard) {
    let mine = &mut s.screens.admin;
    match heard {
        Heard::People(got) => mine.people.heard(got),
        Heard::Claude(all) => mine.claude = all,
        Heard::Github(all) => mine.github = all,
        Heard::Pauses(all) => mine.pauses = all,
        Heard::Invites(got) => mine.invites.heard(got),
        Heard::Billing(got) => mine.billing.heard(*got),
        Heard::SignIn(got) => mine.signin.heard(got),
        // Closed meanwhile: it opens all the same, as this is the only time the link is shown.
        Heard::Invited(link) => mine.over = Some(Over::Made(link)),
        Heard::Browser(got) => mine.browser.kept.heard(*got),
        Heard::Shares(got) => mine.share.kept.heard(got),
        Heard::Usage(got) => mine.usage.heard(*got),
        Heard::Slow(slow) => mine.usage.slow(slow),
        Heard::Audit(got) => mine.audit.heard(got),
        Heard::Exported(got) => audit::exported(s, got),
        Heard::Ran(got) => mine.audit.ran(got),
        Heard::Older(got) => mine.audit.older(got),
        Heard::Page(url) => mine.opens = Some(url),
        Heard::Stopped { again } => {
            let more = match again {
                true => "Nothing answers on its port. Restart it from its card in the chat.",
                false => "Nothing answers on its port. Ask the agent to share it again.",
            };
            s.toast = Some(Toast::new("Preview stopped", more).bad());
        }
        Heard::Done(act, why) => done(s, act, why),
    }
}

fn done(s: &mut App, act: Act, why: Option<Trouble>) {
    let mine = &mut s.screens.admin;
    mine.busy.retain(|a| *a != act);
    if browser::routes(&act) {
        browser::done(&mut mine.browser, &act, why.is_none());
    }
    if let Some(why) = why {
        if let Act::Open(_) = act {
            s.toast = Some(Toast::new("The preview didn't open", said(&why)).bad());
        } else if matches!(act, Act::Buy { .. } | Act::Portal | Act::Domain | Act::Resume(_)) {
            let fix = why.fix.unwrap_or_default();
            s.toast = Some(Toast::new(why.message, fix).bad());
        } else {
            mine.failed.push((act, why));
        }
        return;
    }
    // As it is now, before the workspace says so again: nothing on show steps back meanwhile.
    match &act {
        Act::Role { person, role } => {
            let all = mine.people.last.iter_mut().flat_map(|all| &mut all.people);
            all.filter(|p| p.id == *person).for_each(|p| p.role = role.clone());
        }
        Act::Require(way) => {
            if let Some(it) = &mut mine.signin.last {
                it.require = way.clone();
            }
        }
        Act::DomainJoin(on) => {
            if let Some(it) = &mut mine.signin.last {
                it.join = *on;
            }
        }
        Act::Cap(_) | Act::Limit { .. } | Act::Warnings(_) => {
            if let Some(b) = &mut mine.billing.last {
                limits::kept(b, &act);
            }
            match &act {
                Act::Cap(_) => mine.cap = None,
                Act::Limit { of: Of::Bot(_), .. } => mine.limit = None,
                _ => {}
            }
        }
        _ => share::done(&mut mine.share, &act),
    }
    match (&act, &mine.over) {
        (Act::Email { to, .. }, Some(Over::Email { admin, .. })) => {
            let (admin, sent) = (*admin, Some(to.clone()));
            mine.over = Some(Over::Email { admin, sent });
            type_in(mine, "");
        }
        (Act::Remove(id), Some(Over::Remove(on))) if id == on => mine.over = None,
        (Act::Limit { .. }, Some(Over::Limit(_))) => mine.over = None,
        // Its key opens nothing now: this app forgets it, as leaving it does.
        (Act::Delete(_), _) => {
            mine.over = None;
            let id = s.workspace.clone();
            let name = s.workspaces.iter().find(|w| w.id == id).map_or("The workspace", |w| &w.name);
            s.toast = Some(Toast::new(format!("{name} deleted"), ""));
            s.send(Command::Remove(id));
        }
        (Act::Resume(_), _) => {
            s.toast = Some(Toast::new("Work goes on there", "").good());
        }
        _ => {}
    }
}

/// Asks for a change, once.
fn act(s: &mut App, act: Act) {
    if begin(&mut s.screens.admin, &act) {
        s.send(Ask::Do(act).into());
    }
}

/// It is on its way from now on; false when it was already.
fn begin(mine: &mut State, act: &Act) -> bool {
    if mine.busy.contains(act) {
        return false;
    }
    let kind = std::mem::discriminant(act);
    mine.failed.retain(|(a, _)| std::mem::discriminant(a) != kind);
    mine.busy.push(act.clone());
    true
}

/// Reads what is on show once more.
fn again(s: &mut App) {
    s.send(Ask::Show(s.screens.admin.shows).into());
}

fn busy(s: &App, of: impl Fn(&Act) -> bool) -> bool {
    s.screens.admin.busy.iter().any(of)
}

/// Ends a machine's usage pause, for another part's button; and whether that is on its way.
pub(crate) fn resume(s: &mut App, machine: &str) {
    act(s, Act::Resume(machine.into()));
}
pub(crate) fn resuming(s: &App, machine: &str) -> bool {
    busy(s, |a| matches!(a, Act::Resume(m) if m == machine))
}

/// The workspace's money is what stops its bots on fleetd's computers.
pub(crate) fn unpaid(s: &App) -> bool {
    let bill = s.screens.admin.billing.last.as_ref();
    bill.and_then(billing::stands).is_some_and(|(tone, ..)| tone == Tone::Danger)
}

/// Why the last such change isn't made, as one line.
fn failed(s: &App, of: impl Fn(&Act) -> bool) -> Option<String> {
    let mut all = s.screens.admin.failed.iter();
    all.find(|(a, _)| of(a)).map(|(_, why)| said(why))
}

fn over(s: &mut App, over: Over, typed: &str) {
    let mine = &mut s.screens.admin;
    mine.failed.clear();
    type_in(mine, typed);
    mine.over = Some(over);
}

fn type_in(mine: &mut State, words: &str) {
    mine.typed = TextEdit::new(words);
    mine.tried = false;
}

fn shut(s: &mut App) {
    s.screens.admin.over = None;
}

/// A dialog's last word on what went wrong, over its buttons.
fn wrong(cx: &Cx<App>, why: Option<String>) -> Option<El> {
    why.map(|why| notice(cx, Tone::Danger, why, None))
}

/// Why the row's last change isn't made, under it.
fn fail_line(cx: &Cx<App>, row: Row, why: Option<String>) -> Row {
    match why {
        Some(why) => row.below(notice(cx, Tone::Danger, format!("Not changed: {why}"), None)),
        None => row,
    }
}

/// Copies the words, and says so for a moment.
fn copy_button(s: &App, cx: &Cx<App>, key: &'static str, label: &str, words: &str) -> El {
    let until = match s.screens.admin.copied {
        Some((at, when)) if at == key => when + COPIED_MS,
        _ => 0,
    };
    let copied = cx.unix_ms() < until;
    if copied {
        cx.wake_at_unix(until);
    }
    let words = words.to_string();
    let press = move |s: &mut App, tx: &mut Tx| {
        tx.copy(&words);
        s.screens.admin.copied = Some((key, crate::now()));
    };
    let label = if copied { "Copied" } else { label };
    kit::button(cx, key, label, Kind::Secondary, press).build()
}

/// One of several in a setting's own box, as a page's rows have it.
pub(crate) fn boxed(
    cx: &Cx<App>,
    key: impl Into<String>,
    label: impl Into<String>,
    chosen: impl Into<String>,
    enabled: bool,
    items: impl Fn(&App) -> Vec<Item> + Clone + 'static,
) -> El {
    let t = theme::of(cx);
    let (key, label) = (key.into(), label.into());
    let out = opener(cx, key.clone(), label.clone(), chosen, enabled);
    let out = out.h(30.0).gap(8.0).pr(8.0).mr(0.0).fill(t.field_bg);
    let out = out.border(1.0, t.field_border);
    if !enabled {
        return out;
    }
    let out = out.hover_border(t.field_border_hover);
    out.on_press(move |s: &mut App| {
        s.menu = Some(Menu::new(At::Under(key.clone()), label.clone(), items.clone()));
    })
}

/// One of several, behind its button: `items` are its menu's.
pub(crate) fn select(
    cx: &Cx<App>,
    key: impl Into<String>,
    label: impl Into<String>,
    chosen: impl Into<String>,
    enabled: bool,
    items: impl Fn(&App) -> Vec<Item> + Clone + 'static,
) -> El {
    let (key, label) = (key.into(), label.into());
    let out = opener(cx, key.clone(), label.clone(), chosen, enabled);
    if !enabled {
        return out;
    }
    out.on_press(move |s: &mut App| {
        s.menu = Some(Menu::new(At::UnderEnd(key.clone()), label.clone(), items.clone()));
    })
}

fn opener(cx: &Cx<App>, key: String, label: String, chosen: impl Into<String>, enabled: bool) -> El {
    let t = theme::of(cx);
    let chosen = chosen.into();
    let color = if enabled { t.text } else { t.faint };
    let out = row().center().h(28.0).pl(10.0).pr(6.0).gap(4.0).radius(radius::SM);
    let out = out.key(key).role("combobox").label(label);
    let out = out.a11y_value(chosen.clone()).focusable(true).mr(-6.0);
    let out = out
        .child(text(chosen).font(theme::md()).color(color).truncate().min_w(0.0).shrink())
        .child(icon(&icons::CHEVRON_DOWN, 14.0, if enabled { t.quiet } else { t.faint }));
    if !enabled {
        return out.disabled(true);
    }
    out.hover(t.hover).hover_motion(QUICK, QUICK)
}

/// A field of one line for a row's end or under it, with no label of its own beside it.
pub(crate) fn line_input(
    cx: &Cx<App>,
    key: &'static str,
    label: &str,
    edit: &TextEdit,
    at: impl for<'a> Fn(&'a mut App) -> &'a mut TextEdit + 'static,
) -> El {
    let t = theme::of(cx);
    text_input(edit, theme::md())
        .key(key)
        .label(label)
        .single_line()
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .on_edit(at)
        .h(30.0)
        .px(10.0)
        .py(5.0)
        .radius(radius::SM)
        .fill(t.field_bg)
        .border(1.0, t.field_border)
        .hover_border(t.field_border_hover)
        .focus_border(t.field_border_focus)
}

/// Who is in the workspace.
pub fn people(s: &App, cx: &mut Cx<App>) -> Leaf {
    people::page(s, cx)
}

/// How they sign in, in the cloud.
pub fn signin(s: &App, cx: &mut Cx<App>) -> Leaf {
    signin::page(s, cx)
}

/// Which way the agents' browsers go out, in the cloud.
pub fn browser(s: &App, cx: &mut Cx<App>) -> Leaf {
    browser::page(s, cx)
}

/// Dev servers shared as links.
pub fn share(s: &App, cx: &mut Cx<App>) -> Leaf {
    share::page(s, cx)
}

/// Time and spend.
pub fn usage(s: &App, cx: &mut Cx<App>) -> Leaf {
    usage::page(s, cx)
}

/// The plan, credits and invoices, in the cloud.
pub fn billing(s: &App, cx: &mut Cx<App>) -> Leaf {
    billing::page(s, cx)
}

/// Who did what.
pub fn audit(s: &App, cx: &mut Cx<App>) -> Leaf {
    audit::page(s, cx)
}

/// Whether this person has a Billing here: fleetd's computers are on for the workspace, and they run it. Not until it has
/// said so.
pub(crate) fn sells(s: &App) -> bool {
    admin(s) && s.screens.admin.billing.last.as_ref().is_some_and(money::on)
}

/// A bot's own spend limit, a row for its Rules & access; nothing where there are none to set.
pub(crate) fn limit_of_bot(s: &App, cx: &mut Cx<App>, bot: &BotId) -> Vec<El> {
    limits::of_bot(s, cx, bot)
}

/// The person's own spend limit in the workspace on show, a line for Account; nothing while none is set for them. What it
/// says is read while Account is on show, as the rest here is.
pub fn account_limit(s: &App, cx: &Cx<App>) -> Option<El> {
    limits::of_mine(s, cx)
}
