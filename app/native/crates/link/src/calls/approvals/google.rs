//! What a call a bot sends through Google does: who gets it and what it says, read from the exact input it runs with,
//! never from the bot's own words. Only fleetd's own tools, whose arguments are known; the same words as today's app
//! (`app/desktop/src/shared/googleAsk.ts`), whose cases the tests are.

use super::value::Value;
use super::zone::{Zone, civil, days, weekday};

/// What the hub looked up beside the call: the mail, the event or the file the input names by its id alone.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Looked {
    pub title: String,
    pub from: Option<String>,
    pub folder: bool,
    pub start: Option<String>,
    pub end: Option<String>,
    pub timezone: Option<String>,
    pub location: Option<String>,
    pub guests: Option<Vec<String>>,
    pub more_guests: bool,
    /// Everyone a saved draft goes to, copies included, and what it says.
    pub to: Option<Vec<String>>,
    pub text: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Mail,
    Reply,
    Event,
    Change,
    Share,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum App {
    Gmail,
    Calendar,
    Drive,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Field {
    pub label: &'static str,
    /// Exactly as sent, or as Google has it: one text, or each address of a list.
    pub values: Vec<String>,
    /// The mail a reply answers: who wrote it.
    pub from: Option<String>,
    /// fleetd's own words: what couldn't be looked up, or what a change does.
    pub note: Option<String>,
}

/// A day as its tile shows it: `Tue`, `3`, `Feb 2026`.
#[derive(Clone, Debug, PartialEq)]
pub struct Day {
    pub weekday: &'static str,
    pub day: String,
    pub month: String,
}

/// An event's time: its tile, and in words what the tile doesn't say.
#[derive(Clone, Debug, PartialEq)]
pub struct Time {
    pub day: Option<Day>,
    pub words: String,
}

/// What a changed event is before the change, as Google has it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Was {
    pub time: Option<Time>,
    pub place: Option<String>,
    pub guests: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct GoogleAsk {
    pub kind: Kind,
    /// After "<the bot> wants to".
    pub wants: &'static str,
    pub app: App,
    /// The word before it ("from", "as") and the Google account it goes out from.
    pub account: Option<(&'static str, String)>,
    pub yes: &'static str,
    pub no: &'static str,
    /// Every fact of the call, in order: a card shows each of them.
    pub fields: Vec<Field>,
    /// An event's time as it will be; none when it stays.
    pub time: Option<Time>,
    pub zone: Option<String>,
    pub was: Option<Was>,
    /// A changed event's guests: `fields` lists who they become (true), or who they stay.
    pub new_guests: bool,
    /// The text that goes out, as it will read, and what it is.
    pub text: Option<(&'static str, String)>,
}

#[derive(Clone, Copy, PartialEq)]
enum Arg {
    Text,
    List,
    Yes,
}

/// A tool's arguments, and those it needs. Any other argument, or one of another type, and the card shows as any
/// connection's does.
type Args = (&'static [(&'static str, Arg)], &'static [&'static str]);

fn args(tool: &str) -> Option<Args> {
    use Arg::{List, Text, Yes};
    Some(match tool {
        "gmail_send" => (
            &[
                ("to", List),
                ("cc", List),
                ("bcc", List),
                ("subject", Text),
                ("body", Text),
            ],
            &["to", "subject", "body"],
        ),
        "gmail_reply" => (
            &[
                ("thread_id", Text),
                ("to", List),
                ("cc", List),
                ("bcc", List),
                ("body", Text),
            ],
            &["thread_id", "to", "body"],
        ),
        "gmail_send_draft" => (&[("draft_id", Text)], &["draft_id"]),
        "calendar_create_event" => (
            &[
                ("title", Text),
                ("start", Text),
                ("end", Text),
                ("timezone", Text),
                ("guests", List),
                ("location", Text),
                ("description", Text),
                ("meet", Yes),
                ("calendar", Text),
            ],
            &["title", "start", "end", "guests"],
        ),
        "calendar_update_event" => (
            &[
                ("event_id", Text),
                ("title", Text),
                ("start", Text),
                ("end", Text),
                ("timezone", Text),
                ("guests", List),
                ("location", Text),
                ("description", Text),
                ("calendar", Text),
            ],
            &["event_id"],
        ),
        "drive_share" => (
            &[
                ("file_id", Text),
                ("with", Text),
                ("role", Text),
                ("message", Text),
            ],
            &["file_id", "with", "role"],
        ),
        _ => return None,
    })
}

