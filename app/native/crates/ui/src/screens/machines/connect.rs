//! A provider's key: typed in its own row, sealed for the workspace and sent, and nowhere else. It is shown as dots.

use link::calls::machines::{Act, Ask};
use link::seal::Secret;
use rune::{Cx, El, TextEdit, Tx, col, row};

use super::places::named;
use super::{begin, busy, failed};
use crate::State as App;
use crate::kit::{self, Kind};
use crate::screens::admin::line_input;
use crate::screens::settings::parts::{Tone, live, notice};
use crate::theme;

/// The provider that is being connected, and its key as far as it is typed.
pub(super) struct Mine {
    of: Option<String>,
    key: TextEdit,
}

impl Default for Mine {
    fn default() -> Self {
        Mine { of: None, key: TextEdit::new("").secure() }
    }
}

impl Mine {
    pub fn asks(&self, provider: &str) -> bool {
        self.of.as_deref() == Some(provider)
    }
    #[cfg(test)]
    pub fn typed(&self) -> usize {
        self.key.text.len()
    }
}

pub(super) fn open(s: &mut App, tx: &mut Tx, provider: &str) {
    let mine = &mut s.screens.machines;
    mine.failed.retain(|(a, _)| !matches!(a, Act::Connect(_)));
    mine.connects = Mine { of: Some(provider.into()), ..Mine::default() };
    // Whatever had the keyboard gives it up: a key must never land in a field that shows it.
    tx.focus_when_shown("provider.key", tx.by_keys());
}

/// Connected: what was typed goes. A key that wasn't taken stays, to be put right.
pub(super) fn done(mine: &mut Mine, act: &Act, good: bool) {
    if good && matches!(act, Act::Connect(p) if mine.asks(p)) {
        *mine = Mine::default();
    }
}

pub(super) fn form(s: &App, cx: &Cx<App>, to: &str, provider: &str) -> El {
    let mine = &s.screens.machines.connects;
    let of = |a: &Act| matches!(a, Act::Connect(p) if p == provider);
    let going = busy(s, of);
    let label = format!("{} API key", named(provider));
    let field = line_input(cx, "provider.key", &label, &mine.key, |s| &mut s.screens.machines.connects.key);
    let field = field.font(theme::xs().mono().lh(20.0)).placeholder(label, theme::of(cx).faint);
    let send = {
        let (to, provider) = (to.to_string(), provider.to_string());
        move |s: &mut App, _: &mut Tx| save(s, &to, &provider)
    };
    let ready = live(s) && !going && !mine.key.text.trim().is_empty();
    let field = field.disabled(going).on_submit(send.clone()).grow(1.0).min_w(0.0);
    let words = if going { "Connecting…" } else { "Connect" };
    let connect = kit::button(cx, "provider.connect", words, Kind::Primary, send).disabled(!ready);
    let cancel = |s: &mut App| s.screens.machines.connects = Mine::default();
    let cancel = kit::button(cx, "provider.cancel", "Cancel", Kind::Quiet, cancel).disabled(going);
    let line = row().w_full().items_center().gap(8.0).child(field).child(connect.build()).child(cancel.build());
    let not = failed(s, of).map(|why| notice(cx, Tone::Danger, why, None));
    col().w_full().gap(8.0).child(line).children(not)
}

/// From the field into the seal; nothing else has it.
fn save(s: &mut App, to: &str, provider: &str) {
    let mine = &mut s.screens.machines;
    let typed = &mine.connects.key.text;
    if typed.trim().is_empty() {
        return;
    }
    let ask = Ask::Connect {
        to: to.into(),
        provider: provider.into(),
        key: Secret::new(typed),
    };
    if begin(mine, &Act::Connect(provider.into())) {
        s.send(ask.into());
    }
}
