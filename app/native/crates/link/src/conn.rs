//! One live connection to a hub: the sign-in on every connect, a snapshot, then the event stream from its cursor. After
//! a drop the stream picks up after the last event that was applied, when few enough were missed. It dials again by
//! itself, backing off, until the hub refuses the key.
//!
//! The rules and their times are today's app's (app/desktop/src/main/hub/client.ts says why each is what it is). What
//! differs is how it runs: one thread asleep in `poll` until a byte, a command or a deadline, and a steady ping only
//! once nothing has been heard for its interval.
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt::Write as _;
use std::time::{Duration, Instant};

use crate::address::Origin;
use crate::json::{Json, Obj, quote};
use crate::model::{Cause, Conn, Why};
use crate::net::{self, NetError, Stream, Wait};
use crate::ws::{self, Got, Reader, Writer};
use crate::{b64, http, wire::Time};

const FEATURES: [&str; 3] = ["deflate", "review_split", "held_time"];

pub const CALL_TIMEOUT: Duration = Duration::from_secs(30);
/// Calls the hub runs at once for one connection; one past it waits here, in order.
const IN_FLIGHT: usize = 32;
/// A call frame over this is refused before it's sent.
const CALL_MOST: usize = 1024 * 1024 + 4096;
/// A frame this long goes compressed to a hub that reads it.
const DEFLATE_UP: usize = 16 * 1024;

const READY_WITHIN: Duration = Duration::from_secs(15);
const WAKE_READY_WITHIN: Duration = Duration::from_secs(1);
const WAKE_PROBE: Duration = Duration::from_secs(1);
const WAKE_REDIAL_EVERY: Duration = Duration::from_millis(500);
const WAKE_FAST: Duration = Duration::from_secs(120);
const WAKE_KEEP: Duration = Duration::from_secs(10);
const PING_EVERY: Duration = Duration::from_secs(15);
const PONG_WITHIN: Duration = Duration::from_secs(10);
const QUIET_PING: Duration = Duration::from_secs(3);
const QUIET_PONG: Duration = Duration::from_secs(5);
const STABLE: Duration = Duration::from_secs(30);
const RESTART_EVERY: Duration = Duration::from_millis(250);
const RESTART_FOR: Duration = Duration::from_secs(60);
const RESUME_MOST: u64 = 200;
/// While frames come faster than this, they are read together: a stream of a thousand pieces a second is 120 turns.
const TOGETHER: Duration = Duration::from_millis(8);

#[derive(Clone, Debug, PartialEq)]
pub struct CallError {
    /// The hub's, or `offline`, `disconnected`, `timeout`, `invalid`, `forbidden` from here.
    pub code: String,
    pub message: String,
    pub fix: Option<String>,
    pub reason: Option<String>,
}

impl CallError {
    fn new(code: &str, message: String) -> Self {
        CallError {
            code: code.into(),
            message,
            fix: None,
            reason: None,
        }
    }

    pub fn offline() -> Self {
        CallError {
            fix: Some("Wait for the connection to come back.".into()),
            ..Self::new("offline", "Not connected to the workspace.".into())
        }
    }
}

/// What the owner's own jobs ask of the connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Turn {
    Stay,
    /// Retry now.
    Redial,
    /// The computer woke: the link is most likely dead, and the network may take a while.
    Woke,
    /// The network came back, or changed: the link may be fine.
    Probe,
    /// The person is about to read what it shows.
    Check,
    /// Over and out.
    Leave,
}

