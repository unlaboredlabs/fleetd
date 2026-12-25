//! What a bot does by itself, its automations and watchers: what a person does with them, and their runs.
//!
//! The list on show is read again when the hub says one changed, and so are the runs on show.

use std::collections::BTreeSet;

use super::Desk;
use super::shown::{Shown, unread};
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::{BotId, Trouble};
use crate::outbox;
use crate::row::id_json;
use crate::wire::{Shape, Time, Wire};
use crate::{names, wire};

/// How many of its runs are read.
const RUNS: u64 = 30;

wire! {
    Automation = "Automation" {
        id "automationId": String,
        name "name": String,
        prompt "prompt": String,
        schedule "schedule": Option<Schedule>,
        webhook "webhook": bool,
        paused "paused": bool,
        watch "watch": Option<Watch>,
        next "nextRunAt": Option<Time>,
        done "doneAt": Option<Time>,
        last "lastRun": Option<Run>,
        day "lastDay": Option<Day>,
    }
    /// It repeats on a `cron`, or runs once `at` a time of its zone's clock, 2026-11-03T18:00.
    Schedule = "AutomationSchedule" { cron "cron": Option<String>, at "at": Option<String>, tz "tz": String }
    Watch = "AutomationWatch" { kind "kind": Kind, every "every": Every }
    /// What a watcher's last 24 hours came to.
    Day = "AutomationUsage" { runs "runs": u64, cost "costUsd": f64, no_price "noPrice": bool }
    Run = "AutomationRun" {
        id "runId": String,
        trigger "trigger": Trigger,
        at "at": Time,
        state "state": State,
        said "said": Option<String>,
        why "why": Option<String>,
        message "messageId": Option<String>,
        order "workstreamId": Option<String>,
        cost "costUsd": Option<f64>,
        no_price "noPrice": bool,
        late "lateMin": Option<u64>,
        bytes "payloadBytes": Option<u64>,
    }
    ListOut = "AutomationListOutput" { automations "automations": Vec<Automation>, watchable "watchable": Option<Vec<Kind>> }
    RunsOut = "AutomationRunsOutput" { runs "runs": Vec<Run> }
    RunOut = "AutomationRunOutput" { run "run": Run }
    /// Of a new one, a changed one and a new address alike.
    MadeOut = "AutomationCreateOutput" { automation "automation": Automation, url "webhookUrl": Option<String> }
}

names! {
    Kind = "WatchKind" { MainCi "main_ci", Deploys "deploys", Something "other", CheckIn "checkin" }
    Every = "WatchEvery" { Quarter "15m", Hour "hour", Day "day" }
    Trigger = "AutomationTrigger" { Schedule "schedule", Webhook "webhook", Manual "manual" }
    State = "AutomationRunState" {
        Running "running", Done "done", Stopped "stopped", Skipped "skipped", Queued "queued", Failed "failed",
    }
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &[
    "automation_create",
    "automation_delete",
    "automation_list",
    "automation_pause",
    "automation_rotate",
    "automation_run",
    "automation_runs",
    "automation_update",
];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    vec![
        ListOut::shape(),
        RunsOut::shape(),
        RunOut::shape(),
        MadeOut::shape(),
    ]
}

/// A new one. `id` stays the same however often it is tried, so it is made once.
#[derive(Clone, Debug, PartialEq)]
pub struct New {
    pub id: String,
    pub name: String,
    pub prompt: String,
    pub schedule: Option<Schedule>,
    pub watch: Option<Watch>,
    pub webhook: bool,
}

/// An id for `New`.
pub fn fresh() -> String {
    crate::space::random_id()
}

