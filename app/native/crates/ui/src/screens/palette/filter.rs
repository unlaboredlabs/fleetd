//! What is typed in a chat's search, as words and filters, and the messages at hand that it finds. A filter is typed
//! (`from:lead`, `has:link`, `on:2026-10-14`, `before:…`, `after:…`) or picked, and becomes a chip once it is whole.
//!
//! The matching is the hub's (`hub/chat/find_rules.ts`), so that what stands on the key press is what its answer
//! begins with: a word matches a word's start, a "quoted phrase" its words in a row, accents and case don't count.

use link::calls::find::{Hit, Query};
use link::model::{Author, BotId, Message};
use link::said;
use rune::LocalTime;

/// A hit's line, in characters, and how much of it may stand before the first word found.
const LINE: usize = 160;
const BEFORE: usize = LINE / 3;
/// And in the list, whose line is narrower.
const NEAR: usize = 16;
/// What is looked at on a key press: the hub looks through the rest.
const AT_HAND: usize = 2000;
const PAGE: usize = 20;

#[derive(Clone, Debug, PartialEq)]
pub enum Who {
    Lead,
    Me,
    Person(String, String),
}

/// A day of the local calendar.
type Day = (i32, u32, u32);

#[derive(Clone, Debug, PartialEq)]
pub enum Chip {
    From(Who),
    /// In the hub's words.
    Has(&'static str),
    On(Day),
    Before(Day),
    After(Day),
}

const HAS: [(&str, &str, &[&str]); 5] = [
    ("link", "Links", &["link", "links"]),
    ("image", "Images", &["image", "images", "photo", "photos"]),
    ("file", "Files", &["file", "files"]),
    ("pr", "Pull requests", &["pr", "prs"]),
    ("pinned", "Pinned", &["pinned", "pin"]),
];

impl Chip {
    pub fn label(&self) -> String {
        match self {
            Chip::From(Who::Lead) => "From the bot".into(),
            Chip::From(Who::Me) => "From me".into(),
            Chip::From(Who::Person(_, name)) => format!("From {name}"),
            Chip::Has(what) => {
                let known = HAS.iter().find(|(has, ..)| has == what);
                known.map_or(*what, |(_, label, _)| label).into()
            }
            Chip::On(day) => named(*day),
            Chip::Before(day) => format!("Before {}", named(*day)),
            Chip::After(day) => format!("After {}", named(*day)),
        }
    }

    /// As it is typed.
    fn typed(&self) -> String {
        match self {
            Chip::From(Who::Lead) => "from:lead".into(),
            Chip::From(Who::Me) => "from:me".into(),
            Chip::From(Who::Person(_, name)) => format!("from:{}", name.to_lowercase()),
            Chip::Has(what) => format!("has:{what}"),
            _ => String::new(),
        }
    }

    /// One writer and one stretch of days at a time; what a message holds adds up.
    fn ousts(&self, other: &Chip) -> bool {
        use Chip::{After, Before, From, Has, On};
        match (self, other) {
            (Has(a), Has(b)) => a == b,
            (From(_), From(_)) | (On(_), On(_) | Before(_) | After(_)) => true,
            (Before(_), Before(_) | On(_)) | (After(_), After(_) | On(_)) => true,
            _ => false,
        }
    }
}

pub fn add(chips: &mut Vec<Chip>, chip: Chip) {
    chips.retain(|c| !chip.ousts(c));
    chips.push(chip);
}

/// The people `from:` can name, by id and name, and who is signed in.
pub struct People<'a> {
    pub all: &'a [(String, String)],
    pub me: &'a str,
}

