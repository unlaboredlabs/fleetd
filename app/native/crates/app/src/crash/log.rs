//! The app's own log: errors and crashes, one entry each, scrubbed. It never holds secrets, keys, message bodies or
//! pasted text. Past `MAX` it starts again, keeping one file before.

use std::fs::{DirBuilder, OpenOptions, read_to_string, rename};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use super::scrub::scrub;

const MAX: u64 = 1_000_000;
/// Entries a minute at most: a part that fails on every frame must not churn the disk.
const PER_MINUTE: u32 = 20;

static FILE: OnceLock<PathBuf> = OnceLock::new();

pub fn open(file: PathBuf) {
    let _ = FILE.set(file);
}

pub fn file() -> Option<&'static Path> {
    FILE.get().map(PathBuf::as_path)
}

/// Something failed: `what` is our own words or a library's, never the person's.
pub fn note(what: &str) {
    static MINUTE: Mutex<(u64, u32)> = Mutex::new((0, 0));
    let now = now();
    if let Ok(mut minute) = MINUTE.try_lock() {
        if minute.0 != now / 60 {
            *minute = (now / 60, 0);
        }
        minute.1 += 1;
        if minute.1 > PER_MINUTE {
            return;
        }
    }
    write(now, &scrub(what));
}

/// One entry as it is: `text` is already clean.
pub fn write(at: u64, text: &str) {
    let Some(file) = file() else { return };
    let entry = format!(
        "{} v{}: {}\n",
        stamp(at),
        env!("CARGO_PKG_VERSION"),
        text.trim_end().replace('\n', "\n  ")
    );
    let _ = append(file, &entry);
}

fn append(file: &Path, entry: &str) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        private(DirBuilder::new().recursive(true)).create(dir)?;
    }
    if file.metadata().is_ok_and(|m| m.len() >= MAX) {
        rename(file, before(file))?;
    }
    let mut options = OpenOptions::new();
    options.append(true).create(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(file)?.write_all(entry.as_bytes())
}

pub fn private(dir: &mut DirBuilder) -> &mut DirBuilder {
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(dir, 0o700);
    dir
}

fn before(file: &Path) -> PathBuf {
    file.with_extension("log.1")
}

/// The last `n` lines, from the file before too when this one is short.
pub fn tail(n: usize) -> Vec<String> {
    let lines = |file: &Path| -> Vec<String> {
        let text = read_to_string(file).unwrap_or_default();
        text.lines()
            .filter(|l| !l.is_empty())
            .map(str::to_owned)
            .collect()
    };
    let Some(file) = file() else {
        return Vec::new();
    };
    let mut all = lines(file);
    if all.len() < n {
        let mut older = lines(&before(file));
        older.append(&mut all);
        all = older;
    }
    all.split_off(all.len().saturating_sub(n))
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// Seconds since 1970 as "2026-12-24T09:30:00Z".
fn stamp(at: u64) -> String {
    let (days, second) = ((at / 86_400) as i64, at % 86_400);
    // Days to a date, by Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let m = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * m + 2) / 5 + 1;
    let month = if m < 10 { m + 3 } else { m - 9 };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    let (hour, minute, second) = (second / 3_600, second / 60 % 60, second % 60);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stamps_are_dates() {
        assert_eq!(stamp(0), "1970-01-01T00:00:00Z");
        assert_eq!(stamp(951_826_799), "2000-02-29T12:19:59Z");
        assert_eq!(stamp(1_798_104_600), "2026-12-24T09:30:00Z");
    }

    #[test]
    fn it_starts_again_past_its_size_and_stays_private() {
        let dir = std::env::temp_dir().join(format!("fleetd-native-log-{}", std::process::id()));
        let file = dir.join("app.log");
        append(&file, &"x".repeat(MAX as usize)).unwrap();
        append(&file, "after\n").unwrap();
        assert_eq!(read_to_string(&file).unwrap(), "after\n");
        assert_eq!(before(&file).metadata().unwrap().len(), MAX);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
