//! What a connection is called, what finds it, how it stands and what mends that, as today's app says it. No drawing.

use std::borrow::Cow;

use link::calls::connections::{BotRef, Server, Tailnet, TailnetIs, Tested, agents};
use link::model::{Bot, BotId, Trouble};

use super::marks;
use crate::screens::settings::parts::{Tone, said};

/// The apps one Google sign-in brings.
pub const GOOGLE_APPS: &str = "Gmail, Calendar, Drive, Docs, Sheets";
/// Tailscale's admin console, where a device waits for approval.
pub const TAILSCALE_MACHINES: &str = "https://login.tailscale.com/admin/machines";

/// A service the team connects by its name alone: its hosted server is known, and it signs in.
#[derive(Debug)]
pub struct Named {
    /// The server's name while it is free.
    pub id: &'static str,
    pub label: &'static str,
    pub url: &'static str,
    pub what: &'static str,
    pub mark: marks::Mark,
}

pub static NAMED: [Named; 2] = [
    Named {
        id: "paper",
        label: "Paper",
        url: "https://mcp.paper.design",
        what: "Work on your designs",
        mark: marks::PAPER,
    },
    Named {
        id: "notion",
        label: "Notion",
        url: "https://mcp.notion.com/mcp",
        what: "Read and write your pages",
        mark: marks::NOTION,
    },
];

pub struct Address<'a> {
    pub scheme: String,
    /// In lower case, with no port.
    pub host: String,
    /// The port, unless it is the scheme's own.
    pub port: Option<&'a str>,
    pub path: &'a str,
}

impl<'a> Address<'a> {
    pub fn of(url: &'a str) -> Option<Self> {
        let (scheme, rest) = url.trim().split_once("://")?;
        let scheme = scheme.to_ascii_lowercase();
        if scheme != "http" && scheme != "https" {
            return None;
        }
        let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        let (place, tail) = rest.split_at(end);
        let place = place.rsplit_once('@').map_or(place, |(_, p)| p);
        let (host, port) = match place.rsplit_once(':') {
            Some((host, port)) if !port.contains(']') => (host, Some(port)),
            _ => (place, None),
        };
        let digits = |p: &str| p.bytes().all(|b| b.is_ascii_digit());
        if host.is_empty() || host.contains(char::is_whitespace) || !port.is_none_or(digits) {
            return None;
        }
        let usual = if scheme == "https" { "443" } else { "80" };
        let path = tail.split(['?', '#']).next().unwrap_or("");
        Some(Address {
            host: host.to_lowercase(),
            port: port.filter(|p| !p.is_empty() && *p != usual),
            path,
            scheme,
        })
    }
    /// As a person knows it: the host, and the port when it is an unusual one.
    pub fn place(&self) -> String {
        match self.port {
            Some(port) => format!("{}:{port}", self.host),
            None => self.host.clone(),
        }
    }
    /// The same for two addresses that reach the same server.
    fn same(&self) -> (&str, String, &str) {
        (&self.scheme, self.place(), self.path.trim_end_matches('/'))
    }
}

/// On a tailnet: a MagicDNS name, or one of Tailscale's own addresses.
pub fn on_tailnet(url: &str) -> bool {
    let Some(at) = Address::of(url) else {
        return false;
    };
    let host = at.host.trim_start_matches('[').trim_end_matches([']', '.']);
    if host.ends_with(".ts.net") || host.starts_with("fd7a:115c:a1e0:") {
        return true;
    }
    match host.parse::<std::net::Ipv4Addr>().map(|ip| ip.octets()) {
        Ok([100, b, ..]) => (64..128).contains(&b),
        _ => false,
    }
}

/// The service a saved server is, by its address.
pub fn named_of(server: &Server) -> Option<&'static Named> {
    let at = Address::of(server.url()?)?;
    let mine = |n: &&Named| Address::of(n.url).is_some_and(|n| n.same() == at.same());
    NAMED.iter().find(mine)
}

fn by_name(a: &Server, b: &Server) -> std::cmp::Ordering {
    let fold = |s: &Server| (s.name.to_lowercase(), s.name.clone());
    fold(a).cmp(&fold(b))
}

