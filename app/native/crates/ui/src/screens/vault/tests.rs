//! What the pages promise: a value is on show only after its answer and never longer than said, what is typed is wiped
//! with its form, nothing of either is in a toast or in what prints, and every state has its words. On the made-up
//! items of the pictures.

use std::sync::mpsc::{Receiver, channel};

use link::PROTOCOL;
use link::calls;
use link::calls::settings::{About, Heard as Said};
use link::calls::vault::{Came, Candidate, Save, To, Token, Used, Values};
use link::json::Json;
use link::model::{Bot, Command, Conn, Event};
use link::wire::Wire;
use rune::{Env, Key, KeyEvent, Runtime};

use super::*;

const DATA: &str = include_str!("../../../examples/scenes/vault.json");
const BOT: &str = "dcffccea-c5a7-40a6-940d-7f70239ffa22";
const GITHUB: &str = "V00000000000000000000000000000001";
const VISA: &str = "V00000000000000000000000000000004";
const HIDDEN: &str = "made-up-hunter2";

struct Window {
    rt: Runtime<App>,
    sent: Receiver<Command>,
    at: f64,
}

/// What the first call of this name, whose input names `of`, answered.
fn call(tool: &str, of: &str, field: &str) -> Json<'static> {
    let its = |c: &Json| {
        c.get("tool").and_then(Json::str).as_deref() == Some(tool)
            && c.get("input").is_some_and(|i| i.raw().contains(of) && !i.raw().contains("trash"))
    };
    let all = Json::parse_str(DATA).and_then(Json::items);
    let one = all.and_then(|mut all| all.find(its)).unwrap_or_else(|| panic!("no {tool} of {of}"));
    one.get("outcome").and_then(|o| o.get("output")?.get(field)).expect("its answer")
}

fn all<T: Wire>(raw: Json<'_>) -> Vec<T> {
    raw.items().into_iter().flatten().filter_map(T::wire).collect()
}

fn why() -> Trouble {
    Trouble {
        code: "unavailable".into(),
        message: "The workspace didn't answer.".into(),
        fix: Some("Try again in a moment.".into()),
    }
}

fn bot() -> BotId {
    BotId { machine: "devbox".into(), project: BOT.into() }
}

fn window(page: Page, admin: bool, vault: bool, size: (f32, f32)) -> Window {
    let (link, sent) = channel();
    let mut s = App { link: Some(link), ..App::default() };
    s.apply(Event::Conn(Conn::Live { hub: "https://hub.example".into(), protocol: PROTOCOL }));
    let shop = Bot { id: bot(), title: "storefront".into(), ..Bot::default() };
    s.apply(Event::Bots(vec![shop]));
    let about = About { version: "0.9.4".into(), admin, without: Vec::new() };
    settings::heard(&mut s, Said::About(about));
    if vault {
        s.features.extend(["vault", "vault_team"].map(String::from));
    }
    let rt = Runtime::new(s, crate::view, size, Env::new(false, 1.0));
    let mut w = Window { rt, sent, at: 0.0 };
    w.rt.window_focus(true);
    w.frames();
    settings::show(&mut w.rt.state, page);
    w.frames();
    w
}

/// The page with its list on it.
fn listed(page: Page, admin: bool) -> Window {
    let mut w = window(page, admin, true, (1180.0, 820.0));
    let (bot, of) = match page {
        Page::BotVault => (Some(bot()), BOT),
        _ => (None, "{}"),
    };
    let got = Ok(all(call("vault_list", of, "items")));
    w.hear(Heard::List { bot, trash: false, got });
    w.hear(Heard::Status(Ok(Status::wire(status(false)).expect("status"))));
    w
}

fn status(locked: bool) -> Json<'static> {
    let all = Json::parse_str(DATA).and_then(Json::items);
    let its = |c: &Json| c.get("tool").and_then(Json::str).as_deref() == Some("vault_status");
    let one = all.and_then(|mut all| all.find(its)).and_then(|c| c.get("outcome")?.get("output"));
    let raw = one.expect("status").raw();
    let raw = if locked { raw.replace("\"locked\": false", "\"locked\": true") } else { raw.into() };
    Json::parse_str(raw.leak()).expect("status")
}

