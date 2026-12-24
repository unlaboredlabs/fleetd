//! What a chat's cards say of what goes on elsewhere: an agent's task, and the links of running pages.

use std::collections::BTreeMap;
use std::time::Duration;

use super::shown::unread;
use super::{Desk, Reading};
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::Trouble;
use crate::wire;
use crate::wire::{Raw, Shape, Time, Wire};

/// A stopped page's server is started first, and its port waited for.
const START: Duration = Duration::from_secs(120);

wire! {
    TaskIn = "Task" {
        id "taskId": String,
        title "title": String,
        state "state": String,
        parked "parked": Option<Raw>,
    }
    TaskOut = "TaskGetOutput" { task "task": TaskIn }
    /// A port of a machine, open to the workspace's people until it ends.
    Link = "ShareLink" {
        name "name": String,
        port "port": u32,
        machine "machineId": String,
        label "label": Option<String>,
        until "expiresAt": Time,
    }
    LinksOut = "ShareLinksListOutput" { links "links": Vec<Link> }
    OpenOut = "ShareLinkOpenOutput" {
        url "url": Option<String>,
        stopped "stopped": bool,
        restartable "restartable": bool,
        why "why": Option<String>,
    }
}

pub const CALLS: &[&str] = &["share_link_open", "share_links_list", "task_get"];

