//! The messages on their way to the hub. Each is on disk, files and all, before it goes, so it survives a drop, a
//! restart and a crash; the hub takes a message once by its id, however often it is sent. One chat's go in the order
//! they were written, each once the one before it is there.
use std::time::Instant;

use crate::conn::CallError;
use crate::json::{Json, Obj};
use crate::model::{Author, BotId, File, Image, Mention, Message, Named, Quote, Say, Upload};
use crate::row::id_json;
use crate::shapes::{ChipIn, MentionIn, Piece, ReplyTo, Stored};
use crate::store::Store;
use crate::wire::{Time, Wire};
use crate::{b64, wire, words};

/// A file up to this goes in one call, unmeasured (`shared/transfer.ts` says why each of these is what it is).
const ONE_CALL: u64 = 256 * 1024;
const FIRST_PIECE: u64 = 65_535;
const PIECE_MOST: u64 = 512 * 1024;
/// How long a piece should take on the link, in ms.
const PIECE_TAKES: u64 = 6000;
/// Unanswered calls of one message before it is said not to have gone.
const TRIES: u32 = 2;

wire! {
    /// A message as it waits on disk.
    Letter = "" {
        id "id": String,
        bot "bot": crate::model::BotId,
        text "text": String,
        at "at": i64,
        reply "reply": Option<ReplyTo>,
        /// The words it replies to, and who wrote them.
        quote "quote": Option<String>,
        by "by": Option<String>,
        mentions "mentions": Vec<MentionIn>,
        skills "skills": Vec<String>,
        /// Their places are in `text`.
        chips "chips": Vec<ChipIn>,
        now "now": bool,
        files "files": Vec<Enclosed>,
        failed "failed": Option<String>,
    }
    Enclosed = "" {
        name "name": String,
        mime "mime": String,
        bytes "bytes": u64,
        /// The hub's, once it has the file.
        id "id": Option<String>,
    }
}

struct Out {
    letter: Letter,
    /// A call of it is on its way, since then.
    flying: Option<Instant>,
    tries: u32,
    up: Going,
}

/// A file on its way up in pieces.
#[derive(Default)]
struct Going {
    upload: Option<String>,
    at: u64,
    /// The next piece, by how fast the last went; 0 before one did.
    size: u64,
    /// The bytes in the call on its way; the last piece goes with the put.
    sent: u64,
    put: bool,
    /// The piece on its way went before, unanswered.
    again: bool,
    /// The file went from its start a second time already.
    fresh: bool,
}

#[derive(Default)]
pub struct Outbox(Vec<Out>);

/// What to call next, by the message it is for.
pub enum Step {
    Send(String, String),
    Put(String, &'static str, String),
}

impl Out {
    fn new(letter: Letter) -> Self {
        Out {
            letter,
            flying: None,
            tries: 0,
            up: Going::default(),
        }
    }

    fn save(&self, store: &Store) {
        let l = &self.letter;
        let file = |f: &Enclosed| {
            Obj::new()
                .str("name", &f.name)
                .str("mime", &f.mime)
                .num("bytes", f.bytes)
                .maybe(f.id.as_deref(), |o, id| o.str("id", id))
                .end()
        };
        let files: Vec<String> = l.files.iter().map(file).collect();
        let json = Obj::new()
            .str("id", &l.id)
            .raw("bot", &id_json(&l.bot))
            .str("text", &l.text)
            .raw("at", &l.at.to_string())
            .maybe(l.reply.as_ref(), |o, r| o.raw("reply", &reply_json(r)))
            .maybe(l.quote.as_deref(), |o, q| o.str("quote", q))
            .maybe(l.by.as_deref(), |o, q| o.str("by", q))
            .raw("mentions", &names(&l.mentions, true))
            .strs("skills", l.skills.iter().map(String::as_str))
            .raw("chips", &picks(&l.chips, 0))
            .bool("now", l.now)
            .raw("files", &format!("[{}]", files.join(",")))
            .maybe(l.failed.as_deref(), |o, f| o.str("failed", f))
            .end();
        let _ = store.save_out(&l.id, &json);
    }

