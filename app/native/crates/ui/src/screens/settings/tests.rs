use link::calls::settings::{Code, Device};
use link::model::{
    AccountTakes, Bot, BotId, Cause, Command, Conn, Event, Invitation, Person, SignInStep, Taken, Trouble, Workspace,
};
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
    /// After a change that no press or key made.
    fn redrawn(&mut self) {
        self.rt.invalidate();
        self.frames();
    }
    fn shown(&self, words: &str) -> bool {
        let is = |own: Option<&str>| own == Some(words);
        let all = self.rt.elements();
        all.iter().any(|e| is(e.text.as_deref()) || is(e.accessible_name.as_deref()))
    }
    /// Where everything is drawn, how solid, and whether it is leaving.
    fn drawn(&self) -> Vec<([f32; 4], f32, u16)> {
        let mut all = Vec::new();
        self.rt.motion_elements(&mut all);
        all.iter().map(|e| (e.rect, e.opacity, e.flags)).collect()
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
    fn focused(&self) -> Option<String> {
        let all = self.rt.elements();
        all.iter().find(|e| e.focused)?.key.clone()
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
    use crate::commands::{Command, run};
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
    // A link brought them there: the page says who it is for, and is General for all that reads by the page on show.
    show(s, Page::Audit);
    w.redrawn();
    assert_eq!(w.mine().page, Page::General);
    assert!(w.shown(DENIED) && w.shown("Audit log"));
    assert!(!w.there("page.Audit"), "it isn't in the sidebar either");
    w.click("page.General");
    assert!(!w.shown(DENIED));
}

const DENIED: &str = "This page is for the workspace's owners and admins. Ask one of them for what you need.";

#[test]
fn every_page_of_an_admins_says_so_to_a_member() {
    for cloud in [true, false] {
        let mut about = of(false);
        about.without.extend(cloud.then(|| "hub_restart".to_owned()));
        // Asked as an admin of the cloud would be, whose are all.
        let mut admins = about.clone();
        admins.admin = true;
        let whole = window(Page::General, admins);
        let mut w = window(Page::General, about);
        for entry in PAGES.iter().filter(|e| e.at != At::Elsewhere) {
            show(&mut w.rt.state, entry.page);
            w.redrawn();
            let is = |w: &Window| (entry.shows)(&w.rt.state);
            // Billing shows once the workspace said it sells anything, which only an admin is told.
            let theirs = is(&whole) || (cloud && entry.page == Page::Billing);
            assert_eq!(w.shown(DENIED), theirs && !is(&w), "{:?}, cloud {cloud}", entry.page);
        }
    }
}

#[test]
fn an_admins_page_waits_for_who_the_person_is() {
    for admin in [true, false] {
        let mut w = window(Page::General, of(true));
        w.rt.state.screens.settings.about = None;
        w.rt.state.apply(live());
        show(&mut w.rt.state, Page::Audit);
        w.redrawn();
        assert!(w.shown("Loading…") && w.shown("Audit log"));
        w.rt.state.apply(Event::Conn(Conn::Offline {
            hub: HERE.into(),
            cloud: false,
            cause: Cause::default(),
            retry_at: 0,
        }));
        w.redrawn();
        assert!(w.shown("Connect to a workspace to see and change this."));
        heard(&mut w.rt.state, Heard::About(of(admin)));
        w.redrawn();
        assert_eq!(w.mine().page == Page::Audit, admin);
        assert_eq!(w.shown(DENIED), !admin);
    }
}

#[test]
fn an_admins_page_goes_with_the_role() {
    let mut w = window(Page::Audit, of(true));
    assert!(w.there("page.Audit") && !w.shown(DENIED));
    heard(&mut w.rt.state, Heard::About(of(false)));
    w.redrawn();
    assert!(!w.there("page.Audit") && w.shown(DENIED));
    heard(&mut w.rt.state, Heard::About(of(true)));
    w.redrawn();
    assert_eq!(w.mine().page, Page::Audit);
    // Closed, it stays closed.
    close(&mut w.rt.state);
    heard(&mut w.rt.state, Heard::About(of(false)));
    w.redrawn();
    assert!(!w.mine().open);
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
    for entry in PAGES.iter().filter(|e| e.at != At::Elsewhere) {
        let w = window(entry.page, of(true));
        // One this workspace doesn't have is looked at where there is one.
        if w.mine().page != entry.page {
            continue;
        }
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
fn the_arrows_choose_the_look_and_tab_stops_at_the_chosen_one_only() {
    use rune::ColorScheme::{Dark, Light, System};
    let mut w = window(Page::General, of(true));
    w.click("look.Light");
    let go = |w: &mut Window, key, seat: &str, look| {
        w.press(&[key]);
        assert_eq!(w.focused().as_deref(), Some(seat));
        assert_eq!(w.rt.state.shell.look, look);
    };
    w.rt.focus_by_role("radio", "Light");
    go(&mut w, Key::Right, "look.Dark", Dark);
    go(&mut w, Key::Down, "look.Match system", System);
    go(&mut w, Key::Left, "look.Dark", Dark);
    go(&mut w, Key::Home, "look.Match system", System);
    go(&mut w, Key::End, "look.Dark", Dark);
    go(&mut w, Key::Up, "look.Light", Light);
    w.press(&[Key::Tab]);
    let next = w.focused().unwrap();
    assert!(!next.starts_with("look."), "Tab went to {next}");
    // Found by the search it has the keyboard, on the one chosen.
    w.rt.focus_by_role("searchbox", "Search settings");
    w.types("appearance");
    w.press(&[Key::Enter]);
    assert_eq!(w.focused().as_deref(), Some("look.Light"));
}

#[test]
fn with_less_motion_it_opens_and_closes_in_one_picture() {
    let mut w = window(Page::General, of(true));
    // Anything may move here, as after a press.
    w.rt.set_system_reduced_motion(true);
    w.rt.update(|s, _| close(s));
    w.frames();
    for there in [true, false] {
        w.rt.update(|s, _| if there { show(s, Page::General) } else { close(s) });
        w.rt.frame(0.016);
        let first = w.drawn();
        assert_eq!(w.there("page.General"), there);
        w.frames();
        assert_eq!(first, w.drawn(), "open: {there}");
    }
}

#[test]
fn it_stands_still_soon_after_it_opens() {
    let mut w = window(Page::General, of(true));
    w.rt.update(|s, _| close(s));
    w.frames();
    w.rt.update(|s, _| show(s, Page::General));
    let pictures = (1..60).find(|_| !w.rt.frame(1.0 / 60.0));
    assert!(pictures.is_some_and(|n| n <= 24), "{pictures:?}");
}

#[test]
fn a_press_turns_the_page_in_one_picture() {
    let mut w = window(Page::General, of(true));
    // As in the app's window: only what a press changed may move.
    w.rt.core_mut().enable_motion_needs_cause();
    for to in ["page.Account", "page.General", "settings.back", "page.Machines"] {
        if to == "settings.back" {
            w.rt.update(|s, _| show(s, Page::BotDefaults));
            w.frames();
        }
        let [x, y, width, h] = w.rt.presented(to).unwrap_or_else(|| panic!("no {to}")).0;
        w.rt.pointer_down(x + width / 2.0, y + h / 2.0);
        w.rt.pointer_up(x + width / 2.0, y + h / 2.0);
        w.rt.frame(0.016);
        // The cards and the title's line stand where they stay, whole, and nothing is on its way out.
        let turned = w.drawn();
        w.frames();
        assert_eq!(turned, w.drawn(), "{to}");
    }
}

#[test]
fn a_toast_can_be_pressed_over_settings_which_stay_open() {
    use crate::kit::Toast;
    let mut w = window(Page::General, of(true));
    let toast = |w: &mut Window| {
        w.rt.state.toast = Some(Toast::new("Deleted", "").action("Undo", |s, _| s.shell.by_name = true));
        w.rt.invalidate();
        w.frames();
    };
    toast(&mut w);
    w.click("toast.act");
    assert!(w.rt.state.toast.is_none() && w.rt.state.shell.by_name);
    toast(&mut w);
    w.click("toast.close");
    assert!(w.rt.state.toast.is_none() && w.mine().open);
}

#[test]
fn the_setup_guide_is_at_the_foot_until_there_is_a_bot_and_the_search_always_finds_it() {
    use crate::screens::Screen;
    let mut w = window(Page::General, of(true));
    assert!(!w.there("settings.setup"));
    assert_eq!(search(&w.rt.state, "setup guide")[0].label(), "Setup guide");
    w.rt.state.apply(Event::Bots(Vec::new()));
    w.rt.invalidate();
    w.frames();
    let foot = w.rt.presented("settings.setup").unwrap().0;
    let last = w.rt.presented("page.Audit").unwrap().0;
    assert!(foot[1] > last[1] + last[3]);
    w.rt.focus_by_role("searchbox", "Search settings");
    w.press(&[Key::Down, Key::End, Key::Enter]);
    assert!(!w.mine().open && w.rt.state.screen == Screen::Start);

    let mut w = window(Page::General, of(true));
    w.press(&[Key::Tab]);
    w.types("get started");
    w.press(&[Key::Enter]);
    assert!(!w.mine().open && w.rt.state.screen == Screen::Start);
    // Only for who administers it.
    assert!(search(&window(Page::General, of(false)).rt.state, "setup guide").is_empty());
}

#[test]
fn a_choice_that_is_off_shows_the_chosen_one_and_takes_no_press() {
    struct Off(u8);
    let view = |s: &Off, cx: &mut rune::Cx<Off>| {
        let all = [(1, "One"), (2, "Two")];
        parts::choice_if(cx, "pick", "Pick", &all, s.0, false, |s: &mut Off, to| s.0 = to)
    };
    let mut rt = Runtime::new(Off(1), view, (300.0, 100.0), Env::new(false, 1.0));
    rt.frame(0.1);
    let [x, y, w, h] = rt.presented("pick.Two").unwrap().0;
    rt.pointer_down(x + w / 2.0, y + h / 2.0);
    rt.pointer_up(x + w / 2.0, y + h / 2.0);
    rt.key(KeyEvent { key: Key::Tab, mods: Default::default() });
    rt.frame(0.2);
    assert_eq!(rt.state.0, 1);
    assert!(rt.elements().iter().all(|e| !e.focused));
}

#[test]
fn a_pressed_choice_has_its_shade_in_one_picture() {
    let view = |s: &u8, cx: &mut rune::Cx<u8>| {
        parts::choice(cx, "pick", "Pick", &[(1, "One"), (2, "Two")], *s, |s: &mut u8, to| *s = to)
    };
    let mut rt = Runtime::new(1, view, (300.0, 100.0), Env::new(false, 1.0));
    rt.frame(0.1);
    let [x, y, w, h] = rt.presented("pick.Two").unwrap().0;
    let (x, y) = (x + w / 2.0, y + h / 2.0);
    rt.pointer_move(x, y);
    while rt.frame(0.1) {}
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    assert!(!rt.frame(0.016), "still fading");
    assert_eq!(rt.state, 2);
}

/// A choice of a page that has read which one is chosen, or not yet; and what was picked.
#[derive(Default)]
struct Read {
    chosen: Option<u8>,
    picked: Vec<u8>,
}

fn reading() -> Runtime<Read> {
    let view = |s: &Read, cx: &mut rune::Cx<Read>| {
        let all = [(1, "One"), (2, "Two"), (3, "Three")];
        let pick = |s: &mut Read, to| {
            s.chosen = Some(to);
            s.picked.push(to);
        };
        let now = s.chosen.unwrap_or(0);
        let choice = parts::choice_if(cx, "pick", "Pick", &all, now, s.chosen.is_some(), pick);
        let held = rune::el().key("held").size(1.0, 1.0).focusable(true);
        rune::col().child(held).child(rune::col().key("card").child(choice))
    };
    let mut rt = Runtime::new(Read::default(), view, (400.0, 100.0), Env::new(false, 1.0));
    rt.frame(0.1);
    rt.update(|_, tx| tx.focus("held", false));
    rt.frame(0.1);
    rt.update(|_, tx| tx.focus_when_shown("card", true));
    rt.frame(0.1);
    rt
}

fn has(rt: &Runtime<Read>, key: &str) -> bool {
    rt.elements().iter().any(|e| e.focused && e.key.as_deref() == Some(key))
}

fn key(rt: &mut Runtime<Read>, key: Key) {
    rt.key(KeyEvent { key, mods: Default::default() });
    rt.frame(0.1);
}

#[test]
fn what_the_search_found_has_the_keyboard_once_it_is_read_and_an_arrow_picks_once() {
    let mut rt = reading();
    assert!(has(&rt, "held"));
    rt.update(|s, _| s.chosen = Some(2));
    rt.frame(0.1);
    assert!(has(&rt, "pick.Two"));
    assert!(rt.state.picked.is_empty(), "the keyboard's coming picks nothing");
    key(&mut rt, Key::Right);
    assert!(has(&rt, "pick.Three"));
    assert_eq!(rt.state.picked, [3]);
}

#[test]
fn what_the_search_found_takes_no_keyboard_from_who_went_on() {
    let mut rt = reading();
    key(&mut rt, Key::Text("a".into()));
    rt.update(|s, _| s.chosen = Some(2));
    rt.frame(0.1);
    assert!(has(&rt, "held"));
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

#[test]
fn notifications_that_would_not_show_say_so_and_how_to_change_it() {
    use super::banners::{self, Banners};
    banners::by_program(banners::Program {
        test: |_| true,
        allow: |_| (),
    });
    let mut w = window(Page::General, of(true));
    let mut learn = |banners| {
        banners::learn(&mut w.rt.state, banners);
        w.redrawn();
        [
            w.there("banners.unasked") || w.there("banners.off"),
            w.shown("Turn on"),
            w.shown("Open System Settings"),
        ]
    };
    assert_eq!(learn(Banners::Unknown), [false; 3]);
    assert_eq!(learn(Banners::Unasked), [true, true, false]);
    assert_eq!(learn(Banners::Off), [true, false, true]);
    assert_eq!(learn(Banners::On), [false; 3]);
    banners::learn(&mut w.rt.state, Banners::Off);
    w.click("notifications.test");
    assert!(w.shown("Nothing showed: notifications from fleetd native are off."));
}

#[test]
fn the_window_says_once_why_macos_is_about_to_ask_and_once_that_it_shows_nothing() {
    use super::banners::{Banners, away, learn, missed};
    use crate::kit::Toast;
    let mut w = window(Page::General, of(true));
    let s = &mut w.rt.state;
    let says = |s: &App| s.toast.as_ref().map(|it| it.title().to_owned());
    learn(s, Banners::Unasked);
    away(s);
    assert_eq!(says(s), None, "no bot works yet");
    s.bots[0].working = true;
    s.toast = Some(Toast::new("Saved", ""));
    away(s);
    assert_eq!(says(s).as_deref(), Some("Saved"), "it waits its turn");
    s.toast = None;
    away(s);
    assert_eq!(says(s).as_deref(), Some("Notify you when a bot is done?"));
    missed(s);
    learn(s, Banners::On);
    assert_eq!(says(s), None, "answered");
    learn(s, Banners::Unasked);
    away(s);
    assert_eq!(says(s), None, "said before");

    learn(s, Banners::Off);
    assert_eq!(says(s), None, "nothing was missed yet");
    missed(s);
    assert_eq!(says(s).as_deref(), Some("Notifications are off"));
    s.toast = None;
    missed(s);
    assert_eq!(says(s), None);
}

/// Account, as Sam sees it: what it sends is in `sent`.
struct Account {
    w: Window,
    sent: std::sync::mpsc::Receiver<Command>,
}

const HERE: &str = "http://devbox:4790";

fn device(key: &str, here: bool) -> Device {
    Device {
        key: key.into(),
        name: format!("{key}'s name"),
        paired: 0,
        used: None,
        here: Some(here),
    }
}

fn workspaces(names: &[&str]) -> Event {
    let one = |name: &&str| Workspace {
        id: name.to_lowercase(),
        name: (*name).into(),
        ..Workspace::default()
    };
    Event::Workspaces {
        all: names.iter().map(one).collect(),
        current: names[0].to_lowercase(),
        me: Person {
            id: "p_sam".into(),
            name: "Sam".into(),
            picture: None,
        },
    }
}

fn live() -> Event {
    Event::Conn(Conn::Live {
        hub: HERE.into(),
        protocol: 1,
    })
}

fn away() -> Event {
    Event::Conn(Conn::Connecting {
        hub: HERE.into(),
        attempt: 1,
    })
}

fn no(message: &str) -> Trouble {
    Trouble {
        code: "invalid".into(),
        message: message.into(),
        fix: None,
    }
}

fn account(admin: bool, names: &[&str]) -> Account {
    let (link, sent) = std::sync::mpsc::channel();
    let mut a = Account {
        w: window(Page::General, of(admin)),
        sent,
    };
    a.apply(live());
    a.apply(workspaces(names));
    // A workspace new on show says anew what it is.
    a.hears(Heard::About(of(admin)));
    a.w.rt.state.link = Some(link);
    show(&mut a.w.rt.state, Page::Account);
    a.hears(Heard::Devices(Ok(vec![device("mac", true), device("phone", false)])));
    a.sent();
    a
}

impl Account {
    fn apply(&mut self, event: Event) {
        self.w.rt.state.apply(event);
        self.w.rt.invalidate();
        self.w.frames();
    }
    fn hears(&mut self, it: Heard) {
        heard(&mut self.w.rt.state, it);
        self.w.rt.invalidate();
        self.w.frames();
    }
    /// What went to the link since the last look, the window's own word of presence aside.
    fn sent(&self) -> Vec<String> {
        let all = self.sent.try_iter().map(|c| format!("{c:?}"));
        all.filter(|c| !c.contains("Presence")).collect()
    }
    /// Opens a workspace's menu and picks its entry by its place there.
    fn pick(&mut self, id: &str, at: usize) {
        self.w.click(&format!("hubs.{id}.more"));
        self.w.click(&format!("menu-{at}"));
    }
    fn says(&self, words: &str) -> bool {
        format!("{:?}", self.w.rt.elements()).contains(words)
    }
}

#[test]
fn the_name_is_saved_on_leaving_and_escape_takes_it_back() {
    let mut a = account(false, &["Devbox"]);
    a.w.click("general.name.field");
    a.w.press(&[Key::End]);
    a.w.types(" Rivera");
    a.w.press(&[Key::Escape]);
    assert!(a.sent().is_empty() && a.w.mine().open, "Escape is the field's own first");
    assert!(a.says("Sam"));
    a.w.click("general.name.field");
    a.w.press(&[Key::Enter]);
    assert!(a.sent().is_empty(), "it is what it was");
    a.w.click("general.name.field");
    a.w.press(&[Key::End]);
    a.w.types(" Rivera ");
    a.w.press(&[Key::Enter]);
    assert_eq!(a.sent(), [r#"Ask(Settings(Name("Sam Rivera")))"#]);
    a.hears(Heard::Named(Some(no("Someone has it."))));
    assert!(a.says("Someone has it.") && a.says("Sam Rivera"));
}

#[test]
fn a_phone_pairs_by_a_code_and_is_told_of_when_it_is_there() {
    let mut a = account(false, &["Devbox"]);
    let code = |until| Code {
        code: "R4TN-8HQC".into(),
        hub: HERE.into(),
        link: "fleetd://pair?hub=http%3A%2F%2Fdevbox%3A4790&code=R4TN-8HQC".into(),
        until: crate::now() + until,
    };
    a.w.click("devices.pair");
    assert_eq!(a.sent(), ["Ask(Settings(Pair))"]);
    a.hears(Heard::Code(Err(no("Not now."))));
    assert!(a.says("Couldn't make a code: Not now."));
    a.w.click("devices.pair.again");
    a.hears(Heard::Code(Ok(code(-1))));
    assert!(a.says("This code expired") && !a.says("R4TN-8HQC"));
    a.w.click("devices.pair.again");
    a.hears(Heard::Code(Ok(code(15 * 60_000 - 1))));
    assert!(a.w.there("devices.pair.qr") && a.says("R4TN-8HQC") && a.says("for 15 more minutes"));
    assert_eq!(a.sent().len(), 2);
    let all = vec![device("mac", true), device("phone", false), device("new", false)];
    a.hears(Heard::Devices(Ok(all)));
    assert!(a.says("new's name paired.") && a.says("just paired") && !a.w.there("devices.pair.qr"));
    a.w.click("devices.pair.close");
    assert!(!a.w.there("devices.pairing"));
}

#[test]
fn a_code_that_comes_after_cancel_shows_nothing() {
    let mut a = account(false, &["Devbox"]);
    a.w.click("devices.pair");
    a.w.click("devices.pair.close");
    a.hears(Heard::Code(Ok(Code::default())));
    assert!(!a.w.there("devices.pairing"));
}

#[test]
fn another_device_is_signed_out_after_a_question_and_this_one_never() {
    let mut a = account(false, &["Devbox"]);
    assert!(!a.w.there("device.mac.out"));
    a.w.click("device.phone.out");
    a.w.click("device.out.cancel");
    assert!(a.sent().is_empty() && !a.w.there("device.out"));
    a.w.click("device.phone.out");
    a.w.click("device.out.sure");
    a.w.click("device.out.sure");
    assert_eq!(a.sent(), [r#"Ask(Settings(SignOut("phone")))"#], "once");
    a.hears(Heard::SignedOut("phone".into(), Some(no("It is busy."))));
    assert!(a.says("It is busy."));
    a.w.click("device.out.sure");
    a.hears(Heard::SignedOut("phone".into(), None));
    assert!(!a.w.there("device.out"));
}

#[test]
fn a_restart_is_told_of_from_the_press_until_the_link_is_back() {
    let mut a = account(true, &["Devbox"]);
    a.pick("devbox", 2);
    a.w.click("hubs.ask.sure");
    assert_eq!(a.sent(), ["Ask(Settings(Restart))"]);
    a.hears(Heard::Restarting(Ok(2)));
    a.apply(live());
    assert!(a.says("Restarting the workspace"), "it hasn't gone down yet");
    a.apply(away());
    assert!(a.says("Restarting the workspace"));
    a.apply(live());
    assert!(a.says("Restarted. Connected. 2 leads start again"));
}

#[test]
fn a_restart_that_never_goes_down_says_so() {
    let mut a = account(true, &["Devbox"]);
    let start = crate::now();
    a.w.rt.state.shell.now = Some(start);
    a.pick("devbox", 2);
    a.w.click("hubs.ask.sure");
    assert_eq!(a.sent(), ["Ask(Settings(Restart))"]);
    a.hears(Heard::Restarting(Ok(0)));
    a.w.rt.state.shell.now = Some(start + 20_000);
    a.w.rt.invalidate();
    a.w.frames();
    assert!(a.says("hasn't restarted") && a.says("Connected"));
}

#[test]
fn a_member_has_no_restart_and_leaves_only_what_is_there() {
    let mut a = account(false, &["Devbox"]);
    a.w.click("hubs.devbox.more");
    assert!(a.says("Leave workspace") && !a.says("Restart workspace"));
    a.w.press(&[Key::Escape]);
    a.apply(away());
    a.w.click("hubs.devbox.more");
    assert!(!a.says("Leave workspace") && a.says("Disconnect"));
}

#[test]
fn leaving_takes_the_workspace_off_the_app_once_it_let_go() {
    let mut a = account(false, &["Devbox"]);
    a.pick("devbox", 1);
    a.w.click("hubs.ask.sure");
    assert_eq!(a.sent(), ["Ask(Settings(Leave))"]);
    a.hears(Heard::Left(Some(no("You're its only owner."))));
    assert!(a.says("You're its only owner.") && a.sent().is_empty());
    a.w.click("hubs.ask.sure");
    a.sent();
    a.hears(Heard::Left(None));
    assert_eq!(a.sent(), [r#"Remove("devbox")"#]);
    assert!(!a.w.there("hubs.ask") && a.w.rt.state.toast.is_some());
}

#[test]
fn of_several_each_is_named_shown_and_removed_by_itself() {
    let mut a = account(true, &["Home", "Acme"]);
    assert!(a.says("Name on Home") && a.says("Your devices on Home"));
    assert!(!a.w.there("hubs.home.show"));
    a.w.click("hubs.acme.show");
    assert_eq!(a.sent(), [r#"Switch("acme")"#]);
    // Name and color, then Remove: it isn't on show, so there is nothing else to ask of it.
    a.pick("acme", 1);
    assert!(a.says("Remove Acme?"));
    a.w.click("hubs.ask.sure");
    assert_eq!(a.sent(), [r#"Remove("acme")"#]);
}

#[test]
fn a_workspaces_name_and_color_are_saved_as_they_change() {
    let mut a = account(false, &["Home", "Acme"]);
    a.pick("acme", 0);
    a.w.press(&[Key::End]);
    a.w.types(" Inc");
    a.w.press(&[Key::Enter]);
    assert_eq!(a.sent(), [r#"Label { id: "acme", name: Some("Acme Inc"), color: None }"#]);
    a.apply(Event::Labelled("acme".into(), Some(no("Too long."))));
    assert!(a.says("Too long."));
    a.w.press(&[Key::Escape]);
    assert!(!a.says("Too long.") && a.sent().is_empty() && a.w.mine().open);
    a.w.click("hubs.color.rose");
    assert_eq!(a.sent(), [r#"Label { id: "acme", name: None, color: Some("rose") }"#]);
    a.w.click("settings.back");
    assert!(a.w.there("hubs.acme.more"));
}

#[test]
fn offline_keeps_what_was_read_and_nothing_can_be_done_to_it() {
    let mut a = account(true, &["Devbox"]);
    a.apply(away());
    assert!(a.w.there("device.phone") && a.says("Connecting"));
    a.w.click("device.phone.out");
    a.w.click("devices.pair");
    assert!(a.sent().is_empty() && !a.w.there("device.out") && !a.w.there("devices.pairing"));
}

#[test]
fn a_read_that_failed_is_tried_again() {
    let mut a = account(true, &["Devbox"]);
    a.hears(Heard::Devices(Err(no("It is busy."))));
    assert!(a.says("Couldn't read your devices: It is busy.") && a.w.there("device.phone"));
    a.w.click("again.your devices");
    assert_eq!(a.sent(), ["Ask(Settings(Devices))"]);
}

/// With the person known and one workspace, the search offers more: each is on the page.
#[test]
fn every_setting_of_an_account_the_search_offers_is_there() {
    let a = account(true, &["Devbox"]);
    let row = super::pages::row_of(Page::Account);
    for find in row.finds.iter().filter(|f| (f.shows)(&a.w.rt.state)) {
        assert!(a.w.there(find.key), "no {}", find.key);
    }
    for key in ["general.name", "hubs.hub", "hubs.add", "devices"] {
        assert!(row.finds.iter().any(|f| f.key == key && (f.shows)(&a.w.rt.state)), "{key}");
    }
}

/// The ring is the keyboard's: no field wears one while the sheet itself has it.
#[test]
fn nothing_in_the_sheet_is_inside_what_has_the_keyboard_at_first() {
    let a = account(true, &["Devbox"]);
    let all = a.w.rt.elements();
    let held = all.iter().find(|e| e.focused).expect("the sheet has it");
    assert_eq!(held.key.as_deref(), Some("settings.held"));
    let within = format!("{}/", held.path);
    assert!(!all.iter().any(|e| e.path.starts_with(&within)));
}

/// A press takes the keyboard from where it was, and no field may have it for that: the search least of all.
#[test]
fn a_press_with_the_pointer_gives_the_search_no_ring() {
    let mut a = hosted(None);
    for key in ["settings.inside", "devices.pair", "hubs.account.in"] {
        a.w.click(key);
        assert_ne!(a.w.focused().as_deref(), Some("settings.search"), "{key}");
    }
}

/// Sign in and Cancel are one to the keyboard: it stays where it was pressed.
#[test]
fn the_keyboard_stays_on_sign_in_while_the_browser_has_it() {
    let mut a = hosted(None);
    for _ in 0..40 {
        if a.w.focused().as_deref() == Some("hubs.account.in") {
            break;
        }
        a.w.press(&[Key::Tab]);
    }
    a.w.press(&[Key::Enter]);
    a.apply(waiting());
    assert_eq!(a.w.focused().as_deref(), Some("hubs.account.in"));
    a.w.press(&[Key::Enter]);
    assert_eq!(a.sent(), ["SignIn", "SignInCancel"]);
}

/// In fleetd cloud as Sam, in its workspace Acme and one of Sam's own.
fn hosted(email: Option<&str>) -> Account {
    let mut a = account(false, &["Home", "Acme"]);
    a.w.rt.state.workspaces[1].cloud = email.is_some();
    a.apply(Event::Cloud {
        available: true,
        email: email.map(Into::into),
    });
    a
}

fn arrived(invited: &[&str], can_make: bool) -> Event {
    let one = |name: &&str| Invitation {
        name: (*name).into(),
        invited_by: Some("ada@example.com".into()),
        role: "admin".into(),
    };
    Event::SignIn(SignInStep::Arrived {
        email: "sam@example.com".into(),
        invitations: invited.iter().map(one).collect(),
        can_make,
    })
}

fn waiting() -> Event {
    Event::SignIn(SignInStep::Waiting {
        url: "https://accounts.example.com".into(),
    })
}

const SAM: Option<&str> = Some("sam@example.com");

#[test]
fn a_build_without_fleetd_cloud_says_nothing_of_it() {
    let mut a = account(false, &["Home"]);
    assert!(!a.w.there("hubs.account.signin"));
    a.apply(Event::Cloud {
        available: false,
        email: None,
    });
    assert!(!a.w.there("hubs.account.signin") && search(&a.w.rt.state, "gdpr").is_empty());
}

#[test]
fn every_setting_of_the_fleetd_account_the_search_offers_is_there() {
    for (email, delete) in [(None, false), (SAM, true)] {
        let a = hosted(email);
        for (key, there) in [("hubs.account.signin", true), ("hubs.account.delete", delete)] {
            assert_eq!(a.w.there(key), there, "{key}");
            let hits = search(&a.w.rt.state, "fleetd account");
            assert_eq!(hits.iter().any(|h| h.key() == key), there, "{key}");
        }
    }
}

#[test]
fn signing_in_goes_on_in_the_browser_asks_of_each_invitation_and_connects() {
    let mut a = hosted(None);
    assert!(a.says("Not signed in."));
    a.w.click("hubs.account.in");
    assert_eq!(a.sent(), ["SignIn"]);
    a.apply(waiting());
    assert!(a.says("Continue in your browser.") && a.says("Cancel"));

    a.apply(arrived(&["Acme", "Northwind"], false));
    assert!(a.says("ada@example.com invited you to Acme") && a.says("as an admin"));
    a.w.click("hubs.account.later");
    assert!(a.says("invited you to Northwind") && a.sent().is_empty());
    a.w.click("hubs.account.join");
    assert_eq!(a.sent(), ["SignInFinish { join: [1], make: false }"]);
    assert!(a.says("Connecting your workspaces") && !a.w.there("hubs.account.asks"));
}

/// Today's app stands still here: nothing on the page says that the account is in no workspace.
#[test]
fn an_account_in_no_workspace_is_asked_whether_to_make_one() {
    let mut a = hosted(None);
    a.w.click("hubs.account.in");
    a.apply(arrived(&[], true));
    assert!(a.says("No workspace yet"));
    a.sent();
    a.w.click("hubs.account.make");
    assert_eq!(a.sent(), ["SignInFinish { join: [], make: true }"]);
}

#[test]
fn a_sign_in_ends_with_the_page_it_was_begun_on() {
    let mut a = hosted(None);
    a.w.click("hubs.account.in");
    a.apply(waiting());
    a.w.click("hubs.account.in");
    assert_eq!(a.sent(), ["SignIn", "SignInCancel"]);
    a.w.click("hubs.account.in");
    a.w.click("page.General");
    assert_eq!(a.sent(), ["SignIn", "SignInCancel"]);
    // The browser came back all the same: nobody would see what it asks.
    a.apply(arrived(&["Acme"], false));
    assert_eq!(a.sent(), ["SignInDrop"]);
    a.w.click("page.Account");
    assert!(a.w.there("hubs.account.in") && !a.w.there("hubs.account.asks"));
}

/// Another workspace on show takes the sheet with it, and the sign-in begun there is still on its way.
#[test]
fn what_a_sign_in_asks_is_dropped_where_nobody_sees_it() {
    let mut a = hosted(None);
    a.w.click("hubs.account.in");
    a.w.rt.state.screens.settings.open = false;
    a.sent();
    a.apply(arrived(&["Acme"], false));
    assert_eq!(a.sent(), ["SignInDrop"]);
}

#[test]
fn a_sign_in_that_failed_says_why_and_can_be_tried_again() {
    let mut a = hosted(None);
    a.w.click("hubs.account.in");
    a.apply(Event::SignIn(SignInStep::Failed(no("The page expired."))));
    assert!(a.says("The page expired."));
    a.sent();
    a.w.click("hubs.account.in");
    assert_eq!(a.sent(), ["SignIn"]);
    assert!(!a.says("The page expired."));
}

#[test]
fn signing_out_asks_first_and_names_what_goes() {
    let mut a = hosted(SAM);
    assert!(a.says("fleetd hosts Acme for this account."));
    a.w.click("hubs.account.out");
    assert!(a.says("signs out of Acme and stops"));
    a.w.press(&[Key::Escape]);
    assert!(a.sent().is_empty() && !a.w.there("hubs.account.out.ask") && a.w.mine().open);
    a.w.click("hubs.account.out");
    a.w.click("hubs.account.out.sure");
    assert_eq!(a.sent(), ["AccountOut"]);
    assert!(a.says("Signing out"));
    // Its row waits, and so does the account's end.
    a.w.click("hubs.account.out");
    a.w.click("hubs.account.delete.ask");
    assert!(a.sent().is_empty() && !a.w.there("hubs.account.deleting"));
    a.w.rt.state.workspaces.pop();
    a.apply(Event::Cloud {
        available: true,
        email: None,
    });
    assert!(a.w.there("hubs.account.in") && !a.w.there("hubs.account.delete"));
}

fn takes(blocked: &[&str]) -> AccountTakes {
    let one = |name: &str, plan: Option<&str>, credits, paid| Taken {
        name: name.into(),
        plan: plan.map(Into::into),
        credits,
        refundable: credits > 0,
        paid: Some(paid),
    };
    AccountTakes {
        deletes: vec![one("Acme", Some("solo"), 1_205, true), one("Lab", None, 0, false)],
        leaves: vec!["North".into(), "South".into(), "West".into()],
        blocked: blocked.iter().map(|n| (*n).into()).collect(),
    }
}

#[test]
fn the_account_goes_only_with_its_address_typed_back() {
    let mut a = hosted(SAM);
    let sure = "hubs.account.delete.sure";
    a.w.click("hubs.account.delete.ask");
    assert_eq!(a.sent(), ["AccountLook"]);
    assert!(a.says("Loading") && !a.w.there("hubs.account.typed"));
    a.w.click(sure);
    a.apply(Event::AccountTakes(Ok(takes(&[]))));
    for line in [
        "You leave North, South and West.",
        "Acme and Lab are deleted with it, as you're their only member",
        "Your plan on Acme stops now",
        "$12.05 of credits left on Acme will be lost.",
        "support@fleetd.dev",
        "Download your invoices",
        "Your sign-in and its history are erased.",
    ] {
        assert!(a.says(line), "{line}");
    }
    a.w.click("hubs.account.typed");
    a.w.types("sam@example.co");
    a.w.press(&[Key::Enter]);
    a.w.click(sure);
    assert!(a.sent().is_empty(), "not the address");
    a.w.click("hubs.account.typed");
    a.w.press(&[Key::End]);
    a.w.types("M ");
    a.w.click(sure);
    assert_eq!(a.sent(), [r#"AccountDelete("sam@example.coM")"#]);
    // Under way it can't be closed, nor sent twice.
    a.w.press(&[Key::Escape]);
    a.w.click(sure);
    assert!(a.says("Deleting") && a.sent().is_empty());
    a.apply(Event::AccountDeleted(Some(no("fleetd is busy."))));
    assert!(a.says("fleetd is busy.") && a.w.there(sure));
    a.w.click(sure);
    a.apply(Event::AccountDeleted(None));
    assert!(!a.w.there(sure));
    assert!(a.says("Your fleetd account is deleted"));
}

#[test]
fn an_only_owner_is_told_what_to_do_first() {
    let mut a = hosted(SAM);
    a.w.click("hubs.account.delete.ask");
    a.apply(Event::AccountTakes(Ok(takes(&["Acme"]))));
    assert!(a.says("only owner of Acme, which has other members"));
    assert!(!a.w.there("hubs.account.typed") && !a.says("You leave North"));
    // Read anew at each opening.
    a.w.click("hubs.account.delete.cancel");
    a.sent();
    a.w.click("hubs.account.delete.ask");
    assert!(a.says("Loading") && !a.says("only owner of Acme"));
    assert_eq!(a.sent(), ["AccountLook"]);
    a.apply(Event::AccountTakes(Err(no("fleetd took too long."))));
    assert!(a.says("fleetd took too long.") && !a.w.there("hubs.account.typed"));
}

#[test]
fn adding_a_workspace_shows_the_form_with_a_way_back_also_while_offline() {
    let mut a = account(false, &["Devbox"]);
    let form = |a: &Account| a.w.there("signin.another") && a.w.there("signin.keep");
    a.w.click("hubs.add.new");
    assert!(form(&a) && !a.w.mine().open);
    a.w.press(&[Key::Escape]);
    assert!(!a.w.there("signin.another"));
    assert_eq!(crate::screens::shown(&a.w.rt.state), Screen::Chat);
    // Away, with none of its bots kept here: the form still opens, not the page about the trouble.
    show(&mut a.w.rt.state, Page::Account);
    a.w.rt.invalidate();
    a.w.frames();
    a.w.click("hubs.add.new");
    a.w.rt.state.bots.clear();
    a.w.rt.state.screens.trouble = Default::default();
    a.apply(away());
    assert!(form(&a));
    a.w.click("signin.keep");
    assert_eq!(crate::screens::shown(&a.w.rt.state), Screen::Trouble);
}
