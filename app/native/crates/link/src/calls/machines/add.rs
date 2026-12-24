//! A machine joining: where the workspace finds one, what it runs there, and how that goes.

use crate::json::Json;
use crate::wire::{Shape, Time, Wire};
use crate::{names, wire};

names! {
    /// Where the workspace found it.
    From = "MachineHostSource" { Itself "hub", SetUp "set_up", Config "ssh_config", Tailnet "tailnet" }
    Standing = "SetupStepState" { Running "running", Done "done", Failed "failed", Planned "planned" }
    How = "MachineAddState" { Running "running", Done "done", Failed "failed" }
}

wire! {
    Hosts = "MachineHostsOutput" { hosts "hosts": Vec<Found> }
    Found = "MachineHost" {
        machine "machineId": String,
        /// None: the workspace's own machine.
        host "host": Option<String>,
        /// A machine here already.
        joined "joined": bool,
        from "source": From,
    }
    /// What would run there.
    Plan = "MachineAddPlanOutput" {
        machine "machineId": String,
        host "host": Option<String>,
        platform "platform": String,
        joined "joined": bool,
        steps "steps": Vec<Step>,
        notes "notes": Vec<String>,
    }
    Runs = "MachineAddStatusOutput" { runs "runs": Vec<Run> }
    Run = "MachineAddRun" {
        id "runId": String,
        machine "machineId": String,
        host "host": Option<String>,
        state "state": How,
        steps "steps": Vec<Step>,
        notes "notes": Vec<String>,
        message "message": Option<String>,
        fix "fix": Option<String>,
        /// Claude is signed in there.
        signed "loggedIn": bool,
        started "startedAt": Time,
    }
    Started = "MachineAddOutput" { run "run": Run }
    Step = "SetupStep" { title "title": String, state "state": Standing, command "command": Option<String>, output "output": Option<String> }
    Removed = "MachineRemoveOutput" { machine "machineId": String, steps "steps": Vec<Step>, next "next": Option<String> }
}

pub(super) fn hosts(j: Json<'_>) -> Option<Vec<Found>> {
    Hosts::wire(j).map(|h| h.hosts)
}

/// What a removal couldn't undo on the machine, in the workspace's words or else by the step that failed.
pub(super) fn undone(j: Json<'_>) -> Option<String> {
    let it = Removed::wire(j)?;
    let step = it.steps.into_iter().find(|s| s.state == Standing::Failed)?;
    Some(format!("{} failed: run it on {} by hand.", step.title, it.machine))
}

pub(super) fn shapes() -> Vec<Shape> {
    vec![Hosts::shape(), Plan::shape(), Runs::shape(), Started::shape(), Removed::shape()]
}
