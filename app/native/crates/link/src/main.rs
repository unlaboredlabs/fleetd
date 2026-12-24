//! The link without an interface, to run and test on its own: commands in, one a line, and what the link says out.
//!
//!   fleetd-link <folder> [--json|--quiet]
//!                                    the folder its files are in; the commands are in `command` below. With --json
//!                                    each line out is an object, whole messages in it, for qa/link.ts to read; with
//!                                    --quiet it says only when a page has come, for qa/bench.ts
//!   fleetd-link keys-check [--leave] a made-up key into this computer's keychain, back, and out of it again
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::mpsc::channel;
use std::time::Instant;

use link::json::Obj;
use link::model::{BotId, Command, Conn, Event, Message, Say, Upload};

fn main() {
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some("keys-check") => {
            let leave = args.next().as_deref() == Some("--leave");
            println!("{}", link::keys::check(leave));
        }
        Some(dir) if !dir.starts_with('-') => {
            let print = match args.next().as_deref() {
                Some("--json") => json,
                Some("--quiet") => quiet,
                _ => say,
            };
            talk(dir.into(), print);
        }
        _ => {
            eprintln!("fleetd-link <folder> | fleetd-link keys-check [--leave]");
            std::process::exit(2);
        }
    }
}

fn talk(dir: PathBuf, say: fn(Instant, &Event)) {
    let from = Instant::now();
    let stored = link::stored(&dir);
    let took = from.elapsed();
    stored.iter().for_each(|e| say(from, e));
    println!("stored in {took:?}");
    let (commands, taken) = channel();
    link::start(dir, taken, move |event| say(from, &event));
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        let mut words = line.splitn(4, ' ');
        let mut next = || words.next().unwrap_or_default().to_owned();
        match (next().as_str(), next(), next(), next()) {
            ("", ..) => {}
            ("quit", ..) => return,
            ("bytes", ..) => {
                let (down, up) = link::bytes();
                println!(r#"{{"t":"bytes","down":{down},"up":{up}}}"#);
            }
            (name, a, b, c) => match command(name, a, b, c) {
                Some(command) => drop(commands.send(command)),
                None => println!("? {name}"),
            },
        }
    }
    // With its commands at an end it goes on until it is stopped: `… < /dev/null` only listens.
    loop {
        std::thread::park();
    }
}

fn command(name: &str, a: String, b: String, c: String) -> Option<Command> {
    let bot = || {
        let (machine, project) = a.split_once('/')?;
        Some(BotId {
            machine: machine.into(),
            project: project.into(),
        })
    };
    Some(match name {
        "look" => Command::PairLook,
        "pair" => Command::Pair {
            address: a,
            code: b,
        },
        "auto" => Command::PairAuto,
        // The key's file, so that no key is ever typed here.
        "key" => Command::PairKey {
            address: a,
            key: std::fs::read_to_string(b).ok()?,
        },
        "signin" => Command::SignIn,
        "cancel" => Command::SignInCancel,
        "reopen" => Command::SignInReopen,
        "notme" => Command::SignInDrop,
        // finish 0,1 make
        "finish" => Command::SignInFinish {
            join: a.split(',').filter_map(|n| n.parse().ok()).collect(),
            make: a == "make" || b == "make",
        },
        "signout" => Command::SignOut,
        "forget" => Command::Forget,
        "remove" => Command::Remove(a),
        "accountout" => Command::AccountOut,
        "retry" => Command::Retry,
        "woke" => Command::Woke,
        "network" => Command::NetworkChanged,
        "front" => Command::Front,
        "switch" => Command::Switch(a),
        "open" => Command::Open(bot()?),
        "older" => Command::Older {
            bot: bot()?,
            before: b.parse().ok()?,
        },
        "newer" => Command::Newer {
            bot: bot()?,
            after: b.parse().ok()?,
        },
        "around" => Command::Around {
            bot: bot()?,
            message: b,
        },
        "seen" => Command::Seen {
            bot: bot()?,
            seq: b.parse().ok()?,
        },
        "stop" => Command::Stop(bot()?),
        "work" => Command::Work(bot()?),
        "image" => Command::Image { attachment: a },
        // send m/p <client id> <words>
        "send" => Command::Send {
            bot: bot()?,
            client_id: b,
            say: Say {
                text: c,
                ..Say::default()
            },
        },
        // file m/p <client id> <path>
        "file" => {
            let bytes = std::fs::read(&c).ok()?;
            let name = c.rsplit('/').next()?;
            Command::Send {
                bot: bot()?,
                client_id: b,
                say: Say {
                    files: vec![Upload {
                        mime: link::files::mime(name, &bytes)?.into(),
                        name: name.into(),
                        bytes,
                    }],
                    ..Say::default()
                },
            }
        }
        "discard" => Command::Discard {
            bot: bot()?,
            client_id: b,
        },
        _ => return None,
    })
}

