//! What the workspace says of its machines now, as it sends it.

use crate::json::Json;
use crate::wire::{Shape, Time, Wire};
use crate::{names, wire};

names! {
    Standing = "MachineStatus" { Online "online", Degraded "degraded", Offline "offline" }
    /// What a machine is for.
    Role = "MachineRole" { Agents "agents", Screens "sessions" }
    /// What a machine can host; its desktop is another word than a screen's.
    Hosting = "SessionHost" { Browser "browser", Android "android", Ios "ios", Linux "desktop", Mac "mac" }
    /// Why it can't.
    Off = "HostOff" { Off "off", Unsupported "unsupported", Missing "missing", Installing "installing", Failed "failed" }
    Level = "DoctorStatus" { Ok "ok", Warn "warn", Fail "fail", Unknown "unknown" }
    /// Whose machine a check or its command is of.
    On = "DoctorScope" { Workspace "hub", Machine "machine" }
    Done = "SetupStatus" { Done "done", Todo "todo", Look "look" }
}

wire! {
    /// The machines, the hub's own runner among them, and the slots.
    Status = "FleetdStatusOutput" { machines "machines": Vec<Computer>, slots "slots": Option<Slots> }
    Computer = "Machine" {
        id "machineId": String,
        name "name": String,
        status "status": Standing,
        /// Why it needs attention.
        reason "degradedReason": Option<String>,
        /// The same in the hub's word: `claude_login`, `starting`.
        cause "degradedCause": Option<String>,
        seen "lastSeenAt": Time,
        version "nodeVersion": String,
        /// Not a computer of the team's: what starts agents on fleetd's computers.
        runner "runner": bool,
        mac "agentsMac": bool,
    }
    /// How many agents run at once.
    Slots = "SlotState" {
        cap "cap": u64,
        /// What a person set for all bots together.
        set "fleetCap": Option<u64>,
        /// None from a hub of before machines had numbers of their own; empty where no machine is.
        machines "perMachine": Option<Vec<Seat>>,
        hosted "hosted": Vec<Hosted>,
    }
    Seat = "SlotStatePerMachine" {
        machine "machineId": String,
        /// What it fits, and why.
        fits "auto": u64,
        why "why": String,
        cap "cap": u64,
        set "maxAgents": Option<u64>,
        running "running": u64,
    }
    Hosted = "SlotHosted" { provider "provider": String, running "running": u64 }

    /// What each machine is for, and how long recordings stay.
    Roles = "MachineRolesOutput" { machines "machines": Vec<Works>, kept "retention": Option<Recordings> }
    Works = "MachineRolesEntry" {
        machine "machineId": String,
        roles "roles": Vec<Role>,
        hosts "hosts": Vec<Host>,
        /// It hosts screens for agents on other machines; else why not.
        others "hostsOthers": bool,
        others_note "hostsOthersNote": Option<String>,
        mac "mac": Option<Mac>,
        phone "phone": Option<Phone>,
        sims "sims": Option<Sims>,
        /// The most screens at once, and why so many.
        screens "maxSessions": u64,
        screens_set "maxSessionsSet": Option<u64>,
        screens_why "maxSessionsWhy": String,
        live "sessionsLive": u64,
        /// Google Antigravity signs in from here.
        google "antigravityLogin": bool,
    }
    Host = "HostCheck" {
        host "host": Hosting,
        ready "ready": bool,
        off "off": Option<Off>,
        detail "detail": String,
        /// The command to run there.
        fix "fix": Option<String>,
        idle "idleMinutes": Option<u64>,
    }
    /// A Mac as the agents' tool.
    Mac = "MacTool" { on "on": bool, note "note": Option<String> }
    Phone = "MachinePhone" { on "on": bool, checks "checks": Vec<PhoneCheck>, problem "problem": Option<String> }
    PhoneCheck = "PhoneCheck" { id "id": String, label "label": String, ok "ok": bool, detail "detail": Option<String>, fix "fix": Option<String> }
    /// iOS simulators at once.
    Sims = "MachineSims" { max "max": u64, set "set": Option<u64> }
    Recordings = "BrowserRetention" { days "retentionDays": u64, gb "maxGbPerProject": f64 }

    Checks = "DoctorListOutput" { checks "checks": Vec<Check> }
    Check = "DoctorCheck" {
        id "id": String,
        on "scope": On,
        machine "machineId": Option<String>,
        status "status": Level,
        message "message": String,
        fix "fix": Option<Fix>,
    }
    Fix = "DoctorFix" { label "label": String, command "command": Option<String>, on "on": Option<On> }

    /// The same of the agents' Mac itself, as the live feed has them.
    Lives = "MachineLive" { machine "machineId": String, load "load": Option<Load> }
    Load = "NodeLoad" { mac "mac": Option<MacNow> }
    MacNow = "MacHealth" { checks "checks": Vec<MacCheck> }
    MacCheck = "MacCheck" {
        id "id": String,
        status "state": Level,
        message "message": String,
        /// What the person does about it.
        fix "fix": Option<String>,
        command "command": Option<String>,
    }

    Steps = "SetupListOutput" { steps "steps": Vec<Setup> }
    /// One step of setting the workspace up.
    Setup = "HubSetupStep" {
        id "id": String,
        title "title": String,
        status "status": Done,
        said "said": Option<String>,
        /// Something can't work until it is fixed.
        failing "failing": bool,
        fix "fix": Option<Fix>,
        parts "parts": Vec<Stretch>,
    }
    Stretch = "SetupPart" {
        title "title": String,
        note "note": Option<String>,
        values "values": Vec<Value>,
        links "links": Vec<Link>,
        optional "optional": bool,
    }
    Value = "SetupValue" {
        label "label": String,
        value "value": String,
        /// To run, not to paste.
        command "command": bool,
        /// Filled in by fleetd: to read, not to copy.
        filled "filled": bool,
        /// Words, not a value.
        plain "plain": bool,
        note "note": Option<String>,
    }
    Link = "SetupLink" { label "label": String, url "url": String }

    /// Where agents run, and the providers' computers.
    Boxes = "SandboxState" {
        /// What a provider's key is sealed to.
        key "boxPubKey": String,
        providers "providers": Vec<Provider>,
        /// Absent: the team's own machines first.
        linux "linux": Option<String>,
        /// They come with the workspace: no key to connect.
        provided "provided": bool,
        /// A line for each provider that is gone since.
        removed "removed": Vec<String>,
    }
    Provider = "SandboxProviderState" {
        id "provider": String,
        connected "connected": bool,
        limit "limit": u64,
        running "running": Option<u64>,
        check "check": Option<Trial>,
        trouble "trouble": Option<Trouble>,
    }
    /// How its last test went.
    Trial = "SandboxCheck" { ok "ok": bool, message "message": Option<String>, fix "fix": Option<String> }
    Trouble = "ProviderTrouble" {
        /// `start` or `keep_alive`.
        what "what": String,
        /// `limit`: its account runs as many as it may.
        reason "reason": Option<String>,
        message "message": String,
        fix "fix": Option<String>,
        until "until": Option<Time>,
        again "freeAt": Option<Time>,
    }
}

