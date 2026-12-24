//! What a crash leaves behind, without secrets: a panic writes its entry in the log at once, a crash in a driver or a
//! system library leaves a small file that the next start turns into one. What the person was typing is kept too.
//!
//! It names modules and offsets, never contents of memory. Nothing is sent anywhere: Help › Copy Diagnostics and
//! Report a Problem carry the log's end.

pub mod drafts;
pub mod log;
mod save;
mod scrub;
mod signal;

use std::fmt::Write;
use std::fs::{DirBuilder, read_dir, read_to_string, remove_file};
use std::panic::PanicHookInfo;
use std::path::Path;
use std::sync::atomic::Ordering;

use rune::AppHandle;
use ui::State;

pub use save::save;
pub use scrub::scrub;

/// The first thing `main` does.
pub fn start(dir: &Path) {
    log::open(crate::dirs::log());
    let crashes = dir.join("crash");
    if log::private(DirBuilder::new().recursive(true))
        .create(&crashes)
        .is_ok()
    {
        collect(&crashes);
        signal::install(&crashes.join(std::process::id().to_string()));
    }
    std::panic::set_hook(Box::new(panicked));
}

/// The last thing before the program ends: what still waits to be written.
pub fn quitting() {
    save::flush();
}

fn panicked(info: &PanicHookInfo) {
    let payload = info.payload();
    let said = payload
        .downcast_ref::<&str>()
        .copied()
        .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
        .unwrap_or("no words");
    let mut text = format!("panic: {}", scrub::panic_words(said));
    if let Some(at) = info.location() {
        // A dependency's file is named from the folder of its crate on.
        let file = at
            .file()
            .rsplit_once("/src/")
            .map_or(at.file(), |(dir, file)| {
                let start = dir.rfind('/').map_or(0, |i| i + 1);
                &at.file()[start..dir.len() + 5 + file.len()]
            });
        let _ = write!(text, "\nat {file}:{}:{}", at.line(), at.column());
    }
    let thread = std::thread::current();
    let _ = write!(text, "\nthread {}", thread.name().unwrap_or("unnamed"));
    let mut stack = [0; 48];
    let count = signal::trace(&mut stack);
    for address in &stack[..count] {
        text.push_str("\nframe ");
        signal::describe(*address, |b| text.push_str(&String::from_utf8_lossy(b)));
    }
    // Not the standard hook: it prints the message as it is, and a desktop keeps what a program prints.
    eprintln!("{text}");
    log::write(log::now(), &text);
    save::flush();
    signal::WRITTEN.store(cfg!(panic = "abort"), Ordering::SeqCst);
}

/// Turns the records earlier runs left into entries of the log.
fn collect(dir: &Path) {
    for entry in read_dir(dir).into_iter().flatten().flatten() {
        let running = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse().ok())
            .is_some_and(signal::runs);
        if running {
            continue;
        }
        if let Some((at, text)) = read_to_string(entry.path()).ok().and_then(|r| words(&r)) {
            log::write(at, &text);
        }
        let _ = remove_file(entry.path());
    }
}

/// A record as people read it: `crash: SIGSEGV, address not mapped at 0x10, in libc.so.6`.
fn words(record: &str) -> Option<(u64, String)> {
    let lines = record.strip_prefix(signal::HEAD)?;
    let value = |name: &str| {
        lines
            .lines()
            .find_map(|l| l.strip_prefix(name)?.strip_prefix(' '))
    };
    let number = |name: &str| value(name).and_then(|v| v.parse::<i32>().ok());
    let signal = number("signal")?;
    let code = number("code");
    let name = match signal {
        libc::SIGSEGV => "SIGSEGV",
        libc::SIGBUS => "SIGBUS",
        libc::SIGILL => "SIGILL",
        libc::SIGFPE => "SIGFPE",
        libc::SIGABRT => "SIGABRT",
        libc::SIGTRAP => "SIGTRAP",
        _ => "a signal",
    };
    let mut text = format!("crash: {name}");
    if value("stack").is_some() {
        text.push_str(", stack full");
    } else if let Some(address) = value("address") {
        let what = match (signal, code) {
            (libc::SIGSEGV, Some(1)) => "address not mapped",
            (libc::SIGSEGV, Some(2)) => "address not allowed",
            _ => "address",
        };
        let _ = write!(text, ", {what} at {address}");
    }
    let frames: Vec<&str> = lines
        .lines()
        .filter_map(|l| l.strip_prefix("frame "))
        .collect();
    let module = |frame: &&str| frame.split_once('+').map(|(module, _)| module.to_owned());
    if let Some(module) = frames.first().and_then(module) {
        let _ = write!(text, ", in {module}");
    }
    let _ = write!(text, "\nthread {}", scrub(value("thread").unwrap_or("?")));
    for frame in &frames {
        let _ = write!(
            text,
            "\nframe {}",
            frame.chars().take(300).collect::<String>()
        );
    }
    if !lines.ends_with("end\n") {
        text.push_str("\nthe record ends here");
    }
    Some((value("time")?.parse().ok()?, text))
}

/// `FLEETD_NATIVE_CRASH=panic` or `library` breaks the program on purpose, on its window's thread, a second after the
/// window shows (`tests/crash.rs`, and by hand in a release).
pub fn on_purpose(app: &AppHandle<State>) {
    let Ok(kind) = std::env::var("FLEETD_NATIVE_CRASH") else {
        return;
    };
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(1));
        // Typed just before it breaks. Not in a release, where these are a person's real drafts.
        #[cfg(debug_assertions)]
        {
            let bot = link::model::BotId {
                machine: "devbox".into(),
                project: "typed".into(),
            };
            app.update(move |s, _| {
                s.drafts
                    .insert(bot, "half a sentence, token=still-mine".into());
            });
            std::thread::sleep(std::time::Duration::from_millis(300));
        }
        app.update(move |_, _| match kind.as_str() {
            "panic" => {
                let words = "the person's own words";
                panic!("provoked {words:?}, token=not-a-real-one");
            }
            "library" => signal::break_library(),
            _ => {}
        });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_record_reads_as_why_and_where() {
        let record = "fleetd-native crash 1\ntime 1798104600\nsignal 11\ncode 1\naddress 0x10\nthread fleetd-native\nframe libvulkan_radeon.so+0x1f3a0\nframe fleetd-native+0x44 main+0x4\nend\n";
        let (at, text) = words(record).unwrap();
        assert_eq!(at, 1_798_104_600);
        assert_eq!(
            text,
            "crash: SIGSEGV, address not mapped at 0x10, in libvulkan_radeon.so\nthread fleetd-native\nframe libvulkan_radeon.so+0x1f3a0\nframe fleetd-native+0x44 main+0x4"
        );
        // Cut short, as when the walk itself broke: what there is still counts.
        let cut = words("fleetd-native crash 1\ntime 5\nsignal 6\nthread x\n").unwrap();
        assert_eq!(cut.1, "crash: SIGABRT\nthread x\nthe record ends here");
        assert!(words("something else").is_none());
    }
}
