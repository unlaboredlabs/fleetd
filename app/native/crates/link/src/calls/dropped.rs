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
            repo: config.and_then(|c| repo::linked(origin(&c)?)),
        });
    }
    if !what.is_file() || !is_link(path) {
        return None;
    }
    let repo = repo::first(&small(path, LINK_MOST)?)?;
    let file = path.file_name()?.to_string_lossy().into();
    Some(Dropped::Link { file, repo })
}

/// The open file itself is looked at, so that one put in its place meanwhile isn't read.
fn small(path: &Path, most: u64) -> Option<String> {
    let flags = (OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32;
    let file = OpenOptions::new().read(true).custom_flags(flags).open(path);
    let mut file = file.ok()?;
    let what = file.metadata().ok()?;
    if !what.is_file() || what.len() > most {
        return None;
    }
    let mut out = Vec::new();
    file.by_ref().take(most).read_to_end(&mut out).ok()?;
    Some(String::from_utf8_lossy(&out).into_owned())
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
}
