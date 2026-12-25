//! fleetd's own prompts, a bot's and every bot's.

use link::calls::bots::{Saved, Warning, Words};

use super::super::prompts as pages;
use super::*;

pub const LIST: &str = r#"{"prompts":[
    {"id":"lead.start","title":"Lead","group":"lead","sentWhen":"per chat","scope":"project","stale":false,"overrideRef":"o1"},
    {"id":"lead.voice","title":"Voice","group":"lead","sentWhen":"per chat","scope":"default","stale":false},
    {"id":"task.brief.write","title":"Task","group":"tasks","sentWhen":"per task","scope":"global","stale":false}],
    "orphans":[{"id":"wake.done","title":"Wake: task finished","text":"Say it is done.","why":"a fact now","scope":"project",
        "projectRef":{"machineId":"devbox","projectId":"shop"},"suggestedTarget":"lead.voice"}]}"#;

/// The bot's own words for its lead.
pub const LEAD: &str = r#"{"prompts":[],"orphans":[],"prompt":{"id":"lead.start","title":"Lead","group":"lead","sentWhen":"per chat",
    "scope":"project","perProject":true,"default":{"ref":"b1","text":"Lead the work."},"effective":{"ref":"o1","text":"Lead it well."},
    "project":{"ref":"o1","text":"Lead it well.","base":"b1"},
    "placeholders":[{"name":"bot","description":"The bot's name.","required":true}],"safetyRules":[],"warnings":[]}}"#;

/// The same after fleetd changed its own.
const STALE: &str = r#"{"prompts":[],"orphans":[],"prompt":{"id":"lead.start","title":"Lead","group":"lead","sentWhen":"per chat",
    "scope":"project","perProject":true,"default":{"ref":"b2","text":"Lead all the work."},"effective":{"ref":"o1","text":"Lead it well."},
    "project":{"ref":"o1","text":"Lead it well.","base":"b1"},"placeholders":[],"safetyRules":[],"warnings":[],
    "stale":{"scope":"project","base":{"ref":"b1","text":"Lead the work."},"current":{"ref":"b2","text":"Lead all the work."},
        "yours":{"ref":"o1","text":"Lead it well."},"merged":"Lead all of it well.","conflicts":false}}}"#;

/// One text for the whole workspace, edited there.
pub const TASK: &str = r#"{"prompts":[],"orphans":[],"prompt":{"id":"task.brief.write","title":"Task","group":"tasks","sentWhen":"per task",
    "scope":"global","perProject":false,"default":{"ref":"t1","text":"Do it."},"effective":{"ref":"g1","text":"Do it now."},
    "global":{"ref":"g1","text":"Do it now.","base":"t1"},"placeholders":[],"safetyRules":[],"warnings":[]}}"#;

fn lead() -> Read {
    Read::Prompt(Some(id("shop")), "lead.start".into())
}

fn words(text: Option<&str>, base: Option<&str>, check: bool) -> Act {
    let own = |it: &str| it.to_string();
    Act::Prompt(Words { bot: Some(id("shop")), id: "lead.start".into(), text: text.map(own), base: base.map(own), check })
}

fn saved(warnings: Vec<Warning>) -> Result<Done, Trouble> {
    Ok(Done::Prompt(Saved { id: "o2".into(), warnings }))
}

/// The page of the bot's lead prompt, answered.
fn editor() -> Window {
    let mut w = window(Page::Prompts);
    w.click("prompt.lead.start");
    w.answer();
    assert!(w.there("prompt.text"));
    w
}

/// What the field holds.
fn typed(w: &Window) -> String {
    pages::typed(&w.rt.state).unwrap_or_default()
}

fn became(w: &mut Window, from: &str, to: &str) {
    assert!(LEAD.contains(from), "{from}");
    w.hear(read(&lead(), &LEAD.replace(from, to)));
}

fn write(w: &mut Window, words: &str) {
    w.click("prompt.text");
    w.rt.key(KeyEvent { key: Key::Command('a'), mods: Mods { cmd: true, ctrl: true, ..Mods::default() } });
    w.types(words);
}

#[test]
fn the_edited_stand_first_and_a_kind_opens_on_its_prompts() {
    let mut w = window(Page::Prompts);
    assert!(w.there("prompt.lead.start") && w.there("prompt.wake.done"), "a bot's own edits");
    assert!(!w.there("prompt.lead.voice") && !w.there("prompt.task.brief.write"));
    w.click("prompts.The lead");
    assert!(w.there("prompt.lead.voice"));
    w.click("prompt.lead.voice");
    w.rt.update(|s, _| pages::leave_one(s));
    w.frames();
    assert!(w.there("prompt.lead.voice"), "what was out is so after a look at a prompt");
}

