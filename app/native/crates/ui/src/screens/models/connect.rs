//! What a person types to connect a provider: the workspace's key, their own plan's sign-in with the code its page shows,
//! and the token Claude Code prints. A key and a token stand in fields that hide them, leave only as `Secret`s for the
//! link to seal, and are gone from here once they are saved or the form closes.

use std::time::Duration;

use link::calls::models::keys::{ANTHROPIC, Ask as Typed, Step};
use link::calls::models::{Act, Company, TailnetStatus};
use link::model::Trouble;
use link::seal::Secret;
use rune::{Cx, El, TextEdit, Tx, col, el, row, text};

use super::row::{boxed, input, quiet};
use super::words::{self, From as Comes};
use super::{act, alike, boxes, endpointed, typed};
use crate::State as App;
use crate::icons;
use crate::kit::{self, Kind, field::field};
use crate::screens::settings::pages::cloud;
use crate::screens::settings::parts::{Tone, live, notice, said, words_button};
use crate::theme;

const KEY: &str = "ai.key";
const AT: &str = "ai.key.endpoint";
const CODE: &str = "ai.code";
const TOKEN: &str = "ai.token";
/// How often the bar of a sign-in's wait moves.
const MOVES: f64 = 0.25;
const TAILSCALE: &str = "https://login.tailscale.com/admin/machines";

/// What is open under a provider's row: one at a time on the page.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Form {
    Key,
    /// `add`: beside the plans there are.
    Plan {
        add: bool,
    },
    Token {
        add: bool,
    },
}

#[derive(Debug, Default)]
enum Stands {
    #[default]
    Idle,
    /// Since when, in milliseconds.
    Waiting(i64),
    Page(String),
    /// The code is on its way.
    Finishing(String),
    Failed {
        words: String,
        /// What the machine or the company said.
        more: Option<String>,
        credits: bool,
    },
}

pub struct State {
    open: Option<(Company, Form)>,
    key: TextEdit,
    /// Whether another endpoint for the key was asked for.
    elsewhere: bool,
    endpoint: TextEdit,
    code: TextEdit,
    token: TextEdit,
    stands: Stands,
    copied: bool,
    /// When the bar was last drawn.
    moved: f64,
}

impl Default for State {
    fn default() -> Self {
        State {
            open: None,
            key: TextEdit::new("").secure(),
            elsewhere: false,
            endpoint: TextEdit::new(""),
            code: TextEdit::new(""),
            token: TextEdit::new("").secure(),
            stands: Stands::Idle,
            copied: false,
            moved: 0.0,
        }
    }
}

#[cfg(test)]
impl State {
    /// All that is typed here now.
    pub fn typed(&self) -> String {
        let all = [&self.key, &self.endpoint, &self.code, &self.token];
        all.map(|t| t.text.as_str()).concat()
    }
}

struct Place {
    keys: &'static str,
    url: &'static str,
    hint: &'static str,
    /// The button that opens its sign-in page, and what to do there.
    page: &'static str,
    say: &'static str,
    /// What to bring back: its name, and what it looks like.
    code: Option<(&'static str, &'static str)>,
}

fn place(c: Company) -> Place {
    let code = Some(("Code", "Paste the code"));
    match c {
        Company::Claude => Place {
            keys: "the Claude Console",
            url: "https://console.anthropic.com/settings/keys",
            hint: "sk-ant-api03-…",
            page: "Open Claude's page",
            say: "Sign in on Claude's page, then paste the code it shows.",
            code,
        },
        Company::Google => Place {
            keys: "Google AI Studio",
            url: "https://aistudio.google.com/apikey",
            hint: "AIza…",
            page: "Open Google's page",
            say: "Sign in on Google's page, then paste the code it shows.",
            code,
        },
        Company::Xai => Place {
            keys: "the xAI Console",
            url: "https://console.x.ai/team/default/api-keys",
            hint: "xai-…",
            page: "Open Grok's page",
            say: "Sign in with your Grok subscription and approve. This window carries on by itself.",
            code: None,
        },
        Company::Openai => Place {
            keys: "OpenAI's platform",
            url: "https://platform.openai.com/api-keys",
            hint: "sk-…",
            page: "Open ChatGPT's page",
            say: "Sign in on ChatGPT's page. Your browser then ends on a page that won't load: paste its address here.",
            code: Some(("Address", "http://localhost:1455/auth/callback?code=…")),
        },
    }
}

