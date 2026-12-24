//! A message as the hub sends it, turned into what the window shows; what belongs in a chat; and the one line a message
//! makes in the list. The rules are today's app's (`shared/chatActivity.ts`, `chat/bubbles.ts`, `shell/latest.ts`).
use std::borrow::Cow;

use crate::json::Json;
use crate::model::{
    Author, Block, BotId, ChartKind, CheckItem, DiffFile, File, Image, Mention, Message, Named,
    Origin, Part, Person, Quote, Relay,
};
use crate::shapes::{Answered, Attachment, MentionIn, MessageIn, PartIn, PersonRef, State, Who};
use crate::wire::Wire;
use crate::words::{flat, plain, reply_of, unfenced};

/// The block schema this build reads (the hub's `BLOCK_VERSION`).
const BLOCK_VERSION: u64 = 1;

/// Who is signed in, and what people are called now.
pub trait People {
    fn me(&self) -> Option<&str>;
    fn name(&self, id: &str) -> Option<&str>;
    fn picture(&self, id: &str) -> Option<String>;
}

/// What decides which of two copies of a message is the newer.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Stamp(pub i64, pub bool);

impl MessageIn {
    pub fn stamp(&self) -> Stamp {
        Stamp(
            self.updated.unwrap_or(self.created).0,
            self.state != State::Streaming,
        )
    }

    /// Whether it belongs in the chat: messages, what waits on the person now, and new bots' cards.
    pub fn visible(&self) -> bool {
        if let Some(item) = &self.item {
            let item = item.json();
            return word(item, "state").as_deref() == Some("open") || made(item).is_some();
        }
        if let Some(import) = &self.import {
            return import.state == "open";
        }
        self.author != Who::System
            || self
                .remembered
                .as_ref()
                .is_some_and(|r| r.hold.as_deref() == Some("waiting"))
    }

    /// It asks the person something that has not ended, so its line can change with no newer message.
    pub fn pending(&self) -> bool {
        self.item.as_ref().is_some_and(|i| {
            matches!(
                word(i.json(), "state").as_deref(),
                Some("open" | "approved")
            )
        }) || self.import.as_ref().is_some_and(|i| i.state == "open")
    }

    /// The id it was sent with from an app: the hub puts the key it came by in front.
    pub fn client(&self) -> Option<&str> {
        let id = self.request.as_deref()?;
        Some(id.split_once(':').map_or(id, |(_, id)| id))
    }

    /// Whether it is the person's own: a hub from before people names nobody.
    pub fn mine(&self, me: Option<&str>) -> bool {
        self.author == Who::Human
            && match (&self.person, me) {
                (Some(p), Some(me)) => p.id == me,
                _ => true,
            }
    }
}

fn word<'a>(j: Json<'a>, key: &str) -> Option<Cow<'a, str>> {
    j.get(key)?.str()
}

/// A proposed bot's card, one whose id is reserved: answered, it stays in the chat and becomes the bot. Its input.
fn made<'a>(item: Json<'a>) -> Option<Cow<'a, str>> {
    proposal(item).filter(|input| input.contains("\"projectId\":"))
}

fn proposal<'a>(item: Json<'a>) -> Option<Cow<'a, str>> {
    let shown = item.get("permission")?.get("preview")?;
    (word(shown, "server")? == "fleetd" && word(shown, "tool")? == "project_propose")
        .then(|| word(shown, "input"))?
}

/// A text cut at the hub's offsets, which count UTF-16 units. Parts come in order, so the walk goes on from the last.
struct Cut<'a> {
    text: &'a str,
    ascii: bool,
    unit: u64,
    byte: usize,
}

impl<'a> Cut<'a> {
    fn new(text: &'a str) -> Self {
        Cut {
            text,
            ascii: text.is_ascii(),
            unit: 0,
            byte: 0,
        }
    }

    fn at(&mut self, unit: u64) -> usize {
        if self.ascii {
            return (unit as usize).min(self.text.len());
        }
        if unit < self.unit {
            (self.unit, self.byte) = (0, 0);
        }
        for c in self.text[self.byte..].chars() {
            if self.unit >= unit {
                break;
            }
            self.unit += c.len_utf16() as u64;
            self.byte += c.len_utf8();
        }
        self.byte
    }

