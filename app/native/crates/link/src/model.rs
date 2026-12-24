//! What crosses between the crates: plain data, one enum in each direction. Times are ms since 1970, UTC.

/// A bot, as the hub names it: `machineId` and `projectId`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct BotId {
    pub machine: String,
    pub project: String,
}

/// A workspace the app is signed in to. Bots, sections and messages are always those of the one on show.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Workspace {
    pub id: String,
    pub name: String,
    /// Another one's bot waits on the person.
    pub needs_you: bool,
    /// What is off with it, in words to show.
    pub trouble: Option<String>,
}

/// A person. `picture` names an image for `Command::Image`, here and below.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Person {
    pub id: String,
    pub name: String,
    pub picture: Option<String>,
}

/// One of the person's own sections of bots, in their order. `HIDDEN` holds the bots they hid.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Section {
    pub id: String,
    pub name: String,
    pub bots: Vec<BotId>,
}

pub const HIDDEN: &str = "hidden";

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Bot {
    pub id: BotId,
    pub title: String,
    /// The hub's names (`avatarColor`, `avatarShape`); empty is the default look.
    pub color: String,
    pub shape: String,
    pub picture: Option<String>,
    pub pinned: bool,
    /// Its lead writes or thinks now.
    pub working: bool,
    /// Its agents at work, the lead not counted.
    pub agents: u32,
    pub needs_you: bool,
    /// Something outside the work stops it (no model connected, a machine off).
    pub blocked: bool,
    pub unread: u32,
    /// The row's second line as today's app words it (`shared/rowLine.ts`), and what it opens with, drawn stronger
    /// ("Approve:"). Empty: its newest messages aren't read yet, and the row holds the place.
    pub preview: String,
    pub preview_lead: String,
    /// When that line was written; 0 shows none.
    pub at: i64,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub enum Author {
    #[default]
    Lead,
    Human,
    /// Any other the hub names: `system`, `agent`, or one newer than this build.
    Other(String),
}

/// `text` is Markdown. `seq` orders a chat and is its key; a message sent from here has none until the hub has it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Message {
    pub id: String,
    pub seq: u64,
    pub author: Author,
    /// Who wrote it, for a person's message: them, and whether that is the one signed in.
    pub person: Option<Person>,
    pub mine: bool,
    /// The agent that wrote it, or the other bot of a `relay`.
    pub by: Option<String>,
    /// One bot's lead writing to another's.
    pub relay: Option<Relay>,
    pub text: String,
    /// The lead's bubbles, in order, each with its own words; empty is one bubble of `text`.
    pub parts: Vec<Part>,
    pub at: i64,
    /// How long the lead worked on it, for its stamp ("Worked for 4s"); 0 shows none.
    pub took: i64,
    /// The bubble a person's message answers.
    pub reply_to: Option<Quote>,
    /// The lead is still writing it: `Event::Delta` appends to `text` until a `Message` with `false` replaces it.
    pub streaming: bool,
    /// It was stopped before its end.
    pub stopped: bool,
    pub images: Vec<Image>,
    pub files: Vec<File>,
    pub ask: Option<Ask>,
    /// Sent from here, by its `Command::Send` id; `failed` says why it didn't arrive.
    pub client_id: Option<String>,
    pub failed: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Image {
    pub attachment: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct File {
    pub attachment: String,
    pub name: String,
    pub bytes: u64,
    pub mime: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Relay {
    /// "Lead of <by>": it came from there.
    From,
    /// "Lead to <by>": this bot's lead sent it.
    To,
}

/// A message quoted by another: its id, the bubble, and its first line.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Quote {
    pub id: String,
    pub part: u32,
    pub text: String,
    pub by: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Part {
    /// Its words: Markdown, or the source of `block` for one this build can't draw.
    pub text: String,
    pub block: Option<Block>,
    pub answers: Option<Quote>,
    /// The lead waits on an answer to this one.
    pub asks: bool,
    pub dismissed: bool,
}

/// What a lead sends besides words (`ChatBlock` in today's contracts, version 1).
#[derive(Clone, Debug, PartialEq)]
pub enum Block {
    Table {
        title: String,
        columns: Vec<String>,
        rows: Vec<Vec<String>>,
    },
    Chart {
        kind: ChartKind,
        title: String,
        unit: String,
        x: Vec<String>,
        series: Vec<(String, Vec<Option<f64>>)>,
        stacked: bool,
        horizontal: bool,
    },
    /// `patch` holds each file's hunks, unified.
    Diff {
        title: String,
        files: Vec<DiffFile>,
    },
    Pr {
        repo: String,
        number: u64,
        title: String,
        /// open, merged, closed, draft; empty while unknown.
        state: String,
    },
    Agent {
        id: String,
        title: String,
        /// The hub's word: working, done, failed, waiting, queued…
        state: String,
    },
    Checklist {
        title: String,
        items: Vec<CheckItem>,
    },
    Image {
        image: Image,
        caption: String,
    },
    File {
        file: File,
        caption: String,
    },
    /// Buttons, each answering with its own words as a `Send`; empty is Approve and Deny.
    Ask {
        question: String,
        options: Vec<String>,
        answered: Option<String>,
    },
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ChartKind {
    #[default]
    Line,
    Area,
    Bar,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct DiffFile {
    pub path: String,
    pub added: u32,
    pub removed: u32,
    pub patch: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct CheckItem {
    pub text: String,
    pub done: bool,
    /// Being worked on now.
    pub active: bool,
}

/// An approval or a question, as buttons. `answered` is the option taken.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Ask {
    pub id: String,
    pub text: String,
    pub detail: Option<String>,
    pub options: Vec<String>,
    pub answered: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub enum Conn {
    /// Before the store has been read.
    #[default]
    Starting,
    SignedOut,
    Connecting,
    Live,
    /// No link; the app shows what the store holds and `link` tries again by itself.
    Offline {
        why: String,
    },
    /// The hub refused the key: only signing in again helps.
    Refused {
        why: String,
    },
}

/// link → app.
#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    Conn(Conn),
    /// Every workspace, the one on show, and who is signed in there.
    Workspaces {
        all: Vec<Workspace>,
        current: String,
        me: Person,
    },
    /// The person's own sections, whole.
    Sections(Vec<Section>),
    /// The whole list, newest line first; the app puts pins and sections in their places.
    Bots(Vec<Bot>),
    /// Messages of `bot`, oldest first, to merge by `seq`. `more`: older ones exist before the first.
    Page {
        bot: BotId,
        messages: Vec<Message>,
        more: bool,
    },
    /// One message, new or changed.
    Message {
        bot: BotId,
        message: Message,
    },
    /// Words to append to a streaming message, already checked against its length.
    Delta {
        bot: BotId,
        id: String,
        append: String,
    },
    /// An image's bytes as the hub stores them (PNG, JPEG, WebP).
    Image {
        attachment: String,
        bytes: Vec<u8>,
    },
    /// Something the person asked for failed, in words to show.
    Failed(String),
}

/// A file to send with a message, as dropped, pasted or picked.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Upload {
    pub name: String,
    pub mime: String,
    pub bytes: Vec<u8>,
}

/// app → link.
#[derive(Clone, Debug, PartialEq)]
pub enum Command {
    /// Pair with a self-hosted workspace: a pairing code or `fleetd://pair` link, and the address when the code has none.
    Pair {
        address: String,
        code: String,
    },
    /// Sign in to fleetd cloud in the browser.
    SignIn,
    SignOut,
    /// Show this workspace instead.
    Switch(String),
    /// The person's pins and sections, whole, as they now are.
    Pins(Vec<BotId>),
    Sections(Vec<Section>),
    /// Everything up to `seq` has been on screen.
    Seen {
        bot: BotId,
        seq: u64,
    },
    /// Stop the lead's turn.
    Stop(BotId),
    /// Show this chat: its stored page first, then the hub's, then its live words.
    Open(BotId),
    /// The page before `seq`.
    Older {
        bot: BotId,
        before: u64,
    },
    /// `client_id` is made by the app, once per message, so a retry never sends twice.
    Send {
        bot: BotId,
        client_id: String,
        text: String,
        reply_to: Option<Quote>,
        files: Vec<Upload>,
    },
    Answer {
        bot: BotId,
        ask: String,
        option: String,
    },
    Image {
        attachment: String,
    },
}
