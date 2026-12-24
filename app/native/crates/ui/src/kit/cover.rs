//! What moves by itself stands still under a sheet or a dialog: it is out of reach there, and each of its frames would
//! draw the whole window again. What a layer shows over the page goes on.

use std::cell::Cell;

use rune::{El, Tx};

thread_local! {
    static COVERS: Cell<i32> = const { Cell::new(0) };
    static FRONT: Cell<bool> = const { Cell::new(false) };
}

/// The layer that covers the window, from its first frame until it is gone.
pub fn covers(layer: El) -> El {
    layer
        .on_mount_any(|tx: &mut Tx| {
            COVERS.set(COVERS.get() + 1);
            tx.live_only();
        })
        .on_unmount_any(|tx: &mut Tx| {
            COVERS.set(COVERS.get() - 1);
            for key in [crate::wake::FACES, crate::wake::GLYPHS, crate::wake::LIGHT] {
                tx.wake_after_key(key, std::time::Duration::ZERO);
            }
            tx.live_only();
        })
}

/// Builds what stands over the page.
pub(crate) fn front<T>(build: impl FnOnce() -> T) -> T {
    let before = FRONT.replace(true);
    let out = build();
    FRONT.set(before);
    out
}

/// Whether what is built now stands over the page.
pub(crate) fn is_front() -> bool {
    FRONT.get()
}

/// Whether the page is under something now.
pub(crate) fn page() -> bool {
    COVERS.get() > 0
}