impl Slots {
    pub fn of(&self, machine: &str) -> Option<&Seat> {
        self.machines.iter().flatten().find(|s| s.machine == machine)
    }
}

impl Works {
    /// It runs agents, as its role says; the agents' Mac runs none.
    pub fn agents(&self) -> bool {
        self.mac.is_none() && self.roles.contains(&Role::Agents)
    }
    pub fn screens(&self) -> bool {
        self.roles.contains(&Role::Screens)
    }
}

pub(super) fn checks(j: Json<'_>) -> Option<Vec<Check>> {
    Checks::wire(j).map(|c| c.checks)
}

/// Each agents' Mac's own checks, named as [`Checks`] has them.
pub(super) fn macs(machines: Json<'_>) -> Vec<(String, Vec<Check>)> {
    let one = |j| {
        let Lives { machine, load } = Lives::wire(j)?;
        let check = |c: MacCheck| Check {
            id: format!("{machine}/mac_{}", c.id),
            on: On::Machine,
            machine: Some(machine.clone()),
            status: c.status,
            message: c.message,
            fix: c.fix.map(|label| Fix { label, command: c.command, on: Some(On::Machine) }),
        };
        let checks = load?.mac?.checks.into_iter().map(check).collect();
        Some((machine, checks))
    };
    machines.items().into_iter().flatten().filter_map(one).collect()
}

pub(super) fn setup(j: Json<'_>) -> Option<Vec<Setup>> {
    Steps::wire(j).map(|s| s.steps)
}

pub(super) fn shapes() -> Vec<Shape> {
    vec![Status::shape(), Roles::shape(), Checks::shape(), Steps::shape(), Boxes::shape(), Lives::shape()]
}
