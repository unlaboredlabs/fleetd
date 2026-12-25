//! What search reaches beyond what the app holds: every bot's agents, the open bot's pull requests and files, and the
//! words of a whole chat.
//!
//! What is typed is asked for at once, with one question on its way at a time: while it is, only the newest waits. So
//! a fast hub answers each key, a slow one the last, and nobody waits for a pause in the typing.

use std::path::Path;
use std::time::Duration;

use super::Desk;
use crate::book::Book;
use crate::conn::CallError;
use crate::json::{Json, Obj};
use crate::model::{BotId, Trouble};
use crate::shapes::People;
use crate::store::Store;
use crate::wire::{Shape, Time, Wire};

const TIMEOUT: Duration = Duration::from_secs(20);
/// Hits to a page.
const PAGE: u64 = 20;

#[derive(Clone, Debug, PartialEq)]
pub enum Ask {
    /// Everything there is to go to, for the search over the whole app. `open`: the bot on show.
    Reach { open: Option<BotId> },
    /// Who can have written in a chat.
    People,
    /// A chat's messages. `run` comes back with the answer; `before` is the last hit held, for the page after it.
    Words {
        run: u64,
        query: Query,
        before: Option<String>,
    },
}

/// What to look for in one chat; every part of it must hold.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Query {
    pub bot: BotId,
    pub words: String,
    /// Only the lead's.
    pub lead: bool,
    /// Only this person's.
    pub person: Option<String>,
    /// What a hit holds, in the hub's words: link, image, file, pr, pinned.
    pub has: Vec<&'static str>,
    pub since: Option<i64>,
    pub until: Option<i64>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    /// The bots of every workspace that isn't on show.
    Others(Vec<Other>),
    Agents(Vec<Agent>),
    Pulls(BotId, Vec<Pull>),
    Files(BotId, Vec<File>),
    /// Everyone's id and name.
    People(Vec<(String, String)>),
    Hits { run: u64, page: Result<Page, Trouble> },
}

