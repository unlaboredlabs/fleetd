//! The keys a person types here, each sealed to the workspace's own key before it leaves this computer: a server's
//! header or variable, an OAuth app's secret, the Composio key, the private key of an app on a code host.

use crate::json::{Obj, quote};
use crate::model::Trouble;
use crate::pair::trouble;
use crate::seal::{self, Secret};

/// `value`, sealed as `{"<name>":"…"}` to the workspace's own key.
pub fn sealed(hub_box_key: &str, name: &str, value: &Secret) -> Result<String, Trouble> {
    if value.is_empty() {
        return Err(refused(seal::EMPTY));
    }
    // Room for the worst case at once: a text that grows leaves copies of itself behind.
    let mut json = String::with_capacity(value.words().len() * 6 + name.len() + 8);
    json.push('{');
    quote(&mut json, name);
    json.push(':');
    quote(&mut json, value.words());
    json.push('}');
    seal::seal(hub_box_key, &json.into()).map_err(refused)
}

/// The secret itself, sealed.
pub fn plain(box_key: &str, value: &Secret) -> Result<String, Trouble> {
    seal::seal(box_key, value).map_err(refused)
}

fn refused(why: seal::Refused) -> Trouble {
    trouble("invalid", why.message, why.fix)
}

/// `value` without the space around it.
pub fn trimmed(value: &Secret) -> Secret {
    Secret::new(value.words().trim())
}

/// The Composio key as it was pasted, its quotes gone, or what is wrong with it.
pub fn google(typed: &Secret) -> Result<Secret, Trouble> {
    let key = typed.words().trim();
    let key = key.strip_prefix(['"', '\'']).unwrap_or(key);
    let key = key.strip_suffix(['"', '\'']).unwrap_or(key);
    if key.is_empty() || key.contains(|c: char| c.is_whitespace() || c == '\0') {
        return Err(trouble(
            "invalid",
            "That isn't an API key: it has spaces or line breaks in it.",
            "Copy the key again and paste only the key.",
        ));
    }
    Ok(Secret::new(key))
}

/// The private key file of an app on GitCafe or Origin, whole, or what was pasted in its place.
pub fn host(typed: &Secret) -> Result<Secret, Trouble> {
    let key = typed.words().trim();
    let kind = |line: Option<&str>, edge: &str| {
        let of = line?.trim().strip_prefix(edge)?.strip_suffix("PRIVATE KEY-----")?;
        let named = of.chars().all(|c| c.is_ascii_uppercase() || c == ' ');
        named.then_some(())
    };
    // One line of it alone, or its public half, isn't it.
    let whole = key.lines().count() > 1
        && kind(key.lines().next(), "-----BEGIN ").is_some()
        && kind(key.lines().last(), "-----END ").is_some();
    if whole && !key.contains('\0') {
        let mut file = String::with_capacity(key.len() + 1);
        file.push_str(key);
        file.push('\n');
        return Ok(file.into());
    }
    Err(trouble(
        "invalid",
        if key.contains("PUBLIC KEY") {
            "That is the public key."
        } else {
            "That isn't a private key file."
        },
        "Paste the whole private key file, from -----BEGIN to -----END.",
    ))
}

/// The person's own OAuth app, as `mcp_oauth_start` takes it. No secret: a public one, or the one the workspace has.
pub fn client(box_key: &str, id: &str, secret: &Secret) -> Result<String, Trouble> {
    let secret = trimmed(secret);
    let sealed = (!secret.is_empty()).then(|| plain(box_key, &secret));
    let it = Obj::new().str("clientId", id.trim());
    Ok(it.maybe(sealed.transpose()?, |o, s| o.str("sealedSecret", &s)).end())
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "L+V9o0fNYkMVKNqsX7spBzD/9oSvxM/C7ZCZX1jLO3Q=";

    #[test]
    fn a_key_goes_out_sealed_only() {
        let typed = Secret::new("  \"ak_made_up\"\n");
        let key = google(&typed).unwrap();
        assert_eq!(key.words(), "ak_made_up");
        let out = sealed(KEY, "key", &key).unwrap();
        assert!(!out.contains("ak_") && out.len() > 80);
        // Sealed anew each time, so two of the same key don't look alike.
        assert_ne!(out, sealed(KEY, "key", &key).unwrap());
        assert_eq!(format!("{key:?}"), "Secret(…)");
        assert!(sealed("nonsense", "key", &key).is_err());
        let own = client(KEY, " id ", &Secret::new(" made-up ")).unwrap();
        assert!(own.starts_with(r#"{"clientId":"id","sealedSecret":""#) && !own.contains("made-up"));
        assert_eq!(client(KEY, "id", &Secret::new(" ")).unwrap(), r#"{"clientId":"id"}"#);
    }

    #[test]
    fn what_is_no_key_is_said_before_it_is_sent() {
        for bad in ["", "two words", "a\nb"] {
            assert!(google(&Secret::new(bad)).is_err(), "{bad:?}");
        }
        let file = "-----BEGIN PRIVATE KEY-----\nbWFkZSB1cA==\n-----END PRIVATE KEY-----";
        assert_eq!(host(&Secret::new(&format!("\n{file}\n\n"))).unwrap().words(), format!("{file}\n"));
        assert!(host(&Secret::new(&file.replace("PRIVATE", "RSA PRIVATE"))).is_ok());
        let public = host(&Secret::new(&file.replace("PRIVATE", "PUBLIC"))).unwrap_err();
        assert_eq!(public.message, "That is the public key.");
        assert!(host(&Secret::new("-----BEGIN PRIVATE KEY-----")).is_err());
    }
}
