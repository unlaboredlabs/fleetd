//! The app keeps itself up to date from its own feed, and comes back to a working version by itself.
//!
//! `next` downloads a build, checks it and tries it. It goes in at "Restart to update" or at the next start, never while
//! quitting: `helper`, run from a copy of the build before, swaps the two (`place`), opens the new one and watches it.
//! One that shows no window, or falls over soon after, is swapped back at once; one that fails later goes back at its
//! third start (`kept`).
//!
//! Tests and trials: `FLEETD_NATIVE_VERSION` and `FLEETD_NATIVE_UPDATE_KEYS` (hex, a comma between two) are set while
//! building; `FLEETD_NATIVE_FEED` points a running app at another feed, which those keys must have signed all the same.
//! `release/try.sh` does it all on a real download.

mod entry;
mod feed;
mod helper;
mod home;
mod kept;
mod lock;
mod next;
mod place;

use std::cell::Cell;
use std::ffi::OsString;
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;

use rune::{AppHandle, QuitReason, Tx};
use ui::State;
use ui::kit::Toast;
use ui::screens::updates::{Ask, Step};

use feed::{Build, Key, Version};
use helper::Paths;
pub use home::moves;
use kept::Kept;
use next::Failed;
use place::Here;

/// The first argument of a start that isn't the app's: the updater asks something of this build.
const ARG: &str = "--fleetd-update";
/// The file a watched build writes to; see `helper`.
const READY: &str = "FLEETD_NATIVE_READY";
const FEED: &str = "https://github.com/unlaboredlabs/fleetd/releases/download/native/latest";
const ME: Version = match (
    option_env!("FLEETD_NATIVE_VERSION"),
    env!("CARGO_PKG_VERSION"),
) {
    (Some(v), _) | (None, v) => match version(v) {
        Some(v) => v,
        None => panic!("FLEETD_NATIVE_VERSION is three numbers with a dot between: 0.1.42"),
    },
};

/// Not at once: the start is the person's.
const FIRST: Duration = Duration::from_secs(5);
/// Between two looks at the feed, and how long a new build runs before it is trusted.
const EVERY: Duration = Duration::from_secs(10 * 60);

/// `Version::read` for a text known while building.
const fn version(text: &str) -> Option<Version> {
    let (text, mut parts, mut part, mut at, mut digits) = (text.as_bytes(), [0; 3], 0, 0, 0);
    while at < text.len() {
        match text[at] {
            b'0'..=b'9' => {
                parts[part] = parts[part] * 10 + (text[at] - b'0') as u32;
                digits += 1;
            }
            b'.' if digits > 0 && part < 2 => {
                part += 1;
                digits = 0;
            }
            _ => return None,
        }
        at += 1;
    }
    if part == 2 && digits > 0 {
        Some(Version::new(parts[0], parts[1], parts[2]))
    } else {
        None
    }
}

/// The keys an update may be signed with. A build without any never updates itself.
fn keys() -> Vec<Key> {
    option_env!("FLEETD_NATIVE_UPDATE_KEYS")
        .unwrap_or("")
        .split(',')
        .filter_map(feed::hex)
        .collect()
}

/// This run, once it is the one that holds the lock.
struct Run {
    paths: Paths,
    app: PathBuf,
    kept: Mutex<Kept>,
    _held: File,
}

impl Run {
    /// Changes what is kept, there and on disk.
    fn keep(&self, change: impl FnOnce(&mut Kept)) {
        let mut kept = self.kept.lock().unwrap_or_else(PoisonError::into_inner);
        let before = kept.clone();
        change(&mut kept);
        if *kept != before {
            let _ = kept.write(&self.paths.state());
        }
    }
    fn kept(&self) -> Kept {
        self.kept
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }
    /// Hands the app to the build before it, to put in the one that waits. Quit right after.
    fn go(&self, args: &[OsString]) -> bool {
        // Still on trial: the one before it is the one to come back to.
        let kept = self.kept();
        (kept.trial == Some(ME) && self.paths.previous().exists()
            || self.paths.save(&self.app).is_ok())
            && self.ask("in", args)
    }
    fn ask(&self, what: &str, args: &[OsString]) -> bool {
        place::program(&self.paths.previous())
            .args([ARG, what])
            .arg(&self.app)
            .args(args)
            .spawn()
            .is_ok()
    }
}

static RUN: OnceLock<Run> = OnceLock::new();

/// The first thing `main` does. True: this start was only there to swap builds, and is over.
pub fn first(data: &Path) -> bool {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let paths = Paths::new(data);
    if args.first().is_some_and(|a| a == ARG) {
        helper::run(&paths, &args[1..]);
        return true;
    }
    say(&format!("pid {}", std::process::id()));
    let Here::App(app) = place::here() else {
        return false;
    };
    if link::store::private_dir(paths.dir()).is_err() {
        return false;
    }
    // Taken: the app is already running, and this start is that one's business.
    let Some(held) = lock::take(paths.dir()) else {
        return false;
    };
    let kept = Kept::read(&paths.state());
    let waits = next::waiting(paths.dir(), &keys(), ME, &kept.skip).is_some();
    let run = Run {
        paths,
        app,
        kept: Mutex::new(kept),
        _held: held,
    };
    // Forward before back: what waits may be the very fix.
    if waits {
        if run.go(&args) {
            return true;
        }
        place::remove(&run.paths.dir().join("next"));
    }
    let mut back = false;
    run.keep(|k| back = k.started(ME));
    if back && run.ask("back", &args) {
        return true;
    }
    let _ = RUN.set(run);
    false
}

