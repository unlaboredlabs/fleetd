//! The smallest real fleetd window: the bots, a chat of 1,550 messages and the box to write in, from one file read
//! before the first frame. Its numbers are a floor for the app, not the app: words are plain (no markdown), and there
//! are no pictures, times, menus or hub. `BENCH_STEP=empty|text` draws an almost empty window instead, the floor under
//! this one. `BENCH_STREAM=1` streams the fixture's reply, 10 pieces a second, as a node sends them.
//! `BENCH_MARKS=1` prints when the process reached its first frames, for a system nothing can watch from outside.

#![forbid(unsafe_code)]

use std::{env, fs, thread, time::Duration};

use rune::tok::{self, type_};
use rune::{
    App, AppSpec, Cx, El, GrowthSpec, ScrollSpec, TextEdit, TextStyle, col, memo, row, text,
    text_input,
};

const BODY: TextStyle = TextStyle::new(14.0, 400.0);

struct Message {
    id: String,
    mine: bool,
    text: String,
}

#[derive(Default)]
struct State {
    step: Option<String>,
    bots: Vec<String>,
    messages: Vec<Message>,
    /// The rest of the reply, last piece first.
    reply: Vec<String>,
    draft: TextEdit,
}

fn main() {
    let main_age = rune::process_age();
    let main_at = std::time::Instant::now();
    let stream = env::var_os("BENCH_STREAM").is_some();
    let marks = env::var_os("BENCH_MARKS").is_some();
    let app = App::new(AppSpec {
        min_size: Some((900.0, 560.0)),
        ..AppSpec::new("fleetd bench", (1400.0, 900.0), first, view)
    });
    let handle = app.handle();
    app.on_ready(move |_| {
        if marks {
            let age = main_age.unwrap_or_default();
            thread::spawn(move || {
                thread::sleep(Duration::from_secs(1));
                for (name, at) in rune::marks::marks() {
                    let ms = (age + at.saturating_duration_since(main_at)).as_secs_f64() * 1000.0;
                    println!("mark {name} {ms:.1}");
                }
                println!("marks done");
            });
        }
        if stream {
            let handle = handle.clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_secs(3));
                handle.update(|s: &mut State, _| {
                    s.messages.push(Message {
                        id: "reply".into(),
                        mine: false,
                        text: String::new(),
                    })
                });
                loop {
                    thread::sleep(Duration::from_millis(100));
                    handle.update(|s: &mut State, _| {
                        if let (Some(piece), Some(last)) = (s.reply.pop(), s.messages.last_mut()) {
                            last.text.push_str(&piece);
                        }
                    });
                }
            });
        }
    })
    .run();
}

fn first() -> State {
    let mut s = State {
        step: env::var("BENCH_STEP").ok(),
        ..State::default()
    };
    let file = env::var("BENCH_CHAT").unwrap_or_default();
    let mut texts = Vec::new();
    for line in fs::read_to_string(file).unwrap_or_default().lines() {
        let Some((kind, rest)) = line.split_once('\t') else {
            continue;
        };
        let rest = rest.replace("\\n", "\n");
        match kind {
            "bot" => s.bots.push(rest),
            "text" => texts.push(rest),
            "delta" => s.reply.push(rest),
            _ => {
                let (who, at) = rest.split_once(' ').unwrap_or_default();
                let text: &String = &texts[at.parse::<usize>().unwrap_or_default()];
                s.messages.push(Message {
                    id: format!("m{}", s.messages.len()),
                    mine: who == "h",
                    text: text.clone(),
                });
            }
        }
    }
    s.reply.reverse();
    s
}

fn view(s: &State, cx: &mut Cx<State>) -> El {
    let t = tok::theme(cx.env().system_dark);
    let page = row().w_full().h_full().fill(t.bg);
    match s.step.as_deref() {
        Some("empty") => return page,
        Some("text") => {
            return page
                .center()
                .child(text("Hello, world").font(type_::TITLE).color(t.text));
        }
        _ => {}
    }
    let bots = s.bots.iter().enumerate().map(|(i, name)| {
        let row = row()
            .key(format!("bot-{i}"))
            .w_full()
            .h(52.0)
            .px(12.0)
            .gap(10.0)
            .center_y()
            .radius(8.0)
            .child(
                col()
                    .size(32.0, 32.0)
                    .radius(16.0)
                    .fill(tok::accent(i, cx.env().system_dark)),
            )
            .child(text(name.as_str()).font(BODY).color(t.text));
        if i == 0 { row.fill(t.card) } else { row }
    });
    let side = col()
        .key("bots")
        .w(280.0)
        .h_full()
        .padding(8.0)
        .gap(2.0)
        .children(bots);
    let dark = cx.env().system_dark;
    let chat = col()
        .key("chat")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: true })
        .child(
            col()
                .key("rows")
                .w_full()
                .padding(16.0)
                .gap(8.0)
                .growth(GrowthSpec::default())
                .virtual_rows(
                    s.messages.len(),
                    48.0,
                    |s: &State, i| s.messages[i].id.as_str().into(),
                    move |s: &State, i| {
                        let m = &s.messages[i];
                        memo(&m.id, (m.text.len(), dark), || bubble(m, dark))
                    },
                )
                .virtual_rows_version(0)
                .virtual_rows_append_only(),
        );
    let write = row().w_full().padding(12.0).child(
        row()
            .key("box")
            .w_full()
            .min_h(44.0)
            .px(14.0)
            .py(10.0)
            .radius(12.0)
            .fill(t.card)
            .border(1.0, t.card_border)
            .child(
                text_input(&s.draft, BODY)
                    .key("draft")
                    .w_full()
                    .color(t.text)
                    .on_edit(|s: &mut State| &mut s.draft),
            ),
    );
    page.child(side)
        .child(col().grow(1.0).h_full().min_h(0.0).child(chat).child(write))
}

fn bubble(m: &Message, dark: bool) -> El {
    let t = tok::theme(dark);
    let words = col()
        .max_w(620.0)
        .px(12.0)
        .py(8.0)
        .radius(12.0)
        .fill(t.card)
        .child(text(m.text.as_str()).font(BODY).color(t.text).wrap());
    let line = row().w_full().child(words);
    if m.mine { line.justify_end() } else { line }
}