/// Opens a page in the browser, if that is what it is.
pub fn browse(url: &str, tx: &mut Tx) {
    if url.starts_with("https://") || url.starts_with("http://") {
        let _ = tx.open_url(url);
    }
}

pub fn opened(s: &App, c: Company) -> Option<Form> {
    s.screens
        .models
        .connect
        .open
        .filter(|(of, _)| *of == c)
        .map(|(_, form)| form)
}

/// Whether a form for a key is open: they take each other's place.
pub fn key_open(s: &App) -> bool {
    matches!(s.screens.models.connect.open, Some((_, Form::Key)))
}

/// Ends what is open: a sign-in on its way, and all that was typed.
pub fn close(s: &mut App) {
    let was = std::mem::take(&mut s.screens.models.connect);
    if !matches!(was.stands, Stands::Idle | Stands::Failed { .. }) {
        s.send(link::calls::models::Ask::Typed(Typed::Leave).into());
    }
}

/// The person's own way out of a form: the keyboard goes back to where it was opened.
pub fn cancel(s: &mut App) {
    let was = s.screens.models.connect.open;
    close(s);
    if let Some((c, form)) = was {
        let from = match form {
            Form::Key if connected(s, c) => "more",
            Form::Key => "key",
            Form::Plan { add: true } | Form::Token { add: true } => "another",
            _ => "sign-in",
        };
        s.screens.models.focus = Some(format!("{}.{from}", super::providers::row_key(c)));
    }
}

pub fn open(s: &mut App, c: Company, form: Form) {
    close(s);
    let same = |a: &Act| match form {
        Form::Key => *a == Act::Key(c),
        _ => *a == Act::Token,
    };
    s.screens.models.failed.retain(|(a, _)| !same(a));
    let saved = saved_at(s, c);
    let mine = &mut s.screens.models.connect;
    mine.open = Some((c, form));
    if let (Form::Key, Some(at)) = (form, saved) {
        mine.elsewhere = true;
        mine.endpoint = TextEdit::new(at);
    }
    s.screens.models.focus = Some(match form {
        Form::Key => KEY.into(),
        Form::Token { .. } => TOKEN.into(),
        Form::Plan { .. } => format!("{}.cancel", super::providers::row_key(c)),
    });
    if let Form::Plan { .. } = form {
        start(s);
    }
}

/// The endpoint the workspace's key goes through, where that isn't the company's own.
fn saved_at(s: &App, c: Company) -> Option<String> {
    let mine = &s.screens.models;
    let key = match c {
        Company::Claude => mine.accounts(c)?.key.as_ref(),
        c => mine.status(c)?.key.as_ref(),
    };
    key?.endpoint.clone()
}

/// Asks for a sign-in's page.
fn start(s: &mut App) {
    let mine = &mut s.screens.models.connect;
    let Some((company, Form::Plan { add })) = mine.open else {
        return;
    };
    mine.code = TextEdit::new("");
    mine.copied = false;
    mine.stands = Stands::Waiting(crate::now());
    s.send(link::calls::models::Ask::Typed(Typed::SignIn { company, add }).into());
}

/// How the sign-in goes on. Whether the person is in now.
pub fn step(s: &mut App, c: Company, step: Step) -> bool {
    let who = words::short(c);
    let mine = &mut s.screens.models.connect;
    let shown = matches!(mine.open, Some((of, Form::Plan { .. })) if of == c);
    let failed = |words: String, more: Option<&Trouble>, credits| Stands::Failed {
        words,
        more: more.map(said).filter(|w| !w.is_empty()),
        credits,
    };
    let stands = match step {
        Step::In => {
            if shown {
                mine.stands = Stands::Idle;
                close(s);
            }
            return true;
        }
        Step::Page(url) => Stands::Page(url),
        Step::NotStarted { credits: true, why } => {
            let add = matches!(mine.open, Some((_, Form::Plan { add: true })));
            let more = "This workspace has no credits for fleetd's computers; ask an owner or admin to check Billing before adding another Claude account.";
            failed(if add { more.into() } else { said(&why) }, None, true)
        }
        Step::NotStarted { why, .. } if why.code == "timeout" => failed(
            format!("{who}'s sign-in link didn't come in time."),
            None,
            false,
        ),
        Step::NotStarted { why, .. } => failed(
            format!("Couldn't start {who}'s sign-in."),
            Some(&why),
            false,
        ),
        Step::Refused(why) if c == Company::Xai => {
            let words = "Grok Build couldn't finish signing in. Try again for a new link.";
            failed(words.into(), Some(&why), false)
        }
        Step::Refused(why) => {
            let words = format!("{who} didn't take the code. Sign in again for a new one.");
            failed(words, Some(&why), false)
        }
        Step::Replaced => {
            let words = "This sign-in was replaced. Start again for a new link.";
            failed(words.into(), None, false)
        }
    };
    if shown {
        let page = matches!(stands, Stands::Page(_));
        mine.stands = stands;
        if page {
            s.screens.models.focus = Some("ai.plan.open".into());
        }
    }
    false
}

