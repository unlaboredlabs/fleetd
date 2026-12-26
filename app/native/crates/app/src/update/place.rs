//! Where this app sits on disk, and what is done to it there: copy it, put another in its place, open it.
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

pub const MAC: bool = cfg!(target_os = "macos");
/// The app inside a macOS download, and the program inside an app.
pub const BUNDLE: &str = "fleetd native.app";
const PROGRAM: &str = "Contents/MacOS/fleetd-native";

/// This build's line in the feed.
pub const TARGET: &str = match (MAC, cfg!(target_arch = "aarch64")) {
    (true, true) => "macos-arm64",
    (true, false) => "macos-x86_64",
    (false, true) => "linux-arm64",
    (false, false) => "linux-x86_64",
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Here {
    /// The AppImage or the `.app`: ours to replace.
    App(PathBuf),
    /// Why it can't replace itself here, for the person to read.
    Fixed(&'static str),
}

/// The Mac app a program is in.
pub fn bundle(exe: &Path) -> Option<PathBuf> {
    let app = |p: &&Path| p.extension().is_some_and(|e| e == "app");
    exe.ancestors().find(app).map(Path::to_owned)
}

pub fn here() -> Here {
    let exe = std::env::current_exe().unwrap_or_default();
    let app = if MAC {
        bundle(&exe)
    } else {
        // A program started from another AppImage inherits that one's names.
        let inside = std::env::var_os("APPDIR").is_some_and(|dir| exe.starts_with(dir));
        std::env::var_os("APPIMAGE")
            .filter(|_| inside)
            .map(PathBuf::from)
    };
    let Some(app) = app else {
        return Here::Fixed(if exe.starts_with("/usr") {
            "This copy was installed as a package: install the new package over it."
        } else {
            "This copy wasn't installed from a download."
        });
    };
    // macOS runs an app opened where it was downloaded from a read-only copy of it.
    let moved = app
        .components()
        .any(|c| c.as_os_str() == "AppTranslocation");
    if moved || !writable(&app) {
        return Here::Fixed(if MAC {
            "Move fleetd native to your Applications folder and open it from there."
        } else {
            "Its folder can't be written to. Move the AppImage to a folder of yours."
        });
    }
    Here::App(app)
}

/// The app's folder takes a new file: replacing it is one more file there and a rename.
/// Tried under a name of this run's own: the updater may be laying the next app out beside it right now.
fn writable(app: &Path) -> bool {
    let mut probe = beside(app).into_os_string();
    probe.push(format!(".{}", std::process::id()));
    let probe = PathBuf::from(probe);
    let made = if app.is_dir() {
        fs::create_dir(&probe)
    } else {
        fs::File::create_new(&probe).map(drop)
    }
    .is_ok();
    if made {
        remove(&probe);
    }
    made
}

/// Where the next app is laid out before it takes `app`'s name: same folder, so the last step is one rename.
fn beside(app: &Path) -> PathBuf {
    let mut name = OsString::from(".");
    name.push(app.file_name().unwrap_or_default());
    name.push(".new");
    app.with_file_name(name)
}

pub fn remove(path: &Path) {
    let _ = if path.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    };
}

/// The app in a folder of ours, as `unpack` and `copy` leave it.
pub fn app_in(dir: &Path) -> PathBuf {
    dir.join(if MAC {
        BUNDLE
    } else {
        "fleetd-native.AppImage"
    })
}

/// A copy of `from` at `to`, on disk before it is used. On macOS a clone where the disk can: it takes no space.
pub fn copy(from: &Path, to: &Path) -> io::Result<()> {
    remove(to);
    if MAC {
        let cp = |flags: &str| run(Command::new("/bin/cp").arg(flags).arg(from).arg(to));
        return cp("-Rpc").or_else(|_| {
            remove(to);
            cp("-Rp")
        });
    }
    fs::copy(from, to)?;
    runnable(to)?;
    fs::File::open(to)?.sync_all()
}

#[cfg(unix)]
pub fn runnable(file: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt as _;
    fs::set_permissions(file, fs::Permissions::from_mode(0o755))
}

/// `new` in `app`'s place, all of it or nothing: whoever opens the app meanwhile gets the old one or the new one.
pub fn put(new: &Path, app: &Path) -> io::Result<()> {
    let next = beside(app);
    let put = copy(new, &next).and_then(|()| swap(&next, app));
    // On macOS that is the old app now.
    remove(&next);
    put
}

#[cfg(not(target_os = "macos"))]
fn swap(next: &Path, app: &Path) -> io::Result<()> {
    fs::rename(next, app)
}

/// A rename can't replace a folder that has something in it; this trades the two names in one step.
#[cfg(target_os = "macos")]
fn swap(next: &Path, app: &Path) -> io::Result<()> {
    use rustix::fs::{CWD, RenameFlags, renameat_with};
    if !app.exists() {
        return fs::rename(next, app);
    }
    Ok(renameat_with(CWD, next, CWD, app, RenameFlags::EXCHANGE)?)
}

/// Makes the app in `dir` out of the file that was downloaded there.
pub fn unpack(file: &Path, dir: &Path) -> io::Result<()> {
    let app = app_in(dir);
    if !MAC {
        fs::rename(file, &app)?;
        return runnable(&app);
    }
    run(Command::new("/usr/bin/tar")
        .arg("-xJf")
        .arg(file)
        .arg("-C")
        .arg(dir))?;
    remove(file);
    Ok(())
}

/// macOS: Apple's own check of the app in `dir`, and that the same team made it as the one that is running.
pub fn sealed(app: &Path, running: &Path) -> bool {
    if !MAC {
        return true;
    }
    let mut check = Command::new("/usr/bin/codesign");
    check.args(["--verify", "--deep", "--strict"]).arg(app);
    run(&mut check).is_ok() && team(running).is_none_or(|t| team(app) == Some(t))
}

fn team(app: &Path) -> Option<String> {
    let said = Command::new("/usr/bin/codesign")
        .arg("-dv")
        .arg(app)
        .output()
        .ok()?;
    String::from_utf8_lossy(&said.stderr)
        .lines()
        .find_map(|l| l.strip_prefix("TeamIdentifier="))
        .filter(|t| *t != "not set")
        .map(str::to_owned)
}

pub fn run(command: &mut Command) -> io::Result<()> {
    let ended = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()?;
    if ended.success() {
        Ok(())
    } else {
        Err(io::Error::other(ended.to_string()))
    }
}

/// The program of an app, started as itself and not as an app: no window, no Dock.
pub fn program(app: &Path) -> Command {
    let mut command = Command::new(if MAC {
        app.join(PROGRAM)
    } else {
        app.to_owned()
    });
    fresh(&mut command);
    command
}

/// Opens the app as a person would, with `vars` for it to read. The child ends when the app does, or at once when it
/// couldn't be opened.
pub fn open(app: &Path, args: &[OsString], vars: &[(&str, &Path)]) -> io::Result<Child> {
    let mut command;
    if MAC {
        // `open` passes on nothing of ours by itself.
        command = Command::new("/usr/bin/open");
        command.args(["-n", "-W"]);
        let ours = std::env::vars_os()
            .filter(|(name, _)| name.to_string_lossy().starts_with("FLEETD_NATIVE_"))
            .filter(|(name, _)| vars.iter().all(|(n, _)| name != n));
        let vars = vars.iter().map(|(n, v)| (OsString::from(n), v.into()));
        for (name, value) in ours.chain(vars) {
            let mut var = name;
            var.push("=");
            var.push(value);
            command.arg("--env").arg(var);
        }
        command.arg(app);
        if !args.is_empty() {
            command.arg("--args").args(args);
        }
    } else {
        command = Command::new(app);
        command.args(args).envs(vars.iter().copied());
    }
    fresh(&mut command);
    command.spawn()
}

/// Outlives whoever started it, and knows nothing of the AppImage that one ran from.
pub fn fresh(command: &mut Command) {
    use std::os::unix::process::CommandExt as _;
    for name in ["APPIMAGE", "APPDIR", "ARGV0", "OWD"] {
        command.env_remove(name);
    }
    command.stdin(Stdio::null()).process_group(0);
}

/// The program of `app` runs on this machine, and is the version it should be.
pub fn runs(app: &Path, args: &[&str], says: &str) -> bool {
    use std::io::Read as _;
    let until = Instant::now() + Duration::from_secs(20);
    let mut child = loop {
        let started = program(app)
            .args(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn();
        match started {
            Ok(child) => break child,
            // Another process, started while this file was written, holds it open for a moment: until it runs its own
            // program, Linux won't run ours.
            Err(why)
                if why.kind() == io::ErrorKind::ExecutableFileBusy && Instant::now() < until =>
            {
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => return false,
        }
    };
    let ended = loop {
        match child.try_wait() {
            Ok(Some(ended)) => break ended.success(),
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(20)),
            _ => break false,
        }
    };
    if !ended {
        let _ = child.kill();
        let _ = child.wait();
        return false;
    }
    // The last line: an AppImage's own start may have had a word before. A wrong program's flood stays unread.
    let mut said = String::new();
    let read = child
        .stdout
        .take()
        .is_some_and(|out| out.take(4096).read_to_string(&mut said).is_ok());
    read && said.lines().last() == Some(says)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_app_takes_the_place_of_the_old_one_whole() {
        let dir = super::super::scratch("place");
        let (app, new) = (dir.join("my app"), dir.join("new"));
        fs::write(&app, "old").unwrap();
        fs::write(&new, "new").unwrap();
        put(&new, &app).unwrap();
        assert_eq!(fs::read(&app).unwrap(), b"new");
        assert!(!beside(&app).exists());
        // What it was taken from is kept, and a failed one leaves the app alone.
        assert!(put(&dir.join("none"), &app).is_err());
        assert_eq!(fs::read(&app).unwrap(), b"new");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_new_program_still_held_open_for_a_moment_runs() {
        use std::os::unix::fs::OpenOptionsExt as _;
        let app = super::super::scratch("busy").join("app");
        let mut held = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o755)
            .open(&app)
            .unwrap();
        // This test's own program: a script's own file is never "busy", and the machine's programs may go by their name.
        let own = std::env::current_exe().unwrap();
        io::copy(&mut fs::File::open(own).unwrap(), &mut held).unwrap();
        let busy = program(&app).spawn().map(drop).unwrap_err();
        assert_eq!(busy.kind(), io::ErrorKind::ExecutableFileBusy);
        let closes = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            drop(held);
        });
        let args = ["--list", "a_new_program_still_held_open_for_a_moment_runs"];
        assert!(runs(&app, &args, "1 test, 0 benchmarks"));
        closes.join().unwrap();
    }

    #[test]
    fn a_start_leaves_the_next_app_being_laid_out_alone() {
        let dir = super::super::scratch("writable");
        let (app, folder) = (dir.join("app"), dir.join("a.app"));
        fs::write(&app, "old").unwrap();
        fs::write(beside(&app), "half").unwrap();
        fs::create_dir(&folder).unwrap();
        fs::create_dir(beside(&folder)).unwrap();
        assert!(writable(&app) && writable(&folder));
        assert_eq!(fs::read(beside(&app)).unwrap(), b"half");
        assert!(beside(&folder).exists());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 4);
        assert!(!writable(&dir.join("none/app")));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn folders_trade_places() {
        let dir = super::super::scratch("folders");
        let (app, new) = (dir.join("a.app"), dir.join("b.app"));
        for d in [&app, &new] {
            fs::create_dir(d).unwrap();
            fs::write(d.join("file"), d.file_name().unwrap().as_encoded_bytes()).unwrap();
        }
        put(&new, &app).unwrap();
        assert_eq!(fs::read(app.join("file")).unwrap(), b"b.app");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
    }

    #[test]
    fn a_program_that_hangs_dies_or_says_another_version_does_not_run() {
        let dir = super::super::scratch("runs");
        let app = dir.join("app");
        let write = |text: &str| {
            fs::write(&app, format!("#!/bin/sh\n{text}\n")).unwrap();
            runnable(&app).unwrap();
        };
        if MAC {
            return;
        }
        write("echo 0.1.2");
        assert!(runs(&app, &[], "0.1.2"));
        assert!(!runs(&app, &[], "0.1.3"));
        write("echo Error: no fusermount; echo 0.1.2");
        assert!(runs(&app, &[], "0.1.2"));
        write("echo 0.1.2; exit 3");
        assert!(!runs(&app, &[], "0.1.2"));
        fs::write(&app, "no program").unwrap();
        assert!(!runs(&app, &[], "0.1.2"));
    }
}