/// A service's accounts: the one by its own name first.
pub fn accounts<'a>(entry: &Named, team: &'a [Server]) -> Vec<&'a Server> {
    let mine = |s: &&Server| named_of(s).is_some_and(|n| n.id == entry.id);
    let mut all: Vec<_> = team.iter().filter(mine).collect();
    all.sort_by(|a, b| (a.name != entry.id).cmp(&(b.name != entry.id)).then(by_name(a, b)));
    all
}

/// The servers somebody gave an address or a command for: the team's first, then each bot's own.
pub fn customs<'a>(team: &'a [Server], own: &'a [Server]) -> Vec<&'a Server> {
    let mut mine: Vec<_> = team.iter().filter(|s| !s.google() && named_of(s).is_none()).collect();
    mine.sort_by(|a, b| by_name(a, b));
    let mut own: Vec<_> = own.iter().collect();
    own.sort_by(|a, b| by_name(a, b));
    mine.extend(own);
    mine
}

/// Google's accounts as the list has them: each signed in once. One that never was is no account yet, so it stands
/// there only while there is no other.
pub fn googles(team: &[Server]) -> Vec<&Server> {
    let number = |s: &Server| -> (String, u32) {
        let head = s.name.trim_end_matches(|c: char| c.is_ascii_digit());
        (head.trim_end_matches('-').into(), s.name[head.len()..].parse().unwrap_or(0))
    };
    let mut all: Vec<_> = team.iter().filter(|s| s.google()).collect();
    all.sort_by_key(|s| number(s));
    let once = |s: &Server| s.oauth.as_ref().is_some_and(|o| o.signed_in.is_some());
    if all.iter().any(|s| once(s)) {
        all.retain(|s| once(s));
    } else {
        all.truncate(1);
    }
    all
}

/// Where the sign-in of an account stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Account {
    Off,
    Signing,
    Connected,
    Wanted,
}

pub fn account(server: &Server) -> Account {
    if !server.enabled {
        return Account::Off;
    }
    match &server.oauth {
        // Saved by hand with a key of its own: it doesn't sign in.
        None if !server.headers.is_empty() => Account::Connected,
        Some(o) if o.status == "connected" && o.problem.is_none() => Account::Connected,
        Some(o) if o.signing == Some(true) => Account::Signing,
        _ => Account::Wanted,
    }
}

/// `name`, or the first of name-2, name-3… that no server has.
pub fn free_name(name: &str, taken: &[&str]) -> String {
    let has = |name: &str| taken.iter().any(|t| t.eq_ignore_ascii_case(name));
    let mut out = name.to_owned();
    let mut n = 2;
    while has(&out) {
        out = format!("{name}-{n}");
        n += 1;
    }
    out
}

/// What is wrong with a server's name: agents see its tools as mcp__<name>__<tool>.
pub fn name_problem(name: &str, taken: &[&str]) -> Option<String> {
    let fits = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
    if name.is_empty() {
        return Some("Name it.".into());
    }
    if name.len() > 64 || !name.chars().all(fits) {
        return Some("A name is letters, digits, _ and - only.".into());
    }
    if name.eq_ignore_ascii_case("fleetd") {
        return Some("fleetd is fleetd's own tools: pick another name.".into());
    }
    let there = taken.iter().any(|t| t.eq_ignore_ascii_case(name));
    there.then(|| format!("{name} is already there."))
}

/// What identifies a custom one beside its name: its host, or its command as typed.
pub fn place_of(server: &Server) -> String {
    let t = &server.transport;
    match (&t.url, &t.command) {
        (Some(url), _) => match Address::of(url) {
            Some(at) => format!("{}{}", at.place(), if at.path == "/" { "" } else { at.path }),
            None => url.clone(),
        },
        (_, Some(command)) => {
            let mut all = vec![command.as_str()];
            all.extend(t.args.iter().map(String::as_str));
            all.join(" ")
        }
        _ => String::new(),
    }
}

/// "Drive", "Drive and Docs", "Gmail, Drive and Docs".
pub fn listed<T: AsRef<str>>(names: &[T]) -> String {
    match names {
        [] => String::new(),
        [one] => one.as_ref().into(),
        [all @ .., last] => {
            let all: Vec<_> = all.iter().map(AsRef::as_ref).collect();
            format!("{} and {}", all.join(", "), last.as_ref())
        }
    }
}

