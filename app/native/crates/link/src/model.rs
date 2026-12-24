//! What crosses between the crates: plain data, one enum in each direction. Times are ms since 1970, UTC.

/// A bot, as the hub names it: `machineId` and `projectId`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct BotId {
    pub machine: String,
    pub project: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Bot {
    pub id: BotId,
    pub title: String,
    pub pinned: bool,
    pub working: bool,
    pub needs_you: bool,
    pub unread: u32,
    /// The newest message's words, one line, and when it came.
    pub preview: String,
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
    /// The person's or agent's name, when the hub gives one.
    pub by: Option<String>,
    pub text: String,
    pub at: i64,
    /// The lead is still writing it: `Event::Delta` appends to `text` until a `Message` with `false` replaces it.
    pub streaming: bool,
    pub images: Vec<Image>,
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
    /// The whole list, in the order to show it.
    Bots(Vec<Bot>),
    /// The chat to show at start: the one that was open. Its `Page` follows.
    Opened(BotId),
    /// Messages of `bot`, oldest first, to merge by `seq`. `more`: older ones exist before the first.
    Page {
        bot: BotId,
        messages: Vec<Message>,
        more: bool,
    },
    /// One message, new or changed.
    Message {
        bot: BotId,
        message: Box<Message>,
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
