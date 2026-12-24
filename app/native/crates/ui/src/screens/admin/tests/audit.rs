//! The audit log: what is on show and why it isn't, the filters and pages, the file, and what ran without asking.

use link::calls::admin::audit::{Filter, Ran, Rows};
use link::wire::Wire;

use super::*;

const OK: &str = r#","outcome":"ok""#;

fn event(n: u64, words: &str, more: &str) -> String {
    format!(
        r#"{{"n":{n},"at":"2025-11-03T09:30:05.000Z","kind":"bot.settings","actor":{{"kind":"person","name":"Alice Chen","personId":"p2"}},"summary":"{words}"{more}}}"#
    )
}

fn rows(events: &[String], more: bool) -> String {
    format!(r#"{{"events":[{}],"more":{more}}}"#, events.join(","))
}

fn ran(all: &[&str], more: &str) -> String {
    let one = |what: &&str| {
        format!(r#"{{"at":"2026-01-02T09:30:00.000Z","by":"yolo","what":"{what}","messageId":"m1"}}"#)
    };
    let log: Vec<_> = all.iter().map(one).collect();
    format!(r#"{{"log":[{}]{more}}}"#, log.join(","))
}

fn log() -> Window {
    let mut w = window(Page::Audit, "p1", true);
    let not = r#","outcome":"refused","bot":{"projectId":"shop","name":"Shop"}"#;
    let all = [event(12, "Set max agents to 4", OK), event(11, "Tried to merge", not)];
    hear(&mut w.rt.state, What::Audit, &rows(&all, true));
    w.frames();
    w
}

fn fails(w: &mut Window, code: &str) {
    let why = Trouble { code: code.into(), message: "The disk is full.".into(), ..Trouble::default() };
    heard(&mut w.rt.state, Heard::Audit(Err(why)));
    w.frames();
}

#[test]
fn a_page_of_the_log_says_when_who_what_and_where() {
    let mut w = log();
    let asked = w.asked();
    let first = asked.iter().position(|a| matches!(a, Ask::Audit(rows) if *rows == Rows::default()));
    let show = asked.iter().position(|a| matches!(a, Ask::Show(all) if all.contains(&What::Audit)));
    assert!(first.unwrap() < show.unwrap(), "read once, and of the newest");
    let words = w.shown();
    for has in ["Alice Chen", "Set max agents to 4", "3 Nov 2025", "refused", "Shop"] {
        assert!(words.contains(has), "{has}: {words}");
    }
    assert!(words.contains("Page 1") && w.off("audit.newer"));
    w.click("audit.older");
    let older = Rows { before: Some(11), ..Rows::default() };
    assert!(matches!(&w.asked()[..], [Ask::Audit(rows)] if *rows == older));
    assert!(w.off("audit.older") && w.shown().contains("Set max agents"), "they stay until the next are here");
    hear(&mut w.rt.state, What::Audit, &rows(&[event(3, "Made the bot", OK)], false));
    w.frames();
    assert!(w.shown().contains("Page 2") && w.off("audit.older"));
    w.click("audit.newer");
    assert!(matches!(&w.asked()[..], [Ask::Audit(rows)] if *rows == Rows::default()));
}

#[test]
fn the_filters_say_what_is_read_and_go_with_the_page() {
    let mut w = log();
    w.click("audit.older");
    w.click("audit.person");
    assert_eq!(w.menu()[..3], ["Everyone", "Alice Chen", "Bob Okafor"]);
    w.click("menu-1");
    w.click("audit.kind");
    assert!(w.menu().contains(&"Billing".to_owned()), "a kind only the cloud has");
    w.click("menu-1");
    w.click("audit.since");
    w.asked();
    w.click("menu-2");
    let asked = w.asked();
    let [Ask::Audit(Rows { of, before: None })] = &asked[..] else { panic!("{asked:?}") };
    assert_eq!((of.person.as_deref(), of.kind), (Some("p2"), Some("person")));
    let ago = crate::now() - of.since.unwrap();
    assert!((0..60_000).contains(&(ago - 7 * 86_400_000)), "{ago}");
    w.click("audit.since");
    w.click("menu-2");
    assert!(w.asked().is_empty(), "the same again asks for nothing");
    hear(&mut w.rt.state, What::Audit, &rows(&[], false));
    w.frames();
    assert!(w.shown().contains("Nothing matches these filters.") && w.off("audit.export"));
    // Away and back: everything again, not the few of the filter.
    settings::show(&mut w.rt.state, Page::General);
    w.frames();
    settings::show(&mut w.rt.state, Page::Audit);
    w.frames();
    assert!(w.asked().iter().any(|a| matches!(a, Ask::Audit(rows) if *rows == Rows::default())));
    let words = w.shown();
    assert!(!words.contains("Nothing") && words.contains("Everyone"), "{words}");
    let mut own = window(Page::Audit, "p1", false);
    hear(&mut own.rt.state, What::Audit, &rows(&[], false));
    own.frames();
    assert!(own.shown().contains("Nothing yet."));
    own.click("audit.kind");
    assert!(!own.menu().contains(&"Billing".to_owned()));
}

#[test]
fn a_log_that_cant_be_read_says_why() {
    let mut w = log();
    fails(&mut w, "internal");
    let words = w.shown();
    assert!(words.contains("The disk is full.") && words.contains("Set max agents to 4"), "{words}");
    w.click("audit.older");
    fails(&mut w, "internal");
    assert!(!w.shown().contains("Set max agents to 4"), "those aren't of the page asked for");
    let mut w = window(Page::Audit, "p1", false);
    assert!(w.off("audit.export"), "nothing read, nothing to export");
    fails(&mut w, "unknown_tool");
    assert!(w.shown().contains("doesn't keep an audit log yet") && !w.there("audit.export"));
}

#[test]
fn the_file_is_of_the_filters_and_its_end_is_told() {
    let mut w = log();
    w.click("audit.person");
    w.click("menu-1");
    let one = rows(&[event(12, "Set max agents to 4", OK)], false);
    hear(&mut w.rt.state, What::Audit, &one);
    w.frames();
    w.asked();
    w.click("audit.export");
    let asked = w.asked();
    let [Ask::Export { of, workspace, .. }] = &asked[..] else { panic!("{asked:?}") };
    let person = Filter { person: Some("p2".into()), ..Filter::default() };
    assert_eq!((of, &**workspace), (&person, "acme"));
    assert!(w.off("audit.export") && w.shown().contains("Exporting…"));
    heard(&mut w.rt.state, Heard::Exported(Ok("/made/up/fleetd-audit-acme.csv".into())));
    w.frames();
    assert!(!w.off("audit.export"));
    assert!(w.shown().contains("Saved fleetd-audit-acme.csv to Downloads"));
    heard(&mut w.rt.state, Heard::Exported(Err(Trouble { message: "No room.".into(), ..Trouble::default() })));
    w.frames();
    let words = w.shown();
    assert!(words.contains("Export didn’t finish") && words.contains("No room."), "{words}");
}

#[test]
fn what_ran_without_asking_folds_goes_back_and_leads_to_the_chat() {
    let mut w = log();
    let shop = BotId { machine: "devbox".into(), project: "shop".into() };
    assert!(w.asked().iter().any(|a| matches!(a, Ask::Bot(Some(id)) if *id == shop)));
    let few = ["Open a", "Open a", "Open a", "Send b", "Send c", "Send d", "Send e", "Send f"];
    hear(&mut w.rt.state, What::Ran, &ran(&few, r#","older":8,"total":9"#));
    w.frames();
    let words = w.shown();
    assert!(words.contains("3 times") && words.contains("Set to never ask"), "{words}");
    assert!(words.contains("Send e") && !words.contains("Send f"), "five, and the rest behind Show all");
    assert!(words.contains("Show all 9"));
    w.click("audit.ran.all");
    assert!(w.shown().contains("Send f"));
    let mut asked = w.asked();
    if asked.is_empty() {
        w.click("audit.ran.older");
        asked = w.asked();
    }
    assert!(matches!(asked[..], [Ask::Older(8)]), "{asked:?}");
    heard(&mut w.rt.state, Heard::Older(Err(Trouble { message: "Too slow.".into(), ..Trouble::default() })));
    w.frames();
    assert!(w.shown().contains("Too slow.") && w.asked().is_empty(), "it isn't tried again by itself");
    w.click("audit.ran.older");
    let more = Json::parse_str(&ran(&["Send g"], "")).and_then(Ran::wire);
    heard(&mut w.rt.state, Heard::Older(Ok(more.unwrap())));
    w.frames();
    assert!(w.shown().contains("Send g") && !w.there("audit.ran.older"));
    w.click("audit.ran.all");
    assert!(!w.shown().contains("Send g"));
    let show = w.rt.elements().into_iter().find_map(|e| e.key.filter(|k| k.ends_with("Open a.show")));
    w.click(&show.unwrap());
    assert!(!w.rt.state.screens.settings.open);
    assert_eq!(w.rt.state.open.as_ref(), Some(&shop));
}

#[test]
fn another_bot_is_picked_for_what_ran_and_the_filter_brings_its_own() {
    let mut w = log();
    let bot = |project: &str, title: &str| Bot {
        id: BotId { machine: "devbox".into(), project: project.into() },
        title: title.into(),
        ..Bot::default()
    };
    w.rt.state.apply(Event::Bots(vec![bot("shop", "Shop"), bot("docs", "Docs")]));
    w.frames();
    let of = |w: &mut Window| {
        let asked = w.asked().into_iter();
        asked.filter_map(|a| match a {
            Ask::Bot(Some(id)) => Some(id.project),
            _ => None,
        })
        .collect::<Vec<_>>()
    };
    assert_eq!(of(&mut w), ["shop", "docs"], "the first by name");
    hear(&mut w.rt.state, What::Ran, &ran(&["Send z"], ""));
    w.click("audit.bot");
    assert_eq!(w.menu(), ["Every bot", "Docs", "Shop"]);
    w.click("menu-2");
    assert_eq!(of(&mut w), ["shop"]);
    let words = w.shown();
    assert!(!words.contains("Send z"), "another bot's aren't its own: {words}");
    w.click("audit.ran.bot");
    w.click("menu-0");
    assert_eq!(of(&mut w), ["docs"], "the one picked here goes first");
    w.rt.state.apply(Event::Bots(Vec::new()));
    w.frames();
    assert!(!w.shown().contains("Ran without asking") && w.there("audit.12"));
}
