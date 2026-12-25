//! A PDF in the panel, its pages drawn by a second run of the real program: they come, their words can be picked and
//! copied, and one that brings that run down takes neither the window nor the other pages with it.

use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use link::calls::files::{Heard, Sent, look};
use link::model::{Bot, BotId, Event};
use link::wire::Time;
use rune::{Env, Key, KeyEvent, Mods, Runtime, WheelEvent};
use ui::State;
use ui::screens::files;

/// A PDF of these pages, each what it draws; `/Big` says of itself that it is a fax of 60,000 by 60,000, for
/// which there is no room.
fn pdf(pages: &[String]) -> Vec<u8> {
    let kids: Vec<String> = (0..pages.len())
        .map(|i| format!("{} 0 R", 5 + 2 * i))
        .collect();
    let mut all = vec![
        "<</Type/Catalog/Pages 2 0 R>>".to_string(),
        format!("<</Type/Pages/Count {}/Kids[{}]>>", pages.len(), kids.join(" ")),
        "<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>".into(),
        "<</Type/XObject/Subtype/Image/Width 60000/Height 60000/BitsPerComponent 1/ColorSpace/DeviceGray\
         /Filter/CCITTFaxDecode/DecodeParms<</Columns 60000>>/Length 3>>stream\nabc\nendstream".into(),
    ];
    for (i, draws) in pages.iter().enumerate() {
        let has = "<</Font<</F 3 0 R>>/XObject<</Big 4 0 R>>>>";
        let to = 6 + 2 * i;
        all.push(format!(
            "<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 500]/Resources{has}/Contents {to} 0 R>>"
        ));
        all.push(format!(
            "<</Length {}>>stream\n{draws}\nendstream",
            draws.len()
        ));
    }
    let mut out = String::from("%PDF-1.7\n");
    let mut at = Vec::new();
    for (i, object) in all.iter().enumerate() {
        at.push(out.len());
        out += &format!("{} 0 obj{object}endobj\n", i + 1);
    }
    let table = out.len();
    out += &format!("xref\n0 {}\n0000000000 65535 f \n", all.len() + 1);
    for at in at {
        out += &format!("{at:010} 00000 n \n");
    }
    out += &format!(
        "trailer<</Size {}/Root 1 0 R>>\nstartxref\n{table}\n%%EOF",
        all.len() + 1
    );
    out.into_bytes()
}

fn says(lines: &[&str]) -> String {
    let lines: String = lines
        .iter()
        .map(|l| format!("({l}) Tj 0 -30 Td "))
        .collect();
    format!("BT /F 20 Tf 40 440 Td {lines}ET")
}

/// One at a time: a check looks at what this program has started.
static ONE: Mutex<()> = Mutex::new(());

struct Window {
    rt: Runtime<State>,
    now: f64,
    _one: MutexGuard<'static, ()>,
}

impl Window {
    /// The panel with this file open, everything in sight drawn or given up on.
    fn open(bytes: Vec<u8>) -> Window {
        let one = ONE.lock().unwrap_or_else(|e| e.into_inner());
        let bot = BotId {
            machine: "devbox".into(),
            project: "shop".into(),
        };
        let mut s = State::default();
        files::pages_from(&mut s, env!("CARGO_BIN_EXE_fleetd-native").into());
        s.apply(Event::Bots(vec![Bot {
            id: bot.clone(),
            title: "Shop".into(),
            ..Bot::default()
        }]));
        s.apply(Event::Opened(bot.clone()));
        let file = Sent {
            id: "F1".into(),
            name: "terms.pdf".into(),
            mime: "application/pdf".into(),
            bytes: bytes.len() as u64,
            at: Time(1_780_000_000_000),
        };
        files::open_file(&mut s, &bot, &file);
        let got = Ok(look(&file.name, &file.mime, bytes, 0).expect("it reads"));
        files::heard(&mut s, Heard::Looked { file: file.id, got });
        let mut window = Window {
            rt: Runtime::new(s, files::tab, (600.0, 700.0), Env::new(false, 1.0)),
            now: 0.0,
            _one: one,
        };
        window.settle();
        window
    }

