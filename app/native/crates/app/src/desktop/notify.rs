//! One notification per message: what is worth one is the hub's word (`link::calls::alerts`), this decides whether and
//! when it shows, and when it goes again. The rules are today's app's (`shell/notifier.ts`). It only decides; `mod.rs`
//! posts and removes.

use link::calls::alerts::{Alert, Kind};
use link::model::{Bot, BotId};
use rune_notify::{Click, Notification};
use ui::State;

const MINUTE: i64 = 60_000;
/// Message ids remembered, so none shows twice in a run.
const KEPT: usize = 200;

#[derive(Default)]
pub struct Notices {
    shown: Vec<Shown>,
    /// Messages that had theirs.
    had: Vec<String>,
    /// Kept back by quiet hours.
    held: Vec<Alert>,
    quiet: Vec<(i64, i64)>,
}

struct Shown {
    id: String,
    bot: Option<BotId>,
    kind: Kind,
    /// Its bot was seen waiting on the person since: read again, it can go. The bot's row may come after its alert.
    counted: bool,
}

#[derive(Debug, Default, PartialEq)]
pub struct Change {
    pub remove: Vec<String>,
    /// Each with its id.
    pub post: Vec<(String, Alert)>,
}

impl Notices {
    pub fn heard(&mut self, s: &State, alert: Alert, looking: bool, now: i64) -> Change {
        // The link catches up after a gap: what the person has dealt with elsewhere, or is long past, stays quiet.
        let age = now - alert.at;
        let asks = matches!(alert.kind, Kind::Reply | Kind::Approval);
        let waits = find(s, alert.bot.as_ref()).is_some_and(|b| b.needs_you);
        if age > 60 * MINUTE || asks && age > MINUTE && !waits {
            return Change::default();
        }
        if !alert.urgent && self.quiet_until(now).is_some() {
            self.held.push(alert);
            return Change::default();
        }
        self.show(s, alert, looking)
    }

    fn show(&mut self, s: &State, alert: Alert, looking: bool) -> Change {
        let mut change = Change::default();
        let wanted = ui::screens::settings::tells(s, alert.kind);
        if !wanted || looking && looks_at(s, alert.bot.as_ref()) {
            return change;
        }
        if let Some(message) = &alert.message {
            if self.had.contains(message) {
                return change;
            }
            if self.had.len() == KEPT {
                self.had.remove(0);
            }
            self.had.push(message.clone());
        }
        if alert.bot.is_some() {
            let same = |n: &Shown, kind| n.bot == alert.bot && n.kind == kind;
            // "Waiting for your reply" says nothing beside the approval it waits on.
            if alert.kind == Kind::Reply && self.shown.iter().any(|n| same(n, Kind::Approval)) {
                return change;
            }
            change.remove = self.take(|n| same(n, Kind::Reply));
        }
        let id = id(&alert);
        change.remove.retain(|gone| *gone != id);
        self.shown.retain(|n| n.id != id);
        self.shown.push(Shown {
            id: id.clone(),
            bot: alert.bot.clone(),
            kind: alert.kind,
            counted: false,
        });
        change.post.push((id, alert));
        change
    }

    /// The ones to take away: their chat is on show, or was read or answered, here or on another device.
    pub fn read(&mut self, s: &State, looking: bool) -> Vec<String> {
        for n in &mut self.shown {
            n.counted |= find(s, n.bot.as_ref()).is_some_and(waits);
        }
        self.take(|n| {
            let Some(bot) = &n.bot else { return false };
            let read = !find(s, Some(bot)).is_some_and(waits);
            looking && looks_at(s, Some(bot)) || n.counted && read
        })
    }

    pub fn clicked(&mut self, id: &str) {
        self.shown.retain(|n| n.id != id);
    }

    pub fn set_quiet(&mut self, windows: Vec<(i64, i64)>) {
        self.quiet = windows;
    }

    fn quiet_until(&self, now: i64) -> Option<i64> {
        let on = self
            .quiet
            .iter()
            .filter(|(from, to)| (*from..*to).contains(&now));
        on.map(|(_, to)| *to).max()
    }

    /// When to call `release`, while something is held.
    pub fn due(&self, now: i64) -> Option<i64> {
        (!self.held.is_empty()).then(|| self.quiet_until(now).unwrap_or(now))
    }

    /// Quiet hours are over: what still needs the person shows now.
    pub fn release(&mut self, s: &State, looking: bool, now: i64) -> Change {
        let mut all = Change::default();
        if self.quiet_until(now).is_some() {
            return all;
        }
        for alert in std::mem::take(&mut self.held) {
            if alert.bot.is_some() && !find(s, alert.bot.as_ref()).is_some_and(waits) {
                continue;
            }
            let one = self.show(s, alert, looking);
            all.post.retain(|(id, _)| !one.remove.contains(id));
            all.remove.extend(one.remove);
            all.post.extend(one.post);
        }
        all
    }

