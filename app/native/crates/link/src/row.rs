//! A bot's row in the list: what is known of it, and its second line. The words are today's app's
//! (`shared/rowLine.ts`, `shell/model.ts`, `shell/latest.ts`).
use crate::chat::{People, line};
use crate::json::Obj;
use crate::model::{Bot, BotId};
use crate::shapes::{ChatState, MessageIn, ProjectIn, Request, State, Who};
use crate::wire;

/// A bot at work whose newest line says no more.
pub const WORKING: &str = "Working…";

wire! {
    /// A chat's newest line, without who wrote it.
    Latest = "" {
        /// Empty when none of its newest messages is one to show.
        text "text": String,
        /// The person who wrote it: their id, empty from a hub before people; the lead has none.
        person "person": Option<String>,
        name "name": Option<String>,
        at "at": i64,
        /// The newest seq looked at, line or not.
        seq "seq": u64,
        /// When the message it is of last changed; an older copy read late never replaces it.
        rev "rev": Option<i64>,
        /// Its request had not ended, so it can change with no newer message.
        pending "pending": bool,
    }

    /// What the store keeps of a bot.
    Row = "" {
        bot "bot": crate::model::BotId,
        title "title": String,
        color "color": Option<String>,
        shape "shape": Option<String>,
        avatar "avatar": Option<String>,
        simple "simple": bool,
        active "active": i64,
        last_seq "lastSeq": u64,
        last_at "lastAt": i64,
        working "working": bool,
        needs_you "needsYou": bool,
        needs "needs": Option<Vec<String>>,
        status "status": Option<String>,
        seen "seen": Option<u64>,
        running "running": u32,
        blocked "blocked": Option<String>,
        /// Changes ready for this team to merge; a row kept by an earlier version says nothing of them.
        to_merge "toMerge": Option<u32>,
        /// Its model account stops it: what to do about it.
        stopped "stopped": Option<String>,
        latest "latest": Option<Latest>,
    }
}

impl Row {
    pub fn of(p: ProjectIn) -> Self {
        Row {
            bot: BotId {
                machine: p.machine,
                project: p.project,
            },
            title: p.title,
            color: p.color,
            shape: p.shape,
            avatar: p.avatar,
            simple: p.simple,
            active: p.active.0,
            last_seq: 0,
            last_at: 0,
            working: false,
            needs_you: false,
            needs: None,
            status: None,
            seen: None,
            running: 0,
            blocked: None,
            to_merge: None,
            stopped: None,
            latest: None,
        }
    }

    /// What a new snapshot doesn't say, kept from the row before it.
    pub fn keep(&mut self, was: Row) {
        self.seen = was.seen;
        self.running = was.running;
        self.blocked = was.blocked;
        self.latest = was.latest;
    }

    pub fn chat(&mut self, c: ChatState) {
        self.last_seq = c.last_seq;
        self.last_at = c.last_at.map_or(self.last_at, |t| t.0);
        self.working = c.working;
        self.needs_you = c.needs_you;
        self.needs = c.needs;
        self.status = c.status.map(|s| s.line).filter(|s| !s.is_empty());
        self.to_merge = c.to_merge;
        self.stopped = c.notice.and_then(|n| n.stop).map(|s| s.line);
    }

    pub fn json(&self) -> String {
        let int = |n: i64| n.to_string();
        Obj::new()
            .raw("bot", &id_json(&self.bot))
            .str("title", &self.title)
            .maybe(self.color.as_deref(), |o, v| o.str("color", v))
            .maybe(self.shape.as_deref(), |o, v| o.str("shape", v))
            .maybe(self.avatar.as_deref(), |o, v| o.str("avatar", v))
            .bool("simple", self.simple)
            .raw("active", &int(self.active))
            .num("lastSeq", self.last_seq)
            .raw("lastAt", &int(self.last_at))
            .bool("needsYou", self.needs_you)
            .maybe(self.needs.as_ref(), |o, v| {
                o.strs("needs", v.iter().map(String::as_str))
            })
            .maybe(self.status.as_deref(), |o, v| o.str("status", v))
            .maybe(self.seen, |o, v| o.num("seen", v))
            .maybe(self.blocked.as_deref(), |o, v| o.str("blocked", v))
            .num("toMerge", self.to_merge.unwrap_or(0).into())
            .maybe(self.stopped.as_deref(), |o, v| o.str("stopped", v))
            .raw("working", "false")
            .raw("running", "0")
            .maybe(self.latest.as_ref(), |o, l| {
                let latest = Obj::new()
                    .str("text", &l.text)
                    .maybe(l.person.as_deref(), |o, v| o.str("person", v))
                    .maybe(l.name.as_deref(), |o, v| o.str("name", v))
                    .raw("at", &int(l.at))
                    .num("seq", l.seq)
                    .maybe(l.rev, |o, v| o.raw("rev", &int(v)))
                    .bool("pending", l.pending);
                o.raw("latest", &latest.end())
            })
            .end()
    }

