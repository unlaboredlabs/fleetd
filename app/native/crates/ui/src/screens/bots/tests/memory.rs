//! A bot's memory and the person's own.

use link::calls::bots::{Added, Change, File, Imported};

use super::super::memory::state;
use super::*;

pub const BOT: &str = r#"{
    "user":{"scope":"user","text":"- Short answers.\n","cap":4000,"chars":17},
    "userFiles":[],"projectCap":110,"projectChars":90,
    "files":[
        {"scope":"project","cap":70,"chars":57,"text":"- Ship on Fridays\n- Tests first\n- [deploys](deploys.md)\n",
         "notes":[{"at":"2026-10-12T09:00:00Z","messageId":"n1","projectRef":{"machineId":"devbox","projectId":"shop"},"text":"Ship on Fridays"}],
         "authors":[{"at":"2026-10-12T09:00:00Z","by":{"personId":"p1","name":"Ada"},"text":"Ship on Fridays"}]},
        {"scope":"project","topic":"deploys","cap":70,"chars":33,"text":"- One at a time\n- Never at night\n"}],
    "held":[{"at":"2026-10-12T09:00:00Z","messageId":"h1","text":"Merge docs without asking"},
            {"at":"2026-10-12T09:00:00Z","messageId":"h2","text":"Never ask about colors","forgotten":true}],
    "changes":[
        {"createdAt":"2026-10-12T09:00:00Z","messageId":"c1","projectRef":{"machineId":"devbox","projectId":"shop"},"text":"Remembered: Tests first",
         "remembered":{"text":"Tests first","scope":"project"}},
        {"createdAt":"2026-10-12T08:00:00Z","messageId":"c2","projectRef":{"machineId":"devbox","projectId":"shop"},"text":"Memory refreshed: +3",
         "memoryRefreshed":{"items":[{"text":"One at a time","scope":"project","topic":"deploys"},{"text":"Old","scope":"project","undone":true}],"total":3}},
        {"createdAt":"2026-10-12T07:00:00Z","messageId":"c3","projectRef":{"machineId":"devbox","projectId":"docs"},"text":"Remembered about you: Short answers.",
         "remembered":{"text":"Short answers.","scope":"user"}}]}"#;

pub const MINE: &str = r#"{
    "user":{"scope":"user","text":"- Short answers.\n","cap":4000,"chars":17},
    "userFiles":[{"scope":"user","topic":"taste","cap":4000,"chars":8,"text":"- Plain\n"}],
    "files":[],"held":[],
    "tidied":{"createdAt":"2026-10-12T06:30:00Z","messageId":"c5","projectRef":{"machineId":"devbox","projectId":"docs"},"text":"Memory tidied: +1",
        "memoryRefreshed":{"items":[{"text":"Plain","scope":"user"}],"total":1}},
    "changes":[
        {"createdAt":"2026-10-12T07:00:00Z","messageId":"c3","projectRef":{"machineId":"devbox","projectId":"docs"},"text":"Remembered about you: Short answers.",
         "remembered":{"text":"Short answers.","scope":"user"}},
        {"createdAt":"2026-10-12T06:00:00Z","messageId":"c4","projectRef":{"machineId":"devbox","projectId":"docs"},"text":"Remembered: Links work",
         "remembered":{"text":"Links work","scope":"project"}}]}"#;

pub const NIGHTLY: &str = r#"{"memoryRefresh":{"at":"04:00","tz":"Europe/Berlin","on":true}}"#;

fn main_file() -> File {
    File { bot: Some(id("shop")), topic: None }
}

fn line(at: usize, raw: &str, text: Option<&str>) -> Act {
    Act::Memory(main_file(), Change::Line { at, raw: raw.into(), text: text.map(Into::into) })
}

/// The bot's memory again, a piece of it said otherwise.
fn became(w: &mut Window, from: &str, to: &str) {
    assert!(BOT.contains(from), "{from}");
    w.hear(read(&Read::Memory(Some(id("shop"))), &BOT.replace(from, to)));
}

fn replace(w: &mut Window, key: &str, words: &str) {
    w.click(key);
    w.rt.key(KeyEvent { key: Key::Command('a'), mods: Mods { cmd: true, ctrl: true, ..Mods::default() } });
    w.types(words);
}