    fn turn(&mut self) {
        self.now += 0.5;
        let now = self.now;
        self.rt.update_if(|s, tx| ui::poll(s, now, tx));
        self.rt.frame(now);
    }

    fn settle(&mut self) {
        let end = Instant::now() + Duration::from_secs(60);
        self.rt.invalidate();
        self.turn();
        while !files::settled(&self.rt.state) {
            assert!(Instant::now() < end, "no end to it");
            std::thread::sleep(Duration::from_millis(1));
            self.turn();
        }
        for _ in 0..3 {
            self.turn();
        }
    }

    fn at(&self, key: &str) -> [f32; 4] {
        self.rt
            .presented(key)
            .unwrap_or_else(|| panic!("no {key}"))
            .0
    }

    fn has(&self, key: &str) -> bool {
        self.rt.presented(key).is_some()
    }

    fn press(&mut self, key: &str) {
        let [x, y, w, h] = self.at(key);
        assert!(y > 0.0 && y + h < 700.0, "{key} is out of sight");
        let (x, y) = (x + w / 2.0, y + h / 2.0);
        self.rt.pointer_down(x, y);
        self.rt.pointer_up(x, y);
        self.settle();
    }

    /// The point `x, y` of a page as the file counts them, from its lower left.
    fn on(&self, page: &str, x: f32, y: f32) -> (f32, f32) {
        let [left, top, w, _] = self.at(page);
        (left + x / 400.0 * w, top + (500.0 - y) / 400.0 * w)
    }

    fn command(&mut self, key: char) {
        let mods = Mods {
            cmd: true,
            ..Mods::default()
        };
        let key = Key::Command(key);
        self.rt.key(KeyEvent { key, mods });
        self.settle();
    }

    fn copied(&mut self) -> Option<String> {
        self.command('c');
        self.rt.take_copy_request().map(|c| c.to_string())
    }

    /// One key, before anything is heard of the second run.
    fn key(&mut self, key: Key, shift: bool) {
        let cmd = matches!(key, Key::Command(_));
        let mods = Mods {
            cmd,
            shift,
            ..Mods::default()
        };
        self.rt.key(KeyEvent { key, mods });
    }

    fn shows(&self, says: &str) -> bool {
        self.rt
            .elements()
            .iter()
            .any(|e| e.text.as_deref() == Some(says))
    }
}

fn three(second: String) -> Vec<u8> {
    let first = says(&["Paid by card", "in Oslo"]);
    pdf(&[first, second, says(&["Refunded in May"])])
}

#[test]
fn its_words_are_picked_and_copied() {
    let mut w = Window::open(three(says(&["Sent by post"])));
    // A press twice takes the word, a drag what it goes over, on through the next line.
    let (x, y) = w.on("pdf.page.1", 50.0, 445.0);
    for _ in 0..2 {
        w.rt.pointer_down(x, y);
        w.rt.pointer_up(x, y);
    }
    assert_eq!(w.copied().as_deref(), Some("Paid"));
    let to = w.on("pdf.page.1", 390.0, 415.0);
    w.rt.pointer_down(x - 20.0, y);
    w.rt.pointer_move(to.0, to.1);
    w.rt.pointer_up(to.0, to.1);
    assert_eq!(w.copied().as_deref(), Some("Paid by card\nin Oslo"));
    // All of it: also of the pages nobody has scrolled to.
    w.command('a');
    assert_eq!(
        w.copied().as_deref(),
        Some("Paid by card\nin Oslo\nSent by post\nRefunded in May")
    );
    w.rt.key(KeyEvent {
        key: Key::Escape,
        mods: Mods::default(),
    });
    assert_eq!(w.copied(), None);
}