/// An item's own page.
fn opened(id: &str) -> Window {
    let mut w = listed(Page::Vault, true);
    w.click(&format!("vault.item.{id}"));
    let item = Item::wire(call("vault_get", id, "item")).expect("item");
    let used = all::<Used>(call("vault_get", id, "activity"));
    w.hear(Heard::Item(id.into(), Ok(Box::new((item, used)))));
    w.asks();
    w
}

/// Its page with the values on show.
fn shown() -> Window {
    let mut w = opened(GITHUB);
    w.click("vault.show");
    assert!(!w.says(HIDDEN), "nothing before the answer");
    w.hear(Heard::Shown(GITHUB.into(), Ok(Values::made_up(&[("password", HIDDEN)]))));
    assert!(w.values(), "on show");
    w
}

impl Window {
    fn frames(&mut self) {
        self.rt.invalidate();
        for _ in 0..5 {
            self.at += 0.1;
            let now = self.at;
            self.rt.update_if(|s, tx| crate::poll(s, now, tx));
            self.rt.frame(now);
        }
    }
    fn hear(&mut self, heard: Heard) {
        self.rt.state.apply(Event::Heard(calls::Heard::Vault(heard)));
        self.frames();
    }
    fn there(&self, key: &str) -> bool {
        self.rt.presented(key).is_some()
    }
    fn click(&mut self, key: &str) {
        for _ in 0..30 {
            let place = self.rt.presented(key);
            let [x, y, w, h] = place.unwrap_or_else(|| panic!("no {key}")).0;
            let (x, y) = (x + w / 2.0, y + h / 2.0);
            if y < 760.0 {
                self.rt.pointer_down(x, y);
                self.rt.pointer_up(x, y);
                return self.frames();
            }
            self.rt.wheel(700.0, 400.0, -100.0);
            self.frames();
        }
        panic!("{key} is never on show");
    }
    fn types(&mut self, key: &str, words: &str) {
        self.click(key);
        self.rt.paste(words);
        self.frames();
    }
    fn press(&mut self, key: Key) {
        self.rt.key(KeyEvent { key, mods: Default::default() });
        self.frames();
    }
    /// All that who asks the window what it shows is told.
    fn says(&self, words: &str) -> bool {
        format!("{:?}", self.rt.elements()).contains(words)
    }
    fn mine(&self) -> &State {
        &self.rt.state.screens.vault
    }
    fn values(&self) -> bool {
        self.mine().open.as_ref().is_some_and(|open| open.shown.is_some())
    }
    fn toast(&self) -> String {
        self.rt.state.toast.as_ref().map_or(String::new(), |t| t.title().into())
    }
    /// What the pages asked for since last time, but for what they only read.
    fn asks(&mut self) -> Vec<Ask> {
        let own = |c| match c {
            Command::Ask(calls::Ask::Vault(ask)) => Some(ask),
            _ => None,
        };
        let all = self.sent.try_iter().filter_map(own);
        all.filter(|ask| !matches!(ask, Ask::Watch(_) | Ask::Read(_))).collect()
    }
    fn save(&mut self) -> (u32, Save) {
        match self.asks().pop() {
            Some(Ask::Save { n, save }) => (n, save),
            other => panic!("not a save: {other:?}"),
        }
    }
}

#[test]
fn a_value_is_asked_for_by_the_person_and_only_its_own_answer_shows_it() {
    let mut w = opened(GITHUB);
    w.hear(Heard::Shown(GITHUB.into(), Ok(Values::made_up(&[("password", HIDDEN)]))));
    assert!(!w.values(), "nobody asked");
    w.click("vault.show");
    let asks = w.asks();
    let all = ["username", "password", "totp"];
    assert!(
        matches!(&asks[..], [Ask::Show { item, label, fields }] if item == GITHUB
            && label == "GitHub (bot)" && all.iter().all(|f| fields.contains(f))),
        "{asks:?}"
    );
    w.hear(Heard::Shown(VISA.into(), Ok(Values::made_up(&[("number", HIDDEN)]))));
    assert!(!w.values(), "another item's");
    // Someone who said no is told nothing, and may ask again.
    let no = Trouble { code: "cancelled".into(), ..Trouble::default() };
    w.hear(Heard::Shown(GITHUB.into(), Err(no)));
    assert!(!w.values() && w.rt.state.toast.is_none());
    w.click("vault.show");
    assert_eq!(w.asks().len(), 1);
    w.hear(Heard::Shown(GITHUB.into(), Err(why())));
    assert!(!w.values() && w.toast() == "Couldn't show it" && w.says("didn't answer"));
}

