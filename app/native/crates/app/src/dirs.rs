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
