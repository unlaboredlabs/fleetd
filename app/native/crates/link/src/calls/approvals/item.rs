//! A chat message's item and the hub's request behind it, as the cards need them.

use std::borrow::Cow;

use super::call::{Call, Click};
use super::google::{GoogleAsk, Looked};
use super::proposal::Proposal;
use super::value::Value;
use super::{call, google, hidden, proposal};
use crate::json::Json;
use crate::shapes::{ImportCard, ImportItem};
use crate::wire::{Raw, Shape, Time, Wire};
use crate::{names, wire};

names! {
    /// The command's risk; every one that asks has one.
    Class = "GatedClass" { Irreversible "irreversible", Money "money", Credential "credential" }
    /// What a call does to the world.
    Action = "ToolAction" { Send "send", Write "write", Delete "delete", Share "share", Spend "spend", Confirm "confirm" }
    State = "RequestState" {
        Open "open", Stored "stored", Withdrawn "withdrawn", Approved "approved", Denied "denied", Ran "ran", Failed "failed",
    }
    SignInField = "SignInField" { Username "username", Password "password", Otp "otp" }
}

wire! {
    RawApproval = "CommandApprovalItem" {
        request "requestId": String,
        state "state": State,
        machine "machineId": String,
        by "by": Option<String>,
        note "note": Option<String>,
        answered_at "answeredAt": Option<Time>,
        finished_at "finishedAt": Option<Time>,
        exit_code "exitCode": Option<i64>,
        output "outputTail": Option<String>,
        gated "gated": Option<RawGated>,
        task_gated "taskGated": Option<RawTaskGated>,
        permission "permission": Option<RawPermission>,
        purchase "purchase": Option<Purchase>,
        input "secureInput": Option<RawInput>,
    }
    RawSecret = "SecretRequestItem" {
        request "requestId": String,
        state "state": State,
        by "by": Option<String>,
        note "note": Option<String>,
        answered_at "answeredAt": Option<Time>,
        name "name": String,
        text "text": String,
        sink "sink": String,
        env "envName": Option<String>,
        seal_to "sealTo": Option<String>,
        input "secureInput": Option<RawInput>,
    }
    RawGated = "GatedRunSpec" {
        argv "argv": Vec<String>,
        class "class": Class,
        cwd "cwd": Option<String>,
        reason "reason": String,
        secrets "secretEnv": Vec<RawSecretEnv>,
        timeout "timeoutSec": u64,
    }
    RawSecretEnv = "SecretEnvEntry" { name "name": String, key "secretKey": String, env "envName": Option<String> }
    RawTaskGated = "TaskGatedRunSpec" {
        argv "argv": Vec<String>,
        class "class": Class,
        cwd "cwd": String,
        reason "reason": String,
        timeout "timeoutSec": u64,
        confirmation "confirmationId": String,
        machine "machineId": String,
        machine_name "machineName": String,
    }
    RawInput = "SecureInput" {
        label "label": String,
        site "site": RawSite,
        why "why": String,
        sign_in "signIn": Option<RawSignIn>,
    }
    RawSite = "SecureInputSite" { domain "domain": String, name "name": String }
    RawSignIn = "SignInForm" { fields "fields": Vec<SignInField>, saved "saved": Option<Raw>, held "held": Option<Raw> }
    RawPermission = "ToolPermission" {
        tool "toolName": String,
        summary "summary": String,
        input "input": Option<Raw>,
        preview "preview": Option<RawPreview>,
        checker "checker": Option<RawChecker>,
        screenshot "screenshot": Option<String>,
        site "site": Option<String>,
    }
    RawChecker = "CheckerNote" { reason "reason": String, verdict "verdict": String }
    RawPreview = "ToolPreview" {
        server "server": String,
        tool "tool": String,
        action "action": Action,
        title "title": String,
        input "input": String,
        provider "provider": Option<String>,
        account "account": Option<String>,
        about "about": Option<Looked>,
    }
    /// A purchase in a shop: what it buys, the total and the card it is paid with.
    Purchase = "Purchase" { shop "shop": Shop, items "items": Vec<Bought>, total "total": Total, card "card": Card }
    Shop = "PurchaseShop" { domain "domain": String, name "name": String }
    Bought = "PurchaseItem" { name "name": String, quantity "quantity": Option<f64>, amount "amount": Option<String> }
    Total = "PurchaseTotal" { amount "amount": String, currency "currency": String }
    Card = "PaymentCard" { label "label": Option<String> }
    RawRequest = "HumanRequest" {
        request "requestId": String,
        state "state": State,
        by "answeredBy": Option<String>,
        evidence "evidence": Option<String>,
        answered_at "answeredAt": Option<Time>,
        finished_at "finishedAt": Option<Time>,
        exit_code "exitCode": Option<i64>,
        output "outputTail": Option<String>,
        task_gated "taskGated": Option<RawTaskGated>,
        input "secureInput": Option<RawInput>,
    }
}

