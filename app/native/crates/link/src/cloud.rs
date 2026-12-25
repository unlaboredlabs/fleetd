//! Sign in to fleetd cloud as today's app does it (app/desktop: src/main/cloud/account.ts): fleetd's own page in the
//! system's browser with PKCE, back to a port of this computer, then the accounts service names the person's teams,
//! each with a one-time pairing code that is traded at the team's own address. Nothing is connected before the person
//! has said yes to each invitation, and no token of the sign-in's is ever kept: only its session id, to end it.
//!
//! Everything here waits for a person or the network, so it runs on threads of its own.
use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::os::fd::AsFd;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::address::{self, Origin};
use crate::b64;
use crate::book::{Book, Entry, label};
use crate::http::{escape, query};
use crate::json::{Json, Obj};
use crate::keys::Keys;
use crate::leave::{TRY_FOR, tries};
use crate::model::{AccountTakes, Invitation, KeyStore, Taken, Trouble};
use crate::net::{NetError, Wait, Waker};
use crate::pair::{self, trouble};
use crate::seal::Secret;
use crate::wire::{Time, Wire};
use crate::{http, space::random_id};

mod moving;

pub(crate) use self::moving::make;
#[cfg(test)]
pub(crate) use self::moving::tests::stand_in;
pub use self::moving::{Takes, Target, handing, targets};

/// How long the browser has to come back.
const WAIT: Duration = Duration::from_secs(600);
const CALL_WITHIN: Duration = Duration::from_secs(20);
const ACCOUNT: &str = "/accounts/v1/account";
const ACCOUNT_DELETE: &str = "/accounts/v1/account/delete";
const BACK: &str = "/signin/callback";
/// Browsers open a few connections ahead of need.
const CONNECTIONS: usize = 16;

/// Set when the app is built, never read when it runs. A build without them has no sign-in to fleetd cloud.
const ACCOUNTS: Option<&str> = option_env!("FLEETD_NATIVE_ACCOUNTS_URL");
const CLIENT: Option<&str> = option_env!("FLEETD_NATIVE_WORKOS_CLIENT_ID");

#[derive(Clone)]
pub struct Config {
    accounts: Origin,
    client: String,
    /// A test build at a stand-in: http on 127.0.0.1 counts.
    local: bool,
}

impl Config {
    pub fn built() -> Option<Self> {
        // A development build alone looks for a stand-in (app/native/qa/accounts.ts).
        #[cfg(debug_assertions)]
        if let Ok(at) = std::env::var("FLEETD_NATIVE_ACCOUNTS") {
            return Self::new(&at, "client_stand_in", true);
        }
        Self::new(ACCOUNTS?, CLIENT?, false)
    }

    pub(crate) fn new(accounts: &str, client: &str, local: bool) -> Option<Self> {
        let named = |c: u8| c.is_ascii_alphanumeric() || b"-_".contains(&c);
        let good = (1..=100).contains(&client.len()) && client.bytes().all(named);
        Some(Config {
            accounts: address::service(accounts, local).filter(|_| good)?,
            client: client.into(),
            local,
        })
    }

    fn post(&self, path: &str, body: &str, within: Duration) -> Result<(u16, Vec<u8>), NetError> {
        http::json(&self.accounts, path, Some(body), within)
    }

    /// Its answer's body, or why there is none.
    fn ask(&self, path: &str, body: &str) -> Result<Vec<u8>, Trouble> {
        let (status, body) = self.post(path, body, CALL_WITHIN).map_err(|_| {
            let fix = "Check your connection, then sign in again.";
            trouble("offline", "This computer can't reach fleetd.", fix)
        })?;
        if (200..300).contains(&status) {
            return Ok(body);
        }
        Err(pair::refusal(&body).unwrap_or_else(|| {
            let message = format!("fleetd's sign-in answered HTTP {status}.");
            trouble("", message, "Try again in a moment.")
        }))
    }