#[test]
fn what_is_shown_goes_after_half_a_minute() {
    let mut w = shown();
    w.at += 28.0;
    w.frames();
    assert!(w.values());
    w.at += 2.0;
    w.frames();
    assert!(!w.values() && w.there("vault.show"));
}

#[test]
fn what_is_shown_goes_with_the_window_the_page_and_the_edit() {
    type Go = fn(&mut Window);
    let away: [(&str, Go); 5] = [
        ("another window", |w| {
            w.rt.window_focus(false);
            w.frames();
        }),
        ("Hide", |w| w.click("vault.show")),
        ("Edit", |w| w.click("vault.edit")),
        ("another page", |w| w.click("page.Machines")),
        ("Settings closed", |w| w.press(Key::Escape)),
    ];
    for (what, go) in away {
        let mut w = shown();
        go(&mut w);
        assert!(!w.values(), "{what}");
    }
}

/// The system's own dialog has the keyboard while it asks, and may hand it back after its answer.
#[test]
fn an_answer_that_is_there_before_the_window_is_back_in_front_is_shown() {
    let mut w = opened(GITHUB);
    w.click("vault.show");
    w.rt.window_focus(false);
    w.frames();
    w.hear(Heard::Shown(GITHUB.into(), Ok(Values::made_up(&[("password", HIDDEN)]))));
    w.rt.window_focus(true);
    w.frames();
    assert!(w.values());
    w.rt.window_focus(false);
    w.frames();
    assert!(!w.values());
}

#[test]
fn a_value_on_show_is_told_to_nothing_that_asks_the_window() {
    let w = shown();
    assert!(!w.says(HIDDEN), "nor in what a screen reader or a test tool gets");
    assert!(w.rt.state.toast.is_none());
    let printed = format!("{:?}", Heard::Shown("V1".into(), Ok(Values::made_up(&[("password", HIDDEN)]))));
    assert!(!printed.contains(HIDDEN), "{printed}");
}

#[test]
fn a_copy_goes_to_the_clipboard_and_no_further() {
    let mut w = opened(GITHUB);
    w.click("vault.password.copy");
    let asks = w.asks();
    assert!(matches!(&asks[..], [Ask::Copy { field: "password", .. }]), "{asks:?}");
    let got = Ok(Copied::made_up(HIDDEN));
    w.hear(Heard::Copy { item: GITHUB.into(), field: "password", got });
    assert!(w.mine().copied.is_none(), "handed over at once");
    assert!(w.toast().contains("Copied the password"), "{}", w.toast());
    assert!(!w.toast().contains(HIDDEN) && !w.says(HIDDEN));
    // One for an item no longer on show is dropped.
    w.rt.state.toast = None;
    w.hear(Heard::Copy { item: VISA.into(), field: "number", got: Ok(Copied::made_up(HIDDEN)) });
    assert!(w.mine().copied.is_none() && w.rt.state.toast.is_none());
}

#[test]
fn whoever_may_not_see_a_value_has_no_button_for_it() {
    let w = opened(VISA);
    assert!(!w.there("vault.show") && !w.there("vault.number.copy") && !w.there("vault.edit"));
    assert!(w.says("Only its creator or an admin can show it."));
}

#[test]
fn a_new_login_leaves_as_a_secret_and_its_form_is_wiped() {
    let mut w = listed(Page::Vault, true);
    w.click("vault.add");
    w.click("menu-0");
    w.click("vault.go");
    assert!(w.asks().is_empty() && w.there("vault.trouble"), "it says what is missing");
    w.types("vault.label", "Wiki");
    w.types("vault.sites", "https://wiki.example.com/login");
    w.types("vault.password", HIDDEN);
    assert!(!w.says(HIDDEN), "typed as dots");
    w.click("vault.go");
    let (n, save) = w.save();
    assert!(!format!("{save:?}").contains(HIDDEN), "{save:?}");
    assert_eq!((save.label.as_str(), save.sites.as_deref()), ("Wiki", Some(&["wiki.example.com".to_string()][..])));
    // Sent once, however often Return is pressed.
    w.press(Key::Enter);
    assert!(w.asks().is_empty());
    w.hear(Heard::Done(n, Some(why())));
    assert!(w.there("vault.trouble") && !w.says(HIDDEN), "a refusal keeps the form");
    w.click("vault.go");
    let (n, _) = w.save();
    let item = Item::wire(call("vault_get", GITHUB, "item")).expect("item");
    w.hear(Heard::Saved(n, Ok(Box::new(item))));
    assert!(w.mine().sheet.is_none(), "wiped with its form");
    assert!(w.toast().starts_with("Added GitHub (bot)"), "{}", w.toast());
}

