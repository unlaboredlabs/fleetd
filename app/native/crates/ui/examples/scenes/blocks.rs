//! A conversation with one of everything a message can hold, none of which today's fixtures have.

use link::calls;
use link::json::Json;
use link::model::*;
use link::wire::Wire;
use rune::{Cx, El, col};
use ui::{State, theme};

use crate::fixture;

fn at(minutes: i64, s: &State) -> i64 {
    s.shell.now.unwrap_or(0) - minutes * 60_000
}

fn says(s: &State, before: i64, text: &str) -> Message {
    Message {
        author: Author::Lead,
        text: text.into(),
        at: at(before, s),
        ..Message::default()
    }
}

fn mine(s: &State, before: i64, text: &str) -> Message {
    Message {
        author: Author::Human,
        mine: true,
        ..says(s, before, text)
    }
}

fn sends(s: &State, before: i64, blocks: Vec<Block>) -> Message {
    let part = |b| Part {
        block: Some(b),
        ..Part::default()
    };
    Message {
        parts: blocks.into_iter().map(part).collect(),
        ..says(s, before, "")
    }
}

/// Shows `messages` after a day of their own, in place of the fixture's.
fn chat(messages: impl Fn(&State) -> Vec<Message>) -> State {
    let mut s = fixture::load("typical", "storefront");
    if let Some(b) = s.bots.iter_mut().find(|b| Some(&b.id) == s.open.as_ref()) {
        b.working = false;
        b.agents = 0;
    }
    let bot = s.open.clone().unwrap();
    let mut messages = messages(&s);
    for (i, m) in messages.iter_mut().enumerate() {
        if m.id.is_empty() {
            m.id = format!("b{i}");
            m.seq = i as u64 + 1;
        }
    }
    s.messages.clear();
    s.apply(Event::Page {
        bot,
        messages,
        more: false,
    });
    s
}

/// Messages that name others, and what the composer can name.
fn names(s: &mut State) {
    let bots = s
        .bots
        .iter()
        .filter(|b| s.open.as_ref() != Some(&b.id))
        .map(|b| Mention {
            who: Named::Bot(b.id.clone()),
            name: b.title.clone(),
        });
    let bots: Vec<Mention> = bots.collect();
    let person = |id: &str, name: &str| Mention {
        who: Named::Person(id.into()),
        name: name.into(),
    };
    let me = person("noor", "Noor");
    let (first, second) = (bots[0].clone(), bots[1].clone());
    *s = chat(|s| {
        let human = |before, text: &str| Message {
            author: Author::Human,
            person: Some(Person {
                id: "mira".into(),
                name: "Mira Sol".into(),
                picture: None,
            }),
            ..says(s, before, text)
        };
        let named = |all: &[&Mention], m: Message| Message {
            mentions: all.iter().map(|m| (*m).clone()).collect(),
            ..m
        };
        let words = format!(
            "@{} and @{}: the receipts change today. @Mira Sol knows why.",
            first.name, second.name
        );
        let Named::Bot(from) = &first.who else {
            return Vec::new();
        };
        let origin = Origin {
            bot: from.clone(),
            title: first.name.clone(),
            message: "m1".into(),
        };
        vec![
            named(
                &[&first, &second, &person("mira", "Mira Sol")],
                mine(s, 9, &words),
            ),
            named(
                &[&me],
                human(
                    8,
                    &format!("@{} can you look at the totals before we ship?", me.name),
                ),
            ),
            named(
                &[&first],
                human(
                    7,
                    &format!(
                        "I asked @{} as well, `@{}` in code stays words.",
                        first.name, first.name
                    ),
                ),
            ),
            says(
                s,
                6,
                "T5 finished and `T9` reviews it now. **W8** has one agent left, T41 waits for the totals.",
            ),
            Message {
                from: Some(Box::new(origin.clone())),
                ..human(2, "Is the new date format live for receipts?")
            },
            Message {
                from: Some(Box::new(origin)),
                by: Some(format!("Lead of {}", first.name)),
                author: Author::Agent,
                ..says(s, 1, "It is on the order page too.")
            },
        ]
    });
    s.me.id = "noor".into();
    s.features.push("chat_mentions".into());
    let titles = [
        ("T5", "Write the share route and its tests"),
        ("T9", "Review the share route"),
        ("W8", "Receipts in the new date format"),
        ("T41", "Recount the totals of orders in two currencies"),
    ];
    let titles = titles.map(|(id, title)| (id.into(), title.into())).to_vec();
    s.apply(Event::Heard(calls::Heard::Plan(calls::plan::Heard::Names(
        titles,
    ))));
    let bot = s.open.clone().unwrap();
    let one = |is: Mention| calls::names::One { is, picture: None };
    let people = ["Ada Lovelace", "Bao Nguyen", "Mira Sol"].map(|n| person(n, n));
    let all = bots.into_iter().chain(people).map(one).collect();
    s.apply(Event::Heard(calls::Heard::Names(
        calls::names::Heard::Names(bot.clone(), all),
    )));
    let skill = |(name, about): (&str, &str)| calls::names::Skill {
        name: name.into(),
        about: about.into(),
    };
    let skills = [
        (
            "release-notes",
            "Turns merged pull requests into notes a customer can read",
        ),
        (
            "receipts",
            "How receipts are numbered, dated and sent, with the rules for refunds and for orders in two currencies",
        ),
        ("tone", "How we write"),
    ];
    let skills = skills.map(skill).to_vec();
    s.apply(Event::Heard(calls::Heard::Names(
        calls::names::Heard::Skills(bot, skills),
    )));
}

