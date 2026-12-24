//! One lock says the app is running, so nobody changes it under itself. It goes with the process, however that ends.
use std::fs::File;
use std::path::Path;
use std::time::{Duration, Instant};

pub fn take(dir: &Path) -> Option<File> {
    let file = File::create(dir.join("lock")).ok()?;
    file.try_lock().is_ok().then_some(file)
}

pub fn wait(dir: &Path, within: Duration) -> Option<File> {
    let until = Instant::now() + within;
    loop {
        if let Some(held) = take(dir) {
            return Some(held);
        }
        if Instant::now() > until {
            return None;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}