    /// Ends a session of the account, a few tries.
    pub fn end(&self, session: &Secret) {
        let body = Obj::new().str("sessionId", session.words()).end();
        tries(|| {
            self.post("/v1/app/sign-out", &body, TRY_FOR)
                .is_ok_and(|(status, _)| status < 500)
        });
    }
}

/// One request to the workspace at `address` with this device's key, for what fleetd cloud keeps beside the hub: its
/// billing, how people sign in, the invites by email. The answer's body, or the workspace's own words for why not.
/// Only for a workspace of fleetd cloud (`on_cloud`): a hub of one's own is never asked. Waits for the network and the
/// keyring.
pub fn team(
    home: &Path,
    address: &str,
    path: &str,
    body: Option<&str>,
) -> Result<Vec<u8>, Trouble> {
    team_by(Config::built().as_ref(), home, address, path, body)
}

/// Whether it came with the account, whose sign-in checked its address, or was paired by a code, a link or a device key
/// at an address that is a cloud team's.
fn on_cloud(entry: &Entry, config: Option<&Config>) -> bool {
    let teams = |c: &Config| address::team(&entry.hub, &c.accounts, c.local).is_some();
    entry.cloud || config.is_some_and(teams)
}

fn team_by(
    config: Option<&Config>,
    home: &Path,
    address: &str,
    path: &str,
    body: Option<&str>,
) -> Result<Vec<u8>, Trouble> {
    let (origin, key, name) = keyed(config, home, address)?;
    team_at(&origin, &key, &name, path, body, CALL_WITHIN)
}

/// The workspace of fleetd cloud at `address`: where it is, this device's key there, and its name.
fn keyed(
    config: Option<&Config>,
    home: &Path,
    address: &str,
) -> Result<(Origin, Secret, String), Trouble> {
    let book = Book::read(home);
    let entry = book.at(address).filter(|e| on_cloud(e, config));
    let to = entry.and_then(|e| Some((e, e.origin()?)));
    let Some((entry, origin)) = to else {
        let message = "This workspace isn't on fleetd cloud.";
        return Err(trouble("unsupported", message, ""));
    };
    let key = Keys::new(home, Arc::new(|_| {})).get(&entry.id);
    let key = key.map_err(|why| trouble("keyring", why, "Unlock your keyring and try again."))?;
    let Some(key) = key else {
        let message = format!("This computer has no key for {}.", entry.name);
        return Err(trouble("unauthorized", message, "Sign in again."));
    };
    Ok((origin, key, entry.name.clone()))
}

fn team_at(
    origin: &Origin,
    key: &Secret,
    name: &str,
    path: &str,
    body: Option<&str>,
    within: Duration,
) -> Result<Vec<u8>, Trouble> {
    let got = http::signed(origin, Some(key), path, body, within);
    let (status, body) = got.map_err(|_| {
        let message = format!("Can't reach {name}.");
        let fix = "Check your connection, then try again.";
        trouble("offline", message, fix)
    })?;
    if (200..300).contains(&status) {
        return Ok(body);
    }
    let mut why = pair::refusal(&body).unwrap_or_else(|| {
        let message = format!("{name} answered {status}.");
        trouble("", message, "Try again in a minute.")
    });
    // The page tells some refusals apart, so one with no code of its own goes by its status. So do "no App yet" and
    // "your own GitHub first", whatever code comes with them.
    let known = matches!(
        (path, status),
        ("/github/v1/repos", 404) | ("/github/v1/install", 409)
    );
    if known || why.code.is_empty() {
        why.code = status.to_string();
    }
    Err(why)
}

/// Reads what deleting the account would take, asked at `address`, any workspace of it: the key says whose.
pub fn takes(home: &Path, address: &str) -> Result<AccountTakes, Trouble> {
    let body = team(home, address, ACCOUNT, None)?;
    takes_of(&body).ok_or_else(|| {
        let message = "fleetd answered in a way this app doesn't read.";
        trouble("", message, "Update the app, then try again.")
    })
}

