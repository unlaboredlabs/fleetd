//! Giving a key back: this app's own key on a workspace is revoked there, as today's app does when it signs out.
use std::time::{Duration, Instant};

use crate::address::Origin;
use crate::conn::{self, CALL_TIMEOUT, CallError, End, Io, Owner, Target, Turn};
use crate::json::{Json, Obj};
use crate::model::Conn;
use crate::net::Wait;
use crate::seal::Secret;

pub const TRY_FOR: Duration = Duration::from_secs(5);
const PAUSES: [Duration; 2] = [Duration::from_secs(1), Duration::from_secs(4)];

/// `attempt` until it says done: three times in all.
pub fn tries(mut attempt: impl FnMut() -> bool) -> bool {
    for pause in PAUSES {
        if attempt() {
            return true;
        }
        std::thread::sleep(pause);
    }
    attempt()
}

struct Errand {
    until: Instant,
    /// The revoke is on its way: the workspace answers it by ending the link, and then refuses the key.
    asked: bool,
    over: Option<bool>,
}

/// Whether the workspace has dropped `key`, over a link of its own.
pub fn revoke(hub: &Origin, key: &Secret) -> bool {
    let Ok(wait) = Wait::new() else { return false };
    let mut errand = Errand {
        until: Instant::now() + TRY_FOR,
        asked: false,
        over: None,
    };
    let target = Target {
        hub: hub.clone(),
        key: key.words(),
        cloud: false,
    };
    match conn::run(&target, &wait, &mut Io::default(), &mut errand) {
        End::Refused(_) => true,
        End::Left => errand.over == Some(true),
    }
}

impl Owner for Errand {
    type Tag = ();
    fn state(&mut self, _: &mut Io<()>, _: Conn) {}
    fn ready(&mut self, io: &mut Io<()>, _: Vec<String>) {
        self.asked = false;
        io.call("people_list", "{}", CALL_TIMEOUT, ());
    }
    fn snapshot(&mut self, _: &mut Io<()>, _: Json<'_>, _: bool) {}
    fn event(&mut self, _: &mut Io<()>, _: Json<'_>) {}
    fn delta(&mut self, _: &mut Io<()>, _: Json<'_>) {}
    fn answer(&mut self, io: &mut Io<()>, (): (), answer: Result<Json<'_>, CallError>) {
        match answer {
            Ok(_) if self.asked => self.over = Some(true),
            Ok(people) => match people.get("thisDevice").and_then(Json::str) {
                Some(id) => {
                    self.asked = true;
                    let input = Obj::new().str("keyId", &id).end();
                    io.call("device_revoke", &input, CALL_TIMEOUT, ());
                }
                None => self.over = Some(false),
            },
            // The link ended under it: the next one says whether the key still counts.
            Err(e) if matches!(&*e.code, "disconnected" | "offline") => {}
            Err(_) => self.over = Some(false),
        }
    }
    fn jobs(&mut self, _: &mut Io<()>) -> Turn {
        if self.over.is_some() || Instant::now() >= self.until {
            Turn::Leave
        } else {
            Turn::Stay
        }
    }
    fn queued(&self) -> bool {
        self.over.is_some()
    }
    fn due(&self) -> Option<Instant> {
        Some(self.until)
    }
}