#[test]
fn a_copy_ends_with_what_was_picked_for_it() {
    let mut w = Window::open(three(says(&["Sent by post"])));
    let (x, y) = w.on("pdf.page.1", 50.0, 445.0);
    w.rt.pointer_down(x, y);
    w.rt.pointer_up(x, y);
    // Shift makes it the app's own command.
    w.key(Key::Command('a'), true);
    w.settle();
    assert_eq!(w.copied(), None);
    // The words of the pages further down take a while.
    w.key(Key::Command('a'), false);
    w.key(Key::Command('c'), false);
    w.rt.frame(w.now);
    assert!(w.shows("Copying: 2 of 3 pages"));
    w.key(Key::Escape, false);
    w.rt.frame(w.now);
    assert!(w.shows("Page 1 of 3"));
    w.settle();
    w.command('a');
    assert_eq!(
        w.rt.take_copy_request().map(|c| c.to_string()),
        None,
        "nobody asked for it again"
    );
    // Only the pages that are picked count: the first, by now out of sight, and the second.
    w.rt.pointer_down(x, y);
    for key in [Key::End, Key::Up, Key::Up, Key::Up, Key::Up] {
        w.key(key, false);
        w.settle();
    }
    let (x, y) = w.on("pdf.page.2", 200.0, 10.0);
    w.rt.pointer_move(x, y);
    w.rt.pointer_up(x, y);
    w.key(Key::Command('c'), false);
    w.rt.frame(w.now);
    assert!(w.shows("Copying: 1 of 2 pages"));
}

#[test]
fn it_zooms_around_what_is_read() {
    let mut w = Window::open(three(says(&["Sent by post"])));
    let [_, top, wide, _] = w.at("pdf.page.1");
    w.rt.wheel_event(WheelEvent::new(0.0, -900.0).at(300.0, 400.0));
    w.settle();
    let [_, y, _, high] = w.at("pdf.page.2");
    let line = |y: f32, high: f32| (top + 200.0 - y) / high;
    let read = line(y, high);
    assert!((0.0..1.0).contains(&read), "{read} of the second page");
    for _ in 0..3 {
        w.press("pdf.in");
    }
    let [_, y, now, high] = w.at("pdf.page.2");
    assert_eq!(now, wide * 2.0);
    assert!(
        (line(y, high) - read).abs() < 0.05,
        "{read} {}",
        line(y, high)
    );
    w.press("pdf.fit");
    assert_eq!(w.at("pdf.page.2")[2], wide);
    // The keys still go to the pages.
    w.command('a');
    assert_eq!(
        w.copied().as_deref(),
        Some("Paid by card\nin Oslo\nSent by post\nRefunded in May")
    );
}

#[test]
fn a_page_that_brings_the_second_run_down_is_the_only_one_lost() {
    let mut w = Window::open(three("400 0 0 500 0 0 cm /Big Do".into()));
    w.rt.wheel_event(WheelEvent::new(0.0, -700.0).at(300.0, 400.0));
    w.settle();
    assert!(w.has("pdf.again.2"), "the second says so");
    assert!(!w.has("pdf.again.1") && !w.has("pdf.again.3"));
    w.press("pdf.again.2");
    assert!(w.has("pdf.again.2"), "tried again, it says so again");
    w.command('a');
    assert_eq!(
        w.copied().as_deref(),
        Some("Paid by card\nin Oslo\nRefunded in May")
    );
}

#[test]
fn what_is_no_pdf_offers_its_ways_out() {
    let w = Window::open(b"%PDF-1.7 cut short".into());
    assert!(!w.has("pdf.in"));
    assert!(w.has("files.save") && w.has("files.app"));
}

/// The runs that draw pages which this one started and that are there still.
#[cfg(target_os = "linux")]
fn runs() -> usize {
    let me = format!("PPid:\t{}\n", std::process::id());
    let all = std::fs::read_dir("/proc").expect("/proc").flatten();
    all.filter(|p| std::fs::read_to_string(p.path().join("status")).is_ok_and(|s| s.contains(&me)))
        .filter(|p| {
            std::fs::read(p.path().join("cmdline")).is_ok_and(|c| c.ends_with(b"\0--pages\0"))
        })
        .count()
}

#[cfg(target_os = "linux")]
#[test]
fn the_second_run_ends_with_the_view() {
    let mut w = Window::open(three(says(&["Sent by post"])));
    assert_eq!(runs(), 1);
    w.press("files.back");
    let end = Instant::now() + Duration::from_secs(10);
    while runs() > 0 {
        assert!(Instant::now() < end, "it is there still");
        std::thread::sleep(Duration::from_millis(10));
    }
}