#[test]
fn a_late_answer_leaves_what_was_opened_since_alone() {
    let item = |id: &str| Item::wire(call("vault_get", GITHUB, "item")).map(|it| Item { id: id.into(), ..it }).expect("item");
    let mut w = listed(Page::Vault, true);
    let open = |w: &Window| w.mine().open.as_ref().map(|open| open.id.clone());
    let show = |w: &mut Window, id: &str| w.rt.state.screens.vault.open = Some(item::Open::new(item(id)));
    // Brought back, deleted or given to other bots while another item's page is open: that page stays as it is.
    for after in [After::Restored, After::Deleted("GitHub".into()), After::Gone("GitHub".into()), After::UsedBy] {
        show(&mut w, GITHUB);
        send(&mut w.rt.state, after, false, |n| Ask::Restore { n, item: GITHUB.into() });
        let n = w.mine().n;
        show(&mut w, VISA);
        let open_now = w.rt.state.screens.vault.open.as_mut().expect("open");
        (open_now.busy, open_now.by) = (true, Some(calls::vault::UsedBy::All));
        w.hear(Heard::Done(n, None));
        assert_eq!(open(&w).as_deref(), Some(VISA));
        assert!(w.mine().open.as_ref().is_some_and(|open| open.busy && open.by.is_some()));
    }
    // One that failed, too.
    show(&mut w, GITHUB);
    send(&mut w.rt.state, After::Restored, false, |n| Ask::Restore { n, item: GITHUB.into() });
    let n = w.mine().n;
    show(&mut w, VISA);
    w.rt.state.screens.vault.open.as_mut().expect("open").busy = true;
    w.hear(Heard::Done(n, Some(why())));
    assert!(w.mine().open.as_ref().is_some_and(|open| open.busy));
    // Its own page closes.
    show(&mut w, GITHUB);
    send(&mut w.rt.state, After::Restored, false, |n| Ask::Restore { n, item: GITHUB.into() });
    let n = w.mine().n;
    w.hear(Heard::Done(n, None));
    assert_eq!(open(&w), None);
}

#[test]
fn an_item_added_late_opens_no_page_elsewhere() {
    let mut w = listed(Page::Vault, true);
    w.click("vault.add");
    w.click("menu-0");
    w.types("vault.label", "Wiki");
    w.types("vault.sites", "https://wiki.example.com/login");
    w.types("vault.password", HIDDEN);
    w.click("vault.go");
    let (n, _) = w.save();
    settings::show(&mut w.rt.state, Page::BotVault);
    w.frames();
    let item = Item::wire(call("vault_get", GITHUB, "item")).expect("item");
    w.hear(Heard::Saved(n, Ok(Box::new(item))));
    assert!(w.mine().open.is_none(), "a bot's page isn't where it was added");
    assert!(w.toast().starts_with("Added GitHub (bot)"), "{}", w.toast());
}

#[test]
fn another_bots_variables_that_come_late_replace_none() {
    let mut w = window(Page::Bot, true, false, (1180.0, 820.0));
    let on = w.mine().at.as_ref().and_then(|(_, bot)| bot.clone()).expect("a bot");
    w.hear(Heard::Env(on.clone(), Ok(Vec::new())));
    let other = BotId { machine: "devbox".into(), project: "another".into() };
    w.hear(Heard::Env(other, Err(why())));
    let (whose, vars) = w.mine().vars.as_ref().expect("its own");
    assert!(*whose == on && vars.trouble.is_none() && vars.last.is_some());
}

#[test]
fn an_edit_sends_only_what_was_typed() {
    let mut w = opened(GITHUB);
    w.click("vault.edit");
    w.types("vault.password", HIDDEN);
    w.click("vault.totp.clear");
    w.click("vault.go");
    let (_, save) = w.save();
    assert_eq!(save.to, To::Item(GITHUB.into()));
    let printed = format!("{save:?}");
    assert!(printed.contains("password") && printed.contains("totp"), "{printed}");
    assert!(!printed.contains("username") && !printed.contains(HIDDEN), "{printed}");
}

