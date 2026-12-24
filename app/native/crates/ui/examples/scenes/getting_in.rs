//! Getting in and the connection's trouble, with made-up people and places.

use link::Event;
use link::model::*;
use ui::State;

fn now() -> i64 {
    std::time::UNIX_EPOCH.elapsed().unwrap().as_millis() as i64
}
fn with(events: Vec<Event>) -> State {
    let mut s = State::default();
    events.into_iter().for_each(|e| s.apply(e));
    s
}
fn out() -> Event {
    Event::Conn(Conn::SignedOut { note: None })
}
fn cloud(on: bool) -> Event {
    Event::Cloud {
        available: on,
        email: None,
    }
}
fn start(a: Option<Answers>, k: KeyStore) -> Event {
    Event::PairStart(PairStart {
        answers: a,
        key_store: k,
        ..PairStart::default()
    })
}
fn here() -> Option<Answers> {
    Some(Answers {
        hub: "http://127.0.0.1:4790".into(),
        version: "1.0.0".into(),
        protocol: 1,
    })
}
fn failed(code: &str, m: &str, f: &str) -> Trouble {
    Trouble {
        code: code.into(),
        message: m.into(),
        fix: Some(f.into()),
    }
}
fn inv(n: &str, b: &str, r: &str) -> Invitation {
    Invitation {
        name: n.into(),
        invited_by: Some(b.into()),
        role: r.into(),
    }
}
fn wait() -> Event {
    Event::SignIn(SignInStep::Waiting {
        url: "http://127.0.0.1:4801/sign-in?x".into(),
    })
}
fn arrived(i: Vec<Invitation>, m: bool) -> Event {
    Event::SignIn(SignInStep::Arrived {
        email: "robin@example.com".into(),
        invitations: i,
        can_make: m,
    })
}
fn offline(hub: &str, cloud: bool, why: Why, open: bool) -> Event {
    Event::Conn(Conn::Offline {
        hub: hub.into(),
        cloud,
        cause: Cause {
            why,
            was_open: open,
            known: open,
        },
        retry_at: now() + 7_600,
    })
}

pub const ALL: &[crate::Scene] = &[
    ("ways", |s| {
        *s = with(vec![out(), cloud(true), start(None, KeyStore::Keychain)])
    }),
    ("ended", |s| {
        *s = with(vec![
            out(),
            cloud(true),
            Event::SignIn(SignInStep::Failed(failed(
                "",
                "The sign-in couldn't be finished: the service didn't answer.",
                "Check this computer's internet connection, then sign in again.",
            ))),
        ])
    }),
    ("waiting", |s| *s = with(vec![out(), cloud(true), wait()])),
    ("invited", |s| {
        *s = with(vec![
            out(),
            cloud(true),
            wait(),
            arrived(vec![inv("Northwind Studio", "Ada Moreno", "admin")], true),
        ])
    }),
    ("noteam", |s| {
        *s = with(vec![out(), cloud(true), wait(), arrived(vec![], true)])
    }),
    ("welcome", |s| {
        *s = with(vec![out(), cloud(false), start(None, KeyStore::Keychain)])
    }),
    ("found", |s| {
        *s = with(vec![out(), cloud(true), start(here(), KeyStore::File)])
    }),
    ("form-error", |s| {
        *s = with(vec![
            out(),
            cloud(true),
            start(here(), KeyStore::Keychain),
            Event::Pair(Err(failed(
                "pair_code_invalid",
                "That pairing code isn't valid.",
                "Run `fleetd pair` on the workspace for a new one.",
            ))),
        ])
    }),
    ("refused", |s| {
        *s = with(vec![Event::Conn(Conn::Refused {
            hub: "http://devbox:4790".into(),
            message: "This key was revoked.".into(),
            unread: false,
        })])
    }),
    ("unread", |s| {
        *s = with(vec![Event::Conn(Conn::Refused {
            hub: "http://devbox:4790".into(),
            message: "The key for Devbox couldn't be read: Your keyring stayed locked.".into(),
            unread: true,
        })])
    }),
    ("keyring-start", |s| {
        *s = with(vec![Event::KeyringAsks(true)]);
        s.screen = ui::screens::Screen::Trouble
    }),
    ("keyring-form", |s| {
        *s = with(vec![
            out(),
            cloud(true),
            Event::PairStart(PairStart {
                app_pair: Some(AppPair {
                    hub: "http://127.0.0.1:4790".into(),
                    expired: false,
                }),
                answers: here(),
                key_store: KeyStore::Keychain,
                ..PairStart::default()
            }),
            Event::KeyringAsks(true),
        ])
    }),
    ("keyring-signin", |s| {
        *s = with(vec![
            out(),
            cloud(true),
            Event::SignIn(SignInStep::Waiting { url: String::new() }),
            Event::KeyringAsks(true),
        ])
    }),
    ("adding", |s| {
        *s = with(vec![Event::Conn(Conn::Live {
            hub: "http://devbox:4790".into(),
            protocol: 1,
        })]);
        ui::screens::signin::prefill(s, "https://acme.fleetd.dev", "ABCD2345")
    }),
    ("trouble", |s| {
        *s = with(vec![offline(
            "http://devbox:4790",
            false,
            Why::Refused,
            false,
        )])
    }),
    ("trouble-cloud", |s| {
        *s = with(vec![offline(
            "https://acme.fleetd.dev",
            true,
            Why::TimedOut,
            false,
        )])
    }),
    ("mismatch", |s| {
        *s = with(vec![Event::Conn(Conn::Live {
            hub: "http://devbox:4790".into(),
            protocol: 0,
        })])
    }),
];