/// Who ended it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum By {
    Person,
    /// The workspace: what asked had stopped.
    Hub,
    /// The lead or the agent that asked.
    Asker,
}

/// How a request stands.
#[derive(Clone, Debug, PartialEq)]
pub struct Now {
    pub state: State,
    pub by: Option<By>,
    /// Why it is open again, or why it didn't run.
    pub note: Option<String>,
    pub answered_at: Option<Time>,
    pub finished_at: Option<Time>,
    /// None once it ran: a signal or the timeout ended it.
    pub exit_code: Option<i64>,
    /// The end of what it wrote.
    pub output: Option<String>,
    /// A sign-in's login is in the team vault.
    pub saved: bool,
    /// A sign-in was given while its page couldn't take it: its agent has it filled later.
    pub held: bool,
    /// How many items an import brought.
    pub imported: Option<u64>,
    /// Those it couldn't bring, each with why.
    pub missed: Option<String>,
}

impl Now {
    pub fn is(state: State) -> Self {
        Self {
            state,
            by: None,
            note: None,
            answered_at: None,
            finished_at: None,
            exit_code: None,
            output: None,
            saved: false,
            held: false,
            imported: None,
            missed: None,
        }
    }

    /// `self` as `newer` has it: what that doesn't say stays.
    pub fn then(&self, newer: &Now) -> Now {
        Now {
            state: newer.state.clone(),
            by: newer.by.or(self.by),
            note: newer.note.clone().or_else(|| self.note.clone()),
            answered_at: newer.answered_at.or(self.answered_at),
            finished_at: newer.finished_at.or(self.finished_at),
            exit_code: newer.exit_code.or(self.exit_code),
            output: newer.output.clone().or_else(|| self.output.clone()),
            saved: newer.saved || self.saved,
            held: newer.held || self.held,
            imported: newer.imported.or(self.imported),
            missed: newer.missed.clone().or_else(|| self.missed.clone()),
        }
    }
}

/// One request as the hub holds it now.
#[derive(Clone, Debug, PartialEq)]
pub struct Request {
    pub id: String,
    pub now: Now,
    /// The exact command, for one whose yes names it; another one than the card's when that changed.
    pub run: Option<Run>,
}

/// A command, exactly as it runs once approved.
#[derive(Clone, Debug, PartialEq)]
pub struct Run {
    pub argv: Vec<String>,
    pub class: Class,
    pub cwd: Option<String>,
    pub reason: String,
    pub timeout_sec: u64,
    /// The stored secrets it starts with: which, and under what name. Never a value.
    pub secrets: Vec<(String, String)>,
    /// Its id, and the name and id of the linked computer it runs on: a yes has to name it.
    pub confirmation: Option<(String, String, String)>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Command {
    pub machine: String,
    pub run: Run,
}

/// One field on a site: what the person types goes into it, once.
#[derive(Clone, Debug, PartialEq)]
pub struct Field {
    pub label: String,
    /// The name the site gives itself; `domain` is where it really is.
    pub site: String,
    pub domain: String,
    pub why: String,
}

/// Where a secret lands.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Sink {
    Env {
        machine: String,
        path: String,
    },
    File {
        machine: String,
        path: String,
    },
    /// One order's agents, until it closes.
    Order {
        machine: String,
        order: String,
    },
    /// A field of a page in the bot's browser.
    Fill {
        machine: String,
    },
    /// The lead didn't say, or not in a way this app reads.
    Unknown,
}