    fn message(&self) -> Message {
        let l = &self.letter;
        let mut out = Message {
            author: Author::Human,
            mine: true,
            text: l.text.clone(),
            at: l.at,
            client_id: Some(l.id.clone()),
            failed: l.failed.clone(),
            reply_to: l.reply.as_ref().map(|r| Quote {
                id: r.message.clone(),
                part: r.part,
                text: l.quote.clone().unwrap_or_default(),
                by: l.by.clone(),
            }),
            mentions: l
                .mentions
                .iter()
                .cloned()
                .filter_map(MentionIn::read)
                .collect(),
            chips: crate::chat::chips(l.chips.clone(), &l.text),
            ..Message::default()
        };
        for f in &l.files {
            let attachment = f.id.clone().unwrap_or_default();
            if f.mime.starts_with("image/") {
                out.images.push(Image {
                    attachment,
                    name: f.name.clone(),
                    ..Image::default()
                });
            } else {
                out.files.push(File {
                    attachment,
                    name: f.name.clone(),
                    bytes: f.bytes,
                    mime: f.mime.clone(),
                });
            }
        }
        out
    }

    fn step(&mut self, store: &Store) -> Step {
        let l = &self.letter;
        let id = l.id.clone();
        self.flying = Some(Instant::now());
        let Some((n, file)) = l.files.iter().enumerate().find(|(_, f)| f.id.is_none()) else {
            let text = match &l.quote {
                Some(quote) if l.reply.is_some() => words::reply(quote, &l.text),
                _ => l.text.clone(),
            };
            let files: Vec<&str> = l.files.iter().filter_map(|f| f.id.as_deref()).collect();
            let input = Obj::new()
                .raw("projectRef", &id_json(&l.bot))
                .str("text", &text)
                .str("clientRequestId", &l.id)
                .maybe((!files.is_empty()).then_some(files), |o, f| {
                    o.strs("attachments", f)
                })
                .maybe(l.reply.as_ref(), |o, r| o.raw("replyTo", &reply_json(r)))
                .maybe((!l.mentions.is_empty()).then_some(&l.mentions), |o, all| {
                    o.raw("mentions", &names(all, false))
                })
                .maybe((!l.skills.is_empty()).then_some(&l.skills), |o, all| {
                    o.strs("skills", all.iter().map(String::as_str))
                })
                .maybe((!l.chips.is_empty()).then_some(&l.chips), |o, all| {
                    let before = text.strip_suffix(l.text.as_str()).unwrap_or_default();
                    o.raw("chips", &picks(all, words::units(before)))
                })
                .maybe(l.now.then_some(()), |o, _| o.bool("now", true))
                .maybe(time_zone().as_deref(), |o, tz| o.str("tz", tz));
            return Step::Send(id, input.end());
        };
        let up = &mut self.up;
        let rest = file.bytes.saturating_sub(up.at);
        up.put = rest <= up.size.max(if up.size == 0 { ONE_CALL } else { 0 });
        up.sent = if up.put {
            rest
        } else {
            up.size.max(FIRST_PIECE)
        };
        let bytes = store.file(&l.id, n, up.at, up.sent as usize);
        let input = Obj::new().str("dataB64", &b64::standard(&bytes.unwrap_or_default()));
        let input = input.maybe(up.upload.as_deref(), |o, id| o.str("uploadId", id));
        if up.put {
            let input = input.str("name", &file.name).str("mime", &file.mime);
            Step::Put(id, "attachment_put", input.end())
        } else {
            let input = input.maybe(up.upload.as_ref(), |o, _| o.num("offset", up.at));
            Step::Put(id, "attachment_part", input.end())
        }
    }
}

fn reply_json(r: &ReplyTo) -> String {
    Obj::new()
        .str("messageId", &r.message)
        .num("part", r.part as u64)
        .end()
}

/// Who is named, as the hub takes it; `whole` with the names too, as they are kept here.
fn names(all: &[MentionIn], whole: bool) -> String {
    let one = |m: &MentionIn| {
        let id =
            |o: Obj, key: &str, v: &Option<String>| o.maybe(v.as_deref(), |o, v| o.str(key, v));
        let out = Obj::new().str("kind", if m.person.is_some() { "person" } else { "bot" });
        let out = id(out, "machineId", &m.machine);
        let out = id(id(out, "projectId", &m.project), "personId", &m.person);
        match whole {
            true => id(id(out, "title", &m.title), "name", &m.name).end(),
            false => out.end(),
        }
    };
    format!("[{}]", all.iter().map(one).collect::<Vec<_>>().join(","))
}

/// The chips, `after` so many units of a quote.
fn picks(all: &[ChipIn], after: u32) -> String {
    let one = |c: &ChipIn| {
        let place =
            |o: Obj, key: &str, v: Option<u32>| o.maybe(v, |o, v| o.num(key, (v + after).into()));
        let out = Obj::new().str("model", &c.model);
        let out = out.maybe(c.level.as_deref(), |o, v| o.str("effort", v));
        let out = out.maybe(c.speed.as_deref(), |o, v| o.str("speed", v));
        place(place(out, "start", c.start), "end", c.end).end()
    };
    format!("[{}]", all.iter().map(one).collect::<Vec<_>>().join(","))
}

fn kept(m: Mention) -> MentionIn {
    let none = MentionIn {
        machine: None,
        project: None,
        title: None,
        person: None,
        name: None,
    };
    match m.who {
        Named::Bot(bot) => MentionIn {
            machine: Some(bot.machine),
            project: Some(bot.project),
            title: Some(m.name),
            ..none
        },
        Named::Person(id) => MentionIn {
            person: Some(id),
            name: Some(m.name),
            ..none
        },
    }
}

/// The link's fault, not the hub's: it goes again.
fn link_down(code: &str) -> bool {
    matches!(code, "disconnected" | "offline" | "timeout")
}

impl Outbox {
    pub fn load(store: &Store) -> Self {
        let read = |json: String| Json::parse_str(&json).and_then(Letter::wire);
        Outbox(
            store
                .outbox()
                .into_iter()
                .filter_map(read)
                .map(Out::new)
                .collect(),
        )
    }

