//! The person's own 1Password, a row of Settings › Account: a token of a service account, which the workspace's
//! machines keep encrypted, and what a test with it said.

use link::calls::approvals::words::boxes;
use link::calls::vault::{Ask, Holds, Secret, Token, Tried, What};
use link::model::Trouble;
use rune::{Cx, El, TextEdit, Tx, col, el, row, text};

use super::fields::{let_go, masked};
use super::{Body, Sheet, Sheeted, dialog, has_vault, list, machine, model};
use crate::State as App;
use crate::kit::field::field;
use crate::kit::{self, Kind};
use crate::screens::settings::parts::{
    Entry, Kept, Tone, entry, live, more_button, notice, said, web_link,
};
use crate::{theme, words};

const ACCOUNTS: &str =
    "https://start.1password.com/developer-tools/infrastructure-secrets/serviceaccount/";

/// fleetd's own computers, among the machines that keep the token.
const HOSTED: &str = "hosted";

pub struct State {
    pub token: Kept<Option<Token>>,
    /// The form for a token is open.
    form: bool,
    typed: TextEdit,
    saving: bool,
    testing: bool,
    /// What the last test here said, newer than the workspace's word.
    tried: Option<Result<Tried, String>>,
    trouble: Option<String>,
}

impl Default for State {
    fn default() -> Self {
        State {
            token: Kept::default(),
            form: false,
            typed: masked(),
            saving: false,
            testing: false,
            tried: None,
            trouble: None,
        }
    }
}

impl State {
    /// Another page is on show, or the token is gone. A test that is out goes on.
    pub fn leave(&mut self) {
        self.shut();
        (self.tried, self.trouble) = (None, None);
    }

    fn shut(&mut self) {
        self.form = false;
        let_go(&mut self.typed);
    }
}

fn typed(s: &mut App) -> &mut TextEdit {
    &mut s.screens.vault.own.typed
}

fn test(s: &mut App) {
    let own = &mut s.screens.vault.own;
    if !own.testing {
        (own.testing, own.trouble) = (true, None);
        s.send(Ask::TestToken.into());
    }
}

fn save(s: &mut App, _: &mut Tx) {
    let to: Vec<_> = boxes(&s.machines)
        .into_iter()
        .map(|(id, key)| Holds { name: machine(s, &id), machine: id, key })
        .collect();
    let own = &mut s.screens.vault.own;
    let token = Secret::new(own.typed.text.trim());
    if own.saving || token.is_empty() {
        return;
    }
    if to.is_empty() {
        own.trouble = Some("No machine of this workspace can keep a token yet. Add one first.".into());
        return;
    }
    (own.saving, own.trouble) = (true, None);
    s.send(Ask::SetToken { token, to }.into());
}

pub fn saved(s: &mut App, why: Option<Trouble>) {
    let own = &mut s.screens.vault.own;
    own.saving = false;
    match why {
        Some(why) => own.trouble = Some(said(&why)),
        None => {
            own.shut();
            test(s);
        }
    }
}

pub fn tested(s: &mut App, got: Result<Tried, Trouble>) {
    let own = &mut s.screens.vault.own;
    own.testing = false;
    own.tried = Some(got.map_err(|why| said(&why)));
}

/// What a test said, and whether all is well.
fn verdict(s: &App, it: &Tried, h24: bool) -> (bool, String) {
    let at = format!("on {}, {}", machine(s, &it.machine), words::when(it.at.0, super::now(s), h24));
    if !it.ok {
        let why = it.error.as_deref().unwrap_or("1Password said nothing").trim();
        return (false, format!("Failed {at}: {}.", why.trim_end_matches('.')));
    }
    match &it.vaults[..] {
        [] => {
            let fix = "Give the service account access to the vault with your logins.";
            (false, format!("It reads no vault ({at}). {fix}"))
        }
        [one] => (true, format!("Reads {one}")),
        all => {
            let fix = "Use a service account that reads only that vault.";
            let all = model::and(all.to_vec());
            (false, format!("It can read {all}, more than the vault for fleetd. {fix}"))
        }
    }
}

fn kept_on(s: &App, it: &Token) -> String {
    let named = |id: &String| match id.as_str() {
        HOSTED => "fleetd's computers".into(),
        id => machine(s, id),
    };
    let mut all: Vec<_> = it.sealed.iter().map(|h| named(&h.machine)).collect();
    all.sort();
    match all.is_empty() {
        true => "Stored encrypted on no machine yet.".into(),
        false => format!("Stored encrypted on {}.", model::and(all)),
    }
}

/// In the card of what the person is connected to.
pub fn account(s: &App, cx: &mut Cx<App>) -> Option<El> {
    let own = &s.screens.vault.own;
    let hint = match has_vault(s) {
        true => {
            "Optional: a place to import logins, cards and addresses from into the workspace vault. Agents fill from the \
             vault, never from 1Password; your leads can search it and offer you items to import."
        }
        false => {
            "The logins your agents sign in to sites with, in the orders you start. They name a 1Password item and \
             fleetd types the value in; no agent ever sees it."
        }
    };
    let plain = |line: &str| -> El {
        named(cx, Tone::Quiet).hint(hint).line(line).into()
    };
    let out = match (&own.token.last, &own.token.trouble) {
        (Some(token), _) => token_row(s, cx, token.as_ref(), hint),
        (None, Some(why)) if why.code == "not_found" => plain(
            "This workspace reads 1Password only with a bot's OP_SERVICE_ACCOUNT_TOKEN variable. Update fleetd on the \
             workspace to save your own.",
        ),
        (None, Some(why)) if why.code == "forbidden" => {
            plain("This device isn't signed in as a person. Pair the app as yourself to set it up.")
        }
        (None, Some(why)) => {
            let again = |s: &mut App| s.send(Ask::Read(What::Token).into());
            let button = kit::button(cx, "onepassword.again", "Try again", Kind::Secondary, again);
            let words = format!("Couldn't read it: {}", said(why));
            let row = named(cx, Tone::Danger).hint(hint);
            row.below(notice(cx, Tone::Danger, words, Some(button.build()))).into()
        }
        (None, None) if !live(s) => {
            plain("Not connected. Connect to a workspace to set up 1Password.")
        }
        (None, None) => plain("Loading…"),
    };
    // Both names the search knows it by stand here.
    Some(el().key("onepassword").w_full().child(out))
}