impl Sink {
    fn read(sink: &str) -> Self {
        let mut parts = sink.splitn(3, ':');
        let (Some(kind), Some(machine), Some(rest)) = (parts.next(), parts.next(), parts.next())
        else {
            return Self::Unknown;
        };
        let named = (1..=32).contains(&machine.len())
            && machine
                .bytes()
                .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'));
        let path = rest.starts_with('/') && !rest.contains(['\n', '\r']);
        let digits = |id: &str| {
            (1..=10).contains(&id.len())
                && !id.starts_with('0')
                && id.bytes().all(|b| b.is_ascii_digit())
        };
        let page =
            |id: &str| id.len() == 32 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        let machine = machine.to_string();
        match kind {
            _ if !named => Self::Unknown,
            "env" if path => Self::Env {
                machine,
                path: rest.into(),
            },
            "file" if path => Self::File {
                machine,
                path: rest.into(),
            },
            "order" if rest.strip_prefix('W').is_some_and(digits) => Self::Order {
                machine,
                order: rest.into(),
            },
            "fill" if rest.strip_prefix('B').is_some_and(page) => Self::Fill { machine },
            _ => Self::Unknown,
        }
    }

    pub fn machine(&self) -> Option<&str> {
        match self {
            Self::Env { machine, .. }
            | Self::File { machine, .. }
            | Self::Order { machine, .. }
            | Self::Fill { machine } => Some(machine),
            Self::Unknown => None,
        }
    }
}

/// A tool of the bot's own that asks before it runs.
#[derive(Clone, Debug, PartialEq)]
pub struct Tool {
    pub name: String,
    pub summary: String,
    /// All it runs with.
    pub whole: String,
    pub kind: FileTool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum FileTool {
    /// A shell command, and what the bot says it does.
    Command {
        why: Option<String>,
    },
    /// It changes this one file.
    File(String),
    Other,
}

/// What a card asks.
#[derive(Clone, Debug, PartialEq)]
pub enum About {
    /// A value to save (`field` none), or to fill into one field of a page.
    Secret {
        name: String,
        text: String,
        sink: Sink,
        env: Option<String>,
        seal_to: Option<String>,
        field: Option<Field>,
    },
    /// A site's login, or the code it sent.
    SignIn {
        field: Field,
        asks: Vec<SignInField>,
        seal_to: Option<String>,
    },
    Command(Command),
    /// A mail, an invitation or a shared file, through Google.
    Google {
        ask: Box<GoogleAsk>,
        action: Action,
        input: String,
    },
    /// A last click on a site, and the page's screenshot.
    Click {
        click: Click,
        screenshot: Option<String>,
        input: String,
    },
    /// Another connection's tool.
    Call {
        tool: String,
        server: String,
        account: Option<String>,
        action: Action,
        call: Call,
        input: String,
    },
    Purchase(Box<Purchase>),
    /// A field filled from 1Password.
    Fill(Field),
    /// A first visit to a site.
    Site {
        machine: String,
        site: String,
        whole: String,
    },
    Tool {
        machine: String,
        tool: Tool,
    },
    /// A new bot.
    Bot(Proposal),
    /// Items of the person's 1Password for the workspace's vault, or as this bot's variables.
    Import {
        why: String,
        items: Vec<ImportItem>,
        variables: bool,
    },
    /// It didn't say.
    Unsaid,
}

/// The safety check judged it first.
#[derive(Clone, Debug, PartialEq)]
pub struct Checker {
    /// It said no; the person may still say yes, once.
    pub blocked: bool,
    pub reason: String,
}

/// What a message carries besides words, as it was posted; the hub's [`Request`] says how it stands since.
#[derive(Clone, Debug, PartialEq)]
pub struct Item {
    pub request: String,
    pub about: About,
    pub checker: Option<Checker>,
    /// Something on the card holds characters that don't show, or that change how it reads.
    pub hidden: bool,
    pub posted: Now,
}

impl Wire for Item {
    fn wire(j: Json<'_>) -> Option<Self> {
        match &*j.get("kind")?.str()? {
            "secret_request" => RawSecret::wire(j).map(Self::secret),
            "command_approval" => RawApproval::wire(j).map(Self::approval),
            _ => None,
        }
    }