/// A key or a token was saved: its form goes, and what was typed with it.
pub fn saved(s: &mut App, c: Company) {
    if matches!(opened(s, c), Some(Form::Key | Form::Token { .. })) {
        close(s);
    }
}

pub fn tick(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    let mine = &mut s.screens.models.connect;
    if !matches!(mine.stands, Stands::Waiting(_)) {
        return false;
    }
    let left = mine.moved + MOVES - now;
    if left > 0.0 && left <= MOVES {
        tx.wake_after_key(crate::wake::SETTINGS, Duration::from_secs_f64(left));
        return false;
    }
    mine.moved = now;
    tx.wake_after_key(crate::wake::SETTINGS, Duration::from_secs_f64(MOVES));
    true
}

/// What is open under a provider's row.
pub fn form(s: &App, cx: &mut Cx<App>, c: Company) -> Option<El> {
    let body = match opened(s, c)? {
        Form::Key => key_form(s, cx, c),
        Form::Plan { add } => plan(s, cx, c, add),
        Form::Token { .. } => token(s, cx),
    };
    Some(col().w_full().gap(12.0).pb(4.0).role("form").children(body))
}

fn wrong(s: &App, cx: &Cx<App>, done: &Act) -> Option<El> {
    let why = s.screens.models.wrong(|a| alike(a, done))?;
    Some(notice(cx, Tone::Danger, said(why), None))
}

fn save_key(s: &mut App) {
    let mine = &s.screens.models.connect;
    let Some((company, Form::Key)) = mine.open else {
        return;
    };
    let done = Act::Key(company);
    if !key_changed(s, company) || s.screens.models.busy(&done) {
        return;
    }
    let boxes = boxes(s);
    let empty = s.screens.models.connect.key.text.trim().is_empty();
    if !empty && !ready(s, &done) {
        return;
    }
    let mine = &s.screens.models.connect;
    let key = Secret::new(if empty { "" } else { &mine.key.text });
    let endpoint = if mine.elsewhere {
        mine.endpoint.text.clone()
    } else {
        String::new()
    };
    typed(
        s,
        &done,
        Typed::Key {
            company,
            key,
            endpoint,
            boxes,
        },
    );
}

fn key_changed(s: &App, c: Company) -> bool {
    let mine = &s.screens.models.connect;
    let saved = saved_at(s, c).unwrap_or_default();
    let now = if mine.elsewhere {
        mine.endpoint.text.trim()
    } else {
        ""
    };
    let now = if c == Company::Claude && now.trim_end_matches('/') == ANTHROPIC {
        ""
    } else {
        now
    };
    !mine.key.text.trim().is_empty() || (has_key(s, c) && now != saved)
}

fn has_key(s: &App, c: Company) -> bool {
    let mine = &s.screens.models;
    match c {
        Company::Claude => mine.accounts(c).is_some_and(|a| a.key.is_some()),
        c => mine.status(c).is_some_and(|k| k.key.is_some()),
    }
}

fn connected(s: &App, c: Company) -> bool {
    let me = s.screens.models.accounts(c).and_then(|a| a.me.as_ref());
    has_key(s, c) || me.is_some_and(|me| me.plan.is_some())
}

