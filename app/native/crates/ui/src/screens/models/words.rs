//! What the pages of AI & models say: names of models, picks, tests, limits and sizes. Nothing here draws or asks.

use link::calls::models::{
    Account, Accounts, BreakerState, Company, Effort, Endpoint, EndpointModel, Entry, Model, Of,
    On, Part, Paused, Pick, Picks, Pin, Preset, Price, Problem, ProblemKind, RunsOn, Sealed, Setup,
    SetupModel, Somebody, Speed, Test,
};
use link::wire::Time;

use crate::words::{clock, day, when as dated};

/// The moment things are said at, on the person's clock.
#[derive(Clone, Copy)]
pub struct Now {
    pub ms: i64,
    pub h24: bool,
}

const LEAST: u64 = 32_000;
/// A list this short needs no headings and no search.
pub const FEW: usize = 12;

pub fn company(c: Company) -> &'static str {
    match c {
        Company::Claude => "Claude",
        Company::Google => "Google Antigravity",
        Company::Xai => "Grok Build",
        Company::Openai => "OpenAI",
    }
}

/// A company by the hub's word for it; one this app doesn't know keeps that.
pub fn company_of(id: &str) -> &str {
    match Company::of(id) {
        Some(c) => company(c),
        None => id,
    }
}

/// How a sign-in names the company.
pub fn short(c: Company) -> &'static str {
    match c {
        Company::Google => "Google",
        c => company(c),
    }
}

pub fn whose(name: &str) -> String {
    format!("{name}'s")
}

/// "A, B and C".
pub fn listed<S: AsRef<str>>(names: &[S]) -> String {
    let all: Vec<&str> = names.iter().map(AsRef::as_ref).collect();
    match all.split_last() {
        Some((last, more)) if !more.is_empty() => format!("{} and {last}", more.join(", ")),
        Some((last, _)) => (*last).into(),
        None => String::new(),
    }
}

/// "1 model", "3 models".
pub fn count(n: usize, one: &str) -> String {
    format!("{n} {one}{}", if n == 1 { "" } else { "s" })
}

/// "today 14:02", "yesterday 14:02", "Thu 14:02", else the date.
pub fn when(at: Time, now: Now) -> String {
    let time = clock(at.0, now.h24);
    match day(now.ms) - day(at.0) {
        0 => format!("today {time}"),
        1 => format!("yesterday {time}"),
        -1 => format!("tomorrow {time}"),
        -5..=5 => {
            const DAYS: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
            let of_week = (day(at.0) + 3).rem_euclid(7) as usize;
            format!("{} {time}", DAYS[of_week])
        }
        _ => dated(at.0, now.ms, now.h24),
    }
}

// Models.

/// A model as any list has it.
pub trait Named {
    /// Its whole ID, with its endpoint.
    fn id(&self) -> &str;
    fn name(&self) -> &str;
    fn on(&self) -> Option<&On>;
}

impl Named for Model {
    fn id(&self) -> &str {
        &self.id
    }
    fn name(&self) -> &str {
        &self.name
    }
    fn on(&self) -> Option<&On> {
        self.on.as_ref()
    }
}

impl Named for link::calls::models::Chip {
    fn id(&self) -> &str {
        &self.model
    }
    fn name(&self) -> &str {
        &self.name
    }
    fn on(&self) -> Option<&On> {
        self.on.as_ref()
    }
}

/// The endpoint a model's ID names and its own ID there: "@k3x9m2pq/accounts/x/models/y".
pub fn on_endpoint(id: &str) -> Option<(&str, &str)> {
    let (endpoint, own) = id.strip_prefix('@')?.split_once('/')?;
    let plain = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    (endpoint.len() == 8 && endpoint.bytes().all(plain) && valid_id(own)).then_some((endpoint, own))
}

/// Whether an endpoint can have a model of that ID.
pub fn valid_id(id: &str) -> bool {
    let ok = |b: u8| b.is_ascii_alphanumeric() || b"._:/@~+=#[]-".contains(&b);
    (1..=200).contains(&id.len()) && id.bytes().all(ok)
}

pub fn last_part(id: &str) -> &str {
    id.rsplit('/')
        .next()
        .filter(|p| !p.is_empty())
        .unwrap_or(id)
}