    fn shape() -> Shape {
        Shape::Any
    }
}

/// What is read of the schemas, for the test that holds it against them.
pub fn shapes() -> Vec<Shape> {
    let mut all = vec![
        RawApproval::shape(),
        RawSecret::shape(),
        RawRequest::shape(),
    ];
    all.extend(super::picker::shapes());
    all.extend(super::calls::shapes());
    all
}

impl Wire for Looked {
    fn wire(j: Json<'_>) -> Option<Self> {
        RawAbout::wire(j).map(|a| Self {
            title: a.title,
            from: a.from,
            folder: a.folder,
            start: a.start,
            end: a.end,
            timezone: a.timezone,
            location: a.location,
            guests: a.guests,
            more_guests: a.more_guests,
            to: a.to,
            text: a.text,
        })
    }

    fn shape() -> Shape {
        RawAbout::shape()
    }
}

wire! {
    RawAbout = "ToolAbout" {
        title "title": String,
        from "from": Option<String>,
        folder "folder": bool,
        start "start": Option<String>,
        end "end": Option<String>,
        timezone "timezone": Option<String>,
        location "location": Option<String>,
        guests "guests": Option<Vec<String>>,
        more_guests "moreGuests": bool,
        to "to": Option<Vec<String>>,
        text "text": Option<String>,
    }
}

fn by(who: Option<String>) -> Option<By> {
    who.map(|who| match &*who {
        "hub" => By::Hub,
        who if who.starts_with("human:") => By::Person,
        _ => By::Asker,
    })
}

fn said(text: Option<String>) -> Option<String> {
    text.filter(|t| !t.trim().is_empty())
}

fn first_line(text: Option<String>) -> Option<String> {
    said(text.map(|t| t.lines().next().unwrap_or_default().trim().into()))
}

impl RawSecretEnv {
    /// The stored secret it reads, as a card names it: the bot's Vault variable by its own name, else the secret's key.
    fn source(&self) -> String {
        match &self.env {
            Some(env) if self.key == "vault.env" => env.clone(),
            _ => self.key.clone(),
        }
    }
}

impl From<RawGated> for Run {
    fn from(g: RawGated) -> Self {
        Self {
            argv: g.argv,
            class: g.class,
            cwd: g.cwd,
            reason: g.reason,
            timeout_sec: g.timeout,
            secrets: g
                .secrets
                .into_iter()
                .map(|s| (s.source(), s.name))
                .collect(),
            confirmation: None,
        }
    }
}

impl From<RawTaskGated> for Run {
    fn from(g: RawTaskGated) -> Self {
        Self {
            argv: g.argv,
            class: g.class,
            cwd: Some(g.cwd),
            reason: g.reason,
            timeout_sec: g.timeout,
            secrets: Vec::new(),
            confirmation: Some((g.confirmation, g.machine_name, g.machine)),
        }
    }
}

impl From<RawRequest> for Request {
    fn from(r: RawRequest) -> Self {
        let sign_in = r.input.and_then(|i| i.sign_in);
        // The evidence is a note only while it says why the request is open again or failed, or why a login that
        // filled wasn't kept. Otherwise it is bookkeeping, which the card already says.
        let explains = matches!(r.state, State::Open | State::Failed)
            || (sign_in.is_some()
                && r.evidence
                    .as_deref()
                    .is_some_and(|e| e.starts_with("not saved")));
        Self {
            id: r.request,
            now: Now {
                state: r.state,
                by: by(r.by),
                note: first_line(r.evidence).filter(|_| explains),
                answered_at: r.answered_at,
                finished_at: r.finished_at,
                exit_code: r.exit_code,
                output: said(r.output),
                saved: sign_in.as_ref().is_some_and(|s| s.saved.is_some()),
                held: sign_in.is_some_and(|s| s.held.is_some()),
                imported: None,
                missed: None,
            },
            run: r.task_gated.map(Run::from),
        }
    }
}

impl Wire for Request {
    fn wire(j: Json<'_>) -> Option<Self> {
        RawRequest::wire(j).map(Self::from)
    }