pub fn sentence(words: &str) -> String {
    let words = words.trim();
    if words.ends_with(['.', '!', '?']) {
        words.into()
    } else {
        format!("{words}.")
    }
}

// Which bots

pub fn id_of(bot: &BotRef) -> BotId {
    BotId::from(bot)
}

/// Whether the bot gets it: its own, or the team's unless that lists others.
pub fn used_by(server: &Server, bot: &BotId) -> bool {
    match &server.place().bot {
        Some(own) => own == bot,
        None => server.bots.as_ref().is_none_or(|all| all.iter().any(|b| id_of(b) == *bot)),
    }
}

/// The bots that alone have it; none when every bot does.
pub fn alone(server: &Server) -> Option<Vec<BotId>> {
    match server.place().bot {
        Some(own) => Some(vec![own]),
        None => server.bots.as_ref().map(|all| all.iter().map(id_of).collect()),
    }
}

/// A pick of bots in words: none is every bot, new ones too.
pub fn picked(list: Option<&[BotId]>, bots: &[Bot]) -> String {
    let Some(list) = list else {
        return "Every bot".into();
    };
    let known: Vec<_> = bots.iter().filter(|b| list.contains(&b.id)).collect();
    match known.as_slice() {
        [] => "No bot".into(),
        all if all.len() == bots.len() && all.len() > 1 => "Every bot".into(),
        [one] => one.title.clone(),
        [one, two] => format!("{}, {}", one.title, two.title),
        all => format!("{} bots", all.len()),
    }
}

/// A bot ticked or unticked; every bot ticked is "every bot", which takes the bots made later too.
pub fn toggled(list: Option<&[BotId]>, bot: &BotId, bots: &[Bot]) -> Option<Vec<BotId>> {
    let mut now: Vec<BotId> = match list {
        Some(list) => list.to_vec(),
        None => bots.iter().map(|b| b.id.clone()).collect(),
    };
    match now.iter().position(|b| b == bot) {
        Some(at) => {
            now.remove(at);
        }
        None => now.push(bot.clone()),
    }
    (!bots.iter().all(|b| now.contains(&b.id))).then_some(now)
}

// Finding

fn parts(words: &str) -> impl Iterator<Item = String> + '_ {
    let words = words.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty());
    words.map(str::to_lowercase)
}

/// An address's ending is no word of it: "co" is Confluence, not everyone at example.com.
fn starts(words: &str) -> Vec<String> {
    let bare = words.split_whitespace().map(|w| match w.rsplit_once('.') {
        Some((head, end)) if end.len() >= 2 && end.bytes().all(|b| b.is_ascii_alphabetic()) => head,
        _ => w,
    });
    bare.flat_map(parts).collect()
}

