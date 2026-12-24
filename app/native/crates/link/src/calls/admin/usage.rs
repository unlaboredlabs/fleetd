//! What the workspace did over a period, who did it and what its models took; and what was slow. Counts only: nothing
//! here says what anyone wrote.

use super::{Role, Whom};
use crate::wire::{Shape, Time, Wire};
use crate::{names, wire};

/// Days a period has, the shortest first.
pub const PERIODS: [u64; 3] = [7, 30, 90];

names! {
    Kind = "WorkspaceUsageWorkKind" { Lead "lead", Agent "agent", Review "review", Helper "other" }
    Why = "WorkspaceUsageKeyFallbackWhy" { SignedOut "signed_out" }
    Timed = "TimingWhat" { Call "call", Section "section" }
    /// What a call waited on.
    On = "TimingStepKind" { Machine "node", Github "github", Git "git", Db "db", Queue "dbQueue" }
}

wire! {
    Used = "WorkspaceUsageOutput" {
        since "since": Time,
        until "until": Time,
        now "now": Now,
        total "total": Counts,
        previous "previous": Counts,
        /// What no person started.
        nobody "unattributed": Counts,
        days "days": Vec<Day>,
        people "members": Vec<Member>,
        bots "bots": Vec<Bot>,
        /// Of fleetd cloud, where time on its computers costs credits.
        currency "currency": Option<String>,
        /// None from a workspace that doesn't say them.
        models "models": Option<Vec<Model>>,
        work "work": Option<Vec<Work>>,
        review "review": Option<Review>,
        /// It still adds up the runs from before: no tokens in it yet, never a part of them.
        pending "tokensPending": bool,
        counted "tokensSince": Option<Time>,
        billed "billedSince": Option<Time>,
        /// Runs that never told their tokens in full.
        missing "missingTokenRuns": Option<u64>,
        fallbacks "keyFallbacks": Vec<Fallback>,
    }
    Now = "WorkspaceUsageNow" { running "running": u64, queued "queued": u64, waiting "waiting": u64 }
    Counts = "WorkspaceUsageCounts" {
        messages "messages": u64,
        orders "orders": u64,
        agents "agents": u64,
        agent_ms "agentMs": u64,
        merged "merged": u64,
        approvals "approvals": u64,
        failed "failed": u64,
        /// The median from a request to its merge.
        to_merge "askToMergeMs": Option<u64>,
        computer_ms "computerMs": Option<u64>,
        spend "spendCents": Option<u64>,
        tokens "tokens": Option<Tokens>,
    }
    Tokens = "WorkspaceUsageTokens" {
        runs "runs": u64,
        run_ms "runMs": u64,
        input "inputTokens": u64,
        read "cacheReadTokens": u64,
        write "cacheWriteTokens": u64,
        output "outputTokens": u64,
        /// At the providers' published prices.
        value "valueUsd": f64,
        estimated "estimated": bool,
        unpriced "unpricedTokens": Option<u64>,
        /// The part of the value that ran on the workspace's own keys.
        billed "billedUsd": Option<f64>,
    }
    /// `date` by the calendar of the person's time zone.
    Day = "WorkspaceUsageDay" {
        date "date": String,
        orders "orders": u64,
        merged "merged": u64,
        failed "failed": u64,
        agent_ms "agentMs": u64,
        spend "spendCents": Option<u64>,
        tokens "tokens": Option<Tokens>,
        models "models": Vec<DayModel>,
    }
    DayModel = "WorkspaceUsageDayModel" { model "model": String, tokens "tokens": u64, value "valueUsd": f64 }
    Member = "WorkspaceUsageMember" { person "person": Whom, role "role": Role, removed "removed": bool, counts "counts": Counts }
    Bot = "WorkspaceUsageBot" { at "projectRef": Option<At>, name "name": String, counts "counts": Counts }
    At = "ProjectRef" { machine "machineId": String, project "projectId": String }
    Model = "WorkspaceUsageModel" {
        id "model": String,
        name "modelName": String,
        company "company": Option<String>,
        maker "companyName": Option<String>,
        tokens "tokens": Tokens,
    }
    Work = "WorkspaceUsageWork" { kind "kind": Kind, tokens "tokens": Tokens, models "models": Vec<Model> }
    Review = "WorkspaceUsageReview" {
        runs "runs": u64,
        agent_ms "agentMs": u64,
        cost "costUsd": f64,
        estimated "estimated": bool,
        /// Those the tokens above don't have.
        earlier "earlierRuns": Option<u64>,
        lanes "lanes": Vec<Lane>,
    }
    Lane = "WorkspaceUsageReviewLane" {
        model "model": String,
        name "modelName": String,
        maker "companyName": String,
        runs "runs": u64,
        agent_ms "agentMs": u64,
        input "inputTokens": u64,
        output "outputTokens": u64,
        cost "costUsd": f64,
        estimated "estimated": bool,
        unpriced "noPrice": bool,
    }
    /// A person's work that went on on the workspace's key.
    Fallback = "WorkspaceUsageKeyFallback" { at "at": Time, person "person": Whom, bot "projectRef": Option<At>, provider "provider": String, text "text": String, why "why": Option<Why> }

    /// What took longest since the workspace started.
    Slow = "TimingsGetOutput" { budget "budgetMs": u64, since "since": Time, slowest "slowest": Vec<Timing> }
    Timing = "SlowTiming" {
        what "what": Timed,
        name "name": String,
        at "at": Time,
        ms "ms": u64,
        rid "rid": Option<String>,
        calls "calls": Vec<Within>,
        steps "steps": Vec<Step>,
        waits "waits": Option<Waits>,
    }
    Within = "TimingCall" { tool "tool": String, ms "ms": u64 }
    Step = "TimingStep" { on "kind": On, what "what": String }
    Waits = "TimingWaits" { machine "node": Option<u64>, github "github": Option<u64>, git "git": Option<u64>, db "db": Option<u64>, queue "dbQueue": Option<u64>, own "other": u64 }
}

/// What these calls answer, for tests/schema.rs.
pub(super) fn shapes() -> Vec<Shape> {
    vec![Used::shape(), Slow::shape()]
}
