//! Today's own cards (`app/desktop/fixtures/inline`), and what happens when a person acts on one.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::calls::Done;
use super::login::{Login, Typed};
use super::proposal::Stage;
use super::words::{self, Target, Tone, Tried};
use super::*;
use crate::conn::CallError;
use crate::json::Json;
use crate::model::Machine;
use crate::seal::Secret;
use crate::shapes::ImportCard;
use crate::wire::{Shape, Wire};

macro_rules! fixture {
    ($name:literal) => {
        cards(include_str!(concat!(
            "../../../../../../desktop/fixtures/inline/",
            $name,
            ".json"
        )))
    };
}

fn cards(file: &str) -> Vec<Item> {
    let items = Json::parse_str(file)
        .unwrap()
        .get("items")
        .unwrap()
        .items()
        .unwrap();
    // The rest are lines and system messages between the cards.
    items
        .filter(|i| i.get("kind").is_some())
        .map(|i| Item::wire(i).unwrap_or_else(|| panic!("{}", i.raw())))
        .collect()
}

fn all() -> Vec<Item> {
    [
        fixture!("asks"),
        fixture!("items"),
        fixture!("integrations"),
        fixture!("propose"),
        fixture!("sign-in"),
        fixture!("hidden"),
        fixture!("google"),
    ]
    .concat()
}

fn card(id: &str) -> Item {
    all().into_iter().find(|i| i.request == id).unwrap()
}

fn request(json: &str) -> Request {
    Request::wire(Json::parse_str(json).unwrap()).unwrap()
}

#[test]
fn every_card_of_today_says_what_it_is_about() {
    let kind = |i: &Item| match &i.about {
        About::Secret { field: None, .. } => "secret",
        About::Secret { .. } => "field",
        About::SignIn { .. } => "sign in",
        About::Command(_) => "command",
        About::Google { .. } => "google",
        About::Click { .. } => "click",
        About::Call { .. } => "call",
        About::Purchase(_) => "purchase",
        About::Fill(_) => "fill",
        About::Site { .. } => "site",
        About::Tool { .. } => "tool",
        About::Bot(_) => "bot",
        About::Import { .. } => "import",
        About::Unsaid => "unsaid",
    };
    let kinds: Vec<_> = fixture!("asks").iter().map(kind).collect();
    assert_eq!(
        kinds,
        [
            "command", "command", "command", "tool", "tool", "site", "click", "call", "call",
            "call", "call", "call", "tool", "tool", "secret", "secret", "field", "purchase",
            "fill", "sign in", "sign in", "command", "call", "command"
        ]
    );
    assert!(fixture!("propose").iter().all(|i| kind(i) == "bot"));
    assert!(fixture!("sign-in").iter().all(|i| kind(i) == "sign in"));
    // The two that say plain right-to-left words and lines hide nothing.
    let hides = |id: &str| card(id).hidden;
    assert_eq!(
        ["Q20", "Q21", "Q22", "Q26", "Q27"].map(hides),
        [true, true, false, false, true]
    );
    assert!(fixture!("asks").iter().all(|i| !i.hidden));
}

#[test]
fn every_answered_card_ends_on_its_line() {
    let ended = |cards: Vec<Item>| {
        let line = |i: &Item| {
            words::outcome(i, &i.posted).map(|(tone, text)| (i.request.clone(), tone, text))
        };
        cards.iter().filter_map(line).collect::<Vec<_>>()
    };
    let lines = ended(fixture!("items"));
    let short: Vec<_> = lines
        .iter()
        .map(|(id, tone, text)| (&**id, *tone, &**text))
        .collect();
    assert_eq!(
        short,
        [
            ("Q2", Tone::Success, "Secret saved"),
            ("Q3", Tone::Quiet, "Request withdrawn"),
            ("Q5", Tone::Success, "Approved, ran in 12s"),
            ("Q6", Tone::Danger, "Approved, ran in 4s, exit 1"),
            ("Q11", Tone::Danger, "Approved, didn't run"),
            ("Q8", Tone::Quiet, "Denied, nothing ran"),
            ("Q9", Tone::Quiet, "Approved, running…"),
        ]
    );
    assert_eq!(ended(fixture!("integrations"))[0].2, "Approved: a send");
    assert_eq!(ended(fixture!("sign-in"))[0].2, "Filled in, saved to Vault");
}

