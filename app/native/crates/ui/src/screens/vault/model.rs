//! The vault in the person's words, nothing drawn: what each kind holds and how it is checked, the one quiet line of a
//! row, and a use of an item as a sentence. The rules are today's app's (vaultModel.ts). No value comes through here
//! but as the person types it into a form.

use link::calls::approvals::login::authenticator_problem;
use link::calls::vault::{Fields, Item, Kind, Outcome, Scope, Secret, Used, UsedBy, forget};
use link::model::BotId;
use rune::Icon;

use super::{countries, env};
use crate::{icons, words};

/// What a person keeps: the hub's kinds, and a token, which the hub has as a login with no website and only a password.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Sort {
    Login,
    Token,
    Card,
    Address,
    Env,
}

/// A field of a kind: the hub's name, its words, its input's key in a form, and whether it has several lines.
pub struct Field {
    pub key: &'static str,
    pub label: &'static str,
    pub input: &'static str,
    pub lines: bool,
}

macro_rules! one {
    ($key:literal, $label:literal) => {
        Field { key: $key, label: $label, input: concat!("vault.", $key), lines: false }
    };
}
macro_rules! lines {
    ($key:literal, $label:literal) => {
        Field { lines: true, ..one!($key, $label) }
    };
}

static LOGIN: [Field; 4] = [
    one!("username", "User name"),
    one!("password", "Password"),
    one!("totp", "Authenticator secret"),
    lines!("notes", "Notes"),
];
static TOKEN: [Field; 1] = [one!("password", "Token")];
static CARD: [Field; 4] = [
    one!("name", "Name on card"),
    one!("number", "Number"),
    one!("expiry", "Expires"),
    one!("cvc", "Security code"),
];
static ADDRESS: [Field; 10] = [
    one!("name", "Full name"),
    one!("organization", "Company"),
    one!("line1", "Street"),
    one!("line2", "Apartment, suite"),
    one!("postalCode", "Postal code"),
    one!("city", "City"),
    one!("region", "State or region"),
    one!("country", "Country"),
    one!("phone", "Phone"),
    one!("email", "Email"),
];
static ENV: [Field; 1] = [lines!("value", "Value")];

impl Sort {
    /// What the team's page adds and filters.
    pub const TEAM: [Sort; 4] = [Sort::Login, Sort::Token, Sort::Card, Sort::Address];

    pub fn of(it: &Item) -> Sort {
        match it.kind {
            Kind::Login if is_token(it) => Sort::Token,
            Kind::Card => Sort::Card,
            Kind::Address => Sort::Address,
            Kind::Env => Sort::Env,
            Kind::Login | Kind::Other(_) => Sort::Login,
        }
    }

    pub fn kind(self) -> Kind {
        match self {
            Sort::Login | Sort::Token => Kind::Login,
            Sort::Card => Kind::Card,
            Sort::Address => Kind::Address,
            Sort::Env => Kind::Env,
        }
    }

    pub fn one(self) -> &'static str {
        ["Login", "Token", "Card", "Address", "Variable"][self as usize]
    }

    pub fn many(self) -> &'static str {
        ["Logins", "Tokens", "Cards", "Addresses", "Variables"][self as usize]
    }

    pub fn icon(self) -> &'static Icon {
        match self {
            Sort::Login => &icons::KEY_ROUND,
            Sort::Token => &icons::KEY_SQUARE,
            Sort::Card => &icons::CREDIT_CARD,
            Sort::Address => &icons::MAP_PIN,
            Sort::Env => &icons::BRACES,
        }
    }

    pub fn fields(self) -> &'static [Field] {
        match self {
            Sort::Login => &LOGIN,
            Sort::Token => &TOKEN,
            Sort::Card => &CARD,
            Sort::Address => &ADDRESS,
            Sort::Env => &ENV,
        }
    }

    /// What an edit may take away; the rest is only ever replaced.
    pub fn clearable(self, key: &str) -> bool {
        match self {
            Sort::Login => true,
            Sort::Card => matches!(key, "name" | "cvc"),
            Sort::Address => !matches!(key, "line1" | "city" | "country"),
            Sort::Token | Sort::Env => false,
        }
    }

    /// The hub's own names of a kind's fields: a card's expiry is its month and its year.
    pub fn sealed(self) -> Vec<&'static str> {
        match self {
            Sort::Card => vec!["name", "number", "month", "year", "cvc"],
            _ => self.fields().iter().map(|f| f.key).collect(),
        }
    }
}

