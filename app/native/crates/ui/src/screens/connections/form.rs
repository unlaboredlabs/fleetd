//! A server by its address or its command: its name, the headers or variables it gets, and which bots have it. A value
//! pasted here stays masked, goes from its field into the call that saves it, and is wiped with its row. Saved, it is
//! signed in to where it asks for that, and tested; a line says what came back.

use std::mem;

use link::calls::connections::{Ask, Give, Place, Roles, Server, Set, Tested, Then, Transport, Value};
use link::model::{BotId, Trouble};
use link::seal::Secret;
use rune::{Cx, El, TextEdit, Tx, col, row, text, text_input};

use super::items::{self, Thing, machine_name};
use super::model::{self, Address};
use super::rows::{self, Bots};
use super::sheet::Page;
use super::{Doing, back, busy, dialogs, marks, mine, tailscale_on, to_list};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, Item, Kind as Look, Menu, field::field};
use crate::screens::settings::{admin, parts};
use crate::theme::{self, Theme, Weight, radius};

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Kind {
    #[default]
    Url,
    Command,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Mode {
    /// Pasted here, masked.
    Paste,
    Plain,
    /// The workspace has it: from a vault item, or a secret it keeps.
    Set,
}

/// One header or variable.
pub struct Entry {
    name: TextEdit,
    mode: Mode,
    value: TextEdit,
    item: String,
    /// The item's field it is from.
    field: Option<String>,
    label: Option<String>,
    prefix: String,
    keep: bool,
    /// As the server was saved with it, not given here.
    saved: bool,
}

impl Entry {
    fn paste(name: &str, prefix: &str) -> Self {
        Entry {
            name: TextEdit::new(name),
            mode: Mode::Paste,
            value: TextEdit::new("").secure(),
            item: String::new(),
            field: None,
            label: None,
            prefix: prefix.into(),
            keep: false,
            saved: false,
        }
    }

    fn of(value: &Value) -> Self {
        let mut out = Entry::paste(&value.name, value.prefix.as_deref().unwrap_or_default());
        match value.kind.as_str() {
            "vault" => {
                (out.mode, out.saved) = (Mode::Set, true);
                out.item = value.item.clone().unwrap_or_default();
                out.field = value.field.clone();
                out.label = value.label.clone();
            }
            "secret" => {
                (out.mode, out.saved) = (Mode::Set, true);
                out.keep = true;
            }
            _ => {
                out.mode = Mode::Plain;
                out.value = TextEdit::new(value.value.as_deref().unwrap_or_default());
            }
        }
        out
    }

    fn empty(&self) -> bool {
        let bare = self.name.text.trim().is_empty() && self.item.is_empty() && !self.keep;
        bare && self.value.text.trim().is_empty()
    }

    /// Another way to give the value; the old one is gone.
    fn turn(&mut self, mode: Mode) {
        self.mode = mode;
        self.value = match mode {
            Mode::Paste => TextEdit::new("").secure(),
            _ => TextEdit::new(""),
        };
        (self.keep, self.saved) = (false, false);
        self.item.clear();
        self.field = None;
        self.label = None;
    }
}

#[derive(Default)]
enum Phase {
    #[default]
    Edit,
    Saving(Place),
    /// It asks for a sign-in: in its dialog, or left for later.
    SignIn(Place),
    Testing(Place),
    Tested(Result<Tested, Trouble>),
}

#[derive(Default)]
pub struct Form {
    kind: Kind,
    pub url: TextEdit,
    command: TextEdit,
    name: TextEdit,
    /// The name was typed: before, it follows the address.
    named: bool,
    entries: Vec<Entry>,
    bots: Option<Vec<BotId>>,
    /// As the workspace has it: the one to edit, or a new one from its first save on.
    saved: Option<Box<Server>>,
    phase: Phase,
    wrong: Option<String>,
    /// Takes an edit meant for a row that is gone.
    spare: TextEdit,
}

impl Form {
    pub fn new(server: Option<Server>) -> Self {
        let Some(server) = server else { return Form::default() };
        let command = server.stdio();
        let line = server.transport.command.iter().chain(&server.transport.args);
        let values = if command { &server.env } else { &server.headers };
        Form {
            kind: if command { Kind::Command } else { Kind::Url },
            url: TextEdit::new(server.url().unwrap_or_default()),
            command: TextEdit::new(&if command { join(line) } else { String::new() }),
            name: TextEdit::new(&server.name),
            named: true,
            entries: values.iter().map(Entry::of).collect(),
            bots: if server.team() { model::alone(&server) } else { None },
            saved: Some(Box::new(server)),
            ..Form::default()
        }
    }

    fn command(&self) -> bool {
        self.kind == Kind::Command
    }

    /// What is no longer what the workspace saved it with, its address or its command. A saved value stays with the one
    /// it was saved for: after a change each is given again, and a sign-in is made again.
    fn moved_from(&self) -> Option<&'static str> {
        let old = self.saved.as_deref()?;
        if old.stdio() {
            let was = old.transport.command.iter().chain(&old.transport.args);
            let same = self.command() && split(&self.command.text).iter().eq(was);
            return (!same).then_some("command");
        }
        let same = !self.command() && old.url() == Some(self.url.text.trim());
        (!same).then_some("address")
    }

    /// The token a server that signed in holds.
    fn signed_in(&self, entry: &Entry) -> bool {
        let oauth = self.saved.as_ref().is_some_and(|s| s.oauth.is_some());
        oauth && entry.keep && is_key(&entry.name.text)
    }

    /// Under the values, while a saved one waits to be given again: why.
    pub fn moved_line(&self) -> Option<String> {
        let what = self.moved_from()?;
        let waits = |e: &&Entry| e.saved && e.value.text.trim().is_empty();
        let mut waiting = self.entries.iter().filter(waits).peekable();
        waiting.peek()?;
        Some(match waiting.all(|e| self.signed_in(e)) {
            true => "The address changed: you sign in again at the new one.".into(),
            false => format!(
                "The {what} changed. A saved value stays with the {what} it was saved for: paste or pick it again."
            ),
        })
    }

    fn suggested(&self) -> String {
        suggested(self.kind, if self.command() { &self.command.text } else { &self.url.text })
    }

    fn called(&self) -> &str {
        self.name.text.trim()
    }

    /// Something was typed: what the last test said isn't about this any more.
    fn touched(&mut self) {
        self.wrong = None;
        if !self.named {
            self.name = TextEdit::new(self.suggested());
        }
        if matches!(self.phase, Phase::Tested(_) | Phase::SignIn(_)) {
            self.phase = Phase::Edit;
        }
    }

    fn entry(&mut self, ix: usize) -> &mut TextEdit {
        self.entries.get_mut(ix).map_or(&mut self.spare, |e| &mut e.value)
    }

    fn entry_name(&mut self, ix: usize) -> &mut TextEdit {
        self.entries.get_mut(ix).map_or(&mut self.spare, |e| &mut e.name)
    }

    pub fn waits_for(&self, at: &Place) -> bool {
        matches!(&self.phase, Phase::Saving(of) if of == at)
    }

    /// The server's place moved: a bot's own is the team's from its sign-in on.
    pub fn moved(&mut self, server: &Server) {
        if self.saved.as_ref().is_some_and(|s| s.name == server.name) {
            self.saved = Some(Box::new(server.clone()));
        }
    }

    pub fn tested(&mut self, at: &Place, got: &Result<Tested, Trouble>) {
        let waits = matches!(&self.phase, Phase::Testing(of) | Phase::SignIn(of) if of.name == at.name);
        if waits {
            self.phase = Phase::Tested(got.clone());
        }
    }

    /// What Save sends, or what to mend first. A new one goes to the team, on and for every agent of its bots; one
    /// edited keeps whether it is on and who gets it.
    pub fn set(&self, taken: &[&str]) -> Result<Set, String> {
        let name = self.called();
        let old = self.saved.as_deref();
        if old.is_none_or(|s| s.name != name)
            && let Some(wrong) = model::name_problem(name, taken) {
                return Err(wrong);
            }
        let gives = self.gives()?;
        let transport = if self.command() {
            let mut words = split(&self.command.text).into_iter();
            let command = words.next().ok_or("Give the command that starts it.")?;
            Transport {
                kind: "stdio".into(),
                url: None,
                command: Some(command),
                args: words.collect(),
            }
        } else {
            let url = self.url.text.trim();
            if Address::of(url).is_none() {
                return Err("Give its http or https URL.".into());
            }
            // One kept on SSE stays so; a new one speaks streamable HTTP, which serves SSE too.
            let sse = old.is_some_and(|s| s.transport.kind == "sse");
            Transport {
                kind: if sse { "sse" } else { "http" }.into(),
                ..Transport::http(url)
            }
        };
        let same = old.is_some_and(|s| s.stdio() == self.command());
        let place = old.map_or_else(|| Place::team(name), Server::place);
        let (env, headers) = if self.command() { (gives, Vec::new()) } else { (Vec::new(), gives) };
        Ok(Set {
            enabled: old.is_none_or(|s| s.enabled),
            roles: old.map_or(Roles::EVERY, |s| s.roles.clone()),
            transport,
            env,
            headers,
            bots: self.bots.clone().filter(|_| place.bot.is_none()),
            integration: old.filter(|_| same).and_then(|s| s.integration.clone()),
            place,
        })
    }

    fn gives(&self) -> Result<Vec<Give>, String> {
        let command = self.command();
        let moved = self.moved_from();
        let mut out = Vec::new();
        let mut seen: Vec<String> = Vec::new();
        for entry in self.entries.iter().filter(|e| !e.empty()) {
            let name = entry.name.text.trim();
            if !(if command { is_variable(name) } else { is_header(name) }) {
                return Err(match (name, command) {
                    ("", true) => "A variable needs a name.".into(),
                    ("", false) => "A header needs a name.".into(),
                    (_, true) => format!("{name} isn't a variable name."),
                    (_, false) => format!("{name} isn't a header name."),
                });
            }
            if seen.contains(&name.to_lowercase()) {
                return Err(format!("{name} is there twice."));
            }
            seen.push(name.to_lowercase());
            let value = match entry.mode {
                Mode::Plain => entry.value.text.as_str(),
                _ => entry.value.text.trim(),
            };
            if value.contains('\0') || (!command && value.contains(['\r', '\n'])) {
                return Err(format!("{name}'s value can't hold a line break or NUL."));
            }
            if let Some(what) = moved.filter(|_| entry.saved && value.is_empty()) {
                // A sign-in's token stays behind: the new address asks for its own.
                if self.signed_in(entry) {
                    continue;
                }
                return Err(format!("Paste {name}'s value again: the {what} changed."));
            }
            let own = name.to_owned();
            out.push(match entry.mode {
                Mode::Plain => {
                    // In plain text everyone who sees the list could read it.
                    if !command && is_key(name) && !self.plain_before(name, value) {
                        return Err(format!("{name} is a key: paste it as a token."));
                    }
                    Give::Plain { name: own, value: value.into() }
                }
                Mode::Paste if !value.is_empty() => Give::Paste {
                    name: own,
                    value: Secret::new(value),
                    prefix: entry.prefix.clone(),
                },
                // One being replaced, with nothing pasted yet, stays as it is.
                _ if !entry.item.is_empty() => Give::Vault {
                    name: own,
                    item: entry.item.clone(),
                    field: entry.field.clone(),
                    prefix: Some(entry.prefix.clone()).filter(|p| !p.is_empty()),
                },
                _ if entry.keep => Give::Keep(own),
                _ => return Err(format!("Paste {name}'s value.")),
            });
        }
        Ok(out)
    }

    /// It was saved in plain text before there was a vault: it goes back as it was.
    fn plain_before(&self, name: &str, value: &str) -> bool {
        let old = self.saved.iter().flat_map(|s| &s.headers);
        old.into_iter().any(|h| {
            h.kind == "plain"
                && h.name.eq_ignore_ascii_case(name)
                && h.value.as_deref().unwrap_or_default() == value
        })
    }
}

