//! What the hub says of a bot's settings, its memory and fleetd's own prompts.

use crate::model::BotId;
use crate::shapes::PersonRef;
use crate::wire::Time;
use crate::{names, wire};

wire! {
    Fleet = "FleetdStatusOutput" { bots "projects": Vec<Bot>, slots "slots": Option<Slots>, machines "machines": Vec<Machine> }
    Machine = "Machine" { id "machineId": String, name "name": String }
    Bot = "ProjectSummary" {
        machine "machineId": String,
        project "projectId": String,
        title "title": String,
        root "workspaceRoot": String,
        archived "archivedAt": Option<Time>,
        active "lastActivityAt": Time,
        avatar "avatar": Option<String>,
        color "avatarColor": Option<String>,
        shape "avatarShape": Option<String>,
        issues "issueOrders": Option<bool>,
        proof "proofByUse": Option<bool>,
        simple "simpleMode": Option<bool>,
        merge_mode "mergeMode": Option<MergeMode>,
        merges "merges": Option<Merger>,
        repos "repos": Vec<Repo>,
    }
    Repo = "ProjectRepo" {
        name "name": String,
        id "repoId": String,
        path "path": Option<String>,
        base "base": Option<String>,
        /// Whether the merge train watches it, and where: `github.com/acme/web`.
        key "repoKey": Option<String>,
        /// The bot whose folder it is: this one, or one of its other repositories'.
        checkout "checkout": BotId,
    }

    /// How many agents run at once, and where.
    Slots = "SlotState" {
        cap "cap": u64,
        fleet_cap "fleetCap": Option<u64>,
        used "used": u64,
        queued "queued": u64,
        hosted "hosted": Vec<Hosted>,
        machines "perMachine": Option<Vec<OfMachine>>,
        bots "perProject": Vec<OfBot>,
    }
    Hosted = "SlotHosted" { provider "provider": String, limit "limit": u64, running "running": u64, trouble "trouble": Option<HostedTrouble> }
    HostedTrouble = "ProviderTrouble" { text "message": String }
    OfMachine = "SlotStatePerMachine" {
        id "machineId": String,
        cap "cap": u64,
        auto "auto": u64,
        most "maxAgents": Option<u64>,
        running "running": u64,
        why "why": String,
    }
    OfBot = "SlotStatePerProject" { bot "projectRef": BotId, most "maxAgents": u64, own "own": bool, running "running": u64, queued "queued": u64 }

    /// The computers a self-hosted workspace may start agents on, besides its machines.
    Boxes = "SandboxState" { places "providers": Vec<Place>, linux "linux": Option<String> }
    Place = "SandboxProviderState" { provider "provider": String, connected "connected": bool, limit "limit": u64, running "running": Option<u64> }

    Of = "ProjectSettingsGetOutput" { read_only "readOnly": bool, settings "settings": Settings }
    /// Never its variables: they are the vault's page, and no value of theirs is read here.
    Settings = "ProjectSettings" {
        title "title": String,
        root "workspaceRoot": String,
        own_machines "ownMachinesOnly": Option<bool>,
        image "image": Option<Image>,
        rules "mergeRules": Option<Risks>,
        shared "mergeShared": Option<Shared>,
        setup "setup": Setup,
        signins "signinsKept": Option<bool>,
        up_to_date "upToDate": Vec<UpToDate>,
    }
    Setup = "WorktreeSetup" { commands "commands": Vec<String> }
    /// What a person merges, whatever else the rules say, and what fleetd may by itself.
    Risks = "RiskRules" { itself "itself": Vec<String>, person "person": Vec<String> }
    /// Other bots on the same repository, which land its pull requests the same way.
    Shared = "MergeShared" { bots "bots": Vec<String>, mode "mode": MergeMode }
    UpToDate = "UpToDateRule" { repo "repo": String, base "base": String, line "line": String, may_end "canTurnOff": bool }
    Image = "ComputerImage" {
        state "state": ImageState,
        place "where": Option<String>,
        built "builtAt": Option<Time>,
        started "startedAt": Option<Time>,
        failed "failedAt": Option<Time>,
        bytes "bytes": Option<u64>,
        log "log": Option<String>,
    }

    Approvals = "ProjectApprovalsOutput" { now "approvals": Mode, log "log": Vec<Passed>, older "older": Option<u64>, total "total": Option<u64> }
    Mode = "ProjectApprovals" { mode "mode": Asks }
    /// What went through without the person.
    Passed = "AutoApproved" { at "at": Time, by "by": String, tool "tool": String, what "what": String, reason "reason": Option<String>, message "messageId": Option<String> }

    Purchases = "ProjectPurchasesOutput" { card "card": Option<Card>, all "purchases": Vec<Purchase> }
    Card = "PaymentCard" { id "ref": String, brand "brand": Option<String>, label "label": Option<String>, last4 "last4": Option<String> }
    Purchase = "PurchaseLogEntry" {
        id "requestId": String,
        state "state": String,
        asked "askedAt": Time,
        answered "answeredAt": Option<Time>,
        by "answeredBy": Option<String>,
        note "note": Option<String>,
        what "purchase": Bought,
    }
    Bought = "Purchase" { card "card": Card, shop "shop": Shop, total "total": Total }
    Shop = "PurchaseShop" { name "name": String, domain "domain": String }
    Total = "PurchaseTotal" { amount "amount": String, currency "currency": String }
    Cards = "VaultListOutput" { all "items": Vec<VaultCard> }
    VaultCard = "VaultItemSummary" { id "itemId": String, kind "kind": String, label "label": String, deleted "deletedMs": Option<i64>, meta "meta": CardMeta }
    CardMeta = "VaultMeta" { brand "brand": Option<String>, last4 "last4": Option<String> }
    /// The cards of a person's 1Password, on the machine that has it.
    Imports = "OnePasswordCardsOutput" { all "cards": Vec<Import>, error "error": Option<String>, machine "machineId": String }
    Import = "OnePasswordCard" { id "ref": String, title "title": String, vault "vault": String }

    Memory = "MemoryGetOutput" {
        you "user": Recall,
        /// The topics of the person's own.
        yours "userFiles": Vec<Recall>,
        files "files": Vec<Recall>,
        held "held": Vec<Held>,
        changes "changes": Vec<Changed>,
        cap "projectCap": Option<u64>,
        chars "projectChars": Option<u64>,
        tidied "tidied": Option<Tidied>,
        last "tidyRun": Option<Refreshed>,
    }
    Recall = "MemoryFile" {
        topic "topic": Option<String>,
        text "text": String,
        cap "cap": u64,
        chars "chars": u64,
        notes "notes": Vec<Note>,
        authors "authors": Vec<Author>,
        updated "updatedAt": Option<Time>,
    }
    Note = "MemoryNote" { at "at": Time, message "messageId": String, bot "projectRef": BotId, text "text": String }
    Author = "MemoryAuthor" { at "at": Time, by "by": Option<PersonRef>, text "text": String }
    /// Someone's words that wait for an admin.
    Held = "MemoryHeld" {
        at "at": Time,
        by "by": Option<PersonRef>,
        message "messageId": String,
        text "text": String,
        replaced "replaced": Option<String>,
        forgotten "forgotten": bool,
        topic "topic": Option<String>,
    }
    Changed = "MemoryChange" {
        at "createdAt": Time,
        message "messageId": String,
        bot "projectRef": BotId,
        text "text": String,
        one "remembered": Option<Item>,
        many "memoryRefreshed": Option<Cleanup>,
    }
    Tidied = "ChatMessage" {
        at "createdAt": Time,
        message "messageId": String,
        bot "projectRef": BotId,
        text "text": String,
        many "memoryRefreshed": Option<Cleanup>,
    }
    Cleanup = "MemoryRefreshed" { items "items": Vec<Item>, total "total": Option<u64>, undone "undone": Option<u64> }
    Item = "RememberedItem" {
        text "text": String,
        replaced "replaced": Option<String>,
        forgotten "forgotten": bool,
        undone "undone": bool,
        topic "topic": Option<String>,
        scope "scope": String,
        hold "hold": Option<String>,
        reason "reason": Option<String>,
        by "by": Option<PersonRef>,
        person "person": Option<String>,
    }
    Refreshed = "MemoryRefreshRun" {
        at "at": Time,
        /// `manual` when someone asked for it.
        began "trigger": String,
        state "state": RunState,
        added "added": u64,
        replaced "replaced": u64,
        removed "removed": u64,
        why "why": Option<String>,
    }
    Jobs = "AutomationListOutput" { refresh "memoryRefresh": Option<Nightly> }
    Nightly = "MemoryRefreshJob" { at "at": String, zone "tz": String, on "on": bool, last "lastRun": Option<Refreshed>, next "nextRunAt": Option<Time> }
    Started = "MemoryRefreshRunOutput" { refresh "memoryRefresh": Nightly, why "why": Option<String> }
    Imported = "MemoryImportOutput" { added "added": Vec<Added>, skipped "skipped": Vec<Skipped>, cap "cap": u64, chars "chars": u64, prompt "prompt": String }
    Added = "MemoryImported" { text "text": String, replaced "replaced": Option<String> }
    Skipped = "MemorySkipped" { text "text": String, why "why": String }

    /// All of them, or one and what it says.
    Prompts = "PromptGetOutput" { all "prompts": Vec<Prompt>, lost "orphans": Vec<Retired>, one "prompt": Option<Text> }
    Prompt = "PromptSummary" {
        id "id": String,
        title "title": String,
        group "group": Group,
        sent "sentWhen": String,
        scope "scope": Scope,
        stale "stale": bool,
        own "overrideRef": Option<String>,
    }
    /// Words of the person's for a prompt fleetd no longer has.
    Retired = "RetiredPromptOverride" {
        id "id": String,
        title "title": String,
        text "text": String,
        why "why": String,
        scope "scope": Scope,
        bot "projectRef": Option<BotId>,
        now "suggestedTarget": Option<String>,
    }
    Text = "PromptDetail" {
        id "id": String,
        title "title": String,
        group "group": Group,
        sent "sentWhen": String,
        scope "scope": Scope,
        per_bot "perProject": bool,
        built_in "default": Version,
        now "effective": Version,
        everywhere "global": Option<Edit>,
        here "project": Option<Edit>,
        names "placeholders": Vec<Placeholder>,
        safety "safetyRules": Vec<Safety>,
        stale "stale": Option<Stale>,
        warnings "warnings": Vec<Warning>,
    }
    Version = "PromptVersion" { id "ref": String, text "text": String }
    Edit = "PromptOverride" { id "ref": String, text "text": String, base "base": Option<String> }
    /// fleetd's own words changed under an edit.
    Stale = "StalePrompt" { scope "scope": Scope, base "base": Option<Version>, now "current": Version, yours "yours": Version, merged "merged": String, clash "conflicts": bool }
    Placeholder = "Placeholder" { name "name": String, says "description": String, needed "required": bool }
    Safety = "SafetyRule" { id "id": String, label "label": String, needle "needle": String, enforced "enforced": String, present "present": Option<bool> }
    Warning = "PromptWarning" { code "code": String, message "message": String, placeholder "placeholder": Option<String>, rule "rule": Option<String>, enforced "enforced": Option<String> }
    Saved = "PromptSetOutput" { id "ref": String, warnings "warnings": Vec<Warning> }

    RepoAdded = "ProjectRepoAddOutput" { path "path": String, add "addId": Option<String>, apart "separateFrom": Option<String>, archived "archived": Option<BotId>, repo "repo": Option<Repo>, next "next": Option<String> }
    RepoGone = "ProjectRepoRemoveOutput" { next "next": Option<String> }
    Capped = "CapSetOutput" { paused "paused": Vec<String> }
    Building = "ProjectImageRebuildOutput" { image "image": Image }
}

names! {
    MergeMode = "MergeMode" { TestFirst "test_first", VerifyAfter "verify_after" }
    Merger = "Merger" { People "people", Fleetd "fleetd" }
    Asks = "ApprovalMode" { Ask "ask", Checker "checker", Yolo "yolo" }
    ImageState = "ComputerImageState" { None "none", Building "building", Ready "ready", Failed "failed" }
    RunState = "AutomationRunState" { Running "running", Done "done", Stopped "stopped", Skipped "skipped", Queued "queued", Failed "failed" }
    Group = "PromptGroup" { Lead "lead", Tasks "tasks", Reviews "reviews_and_checks", Messages "messages", Shots "one_shots" }
    Scope = "PromptScope" { BuiltIn "default", Everywhere "global", Bot "project" }
}

impl Bot {
    pub fn id(&self) -> BotId {
        BotId { machine: self.machine.clone(), project: self.project.clone() }
    }
}
