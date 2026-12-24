//! Which way browsers go out, and the dev servers shared as links.

use link::model::Machine;

use super::*;

const NET: &str = r#"{"mode":"off","hubBoxKey":"k","machines":[
{"machineId":"mac","name":"Studio","online":true},{"machineId":"old","name":"Attic","online":false}]}"#;
const SHARES: &str = r#"{"enabled":true,"previewUrl":"https://preview.example.com","links":[
{"name":"k7","machineId":"hosted","port":5173,"label":"Checkout","createdBy":{"kind":"agent","name":"x"},"expiresAt":"2099-01-01T00:00:00.000Z"},
{"name":"p2","machineId":"mac","port":3000,"createdBy":{"kind":"person","name":"Alice Chen"},"expiresAt":"2099-01-01T00:00:00.000Z"}]}"#;

fn browser(me: &str, json: &str) -> Window {
    let mut w = window(Page::Browser, me, true);
    hear(&mut w.rt.state, What::Browser, json);
    w.frames();
    w
}

#[test]
fn browsers_go_out_through_a_computer_once_it_is_saved() {
    let mut w = browser("p2", NET);
    assert!(!w.shown().contains("Address sites see"), "at rest it is one row");
    w.click("browser.way");
    assert_eq!(w.menu(), ["Off", "Through one of your computers", "Your own proxy"]);
    w.click("menu-1");
    assert_eq!(w.acts(), [], "not before the computer is chosen and saved");
    w.click("browser.machine");
    assert_eq!(w.menu(), ["Studio", "Attic (offline)"]);
    w.click("menu-0");
    w.click("browser.save");
    let act = Act::Route(Some("mac".into()));
    assert_eq!(w.acts(), std::slice::from_ref(&act));
    assert!(w.off("browser.save") && w.off("browser.way"));
    w.done(act.clone(), Some("Studio just went offline."));
    assert!(w.shown().contains("Studio just went offline.") && w.there("browser.save"));
    w.click("browser.save");
    w.done(act, None);
    assert!(!w.there("browser.save"));
    let words = w.shown();
    assert!(words.contains("Browser traffic goes through Studio."), "{words}");
    // Off is saved as it is picked, and what is kept shows again when it can't be.
    w.acts();
    w.click("browser.way");
    w.click("menu-0");
    assert_eq!(w.acts(), [Act::Route(None)]);
    w.done(Act::Route(None), Some("The workspace is busy."));
    assert!(w.there("browser.machine") && w.shown().contains("The workspace is busy."));
}

