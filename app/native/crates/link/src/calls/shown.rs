//! What is on show of an area, read one at a time, and once more after it when it changed or another took its place.

use super::Reading;
use crate::conn::CallError;
use crate::model::Trouble;

#[derive(Debug)]
pub struct Shown<K> {
    on: Option<K>,
    reading: Reading,
}

impl<K> Default for Shown<K> {
    fn default() -> Self {
        Shown {
            on: None,
            reading: Reading::default(),
        }
    }
}

/// Each gives what to read now, if anything.
impl<K: Clone> Shown<K> {
    pub fn on(&self) -> Option<&K> {
        self.on.as_ref()
    }
    /// This is on show now, or nothing is.
    pub fn show(&mut self, on: Option<K>) -> Option<K> {
        self.on = on;
        self.want()
    }
    /// It changed, or the link is back.
    pub fn want(&mut self) -> Option<K> {
        let on = self.on.clone()?;
        self.reading.want().then_some(on)
    }
    /// An answer is here.
    pub fn came(&mut self) -> Option<K> {
        if !self.reading.came() {
            return None;
        }
        if self.on.is_none() {
            self.reading = Reading::default();
        }
        self.on.clone()
    }
}

/// The hub answered with something this build can't read.
pub fn unread() -> CallError {
    CallError {
        code: "invalid".into(),
        message: "The workspace answered with something this app can't read.".into(),
        fix: Some("Update the app.".into()),
        reason: None,
    }
}

impl From<CallError> for Trouble {
    fn from(e: CallError) -> Self {
        Trouble {
            code: e.code,
            message: e.message,
            fix: e.fix,
        }
    }
}
