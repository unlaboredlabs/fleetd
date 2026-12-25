//! Move to the cloud's own part of the account: the workspaces it has here, each read with this computer's key there,
//! the key handed to the hub that moves, and a new workspace made for it (app/desktop: src/main/cloud/destinations.ts).
//! Everything here waits for the network and the keyring.
use super::*;

const MADE: &str = "/accounts/v1/workspaces";
const TEAM: &str = "/accounts/v1/team";
/// Whether it takes a move now; asking opens nothing.
const CHECK: &str = "/transfer/v1/imports/check";
/// Making a workspace takes the cloud a while.
const MAKE_WITHIN: Duration = Duration::from_secs(60);

/// Whether a workspace can be moved into.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Takes {
    #[default]
    Yes,
    HasData,
    Busy,
    NotOwner,
    SignedOut,
    Offline,
}

/// One of the account's workspaces.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Target {
    /// Its id among the app's workspaces.
    pub id: String,
    /// The address it is asked at.
    pub hub: String,
    pub name: String,
    /// The same as a person reads it.
    pub address: String,
    pub bots: Option<u64>,
    pub people: Option<u64>,
    pub used: Option<Time>,
    pub joined: Option<Time>,
    pub made: bool,
    pub takes: Takes,
}

crate::wire! {
    Info = "AccountsTeamInfoOutput" {
        name "name": String,
        address "address": Option<String>,
        bots "bots": Option<u64>,
        people "people": Option<u64>,
        used "usedMs": Option<f64>,
        joined "joinedMs": Option<f64>,
        made "made": bool,
    }
    Checked = "" { empty "empty": bool, why "why": Option<String> }
}

/// What a workspace says to one request, and how it refused.
type Said = Result<Vec<u8>, Option<u16>>;

fn said(origin: &Origin, key: &Secret, path: &str) -> Said {
    match http::signed(origin, Some(key), path, None, CALL_WITHIN) {
        Ok((status, body)) if (200..300).contains(&status) => Ok(body),
        Ok((status, _)) => Err(Some(status)),
        Err(_) => Err(None),
    }
}

/// Every workspace of the account, those that take a move first, then as the picker after a sign-in has them.
pub fn targets(home: &Path) -> Vec<Target> {
    let book = Book::read(home);
    let keys = Keys::new(home, Arc::new(|_| {}));
    let all = book.all.iter().filter(|e| e.cloud);
    let all: Vec<_> = all
        .filter_map(|e| Some((e, e.origin()?, keys.get(&e.id).ok().flatten())))
        .collect();
    let mut all: Vec<Target> = std::thread::scope(|scope| {
        let asked: Vec<_> = all
            .iter()
            .map(|(e, origin, key)| scope.spawn(move || target(e, origin, key.as_ref())))
            .collect();
        let got = asked.into_iter().filter_map(|t| t.join().ok());
        got.collect()
    });
    all.sort_by_key(place);
    all
}

/// The most recently used first; then one with bots before one without, then the longest joined.
fn place(t: &Target) -> impl Ord + use<> {
    let rank = match t.takes {
        Takes::Yes => 0,
        Takes::SignedOut => 2,
        _ => 1,
    };
    let used = std::cmp::Reverse(t.used.map(|t| t.0));
    let joined = t.joined.map_or(i64::MAX, |t| t.0);
    (rank, used, t.bots.unwrap_or(0) == 0, joined, t.name.clone())
}

fn target(entry: &Entry, origin: &Origin, key: Option<&Secret>) -> Target {
    let mut out = Target {
        id: entry.id.clone(),
        hub: entry.hub.clone(),
        name: entry.name.clone(),
        address: origin.to_string().replace("https://", ""),
        takes: Takes::SignedOut,
        ..Target::default()
    };
    let Some(key) = key else { return out };
    let (info, check) = std::thread::scope(|scope| {
        let info = scope.spawn(|| said(origin, key, TEAM));
        (info.join().unwrap_or(Err(None)), said(origin, key, CHECK))
    });
    let (info, no) = match info {
        Ok(body) => (Json::parse(&body).and_then(Info::wire), None),
        Err(status) => (None, status),
    };
    if let Some(it) = info.filter(|it| sized(it.name.trim(), 1, 200)) {
        out.name = it.name;
        out.address = it
            .address
            .filter(|a| sized(a, 1, 253))
            .unwrap_or(out.address);
        (out.bots, out.people, out.made) = (it.bots, it.people, it.made);
        let at = |ms: f64| (ms >= 0.0).then_some(Time(ms as i64));
        (out.used, out.joined) = (it.used.and_then(at), it.joined.and_then(at));
    }
    out.takes = takes(check, no, out.bots);
    out
}

fn takes(check: Said, info: Option<u16>, bots: Option<u64>) -> Takes {
    let status = match check {
        Ok(body) => match Json::parse(&body).and_then(Checked::wire) {
            Some(it) if it.empty => return Takes::Yes,
            Some(it) => {
                return match it.why.as_deref() {
                    Some("busy") => Takes::Busy,
                    Some("forbidden") => Takes::NotOwner,
                    _ => Takes::HasData,
                };
            }
            None => Some(200),
        },
        Err(status) => status,
    };
    match status {
        _ if status == Some(401) || info == Some(401) => Takes::SignedOut,
        Some(403) => Takes::NotOwner,
        None => Takes::Offline,
        // A cloud without the check: what it has says, and the hub's own look before it packs has the last word.
        _ if bots == Some(0) => Takes::Yes,
        _ => Takes::HasData,
    }
}

/// What `hub_move_start` takes: the workspace of the account at `to`, with this computer's key there. It goes to the
/// person's own hub, over its own connection, and nowhere else.
pub fn handing(home: &Path, to: &str) -> Result<Secret, Trouble> {
    let (origin, key, name) = keyed(Config::built().as_ref(), home, to)?;
    let body = Obj::new()
        .str("key", key.words())
        .str("team", &name)
        .str("url", &origin.to_string());
    Ok(body.end().into())
}

/// A new workspace, asked for once at `from`, one of the account's: its key is kept as after a sign-in.
pub(crate) fn make(
    config: &Config,
    home: &Path,
    from: &str,
    name: &str,
    book: &Book,
    keys: &Keys,
) -> Result<Joined, Trouble> {
    let (origin, key, at) = keyed(Some(config), home, from)?;
    let body = Obj::new().str("name", name).end();
    let answer = team_at(&origin, &key, &at, MADE, Some(&body), MAKE_WITHIN).map_err(|why| {
        if why.code != "offline" {
            return why;
        }
        // It may be made all the same: asked again, there could be two.
        let message =
            format!("{at} didn't answer, so it isn't known whether the workspace was made.");
        trouble(
            "offline",
            message,
            "Look for it here in a minute before you make another.",
        )
    })?;
    let team = Json::parse(&answer)
        .and_then(Accepted::wire)
        .map(|a| a.team);
    let team = team.filter(Team::good).ok_or_else(unreadable)?;
    pair_team(config, &team, book, keys).1
}

#[cfg(test)]
#[path = "moving_tests.rs"]
pub(crate) mod tests;
