//! Addresses, with the checks today's app makes (app/desktop: src/main/hub/protocol.ts, src/shared/pairing.ts,
//! src/shared/accounts.ts).
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// Scheme, host and port: all of an address the link keeps.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Origin {
    pub tls: bool,
    /// Lower case; an IPv6 address in its brackets.
    pub host: String,
    pub port: u16,
}

impl Origin {
    /// `host`, or `host:port` when the port isn't the scheme's own.
    pub fn authority(&self) -> String {
        if self.port == if self.tls { 443 } else { 80 } {
            self.host.clone()
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }
}

impl std::fmt::Display for Origin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{}://{}",
            if self.tls { "https" } else { "http" },
            self.authority()
        )
    }
}

/// An address split up, before anything is decided about it.
#[derive(Debug, PartialEq)]
struct Parts<'a> {
    scheme: Option<&'a str>,
    user: bool,
    host: String,
    port: Option<u16>,
    /// Path, query and hash, as written.
    rest: &'a str,
}

fn split(input: &str) -> Option<Parts<'_>> {
    let (scheme, after) = match input.split_once("://") {
        Some((s, r))
            if s.starts_with(|c: char| c.is_ascii_alphabetic())
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"+.-".contains(&c)) =>
        {
            (Some(s), r)
        }
        _ => (None, input),
    };
    let end = after.find(['/', '?', '#', '\\']).unwrap_or(after.len());
    let (authority, rest) = after.split_at(end);
    let (user, hostport) = match authority.rsplit_once('@') {
        Some((_, h)) => (true, h),
        None => (false, authority),
    };
    let (host, port) = if hostport.starts_with('[') {
        let close = hostport.find(']')?;
        hostport[1..close].parse::<Ipv6Addr>().ok()?;
        (&hostport[..=close], &hostport[close + 1..])
    } else {
        hostport.split_at(hostport.find(':').unwrap_or(hostport.len()))
    };
    let port = match port.strip_prefix(':') {
        Some("") => None,
        Some(p) if p.bytes().all(|c| c.is_ascii_digit()) => Some(p.parse().ok()?),
        None if port.is_empty() => None,
        _ => return None,
    };
    let name = !host.is_empty()
        && host.len() <= 253
        && host
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-._".contains(&c));
    // Digits and dots alone are an IPv4 address or nothing: `127.1` isn't guessed at.
    let digits = host.bytes().all(|c| c.is_ascii_digit() || c == b'.');
    if !(host.starts_with('[') || name && (!digits || host.parse::<Ipv4Addr>().is_ok())) {
        return None;
    }
    Some(Parts {
        scheme,
        user,
        host: host.to_ascii_lowercase(),
        port,
        rest,
    })
}

fn origin(parts: Parts<'_>, tls: bool) -> Origin {
    Origin {
        tls,
        port: parts
            .port
            .filter(|p| *p != 0)
            .unwrap_or(if tls { 443 } else { 80 }),
        host: parts.host,
    }
}

pub const TYPE_ONE: &str = "Use the workspace's address, e.g. http://127.0.0.1:4790.";

/// A self-hosted workspace's address as a person types it: a path is dropped, no scheme means http.
pub fn typed(input: &str) -> Result<Origin, &'static str> {
    let input = input.trim();
    if input.is_empty() {
        return Err("Enter your workspace's address.");
    }
    let parts = split(input).ok_or(TYPE_ONE)?;
    let tls = match parts.scheme.map(str::to_ascii_lowercase).as_deref() {
        None | Some("http" | "ws") => false,
        Some("https" | "wss") => true,
        Some(_) => return Err("Use an http:// or https:// address."),
    };
    if parts.user {
        return Err(TYPE_ONE);
    }
    Ok(origin(parts, tls))
}

/// A file's address: where it is, and what to ask for there. https, or http on this computer alone.
pub fn file(input: &str) -> Option<(Origin, String)> {
    let parts = split(input)?;
    let tls = match parts.scheme? {
        "https" => true,
        "http" if matches!(&*parts.host, "127.0.0.1" | "localhost") => false,
        _ => return None,
    };
    let rest = parts.rest.split('#').next()?;
    if parts.user || !rest.bytes().all(|b| b.is_ascii_graphic() && b != b'\\') {
        return None;
    }
    let slash = if rest.starts_with('/') { "" } else { "/" };
    let path = format!("{slash}{rest}");
    Some((origin(parts, tls), path))
}

/// Exactly an origin, as a service's own answers name one: https, nothing after the host. `local`: a test build, which
/// takes http on 127.0.0.1 too.
pub fn service(input: &str, local: bool) -> Option<Origin> {
    let parts = split(input)?;
    if parts.user || !matches!(parts.rest, "" | "/") {
        return None;
    }
    match parts.scheme? {
        "https" => Some(origin(parts, true)),
        "http" if local && parts.host == "127.0.0.1" => Some(origin(parts, false)),
        _ => None,
    }
}