/// A tool's input, once it is known to hold only what the tool takes.
struct Input(Vec<(String, Value)>);

impl Input {
    fn read(tool: &str, input: &str) -> Option<Self> {
        let (args, needs) = args(tool)?;
        let Some(Value::Map(mut fields)) = Value::read(input) else {
            return None;
        };
        // An argument given as null is one left out.
        fields.retain(|(_, v)| *v != Value::Null);
        let fits = |(name, value): &(String, Value)| {
            args.iter().any(|&(n, arg)| {
                n == name
                    && match (arg, value) {
                        (Arg::Text, Value::Text(_)) | (Arg::Yes, Value::Bool(_)) => true,
                        (Arg::List, Value::List(of)) => {
                            of.iter().all(|v| matches!(v, Value::Text(_)))
                        }
                        _ => false,
                    }
            })
        };
        let read = Self(fields);
        let there = |name: &&str| match read.get(name) {
            Some(Value::Text(t)) => !t.is_empty(),
            Some(Value::List(l)) => !l.is_empty(),
            other => other.is_some(),
        };
        (read.0.iter().all(fits) && needs.iter().all(there)).then_some(read)
    }

    fn get(&self, name: &str) -> Option<&Value> {
        self.0.iter().find(|(n, _)| n == name).map(|(_, v)| v)
    }

    /// The text of `name`, empty when it wasn't given.
    fn text(&self, name: &str) -> &str {
        self.given(name).unwrap_or_default()
    }

    fn given(&self, name: &str) -> Option<&str> {
        self.get(name).and_then(Value::text)
    }

    fn list(&self, name: &str) -> Option<Vec<String>> {
        match self.get(name)? {
            Value::List(of) => Some(
                of.iter()
                    .filter_map(Value::text)
                    .map(String::from)
                    .collect(),
            ),
            _ => None,
        }
    }

    fn one(&self, label: &'static str, name: &str) -> Option<Field> {
        self.given(name)
            .filter(|t| !t.is_empty())
            .map(|t| field(label, vec![t.into()]))
    }

    fn many(&self, label: &'static str, name: &str) -> Option<Field> {
        self.list(name)
            .filter(|l| !l.is_empty())
            .map(|l| field(label, l))
    }

    /// A text that goes out. A mail breaks its line at `\r\n` as at `\n`.
    fn says(&self, label: &'static str, name: &str) -> Option<(&'static str, String)> {
        self.given(name)
            .filter(|t| !t.is_empty())
            .map(|t| (label, t.replace("\r\n", "\n")))
    }
}

fn field(label: &'static str, values: Vec<String>) -> Field {
    Field {
        label,
        values,
        ..Field::default()
    }
}

fn noted(label: &'static str, values: Vec<String>, note: impl Into<String>) -> Field {
    Field {
        label,
        values,
        note: Some(note.into()),
        from: None,
    }
}

const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// A time as an event's own clock has it.
struct At {
    day: Day,
    /// None for a whole day.
    time: Option<String>,
    /// Seconds since 1970, were the clock UTC.
    secs: i64,
}

/// `2026-02-03`, or `2026-02-03T12:30:00`; none for a day or a time there is none of. `back`: days before it.
fn at(text: &str, back: i64) -> Option<At> {
    let number = |from: usize, len: usize| {
        let part = text.get(from..from + len)?;
        part.bytes()
            .all(|b| b.is_ascii_digit())
            .then(|| part.parse::<i64>().ok())?
    };
    let bytes = text.as_bytes();
    let marks: &[(usize, u8)] = match bytes.len() {
        10 => &[(4, b'-'), (7, b'-')],
        16 => &[(4, b'-'), (7, b'-'), (10, b'T'), (13, b':')],
        19 => &[(4, b'-'), (7, b'-'), (10, b'T'), (13, b':'), (16, b':')],
        _ => return None,
    };
    if !marks.iter().all(|&(i, b)| bytes[i] == b) {
        return None;
    }
    let (y, mo, d) = (number(0, 4)?, number(5, 2)?, number(8, 2)?);
    let whole = bytes.len() == 10;
    let (h, mi) = if whole {
        (0, 0)
    } else {
        (number(11, 2)?, number(14, 2)?)
    };
    let s = if bytes.len() == 19 { number(17, 2)? } else { 0 };
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || s > 59 {
        return None;
    }
    let on = days(y, mo, d);
    if civil(on) != (y, mo, d) {
        return None;
    }
    let (sy, sm, sd) = civil(on - back);
    Some(At {
        day: Day {
            weekday: DAYS[weekday(on - back) as usize],
            day: sd.to_string(),
            month: format!("{} {sy}", MONTHS[sm as usize - 1]),
        },
        time: (!whole).then(|| text[11..if s == 0 { 16 } else { 19 }].into()),
        secs: on * 86_400 + h * 3600 + mi * 60 + s,
    })
}