const WORDS: &str = "## What changed\nThe **receipt** job now reads `STORE_TZ` and *falls back* to UTC, \
see [the run](https://example.com/run). ~~Two~~ One email is left:\n\n1. Invoice, sent by `mailer.send()`\n2. Reminder\n   - only on Mondays\n\
\x20  - never twice\n\n- [x] Date format\n- [ ] Currency\n\n> Keep receipts in English for now.\n\n```ts\nexport async function total(cart: Cart) \
{\n  // Tax is added at checkout\n  const sum = cart.items.reduce((a, i) => a + i.price * i.count, 0);\n  \
return { sum, currency: \"EUR\" };\n}\n```\n\n| Check | Before | After |\n|---|---:|---:|\n| Unit | 41 s | 12 s |\n| e2e (webkit) \
| 6 m 02 s | 1 m 48 s |\n";

fn words(s: &State) -> Vec<Message> {
    let person = |name: &str| {
        Some(Person {
            id: name.into(),
            name: name.into(),
            picture: None,
        })
    };
    let mut quoted = mine(s, 7, "Take the first one");
    quoted.reply_to = Some(Quote {
        id: "b0".into(),
        part: 0,
        text: "What changed: the receipt job now reads STORE_TZ".into(),
        by: Some("storefront".into()),
    });
    let mut took = says(s, 6, "Done, it's on main.");
    took.took = 200_000;
    vec![
        says(s, 10, WORDS),
        mine(s, 9, "👍"),
        mine(
            s,
            8,
            "In `ops/mail.ts` too? Look at https://example.com/a-very-long-address/that-goes-on/and-on/until-it-has-to-break",
        ),
        Message {
            person: person("Mira Sol"),
            ..Message {
                author: Author::Human,
                ..says(s, 8, "I can take the reminder one.")
            }
        },
        quoted,
        took,
        says(
            s,
            5,
            "تم دمج طلب السحب `#42` والاختبارات ناجحة.\n\n合并已完成，所有测试通过 🎉 — 発送メールは日本語のままです。",
        ),
        Message {
            author: Author::Other("system".into()),
            ..says(s, 4, "The model was changed to Opus.")
        },
        Message {
            relay: Some(Relay::From),
            by: Some("checkout".into()),
            ..says(s, 3, "Is the new date format live?")
        },
        Message {
            relay: Some(Relay::To),
            by: Some("billing".into()),
            ..says(s, 3, "Receipts change today.")
        },
        Message {
            failed: Some("the hub can't be reached".into()),
            client_id: Some("c1".into()),
            id: "c1".into(),
            ..mine(s, 1, "Ship it when it's green")
        },
        Message {
            client_id: Some("c2".into()),
            id: "c2".into(),
            ..mine(s, 0, "and tell billing")
        },
    ]
}

const PATCH: &str = "@@ -12,7 +12,8 @@ export function receipt(order: Order)\n   const at = order.paidAt;\n-  const day = at.toLocaleDateString();\n\
\x2b  const zone = process.env.STORE_TZ ?? \"UTC\";\n+  const day = format(at, \"d MMM yyyy\", { timeZone: zone });\n   return { day, total: order.total };\n }\n";

