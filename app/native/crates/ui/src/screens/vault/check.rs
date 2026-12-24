//! The question a computer without Touch ID asks before a value is shown or copied, as today's app has it on Linux: a
//! dialog of the system's own, which no page and no agent's window can answer.

use link::calls::vault::Checked;
use rune::{MessageButton, MessageDialog, MessageResult};

use super::model::sentence;

const MORE: &str = "It's shown for 30 seconds, and a copy leaves the clipboard after a minute. Every reveal is in the \
                    vault's activity.";

/// What a dialog asks, in the words of today's app.
pub struct Question {
    pub title: String,
    pub more: &'static str,
    /// Its first button.
    pub verb: &'static str,
}

/// `what` as "copy Amazon's password".
pub fn question(what: &str) -> Question {
    let verb = if what.starts_with("copy") { "Copy" } else { "Show" };
    Question { title: format!("{}?", sentence(what)), more: MORE, verb }
}

/// Runs away from the window's thread and waits there for the answer.
pub fn ask(what: &str) -> Checked {
    let it = question(what);
    let dialog = MessageDialog::info(it.title)
        .detail(it.more)
        .button(MessageButton::default_action(it.verb))
        .button(MessageButton::cancel("Cancel"));
    said(dialog.try_show())
}

/// Only a press on the first button is a yes.
fn said(answer: MessageResult) -> Checked {
    match answer {
        MessageResult::Clicked(0) => Checked::Yes,
        MessageResult::Clicked(_) | MessageResult::Dismissed => Checked::No,
        MessageResult::Unsupported => Checked::Cant(
            "fleetd needs your computer's own dialog to ask you first. Install zenity or kdialog, then try again.",
        ),
    }
}

#[test]
fn only_a_clear_yes_is_one() {
    assert_eq!(said(MessageResult::Clicked(0)), Checked::Yes);
    assert_eq!(said(MessageResult::Clicked(1)), Checked::No);
    assert_eq!(said(MessageResult::Dismissed), Checked::No);
    assert!(matches!(said(MessageResult::Unsupported), Checked::Cant(_)));
}