    fn take(&mut self, goes: impl Fn(&Shown) -> bool) -> Vec<String> {
        let gone = self.shown.extract_if(.., |n| goes(n));
        gone.map(|n| n.id).collect()
    }
}

fn find<'s>(s: &'s State, bot: Option<&BotId>) -> Option<&'s Bot> {
    s.bots.iter().find(|b| Some(&b.id) == bot)
}

fn waits(bot: &Bot) -> bool {
    bot.unread > 0 || bot.needs_you
}

/// Whether the window shows this bot's chat.
pub fn looks_at(s: &State, bot: Option<&BotId>) -> bool {
    // `shown`, as a workspace that can't be reached or used covers the chat that is open.
    bot.is_some() && ui::screens::shown(s) == ui::screens::Screen::Chat && s.open.as_ref() == bot
}

fn id(alert: &Alert) -> String {
    let (machine, project) = alert
        .bot
        .as_ref()
        .map_or(("", ""), |b| (&b.machine, &b.project));
    match &alert.message {
        Some(message) => message.clone(),
        None => format!("{machine}/{project}/{:?}", alert.kind),
    }
}

/// What the system shows. The hub's one line, as on the phone; a click brings back where it leads.
pub fn notification(s: &State, id: &str, alert: &Alert) -> Notification {
    let title = find(s, alert.bot.as_ref()).map(|b| b.title.as_str());
    let title = title.filter(|t| !t.is_empty());
    let mut n = Notification::new(id, title.unwrap_or("fleetd needs you"))
        .body(&alert.text)
        .info("id", id);
    if let Some(bot) = &alert.bot {
        n = n
            .info("machine", &bot.machine)
            .info("project", &bot.project);
        if cfg!(target_os = "macos") {
            // Notification Center stacks a bot's. Some Linux servers would show only the newest of a group.
            n = n.group(format!("{}/{}", bot.machine, bot.project));
        }
    }
    match &alert.message {
        Some(message) => n.info("message", message),
        None => n,
    }
}

pub const TEST: &str = "test";

/// The one Settings sends on request; a click leads back there.
pub fn test() -> Notification {
    let says = "Notifications are on. This is how fleetd tells you something needs you.";
    Notification::new(TEST, "fleetd")
        .body(says)
        .info("id", TEST)
}

/// Where a click leads: the notification's id, its chat and the message in it.
pub struct Lead {
    pub id: String,
    pub bot: Option<BotId>,
    pub message: Option<String>,
}

pub fn lead(click: &Click) -> Lead {
    let get = |key: &str| click.get(key).map(str::to_owned);
    Lead {
        id: get("id").unwrap_or_default(),
        bot: get("machine")
            .zip(get("project"))
            .map(|(machine, project)| BotId { machine, project }),
        message: get("message"),
    }
}

/// Bots with something unread or waiting on the person, and other workspaces where one does. A hidden bot counts only
/// when it needs them.
pub fn badge(s: &State) -> u32 {
    let hidden = s.sections.iter().find(|x| x.id == link::model::HIDDEN);
    let hides = |bot: &Bot| hidden.is_some_and(|x| x.bots.contains(&bot.id));
    let bots = s
        .bots
        .iter()
        .filter(|b| b.needs_you || b.unread > 0 && !hides(b));
    let others = s
        .workspaces
        .iter()
        .filter(|w| w.id != s.workspace && w.needs_you);
    (bots.count() + others.count()) as u32
}

#[cfg(test)]
mod tests {
    use super::*;
    use link::model::{Section, Workspace};

    const NOW: i64 = 1_798_104_600_000;

    fn id(project: &str) -> BotId {
        BotId {
            machine: "devbox".into(),
            project: project.into(),
        }
    }

    fn state(bots: &[(&str, u32, bool)]) -> State {
        State {
            bots: bots
                .iter()
                .map(|(p, unread, needs_you)| Bot {
                    id: id(p),
                    title: p.to_uppercase(),
                    unread: *unread,
                    needs_you: *needs_you,
                    ..Bot::default()
                })
                .collect(),
            ..State::default()
        }
    }

    fn alert(project: &str, kind: Kind, message: Option<&str>) -> Alert {
        Alert {
            bot: Some(id(project)),
            kind,
            message: message.map(Into::into),
            text: "words".into(),
            at: NOW,
            ..Alert::default()
        }
    }

    fn posted(change: &Change) -> Vec<&str> {
        change.post.iter().map(|(id, _)| id.as_str()).collect()
    }

    #[test]
    fn a_message_has_one_and_it_goes_when_read() {
        let (mut n, mut s) = (Notices::default(), state(&[("a", 0, false)]));
        let one = n.heard(&s, alert("a", Kind::Other, Some("m1")), false, NOW);
        assert_eq!(posted(&one), ["m1"]);
        let again = n.heard(&s, alert("a", Kind::Other, Some("m1")), false, NOW);
        assert_eq!(again, Change::default());
        // The row hasn't counted it yet: not read, only early.
        assert!(n.read(&s, false).is_empty());
        s.bots[0].unread = 1;
        assert!(n.read(&s, false).is_empty());
        s.bots[0].unread = 0;
        assert_eq!(n.read(&s, false), ["m1"]);
        assert!(n.read(&s, false).is_empty());
    }