/// Its name in the list it stands in. One without a name shows the last part of its ID, and the whole of it where
/// another of that endpoint would look the same.
pub fn name<'a, M: Named>(m: &'a M, all: &[M]) -> &'a str {
    let Some((at, own)) = on_endpoint(m.id()).filter(|(_, own)| *own == m.name()) else {
        return m.name();
    };
    let short = last_part(own);
    let twin = all.iter().any(|x| {
        on_endpoint(x.id()).is_some_and(|(x_at, x_own)| {
            let look = if x_own == x.name() {
                last_part(x_own)
            } else {
                x.name()
            };
            x_at == at && x_own != own && look == short
        })
    });
    if twin { own } else { short }
}

/// The same where no heading says whose it is.
pub fn name_from<M: Named>(m: &M, all: &[M]) -> String {
    match m.on() {
        Some(on) => format!("{} from {}", name(m, all), on.name),
        None => m.name().into(),
    }
}

/// What a model nobody lists any more is called.
pub fn unlisted(id: &str) -> &str {
    on_endpoint(id).map_or(id, |(_, own)| last_part(own))
}

/// Whose a model is, for the menu's headings: its endpoint as "@id", else its company.
pub fn group(m: &Model) -> String {
    match &m.on {
        Some(on) => format!("@{}", on.id),
        None => m.company.clone(),
    }
}

/// Empty for an endpoint the hub no longer names.
pub fn group_name(m: &Model) -> &str {
    match &m.on {
        Some(on) => &on.name,
        None if m.company.starts_with('@') => "",
        None => company_of(&m.company),
    }
}

/// Whose a model of that ID is, when nobody lists it.
pub fn group_of_id(id: &str) -> String {
    if let Some((endpoint, _)) = on_endpoint(id) {
        return format!("@{endpoint}");
    }
    for (prefix, c) in [
        ("antigravity/", "google"),
        ("xai/", "xai"),
        ("openai/", "openai"),
    ] {
        if id.starts_with(prefix) {
            return c.into();
        }
    }
    let own = last_part(id);
    let of = [("gemini-", "google"), ("grok-", "xai"), ("gpt-", "openai")];
    let of = of.iter().find(|(p, _)| own.starts_with(p));
    of.map_or("claude", |(_, c)| c).into()
}

/// The row a pin names: an older hub's own row for a fast mode, else the model's one.
pub fn listed_as<'a>(all: &'a [Model], id: &str, speed: Option<&Speed>) -> Option<&'a Model> {
    fast_row(all, id, speed).or_else(|| all.iter().find(|m| m.id == id && !m.fast))
}

fn fast_row<'a>(all: &'a [Model], id: &str, speed: Option<&Speed>) -> Option<&'a Model> {
    let fast = speed == Some(&Speed::Fast);
    all.iter().find(|m| fast && m.fast && m.id == id)
}

/// The model of a pin by name; where another provider has one of that name, whose it is too.
fn pinned_name(all: &[Model], id: &str, speed: Option<&Speed>) -> String {
    let Some(m) = listed_as(all, id, speed) else {
        return unlisted(id).into();
    };
    let own = name(m, all);
    let twin = all
        .iter()
        .any(|x| (x.on.is_some() || m.on.is_some()) && group(x) != group(m) && name(x, all) == own);
    match group_name(m) {
        from if twin && !from.is_empty() => format!("{own} from {from}"),
        _ => own.into(),
    }
}

pub fn speed(s: &Speed) -> &str {
    match s {
        Speed::Fast => "Fast",
        Speed::Ultrafast => "Ultrafast",
        other => other.as_str(),
    }
}

/// "Opus 5.5 · Fast".
pub fn model(all: &[Model], id: &str, sped: Option<&Speed>) -> String {
    let own = pinned_name(all, id, sped);
    match sped {
        Some(s) if fast_row(all, id, sped).is_none() => format!("{own} · {}", speed(s)),
        _ => own,
    }
}

/// The level a pin runs at; none for a model that takes none.
pub fn level(all: &[Model], pin: &Pin) -> Option<Effort> {
    match listed_as(all, &pin.model, pin.speed.as_ref()) {
        Some(m) if m.levels.is_empty() => None,
        Some(m) if m.on.is_some() => Some(pin.level.nearest(&m.levels)),
        _ => Some(pin.level.clone()),
    }
}

