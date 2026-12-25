//! The workspaces the app is signed in to: `workspaces` in its data folder. No key is in it (keys.rs).
use std::path::{Path, PathBuf};

use crate::address::{self, Origin};
use crate::json::{Json, Obj};
use crate::model::Workspace;
use crate::store::{private_dir, write_whole};
use crate::wire::Wire;

crate::wire! {
    Entry = "" {
        /// Names its key and its folder; made here.
        id "id": String,
        name "name": String,
        hub "hub": String,
        /// It came with the fleetd cloud account.
        cloud "cloud": bool,
        /// One of `COLORS`.
        color "color": Option<String>,
    }
    Book = "" {
        all "all": Vec<Entry>,
        /// The one on show.
        current "current": String,
        /// Who is signed in to fleetd cloud.
        email "email": Option<String>,
    }
}

impl Entry {
    pub fn origin(&self) -> Option<Origin> {
        address::typed(&self.hub).ok()
    }

    pub fn dir(&self, home: &Path) -> PathBuf {
        home.join("w").join(&self.id)
    }

    fn json(&self) -> String {
        Obj::new()
            .str("id", &self.id)
            .str("name", &self.name)
            .str("hub", &self.hub)
            .bool("cloud", self.cloud)
            .maybe(self.color.as_deref(), |o, color| o.str("color", color))
            .end()
    }
}

impl Book {
    pub fn read(home: &Path) -> Self {
        let text = std::fs::read_to_string(home.join("workspaces")).ok();
        let mut book = text
            .as_deref()
            .and_then(Json::parse_str)
            .and_then(Book::wire)
            .unwrap_or(Book {
                all: Vec::new(),
                current: String::new(),
                email: None,
            });
        // An id is a file's name: nothing but one this app makes.
        let safe = |c: u8| c.is_ascii_alphanumeric() || b"-_".contains(&c);
        book.all
            .retain(|e| !e.id.is_empty() && e.id.bytes().all(safe));
        if book.now().is_none() {
            book.current = book.all.first().map(|e| e.id.clone()).unwrap_or_default();
        }
        book
    }

    pub fn save(&self, home: &Path) {
        let all: Vec<String> = self.all.iter().map(Entry::json).collect();
        let json = Obj::new()
            .raw("all", &format!("[{}]", all.join(",")))
            .str("current", &self.current)
            .maybe(self.email.as_deref(), |o, email| o.str("email", email))
            .end();
        let _ =
            private_dir(home).and_then(|()| write_whole(&home.join("workspaces"), json.as_bytes()));
    }

    pub fn now(&self) -> Option<&Entry> {
        self.all.iter().find(|e| e.id == self.current)
    }

    pub fn at(&self, hub: &str) -> Option<&Entry> {
        self.all.iter().find(|e| e.hub == hub)
    }

    /// In the place of the one it is, or last.
    pub fn put(&mut self, entry: Entry) {
        match self.all.iter_mut().find(|e| e.id == entry.id) {
            Some(was) => *was = entry,
            None => self.all.push(entry),
        }
    }

    /// Takes `id` out; the first of the rest is on show when it was.
    pub fn drop(&mut self, id: &str) -> Option<Entry> {
        let at = self.all.iter().position(|e| e.id == id)?;
        let gone = self.all.remove(at);
        if self.current == id {
            self.current = self.all.first().map(|e| e.id.clone()).unwrap_or_default();
        }
        Some(gone)
    }

    pub fn show(&self, needs_you: bool) -> Vec<Workspace> {
        let one = |e: &Entry| Workspace {
            id: e.id.clone(),
            name: e.name.clone(),
            hub: e.hub.clone(),
            needs_you: needs_you && e.id == self.current,
            trouble: None,
            cloud: e.cloud,
            color: e.color.clone().unwrap_or_default(),
        };
        self.all.iter().map(one).collect()
    }
}

const NAME_MOST: usize = 40;

/// A workspace's name as today's app takes one: trimmed, its runs of space made one, and not too long.
pub fn label(name: &str) -> Option<String> {
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    (!name.is_empty() && name.encode_utf16().count() <= NAME_MOST).then_some(name)
}

/// What a workspace that doesn't say its name is called: the first part of its host's.
pub fn named_after(origin: &Origin) -> String {
    let host = &origin.host;
    let number = host.starts_with('[') || host.bytes().all(|c| c.is_ascii_digit() || c == b'.');
    let first = if number {
        host
    } else {
        host.split('.').next().unwrap_or(host)
    };
    label(first).unwrap_or_else(|| "Workspace".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::Temp;

    #[test]
    fn a_colour_is_kept_and_a_book_without_one_reads_as_before() {
        let home = Temp::new("book");
        let home = &home.0;
        let old = r#"{"all":[{"id":"a","name":"Storefront","hub":"https://devbox.example","cloud":true}],"current":"a","email":"ada@example.com"}"#;
        std::fs::write(home.join("workspaces"), old).unwrap();
        let mut book = Book::read(home);
        let shown = book.show(true);
        assert_eq!((&*shown[0].name, &*shown[0].color), ("Storefront", ""));
        assert_eq!(shown[0].hub, "https://devbox.example");
        assert!(shown[0].cloud && shown[0].needs_you);
        book.save(home);
        let same = std::fs::read_to_string(home.join("workspaces")).unwrap();
        assert_eq!(same, old);
        book.all[0].color = Some("rose".into());
        book.save(home);
        assert_eq!(Book::read(home).show(false)[0].color, "rose");
    }
}