/// Nothing is deleted on half an answer: a list or a workspace that can't be read is none.
fn takes_of(body: &[u8]) -> Option<AccountTakes> {
    let json = Json::parse(body)?;
    let sent = |list: &str| Some(json.get(list)?.items()?.count());
    let it = Preview::wire(json)?;
    let whole = sent("deletes")? == it.deletes.len()
        && sent("leaves")? == it.leaves.len()
        && sent("blocked")? == it.blocked.len();
    let one = |w: Going| Taken {
        name: w.name,
        plan: w.plan,
        credits: w.credits.unwrap_or(0).max(0),
        refundable: w.refundable,
        paid: w.paid,
    };
    whole.then(|| AccountTakes {
        deletes: it.deletes.into_iter().map(one).collect(),
        leaves: it.leaves,
        blocked: it.blocked,
    })
}

/// Deletes the account, for good; answered, every key of it has ended already.
pub fn delete(home: &Path, address: &str, email: &str) -> Result<(), Trouble> {
    let body = Obj::new().str("email", email.trim()).end();
    team(home, address, ACCOUNT_DELETE, Some(&body)).map(drop)
}

// ---- What the service answers ----

crate::wire! {
    Team = "AccountsTeam" {
        id "id": String,
        name "name": String,
        url "url": String,
        code "pairingCode": String,
    }
    Invited = "AccountsInvitation" {
        name "name": String,
        by "invitedBy": String,
        role "role": String,
        accept "accept": String,
    }
    SignedIn = "AccountsSignInOutput" {
        email "email": String,
        session "sessionId": String,
        teams "teams": Vec<Team>,
        invitations "invitations": Vec<Invited>,
        make "make": Option<String>,
        picked "picked": Option<String>,
    }
    Accepted = "AccountsAcceptOutput" { team "team": Team }
    Going = "" {
        name "name": String,
        plan "plan": Option<String>,
        credits "creditsCents": Option<i64>,
        refundable "refundable": bool,
        paid "paid": Option<bool>,
    }
    Preview = "" { deletes "deletes": Vec<Going>, leaves "leaves": Vec<String>, blocked "blocked": Vec<String> }
}

fn sized(text: &str, least: usize, most: usize) -> bool {
    (least..=most).contains(&text.encode_utf16().count())
}

fn token(text: &str) -> bool {
    (16..=200).contains(&text.len())
        && text
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
}

impl Team {
    fn good(&self) -> bool {
        let code = &self.code;
        sized(&self.id, 1, 64)
            && sized(&self.name, 1, 63)
            && sized(&self.url, 1, 253)
            && address::pairing_code(code).is_some()
            && code
                .bytes()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'-')
    }
}

impl SignedIn {
    /// The answer, checked as today's app checks it: one bad invitation is left out, one bad team is no answer.
    fn read(body: &[u8]) -> Option<Self> {
        let json = Json::parse(body)?;
        let sent = json.get("teams")?.items()?.count();
        let mut s = SignedIn::wire(json)?;
        let good = sized(&s.email, 3, 320)
            && sized(&s.session, 1, 200)
            && sent <= 50
            && s.teams.len() == sent
            && s.teams.iter().all(Team::good)
            && s.invitations.len() <= 50;
        s.invitations.retain(|i| {
            sized(&i.name, 1, 63)
                && sized(&i.by, 3, 320)
                && sized(&i.role, 1, 32)
                && token(&i.accept)
        });
        s.make = s.make.filter(|m| token(m));
        good.then_some(s)
    }

    pub fn invitations(&self) -> Vec<Invitation> {
        let one = |i: &Invited| Invitation {
            name: label(&i.name).unwrap_or_else(|| "fleetd".into()),
            invited_by: Some(i.by.clone()),
            role: i.role.clone(),
        };
        self.invitations.iter().map(one).collect()
    }
}

fn unreadable() -> Trouble {
    trouble(
        "",
        "fleetd's sign-in answered in a way this app doesn't understand.",
        "Update the app, then sign in again.",
    )
}

// ---- The browser and back ----