/// Only what changes.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Edit {
    pub name: Option<String>,
    pub prompt: Option<String>,
    /// `Some(None)` takes its schedule away.
    pub schedule: Option<Option<Schedule>>,
    pub watch: Option<Watch>,
    pub webhook: Option<bool>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Ask {
    /// This bot's are on show now; asked again, they are read again. None: nobody looks any more.
    Show(Option<BotId>),
    /// The runs of this one are on show, or no one's.
    Runs(Option<String>),
    Create(BotId, New),
    Update(String, Edit),
    Pause(String, bool),
    Run(String),
    Rotate(String),
    Delete(String),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    List {
        bot: BotId,
        list: Result<List, Trouble>,
    },
    Runs {
        id: String,
        runs: Result<Vec<Run>, Trouble>,
    },
    /// An act is over. `id`: the automation, or the new one's request.
    Did {
        id: String,
        out: Result<Did, Trouble>,
    },
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct List {
    pub automations: Vec<Automation>,
    /// What a watcher can watch here; an older hub doesn't say.
    pub watchable: Option<Vec<Kind>>,
    /// This computer's time zone, for a new one's schedule.
    pub zone: String,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Did {
    Changed,
    /// Its webhook's address, which the hub says this once.
    Address {
        /// The automation, also when `Heard::Did` goes by the request that made it.
        id: String,
        name: String,
        url: String,
    },
    Ran(Run),
}

/// What an act's answer says.
#[derive(Clone, Copy)]
pub enum Says {
    Address,
    Ran,
    Nothing,
}

pub enum Tag {
    List(BotId),
    Runs(String),
    Did(String, Says),
}

/// What is on show, and what is on its way.
#[derive(Default)]
pub struct Area {
    list: Shown<BotId>,
    runs: Shown<String>,
    busy: BTreeSet<String>,
}

fn list(desk: &mut dyn Desk<Area>, bot: Option<BotId>) {
    if let Some(bot) = bot {
        let input = Obj::new().raw("projectRef", &id_json(&bot)).end();
        desk.call("automation_list", &input, CALL_TIMEOUT, Tag::List(bot));
    }
}

fn runs(desk: &mut dyn Desk<Area>, id: Option<String>) {
    if let Some(id) = id {
        let input = Obj::new().str("automationId", &id).num("limit", RUNS);
        desk.call("automation_runs", &input.end(), CALL_TIMEOUT, Tag::Runs(id));
    }
}

impl Area {
    /// Reads what is on show again.
    fn reread(&mut self, desk: &mut dyn Desk<Self>) {
        list(desk, self.list.want());
        runs(desk, self.runs.want());
    }

    /// One thing at a time with each automation: a second press while the first is on its way does nothing.
    fn change(
        &mut self,
        desk: &mut dyn Desk<Self>,
        tool: &str,
        id: String,
        input: Obj,
        says: Says,
    ) {
        if self.busy.insert(id.clone()) {
            desk.call(tool, &input.end(), CALL_TIMEOUT, Tag::Did(id, says));
        }
    }
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        let of = |id: &str| Obj::new().str("automationId", id);
        match ask {
            Ask::Show(bot) => list(desk, self.list.show(bot)),
            Ask::Runs(id) => runs(desk, self.runs.show(id)),
            Ask::Create(bot, new) => {
                let input = Obj::new()
                    .raw("projectRef", &id_json(&bot))
                    .str("clientRequestId", &new.id)
                    .str("name", &new.name)
                    .str("prompt", &new.prompt)
                    .maybe(new.schedule, |o, s| o.raw("schedule", &schedule(&s)))
                    .maybe(new.watch, |o, w| o.raw("watch", &watch(&w)))
                    .bool("webhook", new.webhook);
                self.change(desk, "automation_create", new.id, input, Says::Address);
            }
            Ask::Update(id, edit) => {
                let input = of(&id)
                    .maybe(edit.name, |o, v| o.str("name", &v))
                    .maybe(edit.prompt, |o, v| o.str("prompt", &v))
                    .maybe(edit.schedule, |o, v| match v {
                        Some(s) => o.raw("schedule", &schedule(&s)),
                        None => o.bool("removeSchedule", true),
                    })
                    .maybe(edit.watch, |o, w| o.raw("watch", &watch(&w)))
                    .maybe(edit.webhook, |o, v| o.bool("webhook", v));
                self.change(desk, "automation_update", id, input, Says::Address);
            }
            Ask::Pause(id, paused) => {
                let input = of(&id).bool("paused", paused);
                self.change(desk, "automation_pause", id, input, Says::Nothing);
            }
            Ask::Run(id) => {
                let input = of(&id);
                self.change(desk, "automation_run", id, input, Says::Ran);
            }
            Ask::Rotate(id) => {
                let input = of(&id);
                self.change(desk, "automation_rotate", id, input, Says::Address);
            }
            Ask::Delete(id) => {
                let input = of(&id);
                self.change(desk, "automation_delete", id, input, Says::Nothing);
            }
        }
    }

    fn answer(
        &mut self,
        desk: &mut dyn Desk<Self>,
        tag: Tag,
        answer: Result<Json<'_>, CallError>,
    ) {
        match tag {
            Tag::List(bot) => {
                let got = answer
                    .and_then(|j| ListOut::wire(j).ok_or_else(unread))
                    .map(|o| List {
                        automations: o.automations,
                        watchable: o.watchable,
                        zone: outbox::time_zone().unwrap_or_else(|| "UTC".into()),
                    })
                    .map_err(Into::into);
                desk.say(Heard::List { bot, list: got });
                list(desk, self.list.came());
            }
            Tag::Runs(id) => {
                let got = answer
                    .and_then(|j| RunsOut::wire(j).ok_or_else(unread))
                    .map(|o| o.runs)
                    .map_err(Into::into);
                desk.say(Heard::Runs { id, runs: got });
                runs(desk, self.runs.came());
            }
            Tag::Did(id, says) => {
                self.busy.remove(&id);
                let out = answer
                    .and_then(|j| match says {
                        Says::Nothing => Ok(Did::Changed),
                        Says::Ran => RunOut::wire(j).map(|o| Did::Ran(o.run)).ok_or_else(unread),
                        Says::Address => {
                            let o = MadeOut::wire(j).ok_or_else(unread)?;
                            Ok(address(o.automation, o.url))
                        }
                    })
                    .map_err(Into::into);
                desk.say(Heard::Did { id, out });
                self.reread(desk);
            }
        }
    }

    fn event(&mut self, desk: &mut dyn Desk<Self>, kind: &str, _: Json<'_>) {
        if kind.starts_with("automation.") {
            self.reread(desk);
        }
    }

    fn connected(&mut self, desk: &mut dyn Desk<Self>, _: bool) {
        self.reread(desk);
    }
}

fn address(a: Automation, url: Option<String>) -> Did {
    match url {
        Some(url) => Did::Address { id: a.id, name: a.name, url },
        None => Did::Changed,
    }
}

fn schedule(s: &Schedule) -> String {
    Obj::new()
        .maybe(s.cron.as_deref(), |o, v| o.str("cron", v))
        .maybe(s.at.as_deref(), |o, v| o.str("at", v))
        .str("tz", &s.tz)
        .end()
}

fn watch(w: &Watch) -> String {
    Obj::new()
        .str("kind", w.kind.as_str())
        .str("every", w.every.as_str())
        .end()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calls::trial::Trial;

    fn bot(project: &str) -> Option<BotId> {
        Some(BotId {
            machine: "devbox".into(),
            project: project.into(),
        })
    }

    #[test]
    fn the_list_on_show_is_the_one_read() {
        let mut t = Trial::<Area>::default();
        t.event(r#"{"type":"automation.changed"}"#);
        assert!(t.table.calls.is_empty(), "nothing is on show");
        t.ask(Ask::Show(bot("website")));
        t.event(r#"{"type":"automation.changed"}"#);
        t.ask(Ask::Show(bot("shop")));
        assert_eq!(t.table.calls.len(), 1, "one at a time");
        let asked = t.answer("automation_list", r#"{"automations":[]}"#);
        assert_eq!(
            asked,
            r#"{"projectRef":{"machineId":"devbox","projectId":"website"}}"#
        );
        let asked = t.refuse("automation_list", CallError::offline());
        assert!(asked.contains("shop"));
        assert!(matches!(
            &t.table.said[..],
            [
                Heard::List { list: Ok(_), .. },
                Heard::List { list: Err(_), .. }
            ]
        ));
        // Back on the net, it is read again; closed, it isn't, also when it changed on the way.
        t.connected(false);
        t.event(r#"{"type":"automation.run"}"#);
        t.ask(Ask::Show(None));
        t.answer("automation_list", r#"{"automations":[]}"#);
        t.event(r#"{"type":"automation.run"}"#);
        assert!(t.table.calls.is_empty());
        t.ask(Ask::Show(bot("shop")));
        assert_eq!(t.table.calls.len(), 1);
    }

    #[test]
    fn one_is_made_changed_run_and_deleted() {
        const MADE: &str = r#"{"automation":{"automationId":"a1","name":"Deps","prompt":"p"},"webhookUrl":"https://devbox.example/h/x"}"#;
        let mut t = Trial::<Area>::default();
        t.ask(Ask::Create(
            bot("website").unwrap(),
            New {
                id: "n1".into(),
                name: "Deps".into(),
                prompt: "p".into(),
                schedule: Some(Schedule {
                    cron: Some("0 9 * * 1-5".into()),
                    at: None,
                    tz: "Europe/Berlin".into(),
                }),
                watch: None,
                webhook: true,
            },
        ));
        assert_eq!(
            t.answer("automation_create", MADE),
            r#"{"projectRef":{"machineId":"devbox","projectId":"website"},"clientRequestId":"n1","name":"Deps","prompt":"p","schedule":{"cron":"0 9 * * 1-5","tz":"Europe/Berlin"},"webhook":true}"#
        );
        t.ask(Ask::Update(
            "a1".into(),
            Edit {
                schedule: Some(None),
                webhook: Some(false),
                ..Edit::default()
            },
        ));
        assert_eq!(
            t.answer(
                "automation_update",
                r#"{"automation":{"automationId":"a1","name":"Deps","prompt":"p"}}"#
            ),
            r#"{"automationId":"a1","removeSchedule":true,"webhook":false}"#
        );
        t.ask(Ask::Run("a1".into()));
        t.answer("automation_run", r#"{"run":{"runId":"r1","trigger":"manual","at":"2026-10-19T07:00:00Z","state":"skipped","why":"it is paused"}}"#);
        t.ask(Ask::Delete("a1".into()));
        t.ask(Ask::Delete("a1".into()));
        assert_eq!(t.table.calls.len(), 1, "a second press does nothing");
        t.refuse("automation_delete", CallError::offline());
        let did: Vec<_> = t
            .table
            .said
            .into_iter()
            .map(|h| match h {
                Heard::Did { out, .. } => out,
                other => panic!("{other:?}"),
            })
            .collect();
        assert_eq!(
            did[..2],
            [
                Ok(Did::Address {
                    id: "a1".into(),
                    name: "Deps".into(),
                    url: "https://devbox.example/h/x".into()
                }),
                Ok(Did::Changed)
            ]
        );
        assert!(matches!(&did[2], Ok(Did::Ran(r)) if r.why.as_deref() == Some("it is paused")));
        assert!(matches!(&did[3], Err(e) if e.code == "offline"));
    }
}