    fn shape() -> Shape {
        RawRequest::shape()
    }
}

impl From<RawInput> for Field {
    fn from(i: RawInput) -> Self {
        Self {
            label: i.label,
            site: i.site.name,
            domain: i.site.domain,
            why: i.why,
        }
    }
}

/// Whether one of a card's texts hides something. `lines`: one that may run over several.
struct Hides(bool);

impl Hides {
    fn text(&mut self, text: &str) {
        self.0 |= hidden::has_hidden(text, false);
    }
    fn lines(&mut self, text: &str) {
        self.0 |= hidden::has_hidden(text, true);
    }
    fn field(&mut self, f: &Field) {
        [&f.label, &f.site, &f.domain]
            .into_iter()
            .for_each(|t| self.text(t));
        self.lines(&f.why);
    }
    fn run(&mut self, run: &Run) {
        run.argv
            .iter()
            .chain([&run.reason])
            .for_each(|t| self.lines(t));
        run.cwd.iter().for_each(|t| self.text(t));
        run.secrets
            .iter()
            .for_each(|(key, name)| [key, name].into_iter().for_each(|t| self.text(t)));
        run.confirmation
            .iter()
            .for_each(|(_, name, _)| self.text(name));
    }
}

/// Tools that change one file: the file is what the card is about.
const FILE_TOOLS: [&str; 4] = ["Edit", "Write", "MultiEdit", "NotebookEdit"];

fn tool(p: RawPermission) -> Tool {
    let input = p.input.as_ref().and_then(|raw| Value::read(&raw.0));
    let field = |name: &str| {
        input
            .as_ref()?
            .get(name)?
            .text()
            .filter(|t| !t.trim().is_empty())
            .map(String::from)
    };
    let shell = p.tool == "Bash";
    let whole = match &input {
        _ if shell => field("command").unwrap_or_else(|| p.summary.clone()),
        None => p.summary.clone(),
        Some(input) => format!("{}\n{}", p.summary, input.pretty()),
    };
    let file = || {
        field("file_path")
            .or_else(|| field("notebook_path"))
            .filter(|_| FILE_TOOLS.contains(&&*p.tool))
    };
    let kind = if shell {
        FileTool::Command {
            why: field("description"),
        }
    } else {
        file().map_or(FileTool::Other, FileTool::File)
    };
    Tool {
        name: p.tool,
        summary: p.summary,
        whole,
        kind,
    }
}

/// A call through a connection: a new bot, what Google sends, a last click, or any other tool's.
fn previewed(p: RawPreview, screenshot: Option<String>, hides: &mut Hides) -> About {
    [&p.title, &p.tool, &p.server]
        .into_iter()
        .for_each(|t| hides.text(t));
    p.account.iter().for_each(|a| hides.text(a));
    hides.lines(&p.input);
    let made = (p.server == "fleetd" && p.tool == "project_propose")
        .then(|| proposal::read(&p.input))
        .flatten();
    if let Some(made) = made {
        return About::Bot(made);
    }
    let ours = p.provider.is_some();
    if let Some(ask) = google::read(
        ours,
        &p.tool,
        &p.input,
        p.about.as_ref(),
        p.account.as_deref(),
    ) {
        ask.fields
            .iter()
            .flat_map(|f| f.values.iter().chain(&f.from))
            .for_each(|t| hides.text(t));
        if let Some(was) = &ask.was {
            was.guests
                .iter()
                .flatten()
                .chain(&was.place)
                .for_each(|t| hides.text(t));
        }
        ask.text.iter().for_each(|(_, t)| hides.lines(t));
        return About::Google {
            ask: Box::new(ask),
            action: p.action,
            input: p.input,
        };
    }
    if p.action == Action::Confirm {
        return About::Click {
            click: call::click(&p.title, &p.input),
            screenshot,
            input: p.input,
        };
    }
    About::Call {
        call: call::read(&p.input),
        tool: p.tool,
        server: p.server,
        account: p.account,
        action: p.action,
        input: p.input,
    }
}

impl ImportCard {
    pub(crate) fn now(&self) -> Now {
        let state = match &*self.state {
            "open" => State::Open,
            "imported" => State::Stored,
            "dismissed" => State::Denied,
            other => State::Other(other.into()),
        };
        Now {
            imported: self.imported,
            ..Now::is(state)
        }
    }
}

impl Item {
    pub fn imports(&self) -> bool {
        matches!(self.about, About::Import { .. })
    }

    /// What a lead would bring from the person's 1Password; none when it doesn't say what.
    pub fn import(card: &ImportCard) -> Option<Self> {
        let request = card.proposal.clone().filter(|_| !card.items.is_empty())?;
        let why = card.why.clone().unwrap_or_default();
        let mut hides = Hides(false);
        hides.text(&why);
        for item in &card.items {
            hides.text(&item.title);
            item.site.iter().for_each(|s| hides.text(s));
        }
        Some(Self {
            request,
            about: About::Import {
                why,
                items: card.items.clone(),
                variables: matches!(card.scope.as_deref(), Some("project" | "order")),
            },
            checker: None,
            hidden: hides.0,
            posted: card.now(),
        })
    }