impl std::fmt::Display for Day {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} {} {}", self.weekday, self.day, self.month)
    }
}

/// `Ana Ruiz <ana@example.com>` in its two parts; anything else is an address or a name alone, as written.
pub fn person(text: &str) -> (Option<&str>, &str) {
    let split = || {
        let (name, rest) = text.trim().split_once('<')?;
        let address = rest.strip_suffix('>')?;
        let name = name.trim();
        let name = name.strip_prefix('"').unwrap_or(name);
        let name = name.strip_suffix('"').unwrap_or(name);
        let sound = !name.trim().is_empty()
            && !name.ends_with(char::is_whitespace)
            && !name.contains(['"', '>'])
            && !address.is_empty()
            && !address.contains(|c: char| c.is_whitespace() || c == '<' || c == '>');
        sound.then_some((Some(name), address))
    };
    split().unwrap_or((None, text))
}

/// An event's time as its own clock says it: "Tue 3 Feb 2026, 12:30–13:30". What can't be read shows as sent.
pub fn when(start: &str, end: &str) -> String {
    let sent = || format!("{start} – {end}");
    let (Some(a), Some(b)) = (at(start, 0), at(end, 0)) else {
        return sent();
    };
    if b.secs <= a.secs {
        return sent();
    }
    match (&a.time, &b.time) {
        (None, None) => {
            // Google takes whole days with the day after the last.
            let Some(last) = at(end, 1) else {
                return sent();
            };
            if a.day == last.day {
                format!("{}, all day", a.day)
            } else {
                format!("{} – {}, all day", a.day, last.day)
            }
        }
        (Some(from), Some(to)) if a.day == b.day => format!("{}, {from}–{to}", a.day),
        (Some(from), Some(to)) => format!("{}, {from} – {}, {to}", a.day, b.day),
        _ => sent(),
    }
}

/// Google keeps an event's duration when given only a start. The lookup has both old times on the requested clock.
fn moved_end(about: Option<&Looked>, start: &str, zone: Option<&str>) -> Option<String> {
    let about = about?;
    let (a, b, next) = (
        at(about.start.as_deref()?, 0)?,
        at(about.end.as_deref()?, 0)?,
        at(start, 0)?,
    );
    if b.secs <= a.secs {
        return None;
    }
    let day = |secs: i64| {
        let (y, m, d) = civil(secs.div_euclid(86_400));
        format!("{y:04}-{m:02}-{d:02}")
    };
    match (&a.time, &b.time, &next.time) {
        // Whole days have an exclusive end and no time zone.
        (None, None, None) => return Some(day(next.secs + b.secs - a.secs)),
        (Some(_), Some(_), Some(_)) => {}
        _ => return None,
    }
    let zone = zone.filter(|z| !z.is_empty() && about.timezone.as_deref() == Some(z))?;
    let clock = Zone::named(zone)?;
    // The one instant the clock says `wall`: a skipped time has none, a repeated one two.
    let instant = |wall: i64| {
        let mut found = None;
        for near in [wall - 86_400, wall + 86_400] {
            let is = wall - clock.offset(near)?;
            if is + clock.offset(is)? == wall && found != Some(is) {
                if found.is_some() {
                    return None;
                }
                found = Some(is);
            }
        }
        found
    };
    let (from, to, moved) = (instant(a.secs)?, instant(b.secs)?, instant(next.secs)?);
    if to <= from {
        return None;
    }
    let end = moved + (to - from);
    let wall = end + clock.offset(end)?;
    let time = wall.rem_euclid(86_400);
    Some(format!(
        "{}T{:02}:{:02}:{:02}",
        day(wall),
        time / 3600,
        time / 60 % 60,
        time % 60
    ))
}