fn is_token(it: &Item) -> bool {
    let has = |all: &[String], key: &str| all.iter().any(|f| f == key);
    let only = |all: &Vec<String>| {
        has(all, "password") && !has(all, "username") && !has(all, "totp")
    };
    it.meta.sites.is_empty() && it.meta.fields.as_ref().is_some_and(only)
}

/// The fields an item has, as far as the hub says.
pub fn present(it: &Item) -> Vec<&'static Field> {
    let has = |f: &&Field| {
        let Some(all) = &it.meta.fields else { return true };
        let there = |key: &str| all.iter().any(|k| k == key);
        there(f.key) || f.key == "expiry" && (there("month") || there("year"))
    };
    Sort::of(it).fields().iter().filter(has).collect()
}

pub fn is_secret(it: &Item) -> bool {
    it.kind == Kind::Env && it.meta.secret != Some(false)
}

/// Kept from before the workspace had a vault, for this person alone; nothing uses it until it is moved.
pub fn set_aside(it: &Item, team: bool) -> bool {
    team && it.scope == Scope::Person
}

/// Whether a page lists it: a bot's has its variables and its orders', the team's everything else.
pub fn on_page(it: &Item, bot: bool, team: bool) -> bool {
    let own = it.kind == Kind::Env && matches!(it.scope, Scope::Project | Scope::Order);
    !set_aside(it, team) && own == bot
}

/// A variable by its name, all else by its label. One that is written to a file has a name of the hub's own: never shown.
pub fn title(it: &Item) -> &str {
    let named = it.kind == Kind::Env && it.meta.sink.is_none();
    it.env.as_deref().filter(|_| named).unwrap_or(&it.label)
}

pub fn line(it: &Item) -> String {
    match Sort::of(it) {
        Sort::Token => "Token".into(),
        Sort::Login => match &it.meta.sites[..] {
            [] => "No site".into(),
            [one] => one.clone(),
            [first, more @ ..] => format!("{first} +{}", more.len()),
        },
        Sort::Card => {
            let brand = brand_name(it.meta.brand.as_deref());
            let last4 = it.meta.last4.as_deref().filter(|l| !l.is_empty());
            last4.map_or(brand.into(), |last4| format!("{brand} ••{last4}"))
        }
        Sort::Address => {
            let country = it.meta.country.as_deref().filter(|c| !c.is_empty());
            country.map_or("Address", countries::name).into()
        }
        Sort::Env if is_secret(it) => "Secret".into(),
        Sort::Env => it.value.as_ref().map_or(String::new(), |v| v.0.clone()),
    }
}

/// The places of the rows a page lists: of this kind, holding these words, by kind and then by name.
pub fn shown(all: &[Item], only: Option<Sort>, query: &str, on: impl Fn(&Item) -> bool) -> Vec<usize> {
    let words = query.trim().to_lowercase();
    let has = |it: &Item| {
        words.is_empty()
            || [title(it), &line(it), &it.meta.sites.join(" ")]
                .join(" ")
                .to_lowercase()
                .contains(&words)
    };
    let kept = |it: &Item| on(it) && only.is_none_or(|o| o == Sort::of(it)) && has(it);
    let mut out: Vec<_> = (0..all.len()).filter(|i| kept(&all[*i])).collect();
    out.sort_by_cached_key(|i| (Sort::of(&all[*i]), title(&all[*i]).to_lowercase()));
    out
}

// Cards.

pub fn brand_of(digits: &str) -> Option<&'static str> {
    let first = |n: usize| digits.get(..n).and_then(|d| d.parse::<u32>().ok()).unwrap_or(0);
    let (two, three, four) = (first(2), first(3), first(4));
    Some(match () {
        () if digits.starts_with('4') => "visa",
        () if (51..=55).contains(&two) || (222..=271).contains(&three) || four == 2720 => "mastercard",
        () if two == 34 || two == 37 => "amex",
        () if four == 6011 || two == 65 || (644..=649).contains(&three) => "discover",
        () if (353..=358).contains(&three) || four == 3528 || four == 3529 => "jcb",
        () if (300..=305).contains(&three) || two == 36 || two == 38 => "diners",
        () if two == 62 => "unionpay",
        () => return None,
    })
}