    fn secret(s: RawSecret) -> Self {
        let mut hides = Hides(false);
        [&s.name, &s.sink].into_iter().for_each(|t| hides.text(t));
        s.env.iter().for_each(|t| hides.text(t));
        hides.lines(&s.text);
        let (saved, held, asks) = match s.input.as_ref().and_then(|i| i.sign_in.as_ref()) {
            Some(form) => (
                form.saved.is_some(),
                form.held.is_some(),
                Some(form.fields.clone()),
            ),
            None => (false, false, None),
        };
        let field = s.input.map(Field::from);
        field.iter().for_each(|f| hides.field(f));
        let posted = Now {
            by: by(s.by),
            note: said(s.note),
            answered_at: s.answered_at,
            saved,
            held,
            ..Now::is(s.state)
        };
        let about = match (field, asks) {
            (Some(field), Some(asks)) => About::SignIn {
                field,
                asks,
                seal_to: s.seal_to,
            },
            (field, _) => About::Secret {
                name: s.name,
                text: s.text,
                sink: Sink::read(&s.sink),
                env: s.env,
                seal_to: s.seal_to,
                field,
            },
        };
        Self {
            request: s.request,
            about,
            checker: None,
            hidden: hides.0,
            posted,
        }
    }

    fn approval(mut a: RawApproval) -> Self {
        let mut hides = Hides(false);
        let posted = Now {
            by: by(a.by),
            note: said(a.note),
            answered_at: a.answered_at,
            finished_at: a.finished_at,
            exit_code: a.exit_code,
            output: said(a.output),
            ..Now::is(a.state)
        };
        let machine = a.machine;
        let checker = a.permission.as_mut().and_then(|p| p.checker.take());
        let preview = a.permission.as_mut().and_then(|p| p.preview.take());
        let run = a.task_gated.map(Run::from).or(a.gated.map(Run::from));
        let about = if let Some(run) = run {
            hides.run(&run);
            About::Command(Command { machine, run })
        } else if let Some(preview) = preview {
            previewed(preview, a.permission.and_then(|p| p.screenshot), &mut hides)
        } else if let Some(purchase) = a.purchase {
            hides.text(&purchase.shop.name);
            hides.text(&purchase.shop.domain);
            purchase.items.iter().for_each(|i| hides.text(&i.name));
            About::Purchase(Box::new(purchase))
        } else if let Some(input) = a.input {
            let field = Field::from(input);
            hides.field(&field);
            About::Fill(field)
        } else if let Some(mut permission) = a.permission {
            let site = permission.site.take();
            let tool = tool(permission);
            hides.text(&tool.name);
            hides.lines(&tool.whole);
            hides.lines(&tool.summary);
            match (&tool.kind, site) {
                (_, Some(site)) => {
                    hides.text(&site);
                    About::Site {
                        machine,
                        site,
                        whole: tool.whole,
                    }
                }
                (kind, None) => {
                    match kind {
                        FileTool::Command { why: Some(why) } => hides.lines(why),
                        FileTool::File(path) => hides.text(path),
                        _ => {}
                    }
                    About::Tool { machine, tool }
                }
            }
        } else {
            About::Unsaid
        };
        Self {
            request: a.request,
            about,
            checker: checker.map(|c| Checker {
                blocked: c.verdict == "block",
                reason: c.reason,
            }),
            hidden: hides.0,
            posted,
        }
    }

    /// How it stands: as the hub's request has it, when that is known.
    pub fn now<'a>(&'a self, request: Option<&Request>) -> Cow<'a, Now> {
        match request {
            Some(r) if r.id == self.request => Cow::Owned(self.posted.then(&r.now)),
            _ => Cow::Borrowed(&self.posted),
        }
    }

    /// The command as it runs if approved now.
    pub fn run<'a>(&'a self, request: Option<&'a Request>) -> Option<&'a Run> {
        let About::Command(command) = &self.about else {
            return None;
        };
        Some(request.and_then(|r| r.run.as_ref()).unwrap_or(&command.run))
    }
}