/// Shows a page in the system's browser.
pub fn browse(url: &str) {
    if cfg!(test) {
        return;
    }
    let opener = if cfg!(target_os = "macos") {
        "/usr/bin/open"
    } else {
        "xdg-open"
    };
    let child = std::process::Command::new(opener)
        .arg(url)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
    if let Ok(mut child) = child {
        let _ = std::thread::Builder::new()
            .name("browser".into())
            .spawn(move || child.wait());
    }
}

/// Ends a sign-in that waits for the browser.
#[derive(Clone)]
pub struct Cancel {
    over: Arc<AtomicBool>,
    waker: Waker,
}

impl Cancel {
    pub fn new(wait: &Wait) -> Self {
        Cancel {
            over: Arc::default(),
            waker: wait.waker(),
        }
    }
    pub fn cancel(&self) {
        self.over.store(true, Ordering::SeqCst);
        self.waker.wake();
    }
    pub fn is(&self) -> bool {
        self.over.load(Ordering::SeqCst)
    }
}

struct Back {
    /// `None`: the browser came back without a code.
    code: Option<String>,
    page: TcpStream,
}

#[derive(Clone)]
struct Door {
    /// `127.0.0.1:<port>`: a request that names any other host was sent here by a page playing a name of its own.
    host: String,
    state: String,
    back: Arc<Mutex<(bool, Option<Back>)>>,
    waker: Waker,
}

const NOT_HERE: (&str, &str) = (
    "Nothing here",
    "This address is fleetd's, for the sign-in's answer only.",
);

/// A page of fleetd's own in the browser, with a few words on it.
pub(crate) fn landing((title, line): (&str, &str)) -> String {
    let words = include_str!("landing.html").replace("{title}", &html(title));
    words.replace("{line}", &html(line))
}

pub(crate) fn page(to: &mut TcpStream, status: &str, words: (&str, &str)) {
    let html = landing(words);
    let _ = write!(
        to,
        "HTTP/1.1 {status}\r\ncontent-type: text/html; charset=utf-8\r\ncache-control: no-store\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{html}",
        html.len()
    );
    // Closed with bytes unread, the browser may see a reset in place of the page.
    let _ = to.shutdown(std::net::Shutdown::Write);
    let _ = to.set_read_timeout(Some(Duration::from_millis(200)));
    let _ = to.read(&mut [0; 1024]);
}

pub(crate) fn html(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            '&' | '<' | '>' | '"' | '\'' => format!("&#{};", c as u32),
            c => c.into(),
        })
        .collect()
}

impl Door {
    fn serve(self, mut from: TcpStream) {
        let _ = from.set_read_timeout(Some(Duration::from_secs(10)));
        let _ = from.set_write_timeout(Some(Duration::from_secs(5)));
        let mut head = Vec::new();
        let mut piece = [0; 2048];
        while !head.windows(4).any(|w| w == b"\r\n\r\n") {
            match from.read(&mut piece) {
                Ok(n) if n > 0 && head.len() < 16 * 1024 => head.extend(&piece[..n]),
                _ => return,
            }
        }
        let head = String::from_utf8_lossy(&head);
        let mut lines = head.split("\r\n");
        let mut first = lines.next().unwrap_or_default().split(' ');
        let (method, at) = (first.next(), first.next().unwrap_or_default());
        let host = lines
            .take_while(|l| !l.is_empty())
            .filter_map(|l| l.split_once(':'))
            .find(|(name, _)| name.eq_ignore_ascii_case("host"));
        if host.is_none_or(|(_, h)| h.trim() != self.host) {
            return page(&mut from, "400 Bad Request", NOT_HERE);
        }
        let (path, asked) = at.split_once('?').unwrap_or((at, ""));
        let mut back = self.back.lock().unwrap_or_else(|e| e.into_inner());
        if method != Some("GET") || path != BACK || back.0 {
            drop(back);
            return page(&mut from, "404 Not Found", NOT_HERE);
        }
        if query(asked, "state").as_deref() != Some(&*self.state) {
            drop(back);
            let words = (
                "This isn't fleetd's sign-in",
                "Go back to fleetd and sign in again.",
            );
            return page(&mut from, "400 Bad Request", words);
        }
        let code = query(asked, "code").filter(|c| !c.is_empty());
        *back = (true, Some(Back { code, page: from }));
        drop(back);
        self.waker.wake();
    }
}

