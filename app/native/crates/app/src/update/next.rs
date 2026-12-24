//! The build waiting to go in: downloaded, checked, and tried once, in `<data>/update/next`.
use std::fs;
use std::io::{self, Read as _, Write};
use std::path::{Path, PathBuf};

use ring::digest::{Context, SHA256};

use super::feed::{self, Bad, Build, Key, Version};
use super::place;

/// Asked of a build to see that it runs here: it says its version and ends.
pub const TRY: [&str; 2] = [super::ARG, "try"];
const FEED_MOST: u64 = 64 * 1024;

/// `link::http::fetch`: writes what is at an address into `to`, an error rather than a byte over `limit`.
pub type Fetch<'a> = &'a dyn Fn(&str, u64, &mut dyn Write) -> Result<(), String>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Failed {
    /// No answer, or not all of it.
    Network,
    /// The feed isn't signed by us, or a file isn't the one the feed names.
    Untrusted,
    /// Ours, whole, and it doesn't run on this machine.
    DoesNotRun(Version),
    Disk(String),
}

impl From<io::Error> for Failed {
    fn from(e: io::Error) -> Self {
        Self::Disk(e.to_string())
    }
}

pub struct Next {
    pub build: Build,
    pub app: PathBuf,
}

/// What the feed offers and its own words, whatever version that is.
pub fn ask(fetch: Fetch, feed: &str, keys: &[Key]) -> Result<Option<(Build, Vec<u8>)>, Failed> {
    let mut text = Vec::new();
    fetch(feed, FEED_MOST, &mut text).map_err(|_| Failed::Network)?;
    match feed::read(&text, keys, place::TARGET) {
        Ok(build) => Ok(build.map(|b| (b, text))),
        Err(Bad::Signature) => Err(Failed::Untrusted),
        // A sign-in page of the network's, or half of an answer.
        Err(Bad::NotAFeed) => Err(Failed::Network),
    }
}

/// Downloads `build` and leaves it ready in `dir/next`, or leaves nothing: it is put together in `dir/part`.
pub fn get(
    fetch: Fetch,
    feed: &str,
    (build, text): (&Build, &[u8]),
    dir: &Path,
    running: &Path,
    came: &dyn Fn(u64),
) -> Result<(), Failed> {
    let part = dir.join("part");
    place::remove(&part);
    fs::create_dir_all(&part)?;
    let got = (|| {
        let file = part.join("download");
        let mut to = Sums {
            to: fs::File::create(&file)?,
            sum: Context::new(&SHA256),
            size: 0,
            failed: None,
            came,
        };
        let base = feed.rsplit_once('/').map_or("", |(base, _)| base);
        let fetched = fetch(&format!("{base}/{}", build.name), build.size, &mut to);
        if let Some(e) = to.failed {
            return Err(e.into());
        }
        if fetched.is_err() || to.size < build.size {
            return Err(Failed::Network);
        }
        if to.sum.finish().as_ref() != build.sha256 {
            return Err(Failed::Untrusted);
        }
        to.to.sync_all()?;
        drop(to.to);
        place::unpack(&file, &part)?;
        let app = place::app_in(&part);
        if !place::sealed(&app, running) {
            return Err(Failed::Untrusted);
        }
        if !place::runs(&app, &TRY, &build.version.to_string()) {
            return Err(Failed::DoesNotRun(build.version));
        }
        fs::write(part.join("feed"), text)?;
        let next = dir.join("next");
        place::remove(&next);
        Ok(fs::rename(&part, &next)?)
    })();
    place::remove(&part);
    got
}

/// The build that waits in `dir/next`, checked again: it may have lain there for weeks.
pub fn waiting(dir: &Path, keys: &[Key], me: Version, skip: &[Version]) -> Option<Next> {
    let next = dir.join("next");
    let text = fs::read(next.join("feed")).ok()?;
    let app = place::app_in(&next);
    let build = feed::read(&text, keys, place::TARGET)
        .ok()
        .flatten()
        .filter(|b| b.version > me && !skip.contains(&b.version))
        // On macOS the download is gone once unpacked; there the app's own seal is checked as it goes in.
        .filter(|b| place::MAC && app.exists() || sum(&app).is_ok_and(|s| s == b.sha256));
    if build.is_none() {
        place::remove(&next);
    }
    build.map(|build| Next { build, app })
}