fn key_form(s: &App, cx: &mut Cx<App>, c: Company) -> Vec<El> {
    let (mine, at) = (&s.screens.models, place(c));
    let done = Act::Key(c);
    let busy = mine.busy(&done);
    let name = words::company(c);
    let hint = if has_key(s, c) {
        "Leave empty to keep the saved key"
    } else {
        at.hint
    };
    let mut out = vec![
        field(cx, KEY, "API key", &mine.connect.key, |s| {
            &mut s.screens.models.connect.key
        })
        .mono()
        .placeholder(hint)
        .disabled(busy)
        .autofocus()
        .on_submit(|s, _| save_key(s))
        .build(),
    ];
    if mine.connect.elsewhere {
        let own = format!("{name}'s own");
        let edit = &mine.connect.endpoint;
        let field = field(cx, AT, "Endpoint", edit, |s| {
            &mut s.screens.models.connect.endpoint
        });
        let field = field
            .mono()
            .placeholder(&own)
            .disabled(busy)
            .on_submit(|s, _| save_key(s));
        out.push(field.build());
        if c == Company::Claude {
            out.extend(tailnet(s, cx, &mine.connect.endpoint.text));
        }
    }
    let access = match mine.accounts(c).map(|a| mine.members(&a.settings)) {
        None => "Owners and admins can use this key, and members can if sharing is on.",
        Some(true) => "Owners, admins and members can use this key.",
        Some(false) => "Only owners and admins can use this key.",
    };
    let free = if cloud(s) {
        " The free $1 covers computers only."
    } else {
        ""
    };
    let bill = "Your provider bills the account that owns it.";
    out.push(quiet(cx, format!("{access} {bill}{free}")));
    let save = kit::button(
        cx,
        "ai.key.save",
        if busy { "Saving…" } else { "Save" },
        Kind::Primary,
        save_key,
    );
    let save = save.busy(busy).disabled(!key_changed(s, c) || !live(s));
    let mut foot = row()
        .w_full()
        .items_center()
        .gap(8.0)
        .child(El::from(save))
        .child(words_button(
            cx,
            "ai.key.cancel",
            "Cancel",
            Tone::Quiet,
            !busy,
            cancel,
        ));
    foot = foot.child(el().grow(1.0));
    if endpointed(s) && !mine.connect.elsewhere {
        let more = kit::button(
            cx,
            "ai.key.more",
            "Another endpoint",
            Kind::Quiet,
            move |s: &mut App| {
                let own = if c == Company::Claude { ANTHROPIC } else { "" };
                let mine = &mut s.screens.models;
                mine.connect.elsewhere = true;
                mine.connect.endpoint = TextEdit::new(own);
                mine.focus = Some(AT.into());
            },
        );
        foot = foot.child(El::from(more));
    }
    let get = kit::button(
        cx,
        "ai.key.get",
        "Get a key",
        Kind::Quiet,
        move |_: &mut App, tx: &mut Tx| {
            browse(at.url, tx);
        },
    );
    let get = El::from(get).help(format!("Make a key in {}, just for fleetd.", at.keys));
    out.push(foot.child(get.mr(-10.0)));
    out.extend(wrong(s, cx, &done));
    out
}

/// For an address on Tailscale's network: that it needs Tailscale, and the button for it.
pub fn tailnet(s: &App, cx: &Cx<App>, address: &str) -> Option<El> {
    let mine = &s.screens.models;
    let net = mine
        .read
        .tailnet
        .as_ref()
        .filter(|_| words::on_tailnet(address))?;
    if net.status == TailnetStatus::Connected {
        return None;
    }
    let asking = mine.busy(&Act::Tailnet);
    let waits = matches!(net.status, TailnetStatus::Login | TailnetStatus::Approve);
    let mut says = String::from(
        "This address is on your Tailscale network. Agents on fleetd's computers reach it once Tailscale is connected.",
    );
    if waits {
        says.push_str(" Finish signing in to Tailscale.");
    }
    let key = "ai.tailnet";
    let to = match net.status {
        TailnetStatus::Login => net.login.clone().map(|url| ("Open sign-in", url)),
        TailnetStatus::Approve => Some(("Open Tailscale", TAILSCALE.into())),
        _ => None,
    };
    let button = match to {
        Some((label, url)) => kit::button(
            cx,
            key,
            label,
            Kind::Secondary,
            move |_: &mut App, tx: &mut Tx| {
                browse(&url, tx);
            },
        ),
        None => {
            let busy = asking || net.status == TailnetStatus::Starting;
            let label = if busy {
                "Connecting…"
            } else {
                "Connect Tailscale"
            };
            let go = |s: &mut App| act(s, Act::Tailnet);
            kit::button(cx, key, label, Kind::Secondary, go)
                .busy(busy)
                .disabled(!live(s))
        }
    };
    let failed = mine.wrong(|a| *a == Act::Tailnet).map(said);
    let failed = failed.or_else(|| net.problem.clone()).filter(|_| !asking);
    let failed = failed.map(|why| notice(cx, Tone::Danger, format!("Not connected: {why}"), None));
    let line = row().w_full().items_center().gap(12.0);
    let line = line
        .child(quiet(cx, says).grow(1.0).min_w(0.0))
        .child(El::from(button));
    Some(col().w_full().gap(8.0).child(line).children(failed))
}