    fn slice(&mut self, from: u64, to: u64) -> &'a str {
        let from = self.at(from);
        let to = self.at(to).max(from);
        &self.text[from..to]
    }
}

/// A person's name in a line: their first.
fn person(p: &PersonRef, people: &impl People) -> Person {
    Person {
        name: people.name(&p.id).unwrap_or(&p.name).into(),
        picture: people.picture(&p.id),
        id: p.id.clone(),
    }
}

/// An agent's report: Markdown, cut where the hub found its blocks.
pub fn parts(text: &str, parts: Vec<PartIn>) -> Vec<Part> {
    if parts.is_empty() {
        let text = text.trim();
        let whole = Part {
            text: text.into(),
            ..Part::default()
        };
        return if text.is_empty() {
            Vec::new()
        } else {
            vec![whole]
        };
    }
    let mut cut = Cut::new(text);
    let one = |p: PartIn| {
        let words = cut.slice(p.start, p.end).trim();
        part(p, words, |_| None)
    };
    parts.into_iter().map(one).collect()
}

/// `answered` says what a lead's ask was answered with, by the bubble's place.
pub fn message(
    m: MessageIn,
    people: &impl People,
    answered: impl Fn(u32, &[String]) -> Option<String>,
) -> Message {
    let mine = m.mine(people.me());
    let mut out = Message {
        seq: m.seq,
        mine,
        at: m.created.0,
        client_id: m.client().filter(|_| mine).map(Into::into),
        waits: m.waiting,
        payer: m.payer,
        mentions: m.mentions.into_iter().filter_map(MentionIn::read).collect(),
        stopped: m.stopped,
        person: m.person.as_ref().map(|p| person(p, people)),
        card: m
            .item
            .as_ref()
            .and_then(|i| crate::calls::approvals::Item::wire(i.json()))
            .map(Box::new),
        ..Message::default()
    };
    if let Some(letter) = &m.letter {
        out.relay = Some(if letter.to.is_some() {
            Relay::To
        } else {
            Relay::From
        });
        out.by = letter.to.clone().or(m.by.clone());
    } else {
        out.by = match (&m.author, &m.from) {
            (Who::Agent, Some(from)) => Some(format!("Lead of {}", from.title)),
            (Who::Agent, None) => {
                let by = m.by.as_deref().unwrap_or("unnamed");
                Some(format!("Agent · {by}"))
            }
            _ => m.by,
        };
        out.from = m.from.map(|from| {
            Box::new(Origin {
                bot: BotId {
                    machine: from.machine,
                    project: from.project,
                },
                title: from.title,
                message: from.message,
            })
        });
    }
    out.author = match m.author {
        Who::Lead => Author::Lead,
        Who::Human => Author::Human,
        Who::Agent => Author::Agent,
        other => Author::Other(other.as_str().into()),
    };
    for a in m.attachments {
        if a.mime.starts_with("image/") {
            out.images.push(image(a));
        } else {
            out.files.push(file(a));
        }
    }
    let quotes = out.author == Author::Human && reply_of(&m.text).is_some();
    if quotes || m.text.contains("fleetd-block") {
        out.written = Some(m.text.as_str().into());
    }
    match (&out.author, m.parts.is_empty(), m.answers) {
        // One bubble that answers an earlier message of the person.
        (Author::Lead, true, Some(answers)) => out.parts.push(Part {
            text: unfenced(&m.text, true).into_owned(),
            answers: Some(quote(answers)),
            ..Part::default()
        }),
        (_, false, _) => {
            let mut cut = Cut::new(&m.text);
            for (n, p) in m.parts.into_iter().enumerate() {
                let words = cut.slice(p.start, p.end).trim();
                out.parts
                    .push(part(p, words, |options| answered(n as u32, options)));
            }
        }
        (Author::Human, ..) => match (m.reply_to, reply_of(&m.text)) {
            (Some(to), said) => {
                let (text, body) = said.unwrap_or(("", &m.text));
                out.reply_to = Some(Quote {
                    id: to.message,
                    part: to.part,
                    text: text.into(),
                    by: None,
                });
                out.text = body.into();
            }
            (None, Some((text, body))) => {
                out.reply_to = Some(Quote {
                    text: text.into(),
                    ..Quote::default()
                });
                out.text = body.into();
            }
            (None, None) => out.text = m.text,
        },
        _ => {
            out.text = match unfenced(&m.text, true) {
                Cow::Borrowed(_) => m.text,
                Cow::Owned(text) => text,
            }
        }
    }
    out.id = m.id;
    out
}