#[test]
fn a_proposed_bots_card_follows_the_bot() {
    let stage = |id: &str, made| {
        let item = card(id);
        let About::Bot(proposal) = &item.about else {
            panic!()
        };
        Stage::of(&item.posted, proposal, made)
    };
    assert_eq!(stage("Q61", false), Stage::Waiting);
    assert_eq!(
        (stage("Q63", false), stage("Q63", true)),
        (Stage::Creating, Stage::Created)
    );
    let ends: BTreeSet<_> = ["Q67", "Q68", "Q69", "Q70"]
        .map(|id| stage(id, false).words(true, None))
        .into();
    assert_eq!(
        ends,
        ["Declined", "Expired", "Not created", "Withdrawn"]
            .map(String::from)
            .into()
    );
}

#[test]
fn the_hubs_request_wins_over_the_card_as_it_was_posted() {
    let item = card("Q4");
    let ran = request(
        r#"{"requestId":"Q4","state":"ran","evidence":"exit 0 in 8s","exitCode":0,"answeredBy":"human:p_1",
            "answeredAt":"2026-12-24T10:00:00Z","finishedAt":"2026-12-24T10:01:05Z","outputTail":"ok"}"#,
    );
    let now = item.now(Some(&ran));
    assert_eq!(
        (now.note.as_deref(), now.output.as_deref(), now.by),
        (None, Some("ok"), Some(By::Person))
    );
    assert_eq!(
        words::outcome(&item, &now).unwrap().1,
        "Approved, ran in 1m05s"
    );
    // Open again, with why: the first line of it.
    let again = request(r#"{"requestId":"Q4","state":"open","evidence":"devbox went away\nmore"}"#);
    let now = item.now(Some(&again));
    assert_eq!(
        (now.note.as_deref(), item.buttons(&now).0.as_str()),
        (Some("devbox went away"), "Approve again")
    );
    // Another request says nothing about it.
    assert_eq!(*card("Q1").now(Some(&again)), card("Q1").posted);
    // A login that filled but wasn't kept says why.
    let filled = request(
        r#"{"requestId":"Q43","state":"stored","evidence":"not saved: the vault is locked",
            "secureInput":{"label":"x","site":{"domain":"a.example","name":"A"},"why":"y","signIn":{"fields":["username"]}}}"#,
    );
    let now = card("Q43").now(Some(&filled)).into_owned();
    assert_eq!(words::outcome(&card("Q43"), &now).unwrap().1, "Filled in");
    assert_eq!(
        words::went("Filled in", now.note.as_deref(), None),
        "Not saved: the vault is locked"
    );
}

#[test]
fn a_command_names_the_vault_variable_it_starts_with() {
    let posted = r#"{"kind":"command_approval","requestId":"Q8","machineId":"devbox","state":"open","gated":{
        "argv":["./ship"],"class":"credential","cwd":"/srv","reason":"r","timeoutSec":60,"secretEnv":[
        {"name":"PROD_KEY","secretKey":"vault.env","envName":"PROD_KEY"},
        {"name":"TOKEN","secretKey":"deploy.token"}]}}"#;
    let item = Item::wire(Json::parse_str(posted).unwrap()).unwrap();
    let said = |a: &str, b: &str| (a.to_string(), b.to_string());
    assert_eq!(
        item.run(None).unwrap().secrets,
        [said("PROD_KEY", "PROD_KEY"), said("deploy.token", "TOKEN")]
    );
}

#[test]
fn a_changed_command_shows_as_it_would_run() {
    let task = |id: &str| {
        format!(
            r#"{{"argv":["rm","-r","{id}"],"class":"credential","cwd":"/srv","reason":"r","timeoutSec":60,
                "confirmationId":"{id}","machineId":"devbox","machineName":"Devbox"}}"#
        )
    };
    let posted = format!(
        r#"{{"kind":"command_approval","requestId":"Q9","machineId":"m1","state":"open","taskGated":{}}}"#,
        task("one")
    );
    let item = Item::wire(Json::parse_str(&posted).unwrap()).unwrap();
    let changed = request(&format!(
        r#"{{"requestId":"Q9","state":"open","taskGated":{}}}"#,
        task("two")
    ));
    let run = item.run(Some(&changed)).unwrap();
    assert_eq!(
        (&*run.argv[2], &*run.confirmation.as_ref().unwrap().0),
        ("two", "two")
    );
    let on = words::runs_on(run, "m1");
    // One that runs on a linked computer always asks twice.
    assert_eq!(
        item.confirm(Some(run), &on).unwrap().0,
        "Run this command on Devbox (devbox)?"
    );
}

