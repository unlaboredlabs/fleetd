//! What the commands do that need the system rather than a screen, and what Copy Diagnostics says.

use std::fmt::Write;
use std::path::PathBuf;

use link::model::Conn;
use rune::Tx;
use ui::State;
use ui::commands::Command;

use crate::crash::log;

const NAME: &str = "fleetd native";
const WEBSITE: &str = "https://github.com/unlaboredlabs/fleetd";
const DOCS: &str = "https://fleetd.sh/docs";

pub fn run(s: &mut State, command: Command, tx: &mut Tx) {
    let done = match command {
        Command::About => {
            about();
            Ok(())
        }
        Command::FullScreen => {
            tx.toggle_full_screen();
            Ok(())
        }
        Command::Close => {
            tx.close_window();
            Ok(())
        }
        Command::Quit => {
            tx.quit();
            Ok(())
        }
        Command::CheckForUpdates => {
            crate::update::check(s, tx);
            Ok(())
        }
        Command::Website => tx.open_url(WEBSITE).map_err(|e| e.to_string()),
        Command::Docs => tx.open_url(DOCS).map_err(|e| e.to_string()),
        Command::ReportProblem => tx.open_url(&report(s)).map_err(|e| e.to_string()),
        Command::RevealLogs => match log::file() {
            Some(file) if file.exists() => tx.reveal_path(file).map_err(|e| e.to_string()),
            // Nothing has failed yet: where it would be.
            Some(file) => {
                let folder = file.parent().unwrap_or(file);
                let _ = log::private(std::fs::DirBuilder::new().recursive(true)).create(folder);
                tx.open_path(folder).map_err(|e| e.to_string())
            }
            None => Ok(()),
        },
        Command::CopyDiagnostics => {
            tx.copy(diagnostics(s));
            Ok(())
        }
        Command::Licences => tx.open_path(licences()).map_err(|e| e.to_string()),
        _ => Ok(()),
    };
    if let Err(e) = done {
        log::note(&format!("{command:?}: {e}"));
    }
}

/// Where the installers put the notices of what the app is built from.
fn licences() -> PathBuf {
    if cfg!(target_os = "macos") {
        let program = std::env::current_exe().unwrap_or_default();
        let contents = program.ancestors().nth(2).unwrap_or(&program);
        return contents.join("Resources/licences.txt");
    }
    // Inside an AppImage the system's folders are under its own.
    PathBuf::from(std::env::var_os("APPDIR").unwrap_or_else(|| "/".into()))
        .join("usr/share/doc/fleetd-native/copyright")
}

fn about() {
    #[cfg(target_os = "macos")]
    let _ = rune::AboutPanel::new()
        .name(NAME)
        .version(crate::VERSION)
        .build("")
        .credits("An experimental fleetd, beside the one you use today.")
        .show();
    // The desktop's own dialog, which waits for its button: off the window's thread.
    #[cfg(not(target_os = "macos"))]
    let _ = std::thread::Builder::new().name("about".into()).spawn(|| {
        rune::MessageDialog::info(format!("{NAME} {}", crate::VERSION))
            .title("About fleetd native")
            .detail("An experimental fleetd, beside the one you use today.")
            .show()
    });
}

/// What a report carries: never a hub's address, a name, a key or a message.
fn diagnostics(s: &State) -> String {
    let conn = match &s.conn {
        Conn::Starting => "starting".to_owned(),
        Conn::SignedOut { .. } => "not connected to one".to_owned(),
        Conn::Connecting { attempt, .. } => format!("connecting (attempt {attempt})"),
        Conn::Live { protocol, .. } => format!("live (protocol {protocol})"),
        Conn::Offline { .. } => "lost, retrying".to_owned(),
        Conn::Refused { .. } => "refused the sign-in".to_owned(),
    };
    let mut text = format!(
        "{NAME} {}\nOS: {}\nWorkspace: {conn}\n",
        crate::VERSION,
        system()
    );
    if let Some(file) = log::file() {
        let path = file.display().to_string();
        let home = std::env::var("HOME").unwrap_or_default();
        let short = path.strip_prefix(&home).filter(|_| home.len() > 1);
        let short = short.map_or(path.clone(), |rest| format!("~{rest}"));
        let _ = writeln!(text, "Log: {short}");
    }
    let lines = log::tail(50);
    if lines.is_empty() {
        text.push_str("The log is empty: nothing has failed.\n");
    } else {
        let _ = write!(text, "\nThe log's last lines:\n{}\n", lines.join("\n"));
    }
    text
}

/// A mail, begun for the person: they see all of it before it goes.
fn report(s: &State) -> String {
    let known = diagnostics(s);
    let cut = known
        .char_indices()
        .nth(1500)
        .map_or(known.len(), |(i, _)| i);
    let body = format!(
        "What happened, and what did you expect?\n\n\n\n-- What the app knows --\n{}",
        &known[..cut]
    );
    let mut url = "mailto:support@fleetd.dev?subject=A%20problem%20with%20fleetd&body=".to_owned();
    for byte in body.replace('\n', "\r\n").bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            url.push(byte.into());
        } else {
            let _ = write!(url, "%{byte:02X}");
        }
    }
    url
}

fn system() -> String {
    let arch = std::env::consts::ARCH;
    if cfg!(target_os = "macos") {
        let list = std::fs::read_to_string("/System/Library/CoreServices/SystemVersion.plist");
        let list = list.unwrap_or_default();
        let version = list
            .split_once("<key>ProductVersion</key>")
            .and_then(|(_, rest)| rest.split_once("<string>")?.1.split_once('<'))
            .map_or("", |(version, _)| version);
        return format!("macOS {version} {arch}");
    }
    let release = std::fs::read_to_string("/etc/os-release").unwrap_or_default();
    let name = release
        .lines()
        .find_map(|l| l.strip_prefix("PRETTY_NAME="))
        .map_or("Linux", |name| name.trim_matches('"'));
    // Which desktop and window system: most of what goes wrong on Linux is one of them.
    let desktop = |key| std::env::var(key).unwrap_or_else(|_| "?".into());
    let (desktop, session) = (desktop("XDG_CURRENT_DESKTOP"), desktop("XDG_SESSION_TYPE"));
    format!("{name} {arch}, {desktop} on {session}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_report_names_no_hub_and_is_a_link_whole() {
        let s = State {
            conn: Conn::Live {
                hub: "https://private.test".into(),
                protocol: 1,
            },
            ..State::default()
        };
        let known = diagnostics(&s);
        assert!(known.contains("Workspace: live (protocol 1)"), "{known}");
        assert!(!known.contains("private.test"));
        let url = report(&s);
        assert!(url.is_ascii() && !url.contains([' ', '\n', '"']));
        assert!(url.contains("expect%3F%0D%0A"));
    }
}