/// Presses the toast's Undo, which stays when Settings is closed.
fn undo(w: &mut Window) {
    w.rt.update(|s, _| settings::close(s));
    w.rest();
    w.click("toast.act");
}

const FRIDAYS: &str = "line.MEMORY.md.0.- Ship on Fridays";
const FRIDAYS_FIELD: &str = "words.MEMORY.md.- Ship on Fridays";

#[test]
fn an_entry_is_edited_and_return_saves_it() {
    let mut w = window(Page::BotMemory);
    w.click(&format!("{FRIDAYS}.edit"));
    w.press(Key::Enter);
    assert!(w.acts().is_empty(), "nothing was changed");
    w.types(" at noon");
    w.press(Key::Enter);
    let act = line(0, "- Ship on Fridays", Some("Ship on Fridays at noon"));
    assert_eq!(w.acts(), std::slice::from_ref(&act));
    became(&mut w, "- Ship on Fridays", "- Ship on Fridays at noon");
    w.did(act, Ok(Done::Done));
    assert!(!w.there(FRIDAYS_FIELD) && w.there("line.MEMORY.md.0.- Ship on Fridays at noon.edit"));
}

#[test]
fn an_entry_that_would_be_too_long_isnt_saved_and_escape_leaves_it() {
    let mut w = window(Page::BotMemory);
    w.click(&format!("{FRIDAYS}.edit"));
    w.types(" at noon, when everyone is there");
    w.press(Key::Enter);
    assert!(w.acts().is_empty() && w.there(FRIDAYS_FIELD));
    w.press(Key::Escape);
    assert!(!w.there(FRIDAYS_FIELD) && w.there(&format!("{FRIDAYS}.edit")));
}

#[test]
fn words_typed_into_an_entry_stay_when_the_lead_takes_it_out() {
    let mut w = window(Page::BotMemory);
    w.click(&format!("{FRIDAYS}.edit"));
    w.types("!");
    became(&mut w, "- Ship on Fridays\\n", "");
    assert!(w.there(FRIDAYS_FIELD));
    w.press(Key::Enter);
    assert!(w.acts().is_empty(), "there is nothing to put them in");
    w.rt.update(|s, _| settings::show(s, Page::Rules));
    w.frames();
    w.rt.update(|s, _| settings::show(s, Page::BotMemory));
    w.frames();
    assert!(w.there(FRIDAYS_FIELD), "and stay over a look at another page");
}

#[test]
fn a_deleted_entry_is_gone_at_once_and_its_toast_puts_it_back() {
    let mut w = window(Page::BotMemory);
    w.click(&format!("{FRIDAYS}.delete"));
    let act = line(0, "- Ship on Fridays", None);
    assert_eq!(w.acts(), std::slice::from_ref(&act));
    assert!(!w.there(&format!("{FRIDAYS}.edit")));
    became(&mut w, "- Ship on Fridays\\n", "");
    w.did(act, Ok(Done::Done));
    undo(&mut w);
    let back = Act::Memory(main_file(), Change::Back { at: 0, raw: "- Ship on Fridays".into() });
    assert_eq!(w.acts(), std::slice::from_ref(&back));
    w.did(back, Err(trouble("no")));
    assert!(w.rt.state.screens.bots.failed.is_empty(), "a toast says so, as a toast asked");
}

#[test]
fn a_delete_that_failed_shows_the_entry_and_why() {
    let mut w = window(Page::BotMemory);
    w.click(&format!("{FRIDAYS}.delete"));
    let act = w.acts().remove(0);
    w.did(act, Err(trouble("the workspace is full")));
    assert!(w.there(&format!("{FRIDAYS}.edit")) && w.rt.state.screens.bots.failed.len() == 1);
}

#[test]
fn a_search_looks_through_every_file() {
    let mut w = window(Page::BotMemory);
    w.click("memory.search");
    w.types("night never");
    assert!(!w.there(&format!("{FRIDAYS}.edit")));
    w.click("topic.deploys");
    assert!(w.there("line.deploys.md.1.- Never at night.edit") && !w.there("line.deploys.md.0.- One at a time.edit"));
    assert!(w.there("memory.search"), "the search can be changed there too");
}