/// Which of these what was typed finds, by their places: those with a word that starts with each word typed, else those
/// that have the letters anywhere.
pub fn found(all: &[Cow<'_, str>], typed: &str) -> Vec<usize> {
    let typed: Vec<String> = parts(typed).collect();
    let pick = |has: &dyn Fn(&str) -> bool| -> Vec<usize> {
        let all = all.iter().enumerate();
        all.filter(|(_, words)| has(words)).map(|(at, _)| at).collect()
    };
    let begun = pick(&|words| {
        let has = starts(words);
        typed.iter().all(|t| has.iter().any(|w| w.starts_with(t.as_str())))
    });
    if !begun.is_empty() {
        return begun;
    }
    pick(&|words| {
        let words = words.to_lowercase();
        typed.iter().all(|t| words.contains(t.as_str()))
    })
}

// How one stands

/// A Test asked for here.
#[derive(Clone, Debug)]
pub enum Trial {
    Testing,
    Said(Result<Tested, Trouble>),
}

impl Trial {
    fn got(&self) -> Option<&Tested> {
        match self {
            Trial::Said(Ok(got)) => Some(got),
            _ => None,
        }
    }
}

/// What mends it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fix {
    SignIn,
    Test,
    Edit,
    Tailscale,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Wrong {
    pub words: String,
    pub tone: Tone,
}

fn warning(words: impl Into<String>) -> Option<Wrong> {
    let words = words.into();
    let tone = Tone::Warning;
    Some(Wrong { words, tone })
}
fn danger(words: impl Into<String>) -> Option<Wrong> {
    let words = words.into();
    let tone = Tone::Danger;
    Some(Wrong { words, tone })
}

/// Nothing while it simply works: its switch says that it is on.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Stand {
    /// Quiet, at the row's end: "Testing…", "Works, 12 tools".
    pub word: Option<String>,
    /// The word is of something under way.
    pub busy: bool,
    pub wrong: Option<Wrong>,
    pub fix: Option<(Fix, &'static str)>,
    /// Whether bots have it now; none while only a sign-in can turn it on.
    pub on: Option<bool>,
}

impl Stand {
    fn on(on: bool) -> Self {
        let on = Some(on);
        Stand { on, ..Stand::default() }
    }
    fn busy(self, word: &str) -> Self {
        let word = Some(word.into());
        Stand { word, busy: true, ..self }
    }
    fn wrong(self, wrong: Option<Wrong>, fix: Fix, label: &'static str) -> Self {
        let fix = Some((fix, label));
        Stand { wrong, fix, ..self }
    }
}

pub struct Around<'a> {
    pub tested: Option<&'a Trial>,
    pub machine: &'a dyn Fn(&str) -> String,
    pub tailnet: Option<&'a Tailnet>,
    pub admin: bool,
}

/// A connection that never got an answer, in plain words rather than the socket's; else the server's own words.
fn why_failed(error: &str) -> String {
    const CODES: [&str; 7] = [
        "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH",
    ];
    let mut words = error.split([' ', ',', ';', '\n']);
    let code = words.by_ref().map(|w| w.trim_end_matches([':', '.'])).find(|w| CODES.contains(w));
    let Some(code) = code else {
        return sentence(error);
    };
    let at = words.next().map(|w| w.trim_end_matches('.')).filter(|w| !w.is_empty());
    let at = at.unwrap_or("its address");
    match code {
        "ENOTFOUND" | "EAI_AGAIN" => format!("{at} can't be found."),
        "ECONNREFUSED" => format!("nothing is running at {at}."),
        "ECONNRESET" => "the server cut the connection.".into(),
        _ => format!("{at} can't be reached."),
    }
}

fn tools(n: usize) -> String {
    format!("{n} {}", if n == 1 { "tool" } else { "tools" })
}

/// A Test in one plain line: it works, wants a sign-in, or why it failed.
pub fn test_line(got: &Result<Tested, Trouble>, server: &Server, machine: &dyn Fn(&str) -> String) -> Wrong {
    let (words, tone) = match got {
        Err(why) => (format!("Test failed: {}", said(why)), Tone::Danger),
        Ok(t) if server.google() => match &t.error {
            Some(error) => (sentence(&format!("Test failed: {error}")), Tone::Danger),
            None => ("Works.".into(), Tone::Success),
        },
        Ok(t) if t.sign_in => ("Asks you to sign in.".into(), Tone::Warning),
        Ok(Tested { error: Some(error), machine: at, .. }) => {
            (format!("Failed on {}: {}", machine(at), why_failed(error)), Tone::Danger)
        }
        Ok(t) => {
            let at = machine(&t.machine);
            let via = if t.tailnet { " through Tailscale" } else { "" };
            let open = server.url().is_some() && server.oauth.is_none() && server.headers.is_empty();
            let open = if open { ", no sign-in needed" } else { "" };
            match t.tools.unwrap_or(0) {
                0 => (format!("Reached on {at}{via}, but it lists no tools."), Tone::Warning),
                n => (format!("Works on {at}{via}: {}{open}.", tools(n)), Tone::Success),
            }
        }
    };
    Wrong { words, tone }
}

/// It signs in, and has to now: the first time, or again.
pub fn needs_sign_in(server: &Server, tested: Option<&Trial>) -> bool {
    let wanted = server.oauth.as_ref().is_some_and(|o| {
        o.signing != Some(true) && (o.status != "connected" || o.problem.is_some())
    });
    wanted || tested.and_then(Trial::got).is_some_and(|t| t.sign_in)
}