/// A whole filter as its chip.
pub fn chip_of(word: &str, people: &People, now: i64) -> Option<Chip> {
    let (key, value) = word.split_once(':')?;
    let value = value.to_lowercase();
    match key.to_lowercase().as_str() {
        "from" if value == "lead" => Some(Chip::From(Who::Lead)),
        "from" if value == "me" && !people.me.is_empty() => Some(Chip::From(Who::Me)),
        "from" => {
            let first = |name: &str| name.split_whitespace().next().map(str::to_string);
            let named = |(_, name): &&(String, String)| name.to_lowercase() == value;
            let short = |(_, name): &&(String, String)| {
                first(&name.to_lowercase()).is_some_and(|n| n == value)
            };
            let all = people.all.iter();
            let one = all.clone().find(named).or(all.clone().find(short))?;
            Some(Chip::From(Who::Person(one.0.clone(), one.1.clone())))
        }
        "has" | "is" => {
            let known = HAS.iter().find(|(.., words)| words.contains(&&*value))?;
            Some(Chip::Has(known.0))
        }
        "on" | "during" => day_of(&value, now).map(Chip::On),
        "before" => day_of(&value, now).map(Chip::Before),
        "after" => day_of(&value, now).map(Chip::After),
        _ => None,
    }
}

/// The word being typed: what follows the last space.
pub fn last(text: &str) -> &str {
    text.rsplit(char::is_whitespace).next().unwrap_or_default()
}

/// The filters listed under the field: all of them while it is empty, else those the word being typed could become. A
/// word that merely begins like one ("fr") stays a word.
pub fn offers(text: &str, chips: &[Chip], people: &People) -> Vec<Chip> {
    let fresh = text.trim().is_empty() && chips.is_empty();
    let last = last(text).to_lowercase();
    if !fresh && !last.contains(':') {
        return Vec::new();
    }
    let mut out = vec![Chip::From(Who::Lead)];
    if !people.me.is_empty() {
        out.push(Chip::From(Who::Me));
    }
    if !fresh {
        let others = people.all.iter().filter(|(id, _)| id != people.me);
        out.extend(others.map(|(id, name)| Chip::From(Who::Person(id.clone(), name.clone()))));
    }
    out.extend(HAS.iter().map(|(has, ..)| Chip::Has(has)));
    let named = |c: &Chip| match (c, last.strip_prefix("from:")) {
        (Chip::From(Who::Person(_, name)), Some(typed)) => name.to_lowercase().contains(typed),
        _ => false,
    };
    out.retain(|c| (fresh || c.typed().starts_with(&last) || named(c)) && !chips.contains(c));
    out
}

pub fn query(bot: BotId, text: &str, chips: &[Chip], me: &str) -> Query {
    let mut q = Query {
        bot,
        words: text.trim().into(),
        ..Query::default()
    };
    for chip in chips {
        match chip {
            Chip::From(Who::Lead) => q.lead = true,
            Chip::From(Who::Me) => q.person = Some(me.into()),
            Chip::From(Who::Person(id, _)) => q.person = Some(id.clone()),
            Chip::Has(what) => q.has.push(what),
            Chip::On(day) => (q.since, q.until) = (Some(start(*day)), Some(start(next(*day)))),
            Chip::Before(day) => q.until = Some(start(*day)),
            Chip::After(day) => q.since = Some(start(next(*day))),
        }
    }
    q
}

/// "3 of 48", "48", "10,000+" for the field's end.
pub fn count(count: u64, more: bool, at: Option<usize>) -> String {
    let total = format!("{}{}", thousands(count), if more { "+" } else { "" });
    match at {
        _ if count == 0 => "No results".into(),
        Some(at) => format!("{} of {total}", thousands(at as u64 + 1)),
        None => total,
    }
}

