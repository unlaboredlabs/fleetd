//! What is out: one small text, signed whole, so nobody between us and a person can change a version, a size or a sum.
//!
//! ```text
//! fleetd-native 1
//! <Ed25519 signature of every other line, in hex>
//! version 0.1.42
//! linux-x86_64 4210688 <SHA-256 in hex> fleetd-native-0.1.42-linux-x86_64.AppImage
//! macos-arm64 3900112 <SHA-256 in hex> fleetd-native-0.1.42-macos-arm64.tar.xz
//! ```
//!
//! Files sit beside the feed. `release/feed.sh` writes it.
use std::fmt;

use ring::signature::{ED25519, UnparsedPublicKey};

/// The first line, and the first of what is signed: a signature made for anything else never fits here.
const HEAD: &str = "fleetd-native 1\n";

pub type Key = [u8; 32];

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Version(u32, u32, u32);

impl Version {
    pub const fn new(a: u32, b: u32, c: u32) -> Self {
        Self(a, b, c)
    }
    pub fn read(text: &str) -> Option<Self> {
        let mut parts = text.split('.').map(|p| {
            // `parse` would take a `+`.
            p.bytes().all(|b| b.is_ascii_digit()).then_some(())?;
            p.parse().ok()
        });
        let version = Self(parts.next()??, parts.next()??, parts.next()??);
        parts.next().is_none().then_some(version)
    }
}

impl fmt::Display for Version {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.0, self.1, self.2)
    }
}

/// A build that is out for one kind of machine.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Build {
    pub version: Version,
    pub size: u64,
    pub sha256: [u8; 32],
    /// Its file, beside the feed.
    pub name: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Bad {
    /// No feed of ours: half of one, or a page that says something else.
    NotAFeed,
    /// None of our keys signed it.
    Signature,
}

/// The build for `target`, once one of `keys` is seen to have signed the feed. `None`: nothing is out for it.
pub fn read(text: &[u8], keys: &[Key], target: &str) -> Result<Option<Build>, Bad> {
    let text = std::str::from_utf8(text).map_err(|_| Bad::NotAFeed)?;
    let (signature, body) = text
        .strip_prefix(HEAD)
        .and_then(|rest| rest.split_once('\n'))
        .ok_or(Bad::NotAFeed)?;
    let signature: [u8; 64] = hex(signature).ok_or(Bad::NotAFeed)?;
    let signed = [HEAD, body].concat();
    if !keys.iter().any(|key| {
        UnparsedPublicKey::new(&ED25519, key)
            .verify(signed.as_bytes(), &signature)
            .is_ok()
    }) {
        return Err(Bad::Signature);
    }
    let mut lines = body.lines();
    let version = lines
        .next()
        .and_then(|l| l.strip_prefix("version "))
        .and_then(Version::read)
        .ok_or(Bad::NotAFeed)?;
    let Some(line) = lines.find_map(|l| l.strip_prefix(target)?.strip_prefix(' ')) else {
        return Ok(None);
    };
    let mut words = line.split(' ');
    let build = (|| {
        Some(Build {
            version,
            size: words.next()?.parse().ok()?,
            sha256: hex(words.next()?)?,
            name: words.next().filter(|n| plain(n))?.to_owned(),
        })
    })();
    build.ok_or(Bad::NotAFeed).map(Some)
}

/// A file's name and nothing else: no folder, no address, nothing hidden.
fn plain(name: &str) -> bool {
    !name.starts_with('.')
        && !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

pub fn hex<const N: usize>(text: &str) -> Option<[u8; N]> {
    let (pairs, []) = text.as_bytes().as_chunks::<2>() else {
        return None;
    };
    let mut out = [0; N];
    if pairs.len() != N {
        return None;
    }
    for (byte, pair) in out.iter_mut().zip(pairs) {
        let digit = |c: u8| (c as char).to_digit(16);
        *byte = (digit(pair[0])? * 16 + digit(pair[1])?) as u8;
    }
    Some(out)
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    /// A made-up key, and what it signs.
    pub fn signed(seed: u8, body: &str) -> (Key, Vec<u8>) {
        let pair = Ed25519KeyPair::from_seed_unchecked(&[seed; 32]).unwrap();
        let signature = pair.sign([HEAD, body].concat().as_bytes());
        let signature: String = signature
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        (
            pair.public_key().as_ref().try_into().unwrap(),
            format!("{HEAD}{signature}\n{body}").into_bytes(),
        )
    }

    fn body(version: &str, name: &str) -> String {
        format!(
            "version {version}\nmacos-arm64 7 {} mac.tar.xz\nlinux-x86_64 12 {} {name}\n",
            "0a".repeat(32),
            "ab".repeat(32)
        )
    }

    #[test]
    fn a_signed_feed_names_the_build_for_this_machine() {
        let (key, feed) = signed(1, &body("0.1.42", "fleetd-native-0.1.42.AppImage"));
        let build = read(&feed, &[key], "linux-x86_64").unwrap().unwrap();
        assert_eq!(build.version, Version::new(0, 1, 42));
        assert_eq!(build.size, 12);
        assert_eq!(build.sha256, [0xab; 32]);
        assert_eq!(build.name, "fleetd-native-0.1.42.AppImage");
        // Nothing for this machine, and no other machine's by the start of its name.
        assert_eq!(read(&feed, &[key], "linux-arm64"), Ok(None));
        assert_eq!(read(&feed, &[key], "linux"), Ok(None));
    }

    #[test]
    fn only_our_keys_and_only_what_they_signed() {
        let (key, feed) = signed(1, &body("0.1.42", "a"));
        let (other, _) = signed(2, "");
        assert_eq!(read(&feed, &[other], "linux-x86_64"), Err(Bad::Signature));
        assert_eq!(read(&feed, &[], "linux-x86_64"), Err(Bad::Signature));
        // While a key is being replaced both are known.
        assert!(read(&feed, &[other, key], "linux-x86_64").is_ok());
        for at in [HEAD.len() + 1, HEAD.len() + 140, feed.len() - 2] {
            let mut changed = feed.clone();
            changed[at] = if changed[at] == b'1' { b'2' } else { b'1' };
            assert!(read(&changed, &[key], "linux-x86_64").is_err(), "{at}");
        }
        let cut = &feed[..feed.len() - 9];
        assert_eq!(read(cut, &[key], "linux-x86_64"), Err(Bad::Signature));
    }

    #[test]
    fn what_is_no_feed() {
        for text in [
            "",
            "<html>",
            "fleetd-native 2\nab\n",
            "fleetd-native 1\nzz\nversion 1.0.0\n",
        ] {
            assert_eq!(
                read(text.as_bytes(), &[], "x"),
                Err(Bad::NotAFeed),
                "{text}"
            );
        }
        for name in ["../a", "a/b", ".hidden", "", "http://a"] {
            let (key, feed) = signed(1, &body("0.1.42", name));
            assert_eq!(
                read(&feed, &[key], "linux-x86_64"),
                Err(Bad::NotAFeed),
                "{name}"
            );
        }
    }

    #[test]
    fn versions() {
        assert!(Version::read("0.1.10") > Version::read("0.1.9"));
        assert!(Version::read("1.0.0") > Version::read("0.99.99"));
        for text in [
            "",
            "1",
            "1.2",
            "1.2.3.4",
            "1.2.x",
            "+1.2.3",
            "1..3",
            "1.2.3-edge",
        ] {
            assert_eq!(Version::read(text), None, "{text}");
        }
        assert_eq!(Version::new(1, 2, 3).to_string(), "1.2.3");
    }
}