pub fn through_tailscale(server: &Server, tested: Option<&Trial>) -> bool {
    server.url().is_some_and(on_tailnet) || tested.and_then(Trial::got).is_some_and(|t| t.tailnet)
}

/// A saved value taken from a vault item that is gone.
fn missing(server: &Server) -> Option<&str> {
    let mut all = server.headers.iter().chain(&server.env);
    all.find(|v| v.kind == "vault" && v.problem.is_some()).map(|v| v.name.as_str())
}

pub fn stand(server: &Server, at: &Around<'_>) -> Stand {
    if server.google() {
        google_stand(server, at)
    } else if !server.enabled {
        off_stand(server, at)
    } else {
        server_stand(server, at)
    }
}

fn google_stand(server: &Server, at: &Around<'_>) -> Stand {
    let on = Stand::on(true);
    match account(server) {
        Account::Off => return Stand::on(false),
        Account::Signing => {
            let fix = Some((Fix::SignIn, "Reconnect"));
            return Stand { fix, ..Stand::default().busy("Signing in…") };
        }
        Account::Wanted => {
            let why = server.oauth.as_ref().and_then(|o| o.problem.as_deref()).map(sentence);
            let words = format!("Sign in needed. {}", why.unwrap_or_default());
            return Stand::default().wrong(warning(words.trim()), Fix::SignIn, "Reconnect");
        }
        Account::Connected => {}
    }
    match at.tested {
        Some(Trial::Testing) => return on.busy("Testing…"),
        Some(Trial::Said(got)) => {
            let line = test_line(got, server, at.machine);
            if line.tone != Tone::Success {
                return on.wrong(Some(line), Fix::Test, "Test again");
            }
        }
        None => {
            if let Some(failed) = &server.failed {
                let words = sentence(&format!("Last Test failed: {}", failed.error));
                return on.wrong(danger(words), Fix::Test, "Test again");
            }
        }
    }
    let missing = server.oauth.as_ref().map_or(&[][..], |o| &o.missing);
    if !missing.is_empty() {
        let words = format!("{} not allowed.", listed(missing));
        return on.wrong(warning(words), Fix::SignIn, "Sign in again");
    }
    let word = at.tested.map(|_| "Works".into());
    Stand { word, ..on }
}

/// What a Test asked for here found.
fn after_test(server: &Server, tested: &Trial, at: &Around<'_>, on: bool) -> Stand {
    let stand = Stand::on(on);
    let got = match tested {
        Trial::Testing => return stand.busy("Testing…"),
        Trial::Said(got) => got,
    };
    let line = test_line(got, server, at.machine);
    if line.tone != Tone::Success {
        return stand.wrong(Some(line), Fix::Test, "Test again");
    }
    let n = got.as_ref().ok().and_then(|t| t.tools);
    let word = n.map(|n| format!("Works, {}", tools(n)));
    Stand { word, ..stand }
}

/// One turned off says only what a Test asked of it finds.
fn off_stand(server: &Server, at: &Around<'_>) -> Stand {
    match at.tested {
        None => Stand::on(false),
        Some(Trial::Said(_)) if needs_sign_in(server, at.tested) => {
            Stand::on(false).wrong(warning("Not signed in yet."), Fix::SignIn, "Sign in")
        }
        Some(tested) => after_test(server, tested, at, false),
    }
}