fn is_key(name: &str) -> bool {
    name.trim().eq_ignore_ascii_case("authorization")
}

fn is_header(name: &str) -> bool {
    let good = |c: char| c.is_ascii_alphanumeric() || "!#$%&'*+.^_`|~-".contains(c);
    (1..=128).contains(&name.len()) && name.chars().all(good)
}

fn is_variable(name: &str) -> bool {
    let digit = name.starts_with(|c: char| c.is_ascii_digit());
    let good = |c: char| c.is_ascii_alphanumeric() || c == '_';
    !digit && (1..=128).contains(&name.len()) && name.chars().all(good)
}

/// The words of a command as a shell splits them: quotes hold one with spaces together.
pub fn split(line: &str) -> Vec<String> {
    let (mut out, mut word, mut quote, mut begun) = (Vec::new(), String::new(), None, false);
    for c in line.trim().chars() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => word.push(c),
            None if c == '"' || c == '\'' => (quote, begun) = (Some(c), true),
            None if c.is_whitespace() => {
                if mem::take(&mut begun) {
                    out.push(mem::take(&mut word));
                }
            }
            None => {
                word.push(c);
                begun = true;
            }
        }
    }
    if begun {
        out.push(word);
    }
    out
}

pub fn join<'a>(words: impl IntoIterator<Item = &'a String>) -> String {
    let quoted = |w: &String| match w.is_empty() || w.contains([' ', '\t', '\n', '"', '\'']) {
        // A word with one kind of quote in it goes between two of the other.
        true if w.contains('"') && !w.contains('\'') => format!("'{w}'"),
        true => format!("\"{}\"", w.replace('"', "")),
        false => w.clone(),
    };
    words.into_iter().map(quoted).collect::<Vec<_>>().join(" ")
}