    /// The messages of a chat that the hub doesn't have, as the window shows them.
    pub fn waiting(&self, bot: &BotId) -> Vec<Message> {
        let of = self.0.iter().filter(|o| o.letter.bot == *bot);
        of.map(Out::message).collect()
    }

    /// A message to send, or one to send again.
    pub fn put(&mut self, store: &Store, bot: &BotId, id: String, say: Say) -> Message {
        let Say { text, files, .. } = say;
        let mut failed = None;
        let mut keep = |n: usize, f: &Upload| {
            if let Err(e) = store.save_file(&id, n, &f.bytes) {
                failed = Some(format!("{} couldn't be read: {e}.", f.name));
            }
        };
        if let Some(out) = self.0.iter_mut().find(|o| o.letter.id == id) {
            files.iter().enumerate().for_each(|(n, f)| keep(n, f));
            out.letter.failed = failed;
            out.tries = 0;
            out.save(store);
            return out.message();
        }
        let enclosed = files.into_iter().enumerate().map(|(n, f)| {
            keep(n, &f);
            Enclosed {
                name: f.name,
                mime: f.mime,
                bytes: f.bytes.len() as u64,
                id: None,
            }
        });
        let files = enclosed.collect();
        let (reply, quote, by) = match say.reply_to {
            Some(q) => (
                Some(ReplyTo {
                    message: q.id,
                    part: q.part,
                }),
                Some(q.text),
                q.by,
            ),
            None => (None, None, None),
        };
        let place = |at: usize| Some(words::units(&text[..at]));
        let chips = say.chips.into_iter().map(|c| ChipIn {
            start: place(c.at.start),
            end: place(c.at.end),
            model: c.model,
            level: c.level,
            speed: c.speed,
        });
        let chips = chips.collect();
        let out = Out::new(Letter {
            id,
            bot: bot.clone(),
            text,
            at: Time::now().0,
            reply,
            quote,
            by,
            mentions: say.mentions.into_iter().map(kept).collect(),
            skills: say.skills,
            chips,
            now: say.now,
            files,
            failed,
        });
        out.save(store);
        let message = out.message();
        self.0.push(out);
        message
    }

    /// A new link: what was unanswered goes again.
    pub fn again(&mut self) {
        for out in &mut self.0 {
            out.flying = None;
            if out.tries >= TRIES {
                out.letter.failed = None;
            }
            out.tries = 0;
        }
    }

    /// What can go now: each chat's first that hasn't failed, unless it is on its way.
    pub fn steps(&mut self, store: &Store) -> Vec<Step> {
        let mut out = Vec::new();
        let mut busy: Vec<BotId> = Vec::new();
        for o in self.0.iter_mut().filter(|o| o.letter.failed.is_none()) {
            if busy.contains(&o.letter.bot) {
                continue;
            }
            busy.push(o.letter.bot.clone());
            if o.flying.is_none() {
                out.push(o.step(store));
            }
        }
        out
    }

    /// The hub has it: whose chat it is in.
    pub fn arrived(&mut self, store: &Store, id: &str) -> Option<BotId> {
        let at = self.0.iter().position(|o| o.letter.id == id)?;
        let out = self.0.remove(at);
        store.drop_out(id, out.letter.files.len());
        Some(out.letter.bot)
    }

