//! What the hub says of an item: never its value, apart from a plain variable's.

use crate::json::Json;
use crate::model::BotId;
use crate::wire::{Raw, Shape, Time, Wire};
use crate::{names, wire};

wire! {
    /// One item as a list has it.
    Item = "VaultItemSummary" {
        id "itemId": String,
        kind "kind": Kind,
        label "label": String,
        env "envName": Option<String>,
        scope "scope": Scope,
        machine "machineId": Option<String>,
        project "projectId": Option<String>,
        order "workstreamId": Option<String>,
        may_edit "canEdit": bool,
        may_reveal "canReveal": bool,
        deleted "deletedMs": Option<i64>,
        /// The item whose name wins over this one's for the bot whose list it is in.
        shadowed "shadowedBy": Option<String>,
        /// A plain variable's.
        value "value": Option<Plain>,
        meta "meta": Meta,
    }
    Meta = "VaultMeta" {
        brand "brand": Option<String>,
        last4 "last4": Option<String>,
        country "country": Option<String>,
        fields "fields": Option<Vec<String>>,
        secret "secret": Option<bool>,
        sites "sites": Vec<String>,
        sink "sink": Option<Sink>,
        source "source": Source,
        used_by "usedBy": UsedBy,
    }
    /// The file on a machine a variable is written to as well.
    Sink = "VaultEnvSink" {
        env "envName": Option<String>,
        kind "kind": String,
        machine "machineId": String,
        path "path": String,
    }
    /// Where it came from: 1Password, when `imported`; somewhere else `from`; typed, when neither.
    Source = "VaultSource" { imported "importedMs": Option<i64>, from "from": Option<String> }
    /// One use of an item, or a change to it.
    Used = "VaultAuditEntry" {
        n "n": u64,
        action "action": String,
        at "atMs": i64,
        outcome "outcome": Outcome,
        machine "machineId": Option<String>,
        project "projectId": Option<String>,
        task "taskId": Option<String>,
        data "data": About,
    }
    About = "VaultAuditData" {
        by "by": Option<String>,
        fields "fields": Vec<String>,
        message "message": Option<String>,
        site "site": Option<String>,
        to "to": Vec<String>,
    }
    Status = "VaultStatusOutput" {
        locked "locked": bool,
        missing "keyMissing": bool,
        kept "keyMode": Keeps,
        key "keyId": Option<String>,
        recovery "recoverySaved": bool,
        migration "migration": Migration,
    }
    Migration = "VaultMigration" { machines "machines": Vec<Moving> }
    Moving = "VaultMigrationMachine" { machine "machineId": String, waiting "waiting": u64, why "waitingFor": Option<String> }

    /// An item in the person's 1Password.
    Candidate = "VaultImportCandidate" {
        at "ref": String,
        kind "kind": Kind,
        title "title": String,
        vault "vault": String,
        sites "sites": Vec<String>,
        imported "imported": Option<String>,
    }
    Token = "OnePasswordToken" { tried "lastTest": Option<Tried>, sealed "sealedOn": Vec<Holder> }
    Holder = "ClaudeSealedOn" { machine "machineId": String }
    /// What 1Password said to a token.
    Tried = "OnePasswordTest" {
        at "at": Time,
        error "error": Option<String>,
        machine "machineId": String,
        ok "ok": bool,
        vaults "vaults": Vec<String>,
    }
    /// A bot's variable on a workspace without a vault.
    Var = "ProjectEnvVar" {
        name "name": String,
        kind "kind": VarKind,
        bytes "bytes": u64,
        fingerprint "fingerprint": Option<String>,
        value "value": Option<Plain>,
    }

    List = "VaultListOutput" { items "items": Vec<Item> }
    One = "VaultGetOutput" { item "item": Item, activity "activity": Vec<Used> }
    Saved = "VaultSaveOutput" { item "item": Item }
    Audit = "VaultAuditOutput" { entries "entries": Vec<Used>, more "more": bool }
    Key = "VaultStatusOutput" { key "hubBoxKey": String }
    Sealed = "VaultRevealOutput" { sealed "sealed": String }
    Rotated = "VaultRotateOutput" { items "rewrapped": u64 }
    Found = "VaultImportSearchOutput" { error "error": Option<String>, items "items": Vec<Candidate> }
    Imported = "VaultImportOutput" { errors "errors": Vec<Unread>, items "items": Vec<Item> }
    Unread = "VaultImportError" { at "ref": String, message "message": String }
    Mine = "OnePasswordGetOutput" { token "token": Option<Token> }
    Tested = "OnePasswordTestOutput" { test "test": Tried }
    Env = "ProjectSettingsGetOutput" { settings "settings": Settings }
    Settings = "ProjectSettings" { env "env": Vec<Var> }
}
names! {
    Kind = "VaultKind" { Login "login", Card "card", Address "address", Env "env" }
    Scope = "VaultScope" { Person "person", Project "project", Order "order", Hub "hub" }
    Outcome = "VaultAuditOutcome" { Ok "ok", Refused "refused", Failed "failed", Pending "pending" }
    Keeps = "VaultKeyMode" { File "file", Keyring "keyring", Passphrase "passphrase" }
    VarKind = "EnvVarKind" { Plain "plain", Secret "secret" }
}

/// A variable's value that isn't secret, which lists show. Kept out of whatever prints an item all the same.
#[derive(Clone, PartialEq, Eq)]
pub struct Plain(pub String);

impl std::fmt::Debug for Plain {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Plain(…)")
    }
}

impl Wire for Plain {
    fn wire(j: Json<'_>) -> Option<Self> {
        String::wire(j).map(Plain)
    }
    fn shape() -> Shape {
        String::shape()
    }
}

/// Which bots' agents get a bot's variable besides its own.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum UsedBy {
    #[default]
    Own,
    All,
    Bots(Vec<BotId>),
}

impl Wire for UsedBy {
    fn wire(j: Json<'_>) -> Option<Self> {
        let word = |bot: Json<'_>, key| bot.get(key)?.str().map(String::from);
        let Some(bots) = j.items() else {
            return (j.str()? == "all").then_some(UsedBy::All);
        };
        let bots: Vec<_> = bots
            .filter_map(|b| {
                Some(BotId {
                    machine: word(b, "machineId")?,
                    project: word(b, "projectId")?,
                })
            })
            .collect();
        Some(if bots.is_empty() { UsedBy::Own } else { UsedBy::Bots(bots) })
    }
    fn absent() -> Option<Self> {
        Some(UsedBy::Own)
    }
    fn shape() -> Shape {
        Shape::Opt(Box::new(Raw::shape()))
    }
}

pub(super) fn all() -> Vec<Shape> {
    vec![
        List::shape(),
        One::shape(),
        Saved::shape(),
        Audit::shape(),
        Status::shape(),
        Key::shape(),
        Sealed::shape(),
        Rotated::shape(),
        Found::shape(),
        Imported::shape(),
        Mine::shape(),
        Tested::shape(),
        Env::shape(),
    ]
}
