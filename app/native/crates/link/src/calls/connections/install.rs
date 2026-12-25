//! The trip to GitCafe or Origin that installs the workspace's app there, and back with the installation's id. The host
//! takes only an https address to come back to, registered with the app: the workspace's own, else fleetd's return page,
//! which passes the browser on to the workspace. The page it ends on shows the id, which the admin pastes.

use super::wires::SignIns;
use crate::address::{self, Origin};
use crate::{b64, cloud, http};

/// What gives a workspace without a way back one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WayBack {
    /// The switch of fleetd's return page.
    Switch,
    /// An https address, where that page can't pass on to it.
    Https,
}

/// Whether fleetd's return page passes a browser on to it: only over plain http, and only on a private network.
fn returnable(at: &Origin) -> bool {
    let host = at.host.as_str();
    let named = !host.starts_with('.') && !host.ends_with('.') && !host.contains('_');
    !at.tls && named && (address::private(at) || host.ends_with(".localhost"))
}

fn own(address: &str) -> Option<Origin> {
    address::typed(address).ok()
}

/// Where the host sends the browser back after the install; none when the workspace has no https way back yet.
pub fn back(signs: &SignIns, address: &str) -> Option<String> {
    let own = own(address);
    let https = signs.https.clone();
    let https = https.or_else(|| own.as_ref().filter(|o| o.tls).map(Origin::to_string));
    if let Some(https) = https {
        return Some(format!("{}/oauth/callback", https.trim_end_matches('/')));
    }
    let to = own.filter(|o| signs.page && returnable(o))?;
    let page = signs.page_url.trim_end_matches('/');
    Some(format!("{page}/{}", b64::url(format!("{to}/").as_bytes())))
}

pub fn way_back(signs: &SignIns, address: &str) -> WayBack {
    match own(address) {
        Some(at) if !signs.page && returnable(&at) => WayBack::Switch,
        _ => WayBack::Https,
    }
}

/// The workspace's address that a way back names: the return page's holds it in its last part.
fn named(back: &str) -> Option<String> {
    let last = back.rsplit('/').next().unwrap_or_default();
    let held = b64::decode(last).and_then(|b| String::from_utf8(b).ok());
    let held = held.filter(|to| to.starts_with("http://"));
    let held = held.and_then(|to| own(&to)).filter(returnable);
    held.or_else(|| own(back)).map(|o| o.to_string())
}

/// The host's install page with the state it sends back, by which the return page knows the workspace. `back`: the way
/// back registered with the app, as this app may reach the workspace by another address now.
pub fn page(url: &str, back: Option<&str>) -> Option<String> {
    let nonce = cloud::random::<24>()?;
    let state = match back.and_then(named) {
        Some(to) => format!("{nonce}.{}", b64::url(to.as_bytes())),
        None => nonce,
    };
    let (url, hash) = url.split_once('#').map_or((url, None), |(u, h)| (u, Some(h)));
    let and = if url.contains('?') { '&' } else { '?' };
    let hash = hash.map(|h| format!("#{h}")).unwrap_or_default();
    Some(format!("{url}{and}state={state}{hash}"))
}

/// The installation's id in what was pasted: the id alone, or the whole address the browser came back to.
pub fn id_in(text: &str) -> Option<String> {
    let text = text.trim();
    let id = if text.starts_with("https://") || text.starts_with("http://") {
        http::query(text.split_once('?')?.1, "installation_id")?
    } else {
        text.to_owned()
    };
    let fine = |c: char| c.is_ascii_alphanumeric() || "_.-".contains(c);
    let good = id.len() <= 128 && id.starts_with(|c: char| c.is_ascii_alphanumeric()) && id.chars().all(fine);
    good.then_some(id)
}

/// The host of the workspace's address, for the name of an app.
pub fn host_of(address: &str) -> Option<String> {
    own(address).map(|o| o.host)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signs(https: Option<&str>, page: bool) -> SignIns {
        SignIns {
            https: https.map(Into::into),
            page,
            page_url: "https://fleetd.example/return".into(),
        }
    }

    fn passed_on(to: &str) -> String {
        format!("https://fleetd.example/return/{}", b64::url(to.as_bytes()))
    }

    #[test]
    fn the_way_back_is_the_workspaces_own_https_address_or_the_return_page() {
        let https = signs(Some("https://devbox.tail1234.ts.net/"), true);
        let to = "https://devbox.tail1234.ts.net/oauth/callback";
        assert_eq!(back(&https, "devbox:4790").as_deref(), Some(to));
        let on = signs(None, true);
        let own = "https://fleetd.example.com/oauth/callback";
        assert_eq!(back(&on, "https://fleetd.example.com").as_deref(), Some(own));
        assert_eq!(back(&on, "wss://fleetd.example.com/app").as_deref(), Some(own));
        assert_eq!(back(&on, "devbox:4790"), Some(passed_on("http://devbox:4790/")));
        assert_eq!(back(&on, "ws://devbox:4790/app"), Some(passed_on("http://devbox:4790/")));
        assert_eq!(back(&signs(None, false), "devbox:4790"), None);
        // The return page passes on to a private address only, so it is never offered another.
        assert_eq!(back(&on, "http://fleetd.example.com:4790"), None);
    }

    #[test]
    fn the_switch_is_offered_where_its_page_can_pass_on() {
        let off = signs(None, false);
        assert_eq!(way_back(&off, "devbox:4790"), WayBack::Switch);
        assert_eq!(way_back(&off, "http://fleetd.example.com:4790"), WayBack::Https);
        assert_eq!(way_back(&signs(None, true), "http://fleetd.example.com:4790"), WayBack::Https);
    }

    #[test]
    fn the_install_page_names_the_workspace_its_app_is_registered_for() {
        let state = |url: &str| http::query(url.split_once('?').unwrap().1, "state").unwrap();
        let to = back(&signs(None, true), "ws://devbox:4790/app").unwrap();
        let url = page("https://host.example/apps/install?client_id=app_1", Some(&to)).unwrap();
        assert!(url.starts_with("https://host.example/apps/install?client_id=app_1&state="));
        let said = state(&url);
        let (nonce, origin) = said.split_once('.').unwrap();
        assert_eq!(nonce.len(), 32);
        assert_eq!(b64::decode(origin).unwrap(), b"http://devbox:4790");
        let url = page("https://host.example/i", Some("https://a.example/oauth/callback")).unwrap();
        let said = state(&url);
        assert_eq!(b64::decode(said.split_once('.').unwrap().1).unwrap(), b"https://a.example");
        assert!(!state(&page("https://host.example/i", None).unwrap()).contains('.'));
    }

    #[test]
    fn the_id_is_read_from_what_is_pasted() {
        assert_eq!(id_in("  inst_1\n").as_deref(), Some("inst_1"));
        let whole = "https://devbox.example/oauth/callback?installation_id=inst_1&org=acme&state=s";
        assert_eq!(id_in(whole).as_deref(), Some("inst_1"));
        assert_eq!(id_in("https://devbox.example/oauth/callback?org=acme"), None);
        assert_eq!(id_in("two words"), None);
        assert_eq!(id_in(""), None);
    }
}