#[test]
fn asks_twice_only_for_what_cant_be_taken_back() {
    let twice: Vec<_> = fixture!("asks")
        .iter()
        .filter_map(|i| {
            i.confirm(i.run(None), "Devbox")
                .map(|c| (i.request.clone(), c.1))
        })
        .collect();
    let short: Vec<_> = twice.iter().map(|(id, yes)| (&**id, *yes)).collect();
    assert_eq!(
        short,
        [
            ("Q101", "Yes, run it"),
            ("Q109", "Yes, delete it"),
            ("Q111", "Yes, pay"),
            ("Q122", "Yes, run it"),
            ("Q124", "Yes, run it")
        ]
    );
    let buttons = |id: &str| card(id).buttons(&card(id).posted);
    assert_eq!(buttons("Q118").1, "Don't pay");
    assert_eq!(buttons("Q106"), ("Allow this site".into(), "Not now"));
}

fn machine(id: &str) -> Machine {
    Machine {
        id: id.into(),
        name: "Devbox".into(),
        box_pub_key: KEY.into(),
        status: "online".into(),
        agents_mac: false,
        runner: false,
    }
}

/// A real key, as the seal's own tests have it.
const KEY: &str = "Az+6kf/abi0V7SO+sn4h++sIgyPoNDAneLBDFaJf3TA=";

#[test]
fn a_secret_says_why_it_cant_be_given() {
    let About::Secret { sink, .. } = card("Q1").about else {
        panic!()
    };
    let id = sink.machine().unwrap().to_string();
    let one = machine(&id);
    let no = |m: Machine| match words::target(&[m], &sink, true) {
        Target::No(why) => why,
        other => panic!("{other:?}"),
    };
    assert_eq!(
        words::target(std::slice::from_ref(&one), &sink, true),
        Target::Ready {
            machine: "Devbox",
            key: KEY
        }
    );
    assert_eq!(
        words::target(std::slice::from_ref(&one), &sink, false),
        Target::Offline
    );
    assert!(
        no(Machine {
            agents_mac: true,
            ..one.clone()
        })
        .contains("agents' Mac")
    );
    assert!(
        no(Machine {
            box_pub_key: String::new(),
            ..one.clone()
        })
        .contains("no encryption key")
    );
    assert!(
        no(Machine {
            status: "offline".into(),
            ..one
        })
        .contains("back online")
    );
    assert!(no(machine("other")).contains("doesn't know the machine"));
    assert!(matches!(
        words::target(&[], &Sink::Unknown, false),
        Target::No(_)
    ));
}

#[test]
fn money_reads_as_its_currency_is_written() {
    for (amount, currency, said) in [
        ("1204.5", "USD", "$1,204.50"),
        ("900", "jpy", "¥900"),
        ("0", "EUR", "€0.00"),
        ("1234567", "CHF", "CHF\u{a0}1,234,567.00"),
        ("-3", "GBP", "-£3.00"),
        ("1.005", "USD", "1.005 USD"),
        ("1,5", "EUR", "1,5 EUR"),
        ("12", "credits", "12 credits"),
    ] {
        assert_eq!(words::money(amount, currency), said);
    }
}

#[test]
fn a_failure_says_whether_to_try_again() {
    let of = |tried, code| words::failure(tried, code, "Devbox");
    assert_eq!(
        of(Tried::Approve, "timeout"),
        ("Not approved: no answer in time.".into(), true)
    );
    assert_eq!(
        of(Tried::Deny, "invalid"),
        ("Not denied: it was already answered.".into(), false)
    );
    assert!(of(Tried::Fill, "invalid").1 && of(Tried::Save, "anything").1);
    assert_eq!(
        words::went("Approved, didn't run", Some("not run: no space"), None),
        "Not run: no space"
    );
    assert_eq!(
        words::went("Approved", Some("because"), None),
        "Approved: because"
    );
    assert_eq!(
        words::went("Approved", Some("because"), Some("because")),
        "Approved"
    );
    assert_eq!(
        words::went("Approved", Some("nothing"), None),
        "Approved: nothing"
    );
}

