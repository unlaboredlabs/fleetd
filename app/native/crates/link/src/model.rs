//! What crosses between the crates: plain data, one enum in each direction. Times are ms since 1970, UTC.

pub use crate::blocks::{Block, ChartKind, CheckItem, DiffFile};
use crate::calls::alerts::Alert;
use crate::calls::{self, approvals};

/// A bot, as the hub names it: `machineId` and `projectId`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct BotId {
    pub machine: String,
    pub project: String,
}

impl std::fmt::Display for BotId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}/{}", self.machine, self.project)
    }
}

/// A workspace the app is signed in to. Bots, sections and messages are always those of the one on show.
#[derive(Clone, Debug, Default, PartialEq, Hash)]
pub struct Workspace {
    pub id: String,
    pub name: String,
    /// The address it is asked at.
    pub hub: String,
    /// Another one's bot waits on the person.
    pub needs_you: bool,
    /// What is off with it, in words to show.
    pub trouble: Option<String>,
    /// It came with the fleetd cloud account.
    pub cloud: bool,
    /// The colour its person tells it by, one of `COLORS`; empty: none.
    pub color: String,
}

/// What goes with the fleetd account when it is deleted.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AccountTakes {
    /// The workspaces only this person is in.
    pub deletes: Vec<Taken>,
    /// Those the person leaves.
    pub leaves: Vec<String>,
    /// Those with others in them and no other owner: while there is one, nothing is deleted.
    pub blocked: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Taken {
    pub name: String,
    pub plan: Option<String>,
    /// Paid for and not used, in cents.
    pub credits: i64,
    pub refundable: bool,
    /// Whether it ever paid, as far as the cloud says.
    pub paid: Option<bool>,
}

/// Those a workspace can have, by the names today's app keeps them under.
pub const COLORS: [&str; 6] = ["blue", "green", "amber", "rose", "violet", "slate"];

/// A person. `picture` names an image for `Command::Image`, here and below.
#[derive(Clone, Debug, Default, PartialEq, Hash)]
pub struct Person {
    pub id: String,
    pub name: String,
    pub picture: Option<String>,
}

/// One of the person's own sections of bots, in their order. `HIDDEN` holds the bots they hid.
#[derive(Clone, Debug, Default, PartialEq, Hash)]
pub struct Section {
    pub id: String,
    pub name: String,
    pub bots: Vec<BotId>,
}

pub const HIDDEN: &str = "hidden";

#[derive(Clone, Debug, Default, PartialEq, Hash)]
pub struct Bot {
    pub id: BotId,
    pub title: String,
    /// The hub's names (`avatarColor`, `avatarShape`); empty is the default look.
    pub color: String,
    pub shape: String,
    pub picture: Option<String>,
    /// Made for a person who wants no agents, orders or pull requests to look at.
    pub simple: bool,
    /// Its place among the person's pins.
    pub pin: Option<u32>,
    /// Its lead writes or thinks now.
    pub working: bool,
    /// Its agents at work, the lead not counted.
    pub agents: u32,
    pub needs_you: bool,
    /// Changes ready for the person to merge.
    pub merges: u32,
    /// Its model account stops it, until a person acts.
    pub stopped: bool,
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

impl Bot {
    /// It wants the person: to answer it, to merge its work or to get it going again.
    pub fn waits(&self) -> bool {
        self.needs_you || self.merges > 0 || self.blocked
    }
}

/// What is known of a bot's turns besides that it works now: why a message waits, and how the last wait ended.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Turn {
    /// Its computer sleeps; the next message starts it.
    pub asleep: bool,
    /// When the turn that runs began, as far as it was seen here.
    pub began: Option<i64>,
    /// When its latest turn ended, in ms on the hub's clock, by the hub's word or as seen here; `said`: the hub says it.
    pub ended: Option<i64>,
    pub said: bool,
    /// When a stop or a failure ended the wait for an answer.
    pub over: Option<i64>,
    /// A short word under its bubble.
    pub notice: Option<Notice>,
    /// What an order of it waits on.
    pub order: Option<String>,
    /// Why the hub hasn't given it my message, by that message's id.
    pub held: Option<(String, String)>,
    /// Why it can't start now, as the hub's status has it.
    pub blocked: Option<String>,
    /// While it is blocked: what fixes it, in the hub's word; the machine whose usage pause it is.
    pub fix: Option<String>,
    pub paused: Option<String>,
    /// What waits on people, loaded or not, and what its lead or an agent wants looked at, oldest first.
    pub open: Vec<Open>,
    pub looks: Vec<Look>,
    /// What stops nothing but is worth knowing: a check red on main.
    pub warning: Option<String>,
    /// It runs on fleetd's computers while its own machine is away.
    pub moved: bool,
}

