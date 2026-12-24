//! A list the hub gives in pages, newest first, while new ones come in at its top.

use link::conn::CallError;

/// Each has a number, a newer one a higher.
pub trait Numbered {
    fn number(&self) -> u64;
}

/// The ones before the last page.
#[derive(Default, Clone, Copy, PartialEq, Debug)]
pub enum Older {
    /// There are none.
    #[default]
    None,
    Some,
    Asked,
    Failed,
}

/// A page: what is in it, whether there are older ones, and the number they are before.
pub type Got<T> = Result<(Vec<T>, bool, Option<u64>), CallError>;

pub struct Pages<T> {
    /// Newest first.
    pub all: Vec<T>,
    /// Whether the newest page was read. Until then `all` is what is known already.
    pub read: bool,
    pub older: Older,
    /// The next page is of what is before this.
    pub last: Option<u64>,
    /// Why the newest page couldn't be read.
    pub failed: Option<CallError>,
    /// Counted up when older ones are to be asked for once more at the same place.
    pub again: u32,
}

impl<T> Default for Pages<T> {
    fn default() -> Self {
        Pages {
            all: Vec::new(),
            read: false,
            older: Older::None,
            last: None,
            failed: None,
            again: 0,
        }
    }
}

impl<T: Numbered> Pages<T> {
    pub fn knowing(all: Vec<T>) -> Self {
        Pages { all, ..Pages::default() }
    }

    /// Puts `more` among the others. What came again is as it is now.
    pub fn put(&mut self, more: Vec<T>) {
        let old = std::mem::replace(&mut self.all, more);
        self.all.extend(old);
        self.all.sort_by_key(|l| std::cmp::Reverse(l.number()));
        self.all.dedup_by_key(|l| l.number());
    }

    /// The newest page. What was held stays under it when there is no gap between them.
    pub fn newest(&mut self, got: Got<T>) {
        let (page, more, last) = match got {
            Ok(got) => got,
            Err(why) => return self.failed = Some(why),
        };
        self.failed = None;
        let top = self.all.first().map(T::number);
        let joins = self.read && more && last.is_some_and(|l| top.is_some_and(|t| t >= l));
        let deeper = self.last.is_none_or(|held| last.is_some_and(|l| held <= l));
        if joins && deeper {
            if self.older == Older::Failed {
                self.older = Older::Some;
                self.again += 1;
            }
            return self.put(page);
        }
        // One that happened while this was read isn't in it.
        let newest = page.first().map(T::number);
        self.all.retain(|l| newest.is_some_and(|n| l.number() > n));
        self.put(page);
        self.read = true;
        self.last = last;
        self.older = if more { Older::Some } else { Older::None };
        self.again += 1;
    }

    /// The page before `before`.
    pub fn earlier(&mut self, before: u64, got: Got<T>) {
        if self.last != Some(before) {
            return;
        }
        match got {
            Ok((page, more, last)) => {
                self.put(page);
                self.last = last;
                self.older = if more { Older::Some } else { Older::None };
            }
            Err(_) => self.older = Older::Failed,
        }
    }

    /// Where the next page begins, when it is to be asked for now.
    pub fn ask(&mut self) -> Option<u64> {
        if !matches!(self.older, Older::Some | Older::Failed) {
            return None;
        }
        self.older = Older::Asked;
        self.last
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    impl Numbered for (u64, &str) {
        fn number(&self) -> u64 {
            self.0
        }
    }

    fn page(of: &[u64], more: bool) -> Got<(u64, &'static str)> {
        let all = of.iter().map(|n| (*n, "new")).collect();
        Ok((all, more, of.last().copied()))
    }

    fn held(p: &Pages<(u64, &str)>) -> Vec<u64> {
        p.all.iter().map(|l| l.0).collect()
    }

    #[test]
    fn a_page_joins_what_is_held_or_takes_its_place() {
        let mut p = Pages::knowing(vec![(9, "old"), (4, "old")]);
        p.newest(page(&[8, 7], true));
        // 9 came while it was read; 4 was only known, and what is between isn't.
        assert_eq!(held(&p), [9, 8, 7]);
        assert_eq!(p.ask(), Some(7));
        assert_eq!(p.ask(), None);
        p.earlier(9, page(&[1], false));
        assert_eq!(held(&p), [9, 8, 7]);
        p.earlier(7, page(&[6, 5], true));
        // Read again: the older pages stay, and what changed is as it is now.
        p.all[0].1 = "old";
        p.newest(page(&[10, 9, 8], true));
        assert_eq!(held(&p), [10, 9, 8, 7, 6, 5]);
        assert_eq!((p.all[1].1, p.last), ("new", Some(5)));
        // Much happened meanwhile: nothing is shown as if it followed.
        p.newest(page(&[90, 80], true));
        assert_eq!((held(&p), p.last), (vec![90, 80], Some(80)));
    }

    #[test]
    fn what_failed_is_asked_again_once_there_is_an_answer() {
        let mut p = Pages::default();
        p.newest(page(&[8, 7], true));
        p.ask();
        p.earlier(7, Err(CallError::offline()));
        assert_eq!(p.older, Older::Failed);
        let before = p.again;
        p.newest(page(&[8, 7], true));
        assert!(p.older == Older::Some && p.again > before);
    }
}