#[test]
fn a_value_an_agent_asked_for_keeps_its_name_through_an_edit() {
    let id = "V0000000000000000000000000000001e";
    let mut w = listed(Page::BotVault, true);
    w.click(&format!("vault.item.{id}"));
    let mut item = Item::wire(call("vault_get", id, "item")).expect("item");
    // The hub's own key for it, which nobody is to see.
    item.env = Some("sink:devbox:/home/dev/src/storefront/.env:DATABASE_URL".into());
    w.hear(Heard::Item(id.into(), Ok(Box::new((item, Vec::new())))));
    w.asks();
    w.click("vault.edit");
    assert!(!w.says("sink:"));
    w.types("vault.value", HIDDEN);
    w.click("vault.go");
    assert_eq!(w.save().1.label, "DATABASE_URL");
}

fn pasted(words: &str) -> Window {
    let mut w = listed(Page::BotVault, true);
    w.click("vault.add");
    w.click("menu-1");
    w.types("vault.paste", words);
    w.click("vault.go");
    w
}

#[test]
fn a_line_that_fails_holds_up_none_of_the_others() {
    let mut w = pasted("ONE=1\nTWO=made-up-two\nTHREE=3\nFOUR=4");
    let item = || Box::new(Item::wire(call("vault_get", GITHUB, "item")).expect("item"));
    for name in ["ONE", "TWO", "THREE", "FOUR"] {
        let (n, save) = w.save();
        assert_eq!(save.to, To::Env(name.into(), bot()));
        assert!(!format!("{save:?}").contains("made-up-two"));
        let fails = ["TWO", "FOUR"].contains(&name);
        w.hear(Heard::Saved(n, if fails { Err(why()) } else { Ok(item()) }));
    }
    let trouble = w.mine().sheet.as_ref().and_then(|s| s.trouble.clone()).unwrap_or_default();
    assert!(trouble.starts_with("TWO, FOUR: ") && trouble.ends_with("Saved 2 variables."), "{trouble}");
    w.click("vault.go");
    for name in ["TWO", "FOUR"] {
        let (n, save) = w.save();
        assert_eq!(save.to, To::Env(name.into(), bot()), "what is saved isn't sent again");
        w.hear(Heard::Saved(n, Ok(item())));
    }
    assert!(w.mine().sheet.is_none() && w.toast().starts_with("Saved 4 variables"), "{}", w.toast());
}

#[test]
fn a_pasted_name_that_is_there_gets_the_new_value() {
    // Its own; one another bot shares with it, which stays that bot's; one that is written to a file.
    let mut w = pasted("SENTRY_DSN=1\nTAX_API_KEY=2\nDATABASE_URL=3\nNEW=4");
    let item = |id: &str| {
        let mut it = Item::wire(call("vault_get", GITHUB, "item")).expect("item");
        it.id = id.into();
        Box::new(it)
    };
    let new = |name: &str| To::Env(name.into(), bot());
    let own = To::Item("V00000000000000000000000000000021".into());
    for to in [own, new("TAX_API_KEY"), new("DATABASE_URL")] {
        let (n, save) = w.save();
        assert_eq!(save.to, to);
        w.hear(Heard::Saved(n, Ok(item("v-tax"))));
    }
    let (n, _) = w.save();
    w.hear(Heard::Saved(n, Err(why())));
    // Another value for one this paste has just made, before the list was read again.
    w.types("vault.paste", "\nTAX_API_KEY=5");
    w.click("vault.go");
    let mut to = Vec::new();
    while w.mine().sheet.is_some() {
        let (n, save) = w.save();
        to.push(save.to);
        w.hear(Heard::Saved(n, Ok(item("v-tax"))));
    }
    assert!(to.contains(&To::Item("v-tax".into())) && to.contains(&new("NEW")) && to.len() == 2, "{to:?}");
}