/// What the hub would get: each call held until the test answers it.
#[derive(Clone, Default)]
struct Hub(Arc<Mutex<Vec<(String, String, Done)>>>);

impl Calls for Hub {
    fn call(&self, tool: &str, input: String, _: Duration, done: Done) {
        self.0.lock().unwrap().push((tool.into(), input, done));
    }
}

impl Hub {
    fn sent(&self) -> Vec<String> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .map(|(tool, input, _)| format!("{tool} {input}"))
            .collect()
    }
    /// Answers the oldest.
    fn answer(&self, out: Result<&str, &str>) -> String {
        let (tool, _, done) = self.0.lock().unwrap().remove(0);
        done(
            out.map(|o| Json::parse_str(o).unwrap())
                .map_err(|c| CallError {
                    code: c.into(),
                    ..CallError::offline()
                }),
        );
        tool
    }
}

type Seen = Arc<Mutex<Vec<Heard>>>;

fn app() -> (Hub, Approvals<Hub>, Seen) {
    let (hub, seen) = (Hub::default(), Seen::default());
    let to = seen.clone();
    let app = Approvals::new(hub.clone(), move |heard| to.lock().unwrap().push(heard));
    (hub, app, seen)
}

fn take(seen: &Seen) -> Vec<Heard> {
    std::mem::take(&mut seen.lock().unwrap())
}

fn yes(id: &str) -> Act {
    Act::Answer {
        request: id.into(),
        yes: true,
        confirmation: Some("c1".into()),
    }
}

#[test]
fn a_double_click_answers_once() {
    let (hub, app, seen) = app();
    app.act(yes("Q1"));
    app.act(yes("Q1"));
    app.act(Act::Answer {
        request: "Q1".into(),
        yes: false,
        confirmation: Some("c1".into()),
    });
    app.act(Act::Answer {
        request: "Q2".into(),
        yes: false,
        confirmation: Some("c1".into()),
    });
    assert_eq!(
        hub.sent(),
        [
            r#"approval_answer {"requestId":"Q1","decision":"approve","confirmationId":"c1"}"#,
            r#"approval_answer {"requestId":"Q2","decision":"deny"}"#,
        ]
    );
    hub.answer(Ok("{}"));
    hub.answer(Err("machine_offline"));
    assert_eq!(
        take(&seen),
        [
            Heard::Took {
                request: "Q1".into(),
                after: 0,
                now: Now::is(State::Approved)
            },
            Heard::Failed {
                request: "Q2".into(),
                code: "machine_offline".into(),
                why: None
            },
        ]
    );
    // One that failed can be tried again.
    app.act(yes("Q2"));
    assert_eq!(hub.sent().len(), 1);
}

#[test]
fn an_answer_that_never_comes_back_is_over_all_the_same() {
    let (hub, app, seen) = app();
    app.act(yes("Q1"));
    hub.0.lock().unwrap().clear();
    assert_eq!(
        take(&seen),
        [Heard::Failed {
            request: "Q1".into(),
            code: "offline".into(),
            why: None
        }]
    );
}

#[test]
fn reads_are_numbered_and_never_pile_up() {
    let (hub, app, seen) = app();
    (0..5).for_each(|_| app.reread());
    app.act(yes("Q1"));
    assert_eq!(hub.sent().len(), 2);
    let list = r#"{"requests":[{"requestId":"Q1","state":"open"}]}"#;
    hub.answer(Ok(list));
    // What changed while the first was on its way is in the second, which the answer lands after.
    assert_eq!(hub.answer(Ok("{}")), "approval_answer");
    hub.answer(Ok(list));
    let marks: Vec<_> = take(&seen)
        .into_iter()
        .map(|h| match h {
            Heard::Requests { read, all } => (read, all.len()),
            Heard::Took { after, .. } => (after, 0),
            other => panic!("{other:?}"),
        })
        .collect();
    assert_eq!(marks, [(1, 1), (2, 0), (2, 1)]);
    assert!(hub.sent().is_empty());
}