fn named(cx: &Cx<App>, stands: Tone) -> Entry {
    entry(cx, "onepassword.token", "1Password").dot(stands)
}

fn token_row(s: &App, cx: &Cx<App>, token: Option<&Token>, hint: &str) -> El {
    let own = &s.screens.vault.own;
    let on = live(s) && !own.testing;
    let mut hint = format!(
        "{hint} The token is stored encrypted on the workspace's machines. Where a bot has its own 1Password token, that \
         one is used instead."
    );
    if let Some(token) = token {
        hint = format!("{hint} {}", kept_on(s, token));
    }
    let last = match &own.tried {
        Some(Ok(it)) => Some(verdict(s, it, cx.uses_24_hour_time())),
        Some(Err(why)) => Some((false, why.clone())),
        None => {
            let kept = token.and_then(|t| t.tried.as_ref());
            kept.map(|it| verdict(s, it, cx.uses_24_hour_time()))
        }
    };
    let bad = !own.testing && matches!((token, &last), (Some(_), Some((false, _))));
    let out = named(cx, if bad { Tone::Warning } else { Tone::Quiet }).hint(hint);
    let mut out = match (token, last) {
        _ if own.testing => out.line("Testing…"),
        (None, _) => out.line("Not set up"),
        (Some(_), None) => out.line("Service account"),
        (Some(_), Some((true, words))) => out.line(words),
        (Some(_), Some((false, words))) => out.below(notice(cx, Tone::Warning, words, None)),
    };
    let start = |s: &mut App| s.screens.vault.own.form = true;
    match token {
        None if own.form => {}
        None => {
            let button = kit::button(cx, "onepassword.setup", "Set up", Kind::Secondary, start);
            out = out.control(button.disabled(!on));
        }
        Some(_) => {
            let more = more_button(cx, "onepassword.more", "1Password", move |s: &App| {
                let off = !live(s) || s.screens.vault.own.testing;
                let replace = kit::item("Replace token", |s: &mut App, _: &mut Tx| {
                    s.screens.vault.own.form = true;
                });
                let remove = kit::item("Remove", |s: &mut App, _: &mut Tx| {
                    s.screens.vault.sheet(Body::RemoveToken);
                });
                vec![
                    kit::item("Test", |s: &mut App, _: &mut Tx| test(s)).disabled(off).into(),
                    replace.disabled(off).into(),
                    remove.disabled(off).danger().into(),
                ]
            });
            out = out.control(more);
        }
    }
    if own.form {
        out = out.below(form(s, cx));
    }
    if let Some(why) = &own.trouble {
        out = out.below(notice(cx, Tone::Danger, why.clone(), None));
    }
    out.into()
}

fn form(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let own = &s.screens.vault.own;
    let steps = [
        "1. Make a vault for fleetd with only the logins and card your agents may use.",
        "2. Make a service account that reads only that vault.",
        "3. Paste its token below. 1Password shows it once; it starts with ops_.",
    ];
    let step = |words: &str| text(words).font(theme::sm()).color(t.text).wrap().role("listitem");
    let token = field(cx, "onepassword.field", "Token", &own.typed, typed);
    let token = token.mono().placeholder("ops_…").autofocus().disabled(own.saving).on_submit(save);
    let words = if own.saving { "Saving…" } else { "Save and test" };
    let go = kit::button(cx, "onepassword.save", words, Kind::Primary, save).busy(own.saving);
    let cancel = kit::button(cx, "onepassword.cancel", "Cancel", Kind::Ghost, |s: &mut App| {
        let own = &mut s.screens.vault.own;
        own.shut();
        own.trouble = None;
    });
    let ready = live(s) && !own.typed.text.trim().is_empty();
    let foot = row().gap(8.0).child(go.disabled(!ready).build());
    col()
        .w_full()
        .items_start()
        .gap(12.0)
        .pt(8.0)
        .child(col().gap(4.0).role("list").label("Setting it up").children(steps.map(step)))
        .child(web_link(cx, "onepassword.link", "1Password › Service accounts", ACCOUNTS))
        .child(token.build())
        .child(foot.child(cancel.disabled(own.saving).build()))
}

pub fn remove(cx: &Cx<App>, sheet: &Sheet) -> El {
    let words = "Every machine deletes it. Agents started after this fill in logins only where their bot has its own \
                 1Password token (OP_SERVICE_ACCOUNT_TOKEN).";
    let it = Sheeted {
        title: "Remove your 1Password token?".into(),
        words: Some(words.into()),
        body: Vec::new(),
        verb: ("Remove", "Removing…"),
        kind: Kind::Danger,
        ready: true,
        width: super::FORM,
    };
    dialog(cx, sheet, it, |s, _| list::waits(s, Ask::RemoveToken))
}
