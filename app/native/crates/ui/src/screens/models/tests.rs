//! AI & models pressed through as a person does, against a stand-in for the workspace: what is asked of it goes through
//! the link's own area, so a test holds the page and the calls together. What it answers is made up (`tests.json`).

use std::collections::HashMap;
use std::path::Path;
use std::sync::mpsc::{Receiver, channel};
use std::time::Duration;

use link::calls::models::{Area as Models, Tag};
use link::calls::settings::{About, Heard as Said};
use link::calls::{self, Area, Desk};
use link::conn::CallError;
use link::json::Json;
use link::model::{Bot, Command, Conn, Event, Machine};
use rune::{ElementInfo, Env, Key, KeyEvent, Runtime};

use super::*;

/// Made up, and never one that opens anything.
const TYPED: &str = "sk-made-up-0123456789";

/// The workspace: what it answers, and what it was asked.
#[derive(Default)]
struct Hub {
    answers: HashMap<String, Result<String, CallError>>,
    /// Calls it leaves without an answer for now.
    held: Vec<&'static str>,
    calls: Vec<(String, String, Tag)>,
    asked: Vec<(String, String)>,
    said: Vec<Heard>,
    later: Vec<Tag>,
}

impl Desk<Models> for Hub {
    fn call(&mut self, tool: &str, input: &str, _: Duration, tag: Tag) {
        self.asked.push((tool.into(), input.into()));
        self.calls.push((tool.into(), input.into(), tag));
    }
    fn say(&mut self, heard: Heard) {
        self.said.push(heard);
    }
    fn address(&self) -> &str {
        "http://devbox:4790"
    }
    fn home(&self) -> &Path {
        Path::new("/nowhere")
    }
    fn keep(&mut self, name: &str, _: &str) {
        panic!("{name} was kept on the disk");
    }
    fn kept(&self, _: &str) -> Option<String> {
        None
    }
    fn later(&mut self, _: Duration, tag: Tag) {
        self.later.push(tag);
    }
    fn aside(&mut self, _: &str, _: Box<dyn FnOnce() -> Tag + Send>) {}
    fn send(&mut self, _: &str) {}
}

impl Hub {
    /// The one for just this company or endpoint, else the one for any.
    fn answer(&self, tool: &str, input: &str) -> Result<String, CallError> {
        let own = |key: &&String| {
            let rest = key.strip_prefix(tool).and_then(|r| r.strip_prefix(' '));
            rest.is_some_and(|of| input.contains(&format!("\"{of}\"")))
        };
        let key = self.answers.keys().find(own);
        let answer = self.answers.get(key.map_or(tool, |k| k));
        answer.cloned().unwrap_or(Ok("{}".into()))
    }
}

struct Window {
    rt: Runtime<App>,
    sent: Receiver<Command>,
    hub: Hub,
    area: Models,
    at: f64,
}

/// Which of the made-up workspaces, and what is different about it.
struct Space {
    of: &'static [&'static str],
    admin: bool,
    page: Page,
    features: &'static [&'static str],
    size: (f32, f32),
    but: Vec<(&'static str, String)>,
}

const ALL: &[&str] = &["ai_setups", "ai_chips", "ai_connections"];

/// Nothing is connected.
fn none() -> Space {
    Space {
        of: &["none"],
        admin: true,
        page: Page::Models,
        features: ALL,
        size: (1180.0, 2600.0),
        but: Vec::new(),
    }
}

/// A plan at Claude, Google and OpenAI.
fn several() -> Space {
    Space {
        of: &["none", "several"],
        ..none()
    }
}

/// And two endpoints.
fn endpoints() -> Space {
    Space {
        of: &["none", "several", "endpoints"],
        ..none()
    }
}

fn made_up(of: &str) -> Vec<(String, String)> {
    let all = Json::parse_str(include_str!("tests.json")).expect("JSON");
    let one = all.get(of).and_then(Json::entries).expect(of);
    one.map(|(tool, answer)| (tool.to_owned(), answer.raw().to_owned()))
        .collect()
}

fn answer(of: &str, tool: &str) -> String {
    let all = made_up(of);
    all.into_iter().find(|(t, _)| t == tool).expect(tool).1
}

fn no(message: &str) -> CallError {
    CallError {
        code: "failed".into(),
        message: message.into(),
        fix: None,
        reason: None,
    }
}