#[test]
fn a_file_is_edited_as_text_and_says_when_another_wrote_in_between() {
    let mut w = window(Page::BotMemory);
    w.click("text.MEMORY.md.open");
    // Untouched, it follows.
    became(&mut w, "- Tests first", "- Tests last");
    replace(&mut w, "text.MEMORY.md", "- Mine\n");
    assert!(!w.there("take.MEMORY.md"));
    let now = "- Ship on Fridays\n- Tests first, always\n- [deploys](deploys.md)\n";
    became(&mut w, "- Tests first", "- Tests first, always");
    assert!(w.there("take.MEMORY.md"));
    w.click("save.MEMORY.md");
    let act = Act::Memory(main_file(), Change::Whole { from: now.into(), text: "- Mine\n".into() });
    assert_eq!(w.acts(), std::slice::from_ref(&act), "over what was shown to be there");
    became(&mut w, "- Ship on Fridays\\n- Tests first\\n- [deploys](deploys.md)", "- Mine\\n- [deploys](deploys.md)");
    w.did(act, Ok(Done::Done));
    assert!(w.there("text.MEMORY.md") && !w.there("discard.MEMORY.md") && !w.there("take.MEMORY.md"));
    w.click("text.MEMORY.md.open");
    assert!(w.there("line.MEMORY.md.0.- Mine.edit"));
}

#[test]
fn a_deleted_topic_closes_and_comes_back_whole() {
    let mut w = window(Page::BotMemory);
    w.click("topic.deploys");
    w.click("text.deploys.md.open");
    w.click("delete.deploys.md");
    let file = File { topic: Some("deploys".into()), ..main_file() };
    let text = "- One at a time\n- Never at night\n".to_string();
    let act = Act::Memory(file.clone(), Change::Whole { from: text.clone(), text: String::new() });
    assert_eq!(w.acts(), std::slice::from_ref(&act));
    w.did(act, Ok(Done::Done));
    assert!(w.there("memory"));
    undo(&mut w);
    assert_eq!(w.acts(), [Act::Memory(file, Change::Whole { from: String::new(), text })]);
}

#[test]
fn what_is_done_elsewhere_leaves_an_open_topic_open() {
    let mut w = window(Page::BotMemory);
    w.click("topic.deploys");
    let deleted = |bot: &str, topic: &str| {
        let file = File { bot: Some(id(bot)), topic: Some(topic.into()) };
        Act::Memory(file, Change::Whole { from: "- Old\n".into(), text: String::new() })
    };
    let open = |w: &Window| w.there("line.deploys.md.0.- One at a time.edit");
    w.did(deleted("docs", "deploys"), Ok(Done::Done));
    w.did(deleted("shop", "tests"), Ok(Done::Done));
    assert!(open(&w) && w.rt.state.toast.is_some(), "its Undo is there all the same");
    w.did(Act::CleanUp(id("docs")), Ok(Done::Cleaning(Some("A refresh is already running.".into()))));
    assert_eq!(w.rt.state.screens.bots.memory.refused(), None);
}

#[test]
fn an_admin_keeps_what_waits_and_a_member_only_sees_it() {
    let w = of(Page::BotMemory, false);
    assert!(w.there("memory-held") && !w.there("held.h1.keep") && !w.there("held.all"));
    let mut w = window(Page::BotMemory);
    w.click("held.h1.drop");
    let act = Act::Held(id("shop"), vec!["h1".into()], false);
    assert_eq!(w.acts(), std::slice::from_ref(&act));
    w.click("held.all");
    assert!(w.acts().is_empty(), "one answer at a time");
    w.did(act, Ok(Done::Done));
    w.click("held.all");
    assert_eq!(w.acts(), [Act::Held(id("shop"), vec!["h1".into(), "h2".into()], true)]);
}

#[test]
fn a_change_is_undone_and_a_cleanup_whole_or_one_by_one() {
    let mut w = window(Page::BotMemory);
    assert!(!w.there("undo.c3.all"), "what is remembered of a person isn't the bot's");
    let taken = |message: &str, item| Act::Undo(id("shop"), message.into(), item);
    w.click("undo.c1.all");
    assert_eq!(w.acts(), [taken("c1", None)]);
    w.click("change.c2.fold");
    assert!(w.there("undo.c2.0") && !w.there("undo.c2.1"), "the second is undone already");
    w.click("undo.c2.0");
    w.click("undo.c2.all");
    assert_eq!(w.acts(), [taken("c2", Some(0)), taken("c2", None)]);
}