/// `None` when the system has no random numbers to give: then there is no sign-in either.
pub(crate) fn random<const N: usize>() -> Option<String> {
    use ring::rand::SecureRandom;
    let mut bytes = [0u8; N];
    ring::rand::SystemRandom::new().fill(&mut bytes).ok()?;
    Some(b64::url(&bytes))
}

/// PKCE's challenge to a verifier (RFC 7636, S256).
pub(crate) fn challenge(verifier: &str) -> String {
    b64::url(ring::digest::digest(&ring::digest::SHA256, verifier.as_bytes()).as_ref())
}

fn no_listener<E>(_: E) -> Option<Trouble> {
    Some(trouble(
        "",
        "fleetd couldn't listen on this computer for the sign-in's answer.",
        "Try again; a firewall that blocks 127.0.0.1 stops it.",
    ))
}

/// One sign-in, up to the service's answer. `waiting` hears the page's address once the way back is open. The error is
/// `None` when it was cancelled.
pub fn sign_in(
    config: &Config,
    wait: &Wait,
    cancel: &Cancel,
    waiting: impl FnOnce(String),
) -> Result<SignedIn, Option<Trouble>> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(no_listener)?;
    listener.set_nonblocking(true).map_err(no_listener)?;
    let port = listener.local_addr().map_err(no_listener)?.port();
    let no_random = || {
        Some(trouble(
            "",
            "This computer gave no random numbers to sign in with.",
            "Try again.",
        ))
    };
    let verifier = random::<32>().ok_or_else(no_random)?;
    let door = Door {
        host: format!("127.0.0.1:{port}"),
        state: random::<16>().ok_or_else(no_random)?,
        back: Arc::default(),
        waker: wait.waker(),
    };
    let redirect = format!("http://{}{BACK}", door.host);
    waiting(format!(
        "{}/sign-in?client_id={}&redirect_uri={}&response_type=code&state={}&code_challenge={}&code_challenge_method=S256",
        config.accounts,
        config.client,
        escape(&redirect),
        door.state,
        challenge(&verifier),
    ));

    let until = Instant::now() + WAIT;
    let mut taken = 0;
    let mut back = loop {
        if cancel.is() {
            return Err(None);
        }
        let came = |door: &Door| door.back.lock().unwrap_or_else(|e| e.into_inner()).1.take();
        if let Some(back) = came(&door) {
            break back;
        }
        if Instant::now() >= until {
            let message = "The sign-in page wasn't finished, so it ran out after 10 minutes.";
            return Err(Some(trouble("timeout", message, "")));
        }
        loop {
            let stream = match listener.accept() {
                Ok((stream, _)) => stream,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                // Out of files, say: not a reason to spin.
                Err(_) => {
                    std::thread::sleep(Duration::from_millis(100));
                    break;
                }
            };
            // A stray program that keeps knocking only slows itself down.
            taken += 1;
            if taken > CONNECTIONS {
                std::thread::sleep(Duration::from_millis(100));
            }
            let _ = stream.set_nonblocking(false);
            let door = door.clone();
            let _ = std::thread::Builder::new()
                .name("sign-in".into())
                .spawn(move || door.serve(stream));
        }
        wait.on(Some((listener.as_fd(), false)), Some(until), || {
            cancel.is() || door.back.lock().is_ok_and(|b| b.1.is_some())
        });
    };
    drop(listener);

    let not = "Not signed in";
    let Some(code) = &back.code else {
        page(
            &mut back.page,
            "200 OK",
            (not, "You can close this tab and go back to fleetd."),
        );
        return Err(Some(trouble(
            "refused",
            "The browser came back without signing you in.",
            "Nothing was changed. Sign in again.",
        )));
    };
    let body = Obj::new()
        .str("code", code)
        .str("codeVerifier", &verifier)
        .str("redirectUri", &redirect)
        .str("deviceName", &pair::device_name())
        .end();
    let answer = config
        .ask("/v1/app/sign-in", &body)
        .and_then(|body| SignedIn::read(&body).ok_or_else(unreadable));
    match &answer {
        Ok(_) => page(
            &mut back.page,
            "200 OK",
            (
                "You're signed in",
                "fleetd carries on in its window. You can close this tab.",
            ),
        ),
        Err(why) => page(
            &mut back.page,
            "200 OK",
            (
                not,
                &format!("{} Go back to fleetd to try again.", why.message),
            ),
        ),
    }
    let answer = answer.map_err(Some)?;
    if cancel.is() {
        end_behind(config, answer.session.into());
        return Err(None);
    }
    if answer.teams.is_empty() && answer.invitations.is_empty() && answer.make.is_none() {
        end_behind(config, answer.session.into());
        return Err(Some(none_connected()));
    }
    Ok(answer)
}

