//! The names of repositories: on GitHub `owner/name`, elsewhere the host before it. What a person types, pastes or
//! drops is read as one; the hub checks it again.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Host {
    GitHub,
    GitCafe,
    Origin,
}

pub const HOSTS: [Host; 3] = [Host::GitHub, Host::GitCafe, Host::Origin];

const GITHUB: &str = "github.com";
/// Origin's site has other addresses than its clones.
const WEB: [(&str, Host); 4] = [
    (GITHUB, Host::GitHub),
    ("git.cafe", Host::GitCafe),
    ("cursor.com/codebase", Host::Origin),
    ("cursor.com/origin", Host::Origin),
];
const ORIGIN_CLONES: &str = "https://origin.cursor.com/git/";

impl Host {
    pub fn name(self) -> &'static str {
        match self {
            Host::GitHub => "GitHub",
            Host::GitCafe => "GitCafe",
            Host::Origin => "Origin",
        }
    }

    fn key(self) -> &'static str {
        match self {
            Host::GitHub => GITHUB,
            Host::GitCafe => "git.cafe",
            Host::Origin => "origin.cursor.com",
        }
    }
}

/// `git.cafe/acme/shop` in its two parts.
fn parts(repo: &str) -> (Host, &str) {
    let other = |host: Host| Some((host, repo.strip_prefix(host.key())?.strip_prefix('/')?));
    other(Host::GitCafe)
        .or_else(|| other(Host::Origin))
        .unwrap_or((Host::GitHub, repo))
}

pub fn host(repo: &str) -> Host {
    parts(repo).0
}

/// `owner/name`, wherever it is.
pub fn path(repo: &str) -> &str {
    parts(repo).1
}

/// As a person reads it: `acme/shop`, or `acme/shop on GitCafe`.
pub fn text(repo: &str) -> String {
    match parts(repo) {
        (Host::GitHub, path) => path.into(),
        (host, path) => format!("{path} on {}", host.name()),
    }
}

/// A person's home differs per machine; the rest of a path tells folders apart.
pub fn tilde(path: &str) -> String {
    let home = |base: &str| path.strip_prefix(base);
    match home("/home/").or_else(|| home("/Users/")) {
        None => path.into(),
        Some(rest) => match rest.split_once('/') {
            Some((_, rest)) => format!("~/{rest}"),
            None => "~".into(),
        },
    }
}

/// `owner/name`, as GitHub allows them.
fn is_path(path: &str) -> bool {
    let plain = |c: char| c.is_ascii_alphanumeric() || c == '-';
    path.split_once('/').is_some_and(|(owner, name)| {
        (1..=39).contains(&owner.len())
            && owner.chars().all(plain)
            && !owner.starts_with('-')
            && (1..=100).contains(&name.len())
            && name.chars().all(|c| plain(c) || c == '.' || c == '_')
            && !matches!(name, "." | "..")
    })
}

/// From a key that always names its host, as the hub sends them.
pub fn of_key(key: &str) -> Option<String> {
    let (host, path) = key.split_once('/')?;
    let host = HOSTS.into_iter().find(|h| h.key() == host)?;
    is_path(path).then(|| match host {
        Host::GitHub => path.into(),
        _ => key.into(),
    })
}

/// A page of its host: `https://git.cafe/acme/shop`.
fn web(url: &str) -> Option<String> {
    let rest = url.strip_prefix("https://")?;
    WEB.iter().find_map(|(at, host)| {
        let path = rest.strip_prefix(at)?.strip_prefix('/')?;
        of_key(&format!("{}/{path}", host.key()))
    })
}

/// The other ways to clone from GitCafe and Origin.
fn other_clone(url: &str) -> Option<String> {
    let cafe = url.strip_prefix("git.cafe:");
    if let Some(path) = cafe {
        return of_key(&format!("git.cafe/{path}"));
    }
    let path = url.strip_prefix(ORIGIN_CLONES)?;
    of_key(&format!("origin.cursor.com/{path}"))
}

/// Exactly an address or a name, nothing after it.
fn exact(text: &str) -> Option<String> {
    let t = text.trim();
    let t = t.strip_suffix('/').unwrap_or(t);
    let t = t.strip_suffix(".git").unwrap_or(t);
    if let Some(repo) = other_clone(t) {
        return Some(repo);
    }
    if let Some(rest) = t.strip_prefix("https://") {
        return web(t).or_else(|| of_key(rest));
    }
    if let Some(rest) = t.strip_prefix("git@") {
        return of_key(&rest.replacen(':', "/", 1));
    }
    if let Some(rest) = t.strip_prefix("ssh://git@") {
        return of_key(rest);
    }
    if is_path(t) {
        return Some(t.into());
    }
    of_key(t)
}

/// `https://me@github.com/…` without who.
fn nobody(url: &str) -> String {
    for scheme in ["https://", "http://"] {
        let Some(rest) = url.strip_prefix(scheme) else {
            continue;
        };
        let named = |c: char| c.is_ascii_alphanumeric() || ".-_".contains(c);
        if let Some((who, rest)) = rest.split_once('@')
            && !who.is_empty()
            && who.chars().all(named)
        {
            return format!("{scheme}{rest}");
        }
    }
    url.into()
}

