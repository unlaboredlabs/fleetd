//! What was dropped on the window, for a new bot: a folder, or a file that links to a repository. As little of it is
//! read as will do: no symlinks, a link file by its ending, a folder's `.git/config`, each up to a size; and only a
//! repository's name comes out of either.

use std::fs::{self, OpenOptions};
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

use rustix::fs::OFlags;

use super::repo;

const LINK_MOST: u64 = 16 * 1024;
const CONFIG_MOST: u64 = 64 * 1024;
const LINKS: [&str; 3] = ["webloc", "url", "desktop"];

#[derive(Clone, Debug, PartialEq)]
pub enum Dropped {
    Folder {
        path: String,
        /// It is a checkout.
        git: bool,
        /// And comes from here.
        repo: Option<String>,
    },
    Link {
        /// The file's name.
        file: String,
        repo: String,
    },
}

/// Whether it may be one, by its look alone.
pub fn may_be(path: &Path) -> bool {
    // A link to a folder isn't one: [`read`] doesn't follow it.
    fs::symlink_metadata(path).is_ok_and(|it| it.is_dir()) || is_link(path)
}

fn is_link(path: &Path) -> bool {
    let ending = path.extension().and_then(|e| e.to_str());
    ending.is_some_and(|e| LINKS.contains(&e.to_ascii_lowercase().as_str()))
}

pub fn read(path: &Path) -> Option<Dropped> {
    let what = fs::symlink_metadata(path).ok()?;
    if what.is_dir() {
        let git = fs::symlink_metadata(path.join(".git"));
        let git = git.ok().filter(|m| !m.is_symlink());
        // A working copy's `.git` is a file that points elsewhere.
        let config = git.as_ref().filter(|m| m.is_dir());
        let config = config.and_then(|_| small(&path.join(".git/config"), CONFIG_MOST));
        return Some(Dropped::Folder {
            path: path.to_str()?.into(),
            git: git.is_some(),
            repo: config.and_then(|c| repo::linked(origin(&String::from_utf8_lossy(&c))?)),
        });
    }
    if !what.is_file() || !is_link(path) {
        return None;
    }
    let link = small(path, LINK_MOST)?;
    let repo = if link.starts_with(b"bplist00") {
        in_plist(&link)?
    } else {
        repo::first(&String::from_utf8_lossy(&link))?
    };
    let file = path.file_name()?.to_string_lossy().into();
    Some(Dropped::Link { file, repo })
}