fn sum(file: &Path) -> io::Result<[u8; 32]> {
    let mut file = fs::File::open(file)?;
    let mut sum = Context::new(&SHA256);
    let mut buf = vec![0; 256 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        sum.update(&buf[..n]);
    }
    let mut out = [0; 32];
    out.copy_from_slice(sum.finish().as_ref());
    Ok(out)
}

/// A file that adds itself up as it is written.
struct Sums<'a> {
    to: fs::File,
    sum: Context,
    size: u64,
    /// The disk's own error: `fetch` knows only that writing failed.
    failed: Option<io::Error>,
    came: &'a dyn Fn(u64),
}

impl Write for Sums<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if let Err(e) = self.to.write_all(buf) {
            self.failed = Some(e);
            return Err(io::ErrorKind::WriteZero.into());
        }
        self.sum.update(buf);
        self.size += buf.len() as u64;
        (self.came)(self.size);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::super::feed::tests::signed;
    use super::*;
    use std::fmt::Write as _;

    const ME: Version = Version::new(0, 1, 1);
    const FEED: &str = "https://example.com/native/feed";

    fn app(says: &str) -> Vec<u8> {
        format!("#!/bin/sh\necho {says}\n").into_bytes()
    }

    fn out(file: &[u8]) -> (Key, Vec<u8>) {
        let mut sum = String::new();
        for b in ring::digest::digest(&SHA256, file).as_ref() {
            let _ = write!(sum, "{b:02x}");
        }
        signed(
            1,
            &format!(
                "version 0.1.2\n{} {} {sum} a.AppImage\n",
                place::TARGET,
                file.len()
            ),
        )
    }

    /// One check and download with `feed` and `file` on the server.
    fn once(dir: &Path, key: Key, feed: &[u8], file: &[u8], cut: bool) -> Result<(), Failed> {
        let fetch = |url: &str, limit: u64, to: &mut dyn Write| {
            let body = if url == FEED { feed } else { file };
            assert!(
                url == FEED || url == "https://example.com/native/a.AppImage",
                "{url}"
            );
            let body = &body[..body.len().min(limit as usize)];
            to.write_all(body).map_err(|e| e.to_string())?;
            if cut && url != FEED {
                Err("reset".into())
            } else {
                Ok(())
            }
        };
        let (build, text) = ask(&fetch, FEED, &[key])?.unwrap();
        get(&fetch, FEED, (&build, &text), dir, Path::new("/"), &|_| ())
    }

    #[test]
    fn a_whole_signed_build_waits_and_nothing_else_does() {
        let dir = super::super::scratch("next");
        let good = app("0.1.2");
        let (key, feed) = out(&good);
        let wait = |skip: &[Version]| waiting(&dir, &[key], ME, skip).map(|n| n.build.version);

        // Cut off: with an error, and by a server that just stops.
        assert_eq!(once(&dir, key, &feed, &good, true), Err(Failed::Network));
        assert_eq!(
            once(&dir, key, &feed, &good[..9], false),
            Err(Failed::Network)
        );
        // Another file under its name.
        let mut other = good.clone();
        other[12] ^= 1;
        assert_eq!(
            once(&dir, key, &feed, &other, false),
            Err(Failed::Untrusted)
        );
        // Somebody else's key.
        let (stranger, _) = signed(2, "");
        assert_eq!(
            once(&dir, stranger, &feed, &good, false),
            Err(Failed::Untrusted)
        );
        // Ours, but not a program for this machine.
        let broken = b"\x7fELF not really".to_vec();
        let (_, feed_broken) = out(&broken);
        assert_eq!(
            once(&dir, key, &feed_broken, &broken, false),
            Err(Failed::DoesNotRun(Version::new(0, 1, 2)))
        );
        assert_eq!(wait(&[]), None);
        assert_eq!(
            fs::read_dir(&dir).unwrap().count(),
            0,
            "nothing is left behind"
        );

        once(&dir, key, &feed, &good, false).unwrap();
        assert_eq!(wait(&[]), Some(Version::new(0, 1, 2)));
        // A later failure leaves the one that waits.
        assert!(once(&dir, key, &feed, &good, true).is_err());
        assert_eq!(wait(&[]), Some(Version::new(0, 1, 2)));
        // Changed on disk since.
        fs::write(place::app_in(&dir.join("next")), &other).unwrap();
        assert_eq!(wait(&[]), None);
        assert!(!dir.join("next").exists());
        once(&dir, key, &feed, &good, false).unwrap();
        assert_eq!(wait(&[Version::new(0, 1, 2)]), None, "left alone");
    }
}