fn submit_code(s: &mut App) {
    let mine = &mut s.screens.models.connect;
    let Stands::Page(url) = &mine.stands else {
        return;
    };
    if mine.code.text.trim().is_empty() {
        return;
    }
    mine.stands = Stands::Finishing(url.clone());
    let code = Secret::new(&mine.code.text);
    s.send(link::calls::models::Ask::Typed(Typed::Code(code)).into());
}

fn plan(s: &App, cx: &mut Cx<App>, c: Company, add: bool) -> Vec<El> {
    let mine = &s.screens.models.connect;
    match &mine.stands {
        Stands::Idle => Vec::new(),
        Stands::Waiting(since) => {
            let from = match (cloud(s), c) {
                (false, _) => Comes::Machine,
                (true, Company::Openai) => Comes::Server,
                (true, _) => Comes::Computer,
            };
            wait(cx, crate::now() - since, words::short(c), from)
        }
        Stands::Page(url) => page(s, cx, c, url, false),
        Stands::Finishing(url) => page(s, cx, c, url, true),
        Stands::Failed {
            words,
            more,
            credits,
        } => {
            let mut out = Vec::new();
            let again = kit::button(cx, "ai.plan.again", "Try again", Kind::Secondary, start);
            let details = more.as_ref().map(|more| {
                let t = theme::of(cx);
                let words = text("Details").font(theme::sm()).color(t.link);
                row()
                    .key("ai.plan.details")
                    .label(format!("Details: {more}"))
                    .role("note")
                    .focusable(true)
                    .focus_ring(2.0, 2.0, t.focus)
                    .help(more.clone())
                    .child(words)
            });
            let ends = row().items_center().gap(12.0).children(details);
            let ends = if *credits {
                ends
            } else {
                ends.child(El::from(again))
            };
            let tone = if *credits {
                Tone::Warning
            } else {
                Tone::Danger
            };
            out.push(notice(cx, tone, words.clone(), Some(ends)));
            if c == Company::Claude {
                let go = move |s: &mut App| open(s, Company::Claude, Form::Token { add });
                let words = "Sign in with Claude Code instead";
                let link = kit::button(cx, "ai.plan.token", words, Kind::Link, go);
                out.push(El::from(link).self_start());
            }
            out
        }
    }
}

/// A bar that moves with the time since the press.
fn wait(cx: &Cx<App>, ms: i64, who: &str, from: Comes) -> Vec<El> {
    let t = theme::of(cx);
    let (label, part) = words::wait(ms as f64, who, from);
    let bar = el().h(4.0).radius(2.0).w_frac(part).fill(t.accent_fill);
    let bar = row()
        .w_full()
        .h(4.0)
        .radius(2.0)
        .fill(t.settings_fill)
        .role("progressbar")
        .child(bar);
    let words = text(label.clone())
        .font(theme::sm())
        .color(t.text)
        .role("status");
    let mut out = vec![words, bar.label(label)];
    if from == Comes::Computer {
        out.push(quiet(cx, words::WHY_COMPUTER));
    }
    out
}