pub fn brand_name(brand: Option<&str>) -> &'static str {
    match brand {
        Some("visa") => "Visa",
        Some("mastercard") => "Mastercard",
        Some("amex") => "Amex",
        Some("discover") => "Discover",
        Some("diners") => "Diners Club",
        Some("jcb") => "JCB",
        Some("unionpay") => "UnionPay",
        _ => "Card",
    }
}

pub fn luhn(digits: &str) -> bool {
    let value = |(i, c): (usize, u8)| match u32::from(c - b'0') * if i % 2 == 1 { 2 } else { 1 } {
        d @ 10.. => d - 9,
        d => d,
    };
    (12..=19).contains(&digits.len())
        && digits.bytes().all(|c| c.is_ascii_digit())
        && digits.bytes().rev().enumerate().map(value).sum::<u32>() % 10 == 0
}

/// A number as it is printed on its card.
pub fn grouped(number: &str) -> Secret {
    let digits = digits(number);
    let groups: &[usize] = match brand_of(digits.words()) {
        Some("amex") => &[4, 6, 5],
        _ => &[4, 4, 4, 4, 3],
    };
    let mut out = String::with_capacity(24);
    let mut rest = digits.words();
    for size in groups {
        let (group, after) = rest.split_at((*size).min(rest.len()));
        if !group.is_empty() && !out.is_empty() {
            out.push(' ');
        }
        out.push_str(group);
        rest = after;
    }
    Secret::from(out)
}

fn digits(typed: &str) -> Secret {
    let mut out = String::with_capacity(typed.len());
    out.extend(typed.chars().filter(char::is_ascii_digit));
    Secret::from(out)
}

/// "0428", "04/28", "4/2028": the month and the year in four digits.
pub fn expiry(typed: &str) -> Option<(u32, u32)> {
    let typed = typed.trim();
    let number = |s: &str| s.bytes().all(|c| c.is_ascii_digit()).then(|| s.parse().ok()).flatten();
    let (month, year) = match typed.find(|c: char| !c.is_ascii_digit()) {
        None if typed.len() == 4 => typed.split_at(2),
        None => return None,
        Some(at) => {
            let (month, rest) = typed.split_at(at);
            let rest = rest.trim_start();
            (month, rest.strip_prefix(['/', '-', '.']).unwrap_or(rest).trim_start())
        }
    };
    if !(1..=2).contains(&month.len()) || !matches!(year.len(), 2 | 4) {
        return None;
    }
    let (month, long, year): (u32, _, u32) = (number(month)?, year.len() == 4, number(year)?);
    (1..=12).contains(&month).then_some((month, if long { year } else { 2000 + year }))
}

// Websites.

/// A pasted address cut to its site: no scheme, no name before it, no path, no port, no `www.`.
pub fn host(typed: &str) -> Option<String> {
    let mut site = typed.trim().to_lowercase();
    if let Some((scheme, rest)) = site.split_once("://") {
        let word = |c: char| c.is_ascii_alphanumeric() || "+.-".contains(c);
        if scheme.starts_with(|c: char| c.is_ascii_alphabetic()) && scheme.chars().all(word) {
            site = rest.to_string();
        }
    }
    let end = site.find(['/', '?', '#']).unwrap_or(site.len());
    let site = &site[..end];
    let site = site.split_once('@').map_or(site, |(_, rest)| rest);
    let ported = site.rsplit_once(':').filter(|(_, port)| {
        !port.is_empty() && port.bytes().all(|c| c.is_ascii_digit())
    });
    let site = ported.map_or(site, |(site, _)| site);
    let site = site.strip_suffix('.').unwrap_or(site);
    let site = site.strip_prefix("www.").unwrap_or(site);
    let part = |p: &str| {
        !p.is_empty()
            && !p.starts_with('-')
            && !p.ends_with('-')
            && p.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
    };
    // The hub refuses one with no dot.
    (site.contains('.') && site.split('.').all(part)).then(|| site.to_string())
}