/// Who the connection works for. All of it is called on the connection's thread.
pub trait Owner {
    /// What a call's answer is known by.
    type Tag;
    fn state(&mut self, io: &mut Io<Self::Tag>, conn: Conn);
    fn ready(&mut self, io: &mut Io<Self::Tag>, features: Vec<String>);
    /// `resumed`: what was read before still stands, and the events missed follow.
    fn snapshot(&mut self, io: &mut Io<Self::Tag>, snapshot: Json<'_>, resumed: bool);
    fn event(&mut self, io: &mut Io<Self::Tag>, event: Json<'_>);
    fn delta(&mut self, io: &mut Io<Self::Tag>, delta: Json<'_>);
    /// Any other frame, by its kind: pictures of a live screen.
    fn frame(&mut self, _io: &mut Io<Self::Tag>, _kind: &str, _frame: Json<'_>) {}
    fn answer(
        &mut self,
        io: &mut Io<Self::Tag>,
        tag: Self::Tag,
        answer: Result<Json<'_>, CallError>,
    );
    /// Everything that had arrived has been handed over.
    fn settled(&mut self, _io: &mut Io<Self::Tag>) {}
    /// Does what was asked from other threads, and its own work that is due.
    fn jobs(&mut self, io: &mut Io<Self::Tag>) -> Turn;
    /// Something waits for `jobs`.
    fn queued(&self) -> bool;
    /// When `jobs` has work of its own next.
    fn due(&self) -> Option<Instant> {
        None
    }
}

struct Pending<T> {
    tag: T,
    tool: String,
    timeout: Duration,
    until: Instant,
}

/// The way out: calls and frames, while there is a link.
pub struct Io<T> {
    out: Writer,
    up: bool,
    compress: bool,
    resync: bool,
    /// The chat whose words come as they are written.
    chat: Option<String>,
    next: u32,
    pending: BTreeMap<u32, Pending<T>>,
    /// Sent and not answered, those given up on here too: the hub runs each until it answers.
    flying: BTreeSet<u32>,
    waiting: VecDeque<(u32, String)>,
    failed: Vec<(T, CallError)>,
    called: bool,
    /// Bytes over the network since the start: received, sent.
    pub bytes: (u64, u64),
}

impl<T> Default for Io<T> {
    fn default() -> Self {
        Io {
            out: Writer::default(),
            up: false,
            compress: false,
            resync: false,
            chat: None,
            next: 0,
            pending: BTreeMap::new(),
            flying: BTreeSet::new(),
            waiting: VecDeque::new(),
            failed: Vec::new(),
            called: false,
            bytes: (0, 0),
        }
    }
}

impl<T> Io<T> {
    /// There is a link, and the hub took the key.
    pub fn up(&self) -> bool {
        self.up
    }

    /// `input` is a JSON object. The answer, or why there is none, comes to `Owner::answer` with `tag`.
    pub fn call(&mut self, tool: &str, input: &str, timeout: Duration, tag: T) {
        if !self.up {
            return self.failed.push((tag, CallError::offline()));
        }
        self.next += 1;
        let id = self.next;
        let mut text = String::with_capacity(input.len() + tool.len() + 48);
        let _ = write!(text, r#"{{"t":"call","id":"c{id}","tool":"#);
        quote(&mut text, tool);
        text.push_str(r#","input":"#);
        text.push_str(input);
        text.push('}');
        if text.len() > CALL_MOST {
            let error = CallError::new(
                "invalid",
                format!("The {tool} request is too large to send."),
            );
            return self.failed.push((tag, error));
        }
        self.pending.insert(
            id,
            Pending {
                tag,
                tool: tool.into(),
                timeout,
                until: Instant::now() + timeout,
            },
        );
        self.waiting.push_back((id, text));
        self.launch();
    }

    fn launch(&mut self) {
        while self.flying.len() < IN_FLIGHT {
            let Some((id, text)) = self.waiting.pop_front() else {
                return;
            };
            // Given up on before it was sent.
            let Some(p) = self.pending.get(&id) else {
                continue;
            };
            self.called |= p.timeout <= CALL_TIMEOUT;
            self.flying.insert(id);
            self.send(&text);
        }
    }

    fn send(&mut self, text: &str) {
        self.out
            .text(text, self.compress && text.len() >= DEFLATE_UP);
    }

    /// A frame that is no call; nothing while there is no link.
    pub fn frame(&mut self, text: &str) {
        if self.up {
            self.send(text);
        }
    }

    /// The chat whose words to send as they are written: a `ProjectRef` as JSON. Asked again on every connect.
    pub fn chat(&mut self, project: Option<String>) {
        if self.chat == project {
            return;
        }
        self.chat = project;
        if self.up {
            self.send_chat();
        }
    }

    fn send_chat(&mut self) {
        let text = Obj::new()
            .str("t", "chat")
            .maybe(self.chat.as_deref(), |o, p| o.raw("project", p))
            .end();
        self.send(&text);
    }

    /// Asks for a whole new snapshot, on the link there is.
    pub fn resync(&mut self) {
        self.resync = self.up;
    }

    fn long_call(&self) -> bool {
        self.pending.values().any(|p| p.timeout > CALL_TIMEOUT)
    }

    /// The link is gone, and with it what the hub ran for it.
    fn drop_link(&mut self, code: &str, message: &str) {
        self.up = false;
        self.compress = false;
        self.resync = false;
        self.out = Writer::default();
        self.flying.clear();
        self.waiting.clear();
        let pending = std::mem::take(&mut self.pending);
        self.failed.extend(
            pending
                .into_values()
                .map(|p| (p.tag, CallError::new(code, message.into()))),
        );
    }
}

/// Hands over the calls that failed on this side.
pub(crate) fn failures<O: Owner>(io: &mut Io<O::Tag>, owner: &mut O) {
    while !io.failed.is_empty() {
        for (tag, error) in std::mem::take(&mut io.failed) {
            owner.answer(io, tag, Err(error));
        }
    }
}

pub struct Target<'a> {
    pub hub: Origin,
    pub key: &'a str,
    pub cloud: bool,
}

/// How a connection ended for good.
#[derive(Debug, PartialEq)]
pub enum End {
    Left,
    Refused,
}

/// How one link ended.
enum Lost {
    Because(Why),
    Turn(Turn),
    Refused(String),
}

#[derive(Default)]
struct Link {
    /// Attempts since the link was last up, and those of them dialled fast after a wake, which are no step of the backoff.
    attempt: u32,
    fast: u32,
    restarting: Option<Instant>,
    woke: Option<Instant>,
    woke_link: bool,
    ever: bool,
    down: Option<Instant>,
    handshake: Duration,
    ready_at: Option<Instant>,
    cursor: Option<u64>,
    resume: Option<u64>,
}

/// Keeps `target` connected until the hub refuses the key or the owner leaves.
pub fn run<O: Owner>(target: &Target<'_>, wait: &Wait, io: &mut Io<O::Tag>, owner: &mut O) -> End {
    let hub = target.hub.to_string();
    let mut link = Link::default();
    loop {
        let dialled = Instant::now();
        owner.state(
            io,
            Conn::Connecting {
                hub: hub.clone(),
                attempt: link.attempt + 1,
            },
        );
        link.ready_at = None;
        let mut opened = false;
        let lost = link.once(target, dialled, wait, io, owner, &mut opened);
        let was_ready = link.ready_at.is_some();
        let now = Instant::now();
        if was_ready {
            link.down = Some(now);
        }
        link.resume = link.cursor.take().or(link.resume);
        match &lost {
            Lost::Refused(message) => io.drop_link("forbidden", message),
            _ => io.drop_link(
                "disconnected",
                "The connection to the workspace dropped before it answered.",
            ),
        }
        failures(io, owner);
        let turn = match lost {
            Lost::Refused(message) => {
                owner.state(
                    io,
                    Conn::Refused {
                        hub,
                        message,
                        unread: false,
                    },
                );
                return End::Refused;
            }
            Lost::Turn(turn) => turn,
            Lost::Because(why) => {
                if opened
                    && matches!(
                        why,
                        Why::Closed {
                            code: 1001 | 1012,
                            ..
                        }
                    )
                {
                    link.restarting.get_or_insert(now);
                }
                let retry_in = link.retry_in(now, dialled, was_ready);
                let known = link.ever && link.down.is_some_and(|d| now - d < WAKE_FAST);
                owner.state(
                    io,
                    Conn::Offline {
                        hub: hub.clone(),
                        cloud: target.cloud,
                        cause: Cause {
                            why,
                            was_open: opened,
                            known,
                        },
                        retry_at: Time::now().0 + retry_in.as_millis() as i64,
                    },
                );
                let until = now + retry_in;
                loop {
                    let turn = owner.jobs(io);
                    failures(io, owner);
                    if !matches!(turn, Turn::Stay | Turn::Check) {
                        break turn;
                    }
                    if Instant::now() >= until {
                        break Turn::Stay;
                    }
                    wait.on(
                        None,
                        Some(owner.due().map_or(until, |d| d.min(until))),
                        || owner.queued(),
                    );
                }
            }
        };
        match turn {
            Turn::Leave => return End::Left,
            Turn::Woke | Turn::Probe | Turn::Redial => {
                if turn != Turn::Redial {
                    link.woke = Some(Instant::now());
                }
                link.attempt = 0;
                link.fast = 0;
            }
            _ => {}
        }
    }
}

impl Link {
    fn waking(&self, now: Instant) -> bool {
        self.woke.is_some_and(|w| now - w < WAKE_FAST)
    }

    fn retry_in(&mut self, now: Instant, dialled: Instant, was_ready: bool) -> Duration {
        let quick = self.restarting.is_some_and(|r| now - r < RESTART_FOR);
        if quick || was_ready && self.ready_at.is_some_and(|r| now - r >= STABLE) {
            self.attempt = 0;
            self.fast = 0;
        }
        if self.waking(now) {
            self.attempt += 1;
            self.fast += 1;
            return WAKE_REDIAL_EVERY.saturating_sub(now - dialled);
        }
        if quick {
            return RESTART_EVERY;
        }
        let step = self.attempt - self.fast;
        self.attempt += 1;
        backoff(step).mul_f64(0.75 + 0.5 * jitter())
    }

    /// One link, from dialling to its end.
    fn once<O: Owner>(
        &mut self,
        target: &Target<'_>,
        dialled: Instant,
        wait: &Wait,
        io: &mut Io<O::Tag>,
        owner: &mut O,
        opened: &mut bool,
    ) -> Lost {
        let within = if self.waking(dialled) {
            WAKE_READY_WITHIN.max(self.handshake * 3).min(READY_WITHIN)
        } else {
            READY_WITHIN
        };
        let until = dialled + within;
        let mut turn = Turn::Stay;
        let result = {
            let mut stop = || {
                let asked = owner.jobs(io);
                failures(io, owner);
                if !matches!(asked, Turn::Stay | Turn::Check) {
                    turn = asked;
                }
                turn != Turn::Stay
            };
            upgrade(target, wait, until, &mut stop)
        };
        match result {
            Ok(Some((stream, rest))) => {
                *opened = true;
                self.serve(target, dialled, until, stream, rest, wait, io, owner)
            }
            Ok(None) => Lost::Turn(turn),
            // As today's: what ran out is the attempt, whatever it was at.
            Err(NetError::TimedOut) if Instant::now() >= until => {
                Lost::Because(Why::NotReady { opened: false })
            }
            Err(e) => Lost::Because(e.into()),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn serve<O: Owner>(
        &mut self,
        target: &Target<'_>,
        dialled: Instant,
        ready_by: Instant,
        mut stream: Stream,
        rest: Vec<u8>,
        wait: &Wait,
        io: &mut Io<O::Tag>,
        owner: &mut O,
    ) -> Lost {
        let auth = Obj::new()
            .str("t", "auth")
            .str("key", target.key)
            .strs("features", FEATURES)
            .end();
        io.send(&auth);
        io.send(r#"{"t":"snapshot"}"#);
        if io.chat.is_some() {
            io.send_chat();
        }
        let mut reader = Reader::default();
        reader.buf = rest;
        let before = io.bytes;
        let mut first = true;
        let mut resume_at: Option<Instant> = None;
        let mut resumes = 0;
        let mut heard = Instant::now();
        let mut pinged: Option<Ping> = None;
        // Traffic since the last ping: once it stops, one ping sooner than the steady one.
        let mut active = false;
        let mut last_read = heard;
        let mut open = true;
        loop {
            let mut came = false;
            loop {
                let got = match reader.take() {
                    Ok(Some(got)) => got,
                    Ok(None) => break,
                    Err(why) => return Lost::Because(Why::Other(why.into())),
                };
                let text = match got {
                    Got::Text(text) => text,
                    Got::Ping(body) => {
                        io.out.frame(ws::PONG, body);
                        continue;
                    }
                    Got::Pong => continue,
                    Got::Close { code: 4401, reason } => {
                        return Lost::Refused(refused_words(&reason));
                    }
                    Got::Close { code, reason } => {
                        stream.close();
                        return Lost::Because(Why::Closed { code, reason });
                    }
                };
                came = true;
                active = true;
                let Some(frame) = Json::parse(text) else {
                    continue;
                };
                let kind = frame.get("t").and_then(Json::str).unwrap_or_default();
                match &*kind {
                    "chat_delta" => owner.delta(io, frame),
                    "event" => {
                        let Some(seq) = frame.get("seq").and_then(Json::u64) else {
                            continue;
                        };
                        // A resumed stream can repeat what was already applied.
                        if self.cursor.is_some_and(|c| seq <= c) {
                            continue;
                        }
                        self.cursor = Some(seq);
                        resumes = 0;
                        owner.event(io, frame);
                    }
                    "result" => {
                        if let Some(p) = io.answered(frame) {
                            owner.answer(io, p.tag, Ok(frame.get("output").unwrap_or(Json::NULL)));
                        }
                    }
                    "error" => {
                        let word =
                            |k: &str| frame.get(k).and_then(Json::str).map(|s| s.into_owned());
                        if frame.get("id").is_some_and(|id| !id.is_null()) {
                            if let Some(p) = io.answered(frame) {
                                let error = CallError {
                                    code: word("code").unwrap_or_default(),
                                    message: word("message").unwrap_or_default(),
                                    fix: word("fix"),
                                    reason: word("reason"),
                                };
                                owner.answer(io, p.tag, Err(error));
                            }
                        } else if !io.up {
                            // Before ready, an error can only be about the key.
                            return Lost::Refused(word("message").unwrap_or_default());
                        } else if self.cursor.is_some() && resume_at.is_none() {
                            // The hub's stream ended: asked for again from here, politely.
                            resume_at = Some(Instant::now() + backoff(resumes));
                            resumes += 1;
                        }
                    }
                    "snapshot" => {
                        let Some(cursor) = frame.get("cursor").and_then(Json::u64) else {
                            continue;
                        };
                        let from = if first { self.resume } else { None };
                        first = false;
                        self.resume = None;
                        let resumed =
                            from.is_some_and(|f| cursor >= f && cursor - f <= RESUME_MOST);
                        let at = if resumed {
                            from.unwrap_or(cursor)
                        } else {
                            cursor
                        };
                        self.cursor = Some(at);
                        io.send(&Obj::new().str("t", "events").num("cursor", at).end());
                        owner.snapshot(io, frame, resumed);
                    }
                    "ready" => {
                        let Some(protocol) = frame.get("protocol").and_then(Json::u64) else {
                            continue;
                        };
                        let features: Vec<String> = frame
                            .get("features")
                            .and_then(Json::items)
                            .map(|l| l.filter_map(Json::str).map(|s| s.into_owned()).collect())
                            .unwrap_or_default();
                        let now = Instant::now();
                        io.up = true;
                        io.compress = features.iter().any(|f| f == "deflate");
                        self.ready_at = Some(now);
                        self.handshake = now - dialled;
                        self.ever = true;
                        self.down = None;
                        self.woke_link = self.woke.take().is_some();
                        self.restarting = None;
                        owner.state(
                            io,
                            Conn::Live {
                                hub: target.hub.to_string(),
                                protocol: protocol as u32,
                            },
                        );
                        owner.ready(io, features);
                    }
                    kind => owner.frame(io, kind, frame),
                }
            }
            if came {
                owner.settled(io);
            }
            match owner.jobs(io) {
                Turn::Stay => {}
                Turn::Woke
                    if io.up
                        && self.woke_link
                        && self.ready_at.is_some_and(|r| r.elapsed() < WAKE_KEEP) => {}
                Turn::Probe if io.up => {
                    let within = WAKE_PROBE.max(self.handshake).min(QUIET_PONG);
                    ping(io, &mut pinged, within, Asked::Woke);
                }
                Turn::Check if io.up => ping(io, &mut pinged, QUIET_PONG, Asked::Quiet),
                Turn::Check => {}
                turn => {
                    stream.close();
                    return Lost::Turn(turn);
                }
            }
            failures(io, owner);
            if !open {
                return Lost::Because(Why::Closed {
                    code: 1006,
                    reason: String::new(),
                });
            }

            let now = Instant::now();
            io.expire(now);
            failures(io, owner);
            if io.resync {
                io.resync = false;
                io.send(r#"{"t":"snapshot"}"#);
            }
            if std::mem::take(&mut io.called) {
                active = true;
                heard = heard.max(now);
            }
            if resume_at.is_some_and(|t| now >= t) {
                resume_at = None;
                if let Some(cursor) = self.cursor {
                    io.send(&Obj::new().str("t", "events").num("cursor", cursor).end());
                }
            }
            if !io.up && now >= ready_by {
                stream.close();
                return Lost::Because(Why::NotReady { opened: true });
            }
            if let Some(p) = pinged.filter(|p| now >= p.by) {
                if p.asked == Asked::Quiet && io.long_call() {
                    // An upload's piece can hold the ping behind it for seconds.
                    pinged = Some(Ping {
                        by: p.sent + PONG_WITHIN,
                        asked: Asked::Steady,
                        ..p
                    });
                } else {
                    stream.close();
                    return if p.asked == Asked::Woke {
                        Lost::Turn(Turn::Woke)
                    } else {
                        Lost::Because(Why::Silent)
                    };
                }
            }
            if io.up
                && pinged.is_none()
                && now >= heard + if active { QUIET_PING } else { PING_EVERY }
            {
                let (within, asked) = if active {
                    (QUIET_PONG, Asked::Quiet)
                } else {
                    (PONG_WITHIN, Asked::Steady)
                };
                ping(io, &mut pinged, within, asked);
                active = false;
            }

            if !io.out.is_empty() {
                match stream.write(&io.out.buf[io.out.at..]) {
                    Ok(n) => io.out.wrote(n),
                    Err(e) => return Lost::Because(e.into()),
                }
            }
            let deadlines = [
                (!io.up).then_some(ready_by),
                pinged.map(|p| p.by),
                (io.up && pinged.is_none())
                    .then(|| heard + if active { QUIET_PING } else { PING_EVERY }),
                resume_at,
                io.pending.values().map(|p| p.until).min(),
                owner.due(),
            ];
            let mut until = deadlines.into_iter().flatten().min();
            // Frames on the heels of others wait for the next few, but one that has begun to come is read to its end.
            let together = came && !reader.midway() && last_read.elapsed() < 2 * TOGETHER && io.up;
            let write = !io.out.is_empty() || stream.wants_write();
            let socket = if together {
                let rest = Instant::now() + TOGETHER;
                until = Some(until.map_or(rest, |u| u.min(rest)));
                None
            } else {
                Some((stream.fd(), write))
            };
            if came {
                last_read = Instant::now();
            }
            wait.on(socket, until, || owner.queued());
            let had = stream.received;
            open = match stream.read(&mut reader.buf) {
                Ok(open) => open,
                Err(e) => return Lost::Because(e.into()),
            };
            io.bytes = (before.0 + stream.received, before.1 + stream.sent);
            if stream.received > had {
                heard = Instant::now();
                pinged = None;
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Asked {
    Steady,
    /// Traffic stopped, or the person is about to look.
    Quiet,
    /// The network came back: silence is met with a new link rather than a fault.
    Woke,
}

/// The ping out; anything at all heard after it will do.
#[derive(Clone, Copy)]
struct Ping {
    sent: Instant,
    by: Instant,
    asked: Asked,
}

fn ping<T>(io: &mut Io<T>, pinged: &mut Option<Ping>, within: Duration, asked: Asked) {
    let sent = Instant::now();
    let by = sent + within;
    if pinged.is_none_or(|p| by < p.by) {
        io.out.frame(ws::PING, &[]);
        *pinged = Some(Ping { sent, by, asked });
    }
}

impl<T> Io<T> {
    /// The call `frame` answers, if it is still waited for; its place goes to the next.
    fn answered(&mut self, frame: Json<'_>) -> Option<Pending<T>> {
        let id = frame.get("id")?.str()?.strip_prefix('c')?.parse().ok()?;
        self.flying.remove(&id);
        let pending = self.pending.remove(&id);
        self.launch();
        pending
    }

    fn expire(&mut self, now: Instant) {
        while let Some(id) = self
            .pending
            .iter()
            .find(|(_, p)| p.until <= now)
            .map(|(id, _)| *id)
        {
            if let Some(p) = self.pending.remove(&id) {
                let message = format!(
                    "The workspace didn't answer {} within {} s.",
                    p.tool,
                    p.timeout.as_secs()
                );
                self.failed
                    .push((p.tag, CallError::new("timeout", message)));
            }
        }
    }
}

type Upgraded = Option<(Stream, Vec<u8>)>;

/// The socket and its WebSocket, or `None` when `stop` said so. The key is on the request, so the hub answers with its
/// `ready` and snapshot at once; the `auth` frame after it is for an older one.
fn upgrade(
    target: &Target<'_>,
    wait: &Wait,
    until: Instant,
    stop: net::Stop<'_>,
) -> Result<Upgraded, NetError> {
    use ring::rand::SecureRandom;
    let Some(mut stream) = net::dial(&target.hub, wait, until, stop)? else {
        return Ok(None);
    };
    if target.key.bytes().any(|b| !(0x21..0x7f).contains(&b)) {
        return Err(NetError::Other("the key isn't one".into()));
    }
    let mut nonce = [0u8; 16];
    let _ = ring::rand::SystemRandom::new().fill(&mut nonce);
    let nonce = b64::standard(&nonce);
    let request = format!(
        "GET /app HTTP/1.1\r\nhost: {}\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-version: 13\r\n\
         sec-websocket-key: {nonce}\r\nauthorization: Bearer {}\r\nx-fleetd-features: {}\r\n\r\n",
        target.hub.authority(),
        target.key,
        FEATURES.join(","),
    );
    let Some((head, rest)) = http::ask(&mut stream, request.as_bytes(), wait, until, None, stop)?
    else {
        return Ok(None);
    };
    if head.status != 101 {
        return Err(NetError::Status(head.status));
    }
    let accept = format!("{nonce}258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
    let accept = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, accept.as_bytes());
    if head.get("sec-websocket-accept") != Some(b64::standard(accept.as_ref()).as_str()) {
        return Err(NetError::NotHttp);
    }
    Ok(Some((stream, rest)))
}

fn refused_words(reason: &str) -> String {
    if reason.contains("This workspace was deleted") {
        "This workspace was deleted.".into()
    } else if reason.is_empty() {
        "The workspace refused the key.".into()
    } else {
        format!("The workspace refused the key ({reason}).")
    }
}

fn backoff(attempt: u32) -> Duration {
    Duration::from_millis((500 << attempt.min(5)).min(10_000))
}

/// 0 to 1, off the clock's low bits: only to keep many apps out of step.
fn jitter() -> f64 {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.subsec_nanos());
    (nanos / 100 % 1000) as f64 / 1000.0
}

impl From<NetError> for Why {
    fn from(e: NetError) -> Self {
        match e {
            NetError::Refused => Why::Refused,
            NetError::NotFound => Why::NotFound,
            NetError::TimedOut => Why::TimedOut,
            NetError::NoRoute => Why::NoRoute,
            NetError::Reset => Why::Reset,
            NetError::Tls(words) => Why::Tls(words),
            NetError::NotHttp => Why::NotHttp,
            NetError::Status(status) => Why::Http(status),
            NetError::Other(words) => Why::Other(words),
        }
    }
}
