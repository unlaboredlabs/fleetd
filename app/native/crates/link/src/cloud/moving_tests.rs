//! Every address is this computer's: a stand-in answers each path.
use std::fs;
use std::net::TcpListener;

use super::*;
use crate::store::tests::Temp;

/// Answers each path as `says` has it, `{at}` being its own address, however many ask at once; the requests it had, whole.
pub(crate) fn stand_in(says: fn(&str) -> (u16, String)) -> (String, Arc<Mutex<Vec<String>>>) {
    let door = TcpListener::bind("127.0.0.1:0").unwrap();
    let at = format!("http://{}", door.local_addr().unwrap());
    let asked = Arc::new(Mutex::new(Vec::new()));
    let (into, own) = (asked.clone(), at.clone());
    std::thread::spawn(move || {
        for mut s in door.incoming().flatten() {
            let (mut got, mut b) = (Vec::new(), [0; 4096]);
            let whole = |got: &[u8]| {
                let text = String::from_utf8_lossy(got).to_ascii_lowercase();
                let Some((head, body)) = text.split_once("\r\n\r\n") else {
                    return false;
                };
                let size = head.split_once("\r\ncontent-length: ");
                let size = size.and_then(|(_, rest)| rest.lines().next()?.parse().ok());
                body.len() >= size.unwrap_or(0)
            };
            while !whole(&got) {
                match s.read(&mut b) {
                    Ok(n) if n > 0 => got.extend_from_slice(&b[..n]),
                    _ => break,
                }
            }
            let got = String::from_utf8_lossy(&got).into_owned();
            let path = got.split(' ').nth(1).unwrap_or_default().to_string();
            into.lock().unwrap().push(got);
            let (status, body) = says(&path);
            let body = body.replace("{at}", &own);
            // Nothing at all: it took the request and went.
            if status > 0 {
                let _ = write!(
                    s,
                    "HTTP/1.1 {status} X\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}",
                    body.len()
                );
            }
        }
    });
    (at, asked)
}

/// The app's data with these workspaces: id, address, whether the account brought it, its key.
fn holds(of: &str, all: &[(&str, &str, bool, Option<&str>)]) -> Temp {
    let home = Temp::new(of);
    let mut book = Book::read(&home.0);
    fs::create_dir_all(home.0.join("keys")).unwrap();
    for (id, hub, cloud, key) in all {
        book.put(Entry {
            id: (*id).into(),
            name: format!("Team {id}"),
            hub: (*hub).into(),
            cloud: *cloud,
            color: None,
        });
        if let Some(key) = key {
            fs::write(home.0.join("keys").join(id), key).unwrap();
        }
    }
    book.save(&home.0);
    home
}

fn ok(body: &str) -> (u16, String) {
    (200, body.into())
}

