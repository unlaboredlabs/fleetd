//! A Mac's app updates itself only where it can be replaced, and macOS runs one opened from Downloads or a disk image
//! off a read-only copy. So a release opened outside Applications asks once a start, before its window, to move there.
//! The words are today's app's (`moveToApplications.ts`).

use std::path::{Path, PathBuf};
use std::process::Command;
use std::{fs, io};

use rune::{MessageButton, MessageDialog};

use super::place::{self, BUNDLE, MAC};

const APPLICATIONS: &str = "/Applications";
/// The file in the app's data that says not to ask again.
const STAYS: &str = "stays-outside-applications";

/// The app this program is in, when that is in neither folder for apps.
fn outside(exe: &Path, home: Option<&Path>) -> Option<PathBuf> {
    let app = place::bundle(exe)?;
    let own = home.map(|home| home.join("Applications"));
    let there = app.starts_with(APPLICATIONS) || own.is_some_and(|own| app.starts_with(own));
    (!there).then_some(app)
}

/// Asks, and moves on a yes. True: it opens again from there, and this start is over.
pub fn moves(data: &Path) -> bool {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let exe = std::env::current_exe().unwrap_or_default();
    let Some(app) = outside(&exe, home.as_deref()) else {
        return false;
    };
    // A trial build stays where it was made.
    if !MAC || super::keys().is_empty() || data.join(STAYS).exists() {
        return false;
    }
    let answer = MessageDialog::info("Move fleetd native to Applications?")
        .detail("fleetd native can only update itself from the Applications folder. It opens again from there.")
        .button(MessageButton::default_action("Move to Applications"))
        .button(MessageButton::cancel("Not Now"))
        .button(MessageButton::new("Don't Ask Again"))
        .show();
    match answer {
        Some(0) => match put(&app, &Path::new(APPLICATIONS).join(BUNDLE)) {
            Ok(()) => return true,
            Err(why) => {
                let how = "Drag fleetd native to the Applications folder in Finder, then open it from there.";
                MessageDialog::warning("fleetd native couldn't move itself")
                    .detail(format!("{how} ({why})"))
                    .show();
            }
        },
        // Not kept: it asks again next time.
        Some(2) => drop(fs::write(data.join(STAYS), "")),
        _ => {}
    }
    false
}

/// `app` at `to`, in the place of an older one there, and opened. This program is the only one running: another would
/// have come forward in its place.
fn put(app: &Path, to: &Path) -> io::Result<()> {
    place::put(app, to)?;
    // macOS would run a download off a copy again, wherever it is. The person let it open already.
    let _ = place::run(
        Command::new("/usr/bin/xattr")
            .args(["-dr", "com.apple.quarantine"])
            .arg(to),
    );
    // Once this one is gone: two at a time, and the new one would leave updates to this one.
    let mut open = Command::new("/bin/sh");
    open.args([
        "-c",
        "while kill -0 \"$1\" 2>/dev/null; do sleep 0.1; done; exec /usr/bin/open \"$2\"",
        "sh",
    ]);
    place::fresh(open.arg(std::process::id().to_string()).arg(to));
    open.spawn()?;
    super::quitting();
    // Where it can't go, as on a disk image, it stays.
    place::remove(app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_app_anywhere_but_in_a_folder_for_apps_is_asked_to_move() {
        let asks = |app: &str| {
            let exe = format!("{app}/Contents/MacOS/fleetd-native");
            outside(Path::new(&exe), Some(Path::new("/Users/sam"))).is_some()
        };
        for there in [
            "/Applications/fleetd native.app",
            "/Users/sam/Applications/fleetd native.app",
        ] {
            assert!(!asks(there), "{there}");
        }
        for away in [
            "/Users/sam/Downloads/fleetd native.app",
            "/Volumes/fleetd native/fleetd native.app",
            "/private/var/folders/x/T/AppTranslocation/1B/d/fleetd native.app",
            "/Users/kim/Applications/fleetd native.app",
        ] {
            assert!(asks(away), "{away}");
        }
        assert_eq!(
            outside(
                Path::new("/Users/sam/native/target/debug/fleetd-native"),
                None
            ),
            None
        );
    }
}