impl MentionIn {
    pub(crate) fn read(self) -> Option<Mention> {
        Some(match (self.person, self.machine, self.project) {
            (Some(id), ..) => Mention {
                who: Named::Person(id),
                name: self.name?,
            },
            (None, Some(machine), Some(project)) => Mention {
                who: Named::Bot(BotId { machine, project }),
                name: self.title?,
            },
            _ => return None,
        })
    }
}

fn quote(a: Answered) -> Quote {
    Quote {
        id: a.message,
        part: 0,
        text: a.quote,
        by: a.by,
    }
}

fn image(a: Attachment) -> Image {
    Image {
        attachment: a.id,
        name: a.name,
        width: a.width.unwrap_or(0),
        height: a.height.unwrap_or(0),
    }
}

fn file(a: Attachment) -> File {
    File {
        attachment: a.id,
        name: a.name,
        bytes: a.bytes,
        mime: a.mime,
    }
}

fn part(p: PartIn, words: &str, answered: impl FnOnce(&[String]) -> Option<String>) -> Part {
    let mut block = p.block.as_ref().and_then(|b| read_block(b.json()));
    let mut asks = false;
    if let Some(Block::Ask {
        options,
        answered: said,
        ..
    }) = &mut block
    {
        *said = if p.dismissed {
            Some("Dismissed".into())
        } else {
            answered(options)
        };
        asks = said.is_none();
    }
    Part {
        // A block's own source says nothing beside it.
        text: if block.is_some() {
            String::new()
        } else {
            unfenced(words, true).trim_end().into()
        },
        block,
        answers: p.answers.map(quote),
        asks,
        dismissed: p.dismissed,
    }
}

/// The block, when this build can draw it: a kind and version it knows, with the fields its drawing reads.
fn read_block(b: Json<'_>) -> Option<Block> {
    if b.get("v")?.u64()? != BLOCK_VERSION {
        return None;
    }
    let text = |key: &str| word(b, key).map(Cow::into_owned).unwrap_or_default();
    let strings = |j: Json<'_>| -> Option<Vec<String>> {
        j.items()?.map(|s| s.str().map(Cow::into_owned)).collect()
    };
    let title = text("title");
    Some(match &*word(b, "kind")? {
        "table" => Block::Table {
            title,
            columns: strings(b.get("columns")?)?,
            rows: b
                .get("rows")?
                .items()?
                .map(strings)
                .collect::<Option<_>>()?,
        },
        "chart" => {
            let x = strings(b.get("x")?)?;
            let series: Vec<(String, Vec<Option<f64>>)> = b
                .get("series")?
                .items()?
                .map(|s| {
                    let values: Vec<_> = s.get("values")?.items()?.map(|v| v.f64()).collect();
                    let name = word(s, "name").unwrap_or_default().into_owned();
                    (values.len() == x.len()).then_some((name, values))
                })
                .collect::<Option<_>>()?;
            if x.is_empty() || series.is_empty() {
                return None;
            }
            let yes = |key: &str| b.get(key).and_then(Json::bool) == Some(true);
            Block::Chart {
                kind: match word(b, "chart").as_deref() {
                    Some("bar") => ChartKind::Bar,
                    Some("area") => ChartKind::Area,
                    _ => ChartKind::Line,
                },
                title,
                unit: text("unit"),
                stacked: yes("stacked"),
                horizontal: yes("horizontal"),
                x,
                series,
            }
        }
        "diff" => match (b.get("files"), b.get("pr")) {
            (Some(files), None) => Block::Diff {
                title,
                files: files
                    .items()?
                    .map(|f| {
                        let patch = strings(f.get("hunks")?)?.join("\n");
                        let count = |c: char| patch.lines().filter(|l| l.starts_with(c)).count();
                        Some(DiffFile {
                            path: word(f, "path")?.into_owned(),
                            added: count('+') as u32,
                            removed: count('-') as u32,
                            patch,
                        })
                    })
                    .collect::<Option<_>>()?,
            },
            // A pull request's changes: it opens there.
            (None, Some(pr)) => pull(pr)?,
            _ => return None,
        },
        "pr" => pull(b)?,
        "agent" => match (word(b, "taskId"), b.get("threadRef")) {
            (Some(id), None) => Block::Agent {
                id: id.into_owned(),
                title: String::new(),
                state: String::new(),
            },
            (None, Some(thread)) => Block::Agent {
                id: word(thread, "threadId")?.into_owned(),
                title: String::new(),
                state: String::new(),
            },
            _ => return None,
        },
        "checklist" => Block::Checklist {
            title,
            items: b
                .get("items")?
                .items()?
                .map(|i| {
                    Some(CheckItem {
                        text: word(i, "text")?.into_owned(),
                        done: i.get("done").and_then(Json::bool) == Some(true),
                        active: i.get("active").and_then(Json::bool) == Some(true),
                    })
                })
                .collect::<Option<_>>()?,
        },
        kind @ ("image" | "file" | "clip") => {
            let number = |key: &str| b.get(key).and_then(Json::u64).unwrap_or(0);
            let (attachment, name) = (word(b, "attachmentId")?.into_owned(), text("name"));
            let caption = text("caption");
            if kind == "image" {
                Block::Image {
                    image: Image {
                        attachment,
                        name,
                        width: number("width") as u32,
                        height: number("height") as u32,
                    },
                    caption,
                }
            } else {
                Block::File {
                    file: File {
                        attachment,
                        name,
                        bytes: number("bytes"),
                        mime: text("mime"),
                    },
                    caption,
                }
            }
        }
        "ask" => {
            let options = b.get("options").map(strings).unwrap_or(Some(Vec::new()))?;
            if options.is_empty() && b.get("options").is_some() {
                return None;
            }
            Block::Ask {
                question: word(b, "question")?.into_owned(),
                options,
                answered: None,
            }
        }
        _ => return None,
    })
}

