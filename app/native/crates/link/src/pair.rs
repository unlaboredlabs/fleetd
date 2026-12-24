//! Pairing with a self-hosted workspace, with the checks of today's app (app/desktop: src/main/pairing). Each call
//! here may wait for the network, so it runs on a thread of its own.
use std::fs::{self, File};
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::Duration;

use rustix::fs::OFlags;

use crate::address::{self, Origin, TYPE_ONE};
use crate::http;
use crate::json::{Json, Obj};
use crate::keys::Keys;
use crate::model::{Answers, AppPair, PairStart, Trouble};
use crate::net::NetError;
use crate::seal::Secret;
use crate::wire::{Time, Wire};

const LOCAL_HUB: &str = "http://127.0.0.1:4790";
const LOOK_WITHIN: Duration = Duration::from_secs(2);
const PAIR_WITHIN: Duration = Duration::from_secs(15);
const FILE_MOST: u64 = 4096;

const RUN_PAIR: &str = "Run `fleetd pair` on the workspace and type the code it prints.";
const CHECK_ADDRESS: &str =
    "Check the address is your fleetd workspace's, e.g. http://127.0.0.1:4790.";

pub fn trouble(code: &str, message: impl Into<String>, fix: &str) -> Trouble {
    Trouble {
        code: code.into(),
        message: message.into(),
        fix: (!fix.is_empty()).then(|| fix.into()),
    }
}

crate::wire! {
    Paired = "" { key "key": String, name "hubName": String }
    Refusal = "" { code "code": String, message "message": String, fix "fix": Option<String> }
    Health = "" { ok "ok": bool, version "version": String, protocol "protocol": u32 }
    Left = "" { hub "hub": String, code "code": String, expires "expiresAt": String }
}

/// A service's refusal in its own words.
pub fn refusal(body: &[u8]) -> Option<Trouble> {
    let r = Json::parse(body).and_then(Refusal::wire)?;
    (!r.message.is_empty()).then_some(Trouble {
        code: r.code,
        message: r.message,
        fix: r.fix,
    })
}

/// What the workspace calls this app's key: this computer, and that it is this app and not today's.
pub fn device_name() -> String {
    let host = rustix::system::uname();
    let host = host.nodename().to_string_lossy();
    match host.trim().trim_end_matches(".local") {
        "" => "fleetd native".into(),
        name => format!("{name} (fleetd native)"),
    }
}

/// Trades a pairing code for a key, at the address the person gave and nowhere else.
pub fn redeem(hub: &Origin, code: &str, device: &str) -> Result<(Secret, String), Trouble> {
    let body = Obj::new().str("code", code).str("deviceName", device).end();
    let (status, mut answer) =
        http::json(hub, "/pair", Some(&body), PAIR_WITHIN).map_err(|e| {
            let message = match e {
                NetError::TimedOut => format!("{hub} didn't answer within 15 s."),
                _ => format!("Can't reach {hub}."),
            };
            let fix = "Check the workspace is running (`fleetd doctor` on the workspace) and that this address is reachable from this computer.";
            trouble("", message, fix)
        })?;
    if (200..300).contains(&status) {
        let paired = Json::parse(&answer).and_then(Paired::wire);
        crate::seal::wipe(&mut answer);
        return match paired {
            Some(p) if !p.key.is_empty() => Ok((p.key.into(), p.name)),
            _ => Err(trouble(
                "",
                format!("{hub} answered, but not like a fleetd workspace."),
                CHECK_ADDRESS,
            )),
        };
    }
    Err(refusal(&answer).unwrap_or_else(|| match status {
        404 => trouble(
            "",
            format!("{hub} doesn't take pairing codes."),
            "If this is your workspace, update it (`fleetd update` on the workspace), or use a key instead.",
        ),
        _ => trouble(
            "",
            format!("{hub} answered HTTP {status} to pairing."),
            CHECK_ADDRESS,
        ),
    }))
}

pub fn address(typed: &str) -> Result<Origin, Trouble> {
    address::typed(typed).map_err(|why| {
        if why == TYPE_ONE {
            trouble("", format!("\"{}\" isn't an address.", typed.trim()), why)
        } else {
            trouble("", why, TYPE_ONE)
        }
    })
}