/// A file of a bot: something its agents wrote up (`artifact`), or one sent in its chat.
#[derive(Clone, Debug, PartialEq)]
pub struct File {
    /// The artifact's name, or the attachment's id.
    pub id: String,
    pub title: String,
    pub artifact: bool,
    pub at: i64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Other {
    /// Its workspace's id and name.
    pub workspace: String,
    pub name: String,
    pub bot: BotId,
    pub title: String,
}

/// Hits, newest first.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Page {
    pub hits: Vec<Hit>,
    /// Older ones are left.
    pub more: bool,
    /// How many there are in all, on the first page, and whether even that is only where the hub stopped counting.
    pub count: Option<u64>,
    pub count_more: bool,
    /// The hub hasn't read the chat's older part yet.
    pub indexing: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Hit {
    pub id: String,
    pub seq: u64,
    pub at: i64,
    /// The hub's word: lead, human, agent, system.
    pub author: String,
    pub by: Option<String>,
    pub person: Option<(String, String)>,
    /// One line around its first word.
    pub text: String,
    /// The words in `text`, in bytes.
    pub marks: Vec<(usize, usize)>,
}

crate::wire! {
    Agent = "AgentRow" {
        lane "laneId": String,
        task "taskId": Option<String>,
        title "title": String,
        role "role": String,
        status "status": String,
        bot "projectRef": BotId,
        bot_title "projectTitle": String,
        branch "branch": Option<String>,
        pr "pr": Option<AgentPull>,
    }
    AgentPull = "PrRef" { repo "repo": String, number "number": u64, state "state": String, url "url": String }
    Pull = "PrRow" {
        repo "repo": String,
        number "number": u64,
        title "title": String,
        state "state": String,
        branch "branch": Option<String>,
        url "url": String,
    }
    AgentsOut = "AgentsListOutput" { agents "agents": Vec<Agent> }
    PullsOut = "PrListOutput" { prs "prs": Vec<Pull> }
    FilesOut = "ArtifactsListOutput" { artifacts "artifacts": Vec<ArtifactIn>, files "files": Vec<FileIn> }
    ArtifactIn = "ArtifactSummary" { name "name": String, newest "newest": VersionIn }
    VersionIn = "ArtifactVersion" { title "title": String, at "at": Time }
    FileIn = "ChatFile" { id "attachmentId": String, name "name": String, at "at": Time }
    HitsOut = "ChatFindOutput" {
        hits "hits": Vec<HitIn>,
        more "more": bool,
        count "count": Option<u64>,
        count_more "countMore": bool,
        indexing "indexing": bool,
    }
    HitIn = "ChatFindHit" {
        id "messageId": String,
        seq "seq": u64,
        at "createdAt": Time,
        author "author": String,
        by "by": Option<String>,
        person "person": Option<Person>,
        text "text": String,
        marks "marks": Vec<Vec<u64>>,
    }
    Person = "PersonRef" { id "personId": String, name "name": String }
}

impl From<HitIn> for Hit {
    fn from(h: HitIn) -> Self {
        Hit {
            marks: bytes(&h.text, &h.marks),
            id: h.id,
            seq: h.seq,
            at: h.at.0,
            author: h.author,
            by: h.by,
            person: h.person.map(|p| (p.id, p.name)),
            text: h.text,
        }
    }
}

/// The hub counts in UTF-16; `[start, end)` each, in order. One that doesn't fit the text is left out.
fn bytes(text: &str, marks: &[Vec<u64>]) -> Vec<(usize, usize)> {
    let mut starts = text
        .char_indices()
        .scan(0u64, |units, (at, c)| {
            let here = *units;
            *units += c.len_utf16() as u64;
            Some((here, at))
        })
        .chain([(text.encode_utf16().count() as u64, text.len())])
        .peekable();
    let mut byte = |unit: u64| {
        while starts.next_if(|(u, _)| *u < unit).is_some() {}
        starts.peek().filter(|(u, _)| *u == unit).map(|(_, at)| *at)
    };
    let mut out = Vec::with_capacity(marks.len());
    for m in marks {
        if let [a, b] = m[..]
            && let (Some(a), Some(b)) = (byte(a), byte(b))
            && a < b
        {
            out.push((a, b));
        }
    }
    out
}

/// `2026-12-24T14:17:15.311Z`.
fn iso(ms: i64) -> String {
    let (days, ms) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    // The civil date of a day (Howard Hinnant's civil_from_days).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (
        doy - (153 * mp + 2) / 5 + 1,
        if mp < 10 { mp + 3 } else { mp - 9 },
    );
    let y = yoe + era * 400 + i64::from(m <= 2);
    let s = ms / 1000;
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        s / 3600,
        s / 60 % 60,
        s % 60,
        ms % 1000
    )
}

fn of(bot: &BotId) -> Obj {
    let bot_ref = Obj::new()
        .str("machineId", &bot.machine)
        .str("projectId", &bot.project)
        .end();
    Obj::new().raw("projectRef", &bot_ref)
}

impl Query {
    fn input(&self, before: Option<&str>) -> String {
        // The hub takes one line of at most 200.
        let words: String = self
            .words
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(200)
            .collect();
        of(&self.bot)
            .maybe((!words.is_empty()).then_some(&words), |o, w| {
                o.str("words", w)
            })
            .maybe(self.lead.then_some("lead"), |o, a| o.str("author", a))
            .maybe(self.person.as_deref(), |o, p| o.str("personId", p))
            .maybe((!self.has.is_empty()).then_some(&self.has), |o, has| {
                o.strs("has", has.iter().copied())
            })
            .maybe(self.since, |o, at| o.str("since", &iso(at)))
            .maybe(self.until, |o, at| o.str("until", &iso(at)))
            .maybe(before, |o, id| o.str("before", id))
            .num("limit", PAGE)
            .end()
    }
}

/// What a call's answer is known by.
pub enum Tag {
    Others(Vec<Other>),
    Agents,
    Pulls(BotId),
    Files(BotId),
    People,
    Words(u64),
}

type Words = (u64, Query, Option<String>);

#[derive(Default)]
pub struct Area {
    flying: bool,
    /// The newest question that came while one was on its way.
    next: Option<Words>,
}