fn cards(s: &State) -> Vec<Message> {
    let row = |cells: [&str; 4]| cells.map(String::from).to_vec();
    let file = |path: &str, added, removed| DiffFile {
        path: path.into(),
        added,
        removed,
        patch: PATCH.into(),
    };
    let item = |text: &str, done, active| CheckItem {
        text: text.into(),
        done,
        active,
    };
    let sheet = |name: &str, bytes| File {
        attachment: name.into(),
        name: name.into(),
        mime: "text/csv".into(),
        bytes,
    };
    vec![
        Message {
            files: vec![sheet("orders.csv", 4_310)],
            ..mine(s, 9, "Where are we?")
        },
        sends(
            s,
            8,
            vec![
                Block::Pr {
                    repo: "acme/storefront".into(),
                    number: 42,
                    changes: false,
                    title: "Receipts use the store's own time zone".into(),
                },
                Block::Agent {
                    id: "T701".into(),
                    thread: false,
                },
                Block::File {
                    file: sheet("receipts-december.csv", 48_200),
                    caption: String::new(),
                },
                Block::Checklist {
                    title: "Receipts".into(),
                    items: vec![
                        item("Read the store's time zone", true, false),
                        item("Change the invoice email", false, true),
                        item("Tell billing", false, false),
                    ],
                },
            ],
        ),
        sends(
            s,
            7,
            vec![
                Block::Table {
                    title: "Slowest checks".into(),
                    columns: ["Check", "Runs", "Median", "Worst"]
                        .map(String::from)
                        .into(),
                    rows: vec![
                        row(["e2e (webkit)", "212", "1 m 48 s", "6 m 02 s"]),
                        row(["e2e (chromium)", "214", "1 m 12 s", "2 m 40 s"]),
                        row(["unit", "1,204", "12 s", "41 s"]),
                    ],
                },
                Block::Diff {
                    title: String::new(),
                    files: vec![
                        file("src/mail/receipt.ts", 2, 1),
                        file("src/mail/invoice.ts", 2, 1),
                    ],
                },
            ],
        ),
        sends(
            s,
            6,
            vec![Block::Ask {
                question: "Send the new receipts to **every** store, or to `test-store` first?"
                    .into(),
                options: ["Every store", "test-store first", "Wait"]
                    .map(String::from)
                    .into(),
                answered: None,
            }],
        ),
    ]
}

fn charts(s: &State) -> Vec<Message> {
    let x = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map(String::from);
    let line = |name: &str, v: [f64; 7]| (name.to_string(), v.map(Some).to_vec());
    let chart = |kind, title: &str, unit: &str, stacked, horizontal| Block::Chart {
        kind,
        title: title.into(),
        unit: unit.into(),
        x: x.to_vec(),
        series: vec![
            line("Card", [310.0, 420.0, 388.0, 512.0, 690.0, 820.0, 640.0]),
            line("Invoice", [120.0, 90.0, 160.0, 140.0, 210.0, 60.0, 40.0]),
        ],
        stacked,
        horizontal,
    };
    let picture = |id: &str, width, height| Image {
        attachment: id.into(),
        name: "receipt.png".into(),
        width,
        height,
    };
    let mut strip = says(s, 3, "Before, after, and on a phone:");
    strip.images = (0..6)
        .map(|i| picture(&format!("p{}", i % 3), 900, 600))
        .collect();
    vec![
        sends(
            s,
            5,
            vec![
                chart(ChartKind::Line, "Orders a day", "", false, false),
                chart(ChartKind::Bar, "Orders a day, stacked", "", true, false),
            ],
        ),
        strip,
        sends(
            s,
            2,
            vec![
                Block::Image {
                    image: picture("p0", 900, 600),
                    caption: "The new receipt".into(),
                },
                Block::File {
                    file: File {
                        attachment: "f".into(),
                        name: "receipts-november.csv".into(),
                        bytes: 48_213,
                        mime: "text/csv".into(),
                    },
                    caption: String::new(),
                },
            ],
        ),
    ]
}

/// Pictures one after the other, from the bot and from the person.
fn strips(s: &State) -> Vec<Message> {
    let picture = |i: u8| Image {
        attachment: format!("p{i}"),
        name: format!("receipt-{i}.png"),
        width: 900,
        height: 600,
    };
    let blocks = |of: std::ops::Range<u8>| {
        let one = |i| Block::Image {
            image: picture(i),
            caption: format!("Receipt {i}"),
        };
        of.map(one).collect()
    };
    let mut mine = says(s, 4, "These two look off on my phone");
    mine.mine = true;
    mine.author = Author::Human;
    mine.images = (0..2).map(picture).collect();
    vec![mine, sends(s, 3, blocks(2..4)), sends(s, 2, blocks(4..10))]
}

