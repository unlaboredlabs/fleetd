//! The pages as a person uses them: what a press asks of the link, and what an answer shows.

use std::sync::mpsc::{Receiver, channel};

use link::calls::Ask as Any;
use link::calls::projects::Ask as Projects;
use link::calls::bots::{Asks, Image, MergeMode, Merger, NewRepo, RepoAdded, Risks, There, answer};
use link::calls::settings::About;
use link::json::Json;
use link::model::{Bot as Listed, Command, Conn, Event};
use link::wire::Wire;
use rune::{Env, Key, KeyEvent, Mods, Runtime};

use super::*;

mod memory;
mod prompts;

struct Window {
    rt: Runtime<App>,
    at: f64,
    sent: Receiver<Command>,
}

fn id(project: &str) -> BotId {
    BotId { machine: "devbox".into(), project: project.into() }
}

const FLEET: &str = r#"{
    "machines":[{"machineId":"devbox","name":"devbox"}],
    "projects":[
        {"machineId":"devbox","projectId":"shop","title":"Shop","workspaceRoot":"/home/dev/src/shop",
         "lastActivityAt":"2026-10-19T09:02:51.449Z","avatarColor":"blue","avatarShape":"ghost","issueOrders":false,
         "proofByUse":false,"simpleMode":false,"mergeMode":"test_first","merges":"people","repos":[
            {"name":"shop","repoId":"r1","base":"main","repoKey":"github.com/acme/shop","checkout":{"machineId":"devbox","projectId":"shop"}},
            {"name":"web","repoId":"r2","base":"main","path":"/home/dev/src/web","repoKey":"github.com/acme/web","checkout":{"machineId":"devbox","projectId":"web"}}]},
        {"machineId":"devbox","projectId":"docs","title":"Docs","workspaceRoot":"/home/dev/src/docs",
         "lastActivityAt":"2026-10-19T09:02:51.449Z","repos":[]},
        {"machineId":"devbox","projectId":"old","title":"Old site","workspaceRoot":"/home/dev/src/old",
         "lastActivityAt":"2026-08-19T09:02:51.449Z","archivedAt":"2026-09-19T09:02:51.449Z","repos":[]}],
    "slots":{"cap":8,"fleetCap":20,"used":3,"queued":0,"perMachine":[{"machineId":"devbox","cap":8,"auto":8,"running":3,"why":"cores"}],
        "perProject":[{"projectRef":{"machineId":"devbox","projectId":"shop"},"maxAgents":6,"own":true,"running":3,"queued":0}]}}"#;

const SETTINGS: &str = r#"{"readOnly":false,"settings":{"title":"Shop","workspaceRoot":"/home/dev/src/shop",
    "ownMachinesOnly":false,"mergeRules":{"itself":["docs","tests"],"person":["auth"]},"setup":{"commands":["pnpm install"]},
    "signinsKept":true,"upToDate":[]}}"#;

/// A made-up workspace's answers.
fn says(read: &Read) -> Option<&'static str> {
    Some(match read {
        Read::Fleet => FLEET,
        Read::Settings(_) | Read::Computer(..) => SETTINGS,
        Read::Approvals(_) => r#"{"approvals":{"mode":"checker"},"log":[]}"#,
        Read::Purchases(_) => r#"{"card":null,"purchases":[]}"#,
        Read::Boxes => r#"{"providers":[]}"#,
        Read::Cards(_) => {
            r#"{"items":[{"itemId":"c1","kind":"card","label":"Company card","meta":{"brand":"visa","last4":"4242"}}]}"#
        }
        Read::Memory(Some(_)) => memory::BOT,
        Read::Memory(None) => memory::MINE,
        Read::Nightly(_) => memory::NIGHTLY,
        Read::ImportWords => r#"{"prompt":"Say what you know about me.","added":[],"skipped":[],"cap":4000,"chars":9}"#,
        Read::Prompts(_) => prompts::LIST,
        Read::Prompt(_, id) if id == "lead.start" => prompts::LEAD,
        Read::Prompt(_, id) if id == "task.brief.write" => prompts::TASK,
        _ => return None,
    })
}

fn read(read: &Read, json: &str) -> Heard {
    let got = Json::parse_str(json).and_then(|json| answer(read, json)).expect(json);
    Heard::Got(read.clone(), Ok(got.into()))
}