/// One end of a changed event's time: "Tue 3 Feb 2026, 12:30".
fn moment(text: &str, last: bool) -> String {
    match at(text, 0) {
        None => text.into(),
        Some(At {
            day,
            time: Some(time),
            ..
        }) => format!("{day}, {time}"),
        Some(At { day, .. }) if !last => day.to_string(),
        Some(_) => at(text, 1).map_or_else(|| text.into(), |a| a.day.to_string()),
    }
}

/// The same time for a tile and the words beside it. One end alone says which it is.
fn time_of(start: Option<&str>, end: Option<&str>, tile: bool) -> Option<Time> {
    let (start, end) = match (start, end) {
        (None, None) => return None,
        (Some(start), None) => {
            return Some(Time {
                day: None,
                words: format!("Starts {}", moment(start, false)),
            });
        }
        (None, Some(end)) => {
            return Some(Time {
                day: None,
                words: format!("Ends {}", moment(end, true)),
            });
        }
        (Some(start), Some(end)) => (start, end),
    };
    let words = when(start, end);
    let Some(day) = at(start, 0)
        .filter(|_| tile && !words.starts_with(start))
        .map(|a| a.day)
    else {
        return Some(Time { day: None, words });
    };
    let words = match words.strip_prefix(&format!("{day}, ")) {
        Some("all day") => "All day".into(),
        // One that ends on another day names both.
        Some(rest) if !rest.contains(" – ") => rest.into(),
        _ => words,
    };
    Some(Time {
        day: Some(day),
        words,
    })
}

/// Whom Google tells of a change that leaves an event's guests as they are.
fn told(about: Option<&Looked>) -> &'static str {
    match about.and_then(|a| Some((a.guests.as_ref()?, a.more_guests))) {
        None => "Couldn't look up who is invited. Google tells them all.",
        Some((_, true)) => "Google tells them, and others it doesn't name.",
        Some((guests, _)) if guests.is_empty() => "Google lists none.",
        Some(_) => "Google tells them.",
    }
}

fn or<'a>(text: &'a str, none: &'a str) -> String {
    if text.is_empty() { none } else { text }.into()
}

