//! "Pick from 1Password" on a sign-in: the person's logins of its site, through their own service account. The same
//! steps as `app/desktop/src/shared/signInPicker.ts`.

use std::time::Duration;

use super::calls::{Approvals, Calls};
use super::login::Login;
use super::{Act, Heard};
use crate::json::Obj;
use crate::seal::{self, Secret};
use crate::wire;
use crate::wire::{Shape, Wire};

/// 1Password is asked through a computer, which may take its time.
const TIMEOUT: Duration = Duration::from_secs(240);

/// Where the picker is.
#[derive(Clone, Debug, PartialEq)]
pub enum Picker {
    Searching,
    Connecting,
    Importing,
    /// 1Password isn't connected, or `problem`.
    Connect {
        problem: Option<&'static str>,
    },
    Choose(Vec<Found>),
    /// The login is in the vault as `item`; the site asks for a code too, which it can't make.
    Code {
        item: String,
        title: String,
    },
    /// The login is being filled in: a [`Heard::Took`] or [`Heard::Failed`] follows.
    Filling,
    Failed(&'static str),
}

wire! {
    /// A login in the person's 1Password.
    Found = "VaultImportCandidate" { item "ref": String, title "title": String, vault "vault": String, kind "kind": String, sites "sites": Vec<String> }
    RawFound = "VaultImportSearchOutput" { error "error": Option<String>, items "items": Vec<Found> }
    Account = "OnePasswordGetOutput" { token "token": Option<wire::Raw> }
    Imported = "VaultImportOutput" { items "items": Vec<Saved> }
    Saved = "VaultItemSummary" { id "itemId": String, kind "kind": String, label "label": String, meta "meta": Option<Meta> }
    Meta = "VaultMeta" { fields "fields": Vec<String> }
}

pub(super) fn shapes() -> [Shape; 3] {
    [RawFound::shape(), Account::shape(), Imported::shape()]
}

const CANT_SEARCH: Picker =
    Picker::Failed("Couldn’t search 1Password. Check your connection or enter the login by hand.");
const AGAIN: Picker = Picker::Connect {
    problem: Some("Couldn’t search 1Password. Try connecting again or enter the login by hand."),
};
const NO_TOKEN: Picker = Picker::Connect {
    problem: Some("Paste a service account token starting with ops_."),
};
const NOT_CONNECTED: Picker = Picker::Connect {
    problem: Some("Couldn’t connect. Check the token and that a computer is online."),
};
const CANT_IMPORT: Picker =
    Picker::Failed("Couldn’t import that login. Try another or enter it by hand.");

/// Hosts many strangers share: a login for one matches only that exact host, never a neighbour. As
/// `app/desktop/src/shared/contracts/vaultSite.ts`.
const SHARED_HOSTING: [&str; 10] = [
    "github.io",
    "vercel.app",
    "netlify.app",
    "pages.dev",
    "herokuapp.com",
    "web.app",
    "firebaseapp.com",
    "azurewebsites.net",
    "cloudfront.net",
    "appspot.com",
];

/// Whether a page on `host` is a login's `site`: the same host, or a subdomain of it.
pub fn on_site(host: &str, site: &str) -> bool {
    let (host, site) = (host.to_lowercase(), site.to_lowercase());
    let under = |host: &str, site: &str| {
        host.strip_suffix(site)
            .is_some_and(|sub| sub.ends_with('.'))
    };
    if !site.contains('.') || SHARED_HOSTING.contains(&&*site) {
        return false;
    }
    host == site
        || (!SHARED_HOSTING.iter().any(|shared| under(&site, shared)) && under(&host, &site))
}

/// A token as it was pasted: without the spaces and quotes around it, or none when it isn't one.
fn token(pasted: &Secret) -> Option<Secret> {
    let text = std::str::from_utf8(pasted.bytes()).ok()?.trim();
    let text = text.strip_prefix(['"', '\'']).unwrap_or(text);
    let text = text.strip_suffix(['"', '\'']).unwrap_or(text);
    let whole = text.len() > 4
        && text.starts_with("ops_")
        && !text.contains(|c: char| c.is_whitespace() || c == '\0');
    whole.then(|| Secret::new(text))
}

impl<C: Calls> Approvals<C> {
    fn pick(&self, request: &str, now: Picker) {
        self.tell(Heard::Picker {
            request: request.into(),
            now,
        });
    }

