//! What the hub says of agents and orders, by the names its schemas give them.

use crate::json::Json;
use crate::model::{BotId, Part};
use crate::shapes::{PartIn, PersonRef, Who};
use crate::wire::{Shape, Time, Wire};
use crate::{chat, names, wire};

names! {
    /// Where an agent stands.
    Status = "LaneStatus" {
        Queued "queued", Starting "starting", Working "working", Stalled "stalled", Idle "idle", Done "done",
        Failed "failed", Cancelled "cancelled", Waiting "waiting", Parked "parked",
    }
    Role = "AgentRole" {
        Lead "lead", Implementer "implementer", Reader "reader", Reviewer "reviewer", Verifier "verifier", Qa "qa",
    }
    Stage = "SteerStage" {
        Queued "queued", Delivered "delivered", Acknowledged "acknowledged", Unacknowledged "unacknowledged",
        Withdrawn "withdrawn", Expired "expired", Failed "failed",
    }
    How = "DeliveredHow" { Turn "turn", Boundary "boundary", Stopped "stopped", Joined "joined" }
    Mode = "SteerMode" { Queue "queue", Now "now" }
}

impl Status {
    /// It is over: a live frame that comes late never brings it back.
    pub fn settled(&self) -> bool {
        matches!(self, Status::Done | Status::Failed | Status::Cancelled)
    }
}

wire! {
    /// Where an agent's work is read.
    Thread = "ThreadRef" { machine "machineId": String, id "threadId": String }

    Pr = "PrRef" {
        number "number": u64,
        state "state": String,
        url "url": String,
        repo "repo": String,
        place "position": Option<u32>,
        /// The agent that opened it.
        task "taskId": Option<String>,
    }

    /// What it does this moment. Which of these are there depends on the kind.
    Activity = "Activity" {
        kind "kind": String,
        text "text": Option<String>,
        path "path": Option<String>,
        pattern "pattern": Option<String>,
        name "name": Option<String>,
        server "server": Option<String>,
        detail "detail": Option<String>,
        reason "reason": Option<String>,
        attempt "attempt": Option<u32>,
        of "of": Option<u32>,
        /// How far a start is, since when, and what stopped it.
        step "step": Option<String>,
        started "startedAt": Option<Time>,
        /// How long that takes most times, ms, as the hub measured it.
        usual "usualMs": Option<f64>,
        failed "failed": Option<StartFailed>,
        retry "retryAt": Option<Time>,
        words "words": Option<u32>,
    }
    StartFailed = "StartFailed" { reason "reason": String, retry "retryAt": Option<Time>, free "freeAt": Option<Time> }
    Now = "ActivityNow" { activity "activity": Activity, since "since": Time }
    /// How much it did in each of its last 2 s, newest last.
    Spark = "Spark" { end "endAt": Time, samples "samples": Vec<u32> }
    LiveIn = "LiveLane" {
        id "laneId": String,
        status "status": Status,
        now "activity": Option<Now>,
        spark "spark": Option<Spark>,
    }
    Frame = "LiveFrame" { at "at": Time, full "full": bool, lanes "lanes": Vec<LiveIn> }

    /// An agent as a list has it. `now` and `spark` come with the live feed.
    Lane = "AgentLane" {
        id "laneId": String,
        task "taskId": Option<String>,
        title "title": String,
        role "role": Role,
        status "status": Status,
        reason "statusReason": Option<String>,
        branch "branch": Option<String>,
        effort "effort": Option<String>,
        model "model": Option<String>,
        model_name "modelName": Option<String>,
        profile "profile": Option<String>,
        pr "pr": Option<Pr>,
        started "startedAt": Option<Time>,
        ended "endedAt": Option<Time>,
        waiting "waitingSince": Option<Time>,
        thread "threadRef": Option<Thread>,
        sandbox "sandbox": Option<String>,
        live "live": Option<LiveIn>,
    }
    Whose = "AgentRow" {
        bot "projectRef": BotId,
        bot_title "projectTitle": String,
        order "workstreamId": Option<String>,
        size "size": Option<String>,
    }
    AgentsIn = "AgentsListOutput" { agents "agents": Vec<Agent> }

    Order = "OrderCard" {
        id "workstreamId": String,
        bot "projectRef": BotId,
        title "title": String,
        /// "open", or how it ended.
        state "state": String,
        phase "phase": String,
        detail "phaseDetail": Option<String>,
        lanes "lanes": Vec<Lane>,
        prs "prs": Vec<Pr>,
        settled "settled": u32,
        total "total": u32,
        needs_you "needsYou": u32,
    }
    LettersIn = "AgentMessagesOutput" { total "total": u64 }
    /// A message pinned in a bot's chat. `text`: how it begins, plain.
    Pin = "ChatMessagePin" {
        message "messageId": String,
        author "author": Who,
        by "by": Option<String>,
        person "person": Option<PersonRef>,
        text "text": String,
        at "createdAt": Time,
        pinned "pinnedAt": Time,
        pinned_by "pinnedBy": PersonRef,
    }
    PinsIn = "ChatMessagePinsOutput" { pins "pins": Vec<Pin> }
    BoardIn = "OrdersBoardOutput" { orders "orders": Vec<Order> }
    OrderPage = "OrderGetOutput" { order "order": Order, done "doneLanes": Vec<Lane>, steers "steers": Vec<Steer> }

    Target = "SteerTarget" { task "taskId": Option<String> }
    Sender = "SteerBy" { kind "kind": String }
    /// Words sent to an agent at work, and how far they came.
    Steer = "Steer" {
        id "id": String,
        stage "stage": Stage,
        text "text": String,
        mode "mode": Mode,
        how "how": Option<How>,
        detail "detail": Option<String>,
        quote "ackExcerpt": Option<String>,
        tool "stoppedTool": Option<String>,
        by "by": Sender,
        queued "queuedAt": Time,
        target "target": Target,
    }

    Action = "ActionItem" {
        kind "kind": String,
        summary "summary": String,
        target "target": Option<String>,
        status "status": String,
        failed "failed": bool,
        exit "exitCode": Option<i64>,
        output "outputTail": Option<String>,
    }
    /// A message to or from an agent, or something it did.
    Step = "WorkStep" {
        id "id": String,
        at "at": Time,
        role "role": Option<String>,
        text "text": Option<String>,
        action "action": Option<Action>,
    }
    Work = "AgentWorkOutput" { steps "steps": Vec<Step>, before "before": Option<String>, running "running": bool }

    Changed = "TaskFile" { path "path": String, added "additions": u32, removed "deletions": u32 }
    Commit = "TaskCommit" { sha "sha": String, subject "subject": String }
    ResultIn = "TaskResult" {
        at "at": Time,
        status "status": String,
        tail "tail": String,
        parts "parts": Vec<PartIn>,
        pr "prUrl": Option<String>,
        files "files": Vec<Changed>,
        commits "commits": Vec<Commit>,
    }
    TaskIn = "Task" {
        id "taskId": String,
        bot "projectRef": BotId,
        order "workstreamId": String,
        title "title": String,
        kind "kind": String,
        state "state": String,
        branch "branch": Option<String>,
        effort "effort": Option<String>,
        model "model": Option<String>,
        model_name "modelName": Option<String>,
        profile "profile": Option<String>,
        size "size": Option<String>,
        started "startedAt": Option<Time>,
        ended "endedAt": Option<Time>,
        thread "threadRef": Option<Thread>,
        pr "pr": Option<String>,
        result "result": Option<ResultIn>,
    }
    TaskOut = "TaskGetOutput" { task "task": TaskIn }
    StopOut = "TaskStopOutput" { task "task": TaskIn }

    Owner = "ClaimOwner" { kind "kind": String, key "keyId": String, label "label": Option<String> }
    /// Something under way on the same repository: a claim, another bot's agent, a change, a pull request.
    Item = "WorkItem" {
        id "id": String,
        kind "kind": String,
        title "title": String,
        state "state": String,
        owner "owner": Option<Owner>,
        bot "projectRef": Option<BotId>,
        until "expiresAt": Option<Time>,
    }
    WorkIn = "WorkListOutput" { items "items": Vec<Item> }

    ToldIn = "SessionPrompt" {
        started "startedAt": Time,
        text "text": String,
        sha "textSha": String,
        never "disallowedTools": Vec<String>,
        prompts "refs": Vec<PromptRef>,
    }
    PromptRef = "SessionPromptRef" { id "id": String, of "ref": String, scope "scope": String }
    ToldOut = "SessionPromptGetOutput" { session "session": ToldIn }
    Prompt = "PromptSummary" { id "id": String, title "title": String, group "group": String }
    PromptsOut = "PromptGetOutput" { prompts "prompts": Vec<Prompt> }
}