/// What Auto comes to now: nothing while no provider lists it.
pub fn auto(picks: &Picks, part: Part) -> String {
    match (part, &picks.auto_lead) {
        (Part::Agents, _) => "lead picks".into(),
        (_, Some(r)) => {
            let speed = r.speed();
            let known = listed_as(&picks.models, &r.model, speed.as_ref()).is_some();
            let words = known.then(|| model(&picks.models, &r.model, speed.as_ref()));
            words.unwrap_or_default()
        }
        _ => String::new(),
    }
}

/// "Auto · Opus 5.6", "Opus 5.5 · Fast · high reasoning".
pub fn pick(picks: &Picks, part: Part, pick: &Pick) -> String {
    match pick {
        Pick::Auto => match auto(picks, part) {
            more if more.is_empty() => "Auto".into(),
            more => format!("Auto · {more}"),
        },
        Pick::Model(pin) => {
            let words = model(&picks.models, &pin.model, pin.speed.as_ref());
            match level(&picks.models, pin) {
                Some(l) => format!("{words} · {} reasoning", l.as_str()),
                None => words,
            }
        }
    }
}

/// Why a model that isn't offered is listed. `without`: the companies that aren't connected, and the endpoints' models
/// that are on and that no machine can run now.
pub fn off(m: &Model, without: &[String]) -> String {
    if without.contains(&m.id) {
        "No machine online can run it".into()
    } else if without.contains(&m.company) {
        format!("{} isn't connected", company_of(&m.company))
    } else {
        "Off in Settings › AI & models · still runs here".into()
    }
}

pub const ULTRAFAST_AS_FAST: &str =
    "Ultrafast runs only on the workspace's OpenAI API key; this runs in Fast.";

pub fn costs_more(speeds: &[Speed]) -> &'static str {
    if speeds.contains(&Speed::Ultrafast) {
        "Faster costs more"
    } else {
        "Fast costs more"
    }
}

/// Whose picks still name a model that is off.
pub fn users(names: &[String]) -> String {
    match names {
        [] => "a saved pick".into(),
        [a, b, more @ ..] if !more.is_empty() => format!("{a}, {b} +{} more", more.len()),
        few => listed(few),
    }
}

/// What a row of a company's models says besides its name, and whether it is bad.
pub fn entry(m: &Entry, on: bool) -> Option<(String, bool)> {
    if let Some(why) = &m.refused {
        return Some((format!("Refused: {why}"), true));
    }
    if !on && m.pinned {
        return Some((format!("Off · still used by {}", users(&m.used_by)), false));
    }
    m.ultrafast_as_fast
        .then(|| (ULTRAFAST_AS_FAST.into(), false))
}

/// A preset's model and settings, as the chat's chip says them.
pub fn preset(all: &[link::calls::models::Chip], p: &Preset) -> String {
    let m = all.iter().find(|c| c.model == p.model);
    let mut words = m.map_or_else(|| unlisted(&p.model).into(), |m| name_from(m, all));
    if let Some(l) = &p.level {
        words = format!("{words} · {}", l.as_str());
    }
    if let Some(s) = &p.speed {
        words = format!("{words} · {}", speed(s));
    }
    words
}

/// Whether what a preset asks for can be had now.
pub fn offered(all: &[link::calls::models::Chip], p: &Preset) -> bool {
    all.iter().any(|c| {
        c.model == p.model
            && p.level.as_ref().is_none_or(|l| c.levels.contains(l))
            && p.speed.as_ref().is_none_or(|s| c.speeds.contains(s))
    })
}

// Accounts.

/// Where a secret is kept or tried; `hosted` is the machine that stands for fleetd's own.
pub fn place(machine: &str) -> &str {
    if machine == "hosted" {
        "fleetd's computers"
    } else {
        machine
    }
}

pub fn stored(on: &[Sealed]) -> String {
    let mut names: Vec<&str> = on.iter().map(|s| place(&s.machine)).collect();
    names.sort_unstable();
    match names.is_empty() {
        true => "Stored encrypted on no machine yet.".into(),
        false => format!("Stored encrypted on {}.", listed(&names)),
    }
}

/// An account by whose it is.
fn account(of: &Of, people: &[Somebody], me: &str) -> String {
    if of.workspace() {
        return "the workspace's API key".into();
    }
    let id = of.person.as_deref().unwrap_or_default();
    if id == me {
        return "your subscription".into();
    }
    let who = people.iter().find(|p| p.person.id == id);
    let who = who.map_or("a person", |p| &p.person.name);
    format!("{} subscription", whose(who))
}