fn pull(b: Json<'_>) -> Option<Block> {
    Some(Block::Pr {
        repo: word(b, "repo")?.into_owned(),
        number: b.get("number")?.u64()?,
        title: word(b, "title").unwrap_or_default().into_owned(),
        state: String::new(),
    })
}

/// A person's message as an answer to a lead's ask.
#[derive(Clone, Debug, PartialEq)]
pub struct Answer {
    pub seq: u64,
    pub person: Option<String>,
    /// The bubble it replies to, and its words.
    pub to: Option<(String, u32, String)>,
}

impl Answer {
    pub fn of(m: &MessageIn) -> Option<Self> {
        (m.author == Who::Human).then(|| Answer {
            seq: m.seq,
            person: m.person.as_ref().map(|p| p.id.clone()),
            to: m.reply_to.as_ref().map(|to| {
                let body = reply_of(&m.text).map_or(m.text.as_str(), |(_, body)| body);
                (to.message.clone(), to.part, flat(body))
            }),
        })
    }
}

/// How the ask in bubble `part` of message `id` was answered, by the first of `after` that does.
pub fn answer<'a>(
    after: impl Iterator<Item = &'a Answer>,
    id: &str,
    seq: u64,
    part: u32,
    who: Option<&str>,
    options: &[String],
) -> Option<String> {
    for a in after.filter(|a| a.seq > seq) {
        match &a.to {
            None if who.is_none() || a.person.as_deref() == who => return Some("Answered".into()),
            Some((to, n, words)) if to == id && *n == part => {
                let usual = ["Approve".to_owned(), "Deny".to_owned()];
                let labels = if options.is_empty() {
                    &usual[..]
                } else {
                    options
                };
                let hit = labels
                    .iter()
                    .find(|l| l.to_lowercase() == words.to_lowercase());
                return Some(hit.map_or("Answered".into(), |l| format!("You answered: {l}")));
            }
            _ => {}
        }
    }
    None
}

