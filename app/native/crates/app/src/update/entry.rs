//! Linux: an AppImage has no installer, so the app itself tells the desktop its name, its icon and its links.
use std::path::Path;

#[cfg(not(target_os = "linux"))]
pub fn add(_: &Path) {}

#[cfg(target_os = "linux")]
pub fn add(app: &Path) {
    use std::path::PathBuf;
    use std::{env, fs};

    let home = || env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share"));
    let (Some(inside), Some(share)) = (
        env::var_os("APPDIR").map(|dir| PathBuf::from(dir).join("usr/share")),
        env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .or_else(home),
    ) else {
        return;
    };
    let icon = "icons/hicolor/256x256/apps/sh.fleetd.native.png";
    let file = "applications/sh.fleetd.native.desktop";
    let Some(entry) = fs::read_to_string(inside.join(file))
        .ok()
        .and_then(|text| for_app(&text, app))
    else {
        return;
    };
    if fs::read_to_string(share.join(file)).is_ok_and(|now| now == entry) {
        return;
    }
    for name in [icon, file] {
        if let Some(dir) = share.join(name).parent() {
            let _ = fs::create_dir_all(dir);
        }
    }
    let _ = fs::copy(inside.join(icon), share.join(icon));
    if fs::write(share.join(file), entry).is_ok() {
        // Only this makes the links known; a desktop without it reads the folder itself.
        let _ = std::process::Command::new("update-desktop-database")
            .arg(share.join("applications"))
            .stderr(std::process::Stdio::null())
            .status();
    }
}

/// The package's own entry, for the AppImage where it is. `None`: a path an entry can't say.
#[cfg(any(target_os = "linux", test))]
fn for_app(entry: &str, app: &Path) -> Option<String> {
    let path = app
        .to_str()
        .filter(|p| !p.contains(['"', '\\', '`', '$', '%', '\n']))?;
    let mut out = String::new();
    for line in entry.lines() {
        match line
            .strip_prefix("Exec=")
            .map(|e| e.split_once(' ').map_or("", |(_, args)| args))
        {
            // Without `TryExec`'s file the entry is not shown: a deleted AppImage leaves nothing behind to see.
            Some(args) => out += &format!("Exec=\"{path}\" {args}\nTryExec={path}\n"),
            None => out += &format!("{line}\n"),
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_entry_opens_the_appimage_where_it_is() {
        let entry = "[Desktop Entry]\nName=fleetd native\nExec=fleetd-native %u\n";
        assert_eq!(
            for_app(entry, Path::new("/home/a b/x.AppImage")).unwrap(),
            "[Desktop Entry]\nName=fleetd native\nExec=\"/home/a b/x.AppImage\" %u\nTryExec=/home/a b/x.AppImage\n"
        );
        assert_eq!(for_app(entry, Path::new("/a\"; rm")), None);
    }
}