/// The page to open, or its link for another device, and the code it ends on.
fn page(s: &App, cx: &mut Cx<App>, c: Company, url: &str, busy: bool) -> Vec<El> {
    let t = theme::of(cx);
    let (at, mine) = (place(c), &s.screens.models.connect);
    let (go, copy) = (url.to_owned(), url.to_owned());
    let open = kit::button(
        cx,
        "ai.plan.open",
        at.page,
        Kind::Secondary,
        move |_: &mut App, tx: &mut Tx| {
            browse(&go, tx);
        },
    );
    let open = El::from(open.icon(&icons::EXTERNAL_LINK));
    let (glyph, label) = if mine.copied {
        (&icons::CHECK, "Copied")
    } else {
        (&icons::COPY, "Copy the link")
    };
    let copy = kit::icon_button(
        cx,
        "ai.plan.copy",
        glyph,
        label,
        28.0,
        move |s: &mut App, tx: &mut Tx| {
            tx.copy(copy.clone());
            s.screens.models.connect.copied = true;
        },
    );
    let mut out = vec![
        text(at.say).font(theme::sm()).color(t.text).wrap(),
        row()
            .items_center()
            .gap(8.0)
            .child(open.autofocus())
            .child(copy),
    ];
    if let Some((label, hint)) = at.code {
        let field = input(t, CODE, label, hint, &mine.code, |s| {
            &mut s.screens.models.connect.code
        })
        .on_submit(|s: &mut App, _: &mut Tx| submit_code(s))
        .disabled(busy);
        out.push(with_button(
            cx,
            boxed(t, field),
            busy,
            mine.code.text.trim().is_empty(),
            submit_code,
        ));
    }
    out
}

/// A code's field and "Sign in" beside it.
fn with_button(cx: &Cx<App>, field: El, busy: bool, empty: bool, go: fn(&mut App)) -> El {
    let label = if busy { "Signing in…" } else { "Sign in" };
    let button = kit::button(cx, "ai.code.send", label, Kind::Primary, go);
    let button = El::from(button.tall().busy(busy).disabled(empty)).min_w(96.0);
    row()
        .w_full()
        .gap(8.0)
        .child(field.grow(1.0).min_w(0.0))
        .child(button)
}

pub const NOT_READY: &str =
    "This workspace can't take a key yet: its computers aren't ready. Try again in a few minutes.";

/// No computer of the workspace can take a key yet. On the cloud nobody can connect one meanwhile.
pub fn waits(s: &App) -> bool {
    cloud(s) && boxes(s).is_empty()
}

fn ready(s: &mut App, done: &Act) -> bool {
    if !waits(s) {
        return true;
    }
    let why = Trouble {
        message: NOT_READY.into(),
        ..Trouble::default()
    };
    let failed = &mut s.screens.models.failed;
    failed.retain(|(a, _)| a != done);
    failed.push((done.clone(), why));
    false
}

fn save_token(s: &mut App) {
    let mine = &s.screens.models.connect;
    let Some((_, Form::Token { add })) = mine.open else {
        return;
    };
    if mine.token.text.trim().is_empty() || s.screens.models.busy(&Act::Token) {
        return;
    }
    if !ready(s, &Act::Token) {
        return;
    }
    let mine = &s.screens.models.connect;
    let (token, boxes) = (Secret::new(&mine.token.text), boxes(s));
    typed(s, &Act::Token, Typed::Token { token, add, boxes });
}

fn token(s: &App, cx: &mut Cx<App>) -> Vec<El> {
    let t = theme::of(cx);
    let mine = &s.screens.models;
    let busy = mine.busy(&Act::Token);
    let how = "Run `claude setup-token` in a terminal, sign in, then paste the code it prints.";
    let run = kit::said(t, how, theme::sm(), t.text).wrap();
    let field = input(
        t,
        TOKEN,
        "Code",
        "sk-ant-oat01-…",
        &mine.connect.token,
        |s| &mut s.screens.models.connect.token,
    )
    .font(theme::xs().mono().lh(20.0))
    .on_submit(|s: &mut App, _: &mut Tx| save_token(s))
    .on_mount(|_: &mut App, tx: &mut Tx| tx.focus(TOKEN, true))
    .disabled(busy);
    let empty = mine.connect.token.text.trim().is_empty();
    let mut out = vec![
        run,
        with_button(cx, boxed(t, field), busy, empty, save_token),
    ];
    out.extend(wrong(s, cx, &Act::Token));
    out
}