/// To whoever watches this start, if anybody does.
fn say(word: &str) {
    let Some(file) = std::env::var_os(READY) else {
        return;
    };
    if let Ok(mut file) = File::options().append(true).create(true).open(file) {
        let _ = writeln!(file, "{word}");
    }
}

/// The person quits: nothing went wrong.
pub fn quitting() {
    if let Some(run) = RUN.get() {
        run.keep(Kept::quit);
    }
    say("quit");
}

/// "Check for Updates…"
pub fn check(s: &mut State, _: &mut Tx) {
    s.turn(ui::screens::Screen::Updates);
    s.screens.updates.ask(Ask::Check);
}

/// Called once, after the first frame.
pub fn start(app: &AppHandle<State>) {
    say("ready");
    let (send, asks) = channel();
    app.update(move |s, _| {
        let s = &mut s.screens.updates;
        s.version = ME.to_string();
        s.act = Some(Arc::new(move |ask| {
            let _ = send.send(ask);
        }));
    });
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("update".into())
        .spawn(move || Updater { app }.run(&asks));
}

struct Updater {
    app: AppHandle<State>,
}

impl Updater {
    fn show(&self, step: Step) {
        self.app.update(move |s, _| s.screens.updates.step = step);
    }

    fn run(&self, asks: &Receiver<Ask>) {
        let keys = keys();
        let why = match (place::here(), RUN.get()) {
            _ if keys.is_empty() => "This is a trial build: it doesn't update itself.",
            (Here::Fixed(why), _) => why,
            (Here::App(_), None) => {
                "Another copy of fleetd native is running and takes care of updates."
            }
            (Here::App(_), Some(run)) => {
                entry::add(&run.app);
                let back = run.kept().back_from.map(|v| v.to_string());
                self.app
                    .update(move |s, _| s.screens.updates.back_from = back);
                return self.stay_current(run, &keys, asks);
            }
        };
        self.show(Step::Fixed(why));
    }

    fn stay_current(&self, run: &Run, keys: &[Key], asks: &Receiver<Ask>) {
        let feed = std::env::var("FLEETD_NATIVE_FEED").unwrap_or_else(|_| FEED.into());
        let mut wait = FIRST;
        let mut ready: Option<Version> = None;
        loop {
            match asks.recv_timeout(wait) {
                Ok(Ask::Restart) => {
                    self.restart();
                    continue;
                }
                Ok(Ask::Check) => {}
                Err(RecvTimeoutError::Timeout) => {
                    if wait == EVERY {
                        run.keep(|k| {
                            if k.trial.is_some() {
                                k.stays();
                            }
                        });
                    }
                }
                Err(RecvTimeoutError::Disconnected) => return,
            }
            wait = EVERY;
            if ready.is_none() {
                self.show(Step::Checking);
            }
            let step = match self.look(run, keys, &feed, ready) {
                Ok(found) => {
                    ready = found.or(ready);
                    ready.map_or(Step::Current, |v| Step::Ready(v.to_string()))
                }
                // One that waits is still good.
                Err(_) if ready.is_some() => continue,
                Err(Failed::Network) => Step::Failed(
                    "The update couldn't be downloaded. It tries again by itself.".into(),
                ),
                Err(Failed::Untrusted) => Step::Failed(
                    "The update wasn't used: it isn't signed by fleetd. It looks again by itself."
                        .into(),
                ),
                Err(Failed::DoesNotRun(v)) => {
                    run.keep(|k| k.skips(v));
                    Step::Failed(format!(
                        "{v} doesn't run on this computer, so it wasn't used."
                    ))
                }
                Err(Failed::Disk(e)) => Step::Failed(format!("The update couldn't be saved: {e}.")),
            };
            self.show(step);
        }
    }

    /// One look at the feed, and the download if there is something new.
    fn look(
        &self,
        run: &Run,
        keys: &[Key],
        feed: &str,
        ready: Option<Version>,
    ) -> Result<Option<Version>, Failed> {
        let fetch = |url: &str, limit: u64, to: &mut dyn Write| match link::http::fetch(
            url,
            0,
            limit,
            to,
            &|| false,
        ) {
            Ok(got) if got.status == 200 => Ok(()),
            Ok(got) => Err(got.status.to_string()),
            Err(e) => Err(format!("{e:?}")),
        };
        let skip = run.kept().skip;
        let new = |b: &Build| b.version > ready.unwrap_or(ME) && !skip.contains(&b.version);
        let Some((build, text)) = next::ask(&fetch, feed, keys)?.filter(|(b, _)| new(b)) else {
            return Ok(None);
        };
        let shown = Cell::new(u64::MAX);
        let came = |bytes: u64| {
            let percent = bytes * 100 / build.size.max(1);
            if shown.replace(percent) != percent && ready.is_none() {
                self.show(Step::Downloading(build.version.to_string(), percent as u8));
            }
        };
        next::get(
            &fetch,
            feed,
            (&build, &text),
            run.paths.dir(),
            &run.app,
            &came,
        )?;
        Ok(Some(build.version))
    }

    /// Asks every window first: one may hold something a restart would lose.
    fn restart(&self) {
        let app = self.app.clone();
        self.app.request_quit_then(QuitReason::Update, move |yes| {
            if !yes {
                return;
            }
            if RUN.get().is_some_and(|run| run.go(&[])) {
                app.quit();
            } else {
                let why = "The update couldn't be put in. It is tried again at the next start.";
                app.update(move |s, _| {
                    s.screens.updates.step = Step::Failed(why.into());
                    // It may have been asked for from the sidebar, which says nothing of this.
                    s.toast = Some(Toast::new("This app didn't update", why).bad());
                });
            }
        });
    }
}

/// An empty folder of a test's own.
#[cfg(test)]
fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("fleetd-native-{name}-{}", std::process::id()));
    place::remove(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}
