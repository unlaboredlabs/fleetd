//! The workspace's own update: the one going on or the last, and how the next one comes.

use crate::wire::{Shape, Time, Wire};
use crate::{names, wire};

names! {
    Going = "UpdateState" {
        Waiting "waiting", Downloading "downloading", Restarting "restarting", Done "done", Current "current",
        Failed "failed", RolledBack "rolled_back", Skipped "skipped",
    }
    /// Where a part stopped.
    Stage = "UpdateStage" { Download "download", Checksum "checksum", Install "install", Restart "restart", Health "health" }
    Kind = "UpdatePartKind" { Workspace "hub", Machine "node", Claude "claude" }
}

wire! {
    Update = "HubUpdateOutput" {
        run "run": Option<Release>,
        /// The newest build, downloaded and checked already.
        ready "ready": Option<String>,
        settings "settings": Option<Settings>,
        /// When the ready one installs by itself; why it doesn't.
        at "autoAt": Option<Time>,
        held "skipReason": Option<String>,
        /// Nothing drives the run any more.
        left_over "leftOver": bool,
    }
    Settings = "UpdateSettings" { auto "auto": bool, speed "speed": Option<String> }
    /// One update of the workspace and all its machines.
    Release = "UpdateRun" {
        id "id": String,
        to "to": Option<String>,
        started "startedAt": Time,
        finished "finishedAt": Option<Time>,
        /// It waits for no agent.
        now "now": bool,
        parts "parts": Vec<Part>,
    }
    Part = "UpdatePart" {
        kind "part": Kind,
        machine "machineId": Option<String>,
        name "name": String,
        state "state": Going,
        stage "stage": Option<Stage>,
        message "message": Option<String>,
        /// Agents it waits for, and until when.
        agents "agents": Option<u64>,
        until "installsBy": Option<Time>,
    }
}

impl Update {
    /// An update goes on.
    pub fn goes(&self) -> bool {
        self.run.as_ref().is_some_and(|r| r.finished.is_none())
    }
}

impl Part {
    pub fn going(&self) -> bool {
        matches!(self.state, Going::Waiting | Going::Downloading | Going::Restarting)
    }
    pub fn bad(&self) -> bool {
        matches!(self.state, Going::Failed | Going::RolledBack)
    }
}

pub(super) fn shapes() -> Vec<Shape> {
    vec![Update::shape()]
}
