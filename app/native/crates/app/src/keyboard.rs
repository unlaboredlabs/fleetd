//! The system's libraries that know the keyboard, which Rune opens by name as it runs. A desktop with Wayland has the
//! X11 one only by chance, and without it no window comes. The AppImage brings its own for a system without it.
#![allow(unsafe_code)]

use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

/// Each after what it needs. All or none: the two of xkbcommon share what is in memory, so they are of one version.
const OURS: [&str; 3] = [
    "libxkbcommon.so.0",
    "libxcb-xkb.so.1",
    "libxkbcommon-x11.so.0",
];

/// Before the first window: what is open already is found by its name later on.
pub fn prepare() {
    let program = std::env::current_exe().ok();
    let ours = program
        .as_deref()
        .and_then(Path::parent)
        .map(|bin| bin.join("../lib/fleetd-native"));
    let Some(ours) = ours.filter(|dir| dir.is_dir()) else {
        return;
    };
    if !open(Path::new(OURS[2])) {
        for name in OURS {
            open(&ours.join(name));
        }
    }
}

fn open(library: &Path) -> bool {
    let Ok(name) = CString::new(library.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: `name` ends in a zero, and what is opened stays open. These libraries run nothing as they are opened.
    !unsafe { libc::dlopen(name.as_ptr(), libc::RTLD_LAZY) }.is_null()
}