/// A message as its row's line, without who wrote it; `None` for one that isn't: fleetd's own, an agent's, one still
/// being written, a request that has been answered.
pub fn line(m: &MessageIn) -> Option<String> {
    if !matches!(m.author, Who::Human | Who::Lead) || m.state == State::Streaming || !m.visible() {
        return None;
    }
    if let Some(item) = &m.item {
        let item = item.json();
        return Some(
            if word(item, "kind").as_deref() == Some("command_approval") {
                proposal(item)
                    .and_then(|input| bot_line(item, Json::parse_str(&input)?))
                    .unwrap_or("Asks for your approval".into())
            } else {
                "Asks for a secret".into()
            },
        );
    }
    let text = match m.author {
        Who::Human => reply_of(&m.text).map_or(m.text.as_str(), |(_, body)| body),
        _ => &m.text,
    };
    let bare = |text: &str| flat(&plain(&unfenced(text, false)));
    let mut out = if m.parts.is_empty() {
        bare(text)
    } else {
        let mut cut = Cut::new(text);
        let mut out = String::new();
        for p in &m.parts {
            let words = p
                .block
                .as_ref()
                .and_then(|b| block_line(b.json()))
                .map_or_else(|| bare(cut.slice(p.start, p.end)), |w| flat(&w));
            if words.is_empty() {
                continue;
            }
            if out.ends_with(['.', '!', '?', ':', '…']) {
                out.push(' ');
            } else if !out.is_empty() {
                out.push_str(" · ");
            }
            out.push_str(&words);
        }
        flat(&out)
    };
    if out.is_empty() {
        let names: Vec<&str> = m
            .attachments
            .iter()
            .map(|a| {
                if a.mime.starts_with("image/") {
                    "Photo"
                } else {
                    &a.name
                }
            })
            .collect();
        out = flat(&names.join(", "));
    }
    (!out.is_empty()).then_some(out)
}

/// What a block says in a row; `None` for a kind this build doesn't know, which says its words.
fn block_line(b: Json<'_>) -> Option<String> {
    let or = |key: &str, other: &str| word(b, key).map_or(other.into(), Cow::into_owned);
    Some(match &*word(b, "kind")? {
        "pr" => {
            let title = word(b, "title").map_or(String::new(), |t| format!(": {t}"));
            format!(
                "Pull request #{}{title}",
                b.get("number").map_or("", Json::raw)
            )
        }
        "ask" => or("question", ""),
        "checklist" => or("title", "A checklist"),
        "table" => or("title", "A table"),
        "chart" => or("title", ""),
        "diff" => "A diff".into(),
        "agent" => "An agent".into(),
        "image" => or("caption", "Photo"),
        "clip" => or("caption", "Clip"),
        "file" => word(b, "caption")
            .or(word(b, "name"))
            .map_or("File".into(), Cow::into_owned),
        "preview" => or("label", "A preview"),
        _ => return None,
    })
}

