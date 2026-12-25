//! Move to the cloud: this workspace, whole, into one on fleetd cloud. The hub does it all once it has that one's
//! address and this device's key there; here is how it goes, and which workspaces could take it.

use std::time::Duration;

use super::{Act, Area, Heard, Tag, What};
use crate::calls::Desk;
use crate::conn::CALL_TIMEOUT;
use crate::json::Json;
use crate::model::Trouble;
use crate::seal::Secret;
use crate::wire::{Shape, Wire};
use crate::{cloud, names, wire};

names! {
    /// A machine's way into the workspace it moved to.
    Rejoin = "HubMoveMachineState" {
        Waiting "waiting", Offline "offline", Updating "updating", Rejoining "rejoining", Joined "joined",
    }
    Phase = "HubMovePhase" {
        Idle "idle", Packing "packing", Uploading "uploading", Loading "loading", Done "done", Failed "failed",
    }
}

wire! {
    Moves = "HubMoveOutput" { it "move": Move }
    Move = "HubMove" {
        phase "phase": Phase,
        /// The workspace it goes into, by name.
        team "team": Option<String>,
        /// That one's address.
        url "url": Option<String>,
        /// How far the upload is, and all of it.
        bytes "bytes": Option<u64>,
        total "totalBytes": Option<u64>,
        progress "progress": Option<Progress>,
        machines "machines": Vec<Mover>,
        /// This copy is paused for the other one.
        paused "paused": Option<Paused>,
        failure "failure": Option<Failure>,
        /// What was left out, a line each.
        skipped "skipped": Option<Vec<String>>,
    }
    Progress = "HubMoveProgress" { step "step": String, done "done": u64, total "total": u64 }
    Mover = "HubMoveMachine" {
        id "machineId": String,
        name "name": String,
        state "state": Rejoin,
        why "why": Option<String>,
    }
    Paused = "HubMovePaused" { team "team": String }
    Failure = "HubMoveFailure" { reason "reason": String, message "message": String, fix "fix": String }
}

impl Move {
    pub fn goes(&self) -> bool {
        matches!(self.phase, Phase::Packing | Phase::Uploading | Phase::Loading)
    }
}

/// Its sheet is up.
const NEAR: Duration = Duration::from_secs(1);
const AROUND: Duration = Duration::from_secs(30);
/// No move, and only the line over every screen to show one that another device starts.
const FAR: Duration = Duration::from_secs(300);

#[derive(Default)]
pub(super) struct Mine {
    near: bool,
    idle: bool,
    /// Which wait for the next read counts: a read asked for meanwhile starts another.
    turn: u64,
}

impl Mine {
    /// After each answer: when to ask again.
    pub fn next(&mut self, desk: &mut dyn Desk<Area>, page: bool) {
        self.turn += 1;
        let after = match (self.near, self.idle && !page) {
            (true, _) => NEAR,
            (_, true) => FAR,
            _ => AROUND,
        };
        desk.later(after, Tag::Moves(self.turn));
    }

    pub fn told(&mut self, got: &Move) {
        self.idle = got.phase == Phase::Idle;
    }

    /// Whether the time that came is the one waited for.
    pub fn due(&self, turn: u64) -> bool {
        turn == self.turn
    }
}

impl Area {
    /// Its sheet opened, or closed.
    pub(super) fn near(&mut self, desk: &mut dyn Desk<Self>, near: bool) {
        self.moves.near = near;
        self.read(desk, What::Move);
    }

    /// Has the key read and handed over, once: what doesn't work is the person's to press again.
    pub(super) fn move_into(&self, desk: &mut dyn Desk<Self>, to: String) {
        let home = desk.home().to_path_buf();
        desk.aside("move", Box::new(move || Tag::Hand(cloud::handing(&home, &to))));
    }

    pub(super) fn targets(&self, desk: &mut dyn Desk<Self>) {
        let home = desk.home().to_path_buf();
        desk.aside("targets", Box::new(move || Tag::Targets(cloud::targets(&home))));
    }
}

/// What the key's reading gave goes on as the call, over the hub's own connection.
pub(super) fn hand(desk: &mut dyn Desk<Area>, got: Result<Secret, Trouble>) {
    match got {
        Ok(input) => desk.call("hub_move_start", input.words(), CALL_TIMEOUT, Tag::Did(Act::MoveInto)),
        Err(why) => desk.say(Heard::Done(Act::MoveInto, Err(why))),
    }
}

pub(super) fn moves(j: Json<'_>) -> Option<Move> {
    Moves::wire(j).map(|m| m.it)
}

pub(super) fn shapes() -> Vec<Shape> {
    vec![Moves::shape()]
}