#[test]
fn another_workspace_hears_nothing_of_the_last_one() {
    let (hub, app, seen) = app();
    app.reread();
    app.act(yes("Q1"));
    app.clear();
    app.act(yes("Q1"));
    app.reread();
    assert_eq!(hub.sent().len(), 4);
    hub.answer(Ok(r#"{"requests":[]}"#));
    hub.answer(Ok("{}"));
    assert_eq!(take(&seen), [Heard::Cleared]);
    hub.answer(Ok("{}"));
    hub.answer(Ok(r#"{"requests":[]}"#));
    assert_eq!(take(&seen).len(), 2);
}

/// The two in today's fixtures: they stand in a message, not as its item.
fn imports() -> Vec<Item> {
    let file = include_str!("../../../../../../desktop/fixtures/inline/asks.json");
    let items = Json::parse_str(file).unwrap().get("items").unwrap();
    let card = |i: Json<'_>| ImportCard::wire(i.get("vaultImport")?);
    let cards = items.items().unwrap().filter_map(card);
    cards.map(|c| Item::import(&c).unwrap()).collect()
}

#[test]
fn an_import_brings_what_is_ticked_once_and_says_what_it_missed() {
    let cards = imports();
    let into: Vec<_> = (cards.iter())
        .map(|i| match &i.about {
            About::Import {
                items, variables, ..
            } => (items.len(), *variables),
            other => panic!("{other:?}"),
        })
        .collect();
    assert_eq!(into, [(2, false), (1, true)]);
    let (hub, app, seen) = app();
    let bring = || Act::Import {
        request: "VP1".into(),
        items: vec![
            ("op://Shop/Linen".into(), "Linen House".into()),
            ("op://Shop/Card".into(), "Mastercard".into()),
        ],
    };
    app.act(bring());
    app.act(bring());
    app.act(Act::Dismiss {
        request: "VP1".into(),
    });
    assert_eq!(
        hub.sent(),
        [r#"vault_import {"proposalId":"VP1","refs":["op://Shop/Linen","op://Shop/Card"]}"#]
    );
    hub.answer(Ok(
        r#"{"items":[{"itemId":"V1"}],"errors":[{"ref":"op://Shop/Card","message":"It has no number."}]}"#,
    ));
    let Some(Heard::Took { now, .. }) = take(&seen).pop() else {
        panic!()
    };
    assert_eq!(
        words::outcome(&cards[0], &now),
        Some((
            Tone::Danger,
            "Imported 1 item into the vault. Mastercard: It has no number.".into()
        ))
    );
    app.act(Act::Dismiss {
        request: "VP2".into(),
    });
    assert_eq!(
        hub.sent(),
        [r#"vault_import {"proposalId":"VP2","dismiss":true}"#]
    );
    hub.answer(Ok(r#"{"items":[],"errors":[]}"#));
    let Some(Heard::Took { now, .. }) = take(&seen).pop() else {
        panic!()
    };
    assert_eq!(
        words::outcome(&cards[1], &now),
        Some((Tone::Quiet, "Not imported".into()))
    );
    // Nobody answers: the person reads why, in words.
    app.act(bring());
    hub.0.lock().unwrap().clear();
    let Some(Heard::Failed { why, .. }) = take(&seen).pop() else {
        panic!()
    };
    assert!(why.unwrap().starts_with("Not connected"));
}

#[test]
fn an_import_with_nothing_in_it_is_no_card() {
    let read =
        |json: &str| Item::import(&ImportCard::wire(Json::parse_str(json).unwrap()).unwrap());
    assert!(read(r#"{"proposalId":"VP1","state":"dismissed","why":"","items":[]}"#).is_none());
    let card = read(
        r#"{"proposalId":"VP1","state":"open","why":"x","items":[{"ref":"op://a/b","kind":"login","title":"a\u202eb"}]}"#,
    );
    assert!(card.unwrap().hidden);
}

/// What a machine opens the box with.
fn keys() -> (String, crypto_box::SecretKey) {
    let secret = crypto_box::SecretKey::from([7; 32]);
    (crate::b64::standard(secret.public_key().as_bytes()), secret)
}

fn opened(input: &str, secret: &crypto_box::SecretKey) -> String {
    let input = Json::parse_str(input).unwrap();
    let sealed = crate::b64::decode(&input.get("sealed").unwrap().str().unwrap()).unwrap();
    String::from_utf8(secret.unseal(&sealed).unwrap()).unwrap()
}

#[test]
fn only_the_sealed_box_leaves() {
    let (hub, app, seen) = app();
    let (key, secret) = keys();
    let value = "made-up-value-9f3a";
    app.act(Act::Give {
        request: "Q1".into(),
        seal_to: key.clone(),
        value: Secret::new(value),
    });
    let typed = Typed {
        username: "ada",
        password: value,
        ..Typed::default()
    };
    let login = Login::typed(login::asks(&[SignInField::Password]), typed);
    let act = Act::SignIn {
        request: "Q2".into(),
        seal_to: key,
        login,
        save: true,
    };
    assert!(!format!("{act:?}").contains(value));
    app.act(act);
    let sent: Vec<_> = hub
        .0
        .lock()
        .unwrap()
        .iter()
        .map(|(_, input, _)| input.clone())
        .collect();
    assert!(sent.iter().all(|s| !s.contains(value)));
    assert_eq!(opened(&sent[0], &secret), value);
    assert_eq!(
        opened(&sent[1], &secret),
        format!(r#"{{"username":"ada","password":"{value}"}}"#)
    );
    assert!(sent[1].ends_with(r#","save":true}"#) && !sent[0].contains("save"));
    // A key that isn't one: nothing goes out.
    app.act(Act::Give {
        request: "Q3".into(),
        seal_to: "nonsense".into(),
        value: Secret::new(value),
    });
    assert_eq!(hub.sent().len(), 2);
    hub.answer(Ok(r#"{"requestId":"Q1","fingerprint":"abc"}"#));
    let heard = take(&seen);
    assert_eq!(
        heard[0],
        Heard::Failed {
            request: "Q3".into(),
            code: "invalid".into(),
            why: None
        }
    );
    assert_eq!(
        heard[1],
        Heard::Took {
            request: "Q1".into(),
            after: 0,
            now: Now::is(State::Stored)
        }
    );
    assert!(!format!("{heard:?}").contains(value));
}

#[test]
fn a_skipped_request_says_who_skipped_it() {
    let (hub, app, seen) = app();
    app.act(Act::End {
        request: "Q1".into(),
    });
    hub.answer(Ok(
        r#"{"request":{"requestId":"Q1","state":"withdrawn","answeredBy":"human:p_1"}}"#,
    ));
    let [Heard::Took { now, .. }] = &take(&seen)[..] else {
        panic!()
    };
    assert_eq!(words::outcome(&card("Q1"), now).unwrap().1, "Skipped");
    assert_eq!(words::outcome(&card("Q42"), now).unwrap().1, "Dismissed");
}

#[test]
fn a_login_picked_in_1password_signs_in() {
    let (hub, app, seen) = app();
    let (key, secret) = keys();
    let picker = |now| Heard::Picker {
        request: "Q1".into(),
        now,
    };
    let search = || Act::Search {
        request: "Q1".into(),
        site: "shop.example".into(),
    };
    app.act(search());
    hub.answer(Ok("{}"));
    assert_eq!(take(&seen), [picker(Picker::Connect { problem: None })]);

    let token = Secret::new("ops_made-up");
    let machines = vec![("devbox".to_string(), key.clone())];
    app.act(Act::Connect {
        request: "Q1".into(),
        site: "shop.example".into(),
        token,
        machines,
    });
    let input = hub.0.lock().unwrap()[0].1.clone();
    let one = Json::parse_str(&input)
        .unwrap()
        .get("sealed")
        .unwrap()
        .items()
        .unwrap()
        .next()
        .unwrap();
    assert_eq!(opened(one.raw(), &secret), "ops_made-up");
    hub.answer(Ok("{}"));
    hub.answer(Ok(r#"{"token":{}}"#));
    let found = |at: &str, site: &str| {
        format!(
            r#"{{"ref":"{at}","title":"Shop","vault":"Team","kind":"login","sites":["{site}"]}}"#
        )
    };
    let list = format!(
        r#"{{"items":[{},{}]}}"#,
        found("r1", "shop.example"),
        found("r2", "other.example")
    );
    assert_eq!(hub.answer(Ok(&list)), "vault_import_search");
    let heard = take(&seen);
    assert_eq!(heard[0], picker(Picker::Searching));
    let Heard::Picker {
        now: Picker::Choose(found),
        ..
    } = &heard[1]
    else {
        panic!()
    };
    assert_eq!(found.iter().map(|f| &*f.item).collect::<Vec<_>>(), ["r1"]);

    let pick = |code| Act::Pick {
        request: "Q1".into(),
        item: "r1".into(),
        code,
        seal_to: key.clone(),
    };
    let saved = r#"{"items":[{"itemId":"i1","kind":"login","label":"Shop","meta":{"fields":["username"]}}]}"#;
    app.act(pick(true));
    hub.answer(Ok(saved));
    assert_eq!(
        take(&seen),
        [picker(Picker::Code {
            item: "i1".into(),
            title: "Shop".into()
        })]
    );
    app.act(pick(false));
    hub.answer(Ok(saved));
    assert_eq!(take(&seen), [picker(Picker::Filling)]);
    let input = hub.0.lock().unwrap()[0].1.clone();
    assert_eq!(opened(&input, &secret), r#"{"onePasswordItemId":"i1"}"#);
    assert!(input.contains(r#""save":false"#));
}

/// What is read of the hub's shapes is there in them, by that name and kind.
#[test]
fn reads_what_the_hub_sends() {
    let read = |name: &str| {
        let folder = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../desktop/src/shared/contracts/schema/"
        );
        std::fs::read_to_string(format!("{folder}{name}")).unwrap()
    };
    let (shared, tools) = (read("defs.json"), read("McpTools.json"));
    let defs = [&shared, &tools].map(|t| Json::parse_str(t).unwrap().get("$defs").unwrap());
    let def = |name: &str| {
        defs.iter()
            .find_map(|d| d.get(name))
            .unwrap_or_else(|| panic!("no {name}"))
    };
    fn check<'a>(def: &dyn Fn(&str) -> Json<'a>, at: Json<'a>, shape: &Shape, path: &str) {
        if let Some(name) = at.get("$ref").and_then(Json::str) {
            return check(def, def(name.rsplit('/').next().unwrap()), shape, path);
        }
        let kind = at.get("type").and_then(Json::str);
        let is = |word: &str| assert_eq!(kind.as_deref(), Some(word), "{path}");
        match shape {
            Shape::Any => {}
            Shape::Str if at.get("enum").or(at.get("oneOf")).is_some() => {}
            Shape::Str | Shape::Time => is("string"),
            Shape::Int => is("integer"),
            Shape::Num => assert!(
                matches!(kind.as_deref(), Some("number" | "integer")),
                "{path}"
            ),
            Shape::Bool => is("boolean"),
            Shape::Opt(inner) => check(def, at, inner, path),
            Shape::List(inner) => check(def, at.get("items").unwrap(), inner, path),
            // Every word of the hub's has its own here; a newer one still reads.
            Shape::Names(_, words) => {
                let each = at.get("oneOf").into_iter().flat_map(|o| o.items().unwrap());
                for part in each.chain([at]) {
                    let some = part
                        .get("enum")
                        .into_iter()
                        .flat_map(|e| e.items().unwrap());
                    for word in some.chain(part.get("const")).filter_map(Json::str) {
                        assert!(words.contains(&&*word), "{path}: {word}");
                    }
                }
            }
            Shape::Obj(name, fields) => {
                let at = def(name);
                let required: Vec<_> = at
                    .get("required")
                    .into_iter()
                    .flat_map(|r| r.items().unwrap())
                    .collect();
                for (key, shape) in fields() {
                    let path = format!("{path} > {name}.{key}");
                    let field = at
                        .get("properties")
                        .unwrap()
                        .get(key)
                        .unwrap_or_else(|| panic!("no {path}"));
                    let there = required.iter().any(|r| r.str().as_deref() == Some(key));
                    assert!(
                        there || matches!(shape, Shape::Opt(_)),
                        "{path} may be missing"
                    );
                    check(def, field, &shape, &path);
                }
            }
        }
    }
    for shape in shapes() {
        check(&def, Json::NULL, &shape, "");
    }
}
