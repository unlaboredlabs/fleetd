//! What the link says, and where that leaves the person: the two ways in, and the ways they go wrong.

use std::sync::mpsc::{Receiver, channel};

use link::PROTOCOL;
use link::model::{Answers, AppPair, Cause, PairStart};

use super::*;
use crate::screens::trouble::gate;

const HERE: &str = "http://127.0.0.1:4790";

fn app(conn: Conn) -> (App, Receiver<Command>) {
    let (link, sent) = channel();
    let mut s = App {
        link: Some(link),
        ..App::default()
    };
    s.apply(Event::Cloud {
        available: true,
        email: None,
    });
    s.apply(Event::Conn(conn));
    (s, sent)
}

fn out() -> Conn {
    Conn::SignedOut { note: None }
}

fn live() -> Conn {
    Conn::Live {
        hub: HERE.into(),
        protocol: PROTOCOL,
    }
}

fn arrived(s: &mut App, invitations: usize, can_make: bool) {
    let one = Invitation {
        name: "Northwind".into(),
        invited_by: Some("ada@example.com".into()),
        role: "member".into(),
    };
    s.screens.signin.step = Step::Waiting(String::new());
    s.apply(Event::SignIn(SignInStep::Arrived {
        email: "robin@example.com".into(),
        invitations: vec![one; invitations],
        can_make,
    }));
}

#[test]
fn a_code_left_by_setup_pairs_once_with_nothing_typed() {
    let (mut s, sent) = app(out());
    assert_eq!(gate(&s), Some(Screen::SignIn));
    let found = Event::PairStart(PairStart {
        app_pair: Some(AppPair {
            hub: HERE.into(),
            expired: false,
        }),
        answers: Some(Answers {
            hub: HERE.into(),
            protocol: PROTOCOL,
            ..Answers::default()
        }),
        ..PairStart::default()
    });
    s.apply(found.clone());
    s.apply(found);
    assert!(matches!(sent.try_recv(), Ok(Command::PairAuto)));
    assert!(
        sent.try_recv().is_err(),
        "the window coming to the front again sends nothing more"
    );
}

#[test]
fn each_invitation_is_asked_about_and_only_a_yes_joins() {
    let (mut s, sent) = app(out());
    arrived(&mut s, 3, true);
    for yes in [true, false, true] {
        assert!(sent.try_recv().is_err());
        answer(&mut s, yes);
    }
    assert!(
        matches!(sent.try_recv(), Ok(Command::SignInFinish { join, make: false }) if join == [0, 2])
    );

    // No to all of them, and no workspace: one of their own is offered, never made by itself.
    arrived(&mut s, 1, true);
    answer(&mut s, false);
    assert!(matches!(&s.screens.signin.step, Step::NoTeam(email) if email == "robin@example.com"));
    assert!(sent.try_recv().is_err());
}

#[test]
fn a_sign_in_cancelled_here_connects_nothing_when_the_browser_comes_back() {
    let (mut s, sent) = app(out());
    arrived(&mut s, 0, false);
    assert!(matches!(sent.try_recv(), Ok(Command::SignInFinish { .. })));
    s.screens.signin.step = Step::Start;
    s.apply(Event::SignIn(SignInStep::Arrived {
        email: "robin@example.com".into(),
        invitations: Vec::new(),
        can_make: false,
    }));
    assert!(matches!(sent.try_recv(), Ok(Command::SignInDrop)));
}

#[test]
fn a_link_from_outside_fills_the_form_and_sends_nothing() {
    let (mut s, sent) = app(live());
    prefill(&mut s, "http://devbox:4790", "ABCD-2345");
    assert_eq!(s.screens.signin.form.address.text, "http://devbox:4790");
    assert_eq!((s.screen, gate(&s)), (Screen::SignIn, None));
    // The workspace in use dropping, or a code on this computer, changes nothing about that.
    s.apply(Event::PairStart(PairStart::default()));
    assert!(sent.try_recv().is_err());
    s.apply(Event::Pair(Ok("Devbox".into())));
    assert_eq!(s.screen, Screen::Chat);
    assert!(!s.screens.signin.adding());
}

#[test]
fn a_refused_key_opens_the_form_once_and_keeps_what_is_typed() {
    let (mut s, _sent) = app(live());
    let refused = || {
        Event::Conn(Conn::Refused {
            hub: HERE.into(),
            message: "This key was revoked.".into(),
            unread: false,
        })
    };
    s.apply(refused());
    assert_eq!(gate(&s), Some(Screen::SignIn));
    assert_eq!(s.screens.signin.form.address.text, HERE);
    s.screens.signin.form.code.text = "ABCD".into();
    s.apply(refused());
    assert_eq!(s.screens.signin.form.code.text, "ABCD");
}

#[test]
fn a_locked_keyring_costs_neither_the_code_nor_the_pairing() {
    let (mut s, sent) = app(out());
    s.apply(Event::PairStart(PairStart {
        app_pair: Some(AppPair {
            hub: HERE.into(),
            expired: false,
        }),
        ..PairStart::default()
    }));
    assert!(matches!(sent.try_recv(), Ok(Command::PairAuto)));
    s.apply(Event::Pair(Err(Trouble {
        code: "keyring".into(),
        ..Trouble::default()
    })));
    // Connect sends the code `fleetd init` left once more; one for an address typed since has to be typed too.
    let form = &mut s.screens.signin.form;
    assert!(form.unspent() && form.missing().is_none());
    form.edited(Field::Address);
    assert!(matches!(form.missing(), Some((Field::Code, _))));

    // A saved key that couldn't be read is no reason to pair again, until the workspace itself refuses it.
    let refused = |unread| {
        Event::Conn(Conn::Refused {
            hub: HERE.into(),
            message: "Why.".into(),
            unread,
        })
    };
    s.apply(refused(true));
    assert!(s.screens.signin.form.error.is_none());
    s.apply(refused(false));
    assert!(s.screens.signin.form.error.is_some());
}

#[test]
fn trouble_takes_the_window_only_while_there_is_nothing_else_to_show() {
    let lost = || Conn::Offline {
        hub: HERE.into(),
        cloud: false,
        cause: Cause::default(),
        retry_at: 0,
    };
    let (mut s, _sent) = app(lost());
    assert_eq!(gate(&s), Some(Screen::Trouble));
    s.apply(Event::Conn(live()));
    assert_eq!(gate(&s), None);
    s.apply(Event::Conn(lost()));
    assert_eq!(gate(&s), None, "a line above the bots says it");
    s.apply(Event::Conn(Conn::Live {
        hub: HERE.into(),
        protocol: PROTOCOL + 1,
    }));
    assert_eq!(gate(&s), Some(Screen::Trouble));
    s.screen = Screen::Updates;
    assert_eq!(gate(&s), None, "a newer app is the way out of an old one");
    s.apply(Event::Conn(out()));
    assert_eq!(gate(&s), None);
}

/// Only the window's root hears it from Rune, so this goes through the whole view.
#[test]
fn a_window_back_in_front_looks_for_the_code_again() {
    let (s, sent) = app(out());
    let mut rt = rune::Runtime::new(s, crate::view, (900.0, 700.0), rune::Env::new(false, 1.0));
    rt.window_focus(true);
    rt.frame(0.0);
    let looks = || sent.try_iter().filter(|c| matches!(c, Command::PairLook)).count();
    looks();
    rt.window_focus(false);
    rt.frame(0.1);
    assert_eq!(looks(), 0);
    rt.window_focus(true);
    rt.frame(0.2);
    assert_eq!(looks(), 1);
}