fn thousands(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

fn date(at: i64) -> Day {
    let t = LocalTime::at(at);
    (t.year, t.month, t.day)
}

fn named((y, m, d): Day) -> String {
    format!("{d} {} {y}", crate::words::MONTHS[m as usize - 1])
}

/// The first moment of a local day.
fn start((y, m, d): Day) -> i64 {
    let utc = link::wire::Time::parse(&format!("{y:04}-{m:02}-{d:02}T00:00:00Z"));
    let utc = utc.map_or(0, |t| t.0);
    let ahead = |at: i64| i64::from(LocalTime::at(at).offset) * 1000;
    // The clock may have changed between the two guesses.
    utc - ahead(utc - ahead(utc))
}

fn next(day: Day) -> Day {
    date(start(day) + 36 * 3_600_000)
}

/// `today`, `yesterday` or a real `2026-10-14`.
fn day_of(text: &str, now: i64) -> Option<Day> {
    let today = date(now);
    match text {
        "today" => return Some(today),
        "yesterday" => return Some(date(start(today) - 12 * 3_600_000)),
        _ => {}
    }
    let mut parts = text.split('-');
    let mut part = |most: usize| {
        let p = parts.next().filter(|p| !p.is_empty() && p.len() <= most)?;
        p.bytes()
            .all(|b| b.is_ascii_digit())
            .then(|| p.parse::<u32>().ok())?
    };
    let day = (part(4).filter(|y| *y > 999)? as i32, part(2)?, part(2)?);
    if parts.next().is_some() || !(1..=12).contains(&day.1) || !(1..=31).contains(&day.2) {
        return None;
    }
    // 31 February is another day once it is a moment.
    (date(start(day)) == day).then_some(day)
}

/// One term: its words in a row, the last one only a start unless it was quoted.
struct Term {
    words: Vec<Vec<char>>,
    start: bool,
}

/// Small, without its accent; none for a mark that stands by itself.
fn fold(c: char) -> Option<char> {
    const PLAIN: [(char, &str); 20] = [
        ('a', "àáâãäåāăąǎ"),
        ('c', "çćĉċč"),
        ('d', "ď"),
        ('e', "èéêëēĕėęě"),
        ('g', "ĝğġģ"),
        ('h', "ĥ"),
        ('i', "ìíîïĩīĭįǐ"),
        ('j', "ĵ"),
        ('k', "ķ"),
        ('l', "ĺļľ"),
        ('n', "ñńņň"),
        ('o', "òóôõöōŏőǒ"),
        ('r', "ŕŗř"),
        ('s', "śŝşšș"),
        ('t', "ţťț"),
        ('u', "ùúûüũūŭůűųǔ"),
        ('w', "ŵ"),
        ('y', "ýÿŷ"),
        ('z', "źżž"),
        ('и', "й"),
    ];
    if c.is_ascii() {
        return Some(c.to_ascii_lowercase());
    }
    if ('\u{300}'..='\u{36f}').contains(&c) {
        return None;
    }
    let small = c.to_lowercase().next().unwrap_or(c);
    let plain = PLAIN.iter().find(|(_, all)| all.contains(small));
    Some(plain.map_or(small, |(plain, _)| *plain))
}

fn terms(typed: &str) -> Vec<Term> {
    let mut out = Vec::new();
    // Every other piece stands in quotes; one that isn't closed runs to the end.
    for (i, piece) in typed.split('"').enumerate() {
        let quoted = i % 2 == 1;
        let pieces: Vec<&str> = match quoted {
            true => vec![piece],
            false => piece.split_whitespace().collect(),
        };
        for piece in pieces {
            let folded: Vec<char> = piece.chars().filter_map(fold).collect();
            let words = folded.split(|c| !c.is_alphanumeric());
            let words: Vec<_> = words.filter(|w| !w.is_empty()).map(<[_]>::to_vec).collect();
            if !words.is_empty() {
                out.push(Term {
                    words,
                    start: !quoted,
                });
            }
        }
    }
    out
}

/// A text folded, each character with the bytes it came from.
#[derive(Default)]
struct Folded {
    chars: Vec<char>,
    from: Vec<(usize, usize)>,
}

impl Folded {
    fn read(&mut self, text: &str) {
        self.chars.clear();
        self.from.clear();
        for (at, c) in text.char_indices() {
            if let Some(f) = fold(c) {
                self.chars.push(f);
                self.from.push((at, at + c.len_utf8()));
            }
        }
    }

    /// Where the term that begins at `at` ends.
    fn ends(&self, term: &Term, mut at: usize) -> Option<usize> {
        let gap = |c: &char| !c.is_alphanumeric();
        for (i, word) in term.words.iter().enumerate() {
            if i > 0 {
                let between = self.chars[at..].iter().take_while(|c| gap(c)).count();
                if between == 0 {
                    return None;
                }
                at += between;
            }
            if !self.chars[at..].starts_with(word) {
                return None;
            }
            at += word.len();
        }
        (term.start || self.chars.get(at).is_none_or(gap)).then_some(at)
    }

    fn starts(&self) -> impl Iterator<Item = usize> {
        (0..self.chars.len()).filter(|&i| {
            self.chars[i].is_alphanumeric() && (i == 0 || !self.chars[i - 1].is_alphanumeric())
        })
    }

    fn has(&self, term: &Term) -> bool {
        self.starts().any(|at| self.ends(term, at).is_some())
    }

    /// In bytes, in order, those that meet as one.
    fn marks(&self, terms: &[Term]) -> Vec<(usize, usize)> {
        let mut out: Vec<(usize, usize)> = Vec::new();
        for at in self.starts() {
            let Some(end) = terms.iter().filter_map(|t| self.ends(t, at)).max() else {
                continue;
            };
            let (from, to) = (self.from[at].0, self.from[end - 1].1);
            match out.last_mut() {
                Some(last) if from <= last.1 => last.1 = last.1.max(to),
                _ => out.push((from, to)),
            }
        }
        out
    }
}

/// One line around the first word found, with the marks in it.
fn line(text: String, marks: Vec<(usize, usize)>) -> (String, Vec<(usize, usize)>) {
    let ends: Vec<usize> = text
        .char_indices()
        .map(|(at, _)| at)
        .chain([text.len()])
        .collect();
    let long = ends.len() - 1;
    if long <= LINE {
        return (text, marks);
    }
    let first = marks
        .first()
        .map_or(0, |m| ends.partition_point(|at| *at < m.0));
    let from = first.saturating_sub(BEFORE);
    let head = usize::from(from > 0);
    let mut take = (LINE - head).min(long - from);
    let cut = from + take < long;
    take -= usize::from(cut);
    let (lo, hi) = (ends[from], ends[from + take]);
    let lead = if head > 0 { "…" } else { "" };
    let out = format!("{lead}{}{}", &text[lo..hi], if cut { "…" } else { "" });
    let inside = marks.into_iter().filter(|(a, b)| *b > lo && *a < hi);
    let moved = |at: usize| at.clamp(lo, hi) - lo + lead.len();
    (out, inside.map(|(a, b)| (moved(a), moved(b))).collect())
}

fn holds(m: &Message, raw: &str, what: &str) -> bool {
    let digit = |rest: &str| rest.starts_with(|c: char| c.is_ascii_digit());
    let after = |mark: &str| {
        raw.match_indices(mark)
            .any(|(at, _)| digit(&raw[at + mark.len()..]))
    };
    match what {
        "link" => raw.match_indices("://").any(|(at, _)| {
            let ends = |s: &str| {
                at >= s.len() && raw.as_bytes()[at - s.len()..at].eq_ignore_ascii_case(s.as_bytes())
            };
            ends("http") || ends("https")
        }),
        "image" => !m.images.is_empty(),
        "file" => !m.files.is_empty(),
        "pr" => after("/pull/") || after("#"),
        _ => false,
    }
}

/// The newest of the messages at hand that answer `q`, as the hub would list them; none when only it can tell.
pub fn here(messages: &[Message], q: &Query) -> Vec<Hit> {
    if q.has.contains(&"pinned") {
        return Vec::new();
    }
    let terms = terms(&q.words);
    // Marks alone ask for nothing, there as here.
    let filtered = q.lead || q.person.is_some() || q.since.is_some() || q.until.is_some();
    if terms.is_empty() && !filtered && q.has.is_empty() {
        return Vec::new();
    }
    let mut folded = Folded::default();
    let mut out = Vec::new();
    // The hub's own, whole.
    let whole = messages.iter().rev().filter(|m| m.seq != 0);
    for m in whole.take(AT_HAND) {
        let wrote = match &q.person {
            Some(id) => m.person.as_ref().is_some_and(|p| p.id == *id),
            None => !q.lead || m.author == Author::Lead,
        };
        if !wrote || q.since.is_some_and(|at| m.at < at) || q.until.is_some_and(|at| m.at >= at) {
            continue;
        }
        let parts: String;
        let raw = match (&m.written, &m.parts[..]) {
            (Some(written), _) => written,
            (None, []) => &*m.text,
            (None, all) => {
                parts = all
                    .iter()
                    .map(|p| &*p.text)
                    .collect::<Vec<_>>()
                    .join("\n\n");
                &parts
            }
        };
        if !q.has.iter().all(|what| holds(m, raw, what)) {
            continue;
        }
        let shown = said::shown(raw);
        folded.read(&shown);
        if !terms.iter().all(|t| folded.has(t)) {
            continue;
        }
        let plain = said::plain(&shown);
        let mut shown = plain.split_whitespace().collect::<Vec<_>>().join(" ");
        folded.read(&shown);
        let marks = folded.marks(&terms);
        if shown.is_empty() {
            let image = m.images.first().map(|i| &i.name);
            let file = image.or(m.files.first().map(|f| &f.name));
            shown = file.cloned().unwrap_or_default();
        }
        if shown.is_empty() {
            continue;
        }
        let (text, marks) = line(shown, marks);
        out.push(Hit {
            id: m.id.clone(),
            seq: m.seq,
            at: m.at,
            author: match &m.author {
                Author::Lead => "lead".into(),
                Author::Human => "human".into(),
                Author::Agent => "agent".into(),
                Author::Other(who) => who.clone(),
            },
            by: m.by.clone(),
            person: m.person.as_ref().map(|p| (p.id.clone(), p.name.clone())),
            text,
            marks,
        });
        if out.len() == PAGE {
            break;
        }
    }
    out
}

/// A hit's line as it stands in the list, whose end is cut off: from a few words before the first one found, so that
/// it is in sight.
pub fn in_sight(hit: &Hit) -> (String, Vec<(usize, usize)>) {
    let whole = || (hit.text.clone(), hit.marks.clone());
    let Some((before, _)) = hit
        .marks
        .first()
        .and_then(|m| hit.text.split_at_checked(m.0))
    else {
        return whole();
    };
    let near = before.char_indices().rev().nth(NEAR - 1);
    let Some((from, _)) = near.filter(|(at, _)| *at > "…".len()) else {
        return whole();
    };
    // From a word's start, where there is one.
    let from = before[from..]
        .find(' ')
        .map_or(from, |space| from + space + 1);
    let moved = |at: usize| at - from + "…".len();
    let marks = hit.marks.iter().map(|m| (moved(m.0), moved(m.1)));
    (format!("…{}", &hit.text[from..]), marks.collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_792_400_587_195; // 19 October 2026

    fn people() -> Vec<(String, String)> {
        vec![
            ("p1".into(), "Ada Berg".into()),
            ("p2".into(), "Kim Lund".into()),
        ]
    }

    #[test]
    fn a_typed_filter_becomes_a_chip_once_it_is_whole() {
        let all = people();
        let who = People {
            all: &all,
            me: "p1",
        };
        let chip = |word: &str| chip_of(word, &who, NOW).map(|c| c.label());
        assert_eq!(chip("from:lead").as_deref(), Some("From the bot"));
        assert_eq!(chip("FROM:kim").as_deref(), Some("From Kim Lund"));
        assert_eq!(chip("is:photos").as_deref(), Some("Images"));
        assert_eq!(
            chip("before:2026-10-9").as_deref(),
            Some("Before 9 Oct 2026")
        );
        assert_eq!(
            chip("after:yesterday").as_deref(),
            Some("After 18 Oct 2026")
        );
        for not_yet in [
            "from:",
            "from:ki",
            "has:l",
            "on:2026-02-30",
            "on:2026-10",
            "http://a.b",
        ] {
            assert_eq!(chip(not_yet), None, "{not_yet}");
        }

        let labels = |text: &str, chips: &[Chip]| -> Vec<String> {
            offers(text, chips, &who).iter().map(Chip::label).collect()
        };
        assert_eq!(labels("", &[]).len(), 7);
        assert_eq!(labels("fr", &[]).len(), 0);
        assert_eq!(
            labels("deploy from:", &[]),
            ["From the bot", "From me", "From Kim Lund"]
        );
        assert_eq!(labels("from:lun", &[]), ["From Kim Lund"]);
        assert_eq!(labels("has:p", &[Chip::Has("pr")]), ["Pinned"]);

        // One writer and one stretch of days; what a message holds adds up.
        let mut chips = Vec::new();
        for word in [
            "from:me",
            "has:link",
            "after:2026-10-01",
            "before:2026-10-08",
            "has:pr",
            "from:lead",
        ] {
            add(&mut chips, chip_of(word, &who, NOW).unwrap());
        }
        let q = query(BotId::default(), " deploy ", &chips, "p1");
        assert!(q.lead && q.person.is_none() && q.words == "deploy");
        assert_eq!(q.has, ["link", "pr"]);
        assert_eq!(q.until.unwrap() - q.since.unwrap(), 6 * 86_400_000);
        add(&mut chips, chip_of("on:today", &who, NOW).unwrap());
        assert_eq!(chips.len(), 4);
    }

    #[test]
    fn what_is_at_hand_is_found_as_the_hub_finds_it() {
        let message = |seq: u64, text: &str| Message {
            id: format!("m{seq}"),
            seq,
            text: text.into(),
            at: NOW,
            ..Message::default()
        };
        let long = format!(
            "{} the **deploy** went out {}",
            "word ".repeat(60),
            "after ".repeat(60)
        );
        let all = [
            message(1, "Redeploy it"),
            message(2, "[Déployed](https://a.b/pull/7) to `staging`"),
            message(3, &long),
            message(4, "A build-and-deploy step"),
            Message {
                written: Some("> Which one?\n\nThis one".into()),
                ..message(5, "This one")
            },
        ];
        let found = |words: &str, has: &[&'static str]| -> Vec<Hit> {
            let words = words.into();
            here(
                &all,
                &Query {
                    words,
                    has: has.to_vec(),
                    ..Query::default()
                },
            )
        };
        let ids = |hits: &[Hit]| hits.iter().map(|h| h.seq).collect::<Vec<_>>();
        // A word's start, whatever its accents, the newest first.
        assert_eq!(ids(&found("deplo", &[])), [4, 3, 2]);
        assert_eq!(ids(&found("\"deploy\"", &[])), [4, 3]);
        assert_eq!(ids(&found("and-dep build", &[])), [4]);
        assert_eq!(ids(&found("", &["pr"])), [2]);
        // Marks alone are no words, and ask for nothing.
        for marks in ["\"", "#", "- ?"] {
            assert!(found(marks, &[]).is_empty(), "{marks}");
        }
        assert_eq!(ids(&found("\"", &["pr"])), [2]);
        // Words read across the marks among them, and a reply by its quote too.
        assert_eq!(ids(&found("\"deployed to staging\"", &[])), [2]);
        assert_eq!(ids(&found("\"which one\"", &[])), [5]);
        assert_eq!(found("this", &[])[0].text, "Which one? This one");
        let hits = found("deploy", &[]);
        let marked = |h: &Hit| {
            h.marks
                .iter()
                .map(|&(a, b)| h.text[a..b].to_string())
                .collect::<Vec<_>>()
        };
        assert_eq!(marked(&hits[2]), ["Déploy"]);
        assert_eq!(hits[2].text, "Déployed to staging");
        // One line that begins a little before the word.
        assert_eq!(
            (hits[1].text.chars().count(), marked(&hits[1])),
            (LINE, vec!["deploy".to_string()])
        );
        assert!(hits[1].text.starts_with('…') && hits[1].text.ends_with('…'));
        assert_eq!(count(12_345, true, Some(2)), "3 of 12,345+");
    }

    #[test]
    fn the_word_found_is_in_sight_however_far_into_the_line_it_is() {
        let shown = |text: &str, word: &str| {
            let at = text.find(word).expect("there");
            let hit = Hit {
                text: text.into(),
                marks: vec![(at, at + word.len())],
                ..Hit::default()
            };
            let (text, marks) = in_sight(&hit);
            assert_eq!(&text[marks[0].0..marks[0].1], word);
            text
        };
        let far = "…the receipt dates: the change is in src/checkout and één test";
        assert_eq!(shown(far, "checkout"), "…is in src/checkout and één test");
        assert_eq!(shown(far, "test"), "…and één test");
        assert_eq!(shown(far, "receipt"), far);
        assert_eq!(shown("ééééééééééééééééééééx", "x"), "…ééééééééééééééééx");
    }
}
