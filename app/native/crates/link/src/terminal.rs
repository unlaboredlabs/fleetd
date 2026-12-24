//! "Set up fleetd on this computer": `fleetd init` in the system's terminal, never hidden in the app, since it asks for
//! logins and installs a service. The window asks with no arguments; the command is fixed here.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::model::Trouble;

/// Linux terminals, most general first, with what comes before the command to run.
#[cfg(not(target_os = "macos"))]
const TERMINALS: [(&str, &str); 8] = [
    ("x-terminal-emulator", "-e"),
    ("gnome-terminal", "--"),
    ("konsole", "-e"),
    ("xfce4-terminal", "-x"),
    ("kitty", ""),
    ("alacritty", "-e"),
    ("foot", ""),
    ("xterm", "-e"),
];

/// The terminal it opened, in words; or why none did, with the command to run as its fix.
pub fn setup() -> Result<String, Trouble> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let home = std::env::home_dir().unwrap_or_default();
    let Some((bin, command)) = fleetd(&path, &home) else {
        return Err(trouble(
            "Couldn't find the fleetd command on this computer. Once fleetd is installed, run this in a terminal:",
            "fleetd init",
        ));
    };
    open(&path, &bin).ok_or_else(|| trouble("Couldn't open a terminal. Run this in one:", command))
}

fn trouble(message: &str, command: &str) -> Trouble {
    Trouble {
        message: message.into(),
        fix: Some(command.into()),
        ..Trouble::default()
    }
}

/// The fleetd command and how a person types it: on the path, else where the installer puts it. An app opened from the
/// Finder has only the system's folders on its path.
fn fleetd(path: &OsStr, home: &Path) -> Option<(PathBuf, &'static str)> {
    if let Some(bin) = which(path, "fleetd") {
        return Some((bin, "fleetd init"));
    }
    let bin = home.join(".local/bin/fleetd");
    executable(&bin).then_some((bin, "~/.local/bin/fleetd init"))
}

fn which(path: &OsStr, name: &str) -> Option<PathBuf> {
    std::env::split_paths(path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|file| executable(file))
}

#[cfg(unix)]
fn executable(file: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    file.metadata()
        .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn executable(file: &Path) -> bool {
    file.is_file()
}

/// Terminal runs a script it is handed as a file: one in a new folder only this user can open.
#[cfg(target_os = "macos")]
fn open(_: &OsStr, bin: &Path) -> Option<String> {
    use std::io::Write;
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    let since = std::time::UNIX_EPOCH.elapsed().ok()?.as_nanos();
    let dir = std::env::temp_dir().join(format!("fleetd-{}-{since}", std::process::id()));
    std::fs::DirBuilder::new().mode(0o700).create(&dir).ok()?;
    let file = dir.join("fleetd-init.command");
    let quoted = bin.to_str()?.replace('\'', r"'\''");
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o700)
        .open(&file)
        .ok()?
        .write_all(format!("#!/bin/sh\nexec '{quoted}' init\n").as_bytes())
        .ok()?;
    let opened = Command::new("/usr/bin/open")
        .args(["-a", "Terminal"])
        .arg(&file)
        .stdin(Stdio::null())
        .status();
    opened.is_ok_and(|s| s.success()).then(|| "Terminal".into())
}

#[cfg(not(target_os = "macos"))]
fn open(path: &OsStr, bin: &Path) -> Option<String> {
    let opened = TERMINALS.iter().any(|(name, before)| {
        let Some(terminal) = which(path, name) else {
            return false;
        };
        let mut command = Command::new(terminal);
        if !before.is_empty() {
            command.arg(before);
        }
        command
            .arg(bin)
            .arg("init")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // It outlives this call; a thread waits so it doesn't stay a zombie.
        command
            .spawn()
            .map(|mut child| std::thread::spawn(move || child.wait()))
            .is_ok()
    });
    opened.then(|| "a terminal".into())
}