/// A code as typed, or a whole `fleetd://pair?hub=…&code=…` link, which names its address itself.
pub fn typed(address_typed: &str, code: &str) -> Result<(Origin, String), Trouble> {
    let link = code
        .trim()
        .split_once(":")
        .map(|(_, rest)| rest.trim_start_matches('/'))
        .and_then(|rest| rest.strip_prefix("pair?"));
    let (hub, code) = match link {
        Some(query) => (
            http::query(query, "hub").unwrap_or_default(),
            http::query(query, "code").unwrap_or_default(),
        ),
        None => (address_typed.to_owned(), code.to_owned()),
    };
    let hub = address(&hub)?;
    let code = address::pairing_code(&code).ok_or_else(|| {
        let shape =
            "A pairing code is letters and digits in two or more groups of four, like ABCD-2345.";
        trouble("", shape, RUN_PAIR)
    })?;
    Ok((hub, code))
}

/// Where `fleetd init` and `fleetd pair` on this computer leave a code (fleetd/src/cli/pair.ts).
fn left_at() -> Option<PathBuf> {
    let absolute = |name: &str| {
        let path = PathBuf::from(std::env::var_os(name)?);
        path.is_absolute().then_some(path)
    };
    let dir = absolute("FLEETD_HOME").or_else(|| {
        let home = absolute("HOME")?;
        let config = if cfg!(target_os = "macos") {
            home.join("Library/Application Support")
        } else {
            absolute("XDG_CONFIG_HOME").unwrap_or_else(|| home.join(".config"))
        };
        Some(config.join("fleetd"))
    })?;
    Some(dir.join("app-pair.json"))
}

/// The file's text, only when nobody else can have written or read it. `Ok(None)`: there is none.
fn read_left(path: &Path) -> Result<Option<String>, String> {
    // Never through a link, and never waiting for what isn't a file.
    let flags = OFlags::NOFOLLOW | OFlags::NONBLOCK;
    let file = File::options()
        .read(true)
        .custom_flags(flags.bits() as i32)
        .open(path);
    let mut file = match file {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) if e.raw_os_error() == Some(rustix::io::Errno::LOOP.raw_os_error()) => {
            return Err("it is a symlink.".into());
        }
        Err(e) => return Err(format!("it can't be opened ({}).", e.kind())),
    };
    let about = file
        .metadata()
        .map_err(|e| format!("it can't be opened ({}).", e.kind()))?;
    let why = if !about.is_file() {
        "it isn't a regular file."
    } else if about.uid() != rustix::process::getuid().as_raw() {
        "another user owns it."
    } else if about.mode() & 0o077 != 0 {
        "other users can read it; it must be private (0600)."
    } else if about.len() > FILE_MOST {
        "it is too large to be a pairing file."
    } else {
        let mut text = String::new();
        return match (&mut file).take(FILE_MOST).read_to_string(&mut text) {
            Ok(_) => Ok(Some(text)),
            Err(_) => Err("it isn't a pairing file.".into()),
        };
    };
    Err(why.into())
}

struct Found {
    hub: Origin,
    code: String,
    expired: bool,
}

fn found(path: &Path, now: i64) -> Result<Option<Found>, Trouble> {
    let ignored = |why: &str| {
        trouble(
            "",
            format!("Ignored {}: {why}", path.display()),
            "Type your workspace's address and a code from `fleetd pair` below.",
        )
    };
    let Some(text) = read_left(path).map_err(|why| ignored(&why))? else {
        return Ok(None);
    };
    let left = Json::parse_str(&text)
        .and_then(Left::wire)
        .filter(|l| !l.hub.is_empty() && !l.code.is_empty())
        .ok_or_else(|| ignored("it isn't a pairing file."))?;
    let hub = address::typed(&left.hub).ok().filter(address::private);
    let hub = hub.ok_or_else(|| {
        ignored(&format!(
            "its workspace ({}) isn't on this computer, a private network or a tailnet.",
            left.hub
        ))
    })?;
    Ok(Some(Found {
        hub,
        code: left.code,
        expired: Time::parse(&left.expires).is_none_or(|t| t.0 <= now),
    }))
}

/// Which fleetd workspace answers at `hub`, if one does.
fn probe(hub: &Origin) -> Option<Answers> {
    let (status, body) = http::json(hub, "/healthz", None, LOOK_WITHIN).ok()?;
    let health = Json::parse(&body).and_then(Health::wire)?;
    (status == 200 && health.ok).then(|| Answers {
        hub: hub.to_string(),
        version: health.version,
        protocol: health.protocol,
    })
}