const RUNNERS: [&str; 15] = [
    "npx", "bunx", "uvx", "pnpx", "pipx", "docker", "node", "python", "python3", "bun", "deno", "uv",
    "run", "dlx", "pnpm",
];

/// A name from what was typed: the first word of the host, an address whole, or the package a command runs.
pub fn suggested(kind: Kind, typed: &str) -> String {
    let raw = match kind {
        Kind::Url => {
            let host = Address::of(typed.trim()).map(|a| a.host).unwrap_or_default();
            let number = host.split('.').all(|p| p.parse::<u8>().is_ok());
            if host.starts_with('[') || number {
                host
            } else {
                let mut words = host.split('.').filter(|p| !["mcp", "www", "api"].contains(p));
                words.next().unwrap_or_default().to_owned()
            }
        }
        Kind::Command => {
            let words = split(typed);
            let mut own = words.iter().filter(|w| !w.starts_with('-') && !RUNNERS.contains(&w.as_str()));
            let last = own.next().and_then(|w| w.rsplit('/').next()).unwrap_or_default();
            let name = last.rfind('@').map_or(last, |at| &last[..at]);
            let starts = ["mcp-server-", "server-", "mcp-"];
            let name = starts.iter().find_map(|s| name.strip_prefix(s)).unwrap_or(name);
            let ends = ["-mcp-server", "-mcp", "-server"];
            ends.iter().find_map(|s| name.strip_suffix(s)).unwrap_or(name).to_owned()
        }
    };
    let mut out = String::new();
    for c in raw.to_lowercase().chars() {
        match c {
            'a'..='z' | '0'..='9' | '_' | '-' => out.push(c),
            _ if !out.ends_with('-') => out.push('-'),
            _ => {}
        }
    }
    let out = out.trim_matches('-');
    out[..out.len().min(64)].to_owned()
}