impl Space {
    fn with(mut self, tool: &'static str, answer: impl Into<String>) -> Space {
        self.but.push((tool, answer.into()));
        self
    }
    /// As a member sees it.
    fn member(mut self) -> Space {
        self.admin = false;
        self
    }
    fn open(self) -> Window {
        let mut hub = Hub::default();
        for of in self.of {
            hub.answers
                .extend(made_up(of).into_iter().map(|(tool, a)| (tool, Ok(a))));
        }
        hub.answers.extend(
            self.but
                .into_iter()
                .map(|(tool, a)| (tool.to_owned(), Ok(a))),
        );
        if !self.admin {
            for answer in hub.answers.values_mut() {
                let words = answer.as_ref().expect("an answer");
                *answer = Ok(words.replace(r#""canEdit": true"#, r#""canEdit": false"#));
            }
        }
        let (link, sent) = channel();
        let mut s = App {
            link: Some(link),
            ..App::default()
        };
        s.features = self.features.iter().map(|f| (*f).into()).collect();
        // The other half of this key is nobody's.
        let box_pub_key = "CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk=".into();
        s.machines = vec![Machine {
            id: "devbox".into(),
            name: "devbox".into(),
            status: "online".into(),
            box_pub_key,
            ..Machine::default()
        }];
        let hub_at = "https://hub.example".into();
        s.apply(Event::Conn(Conn::Live {
            hub: hub_at,
            protocol: link::PROTOCOL,
        }));
        let id = BotId {
            machine: "devbox".into(),
            project: "shop".into(),
        };
        s.apply(Event::Bots(vec![Bot {
            id,
            title: "Shop".into(),
            ..Bot::default()
        }]));
        let about = About {
            version: "0.9.4".into(),
            admin: self.admin,
            without: Vec::new(),
        };
        settings::heard(&mut s, Said::About(about));
        let rt = Runtime::new(s, crate::view, self.size, Env::new(false, 1.0));
        let mut w = Window {
            rt,
            sent,
            hub,
            area: Models::default(),
            at: 0.0,
        };
        settings::show(&mut w.rt.state, self.page);
        w.goes_on();
        w
    }
}

impl Window {
    /// Frames and answers in turn, until nothing more is asked.
    fn goes_on(&mut self) {
        for _ in 0..12 {
            self.rt.invalidate();
            for _ in 0..3 {
                self.at += 0.1;
                let now = self.at;
                self.rt.update_if(|s, tx| crate::poll(s, now, tx));
                self.rt.frame(now);
            }
            let asks: Vec<_> = self.sent.try_iter().collect();
            for command in asks {
                if let Command::Ask(calls::Ask::Models(ask)) = command {
                    self.area.ask(&mut self.hub, ask);
                }
            }
            let (held, now): (Vec<_>, Vec<_>) = std::mem::take(&mut self.hub.calls)
                .into_iter()
                .partition(|(tool, ..)| self.hub.held.contains(&tool.as_str()));
            self.hub.calls = held;
            for (tool, input, tag) in now {
                match self.hub.answer(&tool, &input) {
                    Ok(words) => {
                        let json =
                            Json::parse_str(&words).unwrap_or_else(|| panic!("{tool}: {words}"));
                        self.area.answer(&mut self.hub, tag, Ok(json));
                    }
                    Err(why) => self.area.answer(&mut self.hub, tag, Err(why)),
                }
            }
            let said = std::mem::take(&mut self.hub.said);
            let waits = |c: &(String, String, Tag)| self.hub.held.contains(&c.0.as_str());
            if said.is_empty() && self.hub.calls.iter().all(waits) {
                return;
            }
            for heard in said {
                self.rt
                    .state
                    .apply(Event::Heard(calls::Heard::Models(heard)));
            }
        }
    }
    /// The time comes that the link waited for.
    fn time_comes(&mut self) {
        for tag in std::mem::take(&mut self.hub.later) {
            self.area.back(&mut self.hub, tag);
        }
        self.goes_on();
    }
    fn says(&mut self, tool: &str, answer: impl Into<String>) {
        self.hub.answers.insert(tool.into(), Ok(answer.into()));
    }
    fn refuses(&mut self, tool: &str, why: CallError) {
        self.hub.answers.insert(tool.into(), Err(why));
    }
    /// It answers now what it was asked.
    fn lets_go(&mut self) {
        self.hub.held.clear();
        self.goes_on();
    }
    /// What it was asked under that name since last time.
    fn asked(&mut self, tool: &str) -> Vec<String> {
        let all = std::mem::take(&mut self.hub.asked).into_iter();
        let (its, rest) = all.partition(|(t, _)| t == tool);
        self.hub.asked = rest;
        let its: Vec<(String, String)> = its;
        its.into_iter().map(|(_, input)| input).collect()
    }

    fn there(&self, key: &str) -> bool {
        self.rt.presented(key).is_some()
    }
    fn press_at(&mut self, [x, y, w, h]: [f32; 4]) {
        let (x, y) = (x + w / 2.0, y + h / 2.0);
        self.rt.pointer_down(x, y);
        self.rt.pointer_up(x, y);
        self.goes_on();
    }
    /// Turned to, where the page goes on past the sheet's edge.
    fn turn_to(&mut self, key: &str) {
        let Some(sheet) = self.rt.presented("settings.inside") else {
            return;
        };
        let [x, top, w, h] = sheet.0;
        for _ in 0..40 {
            let Some(place) = self.rt.presented(key) else {
                return;
            };
            let y = place.0[1] + place.0[3] / 2.0;
            let by = if y > top + h - 24.0 {
                -200.0
            } else if y < top + 60.0 {
                200.0
            } else {
                return;
            };
            self.rt.wheel(x + w * 0.6, top + h / 2.0, by);
            self.goes_on();
        }
    }
    fn click(&mut self, key: &str) {
        self.turn_to(key);
        let place = self
            .rt
            .presented(key)
            .unwrap_or_else(|| panic!("no {key} in\n{}", self.words()));
        self.press_at(place.0);
    }
    /// A line of the open menu.
    fn choose(&mut self, line: &str) {
        let all = self.rt.elements();
        let one = |e: &&ElementInfo| {
            e.role.starts_with("menuitem") && !e.exiting && e.label.as_deref() == Some(line)
        };
        let place = all
            .iter()
            .find(one)
            .unwrap_or_else(|| panic!("no {line} in the menu"))
            .rect;
        self.press_at(place);
    }
    fn menu(&self) -> Vec<String> {
        let all = self.rt.elements().into_iter();
        let line = |e: &ElementInfo| e.role.starts_with("menuitem") && !e.exiting;
        all.filter(line).filter_map(|e| e.label).collect()
    }
    fn press(&mut self, key: Key) {
        self.rt.key(KeyEvent {
            key,
            mods: Default::default(),
        });
        self.goes_on();
    }
    fn types(&mut self, key: &str, words: &str) {
        self.click(key);
        self.rt.paste(words);
        self.goes_on();
    }
    /// In the place of what was there.
    fn retypes(&mut self, key: &str, words: &str) {
        self.click(key);
        let mods = rune::Mods {
            cmd: true,
            ..Default::default()
        };
        self.rt.key(KeyEvent {
            key: Key::Command('a'),
            mods,
        });
        match words {
            "" => self.press(Key::Backspace),
            words => self.rt.paste(words),
        }
        self.goes_on();
    }
    fn info(&self, key: &str) -> ElementInfo {
        let mut all = self.rt.elements().into_iter();
        let one = all.find(|e| e.key.as_deref() == Some(key) && !e.exiting);
        one.unwrap_or_else(|| panic!("no {key}"))
    }
    fn off(&self, key: &str) -> bool {
        self.info(key).disabled
    }
    fn focused(&self) -> Option<String> {
        let all = self.rt.elements();
        all.iter().find(|e| e.focused)?.key.clone()
    }
    /// Everything there is to read, and what a screen reader says.
    fn words(&self) -> String {
        let all = self.rt.elements().into_iter().filter(|e| !e.exiting);
        let words = |e: ElementInfo| {
            format!(
                "{}\n{}\n",
                e.text.unwrap_or_default(),
                e.label.unwrap_or_default()
            )
        };
        all.map(words).collect()
    }
    /// What stands inside the element with that key.
    fn within(&self, key: &str) -> String {
        let [x, y, w, h] = self.info(key).rect;
        let inside = |e: &ElementInfo| {
            let (cx, cy) = (e.rect[0] + e.rect[2] / 2.0, e.rect[1] + e.rect[3] / 2.0);
            !e.exiting && cx >= x && cx <= x + w && cy >= y && cy <= y + h
        };
        let all = self.rt.elements().into_iter().filter(inside);
        all.filter_map(|e| e.text).collect::<Vec<_>>().join("\n")
    }
    /// The line of a company that isn't connected, by its button.
    fn line(&self, c: Company) -> String {
        let [_, y, _, h] = self.info(&format!("ai.{}.sign-in", c.id())).rect;
        let on = |e: &ElementInfo| {
            let middle = e.rect[1] + e.rect[3] / 2.0;
            !e.exiting && middle > y && middle < y + h && e.rect[3] < 40.0
        };
        let all = self.rt.elements().into_iter().filter(on);
        all.filter_map(|e| e.text).collect::<Vec<_>>().join("\n")
    }
    fn reads(&self, words: &str) {
        assert!(
            self.words().contains(words),
            "no “{words}” in\n{}",
            self.words()
        );
    }
    fn silent(&self, words: &str) {
        assert!(!self.words().contains(words), "“{words}” is there");
    }
    /// What was typed isn't in what is drawn, asked or kept.
    fn secret(&self, typed: &str) {
        assert!(
            !format!("{:?}", self.rt.elements()).contains(typed),
            "it is on the screen"
        );
        assert!(
            !format!("{:?}", self.hub.asked).contains(typed),
            "it was sent as it is"
        );
    }
    fn mine(&self) -> &State {
        &self.rt.state.screens.models
    }
}

/// An endpoint by itself, as the workspace answers after a change.
fn endpoint_json(id: &str, name: &str, models: &str) -> String {
    format!(
        r#"{{"id":"{id}","name":"{name}","address":"https://api.new.example/v1","hasKey":true,"kinds":["chat"],"listed":2,"models":[{models}],"testedAt":"2026-10-19T09:00:00.000Z"}}"#
    )
}

// Signing in, at each company.

#[test]
fn before_anything_is_connected_each_company_says_whose_plan_it_takes() {
    let w = none().open();
    for c in Company::ALL {
        assert!(!w.off(&format!("ai.{}.sign-in", c.id())) && !w.off(&format!("ai.{}.key", c.id())));
    }
    assert!(w.line(Company::Openai).contains("ChatGPT"));
    assert!(w.line(Company::Xai).contains("Grok subscription"));
    assert_eq!(w.line(Company::Xai).matches("Sign in").count(), 1);
    // The same button on each row, so none squeezes its own name.
    let wide = |c: Company| w.info(&format!("ai.{}.sign-in", c.id())).rect[2];
    assert!(
        Company::ALL
            .iter()
            .all(|c| wide(*c) == wide(Company::Claude))
    );
}

/// Claude, Google and OpenAI end on a page with a code to bring back.
fn with_a_code(c: Company, tool: &str, page: &str, says: &str) {
    let mut w = none().open();
    let row = format!("ai.{}", c.id());
    w.says(tool, format!(r#"{{"loginUrl":"{page}"}}"#));
    w.hub.held = vec!["claude_signin", "model_signin"];
    w.click(&format!("{row}.sign-in"));
    assert!(!w.there("ai.plan.open"), "its page isn't here yet");
    w.lets_go();
    w.reads(says);
    assert!(!w.there(&format!("{row}.sign-in")) && w.there(&format!("{row}.cancel")));
    w.click("ai.plan.open");
    assert_eq!(w.rt.take_url_requests(), [page]);
    w.click("ai.plan.copy");
    assert!(w.info("ai.plan.copy").label.as_deref() == Some("Copied"));

    assert!(w.off("ai.code.send"));
    w.types("ai.code", " made-up-code#1 ");
    let before = changed(&w.rt.state);
    w.asked(tool);
    // A wrong one: the page and its code are spent.
    w.refuses(tool, no("That code has expired."));
    w.click("ai.code.send");
    let sent = w.asked(tool);
    assert!(
        sent.len() == 1 && sent[0].contains(r#""code":"made-up-code#1""#),
        "{sent:?}"
    );
    w.reads(&format!(
        "{} didn't take the code. Sign in again for a new one.",
        words::short(c)
    ));
    assert!(!w.there("ai.code") && changed(&w.rt.state) == before);

    w.says(tool, format!(r#"{{"loginUrl":"{page}"}}"#));
    w.click("ai.plan.again");
    assert_eq!(
        w.mine().connect.typed(),
        "",
        "nothing of the old one is left"
    );
    w.types("ai.code", "made-up-code#2");
    let signed = if c == Company::Claude {
        "true"
    } else {
        r#""me@acme.example""#
    };
    w.says(tool, format!(r#"{{"signedIn":{signed}}}"#));
    let accounts = if c == Company::Claude {
        "claude_accounts_get".to_owned()
    } else {
        format!("model_accounts_get {}", c.id())
    };
    w.says(&accounts, answer("several", &accounts));
    w.press(Key::Enter);
    assert!(!w.there("ai.code") && !w.there(&format!("{row}.sign-in")));
    assert!(changed(&w.rt.state) > before);
    assert_eq!(w.mine().connect.typed(), "");
    // Its line opens its own page now, with the account on it.
    w.click(&row);
    w.reads("Account 1");
}

#[test]
fn claude_signs_in_with_a_code() {
    with_a_code(
        Company::Claude,
        "claude_signin",
        "https://claude.ai/oauth/authorize?state=1",
        "Sign in on Claude's page, then paste the code it shows.",
    );
}

#[test]
fn google_signs_in_with_a_code() {
    with_a_code(
        Company::Google,
        "model_signin",
        "https://accounts.google.com/o/oauth2/auth?state=1",
        "Sign in on Google's page, then paste the code it shows.",
    );
}

#[test]
fn openai_signs_in_with_the_address_its_page_ends_on() {
    with_a_code(
        Company::Openai,
        "model_signin",
        "https://auth.openai.com/oauth/authorize?state=1",
        "Sign in on ChatGPT's page. Your browser then ends on a page that won't load: paste its address here.",
    );
}

#[test]
fn grok_carries_on_by_itself_once_its_page_is_approved() {
    let mut w = none().open();
    let page = r#"{"loginUrl":"https://accounts.x.ai/device?code=1"}"#;
    w.says("model_signin", page);
    w.click("ai.xai.sign-in");
    w.reads("Sign in with your Grok subscription and approve. This window carries on by itself.");
    assert!(!w.there("ai.code"), "there is no code to bring back");
    let first = w.asked("model_signin");
    assert!(first[0].contains(r#""provider":"xai","attemptId":""#));
    w.time_comes();
    assert!(w.there("ai.plan.open"), "not yet approved");
    w.says("model_signin", r#"{"signedIn":"Grok"}"#);
    let account = answer("several", "model_accounts_get openai").replace("\"openai\"", "\"xai\"");
    w.says("model_accounts_get xai", account);
    w.time_comes();
    assert!(!w.there("ai.plan.open") && !w.there("ai.xai.sign-in"));
}

#[test]
fn grok_is_told_when_the_person_gives_up_and_another_page_ends_it() {
    let mut w = none().open();
    w.says(
        "model_signin",
        r#"{"loginUrl":"https://accounts.x.ai/device?code=1"}"#,
    );
    w.click("ai.xai.sign-in");
    w.click("ai.xai.cancel");
    let calls = w.asked("model_signin");
    assert!(
        calls.last().unwrap().contains(r#""code":"cancel""#),
        "{calls:?}"
    );
    w.click("ai.xai.sign-in");
    w.says(
        "model_signin",
        r#"{"loginUrl":"https://accounts.x.ai/device?code=2"}"#,
    );
    w.time_comes();
    w.reads("This sign-in was replaced. Start again for a new link.");
}

#[test]
fn a_sign_in_that_cannot_start_says_why_and_claude_offers_the_other_way() {
    let mut w = none().open();
    w.refuses("claude_signin", no("No machine is online."));
    w.click("ai.claude.sign-in");
    w.reads("Couldn't start Claude's sign-in.");
    w.reads("Details: No machine is online.");
    w.click("ai.plan.token");
    assert_eq!(w.focused().as_deref(), Some("ai.token"));

    w.types("ai.token", "sk-ant-api03-made-up");
    w.click("ai.code.send");
    w.reads("That's an API key, not the code.");
    assert!(w.asked("claude_subscription_set").is_empty());
    w.press(Key::Tab);
    w.click("ai.claude.cancel");
    w.click("ai.claude.sign-in");
    w.click("ai.plan.token");
    w.types("ai.token", "sk-ant-oat01-made-up");
    w.press(Key::Enter);
    let sent = w.asked("claude_subscription_set");
    assert!(sent[0].starts_with(r#"{"sealed":[{"machineId":"devbox","sealed":""#));
    assert!(!w.there("ai.token") && w.mine().connect.typed().is_empty());
    w.secret("made-up");
}

#[test]
fn out_of_credits_points_to_billing_and_never_offers_the_same_again() {
    let mut w = several().open();
    let why = CallError {
        reason: Some("claude_signin_needs_credits".into()),
        ..no("No credits.")
    };
    w.refuses("claude_signin", why);
    w.click("ai.claude");
    w.click("ai.claude.another");
    w.reads("check Billing before adding another Claude account");
    assert!(!w.there("ai.plan.again") && w.there("ai.claude.remove.0"));
}

#[test]
fn leaving_the_page_ends_the_sign_in_and_forgets_what_was_typed() {
    let mut w = none().open();
    w.says(
        "claude_signin",
        r#"{"loginUrl":"https://claude.ai/oauth/authorize?state=1"}"#,
    );
    w.click("ai.claude.sign-in");
    w.types("ai.code", "made-up-code");
    settings::show(&mut w.rt.state, Page::Machines);
    w.goes_on();
    settings::show(&mut w.rt.state, Page::Models);
    w.goes_on();
    assert!(!w.there("ai.code") && w.mine().connect.typed().is_empty());
    assert!(w.there("ai.claude.sign-in"));
}

#[test]
fn the_sidebar_leads_back_to_the_page_from_a_provider_s_own() {
    let mut w = several().open();
    w.click("ai.claude");
    assert!(!w.mine().at.is_empty() && !w.there("ai.claude"));
    w.click("page.Models");
    assert!(w.mine().at.is_empty() && w.there("ai.claude"));
}

#[test]
fn cancel_gives_the_keyboard_back_to_the_button_that_opened_it() {
    let mut w = none().open();
    w.click("ai.google.key");
    assert_eq!(w.focused().as_deref(), Some("ai.key"));
    w.click("ai.key.cancel");
    assert_eq!(w.focused().as_deref(), Some("ai.google.key"));
}

// The workspace's keys.

#[test]
fn a_key_goes_out_sealed_is_tested_and_is_nowhere_after() {
    for (c, set, status) in [
        (Company::Claude, "claude_hub_api_set", "claude_accounts_get"),
        (Company::Google, "gemini_key_set", "antigravity_status"),
        (Company::Xai, "xai_key_set", "xai_status"),
        (Company::Openai, "openai_key_set", "openai_status"),
    ] {
        let mut w = none().open();
        let row = format!("ai.{}", c.id());
        w.click(&format!("{row}.key"));
        assert!(w.off("ai.key.save"));
        w.types("ai.key", TYPED);
        w.secret(TYPED);
        let test = set
            .replace("_set", "_test")
            .replace("claude_hub_api_test", "claude_account_test");
        w.says(
            &test,
            r#"{"test":{"at":"2026-10-19T09:00:00.000Z","machineId":"devbox","ok":true}}"#,
        );
        w.hub.held = vec![set];
        w.click("ai.key.save");
        assert!(w.off("ai.key") && w.info("ai.key.save").label.as_deref() == Some("Saving…"));
        let field = if c == Company::Claude {
            "hubApi"
        } else {
            "teamKey"
        };
        let key = r#"{"sealedOn":[{"machineId":"devbox","fingerprint":"4f2a91c0"}]}"#;
        let now = answer("none", status).replacen('{', &format!(r#"{{"{field}":{key},"#), 1);
        w.says(status, now);
        w.lets_go();
        let sent = w.asked(set);
        assert!(
            sent[0].starts_with(r#"{"sealed":[{"machineId":"devbox","sealed":""#),
            "{sent:?}"
        );
        assert!(!sent[0].contains("endpoint"));
        assert!(!w.there("ai.key") && w.mine().connect.typed().is_empty());
        w.secret(TYPED);
        assert_eq!(w.asked(&test).len(), 1, "{test}");
        let failed = &w.mine().failed;
        assert!(changed(&w.rt.state) >= 2, "{} {failed:?}", c.id());
    }
}

#[test]
fn a_refused_key_stays_typed_with_why() {
    let mut w = none().open();
    w.click("ai.openai.key");
    w.types("ai.key", TYPED);
    w.refuses("openai_key_set", no("devbox can't reach OpenAI."));
    w.press(Key::Enter);
    w.reads("devbox can't reach OpenAI.");
    assert!(w.there("ai.key") && !w.off("ai.key.save"));
    w.secret(TYPED);
    // Another try forgets why the last one didn't work.
    w.says("openai_key_set", "{}");
    w.click("ai.key.save");
    w.silent("devbox can't reach OpenAI.");
}

#[test]
fn another_endpoint_for_a_key_goes_with_it() {
    let mut w = none().open();
    w.click("ai.claude.key");
    w.click("ai.key.more");
    assert_eq!(w.mine().connect.typed(), "https://api.anthropic.com");
    w.types("ai.key", TYPED);
    w.retypes("ai.key.endpoint", "https://gateway.example.com/");
    w.click("ai.key.save");
    assert!(
        w.asked("claude_hub_api_set")[0].ends_with(r#""endpoint":"https://gateway.example.com"}"#)
    );
}

/// A plan and the workspace's key at Claude.
fn keyed() -> Space {
    let key = r#"{"hubApi":{"endpoint":"https://gateway.example.com","sealedOn":[{"machineId":"devbox","fingerprint":"4f2a91c0"}]},"#;
    let both = answer("several", "claude_accounts_get").replacen('{', key, 1);
    several().with("claude_accounts_get", both)
}

#[test]
fn a_saved_key_is_tested_replaced_shared_and_removed_from_its_menu() {
    let mut w = keyed().open();
    w.click("ai.claude");
    w.click("ai.claude.more");
    let lines = [
        "Test your sign-in",
        "Test the API key",
        "Replace the API key…",
        "Members can use workspace keys",
        "Remove the API key",
    ];
    assert_eq!(w.menu(), lines);
    w.asked("claude_account_test");
    w.choose("Test the API key");
    assert_eq!(w.asked("claude_account_test"), [r#"{"account":"hub_api"}"#]);

    w.click("ai.claude.more");
    w.choose("Members can use workspace keys");
    assert_eq!(
        w.asked("claude_settings_set"),
        [r#"{"membersUseHubApi":false}"#]
    );

    w.click("ai.claude.more");
    w.choose("Replace the API key…");
    assert!(
        w.there("ai.key.endpoint"),
        "it goes through another endpoint"
    );
    assert!(w.off("ai.key.save"), "nothing is changed yet");
    w.retypes("ai.key.endpoint", "");
    w.click("ai.key.save");
    assert_eq!(
        w.asked("claude_hub_api_set"),
        [r#"{"sealed":[]}"#],
        "the saved key stays"
    );

    w.click("ai.claude.more");
    w.choose("Remove the API key");
    w.reads("Remove the workspace's Claude API key?");
    w.click("ai.remove.cancel");
    assert!(w.asked("claude_hub_api_remove").is_empty());
    w.click("ai.claude.more");
    w.choose("Remove the API key");
    w.refuses("claude_hub_api_remove", no("Try again later."));
    w.click("ai.remove.go");
    w.reads("Try again later.");
    w.says("claude_hub_api_remove", "{}");
    w.says(
        "claude_accounts_get",
        answer("several", "claude_accounts_get"),
    );
    w.click("ai.remove.go");
    assert!(!w.there("ai.remove.go"));
}

#[test]
fn a_test_that_failed_without_words_names_no_other_company() {
    let test = r#"{"teamKey":{"sealedOn":[{"machineId":"devbox"}],"lastTest":{"at":"2026-10-19T09:00:00.000Z","ok":false,"machineId":"devbox"}},"#;
    let status = answer("none", "openai_status").replacen('{', test, 1);
    let mut w = several().with("openai_status", status).open();
    w.click("ai.openai");
    w.silent("Claude failed");
    w.reads("It failed without saying why");
}

#[test]
fn just_the_account_asked_for_is_removed() {
    let two = answer("several", "claude_accounts_get").replacen(
        r#""room": 72}"#,
        r#""room": 72}, {"account": {"kind": "person", "personId": "p_aaaaaaaa", "accountId": "b2"}, "connectedAt": "2026-10-19T09:00:00.000Z", "sealedOn": [], "room": 31}"#,
        1,
    );
    let mut w = several().with("claude_accounts_get", two).open();
    assert!(
        w.within("ai.claude").contains("72% left"),
        "the one with most room"
    );
    w.click("ai.claude");
    w.reads("31% left");
    w.click("ai.claude.remove.1");
    w.reads("Remove Claude account 2?");
    w.reads("Your work will use your remaining accounts.");
    w.click("ai.remove.go");
    assert_eq!(
        w.asked("claude_subscription_remove"),
        [r#"{"accountId":"b2"}"#]
    );
}

#[test]
fn a_member_signs_in_with_a_plan_and_sees_no_keys() {
    let w = none().member().open();
    assert!(w.there("ai.claude.sign-in") && !w.there("ai.claude.key"));
    assert!(!w.there("ai.endpoint.add") && !w.there("ai.leads.pick"));
    w.reads("Auto");
    let mut w = several().member().open();
    w.click("ai.google");
    assert!(!w.there("ai.google.more") && w.there("ai.google.remove.0"));
    assert!(
        w.asked("usage_status").is_empty(),
        "only who can lift a pause reads them"
    );
}

#[test]
fn without_a_connection_the_last_known_stays_and_nothing_can_be_pressed() {
    let mut w = several().open();
    w.rt.state.apply(Event::Conn(Conn::Connecting {
        hub: String::new(),
        attempt: 1,
    }));
    w.goes_on();
    assert!(w.off("ai.xai.sign-in") && w.off("ai.leads.pick") && w.off("ai.preset.add"));
    assert!(w.within("ai.claude").contains("72% left"));
}

#[test]
fn a_page_that_cannot_be_read_says_why_and_reads_again() {
    let mut w = several().open();
    w.refuses("ai_presets_get", no("The workspace is busy."));
    settings::show(&mut w.rt.state, Page::Machines);
    w.goes_on();
    w.rt.state.screens.models.read.presets = Kept::default();
    settings::show(&mut w.rt.state, Page::Models);
    w.goes_on();
    w.reads("Couldn't read your presets: The workspace is busy.");
    w.says("ai_presets_get", r#"{"presets":[]}"#);
    w.click("ai.presets.again");
    w.silent("The workspace is busy.");
}

// The default models.

#[test]
fn a_default_model_is_picked_with_its_level_by_pointer_or_keys() {
    let mut w = several().open();
    assert_eq!(w.within("ai.leads.pick"), "Auto · Opus 5.6");
    w.click("ai.leads.pick");
    assert_eq!(w.focused().as_deref(), Some("ai.menu.search"));
    w.rt.paste("astra");
    w.goes_on();
    w.press(Key::Enter);
    let sent = w.asked("ai_picks_set");
    assert_eq!(sent.len(), 1);
    assert!(
        sent[0].contains(r#""part":"leads""#) && sent[0].contains("gpt-6.3-astra"),
        "{sent:?}"
    );
    assert!(!w.there("ai.menu"));

    w.click("ai.agents.pick");
    w.rt.paste("no such model");
    w.goes_on();
    w.reads("No model matches “no such model”");
    w.press(Key::Escape);
    assert!(!w.there("ai.menu") && w.rt.state.screens.settings.open);
    assert_eq!(w.focused().as_deref(), Some("ai.agents.pick"));
}

#[test]
fn picks_in_quick_succession_go_in_order_and_the_last_one_shows() {
    let mut w = several().open();
    w.hub.held = vec!["ai_picks_set"];
    for words in ["fable", "astra"] {
        w.click("ai.leads.pick");
        w.rt.paste(words);
        w.goes_on();
        w.press(Key::Enter);
    }
    assert!(w.within("ai.leads.pick").contains("GPT-6.3 Astra"));
    let auto = answer("several", "ai_picks_get");
    let last = auto.replacen(
        r#"{"auto": true}"#,
        r#"{"model": "gpt-6.3-astra", "reasoning": "high"}"#,
        1,
    );
    w.says("ai_picks_set", last);
    w.lets_go();
    assert!(w.within("ai.leads.pick").contains("GPT-6.3 Astra"));
    assert!(w.mine().doing.is_empty());
}

#[test]
fn a_pick_the_workspace_refuses_goes_back_with_why() {
    let mut w = several().open();
    w.refuses("ai_picks_set", no("OpenAI is signed out."));
    w.click("ai.agents.pick");
    w.rt.paste("astra");
    w.goes_on();
    w.press(Key::Enter);
    assert!(w.within("ai.agents.pick").starts_with("Auto"));
    w.reads("Not changed: OpenAI is signed out.");
}

#[test]
fn a_model_whose_endpoint_was_removed_is_named_where_the_pick_is() {
    let lost = r#"{"lost":[{"part":"leads","was":"Kimi K3 on Fireworks","bot":false}],"#;
    let picks = answer("several", "ai_picks_get").replacen('{', lost, 1);
    several()
        .with("ai_picks_get", picks)
        .open()
        .reads("Kimi K3 on Fireworks was removed");
}

#[test]
fn an_endpoints_models_are_picked_under_its_name() {
    let mut w = endpoints().open();
    assert!(w.within("ai.leads.pick").contains("Kimi K3"));
    w.click("ai.agents.pick");
    w.rt.paste("kimi");
    w.goes_on();
    w.reads("Fireworks");
    w.reads("OpenRouter");
    w.press(Key::Down);
    w.press(Key::Enter);
    let sent = w.asked("ai_picks_set");
    assert!(sent[0].contains("moonshotai/kimi-k3"), "{sent:?}");
}

#[test]
fn a_bots_own_page_has_its_lead_and_agents() {
    let id = BotId {
        machine: "devbox".into(),
        project: "shop".into(),
    };
    let picks = answer("several", "ai_picks_get").replacen('{', r#"{"bot":{},"#, 1);
    let mut w = several().with("ai_picks_get", picks).open();
    settings::open_bot(&mut w.rt.state, id.clone(), Page::Bot);
    w.goes_on();
    let asks = w.asked("ai_picks_get");
    assert!(
        asks.last().unwrap().contains(r#""projectId":"shop""#),
        "{asks:?}"
    );
    let kept = w.mine().picks(Some(&id)).expect("read");
    assert!(kept.last.is_some() && w.mine().picked(Some(&id), Which::Leads).is_none());
}

// Setups and presets.

#[test]
fn a_setup_is_turned_on_only_from_its_preview_with_what_to_replace() {
    let mut w = several().open();
    w.click("ai.setup.on");
    w.reads("Turn on this setup?");
    w.reads("Reviews always run on Opus 5.5 at high.");
    w.click("ai.setup.cancel");
    assert!(!w.there("ai.setup.ask") && w.asked("ai_setup_set").is_empty());

    w.click("ai.setup.on");
    w.click("ai.setup.line.c1.Replace");
    w.refuses("ai_setup_set", no("Someone else changed it."));
    w.click("ai.setup.go");
    assert_eq!(
        w.asked("ai_setup_set"),
        [r#"{"setup":"claude-openai-google","replace":["c1"]}"#]
    );
    w.reads("Someone else changed it.");
    w.says("ai_setup_set", "{}");
    w.click("ai.setup.go");
    let again = w.asked("ai_setup_set");
    assert!(
        !again[0].contains("c1"),
        "each line is asked about anew: {again:?}"
    );
    assert!(!w.there("ai.setup.ask"));
}

#[test]
fn a_preview_that_cannot_be_read_offers_nothing_to_confirm() {
    let mut w = several().open();
    w.refuses("ai_setup_preview", no("The rules don't fit."));
    w.click("ai.setup.on");
    w.reads("The rules don't fit.");
    assert!(w.off("ai.setup.go"));
}

#[test]
fn a_setup_that_changed_since_says_so_and_a_member_only_reads_it() {
    let setups = answer("several", "ai_setups_get");
    let first = setups.split_once(r#""setups": ["#).unwrap().1;
    let mut depth = 0;
    let end = first.find(|c| {
        depth += i32::from(c == '{') - i32::from(c == '}');
        c == '}' && depth == 0
    });
    let one = &first[..=end.unwrap()];
    let on =
        format!(r#"{{"on":{{"setup":{one},"drift":["Leads run on Sonnet 5.6"],"newer":false}},"#);
    let on = setups.replacen('{', &on, 1);
    let w = several().with("ai_setups_get", on.clone()).open();
    w.reads("This no longer matches: Leads run on Sonnet 5.6.");
    assert!(w.there("ai.setup.match") && w.there("ai.setup.off"));
    let w = several().with("ai_setups_get", on).member().open();
    w.reads("Changed since");
    assert!(!w.there("ai.setup.match") && !w.there("ai.setup.off"));
}

#[test]
fn a_preset_is_added_renamed_and_deleted() {
    let mut w = several().open();
    w.click("ai.preset.add");
    assert_eq!(w.focused().as_deref(), Some("ai.preset.name"));
    assert!(w.off("ai.preset.save"));
    w.rt.paste("Deep");
    w.goes_on();
    w.click("ai.preset.effort");
    w.choose("max");
    let one = r#"{"name":"Deep","model":"claude-opus-5-6","effort":"max"}"#;
    w.says("ai_preset_add", format!(r#"{{"presets":[{one}]}}"#));
    w.click("ai.preset.save");
    let sent = w.asked("ai_preset_add");
    assert!(
        sent[0].contains(r#""name":"Deep""#) && sent[0].contains("max"),
        "{sent:?}"
    );
    assert!(w.within("ai.preset.Deep").contains("Opus 5.6"));

    w.click("ai.preset.Deep.rename");
    w.rt.key(KeyEvent {
        key: Key::End,
        mods: Default::default(),
    });
    w.rt.paste("er");
    w.goes_on();
    w.says(
        "ai_preset_rename",
        format!(r#"{{"presets":[{one}]}}"#).replace("Deep", "Deeper"),
    );
    w.press(Key::Enter);
    assert_eq!(w.asked("ai_preset_rename").len(), 1);
    w.click("ai.preset.Deeper.delete");
    assert_eq!(w.asked("ai_preset_delete"), [r#"{"name":"Deeper"}"#]);
    assert!(!w.there("ai.preset.Deeper"));
}

// A company's models, on and off.

#[test]
fn a_model_is_switched_off_at_once_and_back_with_why_when_refused() {
    let mut w = several().open();
    w.click("ai.claude");
    let all: Vec<String> = w.rt.elements().into_iter().filter_map(|e| e.key).collect();
    let fable = all
        .iter()
        .find(|k| k.starts_with("ai.model.") && k.contains("fable"))
        .expect("fable")
        .clone();
    w.hub.held = vec!["ai_model_set"];
    w.refuses("ai_model_set", no("A bot is on it."));
    w.click(&fable);
    let on = |w: &Window| {
        let all = &w.mine().read.available.last.as_ref().unwrap().companies;
        let of = all
            .iter()
            .flat_map(|c| &c.models)
            .find(|m| m.id.contains("fable"));
        w.mine().offered(of.unwrap())
    };
    assert!(!on(&w));
    w.lets_go();
    assert!(on(&w));
    w.reads("A bot is on it.");
}

// Endpoints.

#[test]
fn an_endpoint_is_added_by_one_test_and_opens_on_its_models() {
    let mut w = several().open();
    w.click("ai.endpoint.add");
    assert_eq!(w.focused().as_deref(), Some("ai.at.address"));
    assert!(w.off("ai.at.send"));
    w.types("ai.at.address", "https://api.new.example/v1");
    w.types("ai.at.key", TYPED);
    w.secret(TYPED);
    let failure = r#"{"failure":{"at":"key","text":"It refused the key."}}"#;
    w.says("ai_connection_add", failure);
    w.click("ai.at.send");
    w.reads("It refused the key.");
    assert_eq!(w.focused().as_deref(), Some("ai.at.key"));

    let model = r#"{"model":"@c3d4e5f6/new/one","id":"new/one","name":"New One","enabled":false,"tools":true,"context":128000,"efforts":["low","high"],"defaultEffort":"high"}"#;
    let one = endpoint_json("c3d4e5f6", "new.example", model);
    w.says("ai_connection_add", format!(r#"{{"connection":{one}}}"#));
    w.says(
        "ai_connections_get",
        format!(r#"{{"canEdit":true,"connections":[{one}]}}"#),
    );
    w.says(
        "ai_connection_models_get",
        format!(r#"{{"models":[{model}]}}"#),
    );
    w.click("ai.at.send");
    let sent = w.asked("ai_connection_add");
    assert!(
        sent[1].contains(r#""address":"https://api.new.example/v1""#),
        "{sent:?}"
    );
    assert!(sent[1].contains(r#""sealed":[{"machineId":"devbox""#));
    assert!(w.there("ai.of.new/one") && !w.there("ai.at.key"));
    w.secret(TYPED);

    w.says(
        "ai_connection_model_set",
        format!(r#"{{"connection":{one}}}"#),
    );
    w.click("ai.of.new/one.on");
    let sent = w.asked("ai_connection_model_set");
    assert!(
        sent[0].contains(r#""id":"new/one""#) && sent[0].contains(r#""enabled":true"#),
        "{sent:?}"
    );
}

#[test]
fn an_address_without_a_list_asks_for_a_model_and_its_context() {
    let mut w = several().open();
    w.click("ai.endpoint.add");
    w.types("ai.at.address", "http://devbox:8000/v1");
    w.says("ai_connection_add", r#"{"needsModel":true}"#);
    w.click("ai.at.send");
    w.reads("This address doesn't list its models. Type one to test it with.");
    assert!(w.off("ai.at.send"));
    w.types("ai.at.model", "my/model");
    w.types("ai.at.context", "lots");
    w.asked("ai_connection_add");
    w.click("ai.at.send");
    assert!(w.asked("ai_connection_add").is_empty(), "that is no number");
    w.retypes("ai.at.context", "128 000");
    w.click("ai.at.send");
    let sent = w.asked("ai_connection_add");
    assert!(
        sent[0].contains(r#""model":{"id":"my/model","context":128000}"#),
        "{sent:?}"
    );
}

#[test]
fn an_endpoint_that_moves_to_another_host_never_takes_its_key_along() {
    let mut w = endpoints().open();
    w.click("ai.e5f6a7b8");
    w.click("ai.endpoint.more");
    assert_eq!(w.menu(), ["Edit…", "Remove…"]);
    w.choose("Edit…");
    w.click("ai.at.send");
    let same = w.asked("ai_connection_set");
    assert!(
        !same[0].contains("noKey") && !same[0].contains("sealed"),
        "{same:?}"
    );
    if !w.there("ai.at.address") {
        w.click("ai.endpoint.more");
        w.choose("Edit…");
    }
    w.retypes("ai.at.address", "https://elsewhere.example/v1");
    w.click("ai.at.send");
    let moved = w.asked("ai_connection_set");
    assert!(moved[0].contains(r#""noKey":true"#), "{moved:?}");
}

#[test]
fn a_save_that_fails_once_its_page_was_left_leaves_the_next_ones_form_alone() {
    let failure = r#"{"failure":{"at":"key","text":"It refused the key."}}"#;
    let answers = [
        (Ok(failure), "It refused the key."),
        (Ok(r#"{"needsModel":true}"#), "doesn't list its models"),
        (Err(no("Nothing answered.")), "Nothing answered."),
    ];
    for (answer, why) in answers {
        let mut w = endpoints().open();
        let edit = |w: &mut Window, id: &str| {
            w.click(&format!("ai.{id}"));
            w.click("ai.endpoint.more");
            w.choose("Edit…");
        };
        edit(&mut w, "a1b2c3d4");
        w.hub.held = vec!["ai_connection_set"];
        w.click("ai.at.send");
        w.click("settings.back");
        w.click("settings.back");
        edit(&mut w, "e5f6a7b8");
        match answer {
            Ok(words) => w.says("ai_connection_set", words),
            Err(why) => w.refuses("ai_connection_set", why),
        }
        w.lets_go();
        w.reads("Couldn't change OpenRouter");
        w.reads(why);
        w.rt.state.toast = None;
        w.goes_on();
        w.silent(why);
        assert!(w.there("ai.at.address") && !w.there("ai.at.model"));
    }
}

#[test]
fn a_model_that_fails_once_its_page_was_left_says_nothing_on_the_next_ones() {
    let add = |w: &mut Window, id: &str| {
        w.types("ai.sought", id);
        w.click("ai.sought.add");
    };
    let failure = r#"{"failure":{"at":"model","text":"It has no such model."}}"#;
    for answer in [Ok(failure), Err(no("It has no such model."))] {
        let mut w = endpoints().open();
        w.click("ai.a1b2c3d4");
        add(&mut w, "acme/one");
        w.types("ai.add.context", "128000");
        w.hub.held = vec!["ai_connection_model_add"];
        w.click("ai.add.go");
        w.click("settings.back");
        w.retypes("ai.sought", "acme/two");
        w.click("ai.sought.add");
        match answer {
            Ok(words) => w.says("ai_connection_model_add", words),
            Err(why) => w.refuses("ai_connection_model_add", why),
        }
        w.lets_go();
        w.reads("Couldn't add acme/one");
        w.reads("It has no such model.");
        w.rt.state.toast = None;
        w.goes_on();
        assert!(w.there("ai.add.go"));
        w.silent("It has no such model.");
    }
}

#[test]
fn a_model_added_once_its_companys_page_was_left_leaves_what_is_typed_on_the_next() {
    let mut w = several().open();
    w.click("ai.claude");
    w.types("ai.add.id", "claude-next");
    w.hub.held = vec!["ai_model_add"];
    w.click("ai.add.go");
    w.click("settings.back");
    w.click("ai.openai");
    w.types("ai.add.id", "gpt-next");
    w.says("ai_model_add", answer("several", "ai_models_get"));
    w.lets_go();
    w.silent("claude-next is on.");
    w.reads("gpt-next");
}

#[test]
fn removing_an_endpoint_says_whose_model_goes_back_to_auto() {
    let mut w = endpoints().open();
    w.click("ai.a1b2c3d4");
    w.click("ai.endpoint.more");
    w.choose("Remove…");
    w.reads("Remove OpenRouter?");
    w.reads("Leads goes back to Auto.");
    let left = endpoint_json("e5f6a7b8", "Fireworks", "");
    let left = format!(r#"{{"canEdit":true,"connections":[{left}]}}"#);
    w.says("ai_connection_remove", left);
    w.click("ai.remove.go");
    assert_eq!(
        w.asked("ai_connection_remove"),
        [r#"{"connectionId":"a1b2c3d4"}"#]
    );
    assert!(
        w.there("ai.e5f6a7b8") && !w.there("ai.a1b2c3d4"),
        "back on the list, without it"
    );
}

#[test]
fn a_model_switched_off_stays_off_though_the_answer_leaves_it_out() {
    let mut w = endpoints().open();
    w.click("ai.e5f6a7b8");
    let on = |w: &Window| {
        let mine = w.mine();
        let list = mine.list("e5f6a7b8").and_then(|l| l.last.as_ref()).unwrap();
        let m = list.iter().find(|m| m.id == "moonshotai/kimi-k3").unwrap();
        mine.model_now("e5f6a7b8", m).on
    };
    assert!(on(&w));
    let left = endpoint_json("e5f6a7b8", "Fireworks", "");
    let left = format!(r#"{{"connection":{left}}}"#);
    w.says("ai_connection_model_set", left);
    w.click("ai.of.moonshotai/kimi-k3.on");
    assert_eq!(w.asked("ai_connection_model_set").len(), 1);
    assert!(!on(&w));

    // Switched on and off again before the first is through: only that one holds when the other fails.
    w.hub.held = vec!["ai_connection_model_set"];
    w.click("ai.of.moonshotai/kimi-k3.on");
    w.click("ai.of.moonshotai/kimi-k3.on");
    assert!(!on(&w));
    let second = w.hub.calls.split_off(1);
    w.lets_go();
    assert!(!on(&w));
    w.hub.calls.extend(second);
    w.refuses("ai_connection_model_set", no("Try again later."));
    w.refuses("ai_connection_models_get e5f6a7b8", no("Try again later."));
    w.goes_on();
    assert!(on(&w));
}

#[test]
fn a_models_size_is_asked_before_it_is_switched_on() {
    let mut w = endpoints().open();
    w.click("ai.e5f6a7b8");
    w.click("ai.of.accounts/acme/models/deepseek-v4p1.on");
    assert!(w.asked("ai_connection_model_set").is_empty());
    assert_eq!(w.focused().as_deref(), Some("ai.context"));
    w.rt.paste("200,000");
    w.goes_on();
    w.press(Key::Enter);
    let sent = w.asked("ai_connection_model_set");
    assert!(sent[0].contains(r#""context":200000"#), "{sent:?}");
}

#[test]
fn a_paused_endpoint_says_so_on_its_line_and_page_and_a_test_clears_it() {
    let list = answer("endpoints", "ai_connections_get");
    let problem = r#""problem":{"kind":"credit","since":"2026-10-19T09:00:00.000Z","text":"No credits left."},"name": "OpenRouter""#;
    let paused = list.replace(r#""name": "OpenRouter""#, problem);
    let mut w = endpoints().with("ai_connections_get", paused).open();
    assert!(!w.within("ai.a1b2c3d4").contains("models"));
    assert!(w.within("ai.e5f6a7b8").contains("3 models"));
    w.click("ai.a1b2c3d4");
    w.click("ai.endpoint.test");
    assert_eq!(w.asked("ai_connection_test").len(), 1);
}

#[test]
fn a_member_reads_endpoints_and_changes_nothing() {
    let mut w = endpoints().member().open();
    w.click("ai.e5f6a7b8");
    assert!(!w.there("ai.endpoint.more") && !w.there("ai.of.moonshotai/kimi-k3.on"));
    w.click("ai.of.moonshotai/kimi-k3");
    assert!(!w.there("ai.model.on") && !w.there("ai.level.max"));
    w.reads("low, medium, high");
}

#[test]
fn what_is_removed_on_another_device_leaves_no_page_behind() {
    let mut w = endpoints().open();
    w.click("ai.a1b2c3d4");
    w.click("ai.endpoint.more");
    w.choose("Remove…");
    let none = link::calls::models::Endpoints {
        can_edit: true,
        all: Vec::new(),
    };
    heard(&mut w.rt.state, Heard::Endpoints(Ok(none)));
    w.goes_on();
    assert!(w.mine().at.is_empty() && !w.there("ai.remove.go") && w.there("ai.claude"));
}

// Where else they stand.

#[test]
fn a_persons_plans_stand_on_their_account_page() {
    let mut w = Space {
        page: Page::Account,
        ..several()
    }
    .open();
    assert!(w.there("accounts.plans") && !w.there("ai.claude.key") && !w.there("ai.claude.more"));
    assert!(w.there("ai.xai.sign-in") && w.there("ai.claude.another"));
    w.click("ai.claude.remove.0");
    w.reads("sign in again before your next order.");
}

#[test]
fn an_older_workspace_shows_everything_in_one_row_and_no_endpoints() {
    let w = Space {
        features: &[],
        ..several()
    }
    .open();
    assert!(!w.there("ai.endpoint.add") && !w.there("ai.preset.add") && !w.there("ai.setup.on"));
    assert!(w.there("ai.claude.more") && w.there("ai.claude.remove.0") && w.there("ai.models"));
}

#[test]
fn the_smallest_window_keeps_every_row_inside_its_card() {
    let w = Space {
        size: (900.0, 2600.0),
        ..several()
    }
    .open();
    let card = w.info("ai.providers").rect;
    for c in Company::ALL {
        let key = format!("ai.{}.sign-in", c.id());
        let ends = if w.there(&key) {
            key
        } else {
            format!("ai.{}", c.id())
        };
        let [x, _, wide, _] = w.info(&ends).rect;
        assert!(x >= card[0] - 1.0 && x + wide <= card[0] + card[2] + 1.0);
    }
    let cut =
        w.rt.elements()
            .into_iter()
            .filter(|e| e.text_cut && !e.exiting);
    let cut: Vec<_> = cut.filter_map(|e| e.text).collect();
    assert_eq!(cut, Vec::<String>::new());
}

#[test]
fn the_companies_stand_in_a_place_of_their_own_until_it_goes() {
    let mut w = none().open();
    settings::close(&mut w.rt.state);
    w.goes_on();
    w.asked("model_accounts_get");
    stand(&mut w.rt.state, true);
    w.goes_on();
    assert!(!w.asked("model_accounts_get").is_empty());
    stand(&mut w.rt.state, false);
    w.goes_on();
    assert!(w.mine().showing.is_empty());
}

#[test]
fn opening_the_page_again_leaves_what_was_open_over_it() {
    let mut w = several().open();
    w.click("ai.claude");
    assert!(!w.there("ai.providers"));
    shown(&mut w.rt.state);
    w.goes_on();
    assert!(w.there("ai.providers"));
}

// What is typed, and what is said.

#[test]
fn an_address_is_read_as_typed_and_named_by_its_host() {
    assert_eq!(
        words::address(" api.acme.dev/v1/ "),
        "https://api.acme.dev/v1"
    );
    assert_eq!(
        words::address("http://127.0.0.1:8000/v1"),
        "http://127.0.0.1:8000/v1"
    );
    assert_eq!(words::address("  "), "");
    assert_eq!(words::name_for("https://api.acme.dev/v1"), "acme.dev");
    assert_eq!(words::name_for("api.dev"), "api.dev");
    assert_eq!(words::name_for(""), "");
}

#[test]
fn an_address_is_another_hosts_only_when_its_host_or_scheme_or_port_is() {
    let saved = "https://api.acme.dev/v1";
    for same in [
        "https://api.acme.dev/v2",
        "API.ACME.dev:443/v1",
        "api.acme.dev",
    ] {
        assert_eq!(words::moved_to(saved, same), None, "{same}");
    }
    for (other, host) in [
        ("http://api.acme.dev/v1", "api.acme.dev"),
        ("https://api.acme.dev:8443/v1", "api.acme.dev:8443"),
        ("https://api.acme.dev@evil.example/v1", "evil.example"),
        (
            "https://api.acme.dev.evil.example",
            "api.acme.dev.evil.example",
        ),
    ] {
        assert_eq!(
            words::moved_to(saved, other).as_deref(),
            Some(host),
            "{other}"
        );
    }
}

#[test]
fn an_address_on_tailscale_is_known() {
    for on in [
        "http://100.64.0.1:8000",
        "http://100.127.1.2",
        "box.tail1.ts.net",
        "http://[fd7a:115c:a1e0::1]:80",
    ] {
        assert!(words::on_tailnet(on), "{on}");
    }
    for off in [
        "",
        "http://100.128.0.1",
        "100.64.example.com",
        "api.acme.dev",
    ] {
        assert!(!words::on_tailnet(off), "{off}");
    }
}

#[test]
fn a_context_is_taken_however_it_is_typed() {
    assert_eq!(words::context("128,000"), Ok(128_000));
    assert_eq!(words::context("128 000"), Ok(128_000));
    assert_eq!(words::context("9000"), Err("At least 32,000"));
    assert_eq!(words::context("lots"), Err("Type a number"));
    let all = [128_000, 131_072, 1_048_576].map(words::tokens);
    assert_eq!(all, ["128K", "128K", "1M"]);
}