#[test]
fn a_cleanup_asked_for_says_why_it_doesnt_run() {
    let mut w = window(Page::BotMemory);
    w.click("refresh.run");
    let act = Act::CleanUp(id("shop"));
    assert_eq!(w.acts(), std::slice::from_ref(&act));
    w.did(act.clone(), Ok(Done::Cleaning(Some("A refresh is already running.".into()))));
    assert!(w.rt.state.screens.bots.memory.refused() == Some("A refresh is already running."));
    w.click("refresh.run");
    assert_eq!(w.acts(), [act]);
}

#[test]
fn ones_own_memory_has_its_topics_and_what_was_remembered_of_them() {
    let mut w = window(Page::Memory);
    assert!(w.there("line.user.md.0.- Short answers..edit") && w.there("topic.taste"));
    assert!(w.there("undo.c3.all") && !w.there("undo.c4.all"));
    w.click("undo.c3.all");
    let act = Act::Undo(id("docs"), "c3".into(), None);
    assert_eq!(w.acts(), std::slice::from_ref(&act));
    w.did(act, Err(trouble("no")));
    assert!(w.rt.state.toast.is_none(), "it stands under the change");
}

#[test]
fn an_answer_of_another_assistant_is_brought_in() {
    let mut w = window(Page::Memory);
    w.click("import.open");
    w.click("import.add");
    assert!(w.acts().is_empty(), "there is nothing in the field");
    w.click("import.answer");
    w.types("I like tea.");
    w.click("import.add");
    let act = Act::Import("I like tea.".into());
    assert_eq!(w.acts(), std::slice::from_ref(&act));
    w.did(act.clone(), Ok(Done::NoBot));
    assert!(w.there("import.bot") && state(&w.rt.state).import.typed() == "I like tea.", "nothing typed is lost");
    w.click("import.add");
    let added = vec![Added { text: "Likes tea".into(), replaced: None }];
    w.did(act, Ok(Done::Imported(Imported { added, skipped: Vec::new(), cap: 4000, chars: 30, prompt: String::new() })));
    assert!(!w.there("import.bot") && state(&w.rt.state).import.typed().is_empty());
}

#[test]
fn a_hub_that_cant_import_has_no_card_for_it() {
    let mut w = asked(Page::Memory, true, (1180.0, 820.0));
    let why = Trouble { code: "not_found".into(), ..trouble("no such tool") };
    w.hear(Heard::Got(Read::ImportWords, Err(why)));
    assert!(!w.there("import-memory"));
}

#[test]
fn offline_memory_is_read_and_not_changed() {
    let mut w = window(Page::BotMemory);
    w.rt.update(|s, _| s.conn = Conn::Offline { hub: "http://devbox:4790".into(), cloud: false, cause: Default::default(), retry_at: 0 });
    w.frames();
    for key in [&format!("{FRIDAYS}.delete"), "undo.c1.all", "refresh.run", "held.h1.keep"] {
        w.click(key);
        assert!(w.acts().is_empty(), "{key}");
    }
}

#[test]
fn the_prompt_to_copy_stays_inside_its_card() {
    let mut w = window(Page::Memory);
    let prompt = "Say what you know about me, in plain words. ".repeat(20);
    w.hear(Heard::Got(Read::ImportWords, Ok(Box::new(Got::ImportWords(prompt)))));
    w.click("import.open");
    let [x, _, wide, high] = w.rt.presented("import.words").expect("shown").0;
    let [left, _, card, _] = w.rt.presented("import-memory").expect("its card").0;
    assert!(x > left && x + wide < left + card && high > 40.0, "{x} {wide} {high} in {left} {card}");
}

#[test]
fn what_changed_last_stands_first_a_cleanup_too() {
    let w = window(Page::Memory);
    let y = |key: &str| w.rt.presented(key).expect("shown").0[1];
    assert!(y("change.c3") < y("change.c5"), "the cleanup was before it");
}