/// A cloud team's address, from the accounts service's answer: https under the same parent domain as the service
/// (`accounts.fleetd.dev` → `*.fleetd.dev`), so an answer can't send a pairing code anywhere else.
pub fn team(input: &str, accounts: &Origin, local: bool) -> Option<Origin> {
    let team = service(input, local)?;
    if !team.tls {
        return Some(team);
    }
    let (_, base) = accounts.host.split_once('.')?;
    let label = team.host.strip_suffix(base)?.strip_suffix('.')?;
    (accounts.tls && base.contains('.') && !label.is_empty() && team.port == accounts.port)
        .then_some(team)
}

/// Whether plain http to `origin` stays on this computer or a private network.
pub fn private(origin: &Origin) -> bool {
    let host = origin.host.trim_start_matches('[').trim_end_matches(']');
    let v4 = |ip: Ipv4Addr| {
        let [a, b, ..] = ip.octets();
        ip.is_loopback()
            || ip.is_private()
            || ip.is_link_local()
            || a == 100 && (64..128).contains(&b)
    };
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => v4(ip),
        Ok(IpAddr::V6(ip)) => match ip.to_ipv4_mapped() {
            Some(ip) => v4(ip),
            None => ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local(),
        },
        Err(_) => {
            !host.contains('.')
                || [".local", ".lan", ".home.arpa", ".internal", ".ts.net"]
                    .iter()
                    .any(|s| host.ends_with(s))
        }
    }
}

/// A tailnet address: reaching it needs Tailscale up here.
pub fn tailnet(host: &str) -> bool {
    host.ends_with(".ts.net")
        || host
            .parse::<Ipv4Addr>()
            .is_ok_and(|ip| ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1]))
}

/// A pairing code as people type it, in the hub's form: groups of four, `I` and `L` read as 1, `O` as 0.
pub fn pairing_code(input: &str) -> Option<String> {
    let mut out = String::new();
    let mut n = 0;
    for c in input.chars().filter(|c| !c.is_whitespace() && *c != '-') {
        let c = match c.to_ascii_uppercase() {
            'I' | 'L' => '1',
            'O' => '0',
            c if c.is_ascii_digit() || c.is_ascii_uppercase() && c != 'U' => c,
            _ => return None,
        };
        if n > 0 && n % 4 == 0 {
            out.push('-');
        }
        out.push(c);
        n += 1;
    }
    (n % 4 == 0 && (8..=32).contains(&n)).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typed_addresses() {
        let ok = |s: &str| typed(s).map(|o| o.to_string());
        assert_eq!(ok(" devbox:4790/app "), Ok("http://devbox:4790".into()));
        assert_eq!(
            ok("wss://Hub.Example.com:443/x?y"),
            Ok("https://hub.example.com".into())
        );
        assert_eq!(ok("http://[::1]:4790"), Ok("http://[::1]:4790".into()));
        for bad in [
            "",
            "ftp://a",
            "http://",
            "http://a b",
            "a:99999",
            "http://127.1",
            "http://me@evil.com",
            "http://[::1",
            "http://a:80x",
        ] {
            assert!(ok(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_team_stays_under_the_accounts_domain() {
        let accounts = service("https://accounts.fleetd.dev", false).unwrap();
        let ok = |s: &str| team(s, &accounts, false).is_some();
        assert!(ok("https://acme.fleetd.dev") && ok("https://acme.fleetd.dev/"));
        for bad in [
            "http://acme.fleetd.dev",
            "https://evilfleetd.dev",
            "https://fleetd.dev",
            "https://acme.fleetd.dev.evil.com",
            "https://acme.fleetd.dev@evil.com",
            "https://evil.com/.fleetd.dev",
            "https://evil.com\\.fleetd.dev",
            "https://acme.fleetd.dev:444",
            "http://127.0.0.1:1",
            "https://evil.com#.fleetd.dev",
        ] {
            assert!(!ok(bad), "{bad}");
        }
        assert!(team("http://127.0.0.1:81", &accounts, true).is_some());
        assert!(service("https://accounts.fleetd.dev/x", false).is_none());
    }

    #[test]
    fn codes_and_private_hosts() {
        assert_eq!(pairing_code(" abcd 2o4l ").as_deref(), Some("ABCD-2041"));
        assert_eq!(
            pairing_code("ABCD-2345-WXYZ-6789").as_deref(),
            Some("ABCD-2345-WXYZ-6789")
        );
        for bad in ["", "ABCD", "ABCD-234", "ABCU-2345", "ABCD-234é"] {
            assert_eq!(pairing_code(bad), None, "{bad}");
        }
        let private = |s: &str| private(&typed(s).unwrap());
        assert!(
            [
                "localhost",
                "10.1.2.3",
                "100.64.0.1",
                "[::1]",
                "[fd00::1]",
                "[::ffff:10.0.0.1]",
                "mac.local",
                "devbox"
            ]
            .into_iter()
            .all(private)
        );
        assert!(
            ![
                "8.8.8.8",
                "100.128.0.1",
                "hub.example.com",
                "[2001:db8::1]",
                "[::ffff:8.8.8.8]"
            ]
            .into_iter()
            .any(private)
        );
    }
}
