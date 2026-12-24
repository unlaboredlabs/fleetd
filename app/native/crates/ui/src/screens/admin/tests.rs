//! What each role sees and may do on the administration pages, what is asked for it, and what a refusal leaves.

use std::sync::mpsc::{Receiver, channel};

use link::PROTOCOL;
use link::calls;
use link::calls::admin::{Buy, Once, Role, told};
use link::calls::settings::{About, Heard as Said};
use link::json::Json;
use link::model::{Bot, Command, Conn, Event, Workspace};
use rune::{Env, Key, KeyEvent, Runtime};

use super::*;

const PEOPLE_JSON: &str = r#"{"me":"ME","people":[
{"personId":"p1","name":"Sam Rivera","role":"owner"},
{"personId":"p2","name":"Alice Chen","role":"admin"},
{"personId":"p3","name":"Bob Okafor","role":"member"},
{"personId":"p4","name":"Dana Ito","role":"member"},
{"personId":"p5","name":"Gone Now","role":"member","removedAt":"2026-01-01T00:00:00.000Z"}],
"devices":[{"name":"Sam's MacBook","person":{"personId":"p1","name":"Sam Rivera"}},
{"name":"Bob's iMac","person":{"personId":"p3","name":"Bob Okafor"}}],
"invites":[{"inviteId":"i1","person":{"personId":"p4","name":"Dana Ito"},"state":"open","createdAt":"2099-01-01T00:00:00.000Z","expiresAt":"2099-01-08T00:00:00.000Z","createdBy":{"personId":"p1","name":"Sam Rivera"}},
{"inviteId":"i2","person":{"personId":"p3","name":"Bob Okafor"},"state":"open","createdAt":"2099-01-01T00:00:00.000Z","expiresAt":"2099-01-08T00:00:00.000Z"}]}"#;
const BILLING: &str = r#"{"setUp":true,"providedOn":true,"currency":"eur","plan":null,
"credits":{"leftCents":4218,"capCents":10000,"capSpentCents":3782,"expiring":null},"free":null,
"usage":{"from":"2026-01-01T00:00:00.000Z","to":"2026-02-01T00:00:00.000Z","seconds":3600,"cents":12,"bySize":[{"cpu":2,"memGb":4,"seconds":3600,"cents":12}]},
"held":null,"notice":null,"canBuy":MAY,"customer":true,
"plans":[{"key":"solo","name":"Solo","priceCents":2000,"creditsCents":1000,"agentsAtOnce":10}],
"topUps":[{"key":"credits_25","priceCents":2500,"creditsCents":2500}],
"rates":[{"cpu":2,"memGb":4,"centsPerHour":12}],
"warnings":{"on":true,"percents":[50,80,100],"lowCredits":true},"warned":null,"recordingsKeptDays":90,
"limits":{"members":[{"personId":"p3","name":"Bob Okafor","limitCents":500,"spentCents":500,"stopped":true}],
"bots":[{"projectId":"shop","name":"Shop","limitCents":2500,"spentCents":2104,"stopped":false}]}}"#;
const SIGN_IN: &str = r#"{"domains":[{"domain":"acme.example","state":"verified"}],"require":null,"domainJoin":false}"#;

mod audit;
mod net;
mod usage;

struct Window {
    rt: Runtime<App>,
    sent: Receiver<Command>,
    at: f64,
}

fn hear(s: &mut App, what: What, json: &str) {
    let got = told(what, Json::parse_str(json).ok_or_else(Trouble::default));
    s.apply(Event::Heard(calls::Heard::Admin(got.expect("read"))));
}

/// Settings open on `page` as this person sees it: in the cloud, or on a workspace of one's own.
fn window(page: Page, me: &str, cloud: bool) -> Window {
    sized(page, me, cloud, (1180.0, 820.0))
}

