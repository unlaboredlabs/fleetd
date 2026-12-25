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
    let way = |act: Act| match act.way().unwrap() {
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
        (Act::Delete(" Side project\n".into()), DELETE, r#"{"name":"Side project"}"#),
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
    assert_eq!(t.table.said, [Heard::Page(Once("https://pay.example/x".into())), Heard::Done(act, None)]);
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

#[test]
fn where_browsers_go_out_and_what_is_shared() {
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Show(&[What::Browser, What::Shares]));
    t.answer(
        "browser_egress_get",
        r#"{"mode":"tunnel","hubBoxKey":"k","machines":[{"machineId":"m","name":"Mac","online":true}]}"#,
    );
    let Some(Heard::Browser(got)) = t.table.said.pop() else {
        panic!()
    };
    let got = got.unwrap();
    assert_eq!((got.mode.as_str(), got.machines[0].online), ("tunnel", true));
    t.answer("share_links_list", r#"{"enabled":true,"links":[]}"#);
    assert!(matches!(t.table.said.pop(), Some(Heard::Shares(Ok(s))) if s.on));

    let one = |t: &mut Trial<Area>, act: Act, tool: &str, input: &str| {
        t.table.calls.clear();
        t.ask(Ask::Do(act));
        assert_eq!((&*t.table.calls[0].0, &*t.table.calls[0].1), (tool, input));
        t.answer(tool, "{}");
    };
    let set = "browser_egress_set";
    one(&mut t, Act::Route(Some("m".into())), set, r#"{"mode":"machine","machineId":"m"}"#);
    assert_eq!(t.table.calls.last().unwrap().0, "browser_egress_get", "it reads anew");
    t.answer("browser_egress_get", r#"{"mode":"off","hubBoxKey":"k","machines":[]}"#);
    one(&mut t, Act::Route(None), set, r#"{"mode":"off"}"#);
    let act = Act::SharePort { machine: "m".into(), port: 5173 };
    one(&mut t, act, "share_port", r#"{"machineId":"m","port":5173}"#);
    let renew = Act::Renew("k7".into());
    one(&mut t, renew, "share_link_renew", r#"{"name":"k7","minutes":120}"#);
}

#[test]
fn a_shared_link_opens_or_says_that_it_stopped() {
    let open = |answer: &str| {
        let mut t = Trial::<Area>::default();
        t.ask(Ask::Do(Act::Open("k7".into())));
        t.answer("share_link_open", answer);
        t.table.said
    };
    let done = |why| Heard::Done(Act::Open("k7".into()), why);
    let url = "https://k7.preview.example.com/?code=hush";
    let said = open(&format!(r#"{{"url":"{url}"}}"#));
    assert_eq!(said, [Heard::Page(Once(url.into())), done(None)]);
    assert!(!format!("{said:?}").contains("hush"), "its code is never in a log");
    let said = open(r#"{"stopped":true,"restartable":true}"#);
    assert_eq!(said, [Heard::Stopped { again: true }, done(None)]);
    let local = r#"{"url":"http://k7.localhost:4000/"}"#;
    assert!(matches!(open(local)[0], Heard::Page(_)));
    for bad in ["file:///etc/passwd", "http://evil.example/", "http://localhost@evil.example/"] {
        let said = open(&format!(r#"{{"url":"{bad}"}}"#));
        assert_eq!(said, [done(Some(odd()))], "{bad}");
    }
}

#[test]
fn a_proxy_is_checked_in_the_pages_words() {
    let odd = "That isn't a URL";
    for (typed, said) in [
        ("  ", "Paste"),
        ("proxy.example.com", odd),
        ("proxy.example.com:8080", "The proxy's URL starts with"),
        ("10.0.0.1:8080", odd),
        ("ftp://a:b@h:2121", "The proxy's URL starts with"),
        ("http:// h:8080", odd),
        ("http://a:b@h:99999", odd),
        ("http://a:b@h:x", odd),
        ("socks5://a:b@h", "The proxy's URL names no port"),
        ("http://a:b@h", "fleetd's computers reach"),
        ("http://a:b@h:80", "fleetd's computers reach"),
        ("http://a:b@h:8080/x", "The proxy's URL is only its address"),
        ("http://a:b@h:8080?x", "The proxy's URL is only its address"),
        ("http://:b@h:8080", "The proxy's URL has a password"),
        ("socks5://:1080", "The proxy's URL has no host"),
        ("http://[2001:db8::zz]:8080", odd),
    ] {
        let got = proxy_problem(typed).unwrap_or("none");
        assert!(got.starts_with(said), "{typed}: {got}");
    }
    assert_eq!(proxy_problem(&format!("http://{}", "a".repeat(2048))), Some("That URL is too long."));
    for good in [
        " HTTP://a:p%40ss@h:8080/ ",
        "https://h",
        "socks5://a:b:c@h:1080",
        "http://a:b@[2001:db8::1]:8080",
        "https://a@[::1]",
    ] {
        assert_eq!(proxy_problem(good), None, "{good}");
    }
}

#[test]
fn a_proxy_goes_out_sealed_and_is_in_nothing_that_is_kept() {
    let keys = include_str!("../../../../../../desktop/src/main/secret.rust-seal.json");
    let key = keys.split_once("\"publicKey\": \"").unwrap().1.split_once('"').unwrap().0;
    let ask = |url: &str| Ask::Proxy { key: key.into(), url: Secret::new(url) };
    let mut t = Trial::<Area>::default();
    assert!(!format!("{:?}", ask("http://a:hush@h:8080")).contains("hush"));
    t.ask(ask(" http://a:hush@h:8080 "));
    let (tool, input, _) = &t.table.calls[0];
    let json = Json::parse_str(input).unwrap();
    let word = |k| json.get(k).and_then(Json::str).unwrap_or_default().into_owned();
    assert_eq!((&**tool, &*word("mode")), ("browser_egress_set", "proxy"));
    let plain = crate::seal::tests::opened(&word("proxySealed"));
    assert_eq!(plain, br#"{"url":"http://a:hush@h:8080"}"#);
    t.answer("browser_egress_set", "{}");
    assert_eq!(t.table.said, [Heard::Done(Act::Proxy, None)]);

    t.table.said.clear();
    t.ask(ask("http://a:hush@h:80"));
    assert!(t.table.calls.is_empty(), "nothing is sent");
    let said = format!("{:?}", t.table.said);
    assert!(said.contains("only on port") && !said.contains("hush"));
}

const USED: &str = r#"{"since":"2026-12-18T00:00:00Z","until":"2026-12-24T12:00:00Z","now":{"running":1,"queued":0,"waiting":0},
    "total":{"messages":1,"orders":2,"agents":3,"agentMs":4,"merged":5,"approvals":6,"failed":7},
    "previous":{"messages":0,"orders":0,"agents":0,"agentMs":0,"merged":0,"approvals":0,"failed":0},
    "unattributed":{"messages":0,"orders":0,"agents":0,"agentMs":0,"merged":0,"approvals":0,"failed":0},
    "days":[],"members":[],"bots":[],"tokensPending":PENDING}"#;

#[test]
fn usage_is_of_the_period_picked_last() {
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Show(&[What::Usage, What::Slow]));
    assert!(t.table.calls[0].1.starts_with(r#"{"days":30,"tz":""#), "{}", t.table.calls[0].1);
    t.ask(Ask::Period(30));
    t.ask(Ask::Period(7));
    assert_eq!(t.table.calls.len(), 3, "the shorter one doesn't wait for the one before");
    let counted = USED.replace("PENDING", "false");
    t.answer("workspace_usage", &counted);
    assert!(t.table.said.is_empty(), "nobody wants the 30 days any more");
    t.answer("workspace_usage", &counted);
    let Some(Heard::Usage(got)) = t.table.said.pop() else {
        panic!()
    };
    assert_eq!(got.unwrap().total.merged, 5);
    assert!(t.table.later.is_empty());
    t.refuse("timings_get", CallError::offline());
    assert!(t.table.said.is_empty(), "a workspace without timings says nothing of them");
}

#[test]
fn usage_asks_again_while_the_workspace_adds_up() {
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Show(&[What::Usage]));
    let adding = USED.replace("PENDING", "true");
    t.answer("workspace_usage", &adding);
    t.connected(true);
    t.answer("workspace_usage", &adding);
    assert_eq!(t.table.later.len(), 1, "one clock, however often it is read");
    let (after, tag) = t.table.later.pop().unwrap();
    assert_eq!(after, PENDING);
    let Trial { area, table } = &mut t;
    super::super::Area::back(area, table, tag);
    assert_eq!(t.table.calls.len(), 1);
    t.answer("workspace_usage", &adding);
    t.ask(Ask::Show(&[]));
    let (_, tag) = t.table.later.pop().unwrap();
    let Trial { area, table } = &mut t;
    super::super::Area::back(area, table, tag);
    assert!(t.table.calls.is_empty(), "not once its page is left");
}

fn event(n: u64, summary: &str) -> String {
    format!(
        r#"{{"n":{n},"at":"2026-12-24T09:30:00.500Z","kind":"bot.settings","actor":{{"kind":"person","personId":"p1","name":"Rivera, Sam"}},
        "bot":{{"projectId":"shop","name":"=Shop"}},"target":"-1","outcome":"refused","summary":{summary}}}"#
    )
}

fn page_of(events: &[String], more: bool) -> String {
    format!(r#"{{"events":[{}],"more":{more}}}"#, events.join(","))
}

#[test]
fn the_audit_log_is_of_the_filters_picked_last() {
    use audit::{Filter, Rows};
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Show(&[What::Audit, What::Ran]));
    assert_eq!(t.table.calls.len(), 1, "no bot is picked yet");
    assert_eq!((&*t.table.calls[0].0, &*t.table.calls[0].1), ("audit_list", r#"{"limit":100}"#));
    let of = Filter {
        person: Some("p\"1".into()),
        bot: Some("shop".into()),
        kind: Some("vault"),
        since: Some(1_798_104_600_500),
    };
    t.ask(Ask::Audit(Rows { of: of.clone(), before: Some(9001) }));
    let asked = r#"{"personId":"p\"1","projectId":"shop","kind":"vault","since":"2026-12-24T09:30:00.500Z","limit":100,"before":9001}"#;
    assert_eq!(t.table.calls[1].1, asked);
    t.answer("audit_list", &page_of(&[event(1, "\"every\"")], false));
    assert!(t.table.said.is_empty(), "nobody wants the page before any more");
    t.answer("audit_list", &page_of(&[event(2, "\"these\"")], true));
    let Some(Heard::Audit(Ok(got))) = t.table.said.pop() else { panic!() };
    assert!(got.more && got.events[0].summary == "these");
    t.event(r#"{"type":"vault.used"}"#);
    t.event(r#"{"type":"chat.message"}"#);
    assert_eq!(t.table.calls.len(), 1);
}

#[test]
fn what_ran_without_asking_is_of_one_bot_and_goes_back_in_pages() {
    let shop = |id: &str| BotId { machine: "devbox".into(), project: id.into() };
    let mut t = Trial::<Area>::default();
    t.ask(Ask::Show(&[What::Ran]));
    t.ask(Ask::Bot(Some(shop("a"))));
    t.ask(Ask::Bot(Some(shop("b"))));
    let ran = |what| format!(r#"{{"log":[{{"at":"2026-12-24T09:30:00Z","by":"yolo","what":"{what}"}}],"older":7}}"#);
    t.answer("project_approvals", &ran("of a"));
    assert!(t.table.said.is_empty());
    t.answer("project_approvals", &ran("of b"));
    let Some(Heard::Ran(Ok(got))) = t.table.said.pop() else { panic!() };
    assert_eq!((&*got.log[0].what, got.older), ("of b", Some(7)));
    t.ask(Ask::Older(7));
    assert_eq!(t.table.calls[0].1, r#"{"machineId":"devbox","projectId":"b","limit":50,"before":7}"#);
    t.refuse("project_approvals", CallError::offline());
    assert!(matches!(t.table.said.pop(), Some(Heard::Older(Err(_)))));
}

#[test]
fn the_file_has_every_row_and_no_formula() {
    use audit::{Export, Filter};
    let mut t = Trial::<Area>::default();
    let ask = || Ask::Export { of: Filter::default(), workspace: "Acme & Co.".into(), now: 1_798_104_600_500 };
    t.ask(ask());
    t.ask(ask());
    assert_eq!(t.table.calls.len(), 1, "one file at a time");
    t.answer("audit_list", &page_of(&[event(12, "\"a\""), event(11, "\"b\"")], true));
    assert_eq!(t.table.calls[0].1, r#"{"limit":500,"before":11}"#);
    t.refuse("audit_list", CallError::offline());
    assert!(matches!(t.table.said.pop(), Some(Heard::Exported(Err(_)))));
    t.ask(ask());
    assert_eq!(t.table.calls.len(), 1, "it can be tried again");

    let page = page_of(&[event(12, r#""said \"no\"""#)], false);
    let page = Json::parse_str(&page).and_then(audit::Audit::wire).unwrap();
    let mut export = Export::new(Filter::default(), "Acme & Co.", 1_798_104_600_500);
    assert_eq!(export.add(&page), None);
    let dir = std::env::temp_dir().join(format!("fleetd-export-{}", std::process::id()));
    let path = export.save(&dir).unwrap();
    assert_eq!(path.file_name().unwrap(), "fleetd-audit-acme-co-2026-12-24.csv");
    let wrote = std::fs::read_to_string(&path).unwrap();
    let row = "2026-12-24T09:30:00.500Z,\"Rivera, Sam\",person,bot.settings,'=Shop,'-1,refused,\"said \"\"no\"\"\"";
    assert_eq!(wrote, format!("time,person,actor,kind,bot,target,outcome,summary\r\n{row}\r\n"));
    let next = Export::new(Filter::default(), "Acme & Co.", 1_798_104_600_500).save(&dir).unwrap();
    assert_ne!(next, path, "the one before stays");
    std::fs::remove_dir_all(dir).unwrap();
}
