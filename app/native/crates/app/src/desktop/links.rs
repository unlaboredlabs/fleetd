//! The app's own links: `fleetd-native://pair?hub=…&code=…` fills in the sign-in screen, and any other only brings the
//! window up. Never `fleetd://`, which is today's app's. A link comes from anywhere, a web page too, so it never
//! connects, sends or signs in by itself.

pub const SCHEME: &str = "fleetd-native";

#[derive(Debug, PartialEq)]
pub struct Pair {
    pub hub: String,
    pub code: String,
}

pub fn pair(url: &str) -> Option<Pair> {
    let (scheme, rest) = url.split_once("://")?;
    let (path, query) = rest.split_once('?')?;
    if !scheme.eq_ignore_ascii_case(SCHEME) || path.trim_end_matches('/') != "pair" {
        return None;
    }
    let query = query.split('#').next()?;
    let value = |name: &str| {
        query
            .split('&')
            .filter_map(|pair| pair.split_once('='))
            .find(|(key, _)| *key == name)
            .and_then(|(_, value)| plain(value))
    };
    let (hub, code) = (value("hub")?, value("code").unwrap_or_default());
    let host = hub
        .strip_prefix("https://")
        .or_else(|| hub.strip_prefix("http://"))?
        .split(['/', '?', '#'])
        .next()?;
    // `https://fleetd.dev@elsewhere` reads as the one and goes to the other.
    let odd = |c: char| c.is_control() || c.is_whitespace();
    if host.is_empty() || host.contains(['@', '\\']) || hub.len() > 300 || hub.contains(odd) {
        return None;
    }
    (code.len() <= 64 && !code.contains(odd)).then_some(Pair { hub, code })
}

/// `%3A` as `:`; `+` stays one, as no form wrote it.
fn plain(value: &str) -> Option<String> {
    let mut bytes = value.bytes();
    let mut out = Vec::with_capacity(value.len());
    while let Some(byte) = bytes.next() {
        out.push(if byte == b'%' {
            let mut digit = || char::from(bytes.next()?).to_digit(16);
            u8::try_from(digit()? * 16 + digit()?).ok()?
        } else {
            byte
        });
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_pair_link_to_a_plain_address_fills_anything_in() {
        let got = |url| pair(url).map(|p| (p.hub, p.code));
        let hub = |h: &str, c: &str| Some((h.to_owned(), c.to_owned()));
        assert_eq!(
            got("fleetd-native://pair?hub=https%3A%2F%2Fhub.test%3A8443&code=ABCD-1234"),
            hub("https://hub.test:8443", "ABCD-1234")
        );
        assert_eq!(
            got("Fleetd-Native://pair/?code=x&hub=http://10.0.0.2:4600#y"),
            hub("http://10.0.0.2:4600", "x")
        );
        for bad in [
            "fleetd://pair?hub=https://hub.test&code=x",
            "fleetd-native://chat?hub=https://hub.test",
            "fleetd-native://pair",
            "fleetd-native://pair?hub=https://fleetd.dev@evil.test&code=x",
            "fleetd-native://pair?hub=file:///etc/passwd&code=x",
            "fleetd-native://pair?hub=https://hub.test&code=%0Ax",
            "fleetd-native://pair?hub=https://hub.test&code=%zz",
            "fleetd-native://pair?hub=https://&code=x",
        ] {
            assert_eq!(got(bad), None, "{bad}");
        }
        let long = format!(
            "fleetd-native://pair?hub=https://hub.test&code={}",
            "x".repeat(65)
        );
        assert_eq!(got(&long), None);
    }
}
