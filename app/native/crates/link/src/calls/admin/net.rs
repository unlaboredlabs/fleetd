//! Where agents' browsers go out, and the dev servers shared as links: what the workspace says of them.

use super::Once;
use crate::wire::{Shape, Time, Wire};
use crate::{names, wire};

names! {
    /// `Other`: read as off, as a hub of today's reads what it doesn't know.
    Route = "BrowserEgressMode" { Off "off", Machine "machine", Proxy "proxy" }
    By = "AuditActorKind" { Person "person", Agent "agent", Workspace "workspace", Staff "staff" }
}

wire! {
    /// Where the browsers of agents on fleetd's computers go out, as admins see it.
    Browser = "BrowserEgressState" {
        mode "mode": Route,
        machine "machineId": Option<String>,
        name "machineName": Option<String>,
        online "machineOnline": Option<bool>,
        proxy "proxy": Option<ProxyAt>,
        /// What sites see.
        address "address": Option<String>,
        /// Why no browser gets out now.
        problem "problem": Option<String>,
        changed "changedAt": Option<Time>,
        by "changedBy": Option<String>,
        key "hubBoxKey": String,
        machines "machines": Vec<Through>,
    }
    ProxyAt = "BrowserEgressProxy" { scheme "scheme": String, host "host": String, port "port": u32 }
    Through = "BrowserEgressMachine" { id "machineId": String, name "name": String, online "online": bool }

    Shares = "ShareLinksListOutput" { on "enabled": bool, links "links": Vec<Share>, address "previewUrl": Option<String> }
    Share = "ShareLink" {
        name "name": String,
        label "label": Option<String>,
        machine "machineId": String,
        port "port": u32,
        by "createdBy": Actor,
        until "expiresAt": Time,
    }
    Actor = "AuditActor" { kind "kind": By, name "name": String, person "personId": Option<String> }
    /// `url` is good once, for a minute.
    Opening = "ShareLinkOpenOutput" { url "url": Option<Once>, again "restartable": bool }
}

/// Opened in the browser: https, or a preview on this computer itself.
pub(in crate::calls) fn openable(url: &str) -> bool {
    let rest = url.strip_prefix("http://").unwrap_or_default();
    let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let name = host.split(':').next().unwrap_or_default();
    let local = !host.contains('@') && (name == "localhost" || name.ends_with(".localhost"));
    let plain = !url.contains(|c: char| c.is_whitespace() || c.is_control());
    plain && url.len() <= 2000 && (local || url.starts_with("https://"))
}

/// The calls made here, and what they answer.
pub(super) fn shapes() -> Vec<Shape> {
    vec![Browser::shape(), Shares::shape(), Opening::shape()]
}