impl Area {
    fn words(&mut self, desk: &mut dyn Desk<Self>, (run, query, before): Words) {
        self.flying = true;
        let input = query.input(before.as_deref());
        desk.call("chat_find", &input, TIMEOUT, Tag::Words(run));
    }
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        match ask {
            Ask::Reach { open } => {
                let home = desk.home().to_path_buf();
                desk.aside("others", Box::new(move || Tag::Others(others(&home))));
                desk.call("agents_list", "{}", TIMEOUT, Tag::Agents);
                if let Some(bot) = open {
                    let input = of(&bot).end();
                    desk.call("pr_list", &input, TIMEOUT, Tag::Pulls(bot.clone()));
                    desk.call("artifacts_list", &input, TIMEOUT, Tag::Files(bot));
                }
            }
            Ask::People => desk.call("people_list", "{}", TIMEOUT, Tag::People),
            Ask::Words { run, query, before } if self.flying => {
                self.next = Some((run, query, before));
            }
            Ask::Words { run, query, before } => self.words(desk, (run, query, before)),
        }
    }

    /// What the palette reaches and couldn't read says nothing: what was known stays, and the next look asks again.
    fn answer(
        &mut self,
        desk: &mut dyn Desk<Self>,
        tag: Tag,
        answer: Result<Json<'_>, CallError>,
    ) {
        let heard = match tag {
            Tag::Others(_) => None,
            Tag::Agents => read(answer).map(|out: AgentsOut| Heard::Agents(out.agents)),
            Tag::Pulls(bot) => read(answer).map(|out: PullsOut| Heard::Pulls(bot, out.prs)),
            Tag::Files(bot) => read(answer).map(|out| Heard::Files(bot, files(out))),
            Tag::People => read(answer).map(|out: People| {
                let here = out.people.into_iter().filter(|p| p.removed.is_none());
                Heard::People(here.map(|p| (p.id, p.name)).collect())
            }),
            Tag::Words(run) => {
                self.flying = false;
                let page = page(answer);
                desk.say(Heard::Hits { run, page });
                if let Some(next) = self.next.take() {
                    self.words(desk, next);
                }
                return;
            }
        };
        if let Some(heard) = heard {
            desk.say(heard);
        }
    }

    fn back(&mut self, desk: &mut dyn Desk<Self>, tag: Tag) {
        if let Tag::Others(others) = tag {
            desk.say(Heard::Others(others));
        }
    }
}

/// From what this computer keeps of each workspace: none of them has to answer for it.
fn others(home: &Path) -> Vec<Other> {
    let book = Book::read(home);
    let mut out = Vec::new();
    for entry in book.all.iter().filter(|e| e.id != book.current) {
        let Some(list) = Store::open(entry.dir(home)).list() else {
            continue;
        };
        let bots = Json::parse_str(&list).and_then(|j| j.get("bots"));
        for bot in bots.and_then(Json::items).into_iter().flatten() {
            if let (Some(id), Some(title)) = (
                bot.get("bot").and_then(BotId::wire),
                bot.get("title").and_then(Json::str),
            ) {
                out.push(Other {
                    workspace: entry.id.clone(),
                    name: entry.name.clone(),
                    bot: id,
                    title: title.into(),
                });
            }
        }
    }
    out
}

fn read<T: Wire>(answer: Result<Json<'_>, CallError>) -> Option<T> {
    answer.ok().and_then(T::wire)
}

/// What the hub lists of a bot's files, both kinds in one.
pub fn files(out: FilesOut) -> Vec<File> {
    let written = out.artifacts.into_iter().map(|a| File {
        id: a.name,
        title: a.newest.title,
        artifact: true,
        at: a.newest.at.0,
    });
    let sent = out.files.into_iter().map(|f| File {
        id: f.id,
        title: f.name,
        artifact: false,
        at: f.at.0,
    });
    written.chain(sent).collect()
}

fn page(answer: Result<Json<'_>, CallError>) -> Result<Page, Trouble> {
    let out = answer.map_err(|e| Trouble {
        code: e.code,
        message: e.message,
        fix: e.fix,
    })?;
    let out = HitsOut::wire(out).ok_or_else(|| Trouble {
        code: "invalid".into(),
        message: "The workspace answered in a way this version can’t read.".into(),
        fix: Some("Check for updates.".into()),
    })?;
    Ok(hits(out))
}