// Acts

fn form(s: &mut App) -> &mut Form {
    &mut mine(s).form
}

fn save(s: &mut App) {
    let me = mine(s);
    let set = me.form.set(&me.taken());
    if !me.form.ready() {
        return;
    }
    match set {
        Err(wrong) => me.form.wrong = Some(wrong),
        Ok(set) => {
            me.form.wrong = None;
            me.form.phase = Phase::Saving(set.place.clone());
            s.send(Ask::Save(set, Then::Nothing).into());
        }
    }
}

impl Form {
    fn working(&self) -> bool {
        matches!(self.phase, Phase::Saving(_) | Phase::Testing(_))
    }
    fn works(&self) -> bool {
        let good = |t: &Tested| t.error.is_none() && !t.sign_in;
        matches!(&self.phase, Phase::Tested(Ok(got)) if good(got))
    }
    fn ready(&self) -> bool {
        let what = if self.command() { &self.command } else { &self.url };
        !self.working() && !self.called().is_empty() && !what.text.trim().is_empty()
    }
}

/// Its save was answered. Signed in to first where it asks for that; else it is tested.
pub fn saved(s: &mut App, got: Result<Box<Server>, Trouble>) {
    let server = match got {
        Ok(server) => server,
        Err(why) => {
            let form = form(s);
            form.phase = Phase::Edit;
            form.wrong = Some(parts::said(&why));
            return;
        }
    };
    let at = server.place();
    let form = form(s);
    // What was pasted is the workspace's now.
    form.entries = {
        let values = if server.stdio() { &server.env } else { &server.headers };
        values.iter().map(Entry::of).collect()
    };
    form.saved = Some(server.clone());
    if model::needs_sign_in(&server, None) {
        form.phase = Phase::SignIn(at);
        dialogs::sign_in(s, &server);
    } else {
        form.phase = Phase::Testing(at.clone());
        super::test(s, &at);
    }
}