fn sized(page: Page, me: &str, cloud: bool, size: (f32, f32)) -> Window {
    let (link, sent) = channel();
    let bot = Bot {
        id: BotId { machine: "devbox".into(), project: "shop".into() },
        title: "Shop".into(),
        ..Bot::default()
    };
    let mut s = App { link: Some(link), ..App::default() };
    s.apply(Event::Conn(Conn::Live { hub: "https://hub.example".into(), protocol: PROTOCOL }));
    s.apply(Event::Bots(vec![bot]));
    s.apply(Event::Workspaces {
        all: vec![Workspace { id: "w1".into(), name: "acme".into(), ..Workspace::default() }],
        current: "w1".into(),
        me: Default::default(),
    });
    let left_out = if cloud { vec!["sandboxes".into()] } else { Vec::new() };
    let about = About { version: "0.9.4".into(), admin: me != "p3", without: left_out };
    settings::heard(&mut s, Said::About(about));
    hear(&mut s, What::People, &PEOPLE_JSON.replace("ME", me));
    if cloud {
        let may = if me == "p3" { "false" } else { "true" };
        hear(&mut s, What::Billing, &BILLING.replace("MAY", may));
        hear(&mut s, What::SignIn, SIGN_IN);
    }
    let rt = Runtime::new(s, crate::view, size, Env::new(false, 1.0));
    let mut w = Window { rt, sent, at: 0.0 };
    settings::show(&mut w.rt.state, page);
    w.frames();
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
    fn there(&self, key: &str) -> bool {
        self.rt.presented(key).is_some()
    }
    /// Down the page to it first, as a person does.
    fn click(&mut self, key: &str) {
        for _ in 0..30 {
            let place = self.rt.presented(key);
            let [x, y, w, h] = place.unwrap_or_else(|| panic!("no {key}")).0;
            let (x, y) = (x + w / 2.0, y + h / 2.0);
            if y < 700.0 {
                self.rt.pointer_down(x, y);
                self.rt.pointer_up(x, y);
                self.frames();
                return;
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
        self.rt.key(KeyEvent { key, mods: Default::default() });
        self.frames();
    }
    /// The open menu's lines.
    fn menu(&self) -> Vec<String> {
        let all = self.rt.elements().into_iter();
        let line = |e: &rune::ElementInfo| e.role.starts_with("menuitem") && !e.exiting;
        all.filter(line).filter_map(|e| e.label).collect()
    }
    fn shown(&self) -> String {
        let words = |e: rune::ElementInfo| format!("{:?} {:?}\n", e.accessible_name, e.text);
        self.rt.elements().into_iter().map(words).collect()
    }
    fn off(&self, key: &str) -> bool {
        let all = self.rt.elements();
        let one = all.iter().find(|e| e.key.as_deref() == Some(key));
        one.unwrap_or_else(|| panic!("no {key}")).disabled
    }
    /// The changes asked for since last time.
    fn acts(&mut self) -> Vec<Act> {
        let acts = self.asked().into_iter().filter_map(|a| match a {
            Ask::Do(act) => Some(act),
            _ => None,
        });
        acts.collect()
    }
    fn asked(&mut self) -> Vec<Ask> {
        let all = self.sent.try_iter();
        all.filter_map(|c| match c {
            Command::Ask(calls::Ask::Admin(ask)) => Some(ask),
            _ => None,
        })
        .collect()
    }
    fn done(&mut self, act: Act, why: Option<&str>) {
        let why = why.map(|w| Trouble { message: w.into(), ..Trouble::default() });
        heard(&mut self.rt.state, Heard::Done(act, why));
        self.frames();
    }
    fn people(&self) -> &People {
        self.rt.state.screens.admin.people.last.as_ref().unwrap()
    }
}

fn role(person: &str, role: Role) -> Act {
    Act::Role { person: person.into(), role }
}
#[test]
fn an_owner_gives_every_role_and_asks_before_making_another_owner() {
    let mut w = window(Page::People, "p1", true);
    let words = w.shown();
    assert!(words.contains("Sam Rivera") && !words.contains("Gone Now"), "{words}");
    assert!(!w.there("role.p1"), "nobody changes their own role");
    w.click("role.p3");
    assert_eq!(w.menu(), ["Owner", "Admin", "Member"]);
    w.click("menu-1");
    assert_eq!(w.acts(), [role("p3", Role::Admin)]);
    assert!(w.off("role.p3"), "once is enough");
    w.done(role("p3", Role::Admin), None);
    assert_eq!(w.people().people[2].role, Role::Admin, "at once, not after the next read");
    assert!(!w.off("role.p3"));

    w.click("role.p2");
    w.click("menu-0");
    assert_eq!(w.acts(), [], "an owner is made only after a yes");
    w.click("admin.owner");
    assert_eq!(w.acts(), [role("p2", Role::Owner)]);
    w.done(role("p2", Role::Owner), Some("The workspace is busy."));
    assert!(w.shown().contains("Not changed: The workspace is busy."));
    assert_eq!(w.people().people[1].role, Role::Admin);
}

#[test]
fn an_admin_changes_no_owner() {
    let mut w = window(Page::People, "p2", true);
    assert!(!w.there("role.p1") && !w.there("role.p2"));
    w.click("role.p3");
    assert_eq!(w.menu(), ["Admin", "Member"]);
    w.press(Key::Escape);
    assert!(!w.there("person.p1.more"), "nothing in it for them");
    settings::show(&mut w.rt.state, Page::Billing);
    w.frames();
    assert!(!w.there("team.delete"), "only its owner deletes a workspace");
}

#[test]
fn a_member_has_none_of_these_pages() {
    for page in [Page::People, Page::SignIn, Page::Billing] {
        for cloud in [true, false] {
            let w = window(page, "p3", cloud);
            assert_eq!(w.rt.state.screens.settings.page, Page::General);
            assert!(!w.there("page.People") && !w.there("page.Billing"));
        }
    }
}

#[test]
fn billing_is_a_page_only_where_computers_are_sold() {
    assert!(window(Page::Billing, "p1", true).there("page.Billing"));
    let own = window(Page::Billing, "p1", false);
    assert!(!own.there("page.Billing"));
    let mut w = window(Page::Billing, "p1", true);
    let off = BILLING.replace("MAY", "true").replace(r#""providedOn":true"#, r#""providedOn":false"#);
    hear(&mut w.rt.state, What::Billing, &off);
    w.frames();
    assert_eq!(w.rt.state.screens.settings.page, Page::Usage);
}

#[test]
fn someone_is_removed_after_a_yes_and_a_refusal_stays_in_the_dialog() {
    let mut w = window(Page::People, "p1", true);
    w.click("person.p3.more");
    assert_eq!(w.menu(), ["Spend limit…", "Remove from workspace…"]);
    w.click("menu-1");
    let words = w.shown();
    assert!(words.contains("Remove Bob Okafor?") && words.contains("Their 1 device is signed out"));
    w.click("admin.remove");
    assert_eq!(w.acts(), [Act::Remove("p3".into())]);
    w.done(Act::Remove("p3".into()), Some("Not now."));
    assert!(w.there("admin.dialog") && w.shown().contains("Not now."));
    w.click("admin.remove");
    assert_eq!(w.acts().len(), 1);
    w.done(Act::Remove("p3".into()), None);
    assert!(!w.there("admin.remove"));
}

#[test]
fn an_invite_not_taken_yet_is_revoked_from_its_row() {
    let mut w = window(Page::People, "p1", false);
    w.click("person.p4.more");
    assert_eq!(w.menu(), ["Revoke invite"], "no spend limit on a workspace of one's own");
    w.click("menu-0");
    assert_eq!(w.acts(), [Act::Revoke("i1".into())]);
    // One more device for someone here is a card of its own.
    w.click("invite.i2.revoke");
    assert_eq!(w.acts(), [Act::Revoke("i2".into())]);
}

#[test]
fn an_invite_link_is_made_once_and_shown_once() {
    let mut w = window(Page::People, "p1", false);
    w.click("hub.invite");
    w.press(Key::Enter);
    assert!(w.acts().is_empty() && w.shown().contains("Give them a name."));
    w.types("  Eve Park ");
    w.press(Key::Enter);
    let made = Act::Invite { name: "Eve Park".into(), role: Role::Member };
    assert_eq!(w.acts(), [made]);
    w.press(Key::Enter);
    assert!(w.acts().is_empty());
    let mut link = Link {
        code: Once("ABCD-1234".into()),
        hub: "http://127.0.0.1:4400".into(),
        link: Once("fleetd://join/ABCD-1234".into()),
        invite: w.people().invites[0].clone(),
    };
    heard(&mut w.rt.state, Heard::Invited(link.clone()));
    w.frames();
    let words = w.shown();
    assert!(words.contains("fleetd://join/ABCD-1234"));
    assert!(words.contains("can't open it yet"), "its address is only this computer's");
    link.hub = "https://hub.example".into();
    heard(&mut w.rt.state, Heard::Invited(link.clone()));
    w.frames();
    assert!(!w.shown().contains("can't open it yet"));
    assert!(!format!("{link:?}").contains("ABCD"), "never in a log");
    w.click("admin.done");
    assert!(!w.shown().contains("ABCD"));
}

#[test]
fn an_invite_by_email_says_what_is_wrong_at_its_field() {
    let mut w = window(Page::People, "p2", true);
    w.click("hub.invite");
    w.types("eve@example.com");
    w.click("admin.send");
    let email = Act::Email { to: "eve@example.com".into(), role: Role::Member };
    assert_eq!(w.acts(), std::slice::from_ref(&email));
    w.done(email.clone(), Some("They are here already."));
    assert!(w.shown().contains("They are here already."));
    w.click("admin.email");
    w.types("x");
    assert!(!w.shown().contains("They are here already."), "typing answers it");
    w.click("admin.send");
    let sent = w.acts().remove(0);
    w.done(sent, None);
    assert!(w.shown().contains("Invite sent to"));
    assert_eq!(w.rt.state.screens.admin.typed.text, "", "ready for the next");
}

#[test]
fn a_persons_limit_is_set_changed_and_taken_away() {
    let of = || Of::Person("p3".into());
    let mut w = window(Page::People, "p2", true);
    assert!(w.shown().contains("Reached their spend limit."));
    w.click("person.p3.more");
    w.click("menu-0");
    assert!(w.off("admin.save"), "nothing changed yet");
    w.types("0");
    w.click("admin.save");
    assert_eq!(w.acts(), [Act::Limit { of: of(), cents: Some(5000) }]);
    w.done(Act::Limit { of: of(), cents: Some(5000) }, None);
    assert!(!w.there("admin.save"));
    let limits = w.rt.state.screens.admin.billing.last.as_ref().unwrap().limits.clone();
    assert_eq!(limits.unwrap().people[0].limit, Some(5000));
    w.click("person.p3.more");
    w.click("menu-0");
    w.click("admin.unlimit");
    assert_eq!(w.acts(), [Act::Limit { of: of(), cents: None }]);
}

#[test]
fn sign_in_is_one_step_from_people() {
    let mut w = window(Page::People, "p2", true);
    w.click("people.signin");
    assert_eq!(w.rt.state.screens.settings.page, Page::SignIn);
    w.click("signin.with");
    assert_eq!(w.menu(), ["Any method", "Google only"]);
    w.click("menu-1");
    let google = Act::Require(Some("google".into()));
    assert_eq!(w.acts(), std::slice::from_ref(&google));
    w.done(google, None);
    w.click("signin.with");
    w.click("menu-0");
    assert_eq!(w.acts(), [Act::Require(None)]);
    w.click("signin.join");
    assert_eq!(w.acts(), [Act::DomainJoin(true)]);
    w.done(Act::DomainJoin(true), Some("Its domain isn't verified."));
    assert!(w.shown().contains("Its domain isn't verified."));
    w.click("signin.domain");
    assert_eq!(w.acts(), [Act::Domain]);
    assert!(!window(Page::People, "p1", false).there("people.signin"), "none on one's own");
}

#[test]
fn paying_opens_the_browser_and_buys_nothing_here() {
    let mut w = window(Page::Billing, "p1", true);
    w.click("billing.business");
    w.click("billing.plan");
    assert_eq!(w.menu(), ["Solo"]);
    w.click("menu-0");
    let plan = Buy::Plan("solo".into());
    assert_eq!(w.acts(), [Act::Buy { what: plan.clone(), business: true }]);
    assert!(w.off("billing.credits"), "one page at a time");
    w.done(Act::Buy { what: plan, business: true }, Some("Stripe can't be reached."));
    assert!(w.rt.state.toast.is_some());
    w.click("billing.credits");
    assert_eq!(w.menu(), ["EUR 25"]);
    w.click("menu-0");
    let what = Buy::TopUp("credits_25".into());
    assert_eq!(w.acts(), [Act::Buy { what, business: true }]);
}

#[test]
fn the_cap_is_saved_only_when_it_is_an_amount_and_another() {
    let mut w = window(Page::Billing, "p2", true);
    w.click("billing.cap");
    assert!(!w.there("billing.cap.save"));
    w.types("x");
    assert!(!w.there("billing.cap.save") && w.shown().contains(limits::BAD));
    w.press(Key::Backspace);
    w.types("0");
    w.press(Key::Enter);
    assert_eq!(w.acts(), [Act::Cap(Some(100_000))]);
    w.done(Act::Cap(Some(100_000)), None);
    assert!(!w.there("billing.cap.save"));
    w.click("billing.warn");
    assert_eq!(w.acts(), [Act::Warnings(false)]);
}

#[test]
fn a_workspace_is_deleted_only_once_its_name_is_typed() {
    let mut w = window(Page::Billing, "p1", true);
    w.click("team.delete");
    assert!(w.shown().contains("EUR 42.18 of credits left on it will be lost."));
    assert!(w.off("admin.yes"));
    w.types("acme");
    w.click("admin.yes");
    let delete = Act::Delete("acme".into());
    assert_eq!(w.acts(), std::slice::from_ref(&delete));
    w.press(Key::Escape);
    assert!(w.there("admin.yes"), "it can't be taken back now");
    w.done(delete.clone(), Some("Type its name as it is."));
    assert!(w.shown().contains("Type its name as it is."));
    assert!(!w.sent.try_iter().any(|c| matches!(c, Command::Remove(_))), "it is still there");
    // Gone from the cloud: this app forgets it too, with its key.
    w.done(delete, None);
    assert!(!w.there("admin.yes") && w.shown().contains("acme deleted"));
    assert!(w.sent.try_iter().any(|c| matches!(c, Command::Remove(id) if id == "w1")));
}

/// What the search promises of Billing is there; the frame's own test has no workspace with a Billing.
#[test]
fn every_part_of_billing_the_search_offers_is_on_it() {
    let w = window(Page::Billing, "p1", true);
    let entry = settings::pages::PAGES.iter().find(|e| e.page == Page::Billing).unwrap();
    for find in entry.finds {
        assert!(w.there(find.key), "no {}", find.key);
    }
}

#[test]
fn without_a_connection_nothing_can_be_changed_and_what_was_read_stays() {
    let mut w = window(Page::People, "p1", true);
    w.rt.state.conn = Conn::default();
    w.frames();
    assert!(w.shown().contains("Bob Okafor"));
    for key in ["hub.invite", "role.p3"] {
        assert!(w.off(key), "{key}");
    }
}

#[test]
fn a_bots_limit_is_an_admins_and_only_in_the_cloud() {
    let bot = BotId { machine: "devbox".into(), project: "shop".into() };
    for (me, cloud, there) in [("p2", true, true), ("p3", true, false), ("p1", false, false)] {
        let w = window(Page::General, me, cloud);
        assert_eq!(limits::has(&w.rt.state, &bot).is_some(), there, "{me}");
    }
}

#[test]
fn account_says_the_persons_own_limit_once_one_is_set_for_them() {
    let line = |w: &mut Window, me: &str| {
        w.rt.state.me.id = me.into();
        limits::mine(&w.rt.state)
    };
    let mut w = window(Page::Account, "p3", true);
    let (words, stopped) = line(&mut w, "p3").expect("a limit");
    assert!(stopped && words.starts_with("You reached your spend limit: EUR 5 of EUR 5 this month. Your"), "{words}");
    w.frames();
    assert!(w.shown().contains("You reached your spend limit: EUR 5"), "on the workspace's row");
    assert_eq!(line(&mut w, "p1"), None);
    hear(&mut w.rt.state, What::Billing, &BILLING.replace("MAY", "false").replace("true}],", "false}],"));
    assert_eq!(line(&mut w, "p3"), Some(("Your spend limit: EUR 5 of EUR 5 this month.".into(), false)));
    // Read as the page opens, by nobody's asking.
    let asked = w.sent.try_iter().any(|c| format!("{c:?}").contains("Show([Billing])"));
    assert!(asked);
    let mut own = window(Page::Account, "p3", false);
    assert_eq!(line(&mut own, "p3"), None);
}

#[test]
fn what_the_browser_changed_is_read_when_the_window_is_back_in_front() {
    for page in [Page::Billing, Page::SignIn] {
        let mut w = window(page, "p1", true);
        w.rt.window_focus(true);
        w.frames();
        w.asked();
        w.rt.window_focus(false);
        w.frames();
        assert!(w.asked().is_empty(), "{page:?}: nothing to read behind another window");
        w.rt.window_focus(true);
        w.frames();
        assert!(matches!(w.asked()[..], [Ask::Show(_)]), "{page:?}: once");
    }
}