    /// The bot as the list shows it. `requests` are the workspace's open ones, `None` while they aren't read;
    /// `pin` is its place among the person's pins.
    pub fn show(
        &self,
        people: &impl People,
        requests: Option<&[Request]>,
        pin: Option<u32>,
    ) -> Bot {
        let me = people.me();
        let mine = |who: Option<&str>| who.is_none() || me.is_none() || who == me;
        let open: Vec<&Request> = requests
            .into_iter()
            .flatten()
            .filter(|r| {
                r.state == "open"
                    && r.bot == self.bot
                    && mine(r.asks.as_ref().map(|p| p.id.as_str()))
            })
            .collect();
        let needs_reply = self.needs_you
            && self
                .needs
                .as_ref()
                .is_none_or(|ids| me.is_none_or(|me| ids.iter().any(|id| id == me)));
        let stopped = || {
            self.stopped
                .as_ref()
                .map(|line| ("Stopped:".into(), line.clone()))
        };
        let mine = stopped().filter(|_| needs_reply).or_else(|| want(&open));
        let wants = mine.or_else(|| {
            needs_reply.then(|| {
                let words = if requests.is_some() {
                    "Waiting for your reply"
                } else {
                    "Waiting for you"
                };
                (String::new(), self.status.clone().unwrap_or(words.into()))
            })
        });
        let needs_you = wants.is_some();
        let merges = match self.to_merge.unwrap_or(0) {
            0 => None,
            1 => Some((String::new(), "A change to merge".into())),
            n => Some((String::new(), format!("{n} changes to merge"))),
        };
        let blocked = self.blocked.as_deref().map(first_line);
        // Stopped by what somebody else has to do, it says so in place of what it wants from this person.
        let (lead, text) = stopped()
            .or(wants)
            .or(merges)
            .or_else(|| {
                blocked.map(|why| match why {
                    "" => (String::new(), "Blocked".into()),
                    why => ("Blocked:".into(), why.into()),
                })
            })
            .unwrap_or_else(|| (String::new(), self.line(people)));
        let latest = self.latest.as_ref().filter(|l| !l.text.is_empty());
        Bot {
            id: self.bot.clone(),
            title: self.title.clone(),
            color: self.color.clone().unwrap_or_default(),
            shape: self.shape.clone().unwrap_or_default(),
            picture: self.picture(),
            simple: self.simple,
            pin,
            working: self.working,
            agents: self.running,
            needs_you,
            merges: self.to_merge.unwrap_or(0),
            stopped: self.stopped.is_some(),
            blocked: blocked.is_some(),
            unread: self.seen.is_some_and(|seen| self.last_seq > seen) as u32,
            preview: text,
            preview_lead: lead,
            at: match latest {
                Some(l) => l.at,
                None if self.last_at > 0 => self.last_at,
                None => self.active,
            },
        }
    }

    pub fn picture(&self) -> Option<String> {
        let avatar = self.avatar.as_deref()?;
        let BotId { machine, project } = &self.bot;
        Some(format!("bot/{machine}/{project}/{avatar}"))
    }

    /// The line of a bot nothing waits on.
    fn line(&self, people: &impl People) -> String {
        if self.working {
            return WORKING.into();
        }
        if let Some(status) = &self.status {
            return status.clone();
        }
        let Some(latest) = &self.latest else {
            return if self.last_seq == 0 {
                "No messages yet".into()
            } else {
                String::new()
            };
        };
        if !latest.text.is_empty() {
            return match &latest.person {
                None => latest.text.clone(),
                Some(id) => {
                    let name = people.name(id).or(latest.name.as_deref()).unwrap_or("");
                    let first = name.split_whitespace().next().unwrap_or("");
                    let me = id.is_empty() || people.me() == Some(id) || first.is_empty();
                    format!("{}: {}", if me { "You" } else { first }, latest.text)
                }
            };
        }
        match self.running {
            0 if self.last_seq == 0 => "No messages yet".into(),
            0 => "Idle".into(),
            1 => "1 agent working".into(),
            n => format!("{n} agents working"),
        }
    }

    /// Its newest messages have to be read for its line.
    pub fn stale(&self) -> bool {
        self.last_seq > self.latest.as_ref().map_or(0, |l| l.seq)
    }
}

