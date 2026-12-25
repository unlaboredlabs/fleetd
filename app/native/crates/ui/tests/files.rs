//! The Artifacts tab: what a press on a row asks for, a table picked and copied, JSON folded, and the way back.

use std::sync::Arc;
use std::sync::mpsc::{Receiver, channel};

use link::calls;
use link::calls::files::{Artifact, Ask, Heard, Listing, Sent, Summary, To, Version, look};
use link::model::{Bot, BotId, Command, Event};
use link::wire::Time;
use rune::{Env, Key, KeyEvent, Mods, Runtime};
use ui::State;
use ui::screens::files;

fn bot() -> BotId {
    BotId {
        machine: "devbox".into(),
        project: "shop".into(),
    }
}

fn version(n: u64) -> Version {
    Version {
        version: n,
        title: format!("Sweep {n}"),
        format: "md".into(),
        by: "Lead".into(),
        at: Time(1_780_000_000_000),
        bytes: 40,
    }
}

fn sent(name: &str, mime: &str) -> Sent {
    Sent {
        id: format!("id.{name}"),
        name: name.into(),
        mime: mime.into(),
        bytes: 40,
        at: Time(1_780_000_000_000),
    }
}

type Window = (Runtime<State>, Receiver<Command>);

fn window() -> Window {
    let (link, asked) = channel();
    let mut s = State {
        link: Some(link),
        ..State::default()
    };
    s.apply(Event::Bots(vec![Bot {
        id: bot(),
        title: "Shop".into(),
        ..Bot::default()
    }]));
    s.apply(Event::Opened(bot()));
    let all = Listing {
        artifacts: vec![Summary {
            name: "sweep".into(),
            newest: version(2),
        }],
        files: vec![
            sent("stock.csv", "text/csv"),
            sent("terms.zip", "application/zip"),
            sent("shop.json", "text/plain"),
        ],
    };
    let all = Ok(Arc::new(all));
    files::heard(&mut s, Heard::Listed { bot: bot(), all });
    let mut rt = Runtime::new(s, files::tab, (600.0, 500.0), Env::new(false, 1.0));
    frames(&mut rt);
    (rt, asked)
}

fn frames(rt: &mut Runtime<State>) {
    thread_local!(static AT: std::cell::Cell<f64> = const { std::cell::Cell::new(0.0) });
    for _ in 0..3 {
        AT.set(AT.get() + 0.5);
        rt.frame(AT.get());
    }
}

fn press(rt: &mut Runtime<State>, key: &str) {
    let [x, y, w, h] = rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0;
    click(rt, x + w / 2.0, y + h / 2.0);
}

fn click(rt: &mut Runtime<State>, x: f32, y: f32) {
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    frames(rt);
}

fn asked(from: &Receiver<Command>) -> Vec<Ask> {
    let mine = |c| match c {
        Command::Ask(calls::Ask::Files(ask)) => Some(ask),
        _ => None,
    };
    from.try_iter().filter_map(mine).collect()
}

fn looked(rt: &mut Runtime<State>, name: &str, mime: &str, bytes: &str) {
    let got = Ok(look(name, mime, bytes.into(), 0).expect("it reads"));
    let file = format!("id.{name}");
    files::heard(&mut rt.state, Heard::Looked { file, got });
    rt.invalidate();
    frames(rt);
}

fn key(rt: &mut Runtime<State>, key: Key, shift: bool) {
    let mods = Mods {
        shift,
        ..Mods::default()
    };
    rt.key(KeyEvent { key, mods });
    frames(rt);
}

fn copied(rt: &mut Runtime<State>) -> String {
    let mods = Mods {
        cmd: true,
        ..Mods::default()
    };
    let key = Key::Command('c');
    rt.key(KeyEvent { key, mods });
    frames(rt);
    rt.take_copy_request().expect("a copy").to_string()
}

#[test]
fn a_report_opens_and_goes_back_to_an_older_version() {
    let (mut rt, from) = window();
    press(&mut rt, "a.sweep");
    assert!(
        matches!(&asked(&from)[..], [Ask::Artifact { name, version: None, .. }] if name == "sweep")
    );
    assert!(files::wide(&rt.state));
    let got = Artifact {
        name: "sweep".into(),
        this: version(2),
        content: "# Done\n\nAll *current*.".into(),
        versions: vec![version(2), version(1)],
    };
    let heard = Heard::Artifact {
        bot: bot(),
        name: "sweep".into(),
        version: None,
        got: Ok(Arc::new(got)),
    };
    files::heard(&mut rt.state, heard);
    rt.invalidate();
    frames(&mut rt);
    press(&mut rt, "files.version");
    assert!(
        rt.state
            .menu
            .as_ref()
            .is_some_and(|m| m.is_at("files.version"))
    );

    files::open_report(&mut rt.state, bot(), "sweep".into(), Some(1));
    rt.invalidate();
    frames(&mut rt);
    // The one that was on show stays until the other is here.
    assert!(rt.presented("files.version").is_some());
    assert!(matches!(
        &asked(&from)[..],
        [Ask::Artifact {
            version: Some(1),
            ..
        }]
    ));

    press(&mut rt, "files.back");
    assert!(matches!(asked(&from)[..], [Ask::Left]));
    assert!(rt.presented("a.sweep").is_some());
    assert_eq!(files::count(&rt.state), Some(4));
}

#[test]
fn what_the_window_cant_show_goes_to_its_own_app_once() {
    let (mut rt, from) = window();
    press(&mut rt, "f.id.terms.zip");
    press(&mut rt, "f.id.terms.zip");
    assert!(
        matches!(&asked(&from)[..], [Ask::Take { name, to: To::Open, .. }] if name == "terms.zip")
    );
    assert!(!files::wide(&rt.state));
}