/// The blocks both apps are pictured with: as the hub sends them, a message of them to a line.
fn blocks(s: &State) -> Vec<Message> {
    let json = Json::parse_str(include_str!("blocks.json")).unwrap();
    let code = says(
        s,
        1,
        "How a cart is summed:\n\n```ts\nexport async function total(cart: Cart) {\n  // Tax is added at checkout\n  \
const sum = cart.items.reduce((a, i) => a + i.price * i.count, 0);\n  return { sum, currency: \"EUR\" };\n}\n```\n\n| Check | Before | \
After |\n|---|---:|---:|\n| Unit | 41 s | 12 s |\n| e2e (webkit) | 362 s | 108 s |",
    );
    json.items()
        .unwrap()
        .map(|m| sends(s, 3, read(m)))
        .chain([code])
        .collect()
}

fn read(blocks: Json) -> Vec<Block> {
    let all = blocks.items().unwrap();
    all.map(|b| link::blocks::read(b).unwrap()).collect()
}

/// The cards of what goes on elsewhere, and what the workspace answers of it.
const LIVE: &str = include_str!("elsewhere.json");

fn live(s: &State) -> Vec<Message> {
    let chat = Json::parse_str(LIVE).and_then(|j| j.get("chat")?.items());
    let chat = chat.unwrap().enumerate();
    chat.map(|(i, m)| sends(s, 60 - 10 * i as i64, read(m)))
        .collect()
}

/// Those answers come.
fn answered(s: &mut State) {
    use link::calls::blocks::{Heard as Of, LinksOut, OpenOut, TaskOut, Way};
    use link::calls::{Heard, agents, pulls};
    let calls = Json::parse_str(LIVE).and_then(|j| j.get("calls")?.items());
    for call in calls.unwrap() {
        let input = |name: &str| call.get("input").and_then(|i| i.get(name));
        let word = |name: &str| {
            input(name)
                .and_then(Json::str)
                .unwrap_or_default()
                .into_owned()
        };
        let output = call.get("outcome").and_then(|o| o.get("output"));
        let heard = match &*call.get("tool").and_then(Json::str).unwrap() {
            "pr_get" => {
                let pull = pulls::Pull {
                    repo: word("repo"),
                    number: input("number").and_then(Json::u64).unwrap() as u32,
                };
                let one = output.and_then(pulls::One::wire).map(Box::new);
                Heard::Pulls(pulls::Heard::One(pull, one.ok_or("Not now.".into())))
            }
            "task_get" => {
                let task = output.and_then(TaskOut::wire).map(|out| out.task.into());
                let lost = call
                    .get("outcome")
                    .is_some_and(|o| o.raw().contains("not_found"));
                let trouble = Trouble::default();
                let got = if task.is_some() || lost {
                    Ok(task)
                } else {
                    Err(trouble)
                };
                Heard::Blocks(Of::Task(word("taskId"), got))
            }
            "agents_list" => {
                let rows = output.and_then(agents::AgentsIn::wire).unwrap().agents;
                Heard::Agents(agents::Heard::Agents {
                    of: None,
                    rows,
                    old: false,
                    ahead: 0,
                })
            }
            "share_links_list" => {
                // Of a page whose card isn't on show yet they don't say that it ended.
                let links = output.and_then(LinksOut::wire).unwrap().links;
                let said = Event::Heard(Heard::Blocks(Of::Links(links)));
                fixture::answers(vec![(100.0, said)]);
                continue;
            }
            _ => {
                let restartable = output.and_then(OpenOut::wire).unwrap().restartable;
                let way = Way::Stopped {
                    restartable,
                    why: None,
                };
                Heard::Blocks(Of::Opened(word("name"), Ok(way)))
            }
        };
        s.apply(Event::Heard(heard));
    }
}

