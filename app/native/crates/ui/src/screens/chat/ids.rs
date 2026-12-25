//! What a chat's messages speak of by id ("T5 finished"): a person reads the titles of agents and orders instead, and
//! the names of the bot's files. A decision's id leads to it.

use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};

use link::calls::plan::refs;
use link::model::Message;

use super::rows;
use crate::screens::{panel, plan};
use crate::{State, screens::chat::markdown::Block};

#[derive(Default)]
pub(super) struct Ids {
    /// By the message's row.
    by: HashMap<String, Vec<String>>,
    /// Those whose names weren't asked for yet.
    new: Vec<String>,
}

impl Ids {
    /// A message was put in place or changed.
    pub fn read(&mut self, m: &Message) {
        let words = m.parts.iter().map(|p| &p.text).chain([&m.text]);
        let each = |w| refs::asks(w).chain(refs::owns(w));
        let mut all: Vec<String> = words.flat_map(|w| each(w)).map(String::from).collect();
        all.sort_unstable();
        all.dedup();
        if all.is_empty() {
            self.by.remove(rows::key(m));
            return;
        }
        self.new.extend(all.iter().cloned());
        self.by.insert(rows::key(m).to_string(), all);
    }

    /// There is a connection again: what it didn't answer is asked once more.
    pub fn again(&mut self) {
        self.new = self.by.values().flatten().cloned().collect();
    }
}

/// Asks for the names of those that came, once the workspace says it has them.
pub(super) fn wanted(s: &mut State) {
    if s.screens.chat.ids.new.is_empty() || !s.features.iter().any(|f| f == "names") {
        return;
    }
    let new = std::mem::take(&mut s.screens.chat.ids.new);
    let (own, new) = new.into_iter().partition(|id| id.starts_with(['D', 'F']));
    plan::own(s, own);
    plan::names(s, new);
}

fn called(s: &State, id: &str) -> Option<String> {
    panel::name(s, id).or_else(|| plan::owned(s, id).map(String::from))
}

/// What a message's ids are called now, as a number for its row's memo.
pub(super) fn said(s: &State, key: &str) -> u64 {
    let Some(all) = s.screens.chat.ids.by.get(key) else {
        return 0;
    };
    let mut hash = DefaultHasher::new();
    all.iter().for_each(|id| called(s, id).hash(&mut hash));
    hash.finish()
}

/// The words with those names in them.
pub(super) fn name(s: &State, blocks: &mut [Block]) {
    super::markdown::name(blocks, &|id| called(s, id));
}
