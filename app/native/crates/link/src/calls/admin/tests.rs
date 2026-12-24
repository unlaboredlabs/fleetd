use super::super::trial::Trial;
use super::*;

const PEOPLE: &str = r#"{"me":"p1","people":[
    {"personId":"p1","name":"Ada","role":"owner","createdAt":"2026-01-01T00:00:00Z"},
    {"personId":"p2","name":"Bo","role":"guest","createdAt":"2026-01-02T00:00:00Z"}],
    "devices":[{"keyId":"k1","name":"Laptop","prefix":"a","grants":[],"person":{"personId":"p1","name":"Ada"},"createdAt":"2026-01-01T00:00:00Z"}],
    "invites":[{"inviteId":"i1","person":{"personId":"p2","name":"Bo"},"createdAt":"1970-01-01T00:00:00Z","expiresAt":"1970-01-01T00:00:01Z","state":"open"}]}"#;

const ALL: &[What] = &[What::People, What::Claude, What::Github, What::Pauses];

fn team(what: What, body: &str) -> Tag {
    Tag::Cloud(what, Ok(body.as_bytes().to_vec()))
}

#[test]
fn a_page_reads_what_it_shows_and_what_changed_of_it() {
    let mut t = Trial::<Area>::default();
    t.connected(false);
    t.event(r#"{"type":"people.changed"}"#);
    assert!(t.table.calls.is_empty(), "nothing is read that isn't shown");
    t.ask(Ask::Show(ALL));
    assert_eq!(t.table.calls.len(), 4);
    t.answer("people_list", PEOPLE);
    let Some(Heard::People(Ok(all))) = t.table.said.pop() else {
        panic!()
    };
    assert_eq!(all.people[1].role.as_str(), "guest", "a role to come");
    assert_eq!(all.invites[0].until.0, 1000);
    t.event(r#"{"type":"people.changed"}"#);
    t.refuse("people_list", CallError::offline());
    assert!(matches!(t.table.said.pop(), Some(Heard::People(Err(_)))));
    t.ask(Ask::Show(&[]));
    t.table.calls.clear();
    t.connected(true);
    assert!(t.table.calls.is_empty());
}

#[test]
fn what_a_persons_work_runs_on() {
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Show(ALL));
    let one = |id: &str, runs: &str| {
        format!(
            r#"{{"person":{{"personId":"{id}","name":"x"}},"runsOn":{runs},"subscription":{{"lastTest":{{"ok":false}}}}}}"#
        )
    };
    let own = one("a", r#"{"kind":"account","account":{"kind":"person","personId":"a"}}"#);
    let hub = one("b", r#"{"kind":"account","account":{"kind":"hub"}}"#);
    let none = one("c", r#"{"kind":"refused","message":"No","fix":"Connect"}"#);
    t.answer("claude_accounts_get", &format!(r#"{{"people":[{own},{hub},{none}]}}"#));
    let Some(Heard::Claude(all)) = t.table.said.pop() else {
        panic!()
    };
    let got: Vec<_> = all.iter().map(|r| (r.runs, r.failed)).collect();
    assert_eq!(got, [(Runs::Own, true), (Runs::Workspace, false), (Runs::Nothing, false)]);

    t.answer("github_app_get", r#"{"people":[]}"#);
    assert_eq!(t.table.said.pop(), Some(Heard::Github(None)));
    t.answer(
        "usage_status",
        r#"{"machines":[{"machineId":"devbox","breaker":{"state":"closed"},"accounts":[
            {"account":{"kind":"person","personId":"a"},"breaker":{"state":"open","until":"1970-01-01T00:00:01Z","message":"Usage limit"}}]}]}"#,
    );
    let pause = Pause {
        machine: "devbox".into(),
        whose: Whose::Person("a".into()),
        until: Some(1000),
        why: Some("Usage limit".into()),
    };
    assert_eq!(t.table.said.pop(), Some(Heard::Pauses(vec![pause])));
}

#[test]
fn a_change_says_how_it_went_and_reads_again() {
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Show(&[What::People]));
    t.answer("people_list", PEOPLE);
    let act = Act::Role {
        person: "p2".into(),
        role: Role::Admin,
    };
    t.ask(Ask::Do(act.clone()));
    let input = t.refuse("person_set", CallError::offline());
    assert_eq!(input, r#"{"personId":"p2","role":"admin"}"#);
    assert!(matches!(t.table.said.pop(), Some(Heard::Done(a, Some(_))) if a == act));
    assert!(t.table.calls.is_empty());
    t.ask(Ask::Do(act.clone()));
    t.answer("person_set", "{}");
    assert_eq!(t.table.said.pop(), Some(Heard::Done(act, None)));
    t.answer("people_list", PEOPLE);
    t.table.said.clear();

    t.ask(Ask::Do(Act::Invite {
        name: "Cy".into(),
        role: Role::Member,
    }));
    let made = r#"{"code":"AB12-CD34","hubUrl":"https://devbox.example","link":"fleetd://pair?x","invite":
        {"inviteId":"i2","person":{"personId":"p3","name":"Cy"},"createdAt":"1970-01-01T00:00:00Z","expiresAt":"1970-01-01T00:00:01Z","state":"open"}}"#;
    t.answer("invite_create", made);
    assert!(matches!(&t.table.said[..], [Heard::Invited(l), Heard::Done(_, None)] if l.invite.person.name == "Cy"));
}

/// What fleetd cloud is asked, by its path and its body.
#[test]
fn what_fleetd_cloud_is_asked() {
    let way = |act: Act| match act.way() {
        Way::Cloud(path, body) => (path, body),
        Way::Hub(tool, _) => panic!("{tool}"),
    };
    let email = Act::Email {
        to: "ada@example.com".into(),
        role: Role::Member,
    };
    let want = [
        (email, INVITES, r#"{"email":"ada@example.com","role":"member"}"#),
        (Act::RevokeEmail("inv_1/2".into()), "/accounts/v1/invites/inv_1%2F2/revoke", ""),
        (Act::Cap(None), "/billing/v1/cap", r#"{"capCents":null}"#),
        (
            Act::Limit {
                of: Of::Bot("shop".into()),
                cents: Some(1250),
            },
            "/billing/v1/limit",
            r#"{"projectId":"shop","limitCents":1250}"#,
        ),
        (
            Act::Buy {
                what: Buy::Plan("team".into()),
                business: true,
            },
            "/billing/v1/checkout",
            r#"{"plan":"team","business":true}"#,
        ),
        (Act::Portal, "/billing/v1/portal", "{}"),
        (Act::Require(None), SIGN_IN, r#"{"require":null}"#),
    ];
    for (act, path, body) in want {
        assert_eq!(way(act), (path.to_owned(), body.to_owned()));
    }
}

#[test]
fn a_payment_opens_at_an_https_address_alone() {
    let mut t = Trial::<Area>::default();
    let act = Act::Portal;
    let came = |url: &str| {
        let body = format!(r#"{{"url":"{url}"}}"#).into_bytes();
        Tag::CloudDid(Act::Portal, Ok(body))
    };
    t.table.later.push((Default::default(), came("https://pay.example/x")));
    t.back();
    assert_eq!(t.table.said, [Heard::Page("https://pay.example/x".into()), Heard::Done(act, None)]);
    t.table.said.clear();
    t.table.later.push((Default::default(), came("file:///etc/passwd")));
    t.back();
    assert!(matches!(&t.table.said[..], [Heard::Done(_, Some(_))]));
}

#[test]
fn billing_reads_what_an_older_cloud_leaves_out_as_its_quiet_default() {
    let mut t = Trial::<Area>::default();
    let least = r#"{"setUp":true,"currency":"usd","plan":null,"credits":{"leftCents":-120,"capCents":null},"usage":{"from":"2026-12-01T00:00:00Z","to":"2026-12-24T00:00:00Z","seconds":0,"cents":0,"bySize":[]},"canBuy":true,"plans":[],"topUps":[]}"#;
    t.table.later.push((Default::default(), team(What::Billing, least)));
    t.back();
    let Some(Heard::Billing(got)) = t.table.said.pop() else {
        panic!()
    };
    let b = got.unwrap();
    assert_eq!((b.credits.left, b.credits.cap, b.limits, b.provided), (-120, None, None, None));
    t.table.later.push((Default::default(), team(What::Billing, "[]")));
    t.back();
    assert!(matches!(t.table.said.pop(), Some(Heard::Billing(got)) if got.is_err()));
}
