use std::path::PathBuf;

/// Everything the app keeps is in here. `FLEETD_NATIVE_HOME` moves it (tests, measuring).
pub fn data() -> PathBuf {
    if let Some(dir) = std::env::var_os("FLEETD_NATIVE_HOME") {
        return dir.into();
    }
    let home = PathBuf::from(std::env::var_os("HOME").unwrap_or_default());
    if cfg!(target_os = "macos") {
        return home.join("Library/Application Support").join(crate::APP_ID);
    }
    let data =
        std::env::var_os("XDG_DATA_HOME").map_or_else(|| home.join(".local/share"), PathBuf::from);
    data.join("fleetd-native")
}

/// The log, where the system keeps a program's logs.
pub fn log() -> PathBuf {
    if std::env::var_os("FLEETD_NATIVE_HOME").is_some() {
        return data().join("app.log");
    }
    let home = PathBuf::from(std::env::var_os("HOME").unwrap_or_default());
    let logs = if cfg!(target_os = "macos") {
        home.join("Library/Logs").join(crate::APP_ID)
    } else {
        std::env::var_os("XDG_STATE_HOME")
            .map_or_else(|| home.join(".local/state"), PathBuf::from)
            .join("fleetd-native")
    };
    logs.join("app.log")
}