pub fn id_json(bot: &BotId) -> String {
    Obj::new()
        .str("machineId", &bot.machine)
        .str("projectId", &bot.project)
        .end()
}

fn first_line(s: &str) -> &str {
    s.split('\n').next().unwrap_or("").trim()
}

/// What the open requests ask, the most pressing first: a secret, a sign-in, then an approval.
fn want(open: &[&Request]) -> Option<(String, String)> {
    let of =
        |kind: &str| -> Vec<&Request> { open.iter().filter(|r| r.kind == kind).copied().collect() };
    let (secrets, approvals) = (of("secret"), of("approval"));
    let secret = !secrets.is_empty();
    let all = if secret { secrets } else { approvals };
    let first = all.first()?;
    let n = all.len();
    let what = match (&first.secure, &first.gated) {
        (Some(s), _) if s.sign_in.is_some() => s.site.name.clone(),
        (Some(s), _) => format!("{} for {}", s.label, s.site.name),
        (None, Some(g)) => g.reason.clone(),
        (None, None) => first.text.clone(),
    };
    let what = first_line(&what);
    let sign_in = all
        .iter()
        .all(|r| r.secure.as_ref().is_some_and(|s| s.sign_in.is_some()));
    let (one, many) = match (secret, sign_in) {
        (true, true) => (
            ("Sign in:", "A sign-in to fill in"),
            ("sign-ins", "sign-ins to fill in"),
        ),
        (true, false) => (
            ("Enter a secret:", "A secret to enter"),
            ("secrets to enter", "secrets to enter"),
        ),
        _ => (("Approve:", "1 to approve"), ("to approve", "to approve")),
    };
    Some(match (what, n) {
        ("", 1) => (String::new(), one.1.into()),
        ("", n) => (String::new(), format!("{n} {}", many.1)),
        (what, 1) => (one.0.into(), what.into()),
        (what, n) => (format!("{n} {}:", many.0), what.into()),
    })
}

/// The newest line among `messages`, given the one held; and the newest settled seq among them.
pub fn latest_of(messages: &[MessageIn], held: Option<&Latest>) -> Latest {
    let mut before = held.cloned();
    let mut newest: Vec<&MessageIn> = messages.iter().collect();
    newest.sort_by_key(|m| std::cmp::Reverse(m.seq));
    let settled = newest
        .iter()
        .find(|m| m.state != State::Streaming)
        .map_or(0, |m| m.seq);
    let seq = settled.max(before.as_ref().map_or(0, |b| b.seq));
    for m in newest {
        let at = m.created.0;
        let rev = m.updated.unwrap_or(m.created).0;
        if let Some(b) = &before
            && m.seq <= b.seq
            && (!b.text.is_empty() && at < b.at
                || at == b.at && b.rev.is_some_and(|held| rev < held))
        {
            break;
        }
        let Some(text) = line(m) else {
            // The request the line is of has been answered: the message before it says the line.
            if let Some(b) = before.as_mut()
                && at == b.at
                && (m.item.is_some() || m.import.is_some())
            {
                *b = lineless(b.seq);
            }
            continue;
        };
        let person = m.person.as_ref();
        let human = m.author == Who::Human;
        return Latest {
            text,
            person: human.then(|| person.map_or(String::new(), |p| p.id.clone())),
            name: person.filter(|_| human).map(|p| p.name.clone()),
            at,
            seq,
            rev: (m.item.is_some() || m.updated.is_some()).then_some(rev),
            pending: m.pending(),
        };
    }
    before.map_or(lineless(seq), |b| Latest { seq, ..b })
}