#[test]
fn each_workspace_of_the_account_says_what_it_is_and_whether_it_takes_a_move() {
    let (empty, asked) = stand_in(|path| match path {
        TEAM => ok(
            r#"{"name":"Acme","address":"acme.fleetd.dev","bots":0,"people":1,"joinedMs":5,"made":true}"#,
        ),
        _ => ok(r#"{"empty":true,"maxBytes":10}"#),
    });
    let (full, _) = stand_in(|path| match path {
        TEAM => ok(r#"{"name":"Big","bots":4,"people":3,"usedMs":9}"#),
        _ => ok(r#"{"empty":false,"why":"has_data"}"#),
    });
    let (out, _) = stand_in(|_| (401, r#"{"code":"unauthorized","message":"No."}"#.into()));
    let home = holds(
        "targets",
        &[
            ("own", "http://127.0.0.1:1", false, Some("k0")),
            ("gone", "http://127.0.0.1:1", true, Some("k4")),
            ("out", &out, true, Some("k3")),
            ("full", &full, true, Some("k2")),
            ("empty", &empty, true, Some("k1")),
            ("bare", "http://127.0.0.1:2", true, None),
        ],
    );
    let all = targets(&home.0);
    let said: Vec<_> = all.iter().map(|t| (&*t.id, &*t.name, t.takes)).collect();
    assert_eq!(
        said,
        [
            ("empty", "Acme", Takes::Yes),
            ("full", "Big", Takes::HasData),
            ("gone", "Team gone", Takes::Offline),
            ("bare", "Team bare", Takes::SignedOut),
            ("out", "Team out", Takes::SignedOut),
        ]
    );
    assert_eq!(
        (&*all[0].address, all[0].bots, all[0].made),
        ("acme.fleetd.dev", Some(0), true)
    );
    let asked = asked.lock().unwrap();
    assert!(
        asked
            .iter()
            .all(|r| r.starts_with("GET ") && r.contains("authorization: Bearer k1\r\n"))
    );
}

#[test]
fn what_a_workspace_refuses_says_why_it_is_off() {
    let body = |b: &str| Ok(b.as_bytes().to_vec());
    let says = |check, info, bots| takes(check, info, bots);
    assert_eq!(
        says(body(r#"{"empty":false,"why":"busy"}"#), None, None),
        Takes::Busy
    );
    assert_eq!(
        says(body(r#"{"empty":false,"why":"forbidden"}"#), None, None),
        Takes::NotOwner
    );
    assert_eq!(says(Err(Some(403)), None, None), Takes::NotOwner);
    assert_eq!(says(Err(Some(500)), Some(401), None), Takes::SignedOut);
    assert_eq!(says(Err(None), None, Some(0)), Takes::Offline);
    // A cloud without the check goes by its bots.
    assert_eq!(says(Err(Some(404)), None, Some(0)), Takes::Yes);
    assert_eq!(says(Err(Some(404)), None, Some(2)), Takes::HasData);
    assert_eq!(says(Err(Some(404)), None, None), Takes::HasData);
}

#[test]
fn the_key_is_handed_over_for_a_workspace_of_the_account_alone_and_never_shown() {
    let all = [
        ("a", "https://acme.fleetd.dev", true, Some("made-up-key")),
        ("b", "http://127.0.0.1:1", false, Some("other")),
    ];
    let home = holds("handing", &all);
    let got = handing(&home.0, all[0].1).unwrap();
    assert_eq!(
        got.words(),
        r#"{"key":"made-up-key","team":"Team a","url":"https://acme.fleetd.dev"}"#
    );
    assert!(!format!("{got:?}").contains("made-up"));
    assert!(!format!("{:?}", handing(&home.0, all[1].1).unwrap_err()).contains("other"));
    assert_eq!(
        handing(&home.0, "https://else.fleetd.dev")
            .unwrap_err()
            .code,
        "unsupported"
    );
}

#[test]
fn a_new_workspace_is_asked_for_once_and_a_lost_answer_says_it_may_be_there() {
    let (at, asked) = stand_in(|_| (0, String::new()));
    let home = holds("make", &[("a", &at, true, Some("k"))]);
    let config = Config::new(&at, "client", true).unwrap();
    let keys = Keys::new(&home.0, Arc::new(|_| {}));
    let book = Book::read(&home.0);
    let make = |name| make(&config, &home.0, &at, name, &book, &keys).map(|j| j.entry.hub);
    let why = make("Sto\"re").unwrap_err();
    assert_eq!(
        why.message,
        "Team a didn't answer, so it isn't known whether the workspace was made."
    );
    let asked = asked.lock().unwrap();
    assert_eq!(asked.len(), 1);
    assert!(
        asked[0].starts_with("POST /accounts/v1/workspaces ")
            && asked[0].ends_with(r#"{"name":"Sto\"re"}"#)
    );
}

#[test]
fn a_refusal_to_make_one_keeps_its_words() {
    let (at, _) = stand_in(|_| {
        (
            403,
            r#"{"code":"limit","message":"You have five.","fix":"Delete one."}"#.into(),
        )
    });
    let home = holds("refused", &[("a", &at, true, Some("k"))]);
    let config = Config::new(&at, "client", true).unwrap();
    let keys = Keys::new(&home.0, Arc::new(|_| {}));
    let why = make(&config, &home.0, &at, "x", &Book::read(&home.0), &keys);
    let why = why.map(|j| j.entry.hub).unwrap_err();
    assert_eq!(
        (&*why.message, why.fix.as_deref()),
        ("You have five.", Some("Delete one."))
    );
}