/// What a person's work, and the leads', runs on. `own_machines`: the workspace has machines of its own, whose sign-in
/// can be used.
pub fn runs_on(got: &Accounts, me: &str, own_machines: bool) -> Vec<String> {
    let words = |r: &RunsOn| {
        if r.machine() {
            return own_machines.then(|| "each machine's own sign-in".to_owned());
        }
        r.account().map(|a| account(a, &got.people, me))
    };
    let mine = got.me.as_ref().and_then(|m| words(&m.runs_on));
    let leads = words(&got.leads);
    match (mine, leads) {
        (Some(a), Some(b)) if a == b => {
            vec![format!("Your work, leads and automations run on {a}.")]
        }
        (a, b) => a
            .map(|a| format!("Your work runs on {a}."))
            .into_iter()
            .chain(b.map(|b| format!("Leads and automations run on {b}.")))
            .collect(),
    }
}

fn future(at: Time, now: Now) -> bool {
    at.0 > now.ms
}

/// What is left of an account.
pub fn room(a: &Account, now: Now) -> String {
    match (a.until, a.limited, a.room) {
        (Some(t), ..) if future(t, now) => format!("At its limit until {}", when(t, now)),
        (None, true, _) => "At its limit".into(),
        (None, _, Some(left)) => format!("{left}% left"),
        _ => "Usage not reported".into(),
    }
}

/// Whether an account can't be worked on now.
pub fn at_limit(a: &Account, now: Now) -> bool {
    a.until.map_or(a.limited, |t| future(t, now))
}