pub fn hits(out: HitsOut) -> Page {
    Page {
        hits: out.hits.into_iter().map(Hit::from).collect(),
        more: out.more,
        count: out.count,
        count_more: out.count_more,
        indexing: out.indexing,
    }
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &["agents_list", "artifacts_list", "chat_find", "people_list", "pr_list"];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    vec![
        AgentsOut::shape(),
        PullsOut::shape(),
        FilesOut::shape(),
        HitsOut::shape(),
    ]
}

#[cfg(test)]
mod tests {
    use super::super::trial::Trial;
    use super::*;

    fn words(run: u64, words: &str) -> Ask {
        let query = Query {
            words: words.into(),
            ..Query::default()
        };
        Ask::Words {
            run,
            query,
            before: None,
        }
    }

    #[test]
    fn one_question_at_a_time_and_only_the_newest_waits() {
        let mut t = Trial::<Area>::default();
        for (run, typed) in ["d", "de", "dep"].iter().enumerate() {
            t.ask(words(run as u64, typed));
        }
        assert_eq!(t.table.calls.len(), 1);
        t.answer("chat_find", r#"{"hits":[],"more":false,"count":0}"#);
        let input = t.refuse("chat_find", CallError::offline());
        assert!(input.contains(r#""words":"dep""#), "{input}");
        let runs = t.table.said.iter().map(|h| match h {
            Heard::Hits { run, page } => (*run, page.is_ok()),
            other => panic!("{other:?}"),
        });
        assert_eq!(runs.collect::<Vec<_>>(), [(0, true), (2, false)]);
        // A failed one doesn't hold up the next.
        t.ask(words(3, "a"));
        assert_eq!(t.table.calls.len(), 1);
    }

    #[test]
    fn a_query_is_the_hubs_input_and_its_marks_are_bytes() {
        let query = Query {
            words: " the  \n plan ".into(),
            has: vec!["link", "pr"],
            since: Some(1_766_585_835_311),
            until: Some(-1),
            ..Query::default()
        };
        let input = query.input(Some("m1"));
        for part in [
            r#""words":"the plan""#,
            r#""has":["link","pr"]"#,
            r#""since":"2025-12-24T14:17:15.311Z""#,
            r#""until":"1969-12-31T23:59:59.999Z""#,
            r#""before":"m1""#,
        ] {
            assert!(input.contains(part), "{part} in {input}");
        }
        assert!(!input.contains("author"));
        let text = "é 🙂 plan";
        assert_eq!(bytes(text, &[vec![5, 9], vec![9, 12]]), [(8, 12)]);
        assert_eq!(&text[8..12], "plan");
        let leap = Time(951_782_400_000);
        assert_eq!(Time::parse(&iso(leap.0)), Some(leap));
    }

    #[test]
    fn the_bots_of_the_other_workspaces_are_what_this_computer_keeps() {
        let home = crate::store::tests::Temp::new("others");
        let entry = |id: &str, name: &str| crate::book::Entry {
            id: id.into(),
            name: name.into(),
            hub: "https://devbox.example".into(),
            cloud: false,
            color: None,
        };
        let book = Book {
            all: vec![entry("w1", "Home"), entry("w2", "Work"), entry("w3", "New")],
            current: "w1".into(),
            email: None,
        };
        book.save(&home.0);
        for (id, title) in [("w1", "Shop"), ("w2", "Ledger")] {
            let list = format!(
                r#"{{"bots":[{{"bot":{{"machineId":"m","projectId":"p"}},"title":"{title}"}},{{"title":"no id"}}]}}"#
            );
            Store::open(home.0.join("w").join(id)).save_list(&list);
        }
        let found = others(&home.0);
        let found: Vec<_> = found.iter().map(|o| (&*o.workspace, &*o.name, &*o.title)).collect();
        assert_eq!(found, [("w2", "Work", "Ledger")]);
    }
}
