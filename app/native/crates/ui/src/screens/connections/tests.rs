//! What a person sees of their connections and may do with them, what is asked for it, and that a key shows nowhere.

use std::borrow::Cow;
use std::sync::mpsc::{Receiver, channel};

use link::PROTOCOL;
use link::calls;
use link::calls::connections::{Give, Left, told};
use link::calls::settings::{About, Heard as Said};
use link::json::Json;
use link::model::{Bot, Cause, Command, Conn, Event, Why, Workspace};
use rune::{Env, Key, KeyEvent, Mods, Runtime};

use super::model::*;
use super::*;
use crate::kit::cover;

const KEY: &str = "sk-made-up-0123";

struct Window {
    rt: Runtime<App>,
    sent: Receiver<Command>,
    at: f64,
}

fn server(name: &str, url: &str, more: &str) -> String {
    format!(
        r#"{{"name":"{name}","scope":{{"kind":"global"}},"enabled":true,"roles":{{"lead":true,"reviewers":true,"writers":true}},"transport":{{"type":"http","url":"{url}"}},"env":[],"headers":[],"updatedAt":"1"{more}}}"#
    )
}
fn oauth(status: &str, more: &str) -> String {
    format!(r#","oauth":{{"status":"{status}","issuer":"https://login.example","missing":[]{more}}}"#)
}
fn paper() -> String {
    let there = oauth("connected", r#","signedInAt":"2026-12-01T10:00:00Z""#);
    server("paper", "https://mcp.paper.design", &there)
}
fn crm() -> String {
    server("crm", "https://crm.example/mcp", "")
}
fn list(all: &[String]) -> String {
    let google = r#"{"available":true,"needsKey":true,"several":true}"#;
    format!(r#"{{"global":[{}],"projects":[],"google":{google}}}"#, all.join(","))
}
fn one(json: &str) -> Server {
    let json = list(&[json.to_owned()]);
    match told(&Ask::Show(What::Servers), "", Ok(Json::parse_str(&json).unwrap())) {
        Some(Heard::Servers(Ok(all))) => all.team.into_iter().next().unwrap(),
        other => panic!("{other:?}"),
    }
}
fn bot(name: &str) -> Bot {
    let id = BotId { machine: "devbox".into(), project: name.into() };
    Bot { id, title: name.into(), ..Bot::default() }
}
fn trouble(words: &str) -> Trouble {
    Trouble { message: words.into(), ..Trouble::default() }
}
fn works(place: &Place) -> Heard {
    let out = Tested { machine: "devbox".into(), error: None, sign_in: false, tools: Some(3), tailnet: false };
    Heard::Tested { place: place.clone(), updated: "1".into(), out: Ok(out) }
}

/// The window with these servers, a workspace of one's own, and this person its admin or not.
fn window(all: &[String], admin: bool) -> Window {
    let (link, sent) = channel();
    let mut s = App { link: Some(link), ..App::default() };
    s.apply(Event::Conn(Conn::Live { hub: "http://devbox:4790".into(), protocol: PROTOCOL }));
    s.apply(Event::Bots(vec![bot("shop"), bot("billing")]));
    s.apply(Event::Workspaces {
        all: vec![Workspace { id: "w1".into(), name: "devbox".into(), ..Workspace::default() }],
        current: "w1".into(),
        me: Default::default(),
    });
    let about = About { version: "0.9.4".into(), admin, without: Vec::new() };
    settings::heard(&mut s, Said::About(about));
    let rt = Runtime::new(s, crate::view, (1180.0, 820.0), Env::new(false, 1.0));
    let mut w = Window { rt, sent, at: 0.0 };
    w.tell(What::Servers, &list(all));
    w.tell(What::Hosts, r#"{"apps":[]}"#);
    w.tell(What::SignIns, r#"{"returnPage":true,"returnPageUrl":"https://fleetd.example/oauth/return"}"#);
    w.hear(Heard::Tailnet(None));
    w
}
/// The sheet over it.
fn sheet(all: &[String]) -> Window {
    let mut w = window(all, true);
    show(&mut w.rt.state);
    w.frames();
    w.asks();
    w
}
/// Its page of Settings, with GitHub as `github` says it.
fn page(github: &str, hosts: &str) -> Window {
    let mut w = window(&[], true);
    settings::show(&mut w.rt.state, Page::Hosts);
    w.tell(What::GitHub, github);
    w.tell(What::Hosts, hosts);
    w.asks();
    w
}

impl Window {
    fn frames(&mut self) {
        self.rt.invalidate();
        for _ in 0..5 {
            self.at += 0.1;
            let now = self.at;
            self.rt.update_if(|s, tx| crate::poll(s, now, tx));
            self.rt.frame(0.1);
        }
    }
    fn hear(&mut self, heard: Heard) {
        self.rt.state.apply(Event::Heard(calls::Heard::Connections(heard)));
        self.frames();
    }
    fn tell(&mut self, what: What, json: &str) {
        let got = told(&Ask::Show(what), "", Json::parse_str(json).ok_or_else(Trouble::default));
        self.hear(got.expect("read"));
    }
    fn there(&self, key: &str) -> bool {
        self.rt.presented(key).is_some()
    }
    fn click(&mut self, key: &str) {
        for _ in 0..30 {
            let place = self.rt.presented(key);
            let [x, y, w, h] = place.unwrap_or_else(|| panic!("no {key}")).0;
            let (x, y) = (x + w / 2.0, y + h / 2.0);
            if y < 740.0 {
                self.rt.pointer_down(x, y);
                self.rt.pointer_up(x, y);
                return self.frames();
            }
            self.rt.wheel(700.0, 400.0, -100.0);
            self.frames();
        }
        panic!("{key} is never on show");
    }
    fn types(&mut self, words: &str) {
        self.rt.paste(words);
        self.frames();
    }
    fn press(&mut self, key: Key) {
        self.rt.key(KeyEvent { key, mods: Mods::default() });
        self.frames();
    }
    fn menu(&self) -> Vec<String> {
        let all = self.rt.elements().into_iter();
        let line = |e: &rune::ElementInfo| e.role.starts_with("menuitem") && !e.exiting;
        all.filter(line).filter_map(|e| e.label).collect()
    }
    fn shown(&self) -> String {
        let all = self.rt.elements().into_iter().filter(|e| !e.exiting);
        let words = all.flat_map(|e| [e.accessible_name, e.text]).flatten().filter(|w| !w.is_empty());
        words.collect::<Vec<_>>().join("\n")
    }
    fn off(&self, key: &str) -> bool {
        let all = self.rt.elements();
        let one = all.iter().find(|e| e.key.as_deref() == Some(key));
        one.unwrap_or_else(|| panic!("no {key}")).disabled
    }
    /// What was asked for since last time, but for the reads.
    fn asks(&mut self) -> Vec<Ask> {
        let all = self.sent.try_iter();
        let mine = all.filter_map(|c| match c {
            Command::Ask(calls::Ask::Connections(ask)) => Some(ask),
            _ => None,
        });
        mine.filter(|a| !matches!(a, Ask::Show(_) | Ask::Leave | Ask::StopSignIn)).collect()
    }
    fn ask(&mut self) -> Ask {
        let mut all = self.asks();
        assert_eq!(all.len(), 1, "{all:?}");
        all.remove(0)
    }
    fn state(&self) -> &State {
        &self.rt.state.screens.connections
    }
    fn saved(&mut self) -> Set {
        match self.ask() {
            Ask::Save(set, _) => set,
            other => panic!("{other:?}"),
        }
    }
}

// The list

#[test]
fn a_connection_that_works_says_nothing_is_wrong() {
    let nobody = |id: &str| id.to_owned();
    let at = Around { tested: None, machine: &nobody, tailnet: None, admin: true };
    let failed = r#","testFailed":{"at":"2026-12-23T10:00:00.000Z","error":"ECONNREFUSED 10.0.0.1","machineId":"devbox"}"#;
    for fine in [paper(), crm()] {
        assert_eq!(stand(&one(&fine), &at), Stand { on: Some(true), ..Stand::default() });
    }
    let broken = one(&server("crm", "https://crm.example/mcp", failed));
    let said = stand(&broken, &at).wrong.map(|w| w.words);
    assert_eq!(said.as_deref(), Some("Last Test failed on devbox: nothing is running at 10.0.0.1."));
    // It works now: what failed before is over.
    let good = Trial::Said(Ok(Tested {
        machine: "devbox".into(),
        error: None,
        sign_in: false,
        tools: Some(1),
        tailnet: false,
    }));
    let now = stand(&broken, &Around { tested: Some(&good), ..at });
    assert_eq!((now.wrong, now.word.as_deref()), (None, Some("Works, 1 tool")));
}

#[test]
fn a_switch_turns_at_once_and_back_when_it_was_refused() {
    let mut w = sheet(&[paper(), crm()]);
    let at = Place::team("crm");
    w.click("connection.crm.on");
    let set = w.saved();
    assert!(!set.enabled && set.place == at);
    assert!(!w.state().server(&at).unwrap().enabled, "before the workspace says so");
    w.hear(Heard::Saved(at.clone(), Err(trouble("The workspace is busy."))));
    assert!(w.state().server(&at).unwrap().enabled);
    assert!(w.shown().contains("The workspace is busy."));
}

#[test]
fn a_test_of_an_older_version_says_nothing() {
    let mut w = sheet(&[crm()]);
    let at = Place::team("crm");
    test(&mut w.rt.state, &at);
    assert!(matches!(w.ask(), Ask::Test(_)));
    w.hear(works(&at));
    assert!(w.shown().contains("Works, 3 tools"));
    w.tell(What::Servers, &list(&[crm().replace(r#""updatedAt":"1""#, r#""updatedAt":"2""#)]));
    assert!(!w.shown().contains("Works, 3 tools"));
}

#[test]
fn it_is_disconnected_after_a_yes_and_a_refusal_stays_in_the_dialog() {
    let mut w = sheet(&[paper(), crm()]);
    w.click("connection.paper");
    w.click("connection.leave");
    assert!(w.shown().contains("Disconnect Paper?") && w.asks().is_empty());
    w.click("connections.dialog.go");
    assert!(matches!(w.ask(), Ask::Remove(_)));
    let at = Place::team("paper");
    w.hear(Heard::Removed(at.clone(), Some(trouble("Not now."))));
    assert!(w.shown().contains("Not now."));
    w.click("connections.dialog.go");
    assert_eq!(w.asks().len(), 1);
    w.hear(Heard::Removed(at, None));
    assert!(w.state().dialog.is_none() && !w.there("connection.paper") && w.there("connection.crm"));
}

#[test]
fn escape_goes_one_step_at_a_time() {
    let mut w = sheet(&[paper(), crm()]);
    w.click("connections.add");
    w.types("not");
    assert!(w.there("add:notion") && !w.there("add:tailscale"));
    w.press(Key::Escape);
    assert!(w.state().nav.view == View::Add && w.there("add:custom"));
    w.press(Key::Escape);
    assert!(w.state().nav.view == View::List && w.state().over);
    w.press(Key::Escape);
    assert!(!w.state().over);
    w.at += 1.0;
    w.frames();
    assert!(!w.there("connections.sheet"));
}

/// The faces of the bots under it would each draw the whole window again, all the time it is open.
#[test]
fn what_is_under_the_sheet_stands_still() {
    let mut w = window(&[paper()], true);
    assert!(!cover::page());
    show(&mut w.rt.state);
    w.frames();
    assert!(cover::page());
    w.press(Key::Escape);
    w.at += 1.0;
    w.frames();
    assert!(!w.there("connections.sheet") && !cover::page());
}

#[test]
fn the_sheet_is_gone_at_once_and_with_less_motion_there_at_once() {
    for less in [false, true] {
        let mut w = window(&[paper()], true);
        w.rt.set_system_reduced_motion(less);
        w.frames();
        let drawn = |w: &Window| {
            let mut all = Vec::new();
            w.rt.motion_elements(&mut all);
            all.iter().map(|e| (e.rect, e.opacity, e.flags)).collect::<Vec<_>>()
        };
        for there in [true, false] {
            w.rt.update(|s, _| if there { show(s) } else { super::close(s) });
            w.rt.frame(0.016);
            let first = drawn(&w);
            assert_eq!(w.there("connections.sheet"), there);
            w.frames();
            assert_eq!(first == drawn(&w), less || !there, "less motion: {less}, open: {there}");
        }
    }
}

#[test]
fn what_is_typed_finds_by_the_start_of_a_word() {
    let all = ["Google sam@example.com Gmail", "Confluence docs", "crm files.example.com"].map(Cow::from);
    assert_eq!(found(&all, "co"), [1], "not the .com of an address");
    assert_eq!(found(&all, "gma"), [0]);
    assert_eq!(found(&all, "iles"), [2], "else the letters anywhere");
    assert!(found(&all, "zzz").is_empty());
}

// Signing in

#[test]
fn a_named_service_is_one_press_and_its_dialog_closes_by_itself() {
    let mut w = sheet(&[crm()]);
    w.click("connections.add");
    w.click("add:notion");
    let set = w.saved();
    assert_eq!((set.place.name.as_str(), set.bots.is_none()), ("notion", true));
    let new = server("notion", "https://mcp.notion.com/mcp", &oauth("none", ""));
    let at = Place::team("notion");
    w.hear(Heard::Saved(at.clone(), Ok(Box::new(one(&new)))));
    assert!(matches!(w.ask(), Ask::SignIn(of) if of == at));
    let of = Of::Server(at.clone());
    let step = |step| Heard::Signing(Some(Signing { of: of.clone(), step, why: None, https: false }));
    w.hear(step(Step::Waiting { host: "notion.example".into() }));
    assert!(w.shown().contains("notion.example"));
    w.hear(step(Step::Testing));
    w.hear(works(&at));
    w.hear(step(Step::Done));
    assert!(w.state().dialog.is_none() && w.there("connection.notion"));
}

#[test]
fn a_service_added_from_the_list_itself_opens_its_sign_in() {
    let notion = one(&server("notion", "https://mcp.notion.com/mcp", &oauth("none", "")));
    let at = Place::team("notion");
    // An empty workspace has the services in the list's place, a short list has them under it; both on Settings' page too.
    let ways: [fn() -> Window; 3] =
        [|| sheet(&[]), || sheet(&[crm()]), || page(NONE, r#"{"apps":[]}"#)];
    for way in ways {
        let mut w = way();
        w.frames();
        assert!(w.state().nav.view == View::List);
        w.click("add:notion");
        w.saved();
        w.hear(Heard::Saved(at.clone(), Ok(Box::new(notion.clone()))));
        assert!(matches!(w.ask(), Ask::SignIn(of) if of == at));
        assert!(w.state().dialog.is_some() && w.shown().contains("Sign in to Notion"));
    }
}

#[test]
fn a_service_that_isnt_saved_says_why_where_it_was_pressed() {
    let mut w = sheet(&[crm()]);
    w.click("connections.add");
    w.click("add:notion");
    w.asks();
    w.hear(Heard::Saved(Place::team("notion"), Err(trouble("The workspace is busy."))));
    assert!(w.shown().contains("Notion didn't connect. The workspace is busy."));
}

#[test]
fn a_secret_of_ones_own_app_is_masked_and_gone_once_sent() {
    let mut w = sheet(&[server("tracker", "https://t.example/mcp", &oauth("none", ""))]);
    w.click("connection.tracker.fix");
    w.click("connections.dialog.go");
    assert!(matches!(w.ask(), Ask::SignIn(_)));
    let step = Step::Client {
        redirect: "https://fleetd.example/oauth/return".into(),
        issuer: "https://t.example".into(),
        known: None,
    };
    let of = Of::Server(Place::team("tracker"));
    w.hear(Heard::Signing(Some(Signing { of, step, why: None, https: false })));
    w.click("connections.client");
    w.types("app-1");
    w.click("connections.client_secret");
    w.types(KEY);
    assert!(!w.shown().contains(KEY));
    w.click("connections.dialog.go");
    let ask = w.ask();
    assert!(matches!(&ask, Ask::Client { id, .. } if id == "app-1") && !format!("{ask:?}").contains(KEY));
    shut(&mut w);
    assert!(w.state().typed.client_secret.text.is_empty());
}

/// The dialog's cross, whatever it waits for.
fn shut(w: &mut Window) {
    dialogs::shut(&mut w.rt.state);
    w.frames();
}

#[test]
fn googles_key_is_asked_for_first_and_never_shows() {
    let mut w = sheet(&[crm()]);
    w.click("connections.add");
    w.click("add:google");
    w.asks();
    let at = |step| Heard::Signing(Some(Signing { of: Of::Google(None), step, why: None, https: false }));
    w.hear(at(Step::Key));
    w.click("connections.google.key");
    w.types(KEY);
    assert!(!w.shown().contains(KEY));
    w.hear(at(Step::Ready));
    assert!(w.state().typed.key.text.is_empty(), "the workspace has it");
    w.hear(at(Step::Key));
    w.click("connections.google.key");
    w.types(KEY);
    w.click("connections.google.go");
    let ask = w.ask();
    assert!(matches!(ask, Ask::GoogleKey { .. }) && !format!("{ask:?}").contains(KEY));
    w.press(Key::Escape);
    assert!(w.state().typed.key.text.is_empty(), "left, nothing of it stays");
}

// The form

#[test]
fn a_custom_one_is_saved_tested_and_then_done() {
    let mut w = sheet(&[paper()]);
    w.click("connections.add");
    w.click("add:custom");
    // The keyboard is on the first field.
    w.types("https://mcp.linear.example/mcp");
    assert_eq!(w.state().form.set(&[]).unwrap().place.name, "linear", "named by its address");
    w.click("connections.form.add");
    w.types(KEY);
    assert!(!w.shown().contains(KEY));
    w.click("connections.form.save");
    let set = w.saved();
    assert!(matches!(&set.headers[..], [Give::Paste { name, prefix, .. }] if name == "Authorization" && prefix == "Bearer "));
    assert!(!format!("{set:?}").contains(KEY));
    let headers = r#""headers":[{"name":"Authorization","kind":"vault","itemId":"i1","field":"value","prefix":"Bearer "}]"#;
    let new = server("linear", "https://mcp.linear.example/mcp", "").replace(r#""headers":[]"#, headers);
    let at = Place::team("linear");
    w.hear(Heard::Saved(at.clone(), Ok(Box::new(one(&new)))));
    assert!(matches!(w.ask(), Ask::Test(_)), "its first test comes by itself");
    w.hear(works(&at));
    assert!(w.shown().contains("Works on its machine: 3 tools."));
    w.click("connections.form.done");
    assert!(w.state().nav.view == View::List && w.there("connection.linear"));
}

#[test]
fn a_form_says_what_to_mend_before_it_asks_anything() {
    let mut w = sheet(&[paper()]);
    w.click("connections.add");
    w.click("add:custom");
    assert!(w.off("connections.form.save"));
    w.types("linear.example");
    w.click("connections.name");
    w.types("paper");
    w.click("connections.form.save");
    assert!(w.asks().is_empty() && w.shown().contains("paper is already there."));
}

/// The words under its values once its address is another, and what Save would send or why it doesn't.
fn moved(json: &str) -> (Option<String>, Result<Set, String>) {
    let mut form = form::Form::new(Some(one(json)));
    assert!(form.set(&[]).is_ok() && form.moved_line().is_none(), "as it was saved");
    form.url = TextEdit::new("https://elsewhere.example/mcp");
    (form.moved_line(), form.set(&[]))
}

#[test]
fn a_saved_value_stays_with_the_address_it_was_saved_for() {
    let secret = |name: &str| format!(r#""headers":[{{"name":"{name}","kind":"secret"}}]"#);
    let with = |json: String, name: &str| json.replace(r#""headers":[]"#, &secret(name));
    let (line, set) = moved(&with(crm(), "X-Key"));
    assert!(line.unwrap().starts_with("The address changed. A saved value stays with the address"));
    assert_eq!(set.unwrap_err(), "Paste X-Key's value again: the address changed.");
    // A saved item goes back as it came, the field of it too.
    let vault = r#""headers":[{"name":"X-Key","kind":"vault","itemId":"i1","field":"token"}]"#;
    let set = form::Form::new(Some(one(&crm().replace(r#""headers":[]"#, vault)))).set(&[]).unwrap();
    assert!(matches!(&set.headers[..], [Give::Vault { field: Some(field), .. }] if field == "token"));
    // The token of a sign-in is no more for another address than a key is.
    let (line, set) = moved(&with(paper(), "Authorization"));
    assert_eq!(line.unwrap(), "The address changed: you sign in again at the new one.");
    assert!(set.unwrap().headers.is_empty());
}

#[test]
fn a_member_gives_an_address_and_nothing_that_runs_or_opens() {
    let mut w = window(&[paper()], false);
    show(&mut w.rt.state);
    w.frames();
    w.asks();
    w.click("connections.add");
    assert!(!w.there("add:google") || !w.there("add:tailscale"));
    w.click("add:custom");
    assert!(w.off("connections.form.add"));
}

#[test]
fn a_command_is_split_as_a_shell_does_and_named_after_its_package() {
    let words = form::split(r#"npx -y "@acme/mcp-server-crm@1.2" --dir 'a b' "" "#);
    assert_eq!(words, ["npx", "-y", "@acme/mcp-server-crm@1.2", "--dir", "a b", ""]);
    assert_eq!(form::split(&form::join(&words)), words, "and joined, it is the same again");
    let named = |line: &str| form::suggested(form::Kind::Command, line);
    assert_eq!(named("npx -y @acme/mcp-server-crm@1.2"), "crm");
    assert_eq!(named("docker run -i ghcr.example/acme/files-mcp"), "files");
    let named = |url: &str| form::suggested(form::Kind::Url, url);
    assert_eq!(named("https://mcp.Linear.example/sse"), "linear");
    assert_eq!(named("http://100.64.0.7:8080/mcp"), "100-64-0-7");
}

#[test]
fn names_that_agents_couldnt_use_are_refused() {
    assert_eq!(name_problem("crm_2-b", &["crm"]), None);
    for bad in ["", "a b", "Fleetd", "CRM", &"a".repeat(65)] {
        assert!(name_problem(bad, &["crm"]).is_some(), "{bad}");
    }
    assert_eq!(free_name("notion", &["Notion", "notion-2"]), "notion-3");
}

#[test]
fn ticking_every_bot_is_every_bot() {
    let bots = [bot("shop"), bot("billing")];
    let some = toggled(None, &bots[0].id, &bots).unwrap();
    assert_eq!(picked(Some(&some), &bots), "billing");
    assert_eq!(toggled(Some(&some), &bots[0].id, &bots), None);
    assert_eq!(picked(Some(&[]), &bots), "No bot");
}

#[test]
fn a_tailnets_addresses_are_known() {
    for on in ["http://box.tail1.ts.net/mcp", "http://100.101.2.3:80", "http://[fd7a:115c:a1e0::1]:9/"] {
        assert!(on_tailnet(on), "{on}");
    }
    for off in ["http://100.12.2.3", "https://ts.net.example", "ftp://a.ts.net", "nothing"] {
        assert!(!on_tailnet(off), "{off}");
    }
}

// The hosts of the code

const NONE: &str = r#"{"app":null,"authorizeUrl":"https://github.example/login/oauth/authorize"}"#;
const APP: &str = r#"{"appId":1,"slug":"fleetd-on-devbox","name":"fleetd on devbox","clientId":"Iv1","owner":"acme","htmlUrl":"https://github.example/apps/fleetd-on-devbox","settingsUrl":"https://github.example/settings","installations":[]}"#;

fn github(me: &str) -> String {
    NONE.replace("null", APP).replace(r#""authorizeUrl""#, &format!(r#"{me}"authorizeUrl""#))
}

#[test]
fn github_is_one_button_that_can_be_stopped() {
    let mut w = page(NONE, r#"{"apps":[]}"#);
    w.click("connections.github");
    assert!(matches!(w.ask(), Ask::GitHub { organization: None, .. }));
    assert!(w.shown().contains("Waiting for GitHub"));
    w.click("connections.github.cancel");
    assert!(matches!(w.ask(), Ask::StopGitHub));
    let why = Trouble { code: "cancelled".into(), ..trouble("Cancelled.") };
    w.hear(Heard::Did(Doing::GitHub, Some(why)));
    assert!(!w.shown().contains("Waiting for GitHub"));
}

#[test]
fn an_organizations_name_is_checked_before_github_is() {
    let mut w = page(NONE, r#"{"apps":[]}"#);
    w.click("connections.github.under");
    assert!(w.off("connections.github"));
    w.click("connections.github.organization");
    w.types("acme inc");
    assert!(w.off("connections.github"));
    w.press(Key::Escape);
}

#[test]
fn a_hosts_key_keeps_its_lines_and_shows_none_of_them() {
    let file = "-----BEGIN PRIVATE KEY-----\nbWFkZSB1cA==\n-----END PRIVATE KEY-----\n";
    let mut w = page(NONE, r#"{"apps":[]}"#);
    w.click("connections.host.gitcafe");
    let guide = r#"{"host":"gitcafe","page":"https://git.cafe/settings","keyCommands":["openssl version"],"values":[{"label":"App: Name","value":"fleetd"}],"scopes":[],"needs":["appId","keyId","slug","key"]}"#;
    let ask = w.asks().into_iter().find(|a| matches!(a, Ask::HostGuide(_))).expect("its guide");
    let heard = told(&ask, "", Json::parse_str(guide).ok_or_else(Trouble::default));
    w.hear(heard.expect("a guide"));
    w.click("connections.host.key");
    w.types(file);
    assert_eq!(w.state().hosted.typed.key.text, file, "whole, as the file is");
    let words = w.shown();
    assert!(!words.contains("bWFk") && !words.contains("BEGIN"), "{words}");
    w.click("settings.back");
    assert!(w.state().hosted.typed.key.text.is_empty(), "left, nothing of it stays");
}

#[test]
fn a_host_left_on_fleetd_cloud_goes_back_to_its_card() {
    let host = |state: &str| format!(r#"{{"apps":[{{"host":"gitcafe","name":"fleetd","appId":"42","state":"{state}"}}]}}"#);
    let mut w = page(NONE, &host("connected"));
    let without = vec!["machines".into()];
    let about = About { version: "0.9.4".into(), admin: true, without };
    settings::heard(&mut w.rt.state, Said::About(about));
    w.frames();
    w.click("connections.host.gitcafe");
    w.tell(What::Hosts, &host("disconnecting"));
    assert!(matches!(w.state().nav.view, View::Host(_)), "until it is gone");
    w.tell(What::Hosts, &host("setup"));
    assert!(w.state().nav.view == View::List && w.shown().contains("Connect GitCafe"));
}

#[test]
fn an_account_row_says_when_github_let_go_of_it() {
    let mut w = window(&[], true);
    settings::show(&mut w.rt.state, Page::Account);
    let me = |more: &str| github(&format!(r#""me":{{"login":"sam","connectedAt":"2026-12-01T10:00:00Z"{more}}},"#));
    w.tell(What::GitHub, &me(""));
    assert!(w.shown().contains("sam · since 1 Dec") && !w.there("github.account.go"));
    w.tell(What::GitHub, &me(r#","lapsed":true"#));
    assert!(w.shown().contains("GitHub no longer accepts your connection as sam."));
    w.asks();
    w.click("github.account.go");
    assert!(matches!(w.ask(), Ask::Account));
}

#[test]
fn a_disconnect_github_didnt_confirm_is_said() {
    let mut w = window(&[], true);
    settings::show(&mut w.rt.state, Page::Account);
    w.tell(What::GitHub, &github(r#""me":{"login":"sam","connectedAt":"2026-12-01T10:00:00Z"},"#));
    w.asks();
    w.click("github.account.more");
    assert_eq!(w.menu(), ["Disconnect"]);
    w.click("menu-0");
    assert!(w.asks().is_empty());
    w.click("connections.dialog.go");
    assert!(matches!(w.ask(), Ask::AccountOff));
    w.hear(Heard::AccountLeft(false));
    w.hear(Heard::Did(Doing::AccountOff, None));
    w.tell(What::GitHub, &github(""));
    assert!(w.shown().contains("GitHub didn't confirm"));
}

// Every state, and the smallest window

fn offline(w: &mut Window) {
    w.rt.state.apply(Event::Conn(Conn::Offline {
        hub: "http://devbox:4790".into(),
        cloud: false,
        cause: Cause { why: Why::Refused, was_open: true, known: true },
        retry_at: 0,
    }));
    w.frames();
}

#[test]
fn a_list_read_once_stays_without_the_workspace() {
    let mut w = sheet(&[paper()]);
    offline(&mut w);
    assert!(w.there("connection.paper"));
}

#[test]
fn without_a_list_the_sheet_says_what_it_waits_for() {
    let mut w = sheet(&[]);
    mine(&mut w.rt.state).servers = Kept::default();
    w.hear(Heard::Servers(Err(trouble("The disk is full."))));
    assert!(w.shown().contains("The disk is full."));
    w.click("connections.again");
    offline(&mut w);
    assert!(w.shown().contains("Waiting for the workspace"));
}

#[test]
fn every_page_fits_the_smallest_window() {
    for still in [false, true] {
        let mut w = sheet(&[paper(), crm()]);
        let s = std::mem::take(&mut w.rt.state);
        w.rt = Runtime::new(s, crate::view, (900.0, 560.0), Env::new(still, 1.0));
        let views = [
            View::List,
            View::Add,
            View::Server(Place::team("paper")),
            View::Google(None),
            View::Custom(None),
            View::Apps,
            View::Agent,
        ];
        for view in views {
            mine(&mut w.rt.state).nav.view = view.clone();
            w.frames();
            let [x, y, wide, high] = w.rt.presented("connections.sheet").unwrap().0;
            assert!(x >= 0.0 && y >= 0.0 && x + wide <= 900.0 && y + high <= 560.0, "{view:?}");
        }
    }
}

#[test]
fn nothing_typed_outlives_its_page() {
    let mut w = sheet(&[paper()]);
    w.click("connections.add");
    w.click("add:custom");
    w.click("connections.form.add");
    w.types(KEY);
    close(&mut w.rt.state);
    w.frames();
    assert!(!w.shown().contains(KEY));
    let set = w.state().form.set(&[]);
    assert!(set.is_err(), "the form is empty again");
}

#[test]
fn hosts_that_cant_be_read_say_so_and_an_older_workspace_has_none() {
    let mut w = window(&[], true);
    w.rt.state.screens.connections.hosts = Default::default();
    settings::show(&mut w.rt.state, Page::Hosts);
    w.frames();
    assert!(w.there("admin.gitcafe") && w.there("admin.origin"), "the search finds them before the answer");
    assert!(!w.there("connections.host.gitcafe"), "one that may be connected isn't offered");
    w.hear(Heard::Hosts(Err(trouble("The disk is full."))));
    assert!(w.shown().contains("Couldn't read GitCafe and Origin: The disk is full."));
    w.asks();
    w.click("again.GitCafe and Origin");
    let hosts = |c: Command| matches!(c, Command::Ask(calls::Ask::Connections(Ask::Show(What::Hosts))));
    assert!(w.sent.try_iter().any(hosts));
    w.hear(Heard::Hosts(Err(Trouble { code: "not_found".into(), ..trouble("No such call.") })));
    assert!(!w.shown().contains("GitCafe"));
}

// An answer that comes late, when something else is open

#[test]
fn a_late_answer_about_one_leaves_the_dialog_about_another_alone() {
    let there = oauth("connected", r#","signedInAt":"2026-12-01T10:00:00Z""#);
    let mut w = sheet(&[paper(), server("notion", "https://mcp.notion.com/mcp", &there)]);
    w.click("connection.paper");
    w.click("connection.leave");
    w.click("connections.dialog.go");
    close(&mut w.rt.state);
    show(&mut w.rt.state);
    w.frames();
    w.click("connection.notion");
    w.click("connection.leave");
    w.click("connections.dialog.go");
    let busy = |w: &Window| w.state().dialog.as_ref().is_some_and(|d| d.busy && d.wrong.is_none());
    assert!(busy(&w));
    w.hear(Heard::Removed(Place::team("paper"), Some(trouble("Not now."))));
    assert!(busy(&w) && !w.shown().contains("Not now."));
    w.hear(Heard::Removed(Place::team("paper"), None));
    assert!(busy(&w), "Notion's is still on its way");
    let gone = |id: &str| agents::Ask::Disconnect(id.into());
    w.hear(Heard::Agent(gone("c1"), Err(trouble("Not now."))));
    w.hear(Heard::Agent(gone("c1"), Ok(agents::Did::Disconnected)));
    let make = agents::Ask::Make { name: "Nightly".into(), send: false, bots: None };
    w.hear(Heard::Agent(make, Err(trouble("Not now."))));
    assert!(busy(&w));
    w.hear(Heard::Removed(Place::team("notion"), None));
    assert!(w.state().dialog.is_none());
}

#[test]
fn a_service_saved_late_takes_nobody_from_what_they_type() {
    let new = server("notion", "https://mcp.notion.com/mcp", &oauth("none", ""));
    let mut w = sheet(&[crm()]);
    w.click("connections.add");
    w.click("add:notion");
    w.click("add:custom");
    w.types("https://mcp.linear.example/mcp");
    w.asks();
    w.hear(Heard::Saved(Place::team("notion"), Ok(Box::new(one(&new)))));
    assert!(w.state().nav.view == View::Custom(None) && w.state().dialog.is_none());
    assert_eq!(w.state().form.set(&[]).unwrap().place.name, "linear");
    assert!(!w.asks().iter().any(|ask| matches!(ask, Ask::SignIn(_))), "nor does a browser open");
    // Nor for a sheet that was closed, though it is open again at its list.
    let mut w = sheet(&[crm()]);
    w.click("add:notion");
    close(&mut w.rt.state);
    show(&mut w.rt.state);
    w.frames();
    w.asks();
    w.hear(Heard::Saved(Place::team("notion"), Ok(Box::new(one(&new)))));
    assert!(w.state().dialog.is_none() && w.there("connection.notion"));
    assert!(!w.asks().iter().any(|ask| matches!(ask, Ask::SignIn(_))));
}

#[test]
fn a_sign_in_that_ends_late_closes_only_its_own_dialog() {
    let signs = |name: &str| server(name, "https://signs.example/mcp", &oauth("none", ""));
    let mut w = sheet(&[signs("one"), signs("two")]);
    let two = one(&signs("two"));
    dialogs::sign_in(&mut w.rt.state, &two);
    let done = |name: &str| {
        let of = Of::Server(Place::team(name));
        Heard::Signing(Some(Signing { of, step: Step::Done, why: None, https: false }))
    };
    w.hear(done("one"));
    assert!(w.state().dialog.is_some());
    w.hear(done("two"));
    assert!(w.state().dialog.is_none());
}

#[test]
fn what_one_host_answers_late_leaves_the_page_of_another_alone() {
    let app = |host: &str| format!(r#"{{"host":"{host}","name":"fleetd","appId":"42","state":"connected"}}"#);
    let mut w = page(NONE, &format!(r#"{{"apps":[{},{}]}}"#, app("gitcafe"), app("origin")));
    w.click("connections.host.origin");
    let hosted = &mut mine(&mut w.rt.state).hosted;
    hosted.again = true;
    hosted.typed.key.text = KEY.into();
    hosted.typed.installation.text = "7".into();
    let left = || Left { done: false, said: "Still there.".into(), line: None, uninstall: None };
    let all = |w: &mut Window, host: &str| {
        w.hear(Heard::Did(Doing::HostKey(host.into()), None));
        w.hear(Heard::Did(Doing::HostInstalled(host.into()), None));
        w.hear(Heard::HostLeft(host.into(), left()));
        let h = &w.state().hosted;
        (h.again, h.guiding, h.typed.key.text.clone(), h.typed.installation.text.clone())
    };
    assert_eq!(all(&mut w, "gitcafe"), (true, false, KEY.into(), "7".into()));
    assert_eq!(all(&mut w, "origin"), (false, true, String::new(), String::new()));
}
