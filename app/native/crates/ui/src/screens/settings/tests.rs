use link::model::{Bot, BotId, Event};
use rune::{Env, Key, KeyEvent, Runtime};

use super::pages::{PAGES, search};
use super::*;

struct Window {
    rt: Runtime<App>,
    at: f64,
}

/// A workspace with two bots, Settings open on `page`.
fn window(page: Page, about: About) -> Window {
    sized(page, about, (1180.0, 820.0))
}

fn sized(page: Page, about: About, size: (f32, f32)) -> Window {
    let bot = |title: &str| Bot {
        id: BotId {
            machine: "devbox".into(),
            project: title.to_lowercase(),
        },
        title: title.into(),
        ..Bot::default()
    };
    let mut s = App::default();
    s.apply(Event::Bots(vec![bot("Shop"), bot("Docs")]));
    heard(&mut s, Heard::About(about));
    let mut w = Window {
        rt: Runtime::new(s, crate::view, size, Env::new(false, 1.0)),
        at: 0.0,
    };
    w.frames();
    show(&mut w.rt.state, page);
    w.rt.invalidate();
    w.frames();
    w
}

fn of(admin: bool) -> About {
    About {
        version: "0.9.4".into(),
        admin,
        without: Vec::new(),
    }
}

impl Window {
    fn frames(&mut self) {
        for _ in 0..4 {
            self.at += 0.1;
            self.rt.frame(self.at);
        }
    }
    fn there(&self, key: &str) -> bool {
        self.rt.presented(key).is_some()
    }
    fn click(&mut self, key: &str) {
        let place = self.rt.presented(key);
        let [x, y, w, h] = place.unwrap_or_else(|| panic!("no {key}")).0;
        self.rt.pointer_down(x + w / 2.0, y + h / 2.0);
        self.rt.pointer_up(x + w / 2.0, y + h / 2.0);
        self.frames();
    }
    fn press(&mut self, keys: &[Key]) {
        for key in keys {
            self.rt.key(KeyEvent {
                key: key.clone(),
                mods: Default::default(),
            });
            self.frames();
        }
    }
    fn types(&mut self, words: &str) {
        self.rt.paste(words);
        self.frames();
    }
    fn mine(&self) -> &State {
        &self.rt.state.screens.settings
    }
}

#[test]
fn it_opens_with_nothing_in_hand_and_tab_goes_to_the_search() {
    let mut w = window(Page::General, of(true));
    w.types("mach");
    assert_eq!(w.mine().typed.text, "");
    w.press(&[Key::Tab]);
    w.types("mach");
    assert_eq!(w.mine().typed.text, "mach");
    assert!(w.there("found.page.Machines") && !w.there("page.General"));
    w.press(&[Key::Enter]);
    assert_eq!(w.mine().page, Page::Machines);
    assert_eq!(w.mine().typed.text, "", "the whole list is back");
}

#[test]
fn the_keys_walk_the_sidebar_and_back_up_to_the_search() {
    let mut w = window(Page::General, of(true));
    w.press(&[Key::Tab, Key::Down, Key::Down, Key::Enter]);
    assert_eq!(w.mine().page, Page::Account);
    w.press(&[Key::End, Key::Enter]);
    assert_eq!(w.mine().page, Page::Audit);
    w.press(&[Key::Home, Key::Up]);
    w.types("audit");
    assert_eq!(w.mine().typed.text, "audit");
}

#[test]
fn down_from_the_search_is_the_first_it_found() {
    let mut w = window(Page::General, of(true));
    w.press(&[Key::Tab]);
    w.types("mach");
    w.press(&[Key::Down, Key::Enter]);
    assert_eq!(w.mine().page, Page::Machines);
    // General has a card of the same name on show: what was found is meant, not the card.
    let mut w = window(Page::General, of(true));
    w.press(&[Key::Tab]);
    w.types("notify");
    w.press(&[Key::Down, Key::Enter]);
    assert_eq!(w.mine().typed.text, "", "opened, and the whole list is back");
}

#[test]
fn escape_empties_the_search_then_closes() {
    let mut w = window(Page::General, of(true));
    w.press(&[Key::Tab]);
    w.types("zzz");
    assert!(w.mine().open && !w.there("page.General"));
    w.press(&[Key::Escape]);
    assert!(w.mine().open && w.there("page.General"));
    w.press(&[Key::Escape]);
    assert!(!w.mine().open && !w.there(frame::SHEET));
}

#[test]
fn a_press_beside_the_sheet_closes_it_and_one_on_it_does_not() {
    let mut w = window(Page::General, of(true));
    w.click("settings.inside");
    assert!(w.mine().open);
    w.rt.pointer_down(10.0, 400.0);
    w.rt.pointer_up(10.0, 400.0);
    w.frames();
    assert!(!w.mine().open);
}

