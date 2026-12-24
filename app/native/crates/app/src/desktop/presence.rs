//! Presence (Settings, General): once a minute while the window has the focus, the workspace hears that it has, whose
//! chat is on show, and whether there was input in the last minute. That is the system's idle time: no key or click is
//! ever read, and nothing on screen is sent. Switched off, nothing is.

use std::time::{Duration, Instant};

use link::calls::settings::Ask;
use link::model::Conn;
use rune::{Tx, WakeKey};
use ui::State;
use ui::screens::{Screen, settings, shown};

const EVERY: Duration = Duration::from_secs(60);
/// Linux answers with what the last look found, so one goes before the look that counts.
const EARLY: Duration = Duration::from_secs(1);
const MINUTE: WakeKey = WakeKey::new(0x3171e);

#[derive(Default)]
pub struct Presence {
    /// The minutes run on from the first focus, in front or not: coming and going neither gains one nor loses it.
    since: Option<Instant>,
    /// The next one's end, while in front.
    due: Option<Instant>,
    looked: bool,
}

/// What there is to do, and how long until there is more.
#[derive(Debug, PartialEq)]
enum Now {
    Wait(Duration),
    Look(Duration),
    Tell,
}

impl Presence {
    pub fn focused(&mut self, on: bool, tx: &mut Tx) {
        match self.front(on, Instant::now()) {
            Some(wait) => tx.wake_after_key(MINUTE, wait),
            None => tx.cancel_wake(MINUTE),
        }
    }

    fn front(&mut self, on: bool, now: Instant) -> Option<Duration> {
        self.looked = false;
        self.due = on.then(|| {
            let since = *self.since.get_or_insert(now);
            since + EVERY * ((now - since).as_secs() / EVERY.as_secs() + 1) as u32
        });
        self.due.map(|due| (due - now).saturating_sub(EARLY))
    }

    fn at(&mut self, now: Instant) -> Option<Now> {
        let left = self.due?.saturating_duration_since(now);
        if left.is_zero() {
            return Some(Now::Tell);
        }
        if left <= EARLY && !self.looked {
            self.looked = true;
            return Some(Now::Look(left));
        }
        Some(Now::Wait(if self.looked { left } else { left - EARLY }))
    }

    /// Runs with every frame and wake; does something twice a minute.
    pub fn poll(&mut self, s: &State, tx: &mut Tx) {
        let wait = match self.at(Instant::now()) {
            None => return,
            // A wake counts from when its frame began, a little before now, so it can come a little early and is then
            // spent: every look asks for the next one.
            Some(Now::Wait(left)) => left,
            Some(Now::Look(left)) => {
                rune::system_idle_time();
                left
            }
            Some(Now::Tell) => {
                if let Some(ask) = word(s) {
                    s.send(ask.into());
                }
                return self.focused(true, tx);
            }
        };
        tx.wake_after_key(MINUTE, wait.max(Duration::from_millis(1)));
    }
}

/// This minute's word: none while it is switched off, or the workspace takes none.
fn word(s: &State) -> Option<Ask> {
    let takes = matches!(s.conn, Conn::Live { .. }) && s.features.iter().any(|f| f == "presence");
    (takes && settings::presence(s)).then(|| Ask::Presence {
        input: rune::system_idle_time().is_none_or(|idle| idle < EVERY),
        bot: s.open.clone().filter(|_| shown(s) == Screen::Chat),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_minute_is_told_once_while_in_front_and_leaving_does_not_begin_it_anew() {
        let mut p = Presence::default();
        let from = Instant::now();
        let at = |s: u64| from + Duration::from_secs(s);
        assert_eq!(p.at(at(0)), None, "never in front: nothing to wake for");
        assert_eq!(p.front(true, at(0)), Some(Duration::from_secs(59)));
        assert_eq!(p.at(at(30)), Some(Now::Wait(Duration::from_secs(29))));
        assert_eq!(p.at(at(59)), Some(Now::Look(EARLY)));
        assert_eq!(p.at(at(59)), Some(Now::Wait(EARLY)));
        assert_eq!(p.at(at(60)), Some(Now::Tell));
        assert_eq!(p.front(true, at(60)), Some(Duration::from_secs(59)));
        assert_eq!(p.front(false, at(70)), None);
        assert_eq!(p.at(at(200)), None);
        assert_eq!(p.front(true, at(210)), Some(Duration::from_secs(29)));
    }

    #[test]
    fn a_wake_that_comes_a_little_early_asks_for_the_next() {
        let ui = |_: &State, _: &mut rune::Cx<State>| rune::col();
        let env = rune::Env::new(false, 1.0);
        for (left, looked) in [
            (EARLY + Duration::from_millis(500), false),
            (EARLY / 2, true),
        ] {
            let mut rt = rune::Runtime::new(State::default(), ui, (100.0, 100.0), env);
            let mut p = Presence {
                due: Some(Instant::now() + left),
                looked,
                ..Presence::default()
            };
            rt.update(|s, tx| p.poll(s, tx));
            rt.frame(1.0);
            let due = rt.wake_deadline().expect("the next wake");
            assert!((0.2..=0.5).contains(&(due - 1.0)), "{due}");
        }
    }

    #[test]
    fn only_a_workspace_that_takes_it_hears_it() {
        let mut s = State {
            conn: Conn::Live {
                hub: String::new(),
                protocol: 0,
            },
            ..State::default()
        };
        assert!(word(&s).is_none());
        s.features = vec!["presence".into()];
        assert!(word(&s).is_some());
        s.shell.keep("settings", "no-presence");
        assert!(word(&s).is_none());
    }
}