/// The pages of the bot `shop` on a live workspace, its asker an admin or not. Nothing is answered yet.
fn asked(page: Page, admin: bool, size: (f32, f32)) -> Window {
    let (link, sent) = channel();
    let mut s = App { link: Some(link), ..App::default() };
    let bot = |title: &str| Listed { id: id(&title.to_lowercase()), title: title.into(), ..Listed::default() };
    s.apply(Event::Conn(Conn::Live { hub: "http://devbox:4790".into(), protocol: link::PROTOCOL }));
    s.apply(Event::Bots(vec![bot("Shop"), bot("Docs")]));
    s.features = vec!["vault".into()];
    let about = About { version: "0.9.4".into(), admin, without: Vec::new() };
    settings::heard(&mut s, link::calls::settings::Heard::About(about));
    settings::open_bot(&mut s, id("shop"), page);
    let mut w = Window { rt: Runtime::new(s, crate::view, size, Env::new(true, 1.0)), at: 0.0, sent };
    w.frames();
    w
}

fn window(page: Page) -> Window {
    of(page, true)
}

/// As `asked`, all of it answered.
fn of(page: Page, admin: bool) -> Window {
    let mut w = asked(page, admin, (1180.0, 820.0));
    w.answer();
    w
}

impl Window {
    fn frames(&mut self) {
        for _ in 0..4 {
            self.at += 0.1;
            let at = self.at;
            self.rt.update_if(|s, tx| crate::poll(s, at, tx));
            self.rt.frame(at);
        }
    }
    /// Until what comes in is where it stays.
    fn rest(&mut self) {
        self.at += 1.0;
        self.frames();
    }
    fn hear(&mut self, it: Heard) {
        self.rt.update(|s, _| heard(s, it));
        self.frames();
    }
    /// Answers what is on show, as often as an answer asks for more.
    fn answer(&mut self) {
        for _ in 0..3 {
            for one in self.rt.state.screens.bots.shown.clone() {
                if let (None, Some(json)) = (&kept(&self.rt.state, &one).last, says(&one)) {
                    self.hear(read(&one, json));
                }
            }
        }
    }
    /// What was asked to change since the last look.
    fn acts(&self) -> Vec<Act> {
        let one = |c| match c {
            Command::Ask(Any::Bots(Ask::Do(act))) => Some(act),
            _ => None,
        };
        self.sent.try_iter().filter_map(one).collect()
    }
    fn did(&mut self, act: Act, done: Result<Done, Trouble>) {
        self.hear(Heard::Did(act.into(), done));
    }
    fn there(&self, key: &str) -> bool {
        self.rt.presented(key).is_some()
    }
    fn click(&mut self, key: &str) {
        self.rt.update(|_, tx| tx.scroll_into_view(key.to_string()));
        self.frames();
        let [x, y, w, h] = self.rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0;
        self.rt.pointer_down(x + w / 2.0, y + h / 2.0);
        self.rt.pointer_up(x + w / 2.0, y + h / 2.0);
        self.frames();
    }
    fn press(&mut self, key: Key) {
        self.rt.key(KeyEvent { key, mods: Mods::default() });
        self.frames();
    }
    fn types(&mut self, words: &str) {
        self.rt.paste(words);
        self.frames();
    }
}

fn trouble(message: &str) -> Trouble {
    Trouble { code: "failed".into(), message: message.into(), fix: None }
}

#[test]
fn only_what_is_on_show_is_read() {
    let w = window(Page::Bots);
    let shown = |w: &Window| w.rt.state.screens.bots.shown.clone();
    assert_eq!(shown(&w), [Read::Fleet]);
    let mut w = window(Page::Bot);
    assert!(shown(&w).contains(&Read::Computer(id("shop"), Some("web".into()))), "each repository's computer");
    assert!(!shown(&w).iter().any(|r| matches!(r, Read::Purchases(_))));
    w.rt.update(|s, _| settings::close(s));
    w.frames();
    assert!(shown(&w).is_empty());
}

#[test]
fn the_list_finds_a_bot_by_a_repository_and_enter_opens_it() {
    let mut w = window(Page::Bots);
    let key = |project: &str| format!("bot.{}", id(project));
    assert!(w.there(&key("shop")) && w.there(&key("docs")) && w.there(&key("old")));
    w.click("bots.search");
    w.types("WEB");
    assert!(w.there(&key("shop")) && !w.there(&key("docs")) && !w.there(&key("old")));
    w.press(Key::Enter);
    let s = &w.rt.state;
    assert_eq!((s.screens.settings.page, whose(s)), (Page::Bot, Some(id("shop"))));
}