/// The open file itself is looked at, so that one put in its place meanwhile isn't read.
fn small(path: &Path, most: u64) -> Option<Vec<u8>> {
    let flags = (OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32;
    let file = OpenOptions::new().read(true).custom_flags(flags).open(path);
    let mut file = file.ok()?;
    let what = file.metadata().ok()?;
    if !what.is_file() || what.len() > most {
        return None;
    }
    let mut out = Vec::new();
    file.by_ref().take(most).read_to_end(&mut out).ok()?;
    Some(out)
}

/// A link has three: the list, its key and the address.
const OBJECTS_MOST: usize = 64;

/// The first repository among the texts of a binary property list, as a Mac writes its links. Its last 32 bytes say
/// where the table of its objects' places is.
fn in_plist(file: &[u8]) -> Option<String> {
    let number = |bytes: &[u8]| bytes.iter().fold(0, |n: usize, &b| n << 8 | usize::from(b));
    let (body, end) = file.split_last_chunk::<32>()?;
    let table = body.get(number(&end[24..])..)?;
    let places = table.chunks_exact(usize::from(end[6]).max(1));
    let text = |place: &[u8]| {
        let (&kind, mut rest) = body.get(number(place)..)?.split_first()?;
        let mut long = usize::from(kind & 15);
        if long == 15 {
            // Too long for the first byte: a number of its own says it.
            let (&size, after) = rest.split_first()?;
            let (bytes, after) = after.split_at_checked(1 << (size & 3))?;
            (long, rest) = (number(bytes), after);
        }
        match kind >> 4 {
            5 => Some(String::from_utf8_lossy(rest.get(..long)?).into_owned()),
            6 => {
                let (units, _) = rest.get(..long.checked_mul(2)?)?.as_chunks();
                let units: Vec<_> = units.iter().map(|u| u16::from_be_bytes(*u)).collect();
                Some(String::from_utf16_lossy(&units))
            }
            _ => None,
        }
    };
    let mut texts = places.take(OBJECTS_MOST).filter_map(text);
    texts.find_map(|t| repo::first(&t))
}

/// Where a checkout comes from, by its config.
fn origin(config: &str) -> Option<&str> {
    let mut inside = false;
    for line in config.lines().map(str::trim) {
        if line.starts_with('[') {
            inside = line.replace(' ', "") == r#"[remote"origin"]"#;
        } else if inside
            && let Some((name, url)) = line.split_once('=')
            && name.trim() == "url"
        {
            return Some(url.trim());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_and_a_link_say_their_repository() {
        let dir = std::env::temp_dir().join(format!("dropped-{}", std::process::id()));
        let shop = dir.join("shop");
        fs::create_dir_all(shop.join(".git")).unwrap();
        let folder = |git, repo: Option<&str>| {
            let (path, repo) = (shop.to_str().unwrap().into(), repo.map(Into::into));
            Some(Dropped::Folder { path, git, repo })
        };
        assert_eq!(read(&shop), folder(true, None));
        let config = "[core]\n\turl = no\n[remote \"up\"]\n\turl = x\n[remote \"origin\"]\n\turl = git@github.com:acme/shop.git\n";
        fs::write(shop.join(".git/config"), config).unwrap();
        assert_eq!(read(&shop), folder(true, Some("acme/shop")));
        fs::remove_dir_all(shop.join(".git")).unwrap();
        assert_eq!(read(&shop), folder(false, None));

        let link = dir.join("Shop.url");
        fs::write(
            &link,
            "[InternetShortcut]\nURL=https://github.com/acme/shop",
        )
        .unwrap();
        let (file, repo) = ("Shop.url".into(), "acme/shop".into());
        assert_eq!(read(&link), Some(Dropped::Link { file, repo }));
        // As a Mac writes it.
        let mac = dir.join("Shop.webloc");
        fs::write(&mac, plist(&["URL", "https://github.com/acme/shop"], false)).unwrap();
        let (file, repo) = ("Shop.webloc".into(), "acme/shop".into());
        assert_eq!(read(&mac), Some(Dropped::Link { file, repo }));
        // Not a link's ending, too long, or a way around: nothing is read.
        fs::copy(&link, dir.join("shop.txt")).unwrap();
        assert_eq!(read(&dir.join("shop.txt")), None);
        fs::write(dir.join("long.url"), " ".repeat(LINK_MOST as usize + 1)).unwrap();
        assert_eq!(read(&dir.join("long.url")), None);
        std::os::unix::fs::symlink(&link, dir.join("away.url")).unwrap();
        assert_eq!(read(&dir.join("away.url")), None);
        std::os::unix::fs::symlink(&shop, dir.join("away")).unwrap();
        assert!(
            may_be(&shop) && !may_be(&dir.join("away")),
            "what can't be read isn't taken"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A binary property list of these texts, one right after the other.
    fn plist(texts: &[&str], wide: bool) -> Vec<u8> {
        let (mut out, mut places) = (b"bplist00".to_vec(), Vec::new());
        for text in texts {
            places.extend((out.len() as u16).to_be_bytes());
            let long = text.len() as u8;
            let kind = if wide { 0x60 } else { 0x50 };
            match long {
                0..15 => out.push(kind | long),
                _ => out.extend([kind | 15, 0x10, long]),
            }
            match wide {
                true => out.extend(text.encode_utf16().flat_map(u16::to_be_bytes)),
                false => out.extend(text.bytes()),
            }
        }
        let table = out.len() as u64;
        out.extend(places);
        out.extend([0, 0, 0, 0, 0, 0, 2, 1]);
        for n in [texts.len() as u64, 0, table] {
            out.extend(n.to_be_bytes());
        }
        out
    }

    #[test]
    fn a_macs_link_is_read_whatever_its_length() {
        for long in 1..=100 {
            let name = "a".repeat(long);
            let (url, repo) = (
                format!("https://github.com/acme/{name}"),
                format!("acme/{name}"),
            );
            for wide in [false, true] {
                let file = plist(&["URL", &url, "Portal"], wide);
                assert_eq!(in_plist(&file).as_ref(), Some(&repo), "{url}");
            }
        }
        // One cut short or broken anywhere is no link, and nothing worse.
        let file = plist(&["URL", "https://example.com/acme/shop"], false);
        for at in 0..file.len() {
            assert_eq!(in_plist(&file[..at]), None);
            for byte in [0, 1, 0x5f, 0x6f, 0xff] {
                let mut broken = file.clone();
                broken[at] = byte;
                assert_eq!(in_plist(&broken), None);
            }
        }
    }
}