fn none_connected() -> Trouble {
    trouble("", "No workspace of this account could be connected.", "")
}

/// Ends a session without anyone waiting for it.
pub fn end_behind(config: &Config, session: Secret) {
    let config = config.clone();
    let _ = std::thread::Builder::new()
        .name("sign-out".into())
        .spawn(move || config.end(&session));
}

// ---- Its workspaces ----

/// A workspace whose key is now kept, and the one it had before.
pub struct Joined {
    pub entry: Entry,
    pub key: Secret,
    pub store: KeyStore,
    pub old: Option<Secret>,
}

pub struct Account {
    pub email: String,
    pub session: Secret,
    /// Each team, with what kept it from being added.
    pub teams: Vec<(String, Result<Joined, Trouble>)>,
    /// The hub the account opens first.
    pub picked: Option<String>,
}

/// Pairs with each team of the answer, and with each invitation of `join` once the service has joined it.
pub fn finish(
    config: &Config,
    answer: SignedIn,
    mut join: Vec<usize>,
    make: bool,
    book: &Book,
    keys: &Keys,
) -> Result<Account, Trouble> {
    let mut teams = Vec::new();
    let mut picked = None;
    for team in &answer.teams {
        let one = pair_team(config, team, book, keys);
        if answer.picked.as_deref() == Some(&team.id)
            && let (_, Ok(joined)) = &one
        {
            picked = Some(joined.entry.hub.clone());
        }
        teams.push(one);
    }
    let mut more = |path: &str, body: String, name: String| {
        let got = config.ask(path, &body).and_then(|body| {
            let team = Json::parse(&body).and_then(Accepted::wire).map(|a| a.team);
            team.filter(Team::good).ok_or_else(unreadable)
        });
        teams.push(match got {
            Ok(team) => pair_team(config, &team, book, keys),
            Err(why) => (name, Err(why)),
        });
    };
    if make && let Some(make) = &answer.make {
        let body = Obj::new().str("make", make).end();
        more("/v1/app/team", body, "Your workspace".into());
    }
    join.sort_unstable();
    join.dedup();
    for invited in join.into_iter().filter_map(|at| answer.invitations.get(at)) {
        let body = Obj::new().str("accept", &invited.accept).end();
        let name = label(&invited.name).unwrap_or_else(|| "fleetd".into());
        more("/v1/app/accept", body, name);
    }
    if !teams.iter().any(|(_, t)| t.is_ok()) {
        end_behind(config, answer.session.into());
        return Err(match teams.into_iter().next() {
            Some((_, Err(why))) => why,
            _ => trouble(
                "none_joined",
                "You didn't join a workspace, so you aren't signed in.",
                "Sign in again when you want to join it.",
            ),
        });
    }
    Ok(Account {
        email: answer.email,
        session: answer.session.into(),
        teams,
        picked,
    })
}