#[test]
fn the_bots_stand_by_name_whatever_order_they_come_in() {
    let mut w = window(Page::Bots);
    w.click("bots.search");
    w.press(Key::Enter);
    assert_eq!(whose(&w.rt.state), Some(id("docs")), "Enter opens the first");
}

#[test]
fn an_archived_bot_opens_and_comes_back() {
    let mut w = window(Page::Bots);
    w.click(&format!("bot.{}", id("old")));
    let s = &w.rt.state;
    assert_eq!(settings::bot_id(s), Some(id("old")));
    assert_eq!(title(s, &id("old")).as_deref(), Some("Old site"));
    assert!(settings::bot(s).is_none(), "never another bot in its place");
    w.answer();
    assert!(w.there("projects.archive"));
    // Renamed and deleted there as any other, by the calls every bot has.
    w.acts();
    w.click("bot.rename");
    w.types("Older site");
    w.click("bot.go");
    let calls = |w: &Window| -> Vec<Projects> {
        let one = |c| match c {
            Command::Ask(Any::Projects(ask)) => Some(ask),
            _ => None,
        };
        w.sent.try_iter().filter_map(one).collect()
    };
    let named = calls(&w);
    assert!(matches!(&named[..], [Projects::Rename(bot, name)] if *bot == id("old") && name == "Older site"), "{named:?}");
    let mut w = window(Page::Bots);
    w.click(&format!("bot.{}", id("old")));
    w.answer();
    w.acts();
    w.click("delete");
    assert!(w.there("bot.go") && w.there("bot.cancel"), "it asks first");
    let read = calls(&w);
    assert!(matches!(&read[..], [Projects::Holds(bot)] if *bot == id("old")), "{read:?}");
}

#[test]
fn a_press_changes_a_setting_and_shows_it_at_once() {
    let mut w = window(Page::Bot);
    w.click("projects.simple.switch");
    let act = Act::Set(id("shop"), Set::Simple(true));
    assert_eq!(w.acts(), std::slice::from_ref(&act));
    w.click("projects.simple.switch");
    assert!(w.acts().is_empty(), "the first is still on its way");
    w.did(act.clone(), Err(trouble("the workspace is full")));
    assert_eq!(w.rt.state.screens.bots.failed.len(), 1);
    w.click("projects.simple.switch");
    assert_eq!(w.acts(), [act]);
    assert!(w.rt.state.screens.bots.failed.is_empty(), "a next try forgets why the last failed");
}

#[test]
fn what_failed_after_its_page_closed_is_a_toast() {
    let mut w = window(Page::Bot);
    w.click("projects.simple.switch");
    let act = w.acts().remove(0);
    w.rt.update(|s, _| settings::show(s, Page::General));
    w.frames();
    w.did(act, Err(trouble("no")));
    assert!(w.rt.state.toast.is_some() && w.rt.state.screens.bots.failed.is_empty());
}

#[test]
fn its_look_is_picked_on_the_page_itself() {
    let mut w = window(Page::Bot);
    w.click("look.shape.kitty");
    w.click("look.color.green");
    w.click("look.color.green");
    let set = |to| Act::Set(id("shop"), to);
    assert_eq!(w.acts(), [set(Set::Shape("kitty".into())), set(Set::Color("green".into()))]);
}

#[test]
fn agents_at_once_change_when_the_arrows_rest_or_the_page_closes() {
    let mut w = window(Page::Bot);
    w.click("agents.slider");
    let first = w.acts();
    let Some(Act::Agents(_, Some(at), false)) = first.first().cloned() else { panic!("{first:?}") };
    let slots = FLEET.replace("\"maxAgents\":6", &format!("\"maxAgents\":{at}"));
    w.hear(read(&Read::Fleet, &slots));
    w.did(first[0].clone(), Ok(Done::Paused(0)));
    w.press(Key::Left);
    w.press(Key::Left);
    assert!(w.acts().is_empty(), "more may come");
    w.frames();
    w.frames();
    assert_eq!(w.acts(), [Act::Agents(id("shop"), Some(at - 2), false)]);
    let shows = |w: &Window, n: u64| w.rt.elements().iter().any(|e| e.text.as_deref() == Some(&n.to_string()));
    assert!(shows(&w, at - 2) && !shows(&w, at));
    w.did(Act::Agents(id("shop"), Some(at - 2), false), Err(trouble("no")));
    assert!(shows(&w, at) && !shows(&w, at - 2), "it goes back to what holds");
    w.press(Key::Left);
    w.rt.update(|s, _| settings::close(s));
    w.frames();
    assert_eq!(w.acts().len(), 1, "what the arrows chose counts");
}