/// A message that waits on someone.
#[derive(Clone, Debug, PartialEq)]
pub struct Open {
    pub message: String,
    pub kind: Wants,
    /// The one person it waits on, by their id; none: anyone.
    pub person: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Wants {
    Approval,
    Secret,
    /// A line of the bot's memory to keep or not.
    Memory,
    Other,
}

/// A message to look at, and what there is to see. Flagged once more, it has a new time.
#[derive(Clone, Debug, PartialEq)]
pub struct Look {
    pub message: String,
    pub at: i64,
    pub reason: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Notice {
    pub label: String,
    pub detail: String,
    pub tone: Tone,
    /// It ended the wait for an answer.
    pub ends: bool,
    /// The hub's time of it. `live`: it came as it happened, else it was kept by the hub.
    pub at: i64,
    pub live: bool,
    /// The bot's model account stops it, until a person acts.
    pub stop: Option<Stop>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Stop {
    /// What to do about it.
    pub line: String,
    /// The one person who can, by their id; none: any admin.
    pub person: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Tone {
    #[default]
    Quiet,
    Warning,
    Danger,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub enum Author {
    #[default]
    Lead,
    Human,
    /// An agent, or another bot: `by` says which.
    Agent,
    /// Any other the hub names: `system`, or one newer than this build.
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
    /// Empty when `parts` hold the words.
    pub text: String,
    /// The lead's bubbles, in order, each with its own words; empty is one bubble of `text`.
    pub parts: Vec<Part>,
    /// As it was written, where `text` and `parts` leave some of it out: a block's source, the quote of a reply.
    pub written: Option<Box<str>>,
    pub at: i64,
    /// How long the lead worked on it, for its stamp ("Worked for 4s"); 0 shows none.
    pub took: i64,
    /// The bubble a person's message answers.
    pub reply_to: Option<Quote>,
    /// It was stopped before its end.
    pub stopped: bool,
    pub images: Vec<Image>,
    pub files: Vec<File>,
    /// What it carries besides words: an approval, an ask, a secret to give.
    pub card: Option<Box<approvals::Item>>,
    /// Sent from here, by its `Command::Send` id; `failed` says why it didn't arrive.
    pub client_id: Option<String>,
    pub failed: Option<String>,
    /// Why its bot can't have it yet: a machine to come back, or the team's billing.
    pub waits: Option<String>,
    pub payer: Option<String>,
    /// How it reached the lead, and what it was written in when that isn't an app.
    pub came: Came,
    pub client: Option<Box<str>>,
    /// The one person it is for, by their id.
    pub whom: Option<Box<str>>,
    /// A line of the bot's memory that waits for an admin's OK.
    pub held: Option<Box<Held>>,
    /// The bots and people it names with `@`.
    pub mentions: Vec<Mention>,
    /// The models picked in its words, in order.
    pub chips: Vec<Chip>,
    /// The other bot's chat it was written in, for one that came here by naming this bot.
    pub from: Option<Box<Origin>>,
}

/// How a person's message reached the lead.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Came {
    #[default]
    Unsaid,
    /// It began a turn.
    Turn,
    /// Into the turn that runs, at its next step.
    Step,
    /// At once: the step that ran was stopped for it.
    Now,
    /// It waits for the lead.
    Queued,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Held {
    pub text: String,
    /// Why it is to be forgotten.
    pub why: Option<String>,
}

/// A model picked for the work a message asks for, and where its name stands in the words.
#[derive(Clone, Debug, PartialEq)]
pub struct Chip {
    pub at: std::ops::Range<usize>,
    pub model: String,
    pub level: Option<String>,
    pub speed: Option<String>,
}

/// Who a message names with `@`, by the name they had then.
#[derive(Clone, Debug, PartialEq)]
pub struct Mention {
    pub who: Named,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Named {
    Bot(BotId),
    /// By their id.
    Person(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Origin {
    pub bot: BotId,
    pub title: String,
    pub message: String,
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

/// What a person sends.
#[derive(Clone, Debug, Default)]
pub struct Say {
    pub text: String,
    pub reply_to: Option<Quote>,
    pub files: Vec<Upload>,
    pub mentions: Vec<Mention>,
    pub chips: Vec<Chip>,
    /// The bot's skills its words name with `$`.
    pub skills: Vec<String>,
    /// Stops the step the bot is at, so that it reads this at once.
    pub now: bool,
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
    /// Its words: Markdown, or what a block says that this build can't draw; empty beside a `block`.
    pub text: String,
    pub block: Option<Block>,
    pub answers: Option<Quote>,
    /// The lead waits on an answer to this one.
    pub asks: bool,
    pub dismissed: bool,
}

/// What went wrong and what to do about it, worded by the hub when it answered and by the link when it didn't.
/// `code` is the hub's (`pair_code_invalid`, `pair_code_expired`…) or empty; backticks in the words are code.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Trouble {
    pub code: String,
    pub message: String,
    pub fix: Option<String>,
}

/// The link's state, as facts for the window to word. `hub` is the workspace's address.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Conn {
    /// Before the store has been read.
    #[default]
    Starting,
    /// `note`: why, when it isn't the person's own doing.
    SignedOut {
        note: Option<String>,
    },
    /// `attempt` counts from 1 since the link was last up.
    Connecting {
        hub: String,
        attempt: u32,
    },
    Live {
        hub: String,
        protocol: u32,
    },
    /// No link; the app shows what the store holds and the link tries again by itself at `retry_at`.
    Offline {
        hub: String,
        cloud: bool,
        cause: Cause,
        retry_at: i64,
    },
    /// The hub refused the key: only signing in again helps.
    Refused {
        hub: String,
        message: String,
        /// The key is there but couldn't be read (a locked keyring): `Command::Retry` reads it again.
        unread: bool,
    },
}

/// Why there is no link.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Cause {
    pub why: Why,
    /// The link had been up when it ended.
    pub was_open: bool,
    /// This run was connected to this hub a moment ago, so its address is right.
    pub known: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Why {
    /// Nothing listens there.
    Refused,
    NotFound,
    TimedOut,
    NoRoute,
    Reset,
    /// The secure connection failed, in the TLS library's words.
    Tls(String),
    /// Something answered that doesn't speak HTTP.
    NotHttp,
    /// An HTTP answer in place of the link.
    Http(u16),
    /// The hub closed it. 1001 and 1012 are a restart.
    Closed {
        code: u16,
        reason: String,
    },
    /// It never finished connecting. `opened`: something did accept the link.
    NotReady {
        opened: bool,
    },
    /// It went silent.
    Silent,
    Other(String),
}

impl Default for Why {
    fn default() -> Self {
        Why::Closed {
            code: 1006,
            reason: String::new(),
        }
    }
}

/// Where the workspace's key is kept.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum KeyStore {
    /// The system's own: the Mac's keychain, the desktop's keyring on Linux.
    #[default]
    Keychain,
    /// A file only this user can read, not encrypted: on a Linux without a keyring.
    File,
}

/// What the pairing screen starts from.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PairStart {
    /// The hub `fleetd init` or `fleetd pair` on this computer left a pairing code for.
    pub app_pair: Option<AppPair>,
    /// Such a code was there and not trusted, and why.
    pub problem: Option<Trouble>,
    /// The hub that answers there, or else at the address `fleetd init` uses.
    pub answers: Option<Answers>,
    pub key_store: KeyStore,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct AppPair {
    pub hub: String,
    pub expired: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Answers {
    pub hub: String,
    pub version: String,
    pub protocol: u32,
}

/// A sign-in to fleetd cloud, step by step.
#[derive(Clone, Debug, PartialEq)]
pub enum SignInStep {
    /// The browser is open at `url`; the link waits for it to come back.
    Waiting {
        url: String,
    },
    /// Signed in, with something to choose first; `Command::SignInFinish` goes on.
    Arrived {
        email: String,
        invitations: Vec<Invitation>,
        can_make: bool,
    },
    /// The workspaces of the account, each with what kept it from being added; `picked` is the one now on show.
    Done {
        email: String,
        teams: Vec<(String, Option<Trouble>)>,
        picked: Option<String>,
    },
    Failed(Trouble),
    Cancelled,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Invitation {
    pub name: String,
    pub invited_by: Option<String>,
    pub role: String,
}

/// A computer of the workspace.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Machine {
    pub id: String,
    pub name: String,
    pub box_pub_key: String,
    /// The hub's word: `online`, `offline`, or one newer than this build.
    pub status: String,
    pub agents_mac: bool,
    /// fleetd's computers, which stand in the list as one: nobody's own.
    pub runner: bool,
}

/// A piece of work of a bot, as its card has it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Order {
    pub id: String,
    pub title: String,
    /// The hub's words: where it stands, and more on it.
    pub phase: String,
    pub detail: String,
    pub settled: u32,
    pub total: u32,
    /// What waits on the person.
    pub needs_you: u32,
    pub updated: i64,
    pub prs: Vec<Pr>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Agent {
    pub id: String,
    pub title: String,
    pub role: String,
    pub status: String,
    pub reason: String,
    pub model: String,
    pub started: i64,
    /// Its order's id; empty for one of none.
    pub order: String,
    pub pr: Option<Pr>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Pr {
    pub number: u64,
    pub state: String,
    pub url: String,
}

/// link → app.
#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    Conn(Conn),
    /// Where the key just written is kept.
    Keys(KeyStore),
    /// The desktop asks the person for their keyring's password (true), or is done asking. What waits for it goes on
    /// by itself: nothing is spent or sent before.
    KeyringAsks(bool),
    /// The answer to `Command::PairLook`.
    PairStart(PairStart),
    /// How a pairing ended: the workspace's name, or what went wrong.
    Pair(Result<String, Trouble>),
    /// How `Command::Setup` went: the terminal it opened, or why none did, with the command to run as its `fix`.
    Setup(Result<String, Trouble>),
    /// Once, at the start: whether this build can sign in to fleetd cloud, and who is.
    Cloud {
        available: bool,
        email: Option<String>,
    },
    SignIn(SignInStep),
    /// The workspace's computers, whole.
    Machines(Vec<Machine>),
    /// What the hub says it can do, whole.
    Features(Vec<String>),
    /// How far a new bot's clone is.
    Clone {
        add_id: String,
        phase: String,
        percent: Option<f64>,
    },
    /// Worth a notification; whether and when it shows is the app's.
    Alert(Alert),
    /// When notifications are quiet, from and to.
    Quiet(Vec<(i64, i64)>),
    /// Every workspace, the one on show, and who is signed in there.
    Workspaces {
        all: Vec<Workspace>,
        current: String,
        me: Person,
    },
    AccountTakes(Result<AccountTakes, Trouble>),
    /// Why the account is still there. Without a reason it is gone, and its workspaces with it.
    AccountDeleted(Option<Trouble>),
    /// How `Command::Label` went, for which workspace: why it is as it was.
    Labelled(String, Option<Trouble>),
    /// The person's own sections, whole.
    Sections(Vec<Section>),
    /// The whole list, newest line first; the app puts pins and sections in their places.
    Bots(Vec<Bot>),
    /// Every bot's, before the `Bots` that goes with it.
    Turns(Vec<(BotId, Turn)>),
    /// The chat to show at start: the one that was open. Its `Page` follows.
    Opened(BotId),
    /// The workspace's own list is in, and no bot of it is open: the app opens one.
    NoChat,
    /// Messages of `bot`, oldest first, to merge by `seq`; one already there may be left out, so it can be empty.
    /// `more`: older ones exist before the first that is held.
    Page {
        bot: BotId,
        messages: Vec<Message>,
        more: bool,
    },
    /// Where messages of `bot` are missing among those held: after each of these seqs. Whole each time, and told before
    /// the page that changes it.
    Gaps {
        bot: BotId,
        after: Vec<u64>,
    },
    /// `Command::Around` found no such message, or no way to it.
    NotFound {
        bot: BotId,
        message: String,
        why: Trouble,
    },
    /// These are no longer in the chat.
    Gone {
        bot: BotId,
        seqs: Vec<u64>,
    },
    /// One message, new or changed. One sent from here comes at once with a `seq` of 0 and its `client_id`, stays at
    /// the chat's end (with `failed` when it didn't go), and is replaced by the hub's, which has the same `client_id`.
    Message {
        bot: BotId,
        message: Box<Message>,
    },
    /// What a bot works on, the answer to `Command::Work`.
    Work {
        bot: BotId,
        orders: Vec<Order>,
        agents: Vec<Agent>,
    },
    /// An image's bytes as the hub stores them (PNG, JPEG, WebP); none when it has none by that name.
    Image {
        attachment: String,
        bytes: Vec<u8>,
    },
    Card(approvals::Heard),
    /// What an area of the hub's calls has to say to its screen.
    Heard(calls::Heard),
    /// The bot's turn goes on: it couldn't be asked to stop, in words to show.
    NotStopped(BotId, String),
    /// What `Command::StartNow` or `Restart` came to: it goes, why it can't in the hub's words, or why it wasn't asked.
    Asked(BotId, Result<Option<String>, String>),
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
#[derive(Debug)]
pub enum Command {
    /// Pair with a self-hosted workspace: a pairing code or `fleetd://pair` link, and the address when the code has none.
    Pair {
        address: String,
        code: String,
    },
    /// Ask what there is to pair with; `Event::PairStart` answers.
    PairLook,
    /// Pair with the code `Event::PairStart` found on this computer.
    PairAuto,
    /// Connect with a key made elsewhere.
    PairKey {
        address: String,
        key: String,
    },
    /// Set fleetd up on this computer: `fleetd init` in the system's terminal.
    Setup,
    /// Sign in to fleetd cloud in the browser.
    SignIn,
    SignInCancel,
    /// Open the browser again at the same page.
    SignInReopen,
    /// Go on from `SignInStep::Arrived`: the invitations to accept, by their place, and whether to make a workspace.
    SignInFinish {
        join: Vec<usize>,
        make: bool,
    },
    /// Not me: end the sign-in that has arrived.
    SignInDrop,
    /// Sign in to fleetd cloud for a page of the workspace on show, which stays: the account's workspaces are only added.
    /// Its end comes as `calls::machines::Heard::Signed`.
    CloudHere,
    CloudHereCancel,
    /// Make a workspace of the account, asked of the one of its at `from`, once; its end comes as `calls::machines::Heard::Made`.
    CloudMake {
        from: String,
        name: String,
    },
    /// Out of the workspace on show: its key given back, its store wiped. For one of the cloud account's, out of the
    /// account, and so out of all of its workspaces.
    SignOut,
    /// The same with nothing said to the hub, for one that refused the key or is gone.
    Forget,
    /// `SignOut` of any one workspace, on show or not. Of the account's it takes this one alone; the account goes with
    /// its last.
    Remove(String),
    /// Out of the fleetd account and every workspace it brought, whichever is on show. The others stay.
    AccountOut,
    /// What deleting the fleetd account would take, asked anew each time: `Event::AccountTakes`.
    AccountLook,
    /// Deletes the fleetd account for good. It is the person's address, typed again: the cloud checks it.
    /// `Event::AccountDeleted` answers.
    AccountDelete(String),
    /// Try now: the person asked, the computer woke, or its network changed.
    Retry,
    Woke,
    NetworkChanged,
    /// Show this workspace instead.
    Switch(String),
    /// What this workspace is called, or its colour (`COLORS`; empty: none); what isn't named stays. One of the cloud's
    /// is renamed there, for everyone in it. `Event::Labelled` answers.
    Label {
        id: String,
        name: Option<String>,
        color: Option<String>,
    },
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
    /// A start that waits for its next try goes now.
    StartNow(BotId),
    /// Start the lead again; its chat and its work stay.
    Restart(BotId),
    /// Show this chat: its stored page first, then the hub's, then its live words.
    Open(BotId),
    /// The page before `seq`.
    Older {
        bot: BotId,
        before: u64,
    },
    /// The page after `seq`, where a gap begins.
    Newer {
        bot: BotId,
        after: u64,
    },
    /// The page around a message of the open chat, however far back: what is between it and the rest is a gap.
    Around {
        bot: BotId,
        message: String,
    },
    /// `client_id` is made by the app, once per message; the same one again is a retry, and never sends twice.
    Send {
        bot: BotId,
        client_id: String,
        say: Say,
    },
    /// Not to be sent after all: a message that has not reached the hub.
    Discard {
        bot: BotId,
        client_id: String,
    },
    /// Read what a bot works on; `Event::Work` answers.
    Work(BotId),
    /// The window came to the front: is the link still good?
    Front,
    Card(approvals::Act),
    /// What a screen asks of its area of the hub's calls.
    Ask(calls::Ask),
    /// A picture to draw: an attachment of the open chat, or a bot's or person's `picture`.
    Image {
        attachment: String,
    },
}
