//! Why a workspace can't be reached, in plain words with what to do about it: today's app's words, from the facts the
//! link reports.

/// What went wrong with a connection, as the link saw it.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Cause {
    /// Nothing listens at that address and port.
    Refused,
    /// The name has no address.
    NotFound,
    TimedOut,
    NoRoute,
    /// The other side cut the connection.
    Reset,
    /// The certificate or the handshake, in the TLS code's own words.
    Tls(String),
    /// Something answered that doesn't speak HTTP.
    NotHttp,
    /// An answer other than the WebSocket's.
    Http(u16),
    /// The socket closed with this code and reason, and no error before it.
    Closed { code: u16, reason: String },
    /// Any other error, in its own words.
    Error(String),
    /// It never finished connecting; `opened`: something had accepted the WebSocket.
    NotReady { opened: bool },
    /// It was connected and stopped answering.
    #[default]
    Silent,
}

/// A failure to explain, and what is known of the workspace it happened to.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Loss {
    pub hub: String,
    pub cause: Cause,
    /// This link had connected first.
    pub was_open: bool,
    /// The app was connected to this workspace a moment ago, so its address is right.
    pub known: bool,
    /// A fleetd cloud workspace: no machine, address or port of the person's own to check.
    pub cloud: bool,
}

/// `reason` is a sentence without its period; `fix` is whole sentences. `commands` stand in backticks.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Words {
    pub reason: String,
    pub fix: String,
}

fn say(reason: impl Into<String>, fix: impl Into<String>) -> Words {
    Words {
        reason: reason.into(),
        fix: fix.into(),
    }
}

const RECONNECTS: &str = "The app reconnects by itself.";

/// `host:port` of a workspace's address.
pub fn host(hub: &str) -> &str {
    let rest = hub.split_once("://").map_or(hub, |(_, rest)| rest);
    let rest = rest.split(['/', '?', '#']).next().unwrap_or(rest);
    rest.rsplit_once('@').map_or(rest, |(_, host)| host)
}

/// The host without its port, or the brackets of an IPv6 address.
fn name(host: &str) -> &str {
    if let Some(v6) = host.strip_prefix('[') {
        return v6.split(']').next().unwrap_or(v6);
    }
    match host.rsplit_once(':') {
        Some((name, port)) if port.bytes().all(|b| b.is_ascii_digit()) => name,
        _ => host,
    }
}

/// A Tailscale address (100.64.0.0/10 or a `*.ts.net` name): reaching it needs Tailscale up here.
fn on_tailnet(host: &str) -> bool {
    let name = name(host);
    name.ends_with(".ts.net")
        || name
            .parse::<std::net::Ipv4Addr>()
            .is_ok_and(|ip| ip.octets()[0] == 100 && ip.octets()[1] & 0xc0 == 64)
}

pub fn explain(loss: &Loss) -> Words {
    let words = own(loss);
    let said = ["The workspace is restarting", "The workspace closed the connection"];
    if !loss.cloud || said.iter().any(|s| words.reason.starts_with(s)) {
        return words;
    }
    say(
        "Can't reach fleetd's cloud",
        "Check this computer's internet connection. If it's working, see https://status.fleetd.dev for fleetd's own status. The app reconnects by itself.",
    )
}

fn unreachable(host: &str, cause: &str) -> Words {
    say(
        format!("{host} doesn't answer ({cause})"),
        if on_tailnet(host) {
            "Check Tailscale is connected on this computer and on the workspace's machine, and that the machine is awake."
        } else {
            "Check the workspace's machine is on and awake, and that this computer is on a network that can reach it."
        },
    )
}