/// There it has no machine of its own to keep to, but for one left on by a machine that was removed.
#[test]
fn a_bot_on_fleetds_computers_isnt_asked_to_keep_to_its_machine() {
    for (on, there) in [("false", false), ("true", true)] {
        let mut w = asked(Page::Bot, true, (1180.0, 820.0));
        let atlas = BotId { machine: "hosted".into(), project: "atlas".into() };
        let one = Listed { id: atlas.clone(), title: "Atlas".into(), ..Listed::default() };
        w.rt.update(|s, _| {
            s.apply(Event::Bots(vec![one]));
            settings::open_bot(s, atlas.clone(), Page::Bot);
        });
        w.frames();
        let own = format!(r#""ownMachinesOnly":{on}"#);
        w.hear(read(&Read::Settings(atlas), &SETTINGS.replace(r#""ownMachinesOnly":false"#, &own)));
        assert_eq!(w.there("own-machine.switch"), there);
    }
}

#[test]
fn a_repository_is_added_and_one_that_is_there_already_asks_which() {
    let mut w = window(Page::Bot);
    w.click("repo.add");
    w.types("~/src/api");
    w.press(Key::Enter);
    assert!(w.acts().is_empty(), "a folder is named whole");
    w.rt.update(|s, _| s.screens.bots.general.repos = Default::default());
    w.click("repo.add");
    w.types("acme/api");
    w.press(Key::Enter);
    let new = |there| Act::AddRepo(id("shop"), NewRepo { from: "acme/api".into(), name: None, there });
    assert_eq!(w.acts(), [new(None)]);
    w.did(new(None), Ok(Done::There("/home/dev/src/api".into())));
    w.click("repo.copy");
    assert_eq!(w.acts(), [new(Some(There::Copy))]);
}

#[test]
fn a_repository_goes_only_after_it_was_asked() {
    let mut w = window(Page::Bot);
    w.click("repo.shop");
    assert!(!w.there("repo.remove"), "the bot's own folder stays");
    w.rt.update(|s, _| s.screens.bots.general.repos = Default::default());
    w.frames();
    w.click("repo.web");
    w.click("repo.remove");
    assert!(w.acts().is_empty());
    w.click("repo.go");
    assert_eq!(w.acts(), [Act::RemoveRepo(id("shop"), "web".into())]);
}

#[test]
fn its_rules_are_picked_and_say_how_only_while_fleetd_merges() {
    let mut w = window(Page::Rules);
    assert!(!w.there("projects.merge_mode"));
    w.click("merges.fleetd");
    assert_eq!(w.acts(), [Act::Set(id("shop"), Set::Merges(Merger::Fleetd))]);
    assert!(w.there("projects.merge_mode"), "at once");
    w.click("merge-mode.Merge, then verify");
    assert_eq!(w.acts(), [Act::Set(id("shop"), Set::MergeMode(MergeMode::VerifyAfter))]);
    w.click("approvals.Never");
    assert_eq!(w.acts(), [Act::Approvals(id("shop"), Asks::Yolo)]);
}

#[test]
fn which_merge_themselves_is_a_list_a_line_each() {
    let mut w = window(Page::Rules);
    w.click("merges.rules");
    assert!(!w.there("rules.save"));
    w.click("rules.person");
    w.press(Key::End);
    w.types("\n\n  billing ");
    w.click("rules.save");
    let words = |all: &[&str]| all.iter().map(|w| (*w).to_string()).collect();
    let rules = Risks { itself: words(&["docs", "tests"]), person: words(&["auth", "billing"]) };
    assert_eq!(w.acts(), [Act::Set(id("shop"), Set::Rules(rules))]);
}

#[test]
fn a_card_is_picked_from_the_vault() {
    let mut w = window(Page::Rules);
    w.click("pay.pick");
    w.answer();
    w.click("card.vault:c1.use");
    let act = Act::Card(id("shop"), Some("vault:c1".into()));
    assert_eq!(w.acts(), std::slice::from_ref(&act));
    w.did(act, Ok(Done::Done));
    assert!(!w.there("card.vault:c1"), "the list closes");
}

#[test]
fn sign_ins_are_forgotten_only_after_it_was_asked() {
    let mut w = window(Page::Rules);
    w.click("signins.forget");
    assert!(w.acts().is_empty());
    w.click("signins.go");
    assert_eq!(w.acts(), [Act::ForgetSignins(id("shop"))]);
    w.did(Act::ForgetSignins(id("shop")), Ok(Done::Done));
    assert!(!w.there("signins.go") && w.rt.state.toast.is_some());
}

#[test]
fn what_it_can_use_leads_to_all_connections() {
    let mut w = window(Page::Rules);
    w.click("projects.mcp.open");
    assert!(w.there("connections.sheet") && !w.there("projects.mcp"));
}

#[test]
fn a_member_reads_it_all_and_changes_what_is_theirs() {
    let mut w = of(Page::Rules, false);
    for key in ["merges.fleetd", "approvals.Never"] {
        w.click(key);
        assert!(w.acts().is_empty(), "{key}");
    }
    w.click("projects.proof.switch");
    assert_eq!(w.acts().len(), 1, "the checks on screens are everyone's");
    assert!(!w.there("pay.pick") && !w.there("merges.rules"));
    let mut w = of(Page::Bot, false);
    assert!(!w.there("projects.delete") && w.there("projects.archive"));
    w.click("projects.simple.switch");
    assert_eq!(w.acts().len(), 1);
}

/// The bot's models stand first in their card, the search leads to it, and the rest of the card doesn't wait for them.
#[test]
fn a_bots_models_stand_over_how_many_agents_it_may_run() {
    use link::calls::models::{Heard as Told, Picks};
    use link::wire::Wire as _;
    let mut w = window(Page::Bot);
    let top = |w: &Window, key: &str| w.rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0[1];
    assert!(top(&w, "agents.models") < top(&w, "agents.project"), "the card is there before they are read");
    let picks = r#"{"leads":{"auto":true},"agents":{"auto":true},"bot":{},"autoLead":{"model":"claude-opus-5-6"},"models":[
        {"company":"claude","id":"claude-opus-5-6","name":"Opus 5.6","efforts":["high"],"defaultEffort":"high"}]}"#;
    let picks = Json::parse_str(picks).and_then(|json| Picks::wire(json)).expect("picks");
    let told = Told::Picks(Some(id("shop")), Ok(picks.into()));
    w.rt.update(|s, _| s.apply(Event::Heard(link::calls::Heard::Models(told))));
    w.frames();
    let rows = ["agents.models", "ai.leads.pick", "ai.agents.pick", "agents.project"].map(|key| top(&w, key));
    assert!(rows.is_sorted(), "{rows:?}");
}

/// The search gives the keyboard to the choice that is on.
#[test]
fn a_choice_found_by_the_search_has_the_keyboard_at_the_chosen_one() {
    let mut w = window(Page::Rules);
    w.rt.update(|s, _| settings::show(s, Page::Bots));
    w.frames();
    w.rt.focus_by_role("searchbox", "Search settings");
    w.types("ask me before");
    w.press(Key::Enter);
    w.rest();
    let all = w.rt.elements();
    let held = all.iter().find(|e| e.focused).and_then(|e| e.key.clone());
    assert_eq!(held.as_deref(), Some("approvals.When unsure"));
    w.press(Key::Right);
    assert_eq!(w.acts(), [Act::Approvals(id("shop"), Asks::Ask)]);
}

#[test]
fn offline_shows_what_was_read_last_and_changes_nothing() {
    let mut w = window(Page::Bot);
    w.rt.update(|s, _| s.conn = Conn::Offline { hub: "http://devbox:4790".into(), cloud: false, cause: Default::default(), retry_at: 0 });
    w.frames();
    assert!(w.there("repo.web"));
    w.click("projects.simple.switch");
    w.click("look.shape.kitty");
    assert!(w.acts().is_empty());
}

#[test]
fn what_couldnt_be_read_says_so_and_is_read_again() {
    let mut w = asked(Page::Bots, true, (1180.0, 820.0));
    w.hear(Heard::Got(Read::Fleet, Err(trouble("the workspace didn't answer"))));
    let again = |w: &mut Window| {
        let _ = w.sent.try_iter().count();
        w.rt.update(|s, _| super::again(s));
        let one = |c| matches!(c, Command::Ask(Any::Bots(Ask::Again(Read::Fleet))));
        w.sent.try_iter().filter(|_| true).any(one)
    };
    assert!(again(&mut w));
    w.hear(read(&Read::Fleet, FLEET));
    assert!(w.there(&format!("bot.{}", id("shop"))) && !again(&mut w));
}

#[test]
fn every_page_fits_the_smallest_window() {
    for page in [Page::Bots, Page::Bot, Page::Rules, Page::BotMemory, Page::Memory] {
        let mut w = asked(page, true, (640.0, 480.0));
        w.answer();
        let out: Vec<_> = ["projects.look", "agents.project", "projects.merges", "projects.approvals", "projects.payments", "memory", "memory-held", "memory.search", "import-memory"]
            .into_iter()
            .filter_map(|key| Some((key, w.rt.presented(key)?.0)))
            .filter(|(_, [x, _, wide, _])| *x < 0.0 || x + wide > 640.0)
            .collect();
        assert!(out.is_empty(), "{page:?}: {out:?}");
    }
}

// Asked on the page of `docs`, answered while that of `shop` is open.

fn docs() -> BotId {
    id("docs")
}

#[test]
fn a_late_answer_about_another_bot_moves_neither_the_slider_nor_the_computer() {
    let shows = |w: &Window, words: &str| w.rt.elements().iter().any(|e| e.text.as_deref() == Some(words));
    let mut w = window(Page::Bot);
    w.click("agents.slider");
    let chosen = w.acts();
    let Some(Act::Agents(_, Some(most), false)) = chosen.first() else { panic!("{chosen:?}") };
    let most = most.to_string();
    assert!(shows(&w, &most));
    w.did(Act::Agents(docs(), Some(2), false), Ok(Done::Paused(1)));
    w.did(Act::Agents(docs(), Some(2), false), Err(trouble("no")));
    assert!(shows(&w, &most), "the slider stays where it was put");
    let image = Json::parse_str(r#"{"state":"building"}"#).and_then(Image::wire).expect("an image");
    w.did(Act::Rebuild(docs(), None), Ok(Done::Building(image)));
    assert!(!shows(&w, "Building…"));
}

#[test]
fn a_late_answer_about_another_bots_repository_closes_nothing() {
    let mut w = window(Page::Bot);
    w.click("repo.add");
    let new = || Act::AddRepo(docs(), NewRepo { from: "acme/api".into(), name: None, there: None });
    w.did(new(), Ok(Done::There("/home/dev/src/api".into())));
    assert!(w.there("repo.adding") && !w.there("repo.there"));
    let added = Json::parse_str(r#"{"path":"/home/dev/src/api"}"#).and_then(RepoAdded::wire).expect("added");
    w.did(new(), Ok(Done::Added(added.into())));
    assert!(w.there("repo.adding") && w.rt.state.toast.take().is_some(), "said, and the dialog stays");
    w.click("repo.cancel");
    w.click("repo.web");
    w.did(Act::RemoveRepo(docs(), "api".into()), Ok(Done::Removed(None)));
    assert!(w.there("repo.remove") && w.rt.state.toast.take().is_some());
}

#[test]
fn a_late_answer_about_another_bots_rules_closes_nothing() {
    let mut w = window(Page::Rules);
    w.click("merges.rules");
    w.did(Act::Set(docs(), Set::Rules(Risks { itself: Vec::new(), person: Vec::new() })), Ok(Done::Done));
    assert!(!w.there("rules.save"), "nothing here was changed");
    w.click("pay.pick");
    w.answer();
    w.did(Act::Card(docs(), Some("vault:c1".into())), Ok(Done::Done));
    assert!(w.there("card.vault:c1"));
    w.click("signins.forget");
    w.did(Act::ForgetSignins(docs()), Ok(Done::Done));
    assert!(w.there("signins.go") && w.rt.state.toast.is_some());
}