fn done(s: &mut App, tx: &mut Tx) {
    let me = mine(s);
    match me.form.saved.take() {
        Some(server) => {
            super::stop(s);
            to_list(mine(s), items::key(&Thing::Server(server.place())));
        }
        None => back(s, tx),
    }
}

// Drawn

/// A field whose key is made as it is drawn: the look of the kit's.
fn input(
    t: &Theme,
    key: String,
    label: String,
    edit: &TextEdit,
    placeholder: &str,
    at: impl for<'a> Fn(&'a mut App) -> &'a mut TextEdit + 'static,
) -> El {
    let ring = t.field_border_focus.alpha(if t.dark { 0.3 } else { 0.22 });
    text_input(edit, theme::xs().mono().lh(20.0))
        .key(key)
        .label(label)
        .single_line()
        .placeholder(placeholder, t.faint)
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .on_edit(at)
        .on_input_change(|s: &mut App, _: &mut Tx| form(s).touched())
        .h(36.0)
        .px(12.0)
        .py(8.0)
        .min_w(0.0)
        .radius(radius::MD)
        .fill(t.field_bg)
        .border(1.0, t.field_border)
        .hover_border(t.field_border_hover)
        .focus_border(t.field_border_focus)
        .focus_ring(3.0, 0.0, ring)
        .focus_ring_always()
        .on_submit(|s: &mut App, _: &mut Tx| save(s))
}

pub fn page(s: &App, cx: &Cx<App>) -> Page {
    let t = theme::of(cx);
    let me = &s.screens.connections;
    let form = &me.form;
    let command = form.command();
    let boss = admin(s);
    let mut body = Vec::new();
    if boss {
        let on = if command { "command" } else { "url" };
        let all = [("url", "URL"), ("command", "Command")];
        let pick = |s: &mut App, to: &str, _: &mut Tx| {
            let form = self::form(s);
            let to = if to == "command" { Kind::Command } else { Kind::Url };
            if form.kind != to {
                form.kind = to;
                form.entries.clear();
                form.touched();
            }
        };
        body.push(row().child(kit::segmented(t, "connections.kind", "Kind", &all, on, pick)));
    }
    let what = if command {
        let it = field(cx, "connections.command", "Command", &form.command, |s| &mut self::form(s).command);
        it.placeholder("npx -y @acme/mcp-server")
    } else {
        let it = field(cx, "connections.url", "URL", &form.url, |s| &mut self::form(s).url);
        it.placeholder("https://mcp.example.com/mcp")
    };
    let what = what.mono().on_change(|s, _| self::form(s).touched()).on_submit(|s, _| save(s));
    body.push(if form.saved.is_none() { what.autofocus() } else { what }.build());
    if !command && model::on_tailnet(&form.url.text) {
        body.push(tailnet_line(s, cx));
    }
    let name = field(cx, "connections.name", "Name", &form.name, |s| &mut self::form(s).name);
    let name = name.mono().placeholder("my-server").disabled(form.saved.is_some());
    let name = name.on_change(|s, _| {
        let form = self::form(s);
        form.named = true;
        form.touched();
    });
    body.push(name.on_submit(|s, _| save(s)).build());
    body.push(entries(s, cx, boss));
    let team = form.saved.as_ref().is_none_or(|s| s.team());
    if team && !s.bots.is_empty() {
        let pick = Bots {
            key: "connections.form.bots".into(),
            list: std::rc::Rc::new(|s| s.screens.connections.form.bots.clone()),
            give: std::rc::Rc::new(|s, bots| {
                let form = self::form(s);
                form.bots = bots;
                form.touched();
            }),
            least: false,
        };
        let name = text("Bots").font(theme::md().strong()).color(t.text);
        let out = row().w_full().items_center().justify_between().gap(16.0).child(name);
        body.push(out.child(pick.picker(s, cx, false)));
    }
    body.extend(result(s, cx));
    body.extend(form.wrong.as_ref().map(|w| rows::problem(t, w)));
    let title = match &form.saved {
        Some(server) => server.name.clone(),
        None => "Add a custom MCP".into(),
    };
    Page {
        mark: form.saved.as_ref().map(|s| items::mark(t, s)),
        title,
        body: vec![col().w_full().gap(16.0).pt(6.0).children(body)],
        foot: Some(foot(cx, form)),
    }
}

