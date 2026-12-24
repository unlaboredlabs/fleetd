//! What holds for every value: each guarantee of `calls/vault.rs` once. Every value here is made up.

use crypto_box::aead::OsRng;
use crypto_box::{PublicKey, SecretKey};

use super::super::trial::Trial;
use super::*;
use crate::b64;

const TYPED: &str = "made-up \"words\"\nof two lines";
const ITEM: &str = r#"{"itemId":"v1","kind":"login","label":"Library","scope":"hub","canEdit":true,"canReveal":true,"createdMs":1,"updatedMs":1,"meta":{"sites":["library.example"],"source":{"kind":"typed"}}}"#;

/// The hub's own pair.
struct Hub(SecretKey);

impl Hub {
    fn new() -> Self {
        Hub(SecretKey::generate(&mut OsRng))
    }
    fn key(&self) -> String {
        b64::standard(self.0.public_key().as_bytes())
    }
    fn status(&self) -> String {
        format!(r#"{{"hubBoxKey":"{}"}}"#, self.key())
    }
    /// What it opens of the `sealed` in a call's input.
    fn opens(&self, input: &str) -> String {
        let sealed = Json::parse_str(input).unwrap().get("sealed").unwrap();
        self.open(&sealed.str().unwrap())
    }
    fn open(&self, sealed: &str) -> String {
        String::from_utf8(self.0.unseal(&b64::decode(sealed).unwrap()).unwrap()).unwrap()
    }
}

/// The hub's answer to a reveal: `fields` sealed to the key the call came with.
fn revealed(input: &str, fields: &str) -> String {
    let key = Json::parse_str(input).unwrap().get("replyKey").unwrap();
    let key: [u8; 32] = b64::decode(&key.str().unwrap()).unwrap().try_into().unwrap();
    let sealed = PublicKey::from(key).seal(&mut OsRng, fields.as_bytes()).unwrap();
    format!(r#"{{"sealed":"{}"}}"#, b64::standard(&sealed))
}

fn vault(check: Check) -> Trial<Area> {
    let mut t = Trial::<Area>::default();
    t.area.check = check;
    t
}

fn input(t: &Trial<Area>, tool: &str) -> String {
    t.table.calls.iter().find(|c| c.0 == tool).unwrap().1.clone()
}

fn show(fields: Vec<&'static str>) -> Ask {
    Ask::Show {
        item: "v1".into(),
        label: "Library".into(),
        fields,
    }
}

fn copy(field: &'static str) -> Ask {
    Ask::Copy {
        item: "v1".into(),
        label: "Library’s password".into(),
        field,
    }
}

fn login(to: To, password: &str) -> Ask {
    let mut fields = Fields::default();
    fields.put("password", password);
    let save = Save {
        to,
        label: "Library".into(),
        sites: Some(vec!["library.example".into()]),
        secret: None,
        fields,
    };
    Ask::Save { n: 7, save }
}

#[test]
fn what_is_typed_leaves_only_sealed_to_the_hub() {
    let (hub, mut t) = (Hub::new(), vault(|_| Checked::No));
    let ask = login(To::Team(Kind::Login), TYPED);
    assert!(!format!("{ask:?}").contains("made-up"));
    t.ask(ask);
    assert_eq!(t.table.calls.len(), 1, "no value goes before the hub's key is here");
    assert_eq!(t.answer("vault_status", &hub.status()), "{}");
    let sent = t.answer("vault_save", &format!(r#"{{"item":{ITEM}}}"#));
    assert!(sent.starts_with(
        r#"{"kind":"login","label":"Library","sites":["library.example"],"sealed":""#
    ));
    assert!(!sent.contains("made-up"));
    let opened = hub.opens(&sent);
    let opened = Json::parse_str(&opened).unwrap();
    assert_eq!(opened.get("password").unwrap().str().unwrap(), TYPED);
    assert!(matches!(&t.table.said[..], [Heard::Saved(7, Ok(item))] if item.id == "v1"));
    assert!(t.table.kept.is_empty() && t.table.later.is_empty());
}

#[test]
fn nothing_is_sent_that_cant_be_sealed() {
    let mut t = vault(|_| Checked::No);
    t.ask(login(To::Item("v1".into()), "a\0b"));
    assert!(t.table.calls.is_empty());
    assert!(matches!(&t.table.said[..], [Heard::Saved(7, Err(why))] if why.message.contains("NUL")));
    for status in ["{}", r#"{"hubBoxKey":"AAAA"}"#] {
        t.table.said.clear();
        t.ask(login(To::Item("v1".into()), TYPED));
        t.answer("vault_status", status);
        assert!(t.table.calls.is_empty(), "{status}");
        assert!(matches!(&t.table.said[..], [Heard::Saved(7, Err(_))]));
    }
}

#[test]
fn an_edit_without_a_new_value_needs_no_key() {
    let mut t = vault(|_| Checked::No);
    let bot = BotId {
        machine: "devbox".into(),
        project: "storefront".into(),
    };
    for (to, starts) in [
        (To::Item("v1".into()), r#"{"itemId":"v1","label":"A_NAME","secret":true}"#),
        (
            To::Env("A_NAME".into(), bot),
            r#"{"kind":"env","scope":"project","machineId":"devbox","projectId":"storefront","envName":"A_NAME","label":"A_NAME","secret":true}"#,
        ),
    ] {
        let save = Save {
            to,
            label: "A_NAME".into(),
            sites: None,
            secret: Some(true),
            fields: Fields::default(),
        };
        t.ask(Ask::Save { n: 1, save });
        assert_eq!(t.refuse("vault_save", CallError::offline()), starts);
    }
}

#[test]
fn the_passphrase_leaves_only_sealed_to_the_hub() {
    let (hub, mut t) = (Hub::new(), vault(|_| Checked::No));
    t.ask(Ask::Unlock(Secret::new("made-up pass phrase")));
    t.answer("vault_status", &hub.status());
    let sent = t.answer("vault_unlock", "{}");
    assert_eq!(hub.opens(&sent), r#"{"passphrase":"made-up pass phrase"}"#);
    assert_eq!(t.table.said, [Heard::Unlocked(None)]);
}

#[test]
fn a_value_is_asked_for_only_after_a_clear_yes() {
    fn words(what: &str) -> Checked {
        assert_eq!(what, "show Library");
        Checked::No
    }
    fn no_way(_: &str) -> Checked {
        Checked::Cant("No way to ask.")
    }
    // As the area is before the program gave it its computer's check, too.
    for check in [words as Check, no_way, check()] {
        let mut t = vault(check);
        t.ask(show(vec!["password"]));
        assert!(t.table.calls.is_empty());
        t.back();
        assert!(t.table.calls.is_empty());
        assert!(matches!(&t.table.said[..], [Heard::Shown(_, Err(_))]));
        assert!(t.area.passed.is_empty());
    }
    let mut t = vault(words);
    t.ask(show(vec!["password"]));
    t.back();
    assert!(matches!(&t.table.said[..], [Heard::Shown(_, Err(no))] if no.code == "cancelled"));
}

#[test]
fn a_yes_covers_its_item_for_half_a_minute() {
    let mut t = vault(|_| Checked::Yes);
    t.ask(show(vec!["password"]));
    t.back();
    assert!(t.table.later.is_empty());
    t.ask(copy("password"));
    assert_eq!((t.table.calls.len(), t.table.later.len()), (2, 0));
    t.ask(Ask::Show {
        item: "v2".into(),
        label: "Other".into(),
        fields: vec!["password"],
    });
    assert_eq!(t.table.later.len(), 1, "another item asks for itself");
    t.area.passed[0].1 = Instant::now();
    t.ask(copy("password"));
    assert_eq!((t.table.calls.len(), t.table.later.len()), (2, 2));
}

#[test]
fn a_value_comes_sealed_to_a_key_of_one_answer_and_prints_nowhere() {
    let mut t = vault(|_| Checked::Yes);
    t.ask(show(vec!["username", "password"]));
    t.back();
    t.ask(show(vec!["username", "password"]));
    let (first, second) = (t.table.calls[0].1.clone(), t.table.calls[1].1.clone());
    assert_ne!(first, second, "a new key each time");
    assert!(first.starts_with(r#"{"itemId":"v1","fields":["username","password"],"replyKey":""#));
    let sealed = revealed(&first, r#"{"username":"ada","password":"made-up \"1\""}"#);
    t.answer("vault_reveal", &sealed);
    // The first one's box is nothing to the second key.
    t.answer("vault_reveal", &sealed);
    let [Heard::Shown(_, Ok(values)), Heard::Shown(_, Err(_))] = &t.table.said[..] else {
        panic!()
    };
    assert_eq!(values.get("password"), Some("made-up \"1\""));
    let printed = format!("{:?}", t.table.said);
    assert!(!printed.contains("made-up") && !printed.contains("ada"));
    assert!(t.table.kept.is_empty() && t.table.sent.is_empty());
}

#[test]
fn a_copy_is_one_field_and_an_expiry_as_people_write_it() {
    let mut t = vault(|_| Checked::Yes);
    t.ask(copy("expiry"));
    t.back();
    let asked = input(&t, "vault_reveal");
    assert!(asked.contains(r#""fields":["month","year"]"#));
    t.answer("vault_reveal", &revealed(&asked, r#"{"month":"04","year":"2031"}"#));
    let Some(Heard::Copy { got: Ok(copied), .. }) = t.table.said.pop() else {
        panic!()
    };
    assert_eq!((copied.words(), &*format!("{copied:?}")), ("04/31", "Copied(…)"));
    t.ask(copy("password"));
    let asked = input(&t, "vault_reveal");
    t.answer("vault_reveal", &revealed(&asked, r#"{"password":""}"#));
    let said = t.table.said.pop();
    assert!(matches!(said, Some(Heard::Copy { got: Err(why), .. }) if why.code == "not_found"));
}

#[test]
fn only_what_is_on_show_is_read_and_none_of_it_kept() {
    let mut t = vault(|_| Checked::No);
    let list = What::List { bot: None, trash: false };
    t.event(r#"{"type":"vault.changed","data":{"itemId":"v1","scope":"hub"}}"#);
    assert!(t.table.calls.is_empty());
    t.ask(Ask::Watch(vec![list.clone(), What::Item("v1".into())]));
    assert_eq!(t.answer("vault_list", &format!(r#"{{"items":[{ITEM}]}}"#)), "{}");
    t.answer("vault_get", &format!(r#"{{"item":{ITEM},"activity":[]}}"#));
    assert!(matches!(&t.table.said[..], [Heard::List { got: Ok(l), .. }, Heard::Item(_, Ok(_))] if l.len() == 1));
    t.event(r#"{"type":"vault.used","data":{"itemId":"v2"}}"#);
    assert!(t.table.calls.is_empty());
    t.event(r#"{"type":"vault.used","data":{"itemId":"v1"}}"#);
    t.refuse("vault_get", CallError::offline());
    // The link came back with nothing missed: only what failed is read again.
    t.connected(true);
    assert_eq!(t.table.calls.len(), 1);
    t.answer("vault_get", &format!(r#"{{"item":{ITEM},"activity":[]}}"#));
    t.ask(Ask::Watch(vec![list]));
    t.event(r#"{"type":"vault.changed","data":{"itemId":"v1","scope":"hub"}}"#);
    let left: Vec<_> = t.table.calls.iter().map(|c| c.0.as_str()).collect();
    assert_eq!(left, ["vault_list"]);
    assert!(t.table.kept.is_empty());
}

#[test]
fn the_vaults_own_reasons_are_said_in_words() {
    let mut t = vault(|_| Checked::Yes);
    t.ask(show(vec!["password"]));
    t.back();
    let locked = CallError {
        reason: Some("vault_locked".into()),
        ..CallError::offline()
    };
    t.refuse("vault_reveal", locked);
    let Some(Heard::Shown(_, Err(why))) = t.table.said.pop() else {
        panic!()
    };
    assert_eq!(why.message, "The vault is locked. Unlock it under Settings › Vault.");
}

#[test]
fn a_1password_token_goes_sealed_to_each_machine() {
    let (a, b, mut t) = (Hub::new(), Hub::new(), vault(|_| Checked::No));
    let holds = |name: &str, hub: &Hub| Holds {
        machine: name.into(),
        name: name.into(),
        key: hub.key(),
    };
    let to = || vec![holds("devbox", &a), holds("laptop", &b)];
    let set = |token: &str, to| Ask::SetToken {
        token: Secret::new(token),
        to,
    };
    t.ask(set("  \"ops_madeup\"\n", to()));
    let sent = t.answer("onepassword_set", r#"{"token":{"sealedOn":[]}}"#);
    assert!(!sent.contains("ops_"));
    let sent = Json::parse_str(&sent).unwrap().get("sealed").unwrap();
    for (one, hub) in sent.items().unwrap().zip([&a, &b]) {
        assert_eq!(hub.open(&one.get("sealed").unwrap().str().unwrap()), "ops_madeup");
    }
    assert_eq!(t.table.said, [Heard::TokenSaved(None)]);
    let mut odd = to();
    odd[1].key = "AAAA".into();
    for (token, to, says) in [
        ("made-up", to(), "starts with ops_"),
        ("ops_a b", to(), "starts with ops_"),
        ("ops_madeup", Vec::new(), "No machine"),
        ("ops_madeup", odd, "laptop: "),
    ] {
        t.table.said.clear();
        t.ask(set(token, to));
        assert!(t.table.calls.is_empty());
        assert!(
            matches!(&t.table.said[..], [Heard::TokenSaved(Some(why))] if why.message.contains(says)),
            "{says}"
        );
    }
}

#[test]
fn without_a_vault_a_secret_variable_goes_sealed_to_the_bots_machine() {
    let (machine, mut t) = (Hub::new(), vault(|_| Checked::No));
    let bot = || BotId {
        machine: "devbox".into(),
        project: "storefront".into(),
    };
    let set = |key: Option<String>| Ask::EnvSet {
        n: 3,
        bot: bot(),
        key,
        set: vec![
            ("PLAIN".into(), New::Plain(Plain("shown".into()))),
            ("HIDDEN".into(), New::Secret(Secret::new("made-up"))),
        ],
        remove: vec!["OLD".into()],
    };
    t.ask(set(None));
    assert!(t.table.calls.is_empty());
    assert!(matches!(&t.table.said[..], [Heard::Done(3, Some(_))]));
    t.ask(set(Some(machine.key())));
    let sent = t.answer("project_env_set", r#"{"env":[]}"#);
    assert!(sent.contains(r#"{"kind":"plain","name":"PLAIN","value":"shown"}"#));
    assert!(sent.ends_with(r#""remove":["OLD"]}"#) && !sent.contains("made-up"));
    let all = Json::parse_str(&sent).unwrap().get("set").unwrap();
    let secret = all.items().unwrap().nth(1).unwrap().get("sealed").unwrap();
    assert_eq!(machine.open(&secret.str().unwrap()), "made-up");
}
