//! What a message carries besides words: approvals, asks, sealed secrets, sign-ins, a new bot. The link says what they
//! are and how they stand (`link::calls::approvals`); here is how they look, what is typed for them, and the one answer
//! each takes. What is typed stays in a field that wipes itself and leaves this only sealed, in the link.

mod approval;
mod bot;
pub(super) mod frame;
mod google;
mod import;
mod own;
pub(super) mod say;
mod secret;
mod shot;
mod signin;
#[cfg(test)]
mod tests;

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};

use link::calls::approvals::proposal::clone_percent;
use link::calls::approvals::words::{Tried, outcome, went};
use link::calls::approvals::{About, Act, Heard, Item, Request, State as Stands};
use link::model::{Bot, Command, Conn, Machine, Message};
use rune::{Cx, El, Tx, col};

use crate::State;
use crate::theme;
use frame::{Paper, WIDTH};
pub use own::{Form, Own};

/// Everything the cards know besides the messages.
#[derive(Default)]
pub struct Cards {
    machines: Vec<Machine>,
    /// What the hub can do.
    features: Vec<String>,
    /// How far a bot's repository is cloned, by the clone's id.
    clones: BTreeMap<String, Option<u8>>,
    /// The hub's newest requests, as read number `read` found them.
    requests: BTreeMap<String, Request>,
    read: u64,
    own: BTreeMap<String, Own>,
    /// What a card has that nothing was done on.
    blank: Own,
    /// The form behind a sign-in's "Other ways"; one at a time.
    form: Form,
    /// The long texts opened whole, by where they are.
    long: BTreeSet<String>,
    /// The cards shown while they waited, with what they said then: answered, they stay as they were.
    seen: RefCell<BTreeMap<String, Seen>>,
    /// How wide the chat leaves a card; none before the first is laid out.
    wide: Option<f32>,
}

#[derive(Clone, Default)]
struct Seen {
    note: Option<String>,
    /// Why nothing could be given.
    problem: Option<String>,
}

impl Cards {
    pub fn apply(&mut self, heard: Heard) {
        match heard {
            Heard::Cleared => {
                *self = Self {
                    machines: std::mem::take(&mut self.machines),
                    features: std::mem::take(&mut self.features),
                    wide: self.wide,
                    ..Self::default()
                }
            }
            Heard::Requests { read, all } if read >= self.read => {
                self.read = read;
                self.requests = all.into_iter().map(|r| (r.id.clone(), r)).collect();
                for (id, own) in &mut self.own {
                    let Some(request) = self.requests.get(id) else {
                        continue;
                    };
                    if read > own.after {
                        own.sent = None;
                    }
                    if request.now.state != Stands::Open {
                        own.over();
                        self.form.over(id);
                    }
                }
            }
            Heard::Requests { .. } => {}
            Heard::Took {
                request,
                after,
                now,
            } => {
                self.form.over(&request);
                let own = self.own(&request);
                own.over();
                own.acting = None;
                own.after = after;
                own.sent = Some(now);
            }
            Heard::Failed { request, code, why } => {
                self.form.failed(&request);
                let own = self.own(&request);
                own.failed = own.acting.take().map(|tried| (tried, code));
                own.why = why;
            }
            // The answer to what was sent from here may still come: it knows more, and takes this one's place.
            Heard::Ended { request, now } => {
                let own = self.own(&request);
                if own.sent.is_none() {
                    own.over();
                    own.acting = None;
                    own.sent = Some(now);
                }
            }
            Heard::Picker { request, now } => {
                if self.form.heard(&request, now) {
                    let own = self.own(&request);
                    own.acting = Some(Tried::Fill);
                    own.failed = None;
                }
            }
        }
    }

    pub fn machines(&mut self, all: Vec<Machine>) {
        self.machines = all;
    }

    pub fn features(&mut self, all: Vec<String>) {
        self.features = all;
    }

    pub fn clone(&mut self, id: String, phase: &str, percent: Option<f64>) {
        let seen = self.clones.get(&id).copied().flatten();
        self.clones.insert(id, clone_percent(phase, percent, seen));
    }

    /// It still wants an answer, and none is on its way.
    pub fn waits(&self, item: &Item) -> bool {
        let sent = self
            .own
            .get(&item.request)
            .is_some_and(|own| own.sent.is_some());
        !sent && item.now(self.requests.get(&item.request)).state == Stands::Open
    }

    /// A message came or changed: what was typed for a card that is answered in it goes.
    pub fn posted(&mut self, item: &Item) {
        if item.posted.state != Stands::Open {
            if let Some(own) = self.own.get_mut(&item.request) {
                own.over();
            }
            self.form.over(&item.request);
        }
    }