/// The sites typed one per line, or the first that isn't one.
pub fn sites(typed: &str) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for part in typed.split(['\n', ',']).map(str::trim).filter(|p| !p.is_empty()) {
        let site = host(part).ok_or_else(|| format!("{part} isn't a website."))?;
        if !out.contains(&site) {
            out.push(site);
        }
    }
    Ok(out)
}

// Forms.

/// The hub's longest name of an item.
const LABEL_MAX: usize = 120;

/// A form as it stands.
pub struct Draft<'a> {
    pub sort: Sort,
    /// It changes an item there is: a field left empty stays as it is.
    pub editing: bool,
    pub label: &'a str,
    pub sites: &'a str,
    /// A variable's name.
    pub name: &'a str,
    pub secret: bool,
    /// The variable was plain: its form holds its value, so an emptied one is a value too.
    pub plain_before: bool,
    pub cleared: &'a [&'static str],
    pub fields: &'a [(&'static str, &'a str)],
}

/// What a form says, checked: only the fields that were typed.
#[derive(Debug)]
pub struct Checked {
    pub label: String,
    pub sites: Vec<String>,
    pub fields: Fields,
}

/// `(year, month)` is today's.
pub fn check(d: &Draft, today: (u32, u32)) -> Result<Checked, String> {
    let typed = |key: &str| {
        let found = d.fields.iter().find(|(name, _)| *name == key);
        found.map_or("", |(_, value)| *value)
    };
    let mut fields = Fields::default();
    let mut label = d.label.trim().to_string();
    let mut sites = Vec::new();
    match d.sort {
        Sort::Login => {
            sites = self::sites(d.sites)?;
            if !d.editing && sites.is_empty() {
                return Err("Add the website it signs in to.".into());
            }
            let user = typed("username").trim();
            // Kept as it was typed: spaces may be part of it.
            let password = typed("password");
            if !d.editing && user.is_empty() && password.trim().is_empty() {
                return Err("Add a user name or a password.".into());
            }
            if let Some(why) = authenticator_problem(typed("totp")) {
                return Err(why.into());
            }
            let mut totp = String::with_capacity(typed("totp").len());
            totp.extend(typed("totp").chars().filter(|c| !c.is_whitespace()));
            let all = [
                ("username", user),
                ("password", password),
                ("totp", &totp),
                ("notes", typed("notes").trim()),
            ];
            for (key, value) in all.into_iter().filter(|(_, v)| !v.is_empty()) {
                fields.put(key, value);
            }
            forget(&mut totp);
            if label.is_empty() {
                label = sites.first().cloned().unwrap_or_default();
            }
        }
        Sort::Token => {
            let token = typed("password").trim();
            if !d.editing && token.is_empty() {
                return Err("Paste the token.".into());
            }
            if token.contains(['\r', '\n']) {
                return Err("A token is one line.".into());
            }
            if !token.is_empty() {
                fields.put("password", token);
            }
        }
        Sort::Card => {
            let number = digits(typed("number"));
            let number = number.words();
            let brand = brand_of(number);
            if !number.is_empty() || !d.editing {
                if !luhn(number) {
                    return Err("That card number doesn't look right.".into());
                }
                fields.put("number", number);
            }
            let when = typed("expiry").trim();
            if !when.is_empty() || !d.editing {
                let (month, year) = expiry(when).ok_or("Type the expiry as MM/YY.")?;
                if (year, month) < today {
                    return Err("That card has expired.".into());
                }
                fields.put("month", &format!("{month:02}"));
                fields.put("year", &year.to_string());
            }
            let cvc = typed("cvc").trim();
            if !cvc.is_empty() || !d.editing {
                let long = match brand {
                    Some("amex") => 4..=4,
                    _ => 3..=4,
                };
                if !long.contains(&cvc.len()) || !cvc.bytes().all(|c| c.is_ascii_digit()) {
                    return Err("The security code is the 3 or 4 digits on the card.".into());
                }
                fields.put("cvc", cvc);
            }
            let name = typed("name").trim();
            if !name.is_empty() {
                fields.put("name", name);
            }
            if label.is_empty() && !d.editing {
                label = format!("{} ••{}", brand_name(brand), &number[number.len() - 4..]);
            }
        }
        Sort::Address => {
            for field in &ADDRESS {
                let value = typed(field.key).trim();
                if !value.is_empty() && field.key != "country" {
                    fields.put(field.key, value);
                }
            }
            let country = typed("country").trim();
            if !country.is_empty() {
                if country.len() != 2 || !country.bytes().all(|c| c.is_ascii_alphabetic()) {
                    let says = "Type the country as its two-letter code, like DE or US.";
                    return Err(says.into());
                }
                fields.put("country", &country.to_uppercase());
            }
            let missing = |key| typed(key).trim().is_empty();
            if !d.editing && ["line1", "city", "country"].into_iter().any(missing) {
                return Err("Add the street, city and country.".into());
            }
            sites = self::sites(d.sites)?;
            if label.is_empty() && !d.editing {
                label = "Home".into();
            }
        }
        Sort::Env => {
            let name = d.name.trim();
            if !d.editing {
                if let Some(why) = env::name_problem(name) {
                    return Err(why);
                }
                if name.len() > LABEL_MAX {
                    return Err("A variable's name is up to 120 characters here.".into());
                }
            }
            // Kept as it was typed. An edited secret's form never held its value: empty there keeps it.
            let value = typed("value");
            if let Some(why) = env::value_problem(value, d.secret && !d.editing) {
                return Err(why.into());
            }
            if !value.is_empty() || (!d.secret && (!d.editing || d.plain_before)) {
                fields.put("value", value);
            }
            if !name.is_empty() {
                label = name.to_string();
            }
        }
    }
    if label.is_empty() {
        return Err("Give it a name.".into());
    }
    if d.sort != Sort::Env && label.encode_utf16().count() > LABEL_MAX {
        return Err("A name is up to 120 characters.".into());
    }
    if d.editing {
        for key in d.cleared.iter().filter(|key| d.sort.clearable(key)) {
            fields.put(key, "");
        }
    }
    Ok(Checked { label, sites, fields })
}