pub fn lineless(seq: u64) -> Latest {
    Latest {
        text: String::new(),
        person: None,
        name: None,
        at: 0,
        seq,
        rev: None,
        pending: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::tests::{Nobody, read};
    use crate::json::Json;
    use crate::wire::Wire;

    fn row() -> Row {
        Row::wire(
            Json::parse_str(
                r#"{"bot":{"machineId":"m","projectId":"p"},"title":"Shop","active":5,"lastSeq":7,"lastAt":6,"running":2}"#,
            )
            .unwrap(),
        )
        .unwrap()
    }

    fn said(row: &Row, requests: Option<&[Request]>) -> (String, String) {
        let bot = row.show(&Nobody, requests, None);
        (bot.preview_lead, bot.preview)
    }

    #[test]
    fn the_most_pressing_line_shows() {
        let mut row = row();
        let one = |lead: &str, text: &str| (lead.to_owned(), text.to_owned());
        assert_eq!(said(&row, None), one("", ""));
        row.latest = Some(lineless(7));
        assert_eq!(said(&row, None), one("", "2 agents working"));
        row.latest = Some(latest_of(
            &[read(
                r#""author":"human","text":"**go**","person":{"personId":"p2","name":"Ada"}"#,
            )],
            None,
        ));
        assert_eq!(said(&row, None), one("", "Ada: go"));
        row.status = Some("Two left".into());
        assert_eq!(said(&row, None), one("", "Two left"));
        row.working = true;
        assert_eq!(said(&row, None), one("", "Working…"));
        row.blocked = Some("No model\nconnected".into());
        assert_eq!(said(&row, None), one("Blocked:", "No model"));
        row.needs_you = true;
        row.needs = Some(vec!["p2".into()]);
        assert_eq!(said(&row, None), one("Blocked:", "No model"));
        row.needs = None;
        assert_eq!(said(&row, Some(&[])), one("", "Two left"));
        let request = |json: &str| {
            let ask = format!(
                r#"{{"projectRef":{{"machineId":"m","projectId":"p"}},"state":"open",{json}}}"#
            );
            Request::wire(Json::parse_str(&ask).unwrap()).unwrap()
        };
        let mut open = vec![
            request(r#""kind":"approval","text":"x","gated":{"reason":"Migrate"}"#),
            request(r#""kind":"approval","text":"y","for":{"personId":"p2","name":""}"#),
        ];
        assert_eq!(said(&row, Some(&open)), one("Approve:", "Migrate"));
        open.push(request(
            r#""kind":"secret","text":"","secureInput":{"label":"L","site":{"name":"Visa"},"signIn":{}}"#,
        ));
        assert_eq!(said(&row, Some(&open)), one("Sign in:", "Visa"));
    }

    #[test]
    fn a_change_to_merge_waits_and_a_stopped_bot_says_what_to_do() {
        let state = |more: &str| {
            let json = format!(
                r#"{{"projectRef":{{"machineId":"m","projectId":"p"}},"lastSeq":7,"needsYou":false{more}}}"#
            );
            ChatState::wire(Json::parse_str(&json).unwrap()).unwrap()
        };
        let mut row = row();
        row.latest = Some(lineless(7));
        row.chat(state(r#","toMerge":1"#));
        let bot = row.show(&Nobody, None, None);
        assert_eq!((bot.waits(), &*bot.preview), (true, "A change to merge"));
        row.chat(state(r#","toMerge":3"#));
        assert_eq!(said(&row, None).1, "3 changes to merge");
        row.blocked = Some("No machine".into());
        assert_eq!(said(&row, None).1, "3 changes to merge");
        row.blocked = None;

        let stop = r#""waitEndedNotice":{"label":"No credit left","tone":"danger","at":"2026-12-25T10:00:00Z","stop":{"line":"Add credit to go on"}}"#;
        row.chat(state(&format!(",{stop}")));
        let bot = row.show(&Nobody, None, None);
        assert_eq!(
            (&*bot.preview_lead, &*bot.preview),
            ("Stopped:", "Add credit to go on")
        );
        assert!(!bot.waits() && bot.stopped, "somebody else has to end it");
        let back = Row::wire(Json::parse_str(&row.json()).unwrap()).unwrap();
        assert_eq!(back.stopped, row.stopped);
        row.needs_you = true;
        assert!(row.show(&Nobody, None, None).needs_you);
        row.chat(state(""));
        assert_eq!(
            said(&row, None),
            (String::new(), "2 agents working".into()),
            "it goes on"
        );
    }

    #[test]
    fn an_answered_requests_line_goes_and_an_older_copy_changes_nothing() {
        let asked =
            read(r#""author":"lead","text":"","item":{"kind":"secret_request","state":"open"}"#);
        let held = latest_of(&[asked], None);
        assert!(held.pending && held.text == "Asks for a secret");
        let ended = read(
            r#""author":"lead","text":"","updatedAt":"2026-12-24T11:00:00Z","item":{"kind":"secret_request","state":"fulfilled"}"#,
        );
        assert_eq!(latest_of(&[ended], Some(&held)).text, "");
        let newer = Latest {
            rev: Some(i64::MAX),
            ..held
        };
        let late = read(r#""author":"lead","text":"late""#);
        assert_eq!(latest_of(&[late], Some(&newer)), newer);
        let kept = Row {
            latest: Some(newer),
            simple: true,
            ..row()
        };
        let back = Row::wire(Json::parse_str(&kept.json()).unwrap()).unwrap();
        assert!(back.simple && back.show(&Nobody, None, None).simple);
        assert_eq!((back.latest, back.last_seq), (kept.latest, 7));
    }
}