#[test]
fn a_pasted_proxy_goes_out_once_and_is_nowhere_after() {
    let mut w = browser("p1", NET);
    w.click("browser.way");
    w.click("menu-2");
    w.click("browser.proxy");
    w.types("http://ada:hush@proxy.example.com:80");
    let words = w.shown();
    assert!(words.contains("only on port 443") && w.off("browser.proxy.save"));
    assert!(!words.contains("hush"), "it is hidden as it is typed");
    w.click("browser.proxy.eye");
    assert!(w.shown().contains("Hide the proxy URL"));
    w.click("browser.proxy.eye");
    assert!(w.shown().contains("Show the proxy URL"));
    w.click("browser.proxy");
    w.asked();
    w.press(Key::Enter);
    assert!(w.asked().is_empty());
    w.types("80");
    w.press(Key::Enter);
    let asked = w.asked();
    let [Ask::Proxy { key, .. }] = &asked[..] else { panic!("{asked:?}") };
    assert_eq!(key, "k");
    assert!(!format!("{asked:?}").contains("hush"));
    w.press(Key::Enter);
    assert!(w.asked().is_empty(), "once is enough");
    w.done(Act::Proxy, Some("The proxy refused the password."));
    assert!(w.shown().contains("The proxy refused the password."));
    assert!(!w.off("browser.proxy.save"), "what was pasted is still there to send again");
    w.click("browser.proxy.save");
    w.done(Act::Proxy, None);
    let on = r#""mode":"proxy","proxy":{"scheme":"http","host":"proxy.example.com","port":8080}"#;
    hear(&mut w.rt.state, What::Browser, &NET.replace(r#""mode":"off""#, on));
    w.frames();
    assert!(w.off("browser.proxy.save"), "the field is empty again");
    assert!(w.shown().contains("Using http://proxy.example.com:8080."));
}

#[test]
fn a_pasted_proxy_is_wiped_when_the_page_is_left() {
    let mut w = browser("p1", NET);
    w.click("browser.way");
    w.click("menu-2");
    w.click("browser.proxy");
    w.types("http://ada:hush@proxy.example.com:8080");
    settings::show(&mut w.rt.state, Page::People);
    w.frames();
    settings::show(&mut w.rt.state, Page::Browser);
    w.frames();
    assert!(!w.there("browser.proxy"));
}

#[test]
fn why_no_browser_gets_out_is_said_and_no_computer_leads_to_machines() {
    let with = |more: &str| NET.replace(r#""mode":"off""#, more);
    let mut w = browser("p1", &with(r#""mode":"machine","machineId":"gone","machineName":"Den","machineOnline":false,"problem":"Den is offline.""#));
    assert!(w.shown().contains("Den is offline.") && w.shown().contains("Den"));
    hear(&mut w.rt.state, What::Browser, r#"{"mode":"off","hubBoxKey":"k","machines":[]}"#);
    w.frames();
    w.click("browser.way");
    w.click("menu-1");
    w.click("browser.machines");
    assert_eq!(w.rt.state.screens.settings.page, Page::Machines);
    let none = window(Page::Browser, "p1", false);
    assert_ne!(none.rt.state.screens.settings.page, Page::Browser, "none on one's own");
}

fn shares(cloud: bool, json: &str) -> Window {
    let mut w = window(Page::Share, "p2", cloud);
    let mac = Machine { id: "mac".into(), name: "Studio".into(), ..Machine::default() };
    w.rt.state.apply(Event::Machines(vec![mac]));
    hear(&mut w.rt.state, What::Shares, json);
    w.frames();
    w
}

#[test]
fn a_shared_link_is_opened_renewed_and_stopped() {
    let mut w = shares(true, SHARES);
    assert!(!w.there("share.address"), "the cloud has its own");
    assert!(!w.there("share.k7") && w.shown().contains("2 open"));
    w.click("share.links");
    let words = w.shown();
    for said in ["Checkout", "port 5173 on fleetd's computers", "Port 3000", "on Studio", "Made by Alice Chen", "Renew to keep it longer"] {
        assert!(words.contains(said), "no {said}");
    }
    w.click("share.open.k7");
    assert_eq!(w.acts(), [Act::Open("k7".into())]);
    heard(&mut w.rt.state, Heard::Stopped { again: true });
    w.done(Act::Open("k7".into()), None);
    assert!(w.shown().contains("Restart it from its card in the chat."));
    w.click("share.renew.k7");
    assert_eq!(w.acts(), [Act::Renew("k7".into())]);
    w.done(Act::Renew("k7".into()), Some("It has ended."));
    assert!(w.shown().contains("The link wasn’t renewed: It has ended."));
    w.click("share.stop.p2");
    w.done(Act::Stop("p2".into()), None);
    assert!(!w.there("share.p2"), "at once, not after the next read");
}

#[test]
fn a_port_is_shared_by_hand() {
    let mut w = shares(true, SHARES);
    w.click("share.links");
    assert!(w.off("share.go"));
    w.click("share.port");
    w.types("5a1x73999");
    assert_eq!(w.rt.state.screens.admin.share.port_typed(), "51739");
    w.click("share.go");
    let act = Act::SharePort { machine: "mac".into(), port: 51739 };
    assert_eq!(w.acts(), std::slice::from_ref(&act));
    w.done(act, None);
    assert!(w.off("share.go"), "ready for the next");
    w.click("share.on");
    assert_eq!(w.acts(), [Act::Sharing(false)]);
    w.done(Act::Sharing(false), None);
    assert!(!w.there("share.go"));
}

#[test]
fn on_a_workspace_of_ones_own_links_need_an_address_first() {
    let mut w = shares(false, r#"{"enabled":true,"links":[]}"#);
    assert!(w.shown().contains("None yet. Set one before anyone can make links."));
    w.click("share.links");
    assert!(!w.there("share.go") && w.shown().contains("No open links."));
    assert!(w.off("share.address.save"));
    w.click("share.address");
    w.types(" https://preview.example.com ");
    w.press(Key::Enter);
    let act = Act::ShareAt("https://preview.example.com".into());
    assert_eq!(w.acts(), std::slice::from_ref(&act));
    w.done(act, None);
    assert!(w.off("share.address.save") && w.there("share.go"));
}
