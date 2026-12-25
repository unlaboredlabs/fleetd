//! Puts a build in and stays to see it work. It is always the build from before, run from its own copy: whatever is
//! wrong with the new one, this one is known to run here.
//!
//! What a later build asks of an earlier one, and so never changes: `--fleetd-update try` says the version;
//! `--fleetd-update back <app>` puts the copy back; a build that finds `FLEETD_NATIVE_READY` writes to that file
//! `pid <number>` as it starts, `ready` once it shows a window, `quit` when the person quits it.
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::time::{Duration, Instant};

use super::kept::Kept;
use super::{ME, READY, lock, next, place};

/// For the app to quit after it asked for this.
const QUIT: Duration = Duration::from_secs(20);
/// For a first window. A Mac checks a new app before its first start, and that can take a while.
const WINDOW: Duration = Duration::from_secs(40);
/// A build that falls over on what it finds in the store does it soon after its first window.
const SETTLED: Duration = Duration::from_secs(10);

pub struct Paths {
    dir: PathBuf,
}

impl Paths {
    pub fn new(data: &Path) -> Self {
        Self {
            dir: data.join("update"),
        }
    }
    pub fn dir(&self) -> &Path {
        &self.dir
    }
    pub fn state(&self) -> PathBuf {
        self.dir.join("state")
    }
    /// The build before this one.
    pub fn previous(&self) -> PathBuf {
        place::app_in(&self.dir.join("previous"))
    }
    /// Keeps a copy of `app` to come back to.
    pub fn save(&self, app: &Path) -> std::io::Result<()> {
        let (new, old) = (self.dir.join("previous.new"), self.dir.join("previous"));
        place::remove(&new);
        fs::create_dir_all(&new)?;
        place::copy(app, &place::app_in(&new))?;
        place::remove(&old);
        fs::rename(new, old)
    }
}

/// `args` after `--fleetd-update`.
pub fn run(paths: &Paths, args: &[OsString]) {
    let words: Vec<_> = args.iter().map(|a| a.to_string_lossy()).collect();
    match (words.first().map(|w| &**w), args.get(1)) {
        (Some("try"), _) => println!("{ME}"),
        (Some("in"), Some(app)) => put_in(paths, app.as_ref(), &args[2..]),
        (Some("back"), Some(app)) => {
            if let Some(held) = lock::wait(paths.dir(), QUIT) {
                go_back(paths, app.as_ref());
                drop(held);
                let _ = place::open(app.as_ref(), &args[2..], &[]);
            }
        }
        _ => {}
    }
}

/// The app is quitting, and a build waits for its place.
fn put_in(paths: &Paths, app: &Path, args: &[OsString]) {
    // Still running: the build goes in at the next start.
    let Some(held) = lock::wait(paths.dir(), QUIT) else {
        return;
    };
    let mut kept = Kept::read(&paths.state());
    let before = kept.clone();
    let done = next::waiting(paths.dir(), &super::keys(), ME, &kept.skip)
        .filter(|n| place::sealed(&n.app, app))
        .is_some_and(|n| {
            kept.put(n.build.version);
            // Before the build is there: found without it, nobody would know it is on trial.
            kept.write(&paths.state()).is_ok() && place::put(&n.app, app).is_ok()
        });
    // In or not, it's done with: one that can't go in would be tried at every start.
    place::remove(&paths.dir().join("next"));
    if !done {
        let _ = before.write(&paths.state());
        drop(held);
        let _ = place::open(app, args, &[]);
        return;
    }
    let ready = paths.dir().join("ready");
    place::remove(&ready);
    drop(held);
    let opened = place::open(app, args, &[(READY, &ready)]);
    if opened.is_ok_and(|child| works(child, &ready)) {
        return;
    }
    if let Some(held) = lock::wait(paths.dir(), QUIT) {
        go_back(paths, app);
        drop(held);
        let _ = place::open(app, args, &[]);
    }
}

fn go_back(paths: &Paths, app: &Path) {
    if place::put(&paths.previous(), app).is_err() {
        return;
    }
    let mut kept = Kept::read(&paths.state());
    if let Some(bad) = kept.trial {
        kept.back(bad);
        let _ = kept.write(&paths.state());
    }
}

/// Watches the build just opened until it's clear whether it works; one that doesn't is stopped.
fn works(mut child: Child, ready: &Path) -> bool {
    let opened = Instant::now();
    let mut window = None;
    loop {
        // First whether it ended, then what it wrote: its last word is there once it has ended.
        let ended = !matches!(child.try_wait(), Ok(None));
        let said = fs::read_to_string(ready).unwrap_or_default();
        let has = |word| said.lines().any(|l| l == word);
        if has("quit") {
            return true;
        }
        if window.is_none() && has("ready") {
            window = Some(Instant::now());
        }
        if window.is_some_and(|w| w.elapsed() > SETTLED) {
            return true;
        }
        if ended || window.is_none() && opened.elapsed() > WINDOW {
            // On macOS the child is `open`, not the app.
            if let Some(pid) = said.lines().find_map(|l| l.strip_prefix("pid ")) {
                let _ = std::process::Command::new("/bin/kill")
                    .args(["-9", pid])
                    .stderr(std::process::Stdio::null())
                    .status();
            }
            let _ = child.kill();
            let _ = child.wait();
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    fn opened(dir: &Path, script: &str) -> (Child, PathBuf) {
        let (app, ready) = (dir.join("app"), dir.join("ready"));
        place::remove(&ready);
        fs::write(&app, format!("#!/bin/sh\n{script}\n")).unwrap();
        place::runnable(&app).unwrap();
        // Another test that starts a program just then holds the file open for a moment.
        let mut child = place::open(&app, &[], &[(READY, &ready)]);
        while child
            .as_ref()
            .is_err_and(|why| why.kind() == std::io::ErrorKind::ExecutableFileBusy)
        {
            std::thread::sleep(Duration::from_millis(5));
            child = place::open(&app, &[], &[(READY, &ready)]);
        }
        (child.unwrap(), ready)
    }

    #[test]
    fn a_build_that_ends_before_it_settles_is_bad_unless_the_person_quit_it() {
        let dir = super::super::scratch("works");
        let sees = |script: &str| {
            let (child, ready) = opened(&dir, script);
            works(child, &ready)
        };
        assert!(!sees("exit 0"));
        assert!(!sees(r#"echo pid $$ > "$FLEETD_NATIVE_READY"; exit 1"#));
        assert!(!sees(r#"echo ready > "$FLEETD_NATIVE_READY"; kill -9 $$"#));
        assert!(sees(r#"printf 'ready\nquit\n' > "$FLEETD_NATIVE_READY""#));
    }

    #[test]
    fn the_copy_is_replaced_whole() {
        let dir = super::super::scratch("save");
        let paths = Paths::new(&dir);
        let app = dir.join("app");
        for text in ["one", "two"] {
            fs::write(&app, text).unwrap();
            paths.save(&app).unwrap();
            assert_eq!(fs::read_to_string(paths.previous()).unwrap(), text);
        }
        assert!(paths.save(&dir.join("none")).is_err());
        assert_eq!(fs::read_to_string(paths.previous()).unwrap(), "two");
    }
}