fn pair_team(
    config: &Config,
    team: &Team,
    book: &Book,
    keys: &Keys,
) -> (String, Result<Joined, Trouble>) {
    let name = label(&team.name).unwrap_or_else(|| "fleetd".into());
    let again = "Sign in again.";
    let joined = || {
        let hub = address::team(&team.url, &config.accounts, config.local).ok_or_else(|| {
            let message = format!("{name}'s address isn't one this app connects to.");
            trouble("", message, "Update the app, then sign in again.")
        })?;
        let (key, _) = pair::redeem(&hub, &team.code, &pair::device_name()).map_err(|e| {
            // Its words are for a workspace of one's own; a team's code comes from signing in.
            if e.code.is_empty() {
                let fix = "Check your connection, then sign in again.";
                trouble("offline", format!("Can't reach {name}."), fix)
            } else {
                let message = format!("{name} refused this app's code: {}", e.message);
                trouble(&e.code, message, "Sign in again for a new code.")
            }
        })?;
        let kept = keep(book, keys, &hub, &name, key, true);
        kept.map_err(|why| {
            let message = format!("Got a key for {name}, but it couldn't be kept: {why}");
            trouble("", message, again)
        })
    };
    let joined = joined();
    (name, joined)
}

/// Keeps a new key: in the place of the one there was for that address, or as a workspace more.
pub fn keep(
    book: &Book,
    keys: &Keys,
    hub: &Origin,
    name: &str,
    key: Secret,
    cloud: bool,
) -> Result<Joined, String> {
    let hub = hub.to_string();
    let was = book.at(&hub);
    // One of the person's own keeps the name they gave it; the cloud's is called what the cloud says.
    let theirs = was.filter(|e| !cloud && !e.cloud).map(|e| &*e.name);
    let entry = Entry {
        id: was.map_or_else(random_id, |e| e.id.clone()),
        name: theirs.unwrap_or(name).into(),
        hub,
        cloud: cloud || was.is_some_and(|e| e.cloud),
        color: was.and_then(|e| e.color.clone()),
    };
    let old = match was {
        Some(e) => keys.get(&e.id).ok().flatten(),
        None => None,
    };
    let store = keys.set(&entry.id, &format!("fleetd native: {}", entry.name), &key)?;
    Ok(Joined {
        entry,
        key,
        store,
        old,
    })
}