/// What a person's plans have left between them: the most any has, or why none has.
pub fn best_room(all: &[Account], now: Now) -> Option<String> {
    let has = all
        .iter()
        .filter(|a| a.room.is_some() && !at_limit(a, now) && a.until.is_none());
    let most = has.max_by(|a, b| {
        a.room
            .partial_cmp(&b.room)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let any = most.or_else(|| all.iter().find(|a| at_limit(a, now)))?;
    Some(room(any, now))
}

/// An older machine's words for an https address whose server speaks plain http, said plainly.
fn plainer(said: &str) -> String {
    let bad = said.split_once(" didn't answer: ").filter(|(at, why)| {
        let tls = why.starts_with("EPROTO") || why.contains("TLS handshake failed");
        at.starts_with("https://") && !at.contains(' ') && tls
    });
    let Some((at, _)) = bad else {
        return said.into();
    };
    let host = at["https://".len()..].split('/').next().unwrap_or_default();
    let port = host.rsplit_once(':').map_or("443", |(_, port)| port);
    let plain = at.replacen("https:", "http:", 1);
    format!(
        "This server doesn't speak https on port {port}. If it's on your own network, try {plain} instead"
    )
}

/// How a test went.
pub fn test(t: &Test, now: Now) -> String {
    let (on, at) = (place(&t.machine), when(t.at, now));
    if t.ok {
        return format!("Worked on {on}, {at}.");
    }
    let said = t.error.as_deref().unwrap_or("It failed without saying why");
    let said = said.trim();
    let said = plainer(said.strip_suffix('.').unwrap_or(said));
    format!("Failed on {on}, {at}: {said}.")
}

/// Where the workspace's own account is paused, a line for each machine.
pub fn pauses(usage: &[Paused], now: Now) -> Vec<(String, String)> {
    let mut all = Vec::new();
    for m in usage {
        for a in m.accounts.iter().filter(|a| a.of.workspace()) {
            // One only a person can end is no pause: the key's failed test says it, and Resume would only fail again.
            if a.breaker.state != BreakerState::Open || a.breaker.stop.is_some() {
                continue;
            }
            let until = a.breaker.until.or(a.breaker.check);
            let until = until.map_or(String::new(), |t| format!(" until {}", when(t, now)));
            let why = a.breaker.message.as_deref().map(str::trim);
            let why = why.map(|w| w.strip_suffix('.').unwrap_or(w));
            let why = why.map_or(String::new(), |w| format!(": {w}"));
            let line = format!("Paused on {}{until}{why}.", place(&m.machine));
            all.push((m.machine.clone(), line));
        }
    }
    all
}

// Endpoints.

fn until(p: &Problem, now: Now) -> String {
    let t = p.until.filter(|t| future(*t, now));
    t.map_or(String::new(), |t| format!(" until {}", when(t, now)))
}

/// What is wrong with an endpoint, for the end of its line.
pub fn problem_short(p: &Problem, now: Now) -> String {
    match p.kind {
        ProblemKind::Key => "Key refused".into(),
        ProblemKind::Credit => "No credit".into(),
        ProblemKind::Limit => format!("At its limit{}", until(p, now)),
        ProblemKind::Unreachable => "No answer".into(),
        _ => "Not working".into(),
    }
}

/// The same on its page.
pub fn problem(e: &Endpoint, p: &Problem, now: Now) -> String {
    match p.kind {
        ProblemKind::Key => format!("{} refuses the key", e.name),
        ProblemKind::Credit => format!("{} has no credit left", e.name),
        ProblemKind::Limit => format!("{} is at its limit{}", e.name, until(p, now)),
        ProblemKind::Unreachable => format!("No answer since {}", when(p.since, now)),
        _ => p.text.clone(),
    }
}

/// An address as it is kept: with its scheme, and no slash at its end.
pub fn address(typed: &str) -> String {
    let bare = typed.trim().trim_end_matches('/');
    let low = bare.to_ascii_lowercase();
    if bare.is_empty() || low.starts_with("http://") || low.starts_with("https://") {
        bare.into()
    } else {
        format!("https://{bare}")
    }
}

/// The scheme and the host with its port, in lower case.
fn origin(address: &str) -> Option<(String, String)> {
    let (scheme, rest) = address.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    let host = rest.split(['/', '?', '#']).next()?;
    let host = host
        .rsplit_once('@')
        .map_or(host, |(_, h)| h)
        .to_ascii_lowercase();
    let usual = if scheme == "https" { ":443" } else { ":80" };
    let host = host.strip_suffix(usual).unwrap_or(&host).to_owned();
    let bad = host.is_empty() || host.contains(char::is_whitespace);
    (!bad).then_some((scheme, host))
}

/// The host an endpoint moves to when what is typed is another's: its saved key was only for the first.
pub fn moved_to(saved: &str, typed: &str) -> Option<String> {
    let (was, now) = (origin(saved)?, origin(&address(typed))?);
    (was != now).then_some(now.1)
}

/// The host of an address, without its port.
pub fn host(typed: &str) -> Option<String> {
    let (_, host) = origin(&address(typed))?;
    if host.starts_with('[') {
        return Some(host.split(']').next()?.trim_start_matches('[').into());
    }
    Some(host.split(':').next()?.into())
}

/// A name for an endpoint until a person gives it one.
pub fn name_for(typed: &str) -> String {
    let host = host(typed).unwrap_or_default();
    let bare = host
        .strip_prefix("api.")
        .or_else(|| host.strip_prefix("www."));
    bare.filter(|b| b.contains('.'))
        .map_or(host.clone(), Into::into)
}

/// Whether an address is on the workspace's Tailscale network.
pub fn on_tailnet(typed: &str) -> bool {
    let Some(host) = host(typed) else {
        return false;
    };
    let v4 = host.parse().is_ok_and(|ip: std::net::Ipv4Addr| {
        let [a, b, ..] = ip.octets();
        a == 100 && (64..=127).contains(&b)
    });
    v4 || host.starts_with("fd7a:115c:a1e0:") || host.ends_with(".ts.net")
}

/// A context as typed, or why it can't be one.
pub fn context(typed: &str) -> Result<u64, &'static str> {
    let digits: String = typed
        .chars()
        .filter(|c| !c.is_whitespace() && !",.".contains(*c))
        .collect();
    match digits.parse::<u64>() {
        Ok(n) if (LEAST..1 << 53).contains(&n) => Ok(n),
        Ok(n) if n > 0 && n < LEAST => Err("At least 32,000"),
        _ => Err("Type a number"),
    }
}

/// "128K", "1M", in thousands of 1,000 or of 1,024.
pub fn tokens(n: u64) -> String {
    if n >= 1_000_000 {
        let tenths = (n + 50_000) / 100_000;
        return match tenths % 10 {
            0 => format!("{}M", tenths / 10),
            t => format!("{}.{t}M", tenths / 10),
        };
    }
    let unit = if n.is_multiple_of(1000) { 1000 } else { 1024 };
    format!("{}K", (n + unit / 2) / unit)
}

fn dollars(n: f64) -> String {
    if n > 0.0 && n < 0.1 {
        format!("${n:.3}")
    } else {
        format!("${n:.2}")
    }
}

/// What a million tokens cost.
pub fn price(p: Option<&Price>, varies: bool) -> String {
    match p {
        None if varies => "Varies".into(),
        None => "No price".into(),
        Some(p) if p.input == 0.0 && p.output == 0.0 => "Free".into(),
        Some(p) => format!("{} in, {} out", dollars(p.input), dollars(p.output)),
    }
}

/// The words of a search.
pub fn sought(query: &str) -> Vec<String> {
    query
        .to_lowercase()
        .split_whitespace()
        .map(Into::into)
        .collect()
}

/// Every word typed is in the model's name, ID or maker.
pub fn finds(m: &EndpointModel, words: &[String]) -> bool {
    let hay = format!(
        "{} {} {}",
        m.name,
        m.id,
        m.maker.as_deref().unwrap_or_default()
    );
    let hay = hay.to_lowercase();
    words.iter().all(|w| hay.contains(w))
}

/// How a person sorts names: by letters whatever their case, and numbers by their size.
pub fn by_name(a: &str, b: &str) -> std::cmp::Ordering {
    let (mut a, mut b) = (a.trim_start(), b.trim_start());
    loop {
        let (Some(x), Some(y)) = (a.chars().next(), b.chars().next()) else {
            return a.len().cmp(&b.len());
        };
        if x.is_ascii_digit() && y.is_ascii_digit() {
            let number = |s: &str| s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
            let (i, j) = (number(a), number(b));
            let (n, m) = (
                a[..i].trim_start_matches('0'),
                b[..j].trim_start_matches('0'),
            );
            match n.len().cmp(&m.len()).then_with(|| n.cmp(m)) {
                std::cmp::Ordering::Equal => (a, b) = (&a[i..], &b[j..]),
                far => return far,
            }
            continue;
        }
        match x.to_lowercase().cmp(y.to_lowercase()) {
            std::cmp::Ordering::Equal => (a, b) = (&a[x.len_utf8()..], &b[y.len_utf8()..]),
            far => {
                // Punctuation and spaces go before digits, and those before letters.
                let class = |c: char| (c.is_alphanumeric(), c.is_alphabetic());
                return class(x).cmp(&class(y)).then(far);
            }
        }
    }
}

/// An endpoint's models in the order they read best: few by name, many by maker first. Whether they have headings.
pub fn in_order(list: &mut [&EndpointModel]) -> bool {
    let headed = list.len() > FEW;
    let maker = |m: &EndpointModel| m.maker.clone().unwrap_or_default();
    list.sort_by(|a, b| {
        let first = if headed {
            by_name(&maker(a), &maker(b))
        } else {
            std::cmp::Ordering::Equal
        };
        first.then_with(|| by_name(&a.name, &b.name))
    });
    headed
}

// Setups.

/// "Claude and OpenAI": a setup by whom it runs on.
pub fn setup(s: &Setup) -> String {
    let names: Vec<&str> = s
        .companies
        .iter()
        .map(|c| {
            if c == "google" {
                "Google"
            } else {
                company_of(c)
            }
        })
        .collect();
    listed(&names)
}

pub fn names(models: &[SetupModel]) -> String {
    listed(&models.iter().map(|m| m.name.as_str()).collect::<Vec<_>>())
}

/// Where a sign-in's page comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum From {
    /// A computer of fleetd's, started for it.
    Computer,
    /// A machine of the workspace's own.
    Machine,
    /// The cloud itself.
    Server,
}

pub const WHY_COMPUTER: &str =
    "Signing in starts a private computer just for you, so it takes about 15 seconds.";

/// How a sign-in's wait stands `ms` after the press: what happens now, and how far the bar is. It never fills: the page
/// coming ends it.
pub fn wait(ms: f64, who: &str, from: From) -> (String, f32) {
    let typical = match from {
        From::Computer => 15_000.0,
        From::Machine => 3_000.0,
        From::Server => 1_500.0,
    };
    if ms >= typical {
        let more = 1.0 - (-(ms - typical) / 30_000.0).exp();
        return ("Still working…".into(), (0.9 + 0.07 * more) as f32);
    }
    let words = match from {
        From::Server => format!("Getting {who}'s sign-in link…"),
        From::Computer if ms < 10_000.0 => "Starting a computer for your sign-in…".into(),
        _ => format!("Opening {who}'s sign-in…"),
    };
    (words, (0.9 * ms.max(0.0) / typical) as f32)
}