/// An agent, and whose it is.
#[derive(Clone, Debug, PartialEq)]
pub struct Agent {
    pub lane: Lane,
    pub of: Whose,
}

impl Wire for Agent {
    fn wire(j: Json<'_>) -> Option<Self> {
        let (lane, of) = (Lane::wire(j)?, Whose::wire(j)?);
        Some(Agent { lane, of })
    }
    fn shape() -> Shape {
        Shape::Obj("AgentRow", || {
            let of = |s| match s {
                Shape::Obj(_, fields) => fields(),
                _ => Vec::new(),
            };
            [of(Lane::shape()), of(Whose::shape())].concat()
        })
    }
}

/// An agent on its own page: what it was asked, and what it left.
#[derive(Clone, Debug, PartialEq)]
pub struct Task {
    pub of: TaskIn,
    /// Its report, cut into words and blocks as the hub cut it.
    pub report: Vec<Part>,
}

impl From<TaskIn> for Task {
    fn from(mut of: TaskIn) -> Self {
        let result = of.result.as_mut();
        let report = result.map(|r| chat::parts(&r.tail, std::mem::take(&mut r.parts)));
        let report = report.unwrap_or_default();
        Task { of, report }
    }
}

/// What an agent was started with.
#[derive(Clone, Debug, PartialEq)]
pub struct Told {
    pub of: ToldIn,
    /// The prompts' titles, by id.
    pub prompts: Vec<Prompt>,
}

pub(super) fn shapes() -> Vec<Shape> {
    vec![
        Frame::shape(),
        Lane::shape(),
        AgentsIn::shape(),
        BoardIn::shape(),
        super::simple::shape(),
        LettersIn::shape(),
        PinsIn::shape(),
        OrderPage::shape(),
        Work::shape(),
        TaskOut::shape(),
        StopOut::shape(),
        WorkIn::shape(),
        ToldOut::shape(),
        PromptsOut::shape(),
    ]
}