    fn own(&mut self, request: &str) -> &mut Own {
        if !self.own.contains_key(request) {
            self.own.insert(request.into(), Own::default());
        }
        self.own.get_mut(request).unwrap_or(&mut self.blank)
    }

    /// Opens a long text whole, or closes it.
    fn flip(&mut self, place: &str) {
        if !self.long.remove(place) {
            self.long.insert(place.into());
        }
    }

    /// The layout changes at these widths and nowhere between.
    fn shape(wide: f32) -> usize {
        [340.0, 360.0, 400.0, 420.0, 500.0]
            .iter()
            .filter(|w| wide > **w)
            .count()
    }
}

impl State {
    fn asking(&self) -> Option<&Bot> {
        let open = self.open.as_ref()?;
        self.bots.iter().find(|b| b.id == *open)
    }

    fn live(&self) -> bool {
        matches!(self.conn, Conn::Live { .. })
    }

    /// Whether `request` takes an answer now: once, while it waits and the link is up. Then `tried` is on its way.
    fn begin(&mut self, request: &str, tried: Tried) -> bool {
        let held = self.cards.requests.get(request);
        if !self.live() || held.is_some_and(|r| r.now.state != Stands::Open) {
            return false;
        }
        let own = self.cards.own(request);
        if own.acting.is_some() || own.sent.is_some() {
            return false;
        }
        own.acting = Some(tried);
        own.failed = None;
        own.confirming = None;
        true
    }

    fn act(&self, act: Act) {
        self.send(Command::Card(act));
    }
}

/// The answer's button goes while it is on its way: focus stays on the card, where Enter tries again.
fn keep_focus(request: &str, tx: &mut Tx) {
    tx.focus(card_key(request), tx.by_keys());
}

/// How wide the chat leaves a card; the page is drawn again only where a card's layout changes.
fn measured(s: &mut State, [_, _, wide, _]: [f32; 4], tx: &mut Tx) {
    let was = s.cards.wide.map(Cards::shape);
    s.cards.wide = Some(wide);
    if was == Some(Cards::shape(wide)) {
        tx.live_only();
    }
}

fn card_key(request: &str) -> String {
    format!("card:{request}")
}

/// The card under a message's words, or none.
pub fn card(s: &State, message: &Message, cx: &mut Cx<State>) -> Option<El> {
    let item = message.card.as_deref()?;
    let cards = &s.cards;
    let held = cards.requests.get(&item.request);
    let own = cards.own.get(&item.request).unwrap_or(&cards.blank);
    let mut now = item.now(held).into_owned();
    if let Some(sent) = &own.sent {
        now = now.then(sent);
    }
    let open = now.state == Stands::Open;
    let mut seen = cards.seen.borrow_mut();
    if open {
        seen.entry(item.request.clone()).or_default().note = now.note.clone();
    }
    let stays = seen.get(&item.request).cloned();
    drop(seen);
    let how = outcome(item, &now);
    let went = how.as_ref().map(|(tone, words)| {
        let words = match &stays {
            Some(seen) => went(words, now.note.as_deref(), seen.note.as_deref()),
            None => words.clone(),
        };
        (*tone, words)
    });
    let note = match &stays {
        Some(seen) => seen.note.clone(),
        None => now.note.clone(),
    };
    let p = Paper {
        t: theme::of(cx),
        s,
        item,
        request: &item.request,
        run: item.run(held),
        own,
        open,
        live: s.live(),
        stays: stays.is_some(),
        done: !open && stays.is_some(),
        note,
        problem: stays.and_then(|s| s.problem),
        went,
        now,
        wide: cards.wide.unwrap_or(WIDTH),
    };
    // A proposed bot's card stays as it is answered, and becomes the bot.
    let folds = !p.stays && !matches!(item.about, About::Bot(_));
    let folded = (how.filter(|_| folds))
        .map(|(tone, words)| frame::folded(p.t, p.request, tone, words, own.opened));
    if folded.is_some() && !own.opened {
        return folded;
    }
    let drawn = match &item.about {
        About::Bot(made) => bot::card(&p, made, cx),
        About::Secret { .. } => secret::card(&p, cx),
        About::SignIn { .. } => signin::card(&p, cx),
        About::Import { .. } => import::card(&p, cx),
        _ => approval::card(&p, cx),
    };
    Some(match folded {
        None => drawn,
        Some(line) => col().w_full().gap(6.0).child(line).child(drawn),
    })
}

/// The whole window's layer a card opened, over the chat.
pub fn layer(s: &State, cx: &mut Cx<State>) -> Option<El> {
    signin::other_ways(s, cx)
}