    #[test]
    fn the_chat_on_show_needs_none() {
        let (mut n, mut s) = (
            Notices::default(),
            state(&[("a", 1, false), ("b", 1, false)]),
        );
        s.open_chat(id("a"), None);
        let a = || alert("a", Kind::Other, Some("m1"));
        assert_eq!(n.heard(&s, a(), true, NOW), Change::default());
        // Open, but the window is behind another.
        assert_eq!(posted(&n.heard(&s, a(), false, NOW)), ["m1"]);
        let b = n.heard(&s, alert("b", Kind::Other, Some("m2")), true, NOW);
        assert_eq!(posted(&b), ["m2"]);
        // Back at the window: that chat's goes, the other stays.
        assert_eq!(n.read(&s, true), ["m1"]);
        // Open, but signed out: the way in covers it.
        s.conn = link::model::Conn::SignedOut { note: None };
        let hidden = n.heard(&s, alert("a", Kind::Other, Some("m3")), true, NOW);
        assert_eq!(posted(&hidden), ["m3"]);
    }

    #[test]
    fn what_is_switched_off_in_settings_shows_none() {
        let (mut n, mut s) = (Notices::default(), state(&[("a", 0, true)]));
        s.shell.keep("settings", "no-needs");
        let mut shows = |s: &State, kind| {
            let change = n.heard(s, alert("a", kind, None), false, NOW);
            !change.post.is_empty()
        };
        assert!(!shows(&s, Kind::Approval) && !shows(&s, Kind::Reply) && shows(&s, Kind::Done));
        s.shell.keep("settings", "");
        assert!(shows(&s, Kind::Approval));
    }

    #[test]
    fn an_approval_says_it_better_than_waiting_for_a_reply() {
        let (mut n, s) = (Notices::default(), state(&[("a", 0, true)]));
        let reply = n.heard(&s, alert("a", Kind::Reply, None), false, NOW);
        assert_eq!(posted(&reply), ["devbox/a/Reply"]);
        let approval = n.heard(&s, alert("a", Kind::Approval, Some("m")), false, NOW);
        assert_eq!(approval.remove, ["devbox/a/Reply"]);
        assert_eq!(posted(&approval), ["m"]);
        let reply = n.heard(&s, alert("a", Kind::Reply, None), false, NOW);
        assert_eq!(reply, Change::default());
    }

    #[test]
    fn after_a_gap_only_what_still_waits() {
        let (mut n, mut s) = (Notices::default(), state(&[("a", 0, false)]));
        let old = |minutes, kind| Alert {
            at: NOW - minutes * MINUTE,
            ..alert("a", kind, None)
        };
        let shows = |n: &mut Notices, s: &State, a| !n.heard(s, a, false, NOW).post.is_empty();
        assert!(!shows(&mut n, &s, old(5, Kind::Approval)));
        assert!(shows(&mut n, &s, old(5, Kind::Done)));
        assert!(!shows(&mut n, &s, old(61, Kind::Done)));
        s.bots[0].needs_you = true;
        assert!(shows(&mut n, &s, old(5, Kind::Approval)));
    }

    #[test]
    fn quiet_hours_hold_all_but_urgent() {
        let s = state(&[("a", 1, false), ("b", 0, false)]);
        let mut n = Notices::default();
        n.set_quiet(vec![(NOW - MINUTE, NOW + MINUTE)]);
        let urgent = Alert {
            urgent: true,
            ..alert("a", Kind::Other, Some("now"))
        };
        assert_eq!(posted(&n.heard(&s, urgent, false, NOW)), ["now"]);
        assert_eq!(n.due(NOW), None);
        for (bot, message) in [("a", "later"), ("b", "read since")] {
            let held = n.heard(&s, alert(bot, Kind::Other, Some(message)), false, NOW);
            assert_eq!(held, Change::default());
        }
        assert_eq!(n.due(NOW), Some(NOW + MINUTE));
        assert_eq!(n.release(&s, false, NOW), Change::default());
        let out = n.release(&s, false, NOW + MINUTE);
        assert_eq!(posted(&out), ["later"]);
        assert_eq!(n.due(NOW + MINUTE), None);
    }

    #[test]
    fn the_badge_counts_bots_and_other_workspaces() {
        let mut s = state(&[
            ("a", 7, false),
            ("b", 0, true),
            ("c", 2, false),
            ("d", 0, false),
        ]);
        s.sections = vec![Section {
            id: link::model::HIDDEN.into(),
            name: String::new(),
            bots: vec![id("b"), id("c")],
        }];
        let workspace = |id: &str| Workspace {
            id: id.into(),
            needs_you: true,
            ..Workspace::default()
        };
        s.workspaces = vec![workspace("here"), workspace("there")];
        s.workspace = "here".into();
        assert_eq!(badge(&s), 3);
    }
}