// What used an item.

fn action(e: &Used) -> String {
    let refused = e.outcome == Outcome::Refused;
    let known = match (e.action.as_str(), refused) {
        ("fill", true) | ("fill_refused", _) => "Fill",
        ("fill", false) => "Filled",
        ("reveal", true) | ("reveal_refused", _) => "Show",
        ("reveal", false) => "Shown",
        ("inject", _) => "Given to an agent",
        ("deliver", _) => "Sent to a machine",
        ("create", _) => "Added",
        ("update", _) => "Changed",
        ("delete", _) => "Deleted",
        ("restore", _) => "Restored",
        ("share", _) => "Shared",
        ("unshare", _) => "No longer shared",
        ("import", _) => "Imported from 1Password",
        ("purchase", _) => "Paid",
        ("rotate", _) => "Key rotated",
        ("unlock", _) => "Vault unlocked",
        ("adopt", _) => "Moved into the vault",
        (other, _) => return sentence(&other.replace('_', " ")),
    };
    known.into()
}

pub fn sentence(words: &str) -> String {
    let mut letters = words.chars();
    let first = letters.next().map(|c| c.to_uppercase().to_string());
    first.unwrap_or_default() + letters.as_str()
}

/// One use of an item, whose outcome stands beside it: what happened, and under it where, for whom and why not. `bot` names a bot.
pub fn use_of(e: &Used, bot: impl Fn(&BotId) -> Option<String>) -> (String, String) {
    let mut what = action(e);
    if matches!(e.action.as_str(), "share" | "unshare") && !e.data.to.is_empty() {
        let named = |to: &String| {
            let (machine, project) = to.split_once('/').unwrap_or(("", to));
            let id = BotId {
                machine: machine.into(),
                project: project.into(),
            };
            bot(&id).unwrap_or("a bot".into())
        };
        let all = e.data.to.iter().any(|to| to == "*");
        let to = if all { "all bots".into() } else { and(e.data.to.iter().map(named).collect()) };
        what = format!("{what} with {to}");
    }
    if e.outcome == Outcome::Pending {
        what.push('…');
    }
    let id = e.machine.clone().zip(e.project.clone());
    let id = id.map(|(machine, project)| BotId { machine, project });
    let field = match &e.data.fields[..] {
        [one] => Some(field_words(one).to_string()),
        _ => None,
    };
    // The agent's own id says nothing to a person.
    let by = e.data.by.as_deref().map(|by| by.strip_prefix("human:").unwrap_or(by).to_string());
    let by = if e.task.is_some() { Some("an agent".into()) } else { by };
    let failed = matches!(e.outcome, Outcome::Refused | Outcome::Failed);
    let why = e.data.message.clone().filter(|_| failed);
    let parts = [e.data.site.clone(), field, id.as_ref().and_then(bot), by, why];
    let parts: Vec<_> = parts.into_iter().flatten().filter(|p| !p.is_empty()).collect();
    (what, parts.join(" · "))
}