fn foot(cx: &Cx<App>, form: &Form) -> El {
    let out = row().w_full().justify_end().gap(8.0);
    if form.works() {
        let done = kit::button(cx, "connections.form.done", "Done", Look::Primary, done);
        return out.child(El::from(done));
    }
    let saving = matches!(form.phase, Phase::Saving(_));
    let label = match &form.phase {
        Phase::Saving(_) => "Saving…",
        Phase::Testing(_) => "Testing…",
        Phase::Tested(_) | Phase::SignIn(_) => "Save and test again",
        Phase::Edit if form.saved.is_some() => "Save and test",
        Phase::Edit => "Add and test",
    };
    let leave = kit::button(cx, "connections.form.cancel", "Cancel", Look::Secondary, back);
    let go = kit::button(cx, "connections.form.save", label, Look::Primary, |s: &mut App| save(s));
    out.children([leave.disabled(saving), go.disabled(!form.ready())].map(El::from))
}

/// What came back of the test, or that it asks for a sign-in first.
fn result(s: &App, cx: &Cx<App>) -> Option<El> {
    let t = theme::of(cx);
    let form = &s.screens.connections.form;
    let name = form.called().to_owned();
    let asks = match &form.phase {
        Phase::SignIn(_) => true,
        Phase::Tested(Ok(got)) => got.sign_in,
        _ => false,
    };
    if asks {
        let sign_in = |s: &mut App| {
            let form = self::form(s);
            if let Some(server) = form.saved.clone() {
                form.phase = Phase::SignIn(server.place());
                dialogs::sign_in(s, &server);
            }
        };
        let words = text(format!("{name} asks you to sign in.")).font(theme::sm()).color(t.warning);
        let go = kit::button(cx, "connections.form.sign-in", "Sign in", Look::Primary, sign_in);
        let out = row().w_full().items_center().gap(12.0).role("status");
        return Some(out.child(words.wrap().min_w(0.0)).child(El::from(go)));
    }
    match &form.phase {
        Phase::Testing(_) => Some(rows::word(t, &format!("Testing {name}…"), true)),
        Phase::Tested(got) => {
            let server = form.saved.as_deref()?;
            let line = model::test_line(got, server, &|id| machine_name(s, id));
            let words = kit::said(t, &line.words, theme::sm(), rows::ink(t, line.tone));
            let role = if line.tone == parts::Tone::Danger { "alert" } else { "status" };
            Some(words.role(role))
        }
        _ => None,
    }
}

/// Its address is on the workspace's Tailscale network: agents reach it, or will once that is connected.
fn tailnet_line(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let net = s.screens.connections.tailscale();
    let on = net.filter(|n| n.status == link::calls::connections::TailnetIs::Connected);
    let (words, color) = match on {
        Some(net) => {
            let name = net.tailnet.as_deref().unwrap_or("connected");
            let words = format!("On your Tailscale network: agents reach it through Tailscale ({name}).");
            (words, t.quiet)
        }
        None => {
            let words = "On your Tailscale network: connect Tailscale so agents can reach it.";
            (words.into(), t.warning)
        }
    };
    let words = text(words).font(theme::xs().lh(18.0)).color(color).wrap().min_w(0.0).shrink();
    let out = row().w_full().mt(-6.0).items_center().gap(8.0);
    let out = out.child(marks::mark(t, marks::TAILSCALE)).child(words);
    let can = admin(s) && net.is_some_and(model::can_connect);
    let going = busy(s, &Doing::TailnetOn);
    let label = if going { "Connecting…" } else { "Connect Tailscale" };
    out.children(can.then(|| {
        rows::fix(cx, "connections.form.tailscale".into(), label, going, tailscale_on)
    }))
}