    pub fn drop(&mut self, store: &Store, id: &str) {
        self.arrived(store, id);
    }

    /// A call of it came to nothing: the message to show as not gone, when it won't go again by itself.
    pub fn refused(&mut self, store: &Store, id: &str, e: CallError) -> Option<(BotId, Message)> {
        let out = self.0.iter_mut().find(|o| o.letter.id == id)?;
        out.flying = None;
        out.up.again = true;
        if link_down(&e.code) {
            out.tries += (e.code == "timeout") as u32;
            if out.tries < TRIES {
                return None;
            }
        }
        out.letter.failed = Some(e.message);
        // One the link kept from an answer goes again with the next link, after a start too.
        if !link_down(&e.code) {
            out.save(store);
        }
        Some((out.letter.bot.clone(), out.message()))
    }

    /// The answer to a piece of its files.
    pub fn stored(
        &mut self,
        store: &Store,
        id: &str,
        answer: Result<Json<'_>, CallError>,
    ) -> Option<(BotId, Message)> {
        let out = self.0.iter_mut().find(|o| o.letter.id == id)?;
        let json = match answer {
            Ok(json) => json,
            Err(e) => {
                // A hub that forgot the upload, or never took the same piece twice: once more, from the start.
                let up = &mut out.up;
                if up.again && !up.fresh && up.upload.is_some() && !link_down(&e.code) {
                    out.up = Going {
                        fresh: true,
                        size: up.size,
                        ..Going::default()
                    };
                    out.flying = None;
                    return None;
                }
                return self.refused(store, id, e);
            }
        };
        let took = out
            .flying
            .take()
            .map_or(1, |at| at.elapsed().as_millis() as u64);
        out.tries = 0;
        out.up.again = false;
        if out.up.put {
            if let (Some(got), Some(file)) = (
                Stored::wire(json),
                out.letter.files.iter_mut().find(|f| f.id.is_none()),
            ) {
                file.id = Some(got.id);
                out.up = Going {
                    size: out.up.size,
                    ..Going::default()
                };
                out.save(store);
                return None;
            }
        } else if let Some(got) = Piece::wire(json) {
            out.up.upload = Some(got.upload);
            out.up.at += out.up.sent;
            let pace = out.up.sent * PIECE_TAKES / took.max(1) / 3 * 3;
            out.up.size = pace.clamp(FIRST_PIECE, PIECE_MOST);
            return None;
        }
        out.letter.failed = Some("The workspace didn't store the file.".into());
        Some((out.letter.bot.clone(), out.message()))
    }
}

/// The person's time zone by its name, from where the system keeps it.
pub fn time_zone() -> Option<String> {
    let link = std::fs::read_link("/etc/localtime").ok()?;
    let name = link.to_str()?.split_once("zoneinfo/")?.1;
    // As today's app names it.
    let name = if name == "Etc/UTC" { "UTC" } else { name };
    (name.len() <= 64).then(|| name.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Chip;
    use crate::store::tests::Temp;

    /// Whom a message names, and that it can't wait, outlive a restart; the hub is told who by id alone.
    #[test]
    fn a_waiting_message_keeps_whom_it_names() {
        let dir = Temp::new("outbox-names");
        let store = Store::open(dir.0.clone());
        let bot = |id: &str| BotId {
            machine: "devbox".into(),
            project: id.into(),
        };
        let say = Say {
            text: "@Docs @Ada $tone".into(),
            mentions: vec![
                Mention {
                    who: Named::Bot(bot("docs")),
                    name: "Docs".into(),
                },
                Mention {
                    who: Named::Person("p1".into()),
                    name: "Ada".into(),
                },
            ],
            skills: vec!["tone".into()],
            now: true,
            ..Say::default()
        };
        let told = say.mentions.clone();
        Outbox::default().put(&store, &bot("website"), "c1".into(), say);
        let mut kept = Outbox::load(&store);
        assert_eq!(kept.waiting(&bot("website"))[0].mentions, told);
        let steps = kept.steps(&store);
        let [Step::Send(_, input)] = &steps[..] else {
            panic!("one call");
        };
        assert!(!input.contains("chips"), "{input}");
        let ids = r#""mentions":[{"kind":"bot","machineId":"devbox","projectId":"docs"},{"kind":"person","personId":"p1"}],"skills":["tone"],"now":true"#;
        assert!(input.contains(ids), "{input}");
    }

    /// Sent again after a restart, a message is the one on disk: the window no longer knows which skills it named.
    #[test]
    fn a_message_sent_again_keeps_its_skills() {
        let dir = Temp::new("outbox-again");
        let store = Store::open(dir.0.clone());
        let bot = BotId {
            machine: "devbox".into(),
            project: "website".into(),
        };
        let say = |skills: &[&str]| Say {
            text: "$tone please".into(),
            skills: skills.iter().map(ToString::to_string).collect(),
            ..Say::default()
        };
        let mut first = Outbox::default();
        first.put(&store, &bot, "c1".into(), say(&["tone"]));
        let no = CallError::new("refused", "No.".into());
        assert!(first.refused(&store, "c1", no).is_some());
        let mut kept = Outbox::load(&store);
        assert!(kept.steps(&store).is_empty(), "it waits for the person");
        kept.put(&store, &bot, "c1".into(), say(&[]));
        for mut out in [kept, Outbox::load(&store)] {
            let steps = out.steps(&store);
            let [Step::Send(_, input)] = &steps[..] else {
                panic!("one call")
            };
            assert!(input.contains(r#""skills":["tone"]"#), "{input}");
        }
    }

    /// The hub runs a link's calls side by side: only one sent once the one before it is answered is sure to land after.
    #[test]
    fn messages_go_as_written_after_a_break() {
        let dir = Temp::new("outbox-order");
        let store = Store::open(dir.0.clone());
        let bot = |id: &str| BotId {
            machine: "devbox".into(),
            project: id.into(),
        };
        let mut out = Outbox::default();
        let put = |out: &mut Outbox, to: &str, id: &str| {
            let say = Say {
                text: id.into(),
                ..Say::default()
            };
            out.put(&store, &bot(to), id.into(), say);
        };
        let next = |out: &mut Outbox| -> Vec<String> {
            let id = |s| match s {
                Step::Send(id, _) | Step::Put(id, ..) => id,
            };
            out.steps(&store).into_iter().map(id).collect()
        };
        put(&mut out, "website", "one");
        assert_eq!(next(&mut out), ["one"]);
        // The hub took it, and the link went with its answer.
        let gone = CallError::new("disconnected", "Gone.".into());
        assert!(out.refused(&store, "one", gone).is_none());
        for id in ["two", "refused", "deleted", "three"] {
            put(&mut out, "website", id);
        }
        put(&mut out, "docs", "elsewhere");
        out.again();
        assert_eq!(next(&mut out), ["one", "elsewhere"]);
        put(&mut out, "website", "as it returns");
        assert!(next(&mut out).is_empty(), "each waits for the one before");
        out.arrived(&store, "one");
        assert_eq!(next(&mut out), ["two"]);
        out.arrived(&store, "two");
        assert_eq!(next(&mut out), ["refused"]);
        let no = CallError::new("invalid", "No.".into());
        assert!(out.refused(&store, "refused", no).is_some());
        out.drop(&store, "deleted");
        assert_eq!(next(&mut out), ["three"]);
        out.arrived(&store, "three");
        assert_eq!(next(&mut out), ["as it returns"]);
    }

    #[test]
    fn a_picked_model_keeps_its_place_behind_a_quote_and_an_emoji() {
        let dir = Temp::new("outbox-chips");
        let store = Store::open(dir.0.clone());
        let bot = BotId {
            machine: "devbox".into(),
            project: "website".into(),
        };
        let say = Say {
            text: "🚀 Opus high, go".into(),
            reply_to: Some(Quote {
                id: "m1".into(),
                part: 0,
                text: "Ship é?".into(),
                by: None,
            }),
            chips: vec![Chip {
                at: 5..14,
                model: "claude-opus-5-6".into(),
                level: Some("high".into()),
                speed: None,
            }],
            ..Say::default()
        };
        let told = say.chips.clone();
        assert_eq!(&say.text[5..14], "Opus high");
        Outbox::default().put(&store, &bot, "c1".into(), say);
        let mut kept = Outbox::load(&store);
        assert_eq!(kept.waiting(&bot)[0].chips, told);
        let steps = kept.steps(&store);
        let [Step::Send(_, input)] = &steps[..] else {
            panic!("one call");
        };
        // "> Ship é?" and two line ends are 11 units, the rocket and its space 3.
        let chips = r#""chips":[{"model":"claude-opus-5-6","effort":"high","start":14,"end":23}]"#;
        assert!(input.contains(chips), "{input}");
    }
}
