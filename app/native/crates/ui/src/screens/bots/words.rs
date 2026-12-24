//! Words the pages of a bot share.

use link::model::BotId;

use crate::words::{self, clock, day};

/// A path as a person writes it: their home is `~`.
pub fn tilde(path: &str) -> String {
    for home in ["/home/", "/Users/"] {
        if let Some(rest) = path.strip_prefix(home) {
            return match rest.split_once('/') {
                Some((_, inside)) => format!("~/{inside}"),
                None => "~".into(),
            };
        }
    }
    path.into()
}

/// "Web", "Web and Docs", "Web, Docs and Shop".
pub fn all_of(names: &[String]) -> String {
    match names {
        [] => String::new(),
        [one] => one.clone(),
        [most @ .., last] => format!("{} and {last}", most.join(", ")),
    }
}

/// "1 agent", "3 agents".
pub fn count(n: u64, one: &str) -> String {
    if n == 1 { format!("1 {one}") } else { format!("{n} {one}s") }
}

/// "just now", "5m ago", "3h ago", "4d ago".
pub fn ago(at: i64, now: i64) -> String {
    let minutes = (now - at).max(0) / 60_000;
    match minutes {
        0 => "just now".into(),
        1..60 => format!("{minutes}m ago"),
        60..2880 => format!("{}h ago", minutes / 60),
        _ => format!("{}d ago", minutes / 1440),
    }
}

/// "820 KB", "4.2 GB".
pub fn size(bytes: u64) -> String {
    let kb = bytes as f64 / 1024.0;
    let mb = kb / 1024.0;
    match () {
        () if mb < 1.0 => format!("{} KB", kb.round().max(1.0)),
        () if mb < 10.0 => format!("{mb:.1} MB"),
        () if mb < 1024.0 => format!("{} MB", mb.round()),
        () => format!("{:.1} GB", mb / 1024.0),
    }
}

/// "today 14:02", "yesterday 16:40", "Thu 14:02", "12 Oct", "12 Oct 2025": inside a sentence.
pub fn when(at: i64, h24: bool) -> String {
    let now = crate::now();
    match day(now) - day(at) {
        ..=0 => format!("today {}", clock(at, h24)),
        1 => format!("yesterday {}", clock(at, h24)),
        2..=6 => format!("{} {}", words::short(at, now, h24), clock(at, h24)),
        _ => words::when(at, now, h24),
    }
}

/// "today 04:00", "tomorrow 04:00", "Thu 04:00": when something comes next.
pub fn next(at: i64, h24: bool) -> String {
    let days = day(at) - day(crate::now());
    let word = match days {
        ..=0 => "today".into(),
        1 => "tomorrow".into(),
        _ => words::short(at, at + 2 * 86_400_000, h24),
    };
    format!("{word} {}", clock(at, h24))
}

/// "1,234".
pub fn grouped(n: u64) -> String {
    commas(&n.to_string())
}

fn commas(digits: &str) -> String {
    let mut out = String::new();
    for (at, digit) in digits.chars().enumerate() {
        if at > 0 && (digits.len() - at).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

/// "€1,299.00", "CHF 40.00": the hub's plain number with its sign or its letters.
pub fn money(amount: &str, currency: &str) -> String {
    let (minus, amount) = match amount.strip_prefix('-') {
        Some(back) => ("-", back),
        None => ("", amount),
    };
    let (whole, part) = amount.split_at(amount.find('.').unwrap_or(amount.len()));
    let out = commas(whole);
    let currency = currency.to_uppercase();
    let sign = match currency.as_str() {
        "EUR" => "€",
        "USD" => "$",
        "GBP" => "£",
        "JPY" => "¥",
        other => return format!("{minus}{other} {out}{part}"),
    };
    format!("{minus}{sign}{out}{part}")
}

/// Where a repository's code lives, and what fleetd can do there.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Host {
    pub domain: &'static str,
    pub name: &'static str,
    /// It can test pull requests together, and starts orders from issues.
    pub full: bool,
}

const GITHUB: Host = Host { domain: "github.com", name: "GitHub", full: true };
const HOSTS: [Host; 3] = [
    GITHUB,
    Host { domain: "git.cafe", name: "GitCafe", full: false },
    Host { domain: "origin.cursor.com", name: "Origin", full: false },
];

/// Of a repository's key, `github.com/acme/web`.
pub fn host(key: &str) -> Host {
    let domain = key.split('/').next().unwrap_or_default();
    HOSTS.into_iter().find(|h| h.domain == domain).unwrap_or(GITHUB)
}

/// The hosts of these, each once, in fleetd's own order.
pub fn hosts<'a>(keys: impl Iterator<Item = &'a str> + Clone) -> Vec<Host> {
    HOSTS.into_iter().filter(|h| keys.clone().any(|key| host(key) == *h)).collect()
}

/// "acme/web", with its host in front when that isn't GitHub.
pub fn repo(key: &str) -> &str {
    key.strip_prefix("github.com/").unwrap_or(key)
}

/// fleetd's own computers, which the hub names as a machine.
pub fn hosted(bot: &BotId) -> bool {
    bot.machine == "hosted"
}

/// Whoever supplies them, they are fleetd's: a supplier's name is never shown.
pub const COMPUTERS: &str = "fleetd's computers";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_in_a_home_begins_with_a_tilde() {
        assert_eq!(tilde("/home/ana/src/web"), "~/src/web");
        assert_eq!(tilde("/Users/ana"), "~");
        assert_eq!(tilde("/srv/web"), "/srv/web");
    }

    #[test]
    fn sizes_and_ages_are_short() {
        assert_eq!(size(4_509_715_661), "4.2 GB");
        assert_eq!(size(3_250_000), "3.1 MB");
        assert_eq!(size(12), "1 KB");
        assert_eq!(ago(0, 59_000), "just now");
        assert_eq!(ago(0, 3 * 3_600_000), "3h ago");
        assert_eq!(ago(0, 49 * 3_600_000), "2d ago");
    }

    #[test]
    fn money_has_its_sign_where_it_has_one() {
        assert_eq!(money("129.90", "EUR"), "€129.90");
        assert_eq!(money("1299.00", "usd"), "$1,299.00");
        assert_eq!(money("-40", "CHF"), "-CHF 40");
    }
}