fn entries(s: &App, cx: &Cx<App>, boss: bool) -> El {
    let t = theme::of(cx);
    let form = &s.screens.connections.form;
    let (title, add) = match form.command() {
        true => ("Environment", "Add variable"),
        false => ("Headers", "Add header"),
    };
    let press = |s: &mut App, tx: &mut Tx| {
        let form = self::form(s);
        let first = form.entries.is_empty() && !form.command();
        let (name, prefix) = if first { ("Authorization", "Bearer ") } else { ("", "") };
        form.entries.push(Entry::paste(name, prefix));
        let ix = form.entries.len() - 1;
        form.touched();
        let to = if first { "value" } else { "name" };
        tx.focus_when_shown(format!("connections.entry.{ix}.{to}"), true);
    };
    let add = parts::words_button(cx, "connections.form.add", add, parts::Tone::Quiet, boss, press);
    // For a member, why it is off: a command or a key reaches every teammate's agents.
    let add = if boss {
        add
    } else {
        add.help("An owner or admin adds a command or headers. A URL that signs in, anyone adds.")
    };
    // Its words end where the fields do.
    let add = add.mr(-10.0);
    let name = text(title).font(theme::md().strong()).color(t.text);
    let head = row().w_full().mb(-2.0).items_center().justify_between().child(name).child(add);
    let all = form.entries.iter().enumerate();
    let out = col().w_full().gap(8.0).role("group").label(title).child(head);
    let out = out.children(all.map(|(ix, e)| entry(s, cx, ix, e)));
    let why = form.moved_line().map(|w| kit::said(t, &w, theme::sm(), t.quiet).role("status"));
    out.children(why)
}

fn entry(s: &App, cx: &Cx<App>, ix: usize, e: &Entry) -> El {
    let t = theme::of(cx);
    let form = &s.screens.connections.form;
    let command = form.command();
    let name = e.name.text.trim();
    let key = !command && is_key(name);
    let id = |part: &str| format!("connections.entry.{ix}.{part}");
    let (what, ghost) = if command { ("Variable", "API_TOKEN") } else { ("Header", "Authorization") };
    let title = input(t, id("name"), what.into(), &e.name, ghost, move |s| self::form(s).entry_name(ix));
    let mut out = row().w_full().items_center().gap(8.0).child(even(title));
    if key && e.mode != Mode::Plain {
        out = out.child(prefix(t, ix, &e.prefix));
    }
    let of = if name.is_empty() { "Value" } else { name };
    out = out.child(match e.mode {
        Mode::Set => set_box(s, cx, ix, e),
        mode => {
            let ghost = match mode {
                Mode::Plain => "value",
                _ if !e.item.is_empty() || e.keep => "Paste the new one",
                _ if key || name.is_empty() => "Paste token",
                _ => "Paste value",
            };
            let label = format!("{of}'s value");
            let it = input(t, id("value"), label, &e.value, ghost, move |s| self::form(s).entry(ix));
            even(it)
        }
    });
    let menu_key = id("from");
    let at = menu_key.clone();
    let of = if name.is_empty() { "this one" } else { name };
    let saved = rows::ghost(
        cx,
        menu_key,
        &icons::KEY_SQUARE,
        format!("Use a saved item for {of}"),
        move |s: &mut App| {
            let at = kit::At::UnderEnd(at.clone());
            s.menu = Some(Menu::new(at, "Use a saved item", move |s| sources(s, ix)).min_w(220.0));
        },
    );
    let drop = move |s: &mut App| {
        let form = self::form(s);
        if ix < form.entries.len() {
            form.entries.remove(ix);
        }
        form.touched();
    };
    let drop = rows::ghost(cx, id("remove"), &icons::X, format!("Remove {of}"), drop);
    out.child(saved.help("Use a saved item")).child(drop)
}

/// The name and its value share what the line has left.
fn even(of: El) -> El {
    of.w(0.0).grow(1.0).min_w(0.0)
}