fn quiet(_: Instant, event: &Event) {
    if let Event::Page { messages, .. } = event
        && !messages.is_empty()
    {
        println!("ready");
    }
}

fn say(from: Instant, event: &Event) {
    let one = |m: &Message| {
        let text: usize = m.text.len() + m.parts.iter().map(|p| p.text.len()).sum::<usize>();
        format!("#{} {} {text} bytes", m.seq, m.id)
    };
    let words = match event {
        Event::Bots(all) => {
            let first = all.first().map(|b| (&b.title, &b.preview));
            format!("Bots {} {first:?}", all.len())
        }
        Event::Page {
            bot,
            messages,
            more,
        } => {
            let ends = (messages.first().map(one), messages.last().map(one));
            format!("Page {bot} {} {ends:?} more={more}", messages.len())
        }
        Event::Message { bot, message } => {
            let more = (&message.client_id, &message.failed);
            format!("Message {bot} {} {more:?}", one(message))
        }
        Event::Image {
            attachment: name,
            bytes,
        } => format!("Image {name} {} bytes", bytes.len()),
        other => format!("{other:?}").chars().take(600).collect(),
    };
    let at = from.elapsed().as_secs_f64();
    let _ = writeln!(std::io::stdout().lock(), "{at:9.3} {words}");
}

/// The same for a program to read: what a message says is in it whole.
fn json(_: Instant, event: &Event) {
    let one = |m: &Message| {
        let mut text = m.text.clone();
        m.parts.iter().for_each(|p| text += &p.text);
        Obj::new()
            .num("seq", m.seq)
            .str("id", &m.id)
            .str("text", &text)
            .bool("whole", m.parts.is_empty())
            .maybe(m.client_id.as_deref(), |o, id| o.str("clientId", id))
            .maybe(m.failed.as_deref(), |o, why| o.str("failed", why))
            .end()
    };
    let line = |t: &str| Obj::new().str("t", t);
    let line = match event {
        Event::Conn(conn) => {
            let (at, protocol) = match conn {
                Conn::Live { protocol, .. } => ("live", Some(*protocol)),
                Conn::Offline { .. } => ("offline", None),
                Conn::Refused { .. } => ("refused", None),
                Conn::SignedOut { .. } => ("signedOut", None),
                _ => ("connecting", None),
            };
            let line = line("conn").str("at", at);
            line.maybe(protocol, |o, p| o.num("protocol", p.into()))
        }
        Event::Page { bot, messages, .. } => {
            let all: Vec<String> = messages.iter().map(one).collect();
            let line = line("page").str("bot", &bot.to_string());
            line.raw("messages", &format!("[{}]", all.join(",")))
        }
        Event::Message { bot, message } => {
            let line = line("message").str("bot", &bot.to_string());
            line.raw("message", &one(message))
        }
        Event::Bots(all) => line("bots").num("count", all.len() as u64),
        _ => return,
    };
    let _ = writeln!(std::io::stdout().lock(), "{}", line.end());
}