fn server_stand(server: &Server, at: &Around<'_>) -> Stand {
    let on = Stand::on(true);
    let oauth = server.oauth.as_ref();
    if oauth.is_some_and(|o| o.signing == Some(true)) {
        return Stand::default().busy("Signing in…");
    }
    let named = named_of(server).is_some() && account(server) == Account::Wanted;
    if needs_sign_in(server, at.tested) || named {
        let why = oauth.and_then(|o| o.problem.as_deref()).map(sentence);
        let why = why.unwrap_or_else(|| "Not signed in yet.".into());
        return Stand::default().wrong(warning(why), Fix::SignIn, "Sign in");
    }
    let tested = at.tested.map(|tested| after_test(server, tested, at, true));
    if let Some(stand) = &tested
        && (stand.busy || stand.wrong.is_some()) {
            return stand.clone();
        }
    if let Some(name) = missing(server) {
        return on.wrong(warning(format!("Its {name} is missing.")), Fix::Edit, "Fix");
    }
    if let (Some(failed), None) = (&server.failed, &tested) {
        let words = format!(
            "Last Test failed on {}: {}",
            (at.machine)(&failed.machine),
            why_failed(&failed.error)
        );
        return on.wrong(danger(words), Fix::Test, "Test again");
    }
    let away = at.tailnet.filter(|t| t.status != TailnetIs::Connected);
    if let Some(tailnet) = away.filter(|_| through_tailscale(server, at.tested)) {
        if !at.admin {
            let wrong = warning("It needs Tailscale. An admin connects it.");
            return Stand { wrong, ..on };
        }
        let wrong = warning("It needs Tailscale, which isn't connected.");
        let fix = can_connect(tailnet).then_some((Fix::Tailscale, "Connect Tailscale"));
        return Stand { wrong, fix, ..on };
    }
    tested.unwrap_or(on)
}

// Tailscale

/// Connect may be pressed: off or failed, on a workspace that can run it.
pub fn can_connect(tailnet: &Tailnet) -> bool {
    match &tailnet.status {
        TailnetIs::Off => tailnet.problem.is_none(),
        status => *status == TailnetIs::Failed,
    }
}

pub fn tailscale_stand(tailnet: &Tailnet, admin: bool) -> Stand {
    let problem = tailnet.problem.as_deref();
    let wrong = match tailnet.status {
        TailnetIs::Failed => {
            danger(sentence(problem.unwrap_or("Tailscale isn't working on the workspace")))
        }
        TailnetIs::Login => warning("Waiting for you to sign in to Tailscale."),
        TailnetIs::Starting => return Stand::default().busy("Connecting…"),
        TailnetIs::Approve => warning(
            "An admin of your Tailscale network approves the device in Tailscale's admin console.",
        ),
        TailnetIs::Off if !admin && problem.is_none() => warning("An admin connects Tailscale."),
        _ => problem.and_then(|why| warning(sentence(why))),
    };
    Stand { wrong, ..Stand::default() }
}

// Agents from outside

/// What is wrong with an app's webhook: what still works and what doesn't, then the receiver's own answer.
pub fn webhook_trouble(agent: &agents::Agent) -> Option<(Wrong, String)> {
    let hook = agent.webhook.as_ref()?;
    let can = match agent.access {
        agents::Access::Read | agents::Access::Other(_) => "It can check on your bots",
        agents::Access::Send => "It can message your bots",
    };
    let used = agent.used.is_some();
    let (words, detail) = if let Some(why) = &hook.stopped {
        let words = match used {
            true => format!("{can}, but its webhook was stopped."),
            false => "Not used yet, and its webhook was stopped.".into(),
        };
        let bare = why.trim().trim_end_matches('.');
        let bare = bare.strip_suffix("Set the address again to start").unwrap_or(why).trim();
        let why = sentence(if bare.is_empty() { why } else { bare });
        (words, format!("{why} Ask the app to set its webhook again, or start it again here."))
    } else {
        let why = sentence(hook.error.as_ref()?);
        let words = match used {
            true => format!("{can}, but isn't told when they answer."),
            false => "Not used yet, and isn't told when your bots answer.".into(),
        };
        (words, format!("{why} Ask the app to set its webhook again."))
    };
    Some((warning(words)?, detail))
}

/// "just now", "5 min ago", "3 hours ago", "yesterday", "2 weeks ago".
pub fn ago(at: i64, now: i64) -> String {
    let minutes = ((now - at) / 60_000).max(0);
    let days = minutes / 1440;
    let of = |n: i64, unit: &str| format!("{n} {unit}{} ago", if n == 1 { "" } else { "s" });
    match (minutes, days) {
        (0..2, _) => "just now".into(),
        (2..60, _) => format!("{minutes} min ago"),
        (_, 0) => of(minutes / 60, "hour"),
        (_, 1) => "yesterday".into(),
        (_, 2..14) => of(days, "day"),
        (_, 14..60) => of(days / 7, "week"),
        (_, 60..365) => of(days / 30, "month"),
        _ => of(days / 365, "year"),
    }
}