#[test]
fn going_anywhere_else_closes_it() {
    use crate::commands::run;
    use crate::screens::Screen;
    type Go = fn(&mut App, &mut Tx);
    let there: [(&str, Go); 5] = [
        ("a chat", |s, _| s.open_chat(s.bots[1].id.clone(), None)),
        ("the chat that is open", |s, _| {
            s.open_chat(s.bots[0].id.clone(), None)
        }),
        ("a screen", |s, _| s.turn(Screen::Updates)),
        ("find", |s, tx| {
            assert!(run(s, Command::Find, tx));
        }),
        ("the composer", |s, tx| {
            assert!(run(s, Command::FocusComposer, tx));
        }),
    ];
    for (name, go) in there {
        let mut w = window(Page::Bots, of(true));
        w.rt.update(|s, _| {
            s.open_chat(s.bots[0].id.clone(), None);
            show(s, Page::Bots);
        });
        w.frames();
        assert!(w.there("settings.inside"));
        w.rt.update(go);
        w.frames();
        assert!(!w.there("settings.inside"), "{name}");
    }
    // What stands over any screen leaves it.
    let mut w = window(Page::Bots, of(true));
    w.rt.update(|s, tx| {
        run(s, Command::Palette, tx);
    });
    w.frames();
    assert!(w.mine().open);
}

#[test]
fn a_member_sees_no_page_of_an_admins() {
    let mut w = window(Page::General, of(false));
    assert!(w.there("page.Account") && !w.there("page.Audit"));
    let s = &mut w.rt.state;
    assert!(search(s, "audit").is_empty());
    show(s, Page::Audit);
    assert_eq!(s.screens.settings.page, Page::General);
}

#[test]
fn a_bots_pages_take_the_sidebars_place() {
    let mut w = window(Page::Bots, of(true));
    let docs = w.rt.state.bots[1].id.clone();
    open_bot(&mut w.rt.state, docs, Page::BotMemory);
    w.rt.invalidate();
    w.frames();
    assert_eq!(bot(&w.rt.state).unwrap().title, "Docs");
    assert!(w.there("page.BotMemory") && !w.there("page.General"));
    w.click("settings.bots");
    assert_eq!(w.mine().page, Page::Bots);
    assert!(w.there("page.General"));
}

#[test]
fn every_page_draws_at_the_smallest_window_and_says_its_name_once() {
    for entry in PAGES.iter().filter(|e| e.at != At::Elsewhere) {
        let w = sized(entry.page, of(true), (900.0, 560.0));
        // One this workspace doesn't serve isn't opened.
        if (entry.shows)(&w.rt.state) {
            assert_eq!(w.mine().page, entry.page);
        }
        let [x, y, wide, high] = w.rt.presented(frame::SHEET).unwrap().0;
        assert!(x >= 8.0 && y >= 8.0 && x + wide <= 892.0 && y + high <= 552.0);
        let same = PAGES.iter().filter(|e| e.page == entry.page).count();
        assert_eq!(same, 1, "{:?} has one line", entry.page);
    }
}

/// What the search and the palette promise is on the page: `key` is what they scroll to.
#[test]
fn every_setting_the_search_offers_is_on_its_page() {
    for entry in PAGES.iter().filter(|e| !e.to_come && e.at != At::Elsewhere) {
        let w = window(entry.page, of(true));
        for find in entry.finds.iter().filter(|f| (f.shows)(&w.rt.state)) {
            assert!(w.there(find.key), "{:?} draws no {}", entry.page, find.key);
        }
    }
}

#[test]
fn a_name_is_found_before_a_word_about_it() {
    let w = window(Page::General, of(true));
    let names = |typed: &str| -> Vec<&str> {
        let hits = search(&w.rt.state, typed);
        hits.iter().map(Hit::label).collect()
    };
    assert_eq!(names("bots")[0], "Bots");
    assert!(names("  ").is_empty());
    assert!(names("nothing called that").is_empty());
}

#[test]
fn a_switch_turns_off_what_it_names_and_the_others_stay_as_they_are() {
    use link::calls::alerts::Kind;
    let mut w = window(Page::General, of(true));
    w.click("notify.done.switch");
    w.click("general.presence.switch");
    let s = &w.rt.state;
    assert!(!tells(s, Kind::Done) && !presence(s));
    assert!(tells(s, Kind::Reply) && tells(s, Kind::Approval) && tells(s, Kind::Machine));
    w.click("notify.done.switch");
    assert!(tells(&w.rt.state, Kind::Done) && !presence(&w.rt.state));
}

#[test]
fn the_look_is_picked_from_three() {
    let mut w = window(Page::General, of(true));
    w.click("look.Dark");
    assert_eq!(w.rt.state.shell.look, rune::ColorScheme::Dark);
}

#[test]
fn an_update_shows_only_while_it_has_something_to_say() {
    use crate::screens::updates::Step;
    let mut w = window(Page::General, of(true));
    let step = |w: &mut Window, step| {
        w.rt.state.screens.updates.step = step;
        w.rt.invalidate();
        w.frames();
    };
    step(&mut w, Step::Current);
    show(&mut w.rt.state, Page::General);
    w.rt.invalidate();
    w.frames();
    assert!(!w.there("update"));
    step(&mut w, Step::Failed("No room on the disk.".into()));
    assert!(w.there("update.act"));
    w.click("update.act");
    step(&mut w, Step::Current);
    assert!(w.there("update") && !w.there("update.act"), "the answer to Try again stays");
}

#[test]
fn a_test_notification_says_what_became_of_it() {
    let mut w = window(Page::General, of(true));
    w.click("notifications.test");
    assert!(w.there("notifications.sent"));
}