/// A proposed bot's card in the list, by how far it is ("Created: Garden").
fn bot_line(item: Json<'_>, input: Json<'_>) -> Option<String> {
    let title = word(input, "title")?;
    let by = word(item, "by");
    let stage = match &*word(item, "state")? {
        "open" => return None,
        "ran" => "Created",
        "failed" => "Not created",
        "approved" if input.get("projectId").is_none() => "Approved",
        "approved" if word(input, "repo").is_some() => "Cloning",
        "approved" => "Creating",
        _ => match by.as_deref() {
            Some("hub") => "Expired",
            Some(by) if !by.starts_with("human:") => "Withdrawn",
            _ => "Declined",
        },
    };
    Some(flat(&format!("{stage}: {title}")))
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub struct Nobody;
    impl People for Nobody {
        fn me(&self) -> Option<&str> {
            Some("p1")
        }
        fn name(&self, id: &str) -> Option<&str> {
            (id == "p2").then_some("Ada Now")
        }
        fn picture(&self, _: &str) -> Option<String> {
            None
        }
    }

    pub fn read(extra: &str) -> MessageIn {
        let json = format!(
            r#"{{"messageId":"m1","seq":7,"state":"final","createdAt":"2026-12-24T10:00:00.000Z",{extra}}}"#
        );
        MessageIn::wire(Json::parse_str(&json).unwrap()).unwrap()
    }

    #[test]
    fn a_leads_bubbles_are_cut_at_utf16_offsets() {
        let m = read(
            r#""author":"lead","text":"Hé 👋 there\n\nShip it? 🚀 no","parts":[
            {"start":0,"end":13,"answers":{"messageId":"m0","quote":"hi"}},
            {"start":13,"end":24,"block":{"v":1,"kind":"ask","question":"Ship it?","options":["Yes","No"]}},
            {"start":24,"end":999,"block":{"v":2,"kind":"ask","question":"Later"}}]"#,
        );
        assert_eq!(line(&m).unwrap(), "Hé 👋 there · Ship it? Later");
        let shown = message(m, &Nobody, |part, options| {
            assert_eq!((part, options.len()), (1, 2));
            None
        });
        assert_eq!(shown.parts[0].text, "Hé 👋 there");
        assert_eq!(shown.parts[0].answers.as_ref().unwrap().text, "hi");
        assert!(shown.parts[1].asks && shown.parts[1].text.is_empty());
        // One newer than this build shows as its words.
        assert_eq!(
            (shown.parts[2].text.as_str(), &shown.parts[2].block),
            ("no", &None)
        );
    }

    #[test]
    fn whose_words() {
        let other = message(
            read(
                r#""author":"human","text":"> q\n\nyes","person":{"personId":"p2","name":"Ada"},"replyTo":{"messageId":"m0","part":2},"clientRequestId":"key_1:abc""#,
            ),
            &Nobody,
            |_, _| None,
        );
        assert!(!other.mine && other.client_id.is_none());
        assert_eq!(other.person.unwrap().name, "Ada Now");
        assert_eq!(
            (other.text.as_str(), other.reply_to.unwrap().part),
            ("yes", 2)
        );
        let relay = message(
            read(r#""author":"agent","by":"Shop","text":"x","lead":{"handle":"h"}"#),
            &Nobody,
            |_, _| None,
        );
        assert_eq!(
            (relay.relay, relay.by.as_deref()),
            (Some(Relay::From), Some("Shop"))
        );
        // A person's words that came by a mention are theirs, and the named bot's answer says whose it is.
        let from = r#""mentionFrom":{"machineId":"devbox","projectId":"shop","title":"Shop","messageId":"m9"}"#;
        let came = |author: &str| {
            let m = format!(r#""author":"{author}","text":"x",{from}"#);
            message(read(&m), &Nobody, |_, _| None)
        };
        let (person, bot) = (came("human"), came("agent"));
        assert_eq!((person.relay, bot.relay), (None, None));
        assert_eq!(bot.by.as_deref(), Some("Lead of Shop"));
        assert_eq!(person.from.unwrap().message, "m9");
    }

    #[test]
    fn what_shows_and_what_it_says() {
        let card = |state: &str, by: &str| {
            read(&format!(
                r#""author":"lead","text":"","item":{{"kind":"command_approval","state":"{state}","by":"{by}","permission":{{"preview":{{"server":"fleetd","tool":"project_propose","input":"{{\"title\":\"Garden\",\"projectId\":\"p\",\"repo\":\"a/b\"}}"}}}}}}"#
            ))
        };
        assert_eq!(line(&card("open", "")).unwrap(), "Asks for your approval");
        assert_eq!(line(&card("approved", "")).unwrap(), "Cloning: Garden");
        assert_eq!(
            line(&card("denied", "human:x")).unwrap(),
            "Declined: Garden"
        );
        assert!(card("approved", "").pending() && !card("ran", "").pending());
        let secret = |state| {
            read(&format!(
                r#""author":"lead","text":"","item":{{"kind":"secret_request","state":"{state}"}}"#
            ))
        };
        assert!(secret("open").visible() && !secret("fulfilled").visible());
        assert!(!read(r#""author":"system","text":"merged""#).visible());
        assert!(read(r#""author":"system","text":"?","remembered":{"hold":"waiting"}"#).visible());
    }

    #[test]
    fn asks() {
        let yes = Answer::of(&read(
            r#""author":"human","text":"> Ship?\n\nYES","replyTo":{"messageId":"m0","part":1},"person":{"personId":"p1","name":""}"#,
        ));
        let one = [yes.unwrap()];
        let ask = |id, part, seq| answer(one.iter(), id, seq, part, None, &["Yes".into()]);
        assert_eq!(ask("m0", 1, 3).unwrap(), "You answered: Yes");
        assert_eq!((ask("m0", 0, 3), ask("m0", 1, 9)), (None, None));
        let plain = [Answer::of(&read(r#""author":"human","text":"ok""#)).unwrap()];
        assert!(answer(plain.iter(), "m0", 3, 1, None, &[]).is_some());
        assert!(answer(plain.iter(), "m0", 3, 1, Some("p2"), &[]).is_none());
    }
}