/// What there is to pair with on this computer. The code found stays here: the screen learns only that there is one.
pub fn look(keys: &Keys) -> PairStart {
    let path = left_at();
    let found = path
        .as_deref()
        .map_or(Ok(None), |p| found(p, Time::now().0));
    let (found, problem) = match found {
        Ok(found) => (found, None),
        Err(why) => (None, Some(why)),
    };
    if let (Some(path), Some(Found { expired: true, .. })) = (&path, &found) {
        let _ = fs::remove_file(path);
    }
    let at = found.as_ref().map(|f| f.hub.clone());
    PairStart {
        app_pair: found.map(|f| AppPair {
            hub: f.hub.to_string(),
            expired: f.expired,
        }),
        problem,
        answers: at
            .or_else(|| address::typed(LOCAL_HUB).ok())
            .and_then(|hub| probe(&hub)),
        key_store: keys.store(),
    }
}

/// Asked before a code is spent: whether its key can be kept.
pub type Ready<'a> = &'a dyn Fn() -> Result<(), Trouble>;

/// Pairs with the code left on this computer, read again here: nothing outside names its code or its address.
pub fn auto(ready: Ready<'_>) -> Result<(Origin, Secret, String), Trouble> {
    let none = || {
        trouble(
            "",
            "No pairing code from `fleetd init` on this computer.",
            RUN_PAIR,
        )
    };
    let path = left_at().ok_or_else(none)?;
    let left = found(&path, Time::now().0)?.ok_or_else(none)?;
    if left.expired {
        let _ = fs::remove_file(&path);
        let message = "The code `fleetd init` left on this computer has expired.";
        return Err(trouble("", message, RUN_PAIR));
    }
    let (hub, code) = typed(&left.hub.to_string(), &left.code)?;
    ready()?;
    let paired = redeem(&hub, &code, &device_name());
    // The workspace has used the code up, or refused it: the file is spent either way.
    if match &paired {
        Ok(_) => true,
        Err(e) => e.code.starts_with("pair_code_"),
    } {
        let _ = fs::remove_file(&path);
    }
    paired.map(|(key, name)| (hub, key, name))
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::{PermissionsExt, symlink};

    use super::*;
    use crate::store::tests::Temp;

    #[test]
    fn a_left_code_is_trusted_only_from_this_person() {
        let temp = Temp::new("left");
        let path = temp.0.join("app-pair.json");
        let write = |hub: &str, mode: u32| {
            let json = format!(
                r#"{{"hub":"{hub}","code":"ABCD-2345","expiresAt":"2026-12-24T12:00:00Z"}}"#
            );
            fs::write(&path, json).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
        };
        let at = |t: &str| Time::parse(t).unwrap().0;
        let (before, after) = (at("2026-12-24T11:59:59Z"), at("2026-12-24T12:00:00Z"));
        let refused = |path: &Path, why: &str| {
            let e = found(path, before).err().unwrap().message;
            assert!(e.ends_with(why), "{e}");
        };

        assert!(found(&path, before).unwrap().is_none());
        write("http://127.0.0.1:4790", 0o600);
        let f = found(&path, before).unwrap().unwrap();
        assert_eq!(
            (f.hub.to_string().as_str(), f.expired),
            ("http://127.0.0.1:4790", false)
        );
        assert!(found(&path, after).unwrap().unwrap().expired);

        let link = temp.0.join("link");
        symlink(&path, &link).unwrap();
        refused(&link, "it is a symlink.");
        refused(&temp.0, "it isn't a regular file.");
        write("http://127.0.0.1:4790", 0o644);
        refused(&path, "it must be private (0600).");
        write("https://hub.example.com", 0o600);
        refused(
            &path,
            "isn't on this computer, a private network or a tailnet.",
        );
        fs::write(&path, vec![b' '; 5000]).unwrap();
        refused(&path, "it is too large to be a pairing file.");
        fs::write(&path, "[]").unwrap();
        refused(&path, "it isn't a pairing file.");
    }

    #[test]
    fn codes_and_links() {
        let (hub, code) = typed("devbox:4790", "abcd 2345").unwrap();
        assert_eq!(
            (hub.to_string().as_str(), code.as_str()),
            ("http://devbox:4790", "ABCD-2345")
        );
        let link = "fleetd://pair?hub=https%3A%2F%2Fteam.example.com&code=ABCD-2345";
        assert_eq!(
            typed("", link).unwrap().0.to_string(),
            "https://team.example.com"
        );
        assert_eq!(
            typed("", "ABCD-2345").unwrap_err().message,
            "Enter your workspace's address."
        );
        assert!(
            typed("devbox", "ABCD")
                .unwrap_err()
                .message
                .contains("ABCD-2345")
        );
    }
}
