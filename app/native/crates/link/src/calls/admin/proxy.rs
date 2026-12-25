//! The proxy an admin pastes for agents' browsers: checked here, sealed to the workspace's own key and sent. Its user
//! name and password are in nothing else: no change ([`super::Act`]) holds them, and no words here repeat them. The same
//! rules as `app/desktop/src/shared/browserAddress.ts`; the workspace checks it again.

use crate::json::{Obj, quote};
use crate::seal::{self, Refused, Secret};

const LONGEST: usize = 2048;

/// Why a pasted text isn't a proxy the workspace can use; none when it is.
pub fn proxy_problem(typed: &str) -> Option<&'static str> {
    let url = typed.trim();
    if url.is_empty() {
        return Some("Paste the proxy's URL.");
    }
    if url.len() > LONGEST {
        return Some("That URL is too long.");
    }
    let odd = Some("That isn't a URL: it looks like http://user:password@proxy.example.com:8080.");
    let Some((scheme, rest)) = url.split_once(':') else {
        return odd;
    };
    let named = scheme.starts_with(|c: char| c.is_ascii_alphabetic())
        && scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c));
    if !named || url.contains(|c: char| c.is_whitespace() || c.is_control()) {
        return odd;
    }
    let scheme = scheme.to_ascii_lowercase();
    let default = match &*scheme {
        "http" => Some(80),
        "https" => Some(443),
        "socks5" => None,
        _ => return Some("The proxy's URL starts with http://, https:// or socks5://."),
    };
    let Some(rest) = rest.strip_prefix("//") else {
        return odd;
    };
    let end = rest.find(['/', '?', '#', '\\']).unwrap_or(rest.len());
    let (who, path) = rest.split_at(end);
    let (login, at) = who.rsplit_once('@').unwrap_or(("", who));
    // An IPv6 host stands in brackets, so its own colons aren't the port's.
    let colon = at.rfind(':').filter(|i| !at[*i..].contains(']'));
    let (host, port) = colon.map_or((at, ""), |i| (&at[..i], &at[i + 1..]));
    if host.is_empty() {
        return Some("The proxy's URL has no host name.");
    }
    let bare = host.strip_prefix('[').and_then(|h| h.strip_suffix(']'));
    let good = match bare {
        Some(six) => six.parse::<std::net::Ipv6Addr>().is_ok(),
        None => !host.contains(|c: char| "[]:<>^|%\"`{}".contains(c)),
    };
    let digits = port.chars().all(|c| c.is_ascii_digit());
    if !good || !digits {
        return odd;
    }
    let port = match (port, default) {
        ("", None) => {
            return Some("The proxy's URL names no port: add it after the host, like :1080.");
        }
        ("", Some(port)) => port,
        (port, _) => port.parse::<u32>().unwrap_or(u32::MAX),
    };
    match port {
        443 | 1024..=65535 => {}
        0..=65535 => {
            return Some(
                "fleetd's computers reach a proxy only on port 443 or 1024 to 65535, as in http://user:password@host:port.",
            );
        }
        _ => return odd,
    }
    if !matches!(path, "" | "/") {
        return Some("The proxy's URL is only its address: no path after the port.");
    }
    let nameless = login.split_once(':').is_some_and(|(user, pass)| user.is_empty() && !pass.is_empty());
    nameless.then_some("The proxy's URL has a password but no user name.")
}

/// What the workspace is sent: the URL sealed to `key`, its own.
pub(super) fn sealed(key: &str, url: &Secret) -> Result<String, Refused> {
    let words = url.words().trim();
    if let Some(message) = proxy_problem(words) {
        return Err(Refused { message, fix: "" });
    }
    // Room for the longest it can get, so it never moves and leaves a copy behind.
    let mut json = String::with_capacity(words.len() * 6 + 16);
    json.push_str("{\"url\":");
    quote(&mut json, words);
    json.push('}');
    let sealed = seal::seal(key, &Secret::from(json))?;
    let o = Obj::new().str("mode", "proxy");
    Ok(o.str("proxySealed", &sealed).end())
}