/// GitHub's own forms, a page inside a repository too: `github.com/acme/shop/tree/main`.
fn github(text: &str) -> Option<String> {
    let t = nobody(text);
    let who = t.strip_prefix("ssh://").unwrap_or(&t);
    if who.strip_prefix("git@").unwrap_or(who).contains('@') {
        return None;
    }
    let bare = !t.contains([':', '.']) && !t.starts_with('/');
    let mut short = t.trim_end_matches('/').to_string();
    for scheme in ["https://", "http://", "ssh://git@", "ssh://", "git://"] {
        if let Some(rest) = short.strip_prefix(scheme) {
            short = rest.into();
            break;
        }
    }
    if let Some(rest) = short.strip_prefix("git@") {
        short = rest.replacen(':', "/", 1);
    }
    let path = match short
        .strip_prefix("www.")
        .unwrap_or(&short)
        .strip_prefix("github.com/")
    {
        Some(path) => path,
        None if bare && short.split('/').count() == 2 => &short,
        None => return None,
    };
    let mut parts = path.split('/');
    let (owner, name) = (parts.next()?, parts.next()?);
    let path = format!("{owner}/{}", name.strip_suffix(".git").unwrap_or(name));
    is_path(&path).then_some(path)
}

/// The repository of a pull request's page, or of a tab in it.
fn pull(url: &str) -> Option<String> {
    let (repo, rest) = url.split_once("/pull/")?;
    let digits = rest
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(rest.len());
    let ends = rest[digits..].is_empty() || rest[digits..].starts_with(['/', '?', '#']);
    (ends && digits > 0 && !rest.starts_with('0')).then(|| web(repo))?
}

/// What a person types or pastes: a name, an address, or a page of a repository.
pub fn pasted(text: &str) -> Option<String> {
    let t = text.trim();
    let elsewhere = || exact(&nobody(t)).filter(|r| host(r) != Host::GitHub);
    github(t).or_else(elsewhere).or_else(|| pull(t))
}

/// The same from a file or a drop, where a bare `owner/name` may be anything: it has to name its host.
pub fn linked(url: &str) -> Option<String> {
    let url = url.split(['?', '#']).next()?;
    pasted(url).filter(|r| host(r) != Host::GitHub || url.contains(GITHUB))
}

/// The first address of a repository in a file that holds one. A Mac writes its links as binary, the address in it.
pub fn first(text: &str) -> Option<String> {
    let apart = |c: char| !c.is_ascii_graphic() || "<>\"'=".contains(c);
    text.split(apart).find_map(linked)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_pasted_is_read_as_a_repository() {
        for (text, want) in [
            ("acme/shop", "acme/shop"),
            (" https://github.com/acme/shop.git ", "acme/shop"),
            ("https://www.github.com/acme/shop/", "acme/shop"),
            ("https://github.com/acme/shop/tree/main/src", "acme/shop"),
            ("https://github.com/acme/shop/pull/12/files", "acme/shop"),
            ("https://dev@github.com/acme/shop", "acme/shop"),
            ("git@github.com:acme/shop.git", "acme/shop"),
            ("ssh://git@github.com/acme/shop", "acme/shop"),
            ("github.com/acme/shop", "acme/shop"),
            ("https://git.cafe/acme/shop", "git.cafe/acme/shop"),
            ("git.cafe:acme/shop.git", "git.cafe/acme/shop"),
            ("https://git.cafe/acme/shop/pull/3#c1", "git.cafe/acme/shop"),
            (
                "https://cursor.com/codebase/acme/shop",
                "origin.cursor.com/acme/shop",
            ),
            (
                "https://origin.cursor.com/git/acme/shop.git",
                "origin.cursor.com/acme/shop",
            ),
        ] {
            assert_eq!(pasted(text).as_deref(), Some(want), "{text}");
        }
        for text in [
            "",
            "shop",
            "acme/",
            "a/b/c",
            "/src/shop",
            "~/src/shop",
            "acme/..",
            "https://gitlab.com/acme/shop",
            "https://github.com/acme",
            "https://evil@x@github.com/acme/shop",
            "https://git.cafe/acme/shop/tree/main",
            "https://git.cafe/acme/shop/pull/0",
        ] {
            assert_eq!(pasted(text), None, "{text}");
        }
    }

    #[test]
    fn a_link_has_to_name_its_host() {
        assert_eq!(linked("acme/shop"), None);
        assert_eq!(
            linked("https://github.com/acme/shop?tab=readme"),
            Some("acme/shop".into())
        );
        let shortcut = "[InternetShortcut]\nURL=https://github.com/acme/shop\n";
        assert_eq!(first(shortcut), Some("acme/shop".into()));
        let webloc = "<string>https://git.cafe/acme/shop</string>";
        assert_eq!(first(webloc), Some("git.cafe/acme/shop".into()));
        let binary =
            "bplist00\u{fffd}\u{1}\u{2}SURL_\u{10}\u{1b}https://git.cafe/acme/shop\u{8}\u{b}\u{f}";
        assert_eq!(first(binary), Some("git.cafe/acme/shop".into()));
        assert_eq!(first("see usr/bin and https://example.com"), None);
    }

    #[test]
    fn a_name_says_where_it_is() {
        assert_eq!(text("acme/shop"), "acme/shop");
        assert_eq!(text("git.cafe/acme/shop"), "acme/shop on GitCafe");
        assert_eq!(of_key("github.com/acme/shop"), Some("acme/shop".into()));
        assert_eq!(of_key("gitlab.com/acme/shop"), None);
        assert_eq!(tilde("/home/dev/src/shop"), "~/src/shop");
        assert_eq!(tilde("/Users/dev"), "~");
        assert_eq!(tilde("/srv/shop"), "/srv/shop");
    }
}