#[cfg(test)]
pub(crate) fn arrives(body: &str) -> SignedIn {
    SignedIn::read(body.as_bytes()).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::tests::served;
    use crate::store::tests::Temp;

    #[test]
    fn a_request_to_the_team_carries_the_key_and_a_refusal_its_words() {
        let ok = b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}".to_vec();
        let refusal = r#"{"code":"forbidden","message":"Owners only.","fix":"Ask one."}"#;
        let no = format!("HTTP/1.1 403 No\r\nconnection: close\r\n\r\n{refusal}").into_bytes();
        let odd = b"HTTP/1.1 502 Bad\r\nconnection: close\r\n\r\n".to_vec();
        let (at, asked) = served(vec![ok, no, odd]);
        let origin = address::service(&at, true).unwrap();
        let key = Secret::new("made-up");
        let ask = |path| team_at(&origin, &key, "Storefront", path, None, CALL_WITHIN);
        assert_eq!(ask("/billing/v1").unwrap(), b"{}");
        let why = ask("/a").unwrap_err();
        assert_eq!((&*why.code, &*why.message), ("forbidden", "Owners only."));
        let why = ask("/b").unwrap_err();
        assert_eq!(
            (&*why.code, &*why.message),
            ("502", "Storefront answered 502.")
        );
        let asked = asked.join().unwrap();
        assert!(asked[0].starts_with("GET /billing/v1 HTTP/1.1\r\n"));
        assert!(asked[0].contains("\r\nauthorization: Bearer made-up\r\n"));
    }

    #[test]
    fn what_github_waits_for_is_told_by_the_status() {
        let no = |status: &str, code: &str| {
            let body = format!(r#"{{"code":"{code}","message":"No."}}"#);
            format!("HTTP/1.1 {status} No\r\nconnection: close\r\n\r\n{body}").into_bytes()
        };
        let (at, _) = served(vec![
            no("404", "not_found"),
            no("409", "failed"),
            no("404", "not_found"),
        ]);
        let origin = address::service(&at, true).unwrap();
        let key = Secret::new("made-up");
        let code = |path, body| {
            let got = team_at(&origin, &key, "Storefront", path, body, CALL_WITHIN);
            got.unwrap_err().code
        };
        assert_eq!(code("/github/v1/repos", None), "404");
        assert_eq!(code("/github/v1/install", Some("{}")), "409");
        assert_eq!(code("/billing/v1", None), "not_found");
    }

    #[test]
    fn half_an_answer_on_what_a_delete_takes_is_none() {
        let read = |json: &str| takes_of(json.as_bytes());
        let one = r#"{"name":"Shop","plan":"team","creditsCents":496,"refundable":true}"#;
        let whole = format!(r#"{{"email":"a","deletes":[{one}],"leaves":["Docs"],"blocked":[]}}"#);
        let it = read(&whole).unwrap();
        assert_eq!((it.deletes[0].credits, it.deletes[0].paid), (496, None));
        assert_eq!(it.leaves, ["Docs"]);
        assert_eq!(read(r#"{"deletes":[],"leaves":[]}"#), None);
        assert_eq!(read(r#"{"deletes":[{}],"leaves":[],"blocked":[]}"#), None);
        assert_eq!(read(r#"{"deletes":[],"leaves":[],"blocked":[1]}"#), None);
    }

    /// A home with one workspace, at `hub`, and its key.
    fn paired(of: &str, hub: &str) -> Temp {
        let home = Temp::new(of);
        let mut book = Book::read(&home.0);
        book.put(Entry {
            id: "a".into(),
            name: "Storefront".into(),
            hub: hub.into(),
            cloud: false,
            color: None,
        });
        book.save(&home.0);
        std::fs::create_dir_all(home.0.join("keys")).unwrap();
        std::fs::write(home.0.join("keys/a"), "made-up").unwrap();
        home
    }

    #[test]
    fn a_team_paired_with_a_code_is_asked_too() {
        let ok = b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}".to_vec();
        let (at, asked) = served(vec![ok.clone(), ok]);
        let config = Config::new(&at, "client", true);
        let home = paired("cloud-coded", &at);
        let ask = |path, body| team_by(config.as_ref(), &home.0, &at, path, body);
        assert_eq!(ask("/accounts/v1/invites", None).unwrap(), b"{}");
        ask("/accounts/v1/invites/i/revoke", Some("")).unwrap();
        let asked = asked.join().unwrap();
        assert!(asked[0].starts_with("GET /accounts/v1/invites HTTP/1.1\r\n"));
        assert!(asked[0].contains("\r\nauthorization: Bearer made-up\r\n"));
        // Taking an invite back says nothing, so it doesn't say that it is JSON.
        assert!(asked[1].starts_with("POST ") && asked[1].contains("\r\ncontent-length: 0\r\n"));
        assert!(!asked[1].contains("content-type"), "{}", asked[1]);
    }

    #[test]
    fn no_address_but_a_teams_is_asked() {
        let config = Config::new("https://accounts.fleetd.dev", "client", false);
        let config = config.as_ref();
        let entry = |hub: &str, cloud| Entry {
            id: "a".into(),
            name: "Storefront".into(),
            hub: hub.into(),
            cloud,
            color: None,
        };
        let team = "https://acme.fleetd.dev";
        assert!(on_cloud(&entry(team, false), config));
        assert!(on_cloud(&entry(team, true), config));
        // A build that knows no cloud can't tell a team's address.
        assert!(!on_cloud(&entry(team, false), None));
        for (n, hub) in [
            "http://devbox:4790",
            "http://127.0.0.1:4790",
            "https://devbox.example",
            "http://acme.fleetd.dev",
            "https://acme.fleetd.dev:8443",
            "https://fleetd.dev",
            "https://acme.evilfleetd.dev",
            "https://acme.fleetd.dev.evil.example",
        ]
        .into_iter()
        .enumerate()
        {
            let home = paired(&format!("cloud-other-{n}"), hub);
            let got = team_by(config, &home.0, hub, "/billing/v1", None);
            assert_eq!(got.unwrap_err().code, "unsupported", "{hub}");
        }
    }
}