pub fn shapes() -> Vec<Shape> {
    vec![TaskOut::shape(), LinksOut::shape(), OpenOut::shape()]
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Task {
    pub title: String,
    pub state: TaskState,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TaskState {
    Queued,
    Running,
    Waiting,
    /// At work or waiting, until its account may go on.
    Paused,
    Done,
    Failed,
    Cancelled,
    /// A word newer than this build.
    Other,
}

impl From<TaskIn> for Task {
    fn from(t: TaskIn) -> Self {
        let state = match (t.state.as_str(), t.parked) {
            ("running" | "idle", Some(_)) => TaskState::Paused,
            ("queued", _) => TaskState::Queued,
            ("running", _) => TaskState::Running,
            ("idle", _) => TaskState::Waiting,
            ("done", _) => TaskState::Done,
            ("failed", _) => TaskState::Failed,
            ("cancelled", _) => TaskState::Cancelled,
            _ => TaskState::Other,
        };
        Task {
            title: t.title,
            state,
        }
    }
}

#[derive(Debug)]
pub enum Ask {
    /// Its card is on show: it is read now, and again whenever it changed.
    Task(String),
    /// A card of a running page is on show.
    Links,
    /// `restart`: starts what runs there first, when it stopped.
    Open { name: String, restart: bool },
    /// Another chat is on show: its cards ask for theirs.
    Leave,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    /// `None`: it isn't in this workspace any more.
    Task(String, Result<Option<Task>, Trouble>),
    Links(Vec<Link>),
    Opened(String, Result<Way, Trouble>),
}

/// Where a running page's link leads.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Way {
    /// Good once, and for a minute.
    To(String),
    /// Nothing answers on its port.
    Stopped {
        restartable: bool,
        why: Option<String>,
    },
}

pub enum Tag {
    Task(String),
    Links,
    Open(String),
}

#[derive(Default)]
pub struct Area {
    /// The tasks on show.
    tasks: BTreeMap<String, Reading>,
    /// Whether a page's card is.
    links: bool,
    reading: Reading,
}

fn task(desk: &mut dyn Desk<Area>, id: &str) {
    let input = Obj::new().str("taskId", id).end();
    desk.call("task_get", &input, CALL_TIMEOUT, Tag::Task(id.into()));
}

impl Area {
    fn read_links(&mut self, desk: &mut dyn Desk<Self>) {
        if self.links && self.reading.want() {
            desk.call("share_links_list", "{}", CALL_TIMEOUT, Tag::Links);
        }
    }
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        match ask {
            Ask::Task(id) => {
                if self.tasks.entry(id.clone()).or_default().want() {
                    task(desk, &id);
                }
            }
            Ask::Links => {
                self.links = true;
                self.read_links(desk);
            }
            Ask::Open { name, restart } => {
                let input = Obj::new().str("name", &name);
                let input = if restart {
                    input.bool("restart", true)
                } else {
                    input
                };
                let timeout = if restart { START } else { CALL_TIMEOUT };
                desk.call("share_link_open", &input.end(), timeout, Tag::Open(name));
            }
            Ask::Leave => {
                self.tasks.clear();
                self.links = false;
            }
        }
    }

    fn answer(&mut self, desk: &mut dyn Desk<Self>, tag: Tag, answer: Result<Json<'_>, CallError>) {
        match tag {
            Tag::Task(id) => {
                let Some(reading) = self.tasks.get_mut(&id) else {
                    return;
                };
                if reading.came() {
                    task(desk, &id);
                }
                let got = match answer.and_then(|j| TaskOut::wire(j).ok_or_else(unread)) {
                    Ok(out) => Ok(Some(out.task.into())),
                    Err(e) if e.code == "not_found" => Ok(None),
                    Err(e) => Err(e.into()),
                };
                desk.say(Heard::Task(id, got));
            }
            Tag::Links => {
                // Wanted again meanwhile, maybe for one that this answer is too old for.
                if self.reading.came() {
                    return desk.call("share_links_list", "{}", CALL_TIMEOUT, Tag::Links);
                }
                // Not read, a card says what its message says.
                if let Some(out) = answer.ok().and_then(LinksOut::wire) {
                    desk.say(Heard::Links(out.links));
                }
            }
            Tag::Open(name) => {
                let got = answer.and_then(|j| OpenOut::wire(j).ok_or_else(unread));
                let way = got.map(|o| match o.url.filter(|_| !o.stopped) {
                    Some(url) => Way::To(url),
                    None => Way::Stopped {
                        restartable: o.restartable,
                        why: o.why.filter(|w| !w.is_empty()),
                    },
                });
                desk.say(Heard::Opened(name, way.map_err(Trouble::from)));
            }
        }
    }

    fn event(&mut self, desk: &mut dyn Desk<Self>, kind: &str, event: Json<'_>) {
        if !kind.starts_with("task.") || self.tasks.is_empty() {
            return;
        }
        let id = event.get("data").and_then(|d| d.get("taskId")?.str());
        if let Some(id) = id
            && let Some(reading) = self.tasks.get_mut(&*id)
            && reading.want()
        {
            task(desk, &id);
        }
    }

    fn connected(&mut self, desk: &mut dyn Desk<Self>, resumed: bool) {
        if resumed {
            return;
        }
        for (id, reading) in &mut self.tasks {
            if reading.want() {
                task(desk, id);
            }
        }
        self.read_links(desk);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calls::trial::Trial;

    fn gone(code: &str) -> CallError {
        CallError {
            code: code.into(),
            message: "No.".into(),
            fix: None,
            reason: None,
        }
    }

    #[test]
    fn a_task_is_read_as_its_card_shows_and_whenever_it_changed() {
        let mut d = Trial::<Area>::default();
        d.event(r#"{"type":"task.done","data":{"taskId":"a"}}"#);
        assert!(d.table.calls.is_empty());
        d.ask(Ask::Task("a".into()));
        // Two cards of one task, and a change while it is read: once more, not twice.
        d.ask(Ask::Task("a".into()));
        d.event(r#"{"type":"task.done","data":{"taskId":"a"}}"#);
        assert_eq!(d.table.calls.len(), 1);
        let input = d.answer(
            "task_get",
            r#"{"task":{"taskId":"a","title":"Read it","state":"idle","parked":{}}}"#,
        );
        assert_eq!(input, r#"{"taskId":"a"}"#);
        d.answer(
            "task_get",
            r#"{"task":{"taskId":"a","title":"Read it","state":"done"}}"#,
        );
        let task = |state| {
            Heard::Task(
                "a".into(),
                Ok(Some(Task {
                    title: "Read it".into(),
                    state,
                })),
            )
        };
        assert_eq!(
            d.table.said,
            [task(TaskState::Paused), task(TaskState::Done)]
        );
        d.event(r#"{"type":"task.done","data":{"taskId":"b"}}"#);
        assert!(d.table.calls.is_empty());
        d.event(r#"{"type":"task.failed","data":{"taskId":"a"}}"#);
        d.refuse("task_get", gone("not_found"));
        assert_eq!(d.table.said.pop(), Some(Heard::Task("a".into(), Ok(None))));
        d.ask(Ask::Leave);
        d.connected(false);
        assert!(d.table.calls.is_empty());
    }

    #[test]
    fn a_page_opens_or_says_that_it_stopped() {
        let mut d = Trial::<Area>::default();
        d.ask(Ask::Links);
        let link =
            r#"{"name":"x1","port":5173,"machineId":"m","expiresAt":"2026-12-24T10:00:00Z"}"#;
        d.answer(
            "share_links_list",
            &format!(r#"{{"enabled":true,"links":[{link}]}}"#),
        );
        assert!(
            matches!(&d.table.said[..], [Heard::Links(l)] if l[0].port == 5173 && l[0].until.0 > 0)
        );
        let mut open = |restart, answer: &str| {
            d.ask(Ask::Open {
                name: "x1".into(),
                restart,
            });
            (d.answer("share_link_open", answer), d.table.said.pop())
        };
        let said = |way| Some(Heard::Opened("x1".into(), Ok(way)));
        let to = open(false, r#"{"url":"https://x1.devbox.example/?once"}"#);
        assert_eq!(to.0, r#"{"name":"x1"}"#);
        assert_eq!(
            to.1,
            said(Way::To("https://x1.devbox.example/?once".into()))
        );
        let stopped = open(false, r#"{"stopped":true,"restartable":true}"#);
        assert_eq!(
            stopped.1,
            said(Way::Stopped {
                restartable: true,
                why: None
            })
        );
        let again = open(true, r#"{"stopped":true,"why":"Its server ended."}"#);
        assert_eq!(again.0, r#"{"name":"x1","restart":true}"#);
        let why = Some("Its server ended.".into());
        assert_eq!(
            again.1,
            said(Way::Stopped {
                restartable: false,
                why
            })
        );
        d.ask(Ask::Open {
            name: "x1".into(),
            restart: false,
        });
        d.refuse("share_link_open", gone("offline"));
        assert!(matches!(d.table.said.pop(), Some(Heard::Opened(_, Err(_)))));
    }
}
