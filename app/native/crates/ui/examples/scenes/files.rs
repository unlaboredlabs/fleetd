//! The Artifacts tab alone, as wide as the window: today's app's made-up list and reports, and a file of each kind.

use std::sync::Arc;

use link::calls::files::{
    Artifact, Doc, Heard, Listing, Looked, Sent, Show, Table, To, Trouble, look,
};
use link::json::Json;
use link::model::{Author, Block, Event, File, Message, Part};
use link::wire::{Time, Wire};
use rune::{Cx, El, col};
use ui::State;
use ui::screens::files;
use ui::theme;

use crate::{Scene, fixture, parts};

pub fn view(s: &State, cx: &mut Cx<State>) -> El {
    col()
        .w_full()
        .h_full()
        .fill(theme::of(cx).panel)
        .child(files::tab(s, cx))
}

/// Today's app's own, or a file made for a bench (`bench/report.ts`).
fn published() -> String {
    std::env::var("FLEETD_FIXTURE").unwrap_or("artifacts-published".into())
}

/// What the fixture answers a call with, for the input that says `has`.
fn answer<T: Wire>(tool: &str, has: &str) -> T {
    let bytes = fixture::read(&published());
    let calls = Json::parse(&bytes)
        .and_then(|j| j.get("calls"))
        .and_then(Json::items);
    let named = |c: &Json| c.get("tool").and_then(Json::str).as_deref() == Some(tool);
    let mut calls = calls.expect("calls").filter(named);
    let call = calls.find(|c| c.get("input").is_some_and(|i| i.raw().contains(has)));
    let output = call.and_then(|c| c.get("outcome")?.get("output"));
    output.and_then(T::wire).expect("an answer")
}

fn list() -> Listing {
    let mut all: Listing = answer("artifacts_list", "");
    let at = all.files[0].at.0;
    let more = [
        (
            "orders.xlsx",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            88_120,
        ),
        ("config.json", "text/plain", 2_204),
        ("retry.rs", "text/plain", 1_310),
        ("notes.md", "text/plain", 912),
        ("deploy.log", "text/plain", 48_300),
        (
            "terms.docx",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            31_044,
        ),
        ("handbook.pdf", "application/pdf", 2_310_400),
    ];
    for (i, (name, mime, bytes)) in more.into_iter().enumerate() {
        all.files.push(Sent {
            id: format!("F{}", 20 + i),
            name: name.into(),
            mime: mime.into(),
            bytes,
            at: Time(at - (i as i64 + 2) * 9 * 3_600_000),
        });
    }
    all
}

fn start(s: &mut State) {
    *s = fixture::load(&published(), "storefront");
    parts::ON.set("files");
}

fn listed(s: &mut State, all: Result<Listing, Trouble>) {
    let bot = s.open.clone().expect("a bot");
    let all = all.map(Arc::new);
    files::heard(s, Heard::Listed { bot, all });
}

fn report(s: &mut State, name: &str, version: Option<u64>) {
    start(s);
    listed(s, Ok(list()));
    let bot = s.open.clone().expect("a bot");
    let has = version.map_or(format!("{name}\"}}"), |v| format!("\"version\":{v}"));
    let got: Artifact = answer("artifact_get", &has);
    files::open_report(s, bot.clone(), name.into(), version);
    let name = name.into();
    let got = Ok(Arc::new(got));
    files::heard(
        s,
        Heard::Artifact {
            bot,
            name,
            version,
            got,
        },
    );
}

/// Opens a file of the list, with what is read of it.
fn file(s: &mut State, name: &str, got: Option<Result<Looked, Trouble>>) {
    start(s);
    let all = list();
    let file = all
        .files
        .iter()
        .find(|f| f.name == name)
        .expect("a file")
        .clone();
    listed(s, Ok(all));
    let bot = s.open.clone().expect("a bot");
    files::open_file(s, &bot, &file);
    if let Some(got) = got {
        files::heard(s, Heard::Looked { file: file.id, got });
    }
}

fn read(s: &mut State, name: &str, bytes: Vec<u8>) {
    let all = list();
    let mime = &all
        .files
        .iter()
        .find(|f| f.name == name)
        .expect("a file")
        .mime;
    let got = look(name, mime, bytes, 0).map_err(Trouble::Says);
    file(s, name, Some(got));
}

