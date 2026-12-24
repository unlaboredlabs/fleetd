//! Account: who the person is to their teammates, what they are signed in to, the workspaces this app is in and the
//! devices that act as them.

use link::calls::settings::{Ask, Heard};
use link::model::Event;
use rune::{Cx, El, Key, KeyEvent, TextEdit, Tx};

use super::parts::{Leaf, Tone, card, input, leaf, said, setting};
use super::{devices, workspaces};
use crate::State as App;
use crate::kit;
use crate::screens::{connections, models, signin, vault};
use crate::theme;

#[derive(Default)]
pub(super) struct State {
    name: Name,
    pub devices: devices::State,
    pub workspaces: workspaces::State,
}

/// The person's own name, as it is typed.
struct Name {
    edit: TextEdit,
    /// What the workspace calls them: the field follows it.
    saved: String,
    busy: bool,
    error: Option<String>,
}

impl Default for Name {
    fn default() -> Self {
        Name {
            edit: TextEdit::new(""),
            saved: String::new(),
            busy: false,
            error: None,
        }
    }
}

const NAME: &str = "general.name.field";
/// The workspace's own bound.
const NAME_MOST: usize = 80;

impl Name {
    fn follow(&mut self, name: &str) {
        if self.saved != name {
            *self = Name {
                edit: TextEdit::new(name),
                saved: name.into(),
                ..Name::default()
            };
        }
    }
    fn revert(&mut self) {
        self.edit = TextEdit::new(&self.saved);
        self.error = None;
    }
}

/// The page opens: what was read is asked again, what was half done is not there any more.
pub(super) fn opened(s: &mut App) {
    let (name, now) = (s.me.name.clone(), super::now(s));
    let mine = &mut s.screens.settings.account;
    mine.name.follow(&name);
    if !mine.name.busy {
        mine.name.revert();
    }
    mine.devices.fresh();
    mine.workspaces.fresh(now);
    s.send(Ask::Devices.into());
}

pub(super) fn told(s: &mut App, event: &Event) {
    if let Event::Workspaces { me, .. } = event {
        s.screens.settings.account.name.follow(&me.name);
    }
    workspaces::told(s, event);
}

pub(super) fn heard(s: &mut App, heard: Heard) {
    let mine = &mut s.screens.settings.account;
    match heard {
        Heard::About(_) => {}
        Heard::Devices(got) => mine.devices.devices(got),
        Heard::SignedOut(key, why) => mine.devices.signed_out(&key, why.as_ref()),
        Heard::Code(got) => mine.devices.code(got),
        Heard::Named(why) => {
            mine.name.busy = false;
            mine.name.error = why.as_ref().map(said);
        }
        Heard::Left(why) => workspaces::left(s, why),
        Heard::Restarting(got) => workspaces::restarting(s, got),
    }
}

pub(super) fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    if let Some(named) = workspaces::named(s, cx) {
        return named;
    }
    let profile: Vec<El> = name(s, cx).into_iter().chain(signin::account::rows(s, cx)).collect();
    let profile = (!profile.is_empty()).then(|| card(cx, "Profile").children(profile).into());
    let plans = models::account_plans(s, cx);
    let github = connections::account_github(s, cx);
    let vault = vault::account_1password(s, cx);
    let connected: Vec<El> = github.into_iter().chain(vault).collect();
    let connected = (!connected.is_empty()).then(|| card(cx, "Connected").children(connected).into());
    leaf()
        .children(profile)
        .children(plans)
        .children(connected)
        .child(workspaces::page(s, cx))
        .child(devices::page(s, cx))
}

/// What stands over the sheet.
pub(super) fn dialog(s: &App, cx: &Cx<App>) -> Option<El> {
    let own = devices::ask(s, cx).or_else(|| workspaces::ask(s, cx));
    let here = s.screens.settings.page == super::Page::Account;
    own.or_else(|| here.then(|| signin::account::ask(s, cx)).flatten())
}

/// Why a dialog's own act didn't work.
pub(super) fn wrong(cx: &Cx<App>, why: Option<&str>) -> Vec<El> {
    let t = theme::of(cx);
    let line = why.map(|why| kit::said(t, why, theme::sm(), t.danger).wrap().role("alert"));
    line.into_iter().collect()
}

/// Nothing when the workspace names no person.
fn name(s: &App, cx: &Cx<App>) -> Option<El> {
    if s.me.name.is_empty() {
        return None;
    }
    let it = &s.screens.settings.account.name;
    let title = match &s.workspaces[..] {
        [_, _, ..] => format!("Name on {}", workspaces::name(s)),
        _ => "Name".into(),
    };
    let field = input(cx, NAME, &title, &it.edit, it.error.is_some(), typed)
        .max_len(NAME_MOST)
        .w(240.0)
        .disabled(it.busy)
        .on_input_key(|s: &mut App, key: &KeyEvent, tx: &mut Tx| {
            match key.key {
                // Leaving saves, and there is nothing to save then.
                Key::Escape => s.screens.settings.account.name.revert(),
                Key::Enter => {}
                _ => return false,
            }
            tx.blur();
            true
        })
        .on_focus_change(|s: &mut App, on: bool, _: &mut Tx| {
            if !on {
                save(s);
            }
        });
    let mut row = setting(cx, title)
        .reveal("general.name")
        .hint("What your teammates and the leads call you.")
        .control(field);
    if let Some(why) = &it.error {
        row = row.says(Tone::Danger, why);
    }
    Some(row.into())
}

fn typed(s: &mut App) -> &mut TextEdit {
    &mut s.screens.settings.account.name.edit
}

fn save(s: &mut App) {
    let mine = &mut s.screens.settings.account.name;
    if mine.busy {
        return;
    }
    let typed = mine.edit.text.trim();
    if typed == mine.saved {
        return mine.revert();
    }
    (mine.busy, mine.error) = (true, None);
    let ask = Ask::Name(typed.into());
    s.send(ask.into());
}