/// A made-up photograph as a PNG, stored without compression.
fn png(seed: u8) -> Vec<u8> {
    const W: usize = 300;
    const H: usize = 200;
    let mut raw = Vec::with_capacity((W * 3 + 1) * H);
    for y in 0..H {
        raw.push(0);
        for x in 0..W {
            let hill = 120.0 + 30.0 * ((x as f32 / 50.0 + f32::from(seed)).sin());
            let (sky, k) = ((y as f32) < hill, (y as f32 / H as f32 * 90.0) as u8);
            raw.extend(if sky {
                [120 + k, 170 + k / 2, 230]
            } else {
                [60 + 40 * seed, 120, 90 - k / 2]
            });
        }
    }
    let crc = |data: &[u8]| {
        !data.iter().fold(!0u32, |c, b| {
            (0..8).fold(c ^ u32::from(*b), |c, _| {
                (c >> 1) ^ (0xedb8_8320 & (0u32.wrapping_sub(c & 1)))
            })
        })
    };
    let (a, b) = raw.iter().fold((1u32, 0u32), |(a, b), x| {
        let a = (a + u32::from(*x)) % 65521;
        (a, (b + a) % 65521)
    });
    let mut z = vec![0x78, 0x01];
    let blocks = raw.chunks(65535).count();
    for (i, c) in raw.chunks(65535).enumerate() {
        z.push(u8::from(i + 1 == blocks));
        z.extend((c.len() as u16).to_le_bytes());
        z.extend((!(c.len() as u16)).to_le_bytes());
        z.extend(c);
    }
    z.extend(((b << 16) | a).to_be_bytes());
    let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
    let mut put = |kind: &[u8], data: &[u8]| {
        out.extend((data.len() as u32).to_be_bytes());
        let body = [kind, data].concat();
        out.extend(&body);
        out.extend(crc(&body).to_be_bytes());
    };
    let head = [(W as u32).to_be_bytes(), (H as u32).to_be_bytes()].concat();
    put(b"IHDR", &[&head[..], &[8, 2, 0, 0, 0]].concat());
    put(b"IDAT", &z);
    put(b"IEND", &[]);
    out
}

const FOUND: &str = "Found it. The gift card came off *before* the tax was worked out, so the total and the receipt \
disagreed by a few cents, and the payment was refused.\n\n```ts\nconst due = total(cart) - giftCard.balance;\n\n\
// Never below zero: a card may hold more than the cart costs.\nreturn { due: Math.max(0, due), currency };\n```\n\n\
Two old tests had the wrong total written down. I changed those too.";

/// A morning's work, all of it made up: the picture to show people.
fn story() -> State {
    let mut s = chat(|s| {
        let merged = says(
            s,
            2,
            "Merged, and the live checkout takes gift cards again.",
        );
        vec![
            mine(
                s,
                14,
                "Checkout refuses carts with a gift card. Can you look?",
            ),
            says(s, 13, FOUND),
            sends(
                s,
                9,
                vec![Block::Pr {
                    repo: "acme/storefront".into(),
                    number: 42,
                    changes: false,
                    title: "Take the gift card off after tax".into(),
                }],
            ),
            mine(s, 8, "Nice. Ship it once the tests pass"),
            merged,
        ]
    });
    let now = s.shell.now.unwrap_or(0);
    let open = s.open.clone().unwrap_or_default();
    let bot = |i: i64, title: &str, shape: &str, color: &str, says: &str| Bot {
        id: match title {
            "Storefront" => open.clone(),
            _ => BotId {
                machine: "devbox".into(),
                project: title.into(),
            },
        },
        title: title.into(),
        shape: shape.into(),
        color: color.into(),
        preview: says.into(),
        at: now - i * 60_000,
        ..Bot::default()
    };
    let mut bots = vec![
        bot(
            2,
            "Storefront",
            "ghost",
            "purple",
            "Merged, and the live checkout takes gift cards again.",
        ),
        bot(6, "Mobile app", "kitty", "teal", "Working…"),
        bot(
            21,
            "Billing",
            "toast",
            "amber",
            "Invoices for March went out",
        ),
        bot(
            48,
            "Docs",
            "bunny",
            "pink",
            "The setup guide has pictures now",
        ),
        bot(
            95,
            "Support",
            "pebble",
            "green",
            "Four questions answered, one for you",
        ),
        bot(
            190,
            "Research",
            "ghost",
            "blue",
            "Three sources read, one still open",
        ),
    ];
    bots[1].working = true;
    bots[4].unread = 1;
    s.apply(Event::Workspaces {
        all: vec![Workspace {
            id: "acme".into(),
            name: "Acme".into(),
            ..Workspace::default()
        }],
        current: "acme".into(),
        me: Person {
            id: "sam".into(),
            name: "Sam Reed".into(),
            picture: None,
        },
    });
    s.apply(Event::Bots(bots));
    s
}