fn csv(rows: usize) -> String {
    let steps = [
        "install",
        "typecheck",
        "lint",
        "bundle",
        "link release",
        "upload",
    ];
    let mut out = String::from("run,step,started,seconds,cached,share\n");
    for i in 0..rows {
        let step = steps[i % steps.len()];
        let seconds = 4.0 + (i * 37 % 211) as f64 / 3.0;
        let (day, minute) = (1 + i / 60 % 28, i % 60);
        let cached = if i % 4 == 0 { "yes" } else { "no" };
        let share = 3 + i * 7 % 40;
        out += &format!(
            "{},{step},2026-07-{day:02} 09:{minute:02},{seconds:.2},{cached},{share}%\n",
            4100 + i / 6
        );
    }
    out
}

fn book(s: &mut State) {
    let table = Table::delimited(&csv(40), b',', 10_000, false);
    let got = Looked {
        show: Show::Sheet,
        doc: Doc::Book {
            sheets: ["Orders", "Refunds", "By country"].map(String::from).into(),
            at: 0,
            table: table.into(),
        },
        size: 88_120,
        cut: None,
    };
    file(s, "orders.xlsx", Some(Ok(got)));
}

const JSON: &str = r#"{
  "name": "storefront",
  "version": "4.12.0",
  "private": true,
  "checkout": {"retries": 3, "timeoutMs": 12000, "currency": "EUR", "providers": ["card", "sepa"]},
  "regions": [
    {"id": "eu-west", "replicas": 3, "primary": true, "note": "Holds the orders; the others read from it"},
    {"id": "eu-north", "replicas": 2, "primary": false},
    {"id": "us-east", "replicas": 2, "primary": false}
  ],
  "limits": {"perMinute": 600, "burst": 40.5, "blocked": null},
  "owners": []
}"#;

const RUST: &str = r#"use std::time::Duration;

/// Tries again with a longer wait each time, up to `most` tries.
pub fn retry<T, E>(most: u32, mut run: impl FnMut() -> Result<T, E>) -> Result<T, E> {
    let mut wait = Duration::from_millis(250);
    for _ in 1..most {
        match run() {
            Ok(done) => return Ok(done),
            Err(_) => std::thread::sleep(wait),
        }
        wait = (wait * 2).min(Duration::from_secs(8)); // never longer than a person would wait for a page to come up again
    }
    run()
}

#[cfg(test)]
mod tests {
    #[test]
    fn it_stops_after_the_last() {
        let mut tries = 0;
        let got: Result<(), &str> = super::retry(1, || { tries += 1; Err("down") });
        assert_eq!((got, tries), (Err("down"), 1));
    }
}
"#;

const NOTES: &str = "# Release notes\n\nThe **checkout** retries a declined card once, then says why.\n\n- Refunds show the day they arrive\n- `retry()` waits at most 8 seconds\n\n```rust\nlet done = retry(3, charge)?;\n```\n";

fn log(lines: usize) -> String {
    let what = [
        "pulled image storefront:4.12.0",
        "health check passed in 412 ms",
        "moved 25% of the traffic; error rate 0.02%, p95 184 ms, nothing slower than the release before it, going on",
        "warmed 1,204 product pages",
    ];
    let one = |i: usize| {
        format!(
            "09:{:02}:{:02} {}\n",
            i / 60 % 60,
            i % 60,
            what[i % what.len()]
        )
    };
    (0..lines).map(one).collect()
}

const DOWN: &str = "The workspace took too long to answer.";

