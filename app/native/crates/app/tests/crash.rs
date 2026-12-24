//! The real program, broken on purpose in both ways: the log says why, holds no secrets, and what was typed is there.
//! It needs a display: without one (`DISPLAY`, `WAYLAND_DISPLAY`) it says so and passes, unless `CI` is set.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

fn run(home: &Path, crash: &str) -> std::process::ExitStatus {
    Command::new(env!("CARGO_BIN_EXE_fleetd-native"))
        .env("FLEETD_NATIVE_HOME", home)
        .env("FLEETD_NATIVE_CRASH", crash)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap()
}

fn seen() -> bool {
    let set = |key| std::env::var_os(key).is_some();
    let seen = cfg!(target_os = "macos") || set("DISPLAY") || set("WAYLAND_DISPLAY");
    assert!(seen || !set("CI"), "no display: run it under xvfb-run");
    if !seen {
        eprintln!("skipped: no display");
    }
    seen
}

fn home() -> PathBuf {
    let home = std::env::temp_dir().join(format!("fleetd-native-crash-{}", std::process::id()));
    std::fs::create_dir_all(&home).unwrap();
    home
}

// One test: only one copy of the program runs at a time.
#[test]
fn both_kinds_of_crash_say_why_and_keep_the_draft() {
    if !seen() {
        return;
    }
    let home = home();
    let read = |file: &str| std::fs::read_to_string(home.join(file)).unwrap_or_default();
    let kept = "devbox\ttyped\thalf a sentence, token=still-mine\n";

    assert!(!run(&home, "panic").success());
    let log = read("app.log");
    assert!(log.contains("panic: provoked"), "{log}");
    assert!(log.contains("\n  at app/src/crash/mod.rs:"), "{log}");
    assert_eq!(read("drafts"), kept);

    std::fs::remove_file(home.join("drafts")).unwrap();
    assert!(!run(&home, "library").success());
    assert_eq!(read("drafts"), kept);
    // The record becomes an entry at the next start; that one is broken again only to end it.
    run(&home, "panic");
    let log = read("app.log");
    assert!(log.contains("crash: SIGSEGV"), "{log}");
    // Where it broke, and the call of ours that led there.
    assert!(log.contains(" in lib"), "{log}");
    let crash = log.split("crash: ").nth(1).unwrap_or_default();
    let crash = crash.split("panic: ").next().unwrap_or_default();
    assert!(crash.contains("frame fleetd-native+"), "{log}");

    for secret in [
        "own words",
        "not-a-real-one",
        "still-mine",
        "half a sentence",
    ] {
        assert!(!log.contains(secret), "{secret} in {log}");
    }
    std::fs::remove_dir_all(home).unwrap();
}
