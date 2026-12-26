//! The parts of the hub's data this app reads, by the names the hub's schemas give them. tests/schema.rs holds each
//! against those schemas.
use crate::json::Json;
use crate::model::BotId;
use crate::wire::{Raw, Shape, Time, Wire};
use crate::{names, wire};

/// `ProjectRef`.
impl Wire for BotId {
    fn wire(j: Json<'_>) -> Option<Self> {
        let r = Ref::wire(j)?;
        Some(BotId {
            machine: r.machine,
            project: r.project,
        })
    }
    fn shape() -> Shape {
        Ref::shape()
    }
}

wire! {
    Ref = "ProjectRef" { machine "machineId": String, project "projectId": String }

    PersonRef = "PersonRef" { id "personId": String, name "name": String }

    PersonIn = "Person" { id "personId": String, name "name": String, avatar "avatar": Option<String>, removed "removedAt": Option<Time> }

    ProjectIn = "ProjectSummary" {
        machine "machineId": String,
        project "projectId": String,
        title "title": String,
        color "avatarColor": Option<String>,
        shape "avatarShape": Option<String>,
        avatar "avatar": Option<String>,
        simple "simpleMode": bool,
        archived "archivedAt": Option<Time>,
        active "lastActivityAt": Time,
    }

    MachineIn = "Machine" {
        id "machineId": String,
        name "name": String,
        box_pub_key "boxPubKey": Option<String>,
        status "status": String,
        agents_mac "agentsMac": bool,
        runner "runner": bool,
    }

    StatusLine = "ChatStatusLine" { line "line": String }

    /// Why the wait for an answer ended without one.
    WaitNotice = "ChatWaitNotice" { label "label": String, tone "tone": String, at "at": Time, stop "stop": Option<StopIn> }

    /// The bot's model account stops it: what to do, and the one person who can, for an account of their own.
    StopIn = "ModelStop" { line "line": String, person "person": Option<String> }

    /// `chat.activity`: a short word under the bot's bubble.
    Said = "ChatActivityEventData" {
        bot "projectRef": BotId,
        label "label": String,
        detail "detail": Option<String>,
        tone "tone": Option<String>,
        ends "endsWait": bool,
        stop "stop": Option<StopIn>,
    }

    OpenIn = "ChatOpenItem" { message "messageId": String, kind "kind": String, asks "for": Option<String> }
    NudgeIn = "ChatOpenNudge" { message "messageId": String, at "at": Time, reason "reason": String }

    ChatState = "ProjectChatState" {
        bot "projectRef": BotId,
        last_seq "lastSeq": u64,
        last_at "lastMessageAt": Option<Time>,
        working "leadWorking": bool,
        needs_you "needsYou": bool,
        needs "needsYouFor": Option<Vec<String>>,
        status "status": Option<StatusLine>,
        open "openItems": Vec<OpenIn>,
        nudges "nudges": Vec<NudgeIn>,
        asleep "leadAsleep": bool,
        idle "leadIdleAt": Option<Time>,
        over "waitEndedAt": Option<Time>,
        notice "waitEndedNotice": Option<WaitNotice>,
        order "orderWait": Option<String>,
        to_merge "toMerge": Option<u32>,
    }

    ReplyTo = "ChatReplyTo" { message "messageId": String, part "part": u32 }
    Answered = "ChatAnswers" { message "messageId": String, quote "quote": String, by "by": Option<String> }

    PartIn = "ChatPart" {
        start "start": u64,
        end "end": u64,
        block "block": Option<Raw>,
        dismissed "dismissed": bool,
        answers "answers": Option<Answered>,
    }

    Attachment = "AttachmentRef" {
        id "attachmentId": String,
        name "name": String,
        mime "mime": String,
        bytes "bytes": u64,
        width "width": Option<u32>,
        height "height": Option<u32>,
    }

    Remembered = "RememberedItem" { hold "hold": Option<String>, text "text": String, reason "reason": Option<String> }
    ImportCard = "VaultImportCard" {
        proposal "proposalId": Option<String>,
        state "state": String,
        why "why": Option<String>,
        scope "scope": Option<String>,
        imported "imported": Option<u64>,
        items "items": Vec<ImportItem>,
    }
    ImportItem = "VaultImportCardItem" { at "ref": String, kind "kind": String, title "title": String, site "site": Option<String> }
    Origin = "ChatMentionOrigin" { title "title": String, machine "machineId": String, project "projectId": String, message "messageId": String }
    /// A bot has a title, a person a name.
    MentionIn = "ChatMention" {
        machine "machineId": Option<String>,
        project "projectId": Option<String>,
        title "title": Option<String>,
        person "personId": Option<String>,
        name "name": Option<String>,
    }
    /// A model someone picked in their words; the places count UTF-16 units, as today's app does.
    ChipIn = "ChatChip" {
        model "model": String,
        level "effort": Option<String>,
        speed "speed": Option<String>,
        start "start": Option<u32>,
        end "end": Option<u32>,
    }
    Letter = "LeadText" { to "to": Option<String> }

    MessageIn = "ChatMessage" {
        id "messageId": String,
        seq "seq": u64,
        author "author": Who,
        state "state": State,
        text "text": String,
        created "createdAt": Time,
        updated "updatedAt": Option<Time>,
        by "by": Option<String>,
        person "person": Option<PersonRef>,
        asks "for": Option<PersonRef>,
        parts "parts": Vec<PartIn>,
        answers "answers": Option<Answered>,
        reply_to "replyTo": Option<ReplyTo>,
        attachments "attachments": Vec<Attachment>,
        item "item": Option<Raw>,
        import "vaultImport": Option<ImportCard>,
        remembered "remembered": Option<Remembered>,
        stop "stop": bool,
        request "clientRequestId": Option<String>,
        stopped "turnStopped": bool,
        failed "turnFailed": Option<String>,
        from "mentionFrom": Option<Origin>,
        mentions "mentions": Vec<MentionIn>,
        chips "chips": Vec<ChipIn>,
        letter "lead": Option<Letter>,
        waiting "waitingOn": Option<String>,
        payer "payerWait": Option<String>,
        delivery "delivery": Option<String>,
        app "client": Option<String>,
    }

    Hist = "ChatHistoryOutput" { messages "messages": Vec<Raw>, more "moreBefore": bool, after "moreAfter": bool, state "state": ChatState }
    Sent = "ChatSendOutput" { message "message": Raw }

    Me = "HubInfoOutput" { me "me": Option<PersonIn>, version "version": String, protocol "protocol": u32 }
    People = "PeopleListOutput" { people "people": Vec<PersonIn>, this_device "thisDevice": Option<String> }

    PinsIn = "ChatPinsGetOutput" { pins "pins": Vec<BotId> }
    SectionIn = "ChatSection" { id "id": String, name "name": String, chats "chats": Vec<BotId> }
    SectionsIn = "ChatSectionsGetOutput" { sections "sections": Vec<SectionIn> }
    Read = "ChatRead" { bot "projectRef": BotId, seq "seq": u64 }
    Reads = "ChatReadsGetOutput" { reads "reads": Vec<Read> }

    StatusRow = "ProjectStatusRow" {
        bot "projectRef": BotId,
        running "agentsRunning": u32,
        state "state": String,
        reason "blockedReason": Option<String>,
        fix "blockedFix": Option<String>,
        paused "usagePausedOn": Option<String>,
        warning "warning": Option<String>,
        moved "leadMoved": bool,
    }
    Status = "StatusGetOutput" { rows "rows": Vec<StatusRow>, row "row": Option<StatusRow> }

    Site = "SecureInputSite" { name "name": String }
    Secure = "SecureInput" { label "label": String, site "site": Site, sign_in "signIn": Option<Raw> }
    Gated = "GatedRunSpec" { reason "reason": String }
    Request = "HumanRequest" {
        bot "projectRef": BotId,
        kind "kind": String,
        state "state": String,
        text "text": String,
        gated "gated": Option<Gated>,
        secure "secureInput": Option<Secure>,
        asks "for": Option<PersonRef>,
    }
    Requests = "RequestsListOutput" { requests "requests": Vec<Request> }

    Window = "QuietWindow" { from "from": Time, to "to": Time }
    Notify = "NotifyPolicy" { quiet "quiet": Vec<Window> }
    HubStatus = "FleetdStatusOutput" { notify "notify": Option<Notify> }

    Bytes = "AttachmentGetOutput" { data "dataB64": String, bytes "bytes": u64, offset "offset": Option<u64>, preview "preview": bool }
    Piece = "AttachmentPartOutput" { upload "uploadId": String, bytes "bytes": u64 }
    Stored = "AttachmentPutOutput" { id "attachmentId": String }

    OrderIn = "OrderCard" {
        id "workstreamId": String,
        title "title": String,
        phase "phase": String,
        detail "phaseDetail": Option<String>,
        settled "settled": u32,
        total "total": u32,
        needs_you "needsYou": u32,
        updated "updatedAt": Time,
        prs "prs": Vec<PrIn>,
    }
    PrIn = "PrRef" { number "number": u64, state "state": String, url "url": String }
    Board = "OrdersBoardOutput" { orders "orders": Vec<OrderIn> }
    AgentIn = "AgentRow" {
        id "laneId": String,
        title "title": String,
        role "role": String,
        status "status": String,
        reason "statusReason": Option<String>,
        model "modelName": Option<String>,
        started "startedAt": Option<Time>,
        order "workstreamId": Option<String>,
        pr "pr": Option<PrIn>,
    }
    Agents = "AgentsListOutput" { agents "agents": Vec<AgentIn> }

    MessageEvent = "ChatMessageEventData" {
        bot "projectRef": BotId,
        seq "seq": u64,
        author "author": Who,
        state "state": State,
        message "message": Option<Raw>,
    }
    PersonEvent = "ChatPinsData" { person "personId": String }
    Clone = "CloneProgressData" { id "addId": String, phase "phase": String, percent "percent": Option<f64> }
}

names! {
    Who = "ChatAuthor" { Human "human", Lead "lead", Agent "agent", System "system" }
    State = "ChatMessageState" { Final "final", Streaming "streaming" }
}