/// None for any other call, and for one that can't be read whole, which shows as any connection's does. `ours`: the hub
/// says it is one of fleetd's own tools, and not another connection's of that name.
pub fn read(
    ours: bool,
    tool: &str,
    input: &str,
    about: Option<&Looked>,
    account: Option<&str>,
) -> Option<GoogleAsk> {
    let input = if ours {
        Input::read(tool, input)?
    } else {
        return None;
    };
    let zone = input.given("timezone").filter(|z| !z.is_empty());
    let zoned = |words: String| zone.map_or(words.clone(), |z| format!("{words} ({z})"));
    let account = |how: &'static str| account.map(|a| (how, a.to_string()));
    let base = GoogleAsk {
        kind: Kind::Mail,
        wants: "send an email",
        app: App::Gmail,
        account: account("from"),
        yes: "Send it",
        no: "Don't send",
        fields: Vec::new(),
        time: None,
        zone: None,
        was: None,
        new_guests: false,
        text: None,
    };
    let people = || {
        [
            input.many("To", "to"),
            input.many("Cc", "cc"),
            input.many("Bcc", "bcc"),
        ]
        .into_iter()
        .flatten()
    };
    Some(match tool {
        "gmail_send" => GoogleAsk {
            fields: people().chain(input.one("Subject", "subject")).collect(),
            text: input.says("Message", "body"),
            ..base
        },
        "gmail_reply" => {
            let answers = match about {
                None => noted("Replies to", Vec::new(), "Couldn't look up which email"),
                Some(about) => Field {
                    from: about.from.clone(),
                    note: about
                        .from
                        .is_none()
                        .then(|| "Couldn't look up whom it's from".into()),
                    ..field("Replies to", vec![or(&about.title, "(no subject)")])
                },
            };
            GoogleAsk {
                kind: Kind::Reply,
                wants: "send a reply",
                fields: people().chain([answers]).collect(),
                text: input.says("Message", "body"),
                ..base
            }
        }
        "gmail_send_draft" => {
            let (fields, text) = match about.and_then(|a| Some((a, a.to.clone()?))) {
                None => {
                    let note =
                        "Couldn't read all of the draft. Open it in Gmail before you say yes.";
                    (vec![noted("Draft", Vec::new(), note)], None)
                }
                Some((about, to)) => (
                    vec![
                        field("To", to),
                        field("Subject", vec![or(&about.title, "(no subject)")]),
                    ],
                    about
                        .text
                        .as_ref()
                        .filter(|t| !t.is_empty())
                        .map(|t| ("Message", t.replace("\r\n", "\n"))),
                ),
            };
            GoogleAsk {
                wants: "send a saved draft",
                fields,
                text,
                ..base
            }
        }
        "calendar_create_event" => {
            let (start, end) = (input.text("start"), input.text("end"));
            GoogleAsk {
                kind: Kind::Event,
                wants: "send a calendar invitation",
                app: App::Calendar,
                time: time_of(Some(start), Some(end), true),
                zone: zone.map(String::from),
                fields: [
                    input.one("Title", "title"),
                    Some(field("When", vec![zoned(when(start, end))])),
                    input.many("Guests", "guests"),
                    input.one("Where", "location"),
                    (input.get("meet") == Some(&Value::Bool(true)))
                        .then(|| field("Video", vec!["Google Meet link".into()])),
                    input.one("Calendar", "calendar"),
                ]
                .into_iter()
                .flatten()
                .collect(),
                text: input.says("Notes", "description"),
                ..base
            }
        }
        "calendar_update_event" => {
            // A text given empty takes the old one off.
            let change = |label, name| match input.given(name) {
                Some("") => Some(noted(label, Vec::new(), "Removed")),
                _ => input.one(label, name),
            };
            let (start, end, guests) = (
                input.given("start"),
                input.given("end"),
                input.list("guests"),
            );
            let time = match (start, end) {
                (Some(start), Some(end)) => Some(field("New time", vec![zoned(when(start, end))])),
                (Some(start), None) => Some(field("New start", vec![zoned(moment(start, false))])),
                (None, Some(end)) => Some(field("New end", vec![zoned(moment(end, true))])),
                (None, None) => input.one("New time zone", "timezone"),
            };
            let changes: Vec<Field> = [
                change("New title", "title"),
                time,
                change("New place", "location"),
            ]
            .into_iter()
            .flatten()
            .collect();
            let notes = input.given("description");
            if changes.is_empty() && guests.is_none() && notes.is_none() {
                return None;
            }
            let zone = zone.or_else(|| about?.timezone.as_deref());
            let (old_start, old_end) = (
                about.and_then(|a| a.start.as_deref()),
                about.and_then(|a| a.end.as_deref()),
            );
            let kept = start
                .filter(|_| end.is_none())
                .and_then(|start| moved_end(about, start, zone));
            let moved = (start.is_some() || end.is_some())
                .then(|| time_of(start.or(old_start), end.or(kept.as_deref()), true))
                .flatten();
            // Without a new day's tile there is nowhere above it for the old date: it stays in the struck words.
            let before = time_of(
                old_start,
                old_end,
                moved.as_ref().is_none_or(|m| m.day.is_some()),
            );
            let event = match about {
                None => noted("Event", Vec::new(), "Couldn't look up which event"),
                Some(about) => field("Event", vec![or(&about.title, "(no title)")]),
            };
            let new_guests = guests.is_some();
            let guests = match guests {
                None => noted(
                    "Guests",
                    about.and_then(|a| a.guests.clone()).unwrap_or_default(),
                    format!("Not changed. {}", told(about)),
                ),
                Some(guests) => {
                    let note = if guests.is_empty() {
                        "Everyone is taken off"
                    } else {
                        "Anyone else is taken off"
                    };
                    noted("Guests", guests, note)
                }
            };
            let notes = notes.map(|n| {
                noted(
                    "Notes",
                    Vec::new(),
                    if n.is_empty() {
                        "Removed"
                    } else {
                        "Replaced with this:"
                    },
                )
            });
            GoogleAsk {
                kind: Kind::Change,
                wants: "change a calendar event",
                app: App::Calendar,
                account: account("as"),
                yes: "Change it",
                no: "Don't change",
                time: moved,
                zone: zone.map(String::from),
                new_guests,
                was: Some(Was {
                    time: before,
                    place: about.and_then(|a| a.location.clone()),
                    guests: about
                        .filter(|a| !a.more_guests)
                        .and_then(|a| a.guests.clone()),
                }),
                fields: [event]
                    .into_iter()
                    .chain(changes)
                    .chain([guests])
                    .chain(notes)
                    .chain(input.one("Calendar", "calendar"))
                    .collect(),
                text: input.says("New notes", "description"),
            }
        }
        _ => {
            let role = match input.text("role") {
                "reader" => "Can view",
                "commenter" => "Can comment",
                "writer" => "Can edit",
                _ => return None,
            };
            let folder = about.is_some_and(|a| a.folder);
            let file = match about.filter(|a| !a.title.is_empty()) {
                None => noted(
                    "File",
                    vec![input.text("file_id").into()],
                    "Couldn't look up its name",
                ),
                Some(about) => field(
                    if folder { "Folder" } else { "File" },
                    vec![about.title.clone()],
                ),
            };
            GoogleAsk {
                kind: Kind::Share,
                wants: if folder {
                    "share a folder"
                } else {
                    "share a file"
                },
                app: App::Drive,
                account: account("as"),
                yes: "Share it",
                no: "Don't share",
                fields: [
                    Some(file),
                    input.one("With", "with"),
                    Some(field("Access", vec![role.into()])),
                ]
                .into_iter()
                .flatten()
                .collect(),
                text: input.says("Note", "message"),
                ..base
            }
        }
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Quiet,
    Strong,
    /// It goes, and `New` comes in its place.
    Old,
    New,
}

/// Part of a line: as sent or as Google has it, or fleetd's own words between.
#[derive(Clone, Debug, PartialEq)]
pub struct Piece {
    pub text: String,
    pub own: bool,
    pub tone: Option<Tone>,
    /// Someone: a name, and an address quieter than it.
    pub who: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Line {
    /// Before it, quiet.
    pub word: Option<&'static str>,
    pub people: Vec<String>,
    /// Those of `people` that stand out; none when all do.
    pub strong: Option<Vec<String>>,
    /// All of `people` go.
    pub old: bool,
    pub pieces: Vec<Piece>,
    /// The one a person looks for first.
    pub large: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum TitleAs {
    #[default]
    Name,
    /// fleetd's words for a name there is none of.
    Quiet,
    /// A file's id, when its name is not known.
    Id,
}

/// What is on a card, top to bottom, the same in every app: the thing as it reads once sent.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Sheet {
    /// The day an event was on, over the one it moves to.
    pub old_day: Option<String>,
    pub day: Option<Day>,
    pub above: Vec<Line>,
    pub title: Option<(String, TitleAs)>,
    pub lines: Vec<Line>,
}

fn sent(text: &str, tone: Option<Tone>) -> Piece {
    Piece {
        text: text.into(),
        own: false,
        tone,
        who: false,
    }
}

fn own(text: impl Into<String>, tone: Option<Tone>) -> Piece {
    Piece {
        text: text.into(),
        own: true,
        tone,
        who: false,
    }
}

fn line(pieces: Vec<Piece>) -> Line {
    Line {
        pieces,
        ..Line::default()
    }
}

fn quiet(text: impl Into<String>) -> Line {
    line(vec![own(text, Some(Tone::Quiet))])
}

fn small(text: &str) -> String {
    let mut cs = text.chars();
    cs.next()
        .map(|c| c.to_lowercase().chain(cs).collect())
        .unwrap_or_default()
}

pub fn sheet(ask: &GoogleAsk) -> Sheet {
    let find = |label: &str| ask.fields.iter().find(|f| f.label == label);
    let first = |label: &str| {
        find(label)
            .and_then(|f| f.values.first())
            .map(String::as_str)
    };
    let listed = |label: &str| find(label).map(|f| f.values.clone()).unwrap_or_default();
    match ask.kind {
        Kind::Mail | Kind::Reply => {
            if let Some(note) = find("Draft").and_then(|f| f.note.as_deref()) {
                return Sheet {
                    above: vec![quiet(note)],
                    ..Sheet::default()
                };
            }
            let mut above = vec![Line {
                word: Some("To"),
                people: listed("To"),
                large: true,
                ..Line::default()
            }];
            for word in ["Cc", "Bcc"] {
                if find(word).is_some() {
                    let people = listed(word);
                    above.push(Line {
                        word: Some(word),
                        people,
                        strong: Some(Vec::new()),
                        ..Line::default()
                    });
                }
            }
            if let Some(answers) = find("Replies to") {
                above.push(match answers.values.first() {
                    None => quiet(answers.note.clone().unwrap_or_default()),
                    Some(mail) => {
                        let mut pieces = vec![sent(mail, None)];
                        if let Some(from) = &answers.from {
                            pieces.push(own(" from ", Some(Tone::Quiet)));
                            pieces.push(Piece {
                                who: true,
                                ..sent(from, Some(Tone::Quiet))
                            });
                        }
                        if let Some(note) = &answers.note {
                            pieces.push(own(format!(". {note}"), Some(Tone::Quiet)));
                        }
                        Line {
                            word: Some("Replies to"),
                            ..line(pieces)
                        }
                    }
                });
            }
            let title = first("Subject").map(|s| (s.into(), TitleAs::Name));
            Sheet {
                above,
                title,
                ..Sheet::default()
            }
        }
        Kind::Share => {
            let file = find("File").or_else(|| find("Folder"));
            let note = file.and_then(|f| f.note.as_deref());
            let role = small(first("Access").unwrap_or_default());
            let gives = Line {
                word: Some("Gives access to"),
                people: listed("With"),
                // Unbroken: what they can do reads at once.
                pieces: vec![
                    own(", who ", Some(Tone::Quiet)),
                    own(role.replacen(' ', "\u{a0}", 1), Some(Tone::Strong)),
                ],
                large: true,
                ..Line::default()
            };
            Sheet {
                title: Some((
                    file.and_then(|f| f.values.first())
                        .cloned()
                        .unwrap_or_default(),
                    if note.is_some() {
                        TitleAs::Id
                    } else {
                        TitleAs::Name
                    },
                )),
                lines: note.map(quiet).into_iter().chain([gives]).collect(),
                ..Sheet::default()
            }
        }
        Kind::Event | Kind::Change => event_sheet(ask),
    }
}

fn event_sheet(ask: &GoogleAsk) -> Sheet {
    let find = |label: &str| ask.fields.iter().find(|f| f.label == label);
    let first = |label: &str| {
        find(label)
            .and_then(|f| f.values.first())
            .map(String::as_str)
    };
    let changes = ask.kind == Kind::Change;
    let none = Was::default();
    let was = ask.was.as_ref().unwrap_or(&none);
    let time = ask.time.as_ref().or(was.time.as_ref());
    let event = find("Event");
    let named = event.and_then(|e| e.values.first()).map(String::as_str);
    // One given as it is already changes nothing.
    let changed = |label, is: Option<&str>| {
        find(label).filter(|f| is.is_none() || f.values.first().map(String::as_str) != is)
    };
    let renamed = changed("New title", named);
    let moved = changed("New place", was.place.as_deref());
    let mut out = Sheet {
        day: time.and_then(|t| t.day.clone()),
        ..Sheet::default()
    };

    if let (Some(old), Some(new)) = (was.time.as_ref().and_then(|t| t.day.as_ref()), &out.day)
        && (&old.day, &old.month) != (&new.day, &new.month)
    {
        // Its year when that changes too.
        let year = |d: &Day| d.month.split(' ').nth(1).map(String::from);
        let month = if year(old) == year(new) {
            old.month.split(' ').next().unwrap_or_default()
        } else {
            &old.month
        };
        out.old_day = Some(format!("{} {} {month}", old.weekday, old.day));
    }

    match (renamed, named) {
        (Some(_), Some(named)) => out.above.push(line(vec![sent(named, Some(Tone::Old))])),
        (Some(_), None) => {
            let note = event.and_then(|e| e.note.as_deref()).unwrap_or_default();
            out.lines.push(quiet(format!("New title. {note}")));
        }
        _ => {}
    }
    out.title =
        renamed
            .or(event)
            .or_else(|| find("Title"))
            .map(|title| match title.values.first() {
                Some(text) => (text.clone(), TitleAs::Name),
                None if renamed.is_some() => ("No title".into(), TitleAs::Quiet),
                None => (title.note.clone().unwrap_or_default(), TitleAs::Quiet),
            });

    if let Some(time) = time {
        let mut pieces = Vec::new();
        if let (Some(_), Some(before)) = (&ask.time, &was.time)
            && before.words != time.words
        {
            pieces.extend([sent(&before.words, Some(Tone::Old)), own(" ", None)]);
        }
        pieces.push(sent(
            &time.words,
            Some(if ask.time.is_none() {
                Tone::Quiet
            } else {
                Tone::New
            }),
        ));
        if let Some(zone) = &ask.zone {
            pieces.extend([own(" ", None), sent(zone, Some(Tone::Quiet))]);
        }
        out.lines.push(Line {
            large: true,
            ..line(pieces)
        });
    }
    if let Some(zone) = first("New time zone") {
        out.lines.push(Line {
            word: Some("New time zone"),
            ..line(vec![sent(zone, Some(Tone::New))])
        });
    }

    if let Some(place) = first("Where").or(was.place.as_deref().filter(|_| moved.is_none())) {
        out.lines
            .push(line(vec![sent(place, changes.then_some(Tone::Quiet))]));
    }
    if let Some(moved) = moved {
        let mut pieces = Vec::new();
        if let Some(place) = &was.place {
            pieces.extend([sent(place, Some(Tone::Old)), own(" ", None)]);
        }
        pieces.push(match moved.values.first() {
            Some(to) => sent(to, Some(Tone::New)),
            None if was.place.is_none() => own("Place removed", Some(Tone::Quiet)),
            None => own(moved.note.clone().unwrap_or_default(), Some(Tone::Quiet)),
        });
        out.lines.push(line(pieces));
    }
    if let Some(video) = first("Video") {
        out.lines.push(line(vec![own(video, None)]));
    }

    if let Some(guests) = find("Guests") {
        let before = was.guests.as_deref().unwrap_or_default();
        if !guests.values.is_empty() {
            let strong = changes.then(|| {
                let new = guests
                    .values
                    .iter()
                    .filter(|g| ask.new_guests && !before.contains(g));
                new.cloned().collect()
            });
            out.lines.push(Line {
                word: Some("With"),
                people: guests.values.clone(),
                strong,
                ..Line::default()
            });
        }
        let off: Vec<String> = before
            .iter()
            .filter(|g| ask.new_guests && !guests.values.contains(g))
            .cloned()
            .collect();
        if !off.is_empty() {
            let pieces = vec![own(" and anyone else", Some(Tone::Quiet))];
            out.lines.push(Line {
                word: Some("Takes off"),
                people: off,
                old: true,
                ..line(pieces)
            });
        } else if let Some(note) = &guests.note {
            let alone = !ask.new_guests && guests.values.is_empty();
            out.lines.push(quiet(if alone {
                format!("Guests {}", small(note))
            } else {
                note.clone()
            }));
        }
    }
    if let Some(calendar) = first("Calendar") {
        out.lines.push(Line {
            word: Some("On calendar"),
            ..line(vec![sent(calendar, None)])
        });
    }
    if let Some(note) = find("Notes").and_then(|n| n.note.as_deref()) {
        out.lines.push(quiet(format!("Notes {}", small(note))));
    }
    out
}

/// How many of a list of `len` show: all of up to six, else its first five.
pub fn first_of(len: usize) -> usize {
    if len > 6 { 5 } else { len }
}

const LINES: usize = 6;
const CHARS: usize = 500;

/// The start of a text too long for a card, which ends where a line or a word does; none for one that shows whole, as
/// one only a little longer does.
pub fn text_start(text: &str) -> Option<&str> {
    if text.split('\n').count() <= LINES + 2 && text.chars().count() <= CHARS + 200 {
        return None;
    }
    let mut start = text
        .match_indices('\n')
        .nth(LINES - 1)
        .map_or(text, |(end, _)| &text[..end]);
    if let Some((end, _)) = start.char_indices().nth(CHARS) {
        start = &start[..end];
        if let Some(space) = start.rfind([' ', '\n']).filter(|&at| at > start.len() / 2) {
            start = &start[..space];
        }
    }
    Some(start.trim_end())
}

#[cfg(test)]
mod tests;