#[test]
fn a_long_paste_scrolls_in_its_field() {
    let mut w = listed(Page::BotVault, true);
    w.click("vault.add");
    w.click("menu-1");
    let place = |w: &Window, key: &str| w.rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0;
    let start = place(&w, "vault.paste.box");
    let words: Vec<_> = (0..40).map(|i| format!("NAME_{i}=made-up-{i}")).collect();
    w.types("vault.paste", &words.join("\n"));
    let [_, top, _, high] = place(&w, "vault.paste.box");
    assert!(high > start[3] && high < 320.0, "it grows to its limit alone: {high}");
    let clip = w.rt.presented("vault.paste.box/scroll").expect("the part that scrolls").0;
    assert!(clip[1] >= top && clip[1] + clip[3] <= top + high, "{clip:?}");
    let [_, y, _, h] = place(&w, "vault.paste");
    assert!(h > 40.0 * 20.0, "all its lines are there: {h}");
    assert!((y + h - clip[1] - clip[3]).abs() < 24.0, "with the last one, where the caret is, on show");
}

#[test]
fn an_import_keeps_what_did_not_come_in() {
    let mut w = listed(Page::Vault, true);
    w.click("vault.add");
    w.click("menu-5");
    w.hear(Heard::Token(Ok(Some(Token::wire(call("onepassword_get", "", "token")).expect("token")))));
    w.types("vault.import.search", "a");
    w.press(Key::Enter);
    let n = match &w.asks()[..] {
        [Ask::Find { n, query }] if query == "a" => *n,
        other => panic!("{other:?}"),
    };
    let found: Vec<Candidate> = all(call("vault_import_search", "", "items"));
    let new: Vec<_> = found.iter().filter(|c| c.imported.is_none()).map(|c| c.at.clone()).collect();
    assert!(new.len() > 1);
    w.hear(Heard::Found(n, Ok(found)));
    w.click("vault.go");
    let n = match &w.asks()[..] {
        [Ask::Import { n, refs }] => {
            assert_eq!(*refs, new, "all but those already here");
            *n
        }
        other => panic!("{other:?}"),
    };
    let errors = vec![(new[0].clone(), "It has no password".to_string())];
    w.hear(Heard::Imported(n, Ok(Came { items: new.len() - 1, errors })));
    assert!(w.says("It has no password"));
    w.click("vault.go");
    assert!(matches!(&w.asks()[..], [Ask::Import { refs, .. }] if refs[..] == new[..1]));
}

#[test]
fn every_state_has_its_words() {
    for size in [(1180.0, 820.0), (720.0, 820.0)] {
        let mut w = window(Page::Vault, true, true, size);
        w.hear(Heard::List { bot: None, trash: false, got: Err(why()) });
        assert!(w.says("Couldn't read the vault"), "failed");
        w.hear(Heard::List { bot: None, trash: false, got: Ok(Vec::new()) });
        assert!(w.there("vault.add") && !w.says("Couldn't read the vault"), "empty");
        let got = Ok(all(call("vault_list", "{}", "items")));
        w.hear(Heard::List { bot: None, trash: false, got });
        assert!(w.there(&format!("vault.item.{GITHUB}")));
        // Offline what was read stays, and nothing can be asked.
        w.rt.state.apply(Event::Conn(Conn::Connecting { hub: "https://hub.example".into(), attempt: 2 }));
        w.frames();
        w.click(&format!("vault.item.{GITHUB}"));
        assert!(w.says("GitHub (bot)"), "offline");
        w.asks();
        w.click("vault.show");
        assert!(w.asks().is_empty() && !w.values());
    }
}

#[test]
fn a_locked_vault_is_unlocked_by_an_admin_alone() {
    for admin in [true, false] {
        let mut w = listed(Page::Vault, admin);
        assert!(!w.there("vault.unlock") && w.there("vault.rotate") == admin);
        w.hear(Heard::Status(Ok(Status::wire(status(true)).expect("status"))));
        assert!(w.says("The vault is locked.") && w.there("vault.unlock") == admin);
        if !admin {
            continue;
        }
        w.click("vault.unlock");
        w.rt.paste(HIDDEN);
        w.frames();
        w.click("vault.go");
        let asks = w.asks();
        assert!(matches!(&asks[..], [Ask::Unlock(typed)] if typed.words() == HIDDEN));
        assert!(!format!("{asks:?}").contains(HIDDEN) && !w.says(HIDDEN));
        w.hear(Heard::Unlocked(None));
        assert!(w.mine().sheet.is_none() && w.toast().contains("unlocked"));
    }
}