fn own(loss: &Loss) -> Words {
    let host = host(&loss.hub);
    let known = loss.known;
    match &loss.cause {
        Cause::Refused => say(
            format!("Nothing is listening at {host}"),
            format!(
                "Start the workspace on that machine (`fleetd doctor` there says why it's down){}",
                if known { "." } else { ", or check the address and port." }
            ),
        ),
        Cause::NotFound => say(
            format!("{} can't be found", name(host)),
            if on_tailnet(host) {
                "Check Tailscale is connected on this computer; names on your Tailscale network only work while it is."
            } else if known {
                "Check this computer is on a network that can reach the workspace."
            } else {
                "Check the workspace address for typos, and that this computer is on the same network as the workspace."
            },
        ),
        Cause::TimedOut => unreachable(host, "timed out"),
        Cause::NoRoute => unreachable(host, "no route to it"),
        Cause::Reset => say(
            format!("{host} cut the connection"),
            format!("The workspace may have restarted, or a proxy or firewall is dropping it. {RECONNECTS}"),
        ),
        Cause::Tls(why) => say(
            format!("The secure connection to {host} failed ({why})"),
            "If the workspace serves plain HTTP, use an http:// address. Otherwise its certificate isn't one this computer trusts.",
        ),
        Cause::NotHttp => say(
            format!("Something other than a fleetd workspace answered at {host}"),
            if known {
                "Another program may have taken the workspace's port. Run `fleetd doctor` on the workspace's machine."
            } else {
                "Check the address and port. If they're your workspace's, another program may have taken its port: run `fleetd doctor` on the workspace's machine."
            },
        ),
        Cause::Http(status) if *status >= 500 => say(
            format!("{host} answered with a server error (HTTP {status})"),
            "A proxy in front of the workspace may be down. Run `fleetd doctor` on the workspace.",
        ),
        Cause::Http(status) => say(
            format!("{host} answered, but not as a fleetd workspace (HTTP {status})"),
            "Check the address and port. If it is your workspace, update it with `fleetd update` on that machine.",
        ),
        Cause::Closed { code: 1001 | 1012, reason } => say(
            if reason.starts_with("updating to ") {
                "The workspace is restarting into a new build"
            } else {
                "The workspace is restarting or shutting down"
            },
            format!("{RECONNECTS} If it doesn't come back, run `fleetd doctor` on the workspace."),
        ),
        Cause::Closed { reason, .. } if !reason.is_empty() => say(
            format!("The workspace closed the connection: {}", bare(reason)),
            RECONNECTS,
        ),
        Cause::Closed { code: 1011, .. } => say(
            "The workspace hit an internal error",
            "Run `fleetd doctor` on the workspace; its log has the details.",
        ),
        Cause::Closed { .. } | Cause::Error(_) if loss.was_open => say(
            format!("The connection to {host} dropped"),
            format!("The workspace may have restarted, or the network changed. {RECONNECTS}"),
        ),
        Cause::Closed { .. } => say(format!("The connection to {host} ended"), RECONNECTS),
        Cause::Error(why) => say(
            format!("Can't connect to {host}: {}", bare(why)),
            format!(
                "Check the workspace is running (`fleetd doctor` on the workspace){}",
                if known { "." } else { " and the address is right." }
            ),
        ),
        Cause::Silent => say(
            format!("{host} stopped answering"),
            if on_tailnet(host) {
                format!("The workspace's machine may be asleep, or Tailscale dropped. {RECONNECTS}")
            } else {
                format!("The workspace's machine may be asleep or off the network. {RECONNECTS}")
            },
        ),
        Cause::NotReady { .. } if known => say(
            format!("{host} didn't answer in time"),
            if on_tailnet(host) {
                format!("Tailscale may still be coming back on this computer. {RECONNECTS}")
            } else {
                format!("The network may still be coming back. {RECONNECTS}")
            },
        ),
        Cause::NotReady { opened: false } => unreachable(host, "timed out"),
        Cause::NotReady { opened: true } => say(
            format!("{host} accepted the connection but never finished it"),
            "Check the address is your fleetd workspace's (not another service on that port), and update the workspace with `fleetd update` if it's old.",
        ),
    }
}

fn bare(reason: &str) -> &str {
    reason.strip_suffix('.').unwrap_or(reason)
}

/// A reason as a sentence: with a period, unless it already ends in one.
pub fn sentence(text: &str) -> String {
    let text = text.trim();
    if text.ends_with(['.', '?', '!', '…']) {
        text.into()
    } else {
        format!("{text}.")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(hub: &str, cause: Cause) -> Loss {
        Loss {
            hub: hub.into(),
            cause,
            ..Loss::default()
        }
    }

    #[test]
    fn names_the_place_and_asks_only_for_what_can_be_wrong() {
        let first = explain(&at("http://devbox:4790", Cause::Refused));
        assert_eq!(first.reason, "Nothing is listening at devbox:4790");
        assert!(first.fix.contains("check the address"));
        let known = explain(&Loss {
            known: true,
            ..at("http://devbox:4790", Cause::Refused)
        });
        assert!(!known.fix.contains("address"));
        for (hub, tailscale) in [
            ("http://100.64.0.1:4790", true),
            ("http://100.128.0.1:4790", false),
            ("https://hub.example.ts.net", true),
            ("http://[::1]:4790", false),
        ] {
            let words = explain(&at(hub, Cause::TimedOut));
            assert_eq!(words.fix.contains("Tailscale"), tailscale, "{hub}");
        }
    }

    #[test]
    fn the_cloud_never_sends_a_person_to_a_machine_they_dont_have() {
        for cause in [Cause::Refused, Cause::TimedOut, Cause::Http(502), Cause::Silent] {
            let words = explain(&Loss {
                cloud: true,
                ..at("https://acme.example.com", cause)
            });
            assert!(!words.fix.contains("doctor") && words.fix.contains("status.fleetd.dev"));
        }
        let restart = explain(&Loss {
            cloud: true,
            ..at("https://acme.example.com", Cause::Closed { code: 1012, reason: "updating to 1.2.3".into() })
        });
        assert_eq!(restart.reason, "The workspace is restarting into a new build");
    }
}