/// A picture seen large, its original read.
fn viewer(s: &mut State, at: &str) {
    *s = chat(|s| {
        let page = Image {
            attachment: "page".into(),
            name: "checkout-before.png".into(),
            width: 1440,
            height: 900,
        };
        let block = Block::Image {
            image: page,
            caption: "The checkout as it was, with the discount taken off twice".into(),
        };
        let mut all = charts(s);
        all.push(sends(s, 1, vec![block]));
        all
    });
    let page = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/page.jpg");
    let page = std::fs::read(page).expect("the picture");
    let all = (0..3).map(|i| (format!("p{i}"), png(i)));
    for (attachment, bytes) in all.chain([("page".into(), page.clone())]) {
        s.apply(Event::Image { attachment, bytes });
    }
    ui::screens::chat::viewer::open(s, at);
    let looked = link::calls::files::look("checkout-before.png", "image/png", page, 0);
    ui::screens::files::heard(
        s,
        link::calls::files::Heard::Looked {
            file: "page".into(),
            got: Ok(looked.expect("a picture")),
        },
    );
    s.screens.chat.pictures.wait();
    ui::screens::files::picture::wait(s);
}

fn simple(s: &mut State) {
    let mut bots = s.bots.clone();
    bots.iter_mut().for_each(|b| b.simple = true);
    s.apply(Event::Bots(bots));
}

/// The bot's newest message is pinned, and one more.
fn pinned(s: &mut State) {
    use link::calls::agents::{Heard, Pin};
    use link::{json::Json, wire::Wire};
    s.features.push("chat_find_pins".into());
    let bot = s.open.clone().expect("a bot");
    let newest = s
        .messages
        .iter()
        .rev()
        .filter(|m| m.seq > 0 && !m.mine)
        .take(2);
    let pins = newest.map(|m| {
        let words = m.parts.first().map_or(&m.text, |p| &p.text);
        let raw = format!(
            r#"{{"messageId":{:?},"author":"lead","text":{words:?},"createdAt":"2026-10-19T08:00:00Z",
            "pinnedAt":"2026-10-19T09:00:00Z","pinnedBy":{{"personId":"sam","name":"Sam Reed"}}}}"#,
            m.id,
        );
        Pin::wire(Json::parse(raw.as_bytes()).expect("JSON")).expect("a pin")
    });
    let pins = pins.collect();
    s.apply(Event::Heard(link::calls::Heard::Agents(Heard::Pins(
        bot,
        Ok(pins),
    ))));
}

/// One of every block, as today's app draws them in the same report.
const REPORT: &str = include_str!("report.md");

pub fn report(s: &State, cx: &mut Cx<State>) -> El {
    let wide = cx.window_size().0;
    let page = ui::screens::blocks::document(s, cx, "report@1", &REPORT.into(), wide);
    col()
        .w_full()
        .h_full()
        .fill(theme::of(cx).panel)
        .child(page)
}

pub const ALL: &[crate::Scene] = &[
    ("report", |_| crate::parts::ON.set("report")),
    ("story", |s| *s = story()),
    ("words", |s| *s = chat(words)),
    ("names", |s| {
        *s = fixture::load("typical", "storefront");
        names(s);
    }),
    ("cards", |s| {
        *s = chat(cards);
        answered(s);
    }),
    ("pinned", |s| {
        *s = fixture::load("typical", "storefront");
        pinned(s);
    }),
    ("simple", |s| {
        *s = chat(blocks);
        simple(s);
    }),
    ("simple-empty", |s| {
        *s = chat(|_| Vec::new());
        simple(s);
    }),
    ("blocks", |s| *s = chat(blocks)),
    ("elsewhere", |s| {
        *s = chat(live);
        answered(s);
    }),
    ("elsewhere-reading", |s| *s = chat(live)),
    ("charts", |s| {
        *s = chat(charts);
        for i in 0..3 {
            s.apply(Event::Image {
                attachment: format!("p{i}"),
                bytes: png(i),
            });
        }
        s.screens.chat.pictures.wait();
    }),
    ("strips", |s| {
        *s = chat(strips);
        for i in 0..10 {
            s.apply(Event::Image {
                attachment: format!("p{i}"),
                bytes: png(i % 3),
            });
        }
        s.screens.chat.pictures.wait();
    }),
    ("viewer", |s| viewer(s, "page")),
    ("viewer-strip", |s| viewer(s, "p1")),
    ("viewer-loading", |s| {
        viewer(s, "page");
        ui::screens::chat::viewer::open(s, "p0");
        s.screens.chat.pictures = Default::default();
    }),
    ("empty", |s| *s = chat(|_| Vec::new())),
];
