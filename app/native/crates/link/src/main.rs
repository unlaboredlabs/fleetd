//! The link without an interface, to run and test on its own: commands in, one a line, and what the link says out.
//!
//!   fleetd-link <folder>             the folder its files are in; the commands are in `command` below
//!   fleetd-link keys-check [--leave] a made-up key into this computer's keychain, back, and out of it again
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::mpsc::channel;
use std::time::Instant;

use link::keys::Keys;
use link::model::{BotId, Command, Event, Message, Upload};
use link::seal::Secret;

fn main() {
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some("keys-check") => keys_check(args.next().as_deref() == Some("--leave")),
        Some(dir) if !dir.starts_with('-') => talk(dir.into()),
        _ => {
            eprintln!("fleetd-link <folder> | fleetd-link keys-check [--leave]");
            std::process::exit(2);
        }
    }
}

fn talk(dir: PathBuf) {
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
            ("bytes", ..) => println!("{:?}", link::bytes()),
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
        "seen" => Command::Seen {
            bot: bot()?,
            seq: b.parse().ok()?,
        },
        "stop" => Command::Stop(bot()?),
        "work" => Command::Work(bot()?),
        "image" => Command::Image(a),
        // send m/p <client id> <words>
        "send" => Command::Send {
            bot: bot()?,
            client_id: b,
            text: c,
            reply_to: None,
            files: Vec::new(),
        },
        "file" => Command::Send {
            bot: bot()?,
            client_id: b,
            text: String::new(),
            reply_to: None,
            files: vec![Upload::Path(c.into())],
        },
        "discard" => Command::Discard {
            bot: bot()?,
            client_id: b,
        },
        _ => return None,
    })
}

fn say(from: Instant, event: &Event) {
    let one = |m: &Message| {
        let text: usize = m.text.len() + m.parts.iter().map(|p| p.text.len()).sum::<usize>();
        format!("#{} {} {text} bytes{}", m.seq, m.id, if m.streaming { " …" } else { "" })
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
        Event::Image { name, bytes, .. } => format!("Image {name} {} bytes", bytes.len()),
        other => format!("{other:?}").chars().take(600).collect(),
    };
    let at = from.elapsed().as_secs_f64();
    let _ = writeln!(std::io::stdout().lock(), "{at:9.3} {words}");
}

fn keys_check(leave: bool) {
    const ID: &str = "keys-check";
    let keys = Keys::new(&std::env::temp_dir().join("fleetd-native-keys-check"));
    let before = keys.get(ID).map(|k| k.is_some());
    let made: Secret = "made-up, for a check".to_owned().into();
    let set = keys.set(ID, "fleetd native: a check", &made);
    let same = keys.get(ID).map(|k| k.is_some_and(|k| k.bytes() == made.bytes()));
    println!("there before: {before:?}, kept: {set:?}, the same again: {same:?}");
    if !leave {
        keys.remove(ID);
        println!("after: {:?}", keys.get(ID).map(|k| k.is_some()));
    }
}