/// The hub's name of a field, in the words its form has.
fn field_words(key: &str) -> &str {
    let all = [&LOGIN[..], &CARD, &ADDRESS, &ENV];
    let found = all.into_iter().flatten().find(|f| f.key == key);
    found.map_or(key, |f| f.label)
}

/// "a, b and c".
pub fn and(mut all: Vec<String>) -> String {
    match all.pop() {
        Some(last) if all.is_empty() => last,
        Some(last) => format!("{} and {last}", all.join(", ")),
        None => String::new(),
    }
}

pub fn used_by(by: &UsedBy, bot: impl Fn(&BotId) -> Option<String>) -> String {
    match by {
        UsedBy::Own => "This bot".into(),
        UsedBy::All => "All bots".into(),
        UsedBy::Bots(bots) => and(bots.iter().map(|b| bot(b).unwrap_or("a bot".into())).collect()),
    }
}

/// When it was used: with the clock for the last days.
pub fn moment(at: i64, now: i64, h24: bool) -> String {
    match words::day(now) - words::day(at) {
        ..=1 => words::day_line(at, now, h24),
        2..=6 => format!("{} {}", words::weekday(at), words::clock(at, h24)),
        _ => words::when(at, now, h24),
    }
}

/// "1 item", "2 items".
pub fn count(n: usize, one: &str) -> String {
    format!("{n} {one}{}", if n == 1 { "" } else { "s" })
}

#[cfg(test)]
mod tests {
    use link::json::Json;
    use link::wire::Wire;

    use super::*;

    /// As the hub sends it.
    fn read<T: Wire>(json: &str) -> T {
        Json::parse_str(json).and_then(T::wire).expect(json)
    }