#[test]
fn a_text_is_checked_when_typing_pauses_and_saved_against_what_it_was_written_on() {
    let mut w = editor();
    assert!(!w.there("prompt.save") && w.there("prompt.reset"));
    w.rest();
    assert!(w.acts().is_empty(), "nothing was typed");
    write(&mut w, "Lead it better.");
    w.rest();
    let check = words(Some("Lead it better."), None, true);
    assert_eq!(w.acts(), std::slice::from_ref(&check));
    let warning = Warning { code: "x".into(), message: "Too short.".into(), placeholder: None, rule: None, enforced: None };
    w.did(check, saved(vec![warning]));
    assert_eq!(pages::warned(&w.rt.state), 1);
    w.rest();
    assert!(w.acts().is_empty(), "the same text isn't asked about twice");
    w.click("prompt.save");
    let save = words(Some("Lead it better."), Some("b1"), false);
    assert_eq!(w.acts(), std::slice::from_ref(&save));
    became(&mut w, r#"{"ref":"o1","text":"Lead it well."}"#, r#"{"ref":"o2","text":"Lead it better."}"#);
    w.did(save, saved(Vec::new()));
    assert_eq!(typed(&w), "Lead it better.");
    assert!(!w.there("prompt.save"), "it is saved");
}

#[test]
fn a_check_that_fails_says_nothing() {
    let mut w = editor();
    write(&mut w, "Other.");
    w.rest();
    let check = w.acts().remove(0);
    w.did(check, Err(trouble("no dry run here")));
    let s = &w.rt.state;
    assert!(s.toast.is_none() && s.screens.bots.failed.is_empty());
}

#[test]
fn an_empty_text_is_neither_checked_nor_saved() {
    let mut w = editor();
    write(&mut w, " ");
    w.rest();
    w.click("prompt.save");
    assert!(w.acts().is_empty());
    let says = |w: &Window| w.rt.elements().iter().any(|e| e.text.as_deref() == Some("An empty prompt can't be saved."));
    assert!(says(&w));
    w.click("prompt.discard");
    assert!(typed(&w) == "Lead it well." && !says(&w));
}

#[test]
fn words_typed_while_it_saves_stay_on_top_of_what_was_saved() {
    let mut w = editor();
    write(&mut w, "One.");
    w.click("prompt.save");
    let save = w.acts().into_iter().find(|act| matches!(act, Act::Prompt(it) if !it.check)).expect("a save");
    w.click("prompt.text");
    w.press(Key::End);
    w.types(" Two.");
    became(&mut w, r#"{"ref":"o1","text":"Lead it well."}"#, r#"{"ref":"o2","text":"One."}"#);
    w.did(save, saved(Vec::new()));
    assert_eq!(typed(&w), "One. Two.");
    w.click("prompt.discard");
    assert_eq!(typed(&w), "One.");
}

#[test]
fn what_isnt_saved_stays_when_another_changes_it_and_when_the_page_closes() {
    let mut w = editor();
    write(&mut w, "Mine.");
    became(&mut w, r#"{"ref":"o1","text":"Lead it well."}"#, r#"{"ref":"o3","text":"Theirs."}"#);
    assert_eq!(typed(&w), "Mine.");
    w.rt.update(|s, _| settings::show(s, Page::Rules));
    w.frames();
    w.rt.update(|s, _| settings::show(s, Page::Prompts));
    w.frames();
    w.click("prompt.lead.start");
    assert_eq!(typed(&w), "Mine.");
    w.click("prompt.discard");
    assert_eq!(typed(&w), "Theirs.", "what the hub has by now");
    became(&mut w, r#"{"ref":"o1","text":"Lead it well."}"#, r#"{"ref":"o4","text":"Newer."}"#);
    assert_eq!(typed(&w), "Newer.");
}

/// Else the workspace takes the new built-in text for read, and it is lost unsaid.
#[test]
fn words_typed_before_fleetd_changed_its_text_are_saved_against_the_old_one_and_come_back_with_both() {
    let mut w = editor();
    write(&mut w, "Lead it very well.");
    w.hear(read(&lead(), STALE));
    assert_eq!(typed(&w), "Lead it very well.");
    w.click("prompt.save");
    let save = words(Some("Lead it very well."), Some("b1"), false);
    assert!(w.acts().contains(&save));
    let both = STALE.replace("Lead it well.", "Lead it very well.").replace("Lead all of it well.", "Lead all of it very well.");
    w.hear(read(&lead(), &both));
    w.did(save, saved(Vec::new()));
    assert!(w.there("prompt.theirs"), "it is still to be merged");
    assert_eq!(typed(&w), "Lead all of it very well.");
    w.click("prompt.save");
    assert!(w.acts().contains(&words(Some("Lead all of it very well."), Some("b2"), false)));
}

#[test]
fn an_edit_fleetd_overtook_shows_both_changes_and_takes_either() {
    let mut w = editor();
    w.hear(read(&lead(), STALE));
    assert!(w.there("prompt.theirs") && w.there("prompt.yours"));
    assert_eq!(typed(&w), "Lead all of it well.");
    w.rest();
    assert_eq!(w.acts(), [words(Some("Lead all of it well."), None, true)], "both together are checked at once");
    w.click("prompt.save");
    let both = words(Some("Lead all of it well."), Some("b2"), false);
    assert_eq!(w.acts(), std::slice::from_ref(&both));
    w.did(both, Err(trouble("no")));
    assert_eq!(w.rt.state.screens.bots.failed.len(), 1);
    w.click("prompt.mine");
    let mine = words(Some("Lead it well."), Some("b2"), false);
    assert_eq!(w.acts(), std::slice::from_ref(&mine));
    became(&mut w, r#""base":"b1""#, r#""base":"b2""#);
    w.did(mine, saved(Vec::new()));
    assert_eq!(typed(&w), "Lead it well.");
    assert!(!w.there("prompt.theirs"));
}

/// It is written against the new built-in text, whatever it was typed on: else the workspace keeps it out of date.
#[test]
fn an_edit_fleetd_overtakes_while_words_are_typed_is_kept_against_the_new_text() {
    let mut w = editor();
    write(&mut w, "Unsaved.");
    w.hear(read(&lead(), STALE));
    w.click("prompt.mine");
    let mine = words(Some("Lead it well."), Some("b2"), false);
    assert!(w.acts().contains(&mine));
    became(&mut w, r#""default":{"ref":"b1""#, r#""default":{"ref":"b2""#);
    w.did(mine, saved(Vec::new()));
    assert_eq!(typed(&w), "Unsaved.", "what was typed isn't what was kept");
    w.click("prompt.save");
    assert!(w.acts().contains(&words(Some("Unsaved."), Some("b2"), false)));
}

#[test]
fn a_save_of_an_edit_fleetd_overtook_meanwhile_leads_to_both_changes() {
    let mut w = editor();
    write(&mut w, "Lead it well!");
    w.click("prompt.save");
    let save = w.acts().into_iter().find(|act| matches!(act, Act::Prompt(it) if !it.check)).expect("a save");
    w.hear(read(&lead(), STALE));
    w.did(save, saved(Vec::new()));
    assert!(w.there("prompt.theirs"));
    assert_eq!(typed(&w), "Lead all of it well.");
}

#[test]
fn a_reset_asks_first() {
    let mut w = editor();
    w.click("prompt.reset");
    w.rest();
    assert!(w.acts().is_empty());
    w.click("prompt.keep");
    w.rest();
    w.click("prompt.reset");
    w.rest();
    w.click("prompt.go");
    let reset = words(None, None, false);
    assert_eq!(w.acts(), std::slice::from_ref(&reset));
    let built_in = r#""scope":"default","perProject":true,"default":{"ref":"b1","text":"Lead the work."},"effective":{"ref":"b1","text":"Lead the work."}"#;
    let from = r#""scope":"project","perProject":true,"default":{"ref":"b1","text":"Lead the work."},"effective":{"ref":"o1","text":"Lead it well."},
    "project":{"ref":"o1","text":"Lead it well.","base":"b1"}"#;
    became(&mut w, from, built_in);
    w.did(reset, saved(Vec::new()));
    assert_eq!(typed(&w), "Lead the work.");
    assert!(!w.there("prompt.reset"));
}

#[test]
fn a_placeholder_goes_in_at_the_caret() {
    let mut w = editor();
    w.click("prompt.text");
    w.press(Key::Home);
    w.click("prompt.name.bot");
    assert_eq!(typed(&w), "{{bot}}Lead it well.");
    w.types(": ");
    assert_eq!(typed(&w), "{{bot}}: Lead it well.", "and typing goes on behind it");
}

#[test]
fn an_edit_of_a_prompt_that_is_gone_is_read_and_deleted() {
    let mut w = window(Page::Prompts);
    w.click("prompt.wake.done");
    let shown = &w.rt.state.screens.bots.shown;
    assert!(!shown.iter().any(|r| matches!(r, Read::Prompt(..))), "the hub has no such prompt to read");
    assert!(w.there("prompt.read") && w.there("prompt.target"));
    w.click("prompt.delete");
    w.rest();
    w.click("prompt.go");
    let act = w.acts().remove(0);
    assert!(matches!(&act, Act::Prompt(it) if it.id == "wake.done" && it.text.is_none() && it.bot == Some(id("shop"))));
    w.hear(read(&Read::Prompts(Some(id("shop"))), &LIST[..LIST.find("\"orphans\"").unwrap()].replace("}],\n    ", "}],\"orphans\":[]}")));
    w.did(act, saved(Vec::new()));
    assert!(w.there("prompt.lead.start") && !w.there("prompt.wake.done"), "back at the list");
}

#[test]
fn a_text_of_the_whole_workspace_is_only_read_on_a_bots_page() {
    let mut w = window(Page::Prompts);
    w.click("prompts.Task agents");
    w.click("prompt.task.brief.write");
    w.answer();
    assert!(w.there("prompt.read") && !w.there("prompt.text"));
}

#[test]
fn an_admin_edits_what_every_bot_gets() {
    let mut w = window(Page::BotDefaults);
    assert!(w.there("hub.tools"));
    w.click("builtin-prompts");
    assert!(w.there("prompt.task.brief.write") && !w.there("prompt.wake.done"), "edits of this level only");
    w.click("prompt.task.brief.write");
    w.answer();
    write(&mut w, "Do it today.");
    w.click("prompt.save");
    let save = w.acts().pop().expect("a save");
    let Act::Prompt(it) = &save else { panic!("{save:?}") };
    assert_eq!((it.bot.as_ref(), it.text.as_deref(), it.base.as_deref()), (None, Some("Do it today."), Some("t1")));
    w.did(save, Err(trouble("no")));
    assert_eq!(w.rt.state.screens.bots.failed.len(), 1, "why stands under it");
}

#[test]
fn a_skill_of_every_bot_opens_in_the_page_s_place() {
    use link::calls::skills::{Heard as Skills, List, Origin, Skill};
    let mut w = window(Page::BotDefaults);
    let one = Skill {
        name: "standup".into(),
        origin: Origin::Global,
        about: "What was done since yesterday".into(),
        path: None,
        files: Vec::new(),
        install: None,
        changed: None,
        updated: None,
        used: None,
        off: false,
        shadowed: None,
    };
    let list = Ok(List { skills: vec![one], no_repo: None });
    w.rt.update(|s, _| crate::screens::automations::learned(s, Skills::List { place: None, list }));
    w.frames();
    w.click("skill.global/standup");
    assert!(!w.there("hub.tools") && !w.there("builtin-prompts"), "only the skill");
    w.click("settings.back");
    assert!(w.there("hub.tools") && w.there("builtin-prompts"));
}

#[test]
fn a_member_never_lands_on_what_every_bot_gets() {
    let w = of(Page::BotDefaults, false);
    assert!(!w.there("hub.tools"));
    assert!(!w.rt.state.screens.bots.shown.iter().any(|r| matches!(r, Read::Prompts(_))));
}

#[test]
fn return_makes_a_line_and_a_long_text_scrolls_in_its_field() {
    let mut w = editor();
    write(&mut w, "One.");
    w.press(Key::Enter);
    w.types("Two.");
    assert_eq!(typed(&w), "One.\nTwo.");
    write(&mut w, &"A line of its own.\n".repeat(200));
    let at = |key: &str| w.rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0;
    let ([_, y, _, h], [_, save, ..]) = (at("prompt.text.box"), at("prompt.save"));
    assert!(h < 28.0 * 20.0 + 20.0, "{h}");
    assert!(save >= y + h, "Save stands under it");
    assert!(at("prompt.text")[3] > at("prompt.text.box/scroll")[3] * 2.0, "the text is longer than what shows");
}