    pub(super) fn search(self, request: String, site: String) {
        let next = self.clone();
        self.ask(
            "onepassword_get",
            Obj::new().end(),
            super::calls::TIMEOUT,
            move |out| {
                match out.ok().and_then(Account::wire) {
                    None => return next.pick(&request, CANT_SEARCH),
                    Some(account) if account.token.is_none() => {
                        return next.pick(&request, Picker::Connect { problem: None });
                    }
                    Some(_) => {}
                }
                let input = Obj::new()
                    .str("query", &site)
                    .strs("kinds", ["login"])
                    .end();
                let last = next.clone();
                next.ask("vault_import_search", input, TIMEOUT, move |out| {
                    let found = out
                        .ok()
                        .and_then(RawFound::wire)
                        .filter(|f| f.error.is_none());
                    let here =
                        |f: &Found| f.kind == "login" && f.sites.iter().any(|s| on_site(&site, s));
                    last.pick(
                        &request,
                        found.map_or(AGAIN, |f| {
                            Picker::Choose(f.items.into_iter().filter(here).collect())
                        }),
                    );
                });
            },
        );
    }

    pub(super) fn connect(
        self,
        request: String,
        site: String,
        pasted: &Secret,
        machines: &[(String, String)],
    ) {
        let Some(token) = token(pasted) else {
            return self.pick(&request, NO_TOKEN);
        };
        let mut boxes = String::from("[");
        for (machine, key) in machines {
            let Ok(sealed) = seal::seal(key, &token) else {
                return self.pick(&request, NOT_CONNECTED);
            };
            boxes.push_str(if boxes.len() == 1 { "" } else { "," });
            boxes.push_str(
                &Obj::new()
                    .str("machineId", machine)
                    .str("sealed", &sealed)
                    .end(),
            );
        }
        boxes.push(']');
        if machines.is_empty() {
            return self.pick(&request, NOT_CONNECTED);
        }
        let next = self.clone();
        let input = Obj::new().raw("sealed", &boxes).end();
        self.ask(
            "onepassword_set",
            input,
            super::calls::TIMEOUT,
            move |out| match out {
                Ok(_) => {
                    next.pick(&request, Picker::Searching);
                    next.search(request, site);
                }
                Err(_) => next.pick(&request, NOT_CONNECTED),
            },
        );
    }

    pub(super) fn import(self, request: String, item: &str, code: bool, seal_to: String) {
        let next = self.clone();
        let input = Obj::new().strs("refs", [item]).end();
        self.ask("vault_import", input, TIMEOUT, move |out| {
            let saved = out
                .ok()
                .and_then(Imported::wire)
                .and_then(|i| i.items.into_iter().next());
            let Some(saved) = saved.filter(|s| s.kind == "login") else {
                return next.pick(&request, CANT_IMPORT);
            };
            let makes_codes = saved
                .meta
                .is_some_and(|m| m.fields.iter().any(|f| f == "totp"));
            if code && !makes_codes {
                return next.pick(
                    &request,
                    Picker::Code {
                        item: saved.id,
                        title: saved.label,
                    },
                );
            }
            next.pick(&request, Picker::Filling);
            next.act(Act::SignIn {
                request,
                seal_to,
                login: Login::picked(&saved.id, None),
                save: false,
            });
        });
    }
}

#[cfg(test)]
mod tests {
    use super::{on_site, token};
    use crate::seal::Secret;

    #[test]
    fn offers_only_the_sites_own_logins() {
        assert!(
            on_site("shop.example", "Shop.example")
                && on_site("login.shop.example", "shop.example")
        );
        assert!(on_site("me.github.io", "me.github.io"));
        for (host, site) in [
            ("notshop.example", "shop.example"),
            ("shop.example", "login.shop.example"),
            ("a.localhost", "localhost"),
            ("me.github.io", "github.io"),
            ("x.me.github.io", "me.github.io"),
        ] {
            assert!(!on_site(host, site), "{host} {site}");
        }
    }

    #[test]
    fn takes_a_pasted_token_whole() {
        let read = |text: &str| token(&Secret::new(text)).map(|t| t.bytes().to_vec());
        assert_eq!(
            read(" \"ops_made-up\"\n").as_deref(),
            Some(&b"ops_made-up"[..])
        );
        for bad in ["", "ops_", "made-up", "ops_a b", "ops_a\0"] {
            assert_eq!(read(bad), None, "{bad:?}");
        }
    }
}