    fn item(kind: &str, label: &str, more: &str) -> Item {
        read(&format!(r#"{{"itemId":"v1","kind":"{kind}","label":"{label}","scope":"hub","canEdit":true,"canReveal":true,{more}}}"#))
    }

    fn login(label: &str, fields: &str, sites: &str) -> Item {
        item("login", label, &format!(r#""meta":{{"fields":[{fields}],"sites":[{sites}],"source":{{}}}}"#))
    }

    fn draft(sort: Sort) -> Draft<'static> {
        Draft {
            sort,
            editing: false,
            label: "",
            sites: "",
            name: "",
            secret: true,
            plain_before: false,
            cleared: &[],
            fields: &[],
        }
    }

    fn names(it: &Checked) -> Vec<&'static str> {
        it.fields.names().collect()
    }

    const TODAY: (u32, u32) = (2026, 12);

    fn wrong(d: Draft) -> String {
        check(&d, TODAY).expect_err("it says what is wrong")
    }

    #[test]
    fn a_login_with_only_a_password_and_no_site_is_a_token() {
        let token = login("Linear", r#""password""#, "");
        assert_eq!((Sort::of(&token), line(&token)), (Sort::Token, "Token".into()));
        for it in [
            login("x", r#""password","username""#, ""),
            login("x", r#""password""#, r#""a.com""#),
            item("login", "x", r#""meta":{"source":{}}"#),
        ] {
            assert_eq!(Sort::of(&it), Sort::Login);
        }
        assert_eq!(line(&login("x", "", r#""a.com","b.com","c.com""#)), "a.com +2");
        assert_eq!(line(&login("x", "", "")), "No site");
    }

    #[test]
    fn a_row_says_what_an_item_is_and_never_a_secret() {
        let card = item("card", "Work", r#""meta":{"brand":"visa","last4":"4242","source":{}}"#);
        assert_eq!(line(&card), "Visa ••4242");
        assert_eq!(line(&item("address", "Home", r#""meta":{"country":"DE","source":{}}"#)), "Germany");
        let mut var = item("env", "KEY", r#""value":"made-up","meta":{"source":{}}"#);
        assert_eq!(line(&var), "Secret", "even were the hub to send it");
        var.meta.secret = Some(false);
        assert_eq!(line(&var), "made-up");
        var.env = Some("KEY".into());
        assert_eq!(title(&var), "KEY");
        let sink = r#""envName":"FLEETD_FILE_1","meta":{"source":{},"sink":{"kind":"file","machineId":"m","path":"~/.npmrc"}}"#;
        assert_eq!(title(&item("env", "npm token", sink)), "npm token", "the hub's own name is not a person's");
    }

    #[test]
    fn a_list_is_by_kind_then_name_and_finds_by_site() {
        let user = r#""username""#;
        let all = [
            item("address", "Home", r#""meta":{"source":{}}"#),
            login("shop", user, r#""store.example""#),
            login("Bank", user, r#""bank.example""#),
        ];
        let names = |only, query| {
            let found = shown(&all, only, query, |_| true);
            found.into_iter().map(|i| all[i].label.as_str()).collect::<Vec<_>>()
        };
        assert_eq!(names(None, ""), ["Bank", "shop", "Home"]);
        assert_eq!(names(Some(Sort::Address), ""), ["Home"]);
        assert_eq!(names(None, " STORE.ex "), ["shop"]);
        assert!(names(Some(Sort::Address), "store").is_empty());
    }

    #[test]
    fn a_bots_page_has_its_variables_and_the_teams_the_rest() {
        let of = |kind, scope| Item { scope, ..item(kind, "x", r#""meta":{"source":{}}"#) };
        let own = of("env", Scope::Project);
        assert!(on_page(&own, true, true) && !on_page(&own, false, true));
        let team = of("login", Scope::Hub);
        assert!(on_page(&team, false, true) && !on_page(&team, true, true));
        let kept = of("env", Scope::Person);
        assert!(set_aside(&kept, true) && !on_page(&kept, false, true));
        assert!(on_page(&kept, false, false), "an older workspace has no team vault to move it to");
    }

    #[test]
    fn a_card_number_is_told_by_its_brand_and_its_sum() {
        for (number, brand) in [
            ("4242424242424242", Some("visa")),
            ("5555555555554444", Some("mastercard")),
            ("2223003122003222", Some("mastercard")),
            ("378282246310005", Some("amex")),
            ("6011111111111117", Some("discover")),
            ("3530111333300000", Some("jcb")),
            ("30569309025904", Some("diners")),
            ("6200000000000005", Some("unionpay")),
            ("9999", None),
        ] {
            assert_eq!(brand_of(number), brand, "{number}");
            assert_eq!(luhn(number), brand.is_some(), "{number}");
        }
        assert!(!luhn("4242424242424241"));
        assert_eq!(grouped("4242-4242 42424242").words(), "4242 4242 4242 4242");
        assert_eq!(grouped("378282246310005").words(), "3782 822463 10005");
        assert_eq!(grouped("").words(), "");
    }

    #[test]
    fn an_expiry_is_read_however_it_is_typed() {
        for typed in ["0428", "04/28", "4/2028", " 04 / 28 ", "4-28", "04.2028"] {
            assert_eq!(expiry(typed), Some((4, 2028)), "{typed}");
        }
        for typed in ["", "13/28", "00/28", "4", "04/2", "04/28/1", "april"] {
            assert_eq!(expiry(typed), None, "{typed}");
        }
    }

    #[test]
    fn a_pasted_address_is_cut_to_its_site() {
        for typed in ["shop.example", "https://www.Shop.example/login?x=1", "me@shop.example:8443", "shop.example."] {
            assert_eq!(host(typed).as_deref(), Some("shop.example"), "{typed}");
        }
        for typed in ["", "localhost", "a b.com", "-a.com", "a..com", "https://"] {
            assert_eq!(host(typed), None, "{typed}");
        }
        assert_eq!(sites("a.com\nb.com, a.com\n").unwrap(), ["a.com", "b.com"]);
        assert_eq!(sites("a.com\nnope").unwrap_err(), "nope isn't a website.");
    }

    #[test]
    fn a_form_says_what_is_missing() {
        assert_eq!(wrong(draft(Sort::Login)), "Add the website it signs in to.");
        let d = Draft { sites: "a.com", ..draft(Sort::Login) };
        assert_eq!(wrong(d), "Add a user name or a password.");
        assert_eq!(wrong(draft(Sort::Token)), "Paste the token.");
        let d = Draft { fields: &[("password", "made\nup")], ..draft(Sort::Token) };
        assert_eq!(wrong(d), "A token is one line.");
        let d = Draft { fields: &[("password", "made-up")], ..draft(Sort::Token) };
        assert_eq!(wrong(d), "Give it a name.");
        assert_eq!(wrong(draft(Sort::Card)), "That card number doesn't look right.");
        const OLD: &[(&str, &str)] = &[("number", "4242424242424242"), ("expiry", "11/26"), ("cvc", "123")];
        assert_eq!(wrong(Draft { fields: OLD, ..draft(Sort::Card) }), "That card has expired.");
        const AMEX: &[(&str, &str)] = &[("number", "378282246310005"), ("expiry", "12/26"), ("cvc", "123")];
        let says = "The security code is the 3 or 4 digits on the card.";
        assert_eq!(wrong(Draft { fields: AMEX, ..draft(Sort::Card) }), says);
        assert_eq!(wrong(draft(Sort::Address)), "Add the street, city and country.");
        let d = Draft { fields: &[("country", "Germany")], ..draft(Sort::Address) };
        assert_eq!(wrong(d), "Type the country as its two-letter code, like DE or US.");
        assert!(!wrong(Draft { name: "2X", ..draft(Sort::Env) }).is_empty());
    }

    #[test]
    fn what_is_saved_is_only_what_was_typed() {
        const CARD: &[(&str, &str)] = &[("number", "4242 4242 4242 4242"), ("expiry", "1/27"), ("cvc", " 123 ")];
        let card = check(&Draft { fields: CARD, ..draft(Sort::Card) }, TODAY).unwrap();
        assert_eq!(card.label, "Visa ••4242");
        assert_eq!(names(&card), ["number", "month", "year", "cvc"]);
        assert!(!format!("{card:?}").contains("4242 4242") && !format!("{:?}", card.fields).contains("123"));

        let login = Draft { sites: "https://a.com/x", fields: &[("password", " p ")], ..draft(Sort::Login) };
        let login = check(&login, TODAY).unwrap();
        assert_eq!((login.label.as_str(), &login.sites[..]), ("a.com", &["a.com".to_string()][..]));

        // An edit that types nothing changes nothing; one that clears sends an empty value, where it may.
        let edit = Draft { editing: true, label: "Work", cleared: &["cvc", "number"], ..draft(Sort::Card) };
        assert_eq!(names(&check(&edit, TODAY).unwrap()), ["cvc"]);
        let edit = Draft { editing: true, name: "KEY", ..draft(Sort::Env) };
        assert!(check(&edit, TODAY).unwrap().fields.is_empty(), "the secret stays");
        let edit = Draft { editing: true, name: "KEY", secret: false, plain_before: true, ..draft(Sort::Env) };
        assert_eq!(names(&check(&edit, TODAY).unwrap()), ["value"], "emptied on purpose");
    }

    #[test]
    fn a_use_reads_as_a_sentence_without_internal_names() {
        let bot = |id: &BotId| (id.project == "shop").then(|| "Shop".to_string());
        let says = |more: &str| use_of(&read(&format!(r#"{{"n":1,"atMs":1,{more}}}"#)), bot);
        let fill = r#""action":"fill","outcome":"ok","machineId":"devbox","projectId":"shop","taskId":"T9","data":{"site":"a.com","fields":["password"]}"#;
        assert_eq!(says(fill), ("Filled".into(), "a.com · Password · Shop · an agent".into()));
        let refused = r#""action":"reveal","outcome":"refused","data":{"by":"human:Sam","message":"Not yours."}"#;
        assert_eq!(says(refused), ("Show".into(), "Sam · Not yours.".into()));
        let shared = r#""action":"share","outcome":"ok","data":{"to":["devbox/shop","devbox/gone"]}"#;
        assert_eq!(says(shared).0, "Shared with Shop and a bot");
        assert_eq!(says(r#""action":"key_moved","outcome":"failed","data":{}"#).0, "Key moved");
    }
}