/// The words before a key as it is sent.
fn prefix(t: &'static Theme, ix: usize, now: &str) -> El {
    let key = format!("connections.entry.{ix}.prefix");
    let words = if now.is_empty() { "No prefix" } else { "Bearer" };
    let at = key.clone();
    let chosen = text(words).font(theme::md()).color(t.text).truncate();
    let out = row().size(96.0, 36.0).shrink_by(0.0).pl(12.0).pr(8.0).items_center().justify_between();
    let out = out.key(key).role("button").label(format!("Prefix: {words}")).focusable(true);
    let out = out.radius(radius::MD).fill(t.field_bg).border(1.0, t.field_border);
    let out = out.hover_border(t.field_border_hover).focus_border(t.field_border_focus);
    let out = out.child(chosen).child(icon(&icons::CHEVRON_DOWN, 14.0, t.quiet));
    out.on_press(move |s: &mut App| {
        let items = move |s: &App| {
            let now = s.screens.connections.form.entries.get(ix).map(|e| e.prefix.is_empty());
            let one = |label: &str, to: &'static str| {
                let run = move |s: &mut App, _: &mut Tx| {
                    if let Some(e) = form(s).entries.get_mut(ix) {
                        e.prefix = to.into();
                    }
                    form(s).touched();
                };
                Item::from(kit::item(label, run).checked(now == Some(to.is_empty())))
            };
            vec![one("Bearer", "Bearer "), one("No prefix", "")]
        };
        s.menu = Some(Menu::new(kit::At::Under(at.clone()), "Prefix", items));
    })
}

/// A value the workspace has: that it is set, and where from when its name doesn't say.
fn set_box(s: &App, cx: &Cx<App>, ix: usize, e: &Entry) -> El {
    let t = theme::of(cx);
    let me = &s.screens.connections;
    let name = e.name.text.trim();
    let mut all = me.items.iter().chain(&me.own_items);
    let from = all.find(|i| i.id == e.item).map(|i| i.name()).or(e.label.as_deref());
    // One made from a value pasted here is named after the server and the header.
    let made = format!("{} {name}", me.form.called());
    let from = from.filter(|f| *f != made);
    let quiet = |words: String| text(words).font(theme::md()).color(t.quiet);
    let out = row().h(36.0).pl(12.0).pr(4.0).gap(8.0).items_center();
    let out = even(out).radius(radius::MD).fill(t.selected).child(icon(&icons::LOCK, 14.0, t.quiet));
    let out = out.child(text("Set").font(theme::md()).color(t.text));
    let out = out.child(
        row().grow(1.0).min_w(0.0).children(from.map(|f| quiet(format!("from {f}")).truncate())),
    );
    let again = move |s: &mut App, tx: &mut Tx| {
        if let Some(e) = form(s).entries.get_mut(ix) {
            e.mode = Mode::Paste;
            e.value = TextEdit::new("").secure();
        }
        form(s).touched();
        tx.focus_when_shown(format!("connections.entry.{ix}.value"), true);
    };
    let key = format!("connections.entry.{ix}.replace");
    out.child(parts::words_button(cx, key, "Replace", parts::Tone::Quiet, true, again))
}

/// Where a value can come from instead: a saved token, or typed plain.
fn sources(s: &App, ix: usize) -> Vec<Item> {
    let me = &s.screens.connections;
    let form = &me.form;
    let Some(entry) = form.entries.get(ix) else { return Vec::new() };
    let mut all: Vec<_> = me.items.iter().chain(&me.own_items).collect();
    all.sort_by_key(|i| i.name().to_lowercase());
    let mut out = vec![Item::Label("Use a saved item".into())];
    if all.is_empty() {
        out.push(kit::item("No saved tokens yet", |_, _| {}).disabled(true).into());
    }
    out.extend(all.into_iter().map(|item| {
        let (id, label) = (item.id.clone(), item.name().to_owned());
        let pick = move |s: &mut App, _: &mut Tx| {
            if let Some(e) = self::form(s).entries.get_mut(ix) {
                e.turn(Mode::Set);
                e.item = id.clone();
                e.label = Some(label.clone());
            }
            self::form(s).touched();
        };
        Item::from(kit::item(item.name(), pick).checked(item.id == entry.item))
    }));
    if form.command() || !is_key(&entry.name.text) {
        let (label, to) = match entry.mode {
            Mode::Plain => ("Paste it as a secret", Mode::Paste),
            _ => ("Not a secret: type it plain", Mode::Plain),
        };
        let turn = move |s: &mut App, tx: &mut Tx| {
            if let Some(e) = self::form(s).entries.get_mut(ix) {
                e.turn(to);
            }
            self::form(s).touched();
            tx.focus_when_shown(format!("connections.entry.{ix}.value"), true);
        };
        out.extend([Item::Line, kit::item(label, turn).into()]);
    }
    out
}