/// The chat with a card for each file and for each report its words link; one file is on its way.
fn chat(s: &mut State) {
    *s = fixture::load(&published(), "storefront");
    let all = list();
    let bot = s.open.clone().expect("a bot");
    if let Some(b) = s.bots.iter_mut().find(|b| b.id == bot) {
        b.working = false;
    }
    let file = |name: &str| {
        let f = all.files.iter().find(|f| f.name == name).expect("listed");
        File {
            attachment: f.id.clone(),
            name: f.name.clone(),
            bytes: f.bytes,
            mime: f.mime.clone(),
        }
    };
    let block = |name: &str, caption: &str| Part {
        block: Some(Block::File {
            file: file(name),
            caption: caption.into(),
        }),
        ..Part::default()
    };
    let words = |text: &str| Part {
        text: text.into(),
        ..Part::default()
    };
    let (first, second) = (&all.artifacts[0].name, &all.artifacts[1].name);
    let links = format!(
        "The sweep is done: [Dependency sweep](artifact:{first}@1), then artifact:{first}. The numbers are in artifact:{second}, and [an old one](artifact:gone) isn’t kept."
    );
    let now = s.shell.now.unwrap_or(0);
    let message = |seq: u64, mine: bool, parts: Vec<Part>, files: Vec<File>| Message {
        id: format!("c{seq}"),
        seq,
        mine,
        author: if mine { Author::Human } else { Author::Lead },
        text: parts.first().map(|p| p.text.clone()).unwrap_or_default(),
        parts,
        files,
        at: now - (20 - seq as i64) * 60_000,
        ..Message::default()
    };
    let messages = vec![
        message(
            1,
            true,
            vec![words("Here are the terms and the orders.")],
            vec![file("terms.docx"), file("orders.xlsx")],
        ),
        message(2, false, vec![words(&links)], vec![]),
        message(
            3,
            false,
            vec![
                block("build-profile.csv", "Every step of the last 80 runs"),
                block("handbook.pdf", "`Handbook.pdf`"),
                block("config.json", ""),
            ],
            vec![],
        ),
    ];
    s.messages.clear();
    let more = false;
    s.apply(Event::Page {
        bot: bot.clone(),
        messages,
        more,
    });
    let pdf = all
        .files
        .iter()
        .find(|f| f.name == "handbook.pdf")
        .expect("listed")
        .clone();
    files::take(s, &bot, &pdf, To::Open);
    let (done, total) = (1_400_000, pdf.bytes);
    files::heard(
        s,
        Heard::Taking {
            file: pdf.id,
            done,
            total,
        },
    );
    listed(s, Ok(all));
}

pub const ALL: &[Scene] = &[
    ("files-chat", chat),
    ("files-list", |s| {
        start(s);
        listed(s, Ok(list()));
    }),
    ("files-loading", start),
    ("files-empty", |s| {
        start(s);
        let none = Listing {
            artifacts: Vec::new(),
            files: Vec::new(),
        };
        listed(s, Ok(none));
    }),
    ("files-offline", |s| {
        start(s);
        listed(s, Err(Trouble::Offline));
    }),
    ("files-failed", |s| {
        start(s);
        listed(s, Err(Trouble::Says(DOWN.into())));
    }),
    ("files-report", |s| report(s, "dependency-sweep", None)),
    // In the panel of the whole window, a click on its Artifacts tab away.
    ("files-report-beside", |s| {
        report(s, "dependency-sweep", None);
        parts::ON.set("");
    }),
    ("files-report-older", |s| {
        report(s, "dependency-sweep", Some(1))
    }),
    ("files-report-html", |s| report(s, "build-times", None)),
    ("files-table", |s| {
        read(s, "build-profile.csv", csv(400).into())
    }),
    ("files-table-long", |s| {
        read(s, "build-profile.csv", csv(12_000).into())
    }),
    ("files-book", book),
    ("files-json", |s| read(s, "config.json", JSON.into())),
    ("files-code", |s| read(s, "retry.rs", RUST.into())),
    ("files-notes", |s| read(s, "notes.md", NOTES.into())),
    ("files-text", |s| read(s, "deploy.log", log(600).into())),
    ("files-picture", |s| {
        let page = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/page.jpg");
        read(
            s,
            "checkout-before.png",
            std::fs::read(page).expect("the picture"),
        );
    }),
    ("files-pdf", |s| {
        let handbook = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/handbook.pdf");
        read(
            s,
            "handbook.pdf",
            std::fs::read(handbook).expect("the handbook"),
        );
    }),
    ("files-pdf-broken", |s| {
        read(s, "handbook.pdf", b"%PDF-1.7 cut short".into())
    }),
    ("files-reading", |s| file(s, "deploy.log", None)),
    ("files-unread", |s| {
        file(s, "deploy.log", Some(Err(Trouble::Says(DOWN.into()))))
    }),
];