#[test]
fn save_stands_where_the_time_was() {
    let (rt, _asked) = window();
    let [x, _, w, _] = rt.presented("f.id.stock.csv").expect("a row").0;
    let [save, _, wide, _] = rt.presented("save.id.stock.csv").expect("its button").0;
    assert_eq!(save + wide, x + w - 6.0);
}

#[test]
fn a_file_is_let_go_when_a_report_takes_its_place() {
    let (mut rt, from) = window();
    press(&mut rt, "f.id.stock.csv");
    asked(&from);
    files::open_report(&mut rt.state, bot(), "sweep".into(), None);
    let asks = asked(&from);
    assert!(
        matches!(&asks[..], [Ask::Close(id), Ask::Artifact { .. }] if id == "id.stock.csv"),
        "{asks:?}"
    );
}

#[test]
fn a_table_is_picked_as_in_a_spreadsheet() {
    let (mut rt, from) = window();
    press(&mut rt, "f.id.stock.csv");
    assert!(matches!(&asked(&from)[..], [Ask::Look { name, .. }] if name == "stock.csv"));
    looked(
        &mut rt,
        "stock.csv",
        "text/csv",
        "city,stock\nOslo,12\nBergen,9\nVoss,4",
    );
    let [x, y, ..] = rt.presented("files.grid").expect("the table").0;
    // Two rows of heads, each of 26 points; numbers 44 wide beside them, and "city" 64.
    let at = |column: f32, row: f32| (x + 44.0 + 64.0 * column + 20.0, y + 26.0 * row + 13.0);
    let (ax, ay) = at(1.0, 2.0);
    let (bx, by) = at(1.0, 4.0);
    rt.pointer_down(ax, ay);
    rt.pointer_move(bx, by);
    rt.pointer_up(bx, by);
    frames(&mut rt);
    assert_eq!(copied(&mut rt), "12\n9\n4");
    key(&mut rt, Key::Left, true);
    assert_eq!(copied(&mut rt), "Oslo\t12\nBergen\t9\nVoss\t4");
    key(&mut rt, Key::Up, false);
    assert_eq!(copied(&mut rt), "Bergen");
    // The letter over a column takes all of it, the corner everything.
    let (cx, cy) = at(0.0, 0.0);
    click(&mut rt, cx, cy);
    assert_eq!(copied(&mut rt), "city\nOslo\nBergen\nVoss");
    click(&mut rt, x + 10.0, cy);
    assert_eq!(copied(&mut rt).lines().next(), Some("city\tstock"));
}

#[test]
fn json_folds_by_its_lines() {
    let (mut rt, _from) = window();
    press(&mut rt, "f.id.shop.json");
    let text = r#"{"name": "shop", "limits": {"most": 40}}"#;
    looked(&mut rt, "shop.json", "text/plain", text);
    let limits = format!("v{}", text.find("{\"most").expect("there"));
    let most = format!("line.v{}", text.find("40").expect("there"));
    assert!(rt.presented(&most).is_none());
    press(&mut rt, &format!("line.{limits}"));
    assert!(rt.presented(&most).is_some());
    press(&mut rt, "files.fold");
    assert!(rt.presented(&most).is_none());
    press(&mut rt, "files.unfold");
    assert!(rt.presented(&most).is_some());
}

fn web_report(rt: &mut Runtime<State>) -> Arc<Artifact> {
    press(rt, "a.sweep");
    let of = Arc::new(Artifact {
        name: "sweep".into(),
        this: Version {
            format: "html".into(),
            ..version(1)
        },
        content: "<p>Done</p>".into(),
        versions: vec![version(1)],
    });
    let heard = Heard::Artifact {
        bot: bot(),
        name: "sweep".into(),
        version: None,
        got: Ok(of.clone()),
    };
    files::heard(&mut rt.state, heard);
    rt.invalidate();
    frames(rt);
    of
}

#[test]
fn a_report_that_is_a_web_page_shows_in_the_window_where_it_can() {
    let (mut rt, _from) = window();
    files::web_with(&mut rt.state, |framed| {
        framed
            .answer(&framed.address())
            .map(|_| rune::NativeView::new())
    });
    web_report(&mut rt);
    let ([x, _, w, h], _) = rt.presented("files.web").expect("the report");
    assert!(rt.presented("files.browser").is_none());
    assert_eq!(rt.native_views().len(), 1);
    assert!(
        x == 13.0 && w == 574.0 && h > 300.0,
        "it fills the tab: {w}x{h}"
    );
    press(&mut rt, "files.back");
    assert!(rt.native_views().is_empty());
}

#[test]
fn a_report_that_is_a_web_page_opens_in_the_browser() {
    let (mut rt, from) = window();
    let of = web_report(&mut rt);
    asked(&from);
    press(&mut rt, "files.browser");
    assert!(matches!(&asked(&from)[..], [Ask::Page(asked)] if *asked == of));

    let page = |rt: &mut Runtime<State>, at: Result<String, String>| {
        files::heard(
            &mut rt.state,
            Heard::Page {
                name: "sweep".into(),
                at,
            },
        );
        rt.update_if(|s, tx| ui::poll(s, 1.0, tx));
    };
    page(&mut rt, Ok("http://127.0.0.1:4790/a/".into()));
    assert!(rt.state.toast.is_none());
    page(&mut rt, Err("No port.".into()));
    assert!(rt.state.toast.is_some());
}
