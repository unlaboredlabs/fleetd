//! The providers, as equals: a line for each company and endpoint, each opening a page of its own once it is connected.
//! The same rows stand in Get started, and a person's own plans on their Account page.

use link::calls::models::{Account, Accounts, Act, Company, Key, Test, Whose};
use link::model::Trouble;
use rune::{Cx, El, Tx, col, el, row, text};

use super::connect::{self, Form};
use super::row::{Line, line};
use super::words::{self, count};
use super::{At, act, admin, alike, ask, endpointed, marks, now, open, sub};
use crate::State as App;
use crate::kit::{self, Dialog, Item, Kind, item};
use crate::screens::settings::pages::cloud;
use crate::screens::settings::parts::{
    self, Card, Leaf, Tone, add_button, leaf, live, more_button, notice, said, words_button,
};
use crate::theme;

/// In the order they are shown.
const ORDER: [Company; 4] = [
    Company::Claude,
    Company::Google,
    Company::Openai,
    Company::Xai,
];

/// Where a row stands, which says what it shows.
#[derive(Clone, Copy)]
enum On {
    /// The list, where a connected one is one line that opens its page.
    List,
    /// Its own page.
    Page,
    /// Everything in one row: where there are no such pages, and in Get started.
    Whole(Option<Choose>),
    /// A person's own plans alone.
    Account,
}

/// Get started's choice of a company: the one picked, and what "Use" does.
#[derive(Clone, Copy)]
pub struct Choose {
    pub picked: Option<Company>,
    pub run: fn(&mut App, Company),
    /// Nothing is there yet to sign in on: what putting a sign-in off does.
    pub later: Option<fn(&mut App, Company)>,
}

pub fn row_key(c: Company) -> String {
    format!("ai.{}", c.id())
}

/// What there is to say of a company, whichever row says it.
struct Facts<'a> {
    c: Company,
    /// Its reads answered: until then it has no control.
    ready: bool,
    connected: bool,
    accounts: Option<&'a Accounts>,
    key: Option<&'a Key>,
    words: Vec<String>,
    testing: bool,
}

impl<'a> Facts<'a> {
    fn of(s: &'a App, c: Company) -> Self {
        let mine = &s.screens.models;
        let accounts = mine.accounts(c);
        let status = mine.status(c);
        let plan = accounts.and_then(|a| a.me.as_ref()?.plan.as_ref());
        let key = match c {
            Company::Claude => accounts.and_then(|a| a.key.as_ref()),
            _ => status.and_then(|s| s.key.as_ref()),
        };
        let machines = status.map_or(&[][..], |s| &s.machines);
        let bots = status.map_or(&[][..], |s| &s.bots);
        let mut words = Vec::new();
        match (plan, machines) {
            (Some(plan), _) => {
                words.push("Signed in".to_owned());
                words.extend(plan.plan.clone().filter(|_| c != Company::Claude));
            }
            (None, []) => {}
            (None, [(on, _)]) => words.push(format!("Signed in on {}", machine(s, on))),
            (None, all) => words.push(format!("Signed in on {}", count(all.len(), "machine"))),
        }
        match (key, bots) {
            (Some(_), _) => words.push("API key".into()),
            (None, []) => {}
            (None, bots) => words.push(format!("Key in {}", count(bots.len(), "bot"))),
        }
        let answered = &mine.read.accounts[c as usize];
        let answered = answered.last.is_some() || answered.trouble.is_some();
        Facts {
            c,
            ready: if c == Company::Claude {
                accounts.is_some()
            } else {
                status.is_some() || answered
            },
            connected: plan.is_some() || key.is_some() || !machines.is_empty() || !bots.is_empty(),
            accounts,
            key,
            words,
            testing: mine.busy(&Act::Test(c, Whose::Workspace))
                || mine.busy(&Act::Test(c, Whose::Mine)),
        }
    }

    fn plan(&self) -> Option<&'a link::calls::models::Plan> {
        self.accounts?.me.as_ref()?.plan.as_ref()
    }
    /// It is there for a person who isn't signed in.
    fn sign_in(&self) -> bool {
        self.accounts.is_some_and(|a| a.me.is_some()) && self.plan().is_none()
    }
    fn test(&self) -> Option<&'a Test> {
        self.key
            .and_then(|k| k.test.as_ref())
            .or_else(|| self.plan()?.test.as_ref())
    }
    /// When its last test passed.
    fn worked(&self, cx: &Cx<App>) -> Option<String> {
        let test = self.test().filter(|t| t.ok && !self.testing)?;
        Some(words::test(test, now(cx)))
    }

    /// What more there is to know: what runs on it, and where its key is.
    fn hint(&self, s: &App, cx: &Cx<App>) -> Vec<String> {
        let mine = &s.screens.models;
        let mut out = Vec::new();
        if let Some(got) = self.accounts {
            let own = s.machines.iter().any(|m| m.id != "hosted");
            out.extend(words::runs_on(got, &s.me.id, own));
        }
        if let Some(plan) = self.plan().filter(|p| !p.on.is_empty()) {
            out.push(words::stored(&plan.on));
        }
        let status = mine.status(self.c);
        if let Some(status) = status.filter(|s| !s.machines.is_empty()) {
            let one = |(on, with): &(String, String)| format!("{} ({with})", machine(s, on));
            let all: Vec<String> = status.machines.iter().map(one).collect();
            out.push(format!("Signed in on {}.", all.join(", ")));
        }
        if let Some(key) = self.key.filter(|_| admin(s)) {
            let through = key.endpoint.as_ref().map(|e| format!(" Through {e}."));
            out.push(format!(
                "{}{}",
                words::stored(&key.on),
                through.unwrap_or_default()
            ));
            out.extend(key.test.as_ref().map(|t| words::test(t, now(cx))));
            if let Some(got) = mine.accounts(Company::Claude) {
                out.push(match mine.members(&got.settings) {
                    true => "Members' work may run on the workspace keys.".into(),
                    false => "Only owners' and admins' work runs on the workspace keys.".into(),
                });
            }
        }
        if let Some(status) = status.filter(|s| !s.bots.is_empty()) {
            let name = |id: &link::model::BotId| {
                s.bots.iter().find(|b| b.id == *id).map(|b| b.title.clone())
            };
            let all: Vec<String> = status.bots.iter().filter_map(name).collect();
            if !all.is_empty() {
                out.push(format!("Bots with their own key: {}.", all.join(", ")));
            }
        }
        if out.is_empty() && self.c == Company::Xai && !admin(s) && !self.connected {
            out.push("An owner or admin can add an API key from the xAI Console.".into());
        }
        out
    }

    /// What needs someone: a refusal, a test that failed, a pause.
    fn notices(&self, s: &App, cx: &Cx<App>) -> Vec<El> {
        let (mine, c) = (&s.screens.models, self.c);
        let mut out = Vec::new();
        let warns = |words: String| notice(cx, Tone::Warning, words, None);
        let danger = |words: String| notice(cx, Tone::Danger, words, None);
        if self.accounts.is_none()
            && let Some(why) = mine.read.accounts[c as usize]
                .trouble
                .as_ref()
                .filter(|_| live(s))
        {
            let name = words::whose(words::company(c));
            out.push(danger(format!(
                "Couldn't read {name} accounts: {}",
                said(why)
            )));
        }
        let refused = |r: Option<Trouble>| r.filter(|_| self.connected || c != Company::Xai);
        let me = self.accounts.and_then(|a| a.me.as_ref());
        let own = refused(me.and_then(|m| m.runs_on.refused()));
        if c == Company::Claude && admin(s) {
            let leads = self.accounts.and_then(|a| a.leads.refused());
            let new = |l: &Trouble| own.as_ref().is_none_or(|o| o.message != l.message);
            let leads = leads.filter(new);
            out.extend(own.as_ref().map(|r| warns(said(r))));
            out.extend(leads.map(|r| warns(said(&r))));
        } else {
            out.extend(own.map(|r| warns(said(&r))));
        }
        if !self.testing {
            let failed =
                |t: Option<&Test>| t.filter(|t| !t.ok).map(|t| danger(words::test(t, now(cx))));
            let more = me.and_then(|m| m.accounts.as_ref()).into_iter().flatten();
            let own = self.plan().into_iter().map(|p| p.test.as_ref()).chain(more.map(|a| a.test.as_ref()));
            out.extend(failed(own.flatten().find(|t| !t.ok)));
            out.extend(failed(
                self.key.filter(|_| admin(s)).and_then(|k| k.test.as_ref()),
            ));
        }
        out.extend(
            mine.wrong(|a| matches!(a, Act::Test(of, _) if *of == c))
                .map(|w| danger(said(w))),
        );
        if self.key.is_some() || c == Company::Claude {
            let failed = mine.wrong(|a| matches!(a, Act::Members(_)));
            out.extend(failed.map(|w| danger(said(w))));
        }
        if c == Company::Claude
            && let Some(usage) = mine.read.usage.last.as_ref().filter(|_| admin(s))
        {
            for (machine, says) in words::pauses(&usage.machines, now(cx)) {
                out.push(paused(s, cx, machine, says));
            }
        }
        out
    }

    /// Its "⋯" holds something.
    fn has_more(&self, s: &App) -> bool {
        self.connected && (admin(s) || (self.c == Company::Claude && self.plan().is_some()))
    }
}

fn paused(s: &App, cx: &Cx<App>, machine: String, says: String) -> El {
    let done = Act::Resume(machine.clone());
    let busy = s.screens.models.busy(&done);
    let label = if busy { "Resuming…" } else { "Resume" };
    let go = {
        let done = done.clone();
        move |s: &mut App| act(s, done.clone())
    };
    let resume = kit::button(
        cx,
        format!("ai.resume.{machine}"),
        label,
        Kind::Secondary,
        go,
    );
    let resume = El::from(resume.busy(busy).disabled(!live(s)));
    let line = notice(cx, Tone::Warning, says, Some(resume));
    let failed = s
        .screens
        .models
        .wrong(|a| *a == done)
        .map(|w| notice(cx, Tone::Danger, said(w), None));
    col().w_full().gap(8.0).child(line).children(failed)
}

/// A machine by its name.
fn machine(s: &App, id: &str) -> String {
    let name = s
        .machines
        .iter()
        .find(|m| m.id == id)
        .map(|m| m.name.as_str());
    words::place(name.unwrap_or(id)).into()
}

/// What a connected company's "⋯" offers.
fn more(s: &App, c: Company) -> Vec<Item> {
    let facts = Facts::of(s, c);
    let mine = &s.screens.models;
    let mut out: Vec<Item> = Vec::new();
    let test = |words: &str, whose| {
        let busy = mine.busy(&Act::Test(c, whose));
        let label = if busy { "Testing…" } else { words };
        let run = move |s: &mut App, _: &mut Tx| act(s, Act::Test(c, whose));
        Item::from(item(label, run).disabled(busy || !live(s)))
    };
    let form = |words: &str| Item::from(item(words, move |s, _| connect::open(s, c, Form::Key)));
    if c == Company::Claude && facts.plan().is_some() {
        out.push(test("Test your sign-in", Whose::Mine));
    }
    if admin(s) && facts.key.is_none() {
        out.push(form("Add an API key…"));
    }
    if admin(s) && facts.key.is_some() {
        out.push(test("Test the API key", Whose::Workspace));
        out.push(form("Replace the API key…"));
        if let Some(got) = mine.accounts(Company::Claude) {
            let on = mine.members(&got.settings);
            let turn = move |s: &mut App, _: &mut Tx| act(s, Act::Members(!on));
            out.push(
                item("Members can use workspace keys", turn)
                    .checked(on)
                    .disabled(!live(s))
                    .into(),
            );
        }
        out.push(Item::Line);
        let remove = item("Remove the API key", move |s, _| ask(s, Act::RemoveKey(c)));
        out.push(remove.danger().into());
    }
    out
}

/// A company's row.
fn company(s: &App, cx: &mut Cx<App>, c: Company, on: On) -> El {
    let t = theme::of(cx);
    let facts = Facts::of(s, c);
    let form = connect::opened(s, c);
    let key = row_key(c);
    let name = words::company(c);
    let whole = !matches!(on, On::Account);
    let connected = if whole {
        facts.connected
    } else {
        facts.plan().is_some()
    };
    let mut out = if matches!(on, On::Page) {
        let words = match facts.words.is_empty() {
            true => "Not connected".into(),
            false => facts.words.join(" · "),
        };
        line(cx, key.clone(), words)
    } else {
        line(cx, key.clone(), name).mark(marks::mark(t, c, 20.0))
    };
    if matches!(on, On::Page) || (matches!(on, On::Whole(_)) && connected) {
        out = out.worked(facts.worked(cx));
    }
    let beside = if facts.testing && !matches!(on, On::List) {
        Some("Checking…".to_owned())
    } else if matches!(on, On::Whole(_)) && connected {
        Some(facts.words.join(" · "))
    } else if !connected && facts.sign_in() && !matches!(on, On::Page) {
        // Get started's column has no room for it, and Grok's name says it already.
        let cut = matches!(on, On::Whole(Some(_))) && c == Company::Xai;
        which(c).filter(|_| !cut).map(Into::into)
    } else {
        None
    };
    out = out.beside(beside);
    if whole && form.is_none() {
        out = out.hint(facts.hint(s, cx));
    }

    let models = s.screens.models.offers(c);
    let on_now = models.map_or(0, |o| {
        o.models
            .iter()
            .filter(|m| s.screens.models.offered(m))
            .count()
    });
    let one_line = matches!(on, On::List) && facts.ready && connected && form.is_none();
    if one_line {
        let me = facts.accounts.and_then(|a| a.me.as_ref());
        let accounts = me.and_then(|m| m.accounts.as_deref()).unwrap_or_default();
        let room = words::best_room(accounts, now(cx));
        let has = match on_now {
            0 => "No models on".into(),
            n => count(n, "model"),
        };
        let has = models.map(|_| has);
        out = out.end(room, false).end(has, false);
    }
    // Not the person's own, but the workspace has it: its models have a page all the same.
    let elsewhere = matches!(on, On::List)
        && facts.ready
        && form.is_none()
        && models.is_some_and(|m| m.connected);
    if one_line || elsewhere {
        out = out.opens(move |s| open(s, At::Company(c)));
    }
    if facts.ready && !one_line {
        out = controls(s, cx, out, &facts, on, form);
    }
    if whole {
        out = out.belows(facts.notices(s, cx));
    }
    if !one_line {
        out = out.belows(accounts(s, cx, &facts));
        if matches!(on, On::Account | On::Whole(_)) && facts.plan().is_some() {
            out = out.heads();
        }
    }
    out.belows(connect::form(s, cx, c)).into()
}

/// Whose plan a sign-in takes, where the company's name doesn't say it.
fn which(c: Company) -> Option<&'static str> {
    match c {
        Company::Openai => Some("ChatGPT"),
        Company::Xai => Some("Grok subscription"),
        Company::Claude | Company::Google => None,
    }
}

fn controls(
    s: &App,
    cx: &mut Cx<App>,
    mut out: Line,
    f: &Facts,
    on: On,
    form: Option<Form>,
) -> Line {
    let (c, live) = (f.c, live(s));
    let key = row_key(c);
    match form {
        // It has its own.
        Some(Form::Key) => return out,
        Some(_) => {
            let cancel = words_button(
                cx,
                format!("{key}.cancel"),
                "Cancel",
                Tone::Quiet,
                true,
                connect::cancel,
            );
            return out.control(cancel.mr(-10.0));
        }
        None => {}
    }
    let add_key = !matches!(on, On::Account) && admin(s) && f.key.is_none();
    if add_key && !f.connected {
        let go = move |s: &mut App| connect::open(s, c, Form::Key);
        let (label, kind) = match f.sign_in() {
            true => ("Use an API key", Kind::Quiet),
            false => ("Add an API key", Kind::Secondary),
        };
        out = out.control(kit::button(cx, format!("{key}.key"), label, kind, go).disabled(!live));
    }
    if f.sign_in() {
        let later = match on {
            On::Whole(Some(choose)) => choose.later,
            _ => None,
        };
        let go = move |s: &mut App| match later {
            Some(later) => later(s, c),
            None => connect::open(s, c, Form::Plan { add: false }),
        };
        let label = if later.is_some() { "Sign in later" } else { "Sign in" };
        let button = kit::button(cx, format!("{key}.sign-in"), label, Kind::Secondary, go);
        out = out.control(button.disabled(!live));
    }
    if let On::Whole(Some(choose)) = on
        && f.connected
    {
        let picked = choose.picked == Some(c);
        let go = move |s: &mut App| (choose.run)(s, c);
        let label = if picked { "In use" } else { "Use" };
        out = out.control(
            kit::button(cx, format!("{key}.use"), label, Kind::Secondary, go).disabled(picked),
        );
    }
    if !matches!(on, On::Account) && f.has_more(s) {
        let menu = more_button(cx, format!("{key}.more"), words::company(c), move |s| {
            more(s, c)
        });
        out = out.control(menu.mr(-6.0));
    }
    out
}

/// A person's accounts at a company, with what is left of each, and one more.
fn accounts(s: &App, cx: &Cx<App>, f: &Facts) -> Option<El> {
    let me = f.accounts?.me.as_ref()?;
    let plan = me.plan.as_ref()?;
    let t = theme::of(cx);
    let c = f.c;
    let one = |i: usize, a: Option<&Account>| {
        let label = format!("Account {}", i + 1);
        let plan = a.map_or(plan.plan.as_ref(), |a| a.plan.as_ref());
        let words = plan.map_or(label.clone(), |p| format!("{label} · {p}"));
        let mut out = row()
            .w_full()
            .items_center()
            .gap(12.0)
            .min_h(32.0)
            .role("listitem")
            .label(label);
        out = out.child(text(words).font(theme::sm()).color(t.text));
        if let Some(a) = a {
            let color = if words::at_limit(a, now(cx)) {
                t.warning
            } else {
                t.quiet
            };
            out = out.child(text(words::room(a, now(cx))).font(theme::sm()).color(color));
        }
        let gone = Act::RemoveAccount(c, a.map(|a| a.of.slot().to_owned()));
        let key = format!("{}.remove.{i}", row_key(c));
        let go = move |s: &mut App| ask(s, gone.clone());
        let remove = words_button(cx, key, "Remove", Tone::Quiet, live(s), go);
        out.child(el().grow(1.0)).child(remove.mr(-10.0))
    };
    let rows: Vec<El> = match &me.accounts {
        Some(all) => all
            .iter()
            .enumerate()
            .map(|(i, a)| one(i, Some(a)))
            .collect(),
        None => vec![one(0, None)],
    };
    let list = parts::list(format!("Your {} accounts", words::company(c)), rows);
    let more = me.accounts.is_some() && connect::opened(s, c).is_none();
    let more = more.then(|| {
        let go = move |s: &mut App| connect::open(s, c, Form::Plan { add: true });
        let key = format!("{}.another", row_key(c));
        let link = kit::button(cx, key, "Add another account", Kind::Link, go).disabled(!live(s));
        row().h(28.0).mt(-3.0).items_center().child(El::from(link))
    });
    Some(col().w_full().child(list).children(more))
}

/// Every provider, a line each.
pub fn card(s: &App, cx: &mut Cx<App>) -> Card {
    let mine = &s.screens.models;
    let mut rows = Vec::new();
    let on = if endpointed(s) {
        On::List
    } else {
        On::Whole(None)
    };
    for c in ORDER {
        rows.push(company(s, cx, c, on));
    }
    let mut out = parts::card(cx, "Providers").reveal("ai.providers");
    if let Some(got) = mine.read.endpoints.last.as_ref().filter(|_| endpointed(s)) {
        if got.can_edit {
            let go = |s: &mut App| open(s, At::NewEndpoint);
            out = out
                .aside(add_button(cx, "ai.endpoint.add", "Add an endpoint", live(s), go).mr(-8.0));
        }
        for e in &got.all {
            let id = e.id.clone();
            let on = e
                .models
                .iter()
                .filter(|m| mine.model_now(&e.id, m).on)
                .count();
            let wrong = e.problem.as_ref().map(|p| words::problem_short(p, now(cx)));
            let (warns, has) = match (wrong, on) {
                (Some(wrong), _) => (true, wrong),
                (None, 0) => (false, "No models on".into()),
                (None, n) => (false, count(n, "model")),
            };
            let line = line(cx, format!("ai.{}", e.id), e.name.clone())
                .mark(marks::letter(cx, &e.name))
                .end(Some(has), warns)
                .opens(move |s| open(s, At::Endpoint(id.clone())));
            rows.push(line.into());
        }
    }
    let trouble = mine
        .read
        .endpoints
        .trouble
        .as_ref()
        .filter(|_| live(s) && endpointed(s));
    let trouble = trouble.map(|w| {
        let again = kit::button(
            cx,
            "ai.endpoints.again",
            "Try again",
            Kind::Secondary,
            super::again,
        );
        notice(
            cx,
            Tone::Danger,
            format!("Couldn't read the endpoints: {}", said(w)),
            Some(again.into()),
        )
    });
    out.children(trouble).child(parts::list("Providers", rows))
}

/// A company's own page: how it is connected, and its models.
pub fn page(s: &App, cx: &mut Cx<App>, c: Company) -> Leaf {
    let t = theme::of(cx);
    let row = company(s, cx, c, On::Page);
    let mut out = leaf()
        .title(words::company(c))
        .mark(row_mark(marks::mark(t, c, 22.0)))
        .child(parts::card(cx, "Account").child(parts::list("Account", [row])));
    if s.screens.models.offers(c).is_some_and(|o| o.connected) {
        out = out.child(super::available::models(s, cx, c, true));
    }
    sub(s, out, row_key(c))
}

fn row_mark(mark: El) -> El {
    row().h(28.0).items_center().child(mark)
}

/// The four companies with what opens under each, for Get started.
pub fn companies(s: &App, cx: &mut Cx<App>, choose: Option<Choose>) -> Vec<El> {
    ORDER.map(|c| company(s, cx, c, On::Whole(choose))).into()
}

/// A person's own plans, for their Account page.
pub fn plans(s: &App, cx: &mut Cx<App>) -> Option<El> {
    let has = |c: &Company| {
        s.screens
            .models
            .accounts(*c)
            .is_some_and(|a| a.me.is_some())
    };
    let rows: Vec<El> = ORDER
        .into_iter()
        .filter(has)
        .map(|c| company(s, cx, c, On::Account))
        .collect();
    let title = "Your AI accounts";
    let card = parts::card(cx, title).reveal("accounts.plans");
    (!rows.is_empty()).then(|| card.child(parts::list(title, rows)).into())
}

/// Before something is taken away: what that does, or `None` when it isn't ours to ask.
pub fn question(s: &App, cx: &mut Cx<App>, done: &Act) -> Option<El> {
    let cloud = cloud(s);
    let (title, words) = match done {
        Act::RemoveKey(c) => {
            let (name, words) = match c {
                Company::Claude if cloud => (
                    "Claude",
                    "Leads and automations run on the workspace owner's sign-in from their next start. Members who used the key sign in themselves.",
                ),
                Company::Claude => (
                    "Claude",
                    "Every machine deletes it. From their next start, leads and automations run on the workspace owner's sign-in, or else each machine's own. Members who used the key sign in themselves.",
                ),
                Company::Google => (
                    "Gemini",
                    "Every machine deletes it. From their next start, agents on Google run on a person's or the machine's Google sign-in.",
                ),
                Company::Xai => (
                    "xAI",
                    "Each machine forgets it. Grok Build agents will need a Grok subscription or a new key.",
                ),
                Company::Openai => (
                    "OpenAI",
                    "Each machine forgets it. Agents on OpenAI run on their person's ChatGPT sign-in from their next start.",
                ),
            };
            (
                format!("Remove the workspace's {name} API key?"),
                words.to_owned(),
            )
        }
        Act::RemoveAccount(c, slot) => {
            let me = s.screens.models.accounts(*c)?.me.as_ref()?;
            let all = me.accounts.as_deref().unwrap_or_default();
            let at = all
                .iter()
                .position(|a| Some(a.of.slot()) == slot.as_deref())
                .unwrap_or(0);
            let words = if all.len() > 1 {
                "Your work will use your remaining accounts."
            } else if cloud {
                "Agents you start after this use the workspace's API key if you may use it. Otherwise, sign in again before you start work."
            } else {
                "Each machine forgets your sign-in. Agents you start after this use the workspace's API key if you may use it. Otherwise, sign in again before your next order."
            };
            (
                format!("Remove {} account {}?", words::company(*c), at + 1),
                words.to_owned(),
            )
        }
        Act::RemoveEndpoint(id) => {
            let e = s.screens.models.endpoint(id)?;
            let mut users: Vec<String> = e.models.iter().flat_map(|m| m.used_by.clone()).collect();
            users.sort();
            users.dedup();
            let mut words = String::from("Its key and its models are removed.");
            if !users.is_empty() {
                let goes = if users.len() == 1 { "goes" } else { "go" };
                words.push_str(&format!(" {} {goes} back to Auto.", words::listed(&users)));
            }
            (format!("Remove {}?", e.name), words)
        }
        _ => return None,
    };
    Some(removing(s, cx, done, title, words))
}

/// The question itself. It stays until what it is about is gone.
pub fn removing(s: &App, cx: &mut Cx<App>, done: &Act, title: String, words: String) -> El {
    let busy = s.screens.models.busy(done);
    let failed = s.screens.models.wrong(|a| alike(a, done));
    let close: fn(&mut App) = |s| s.screens.models.asking = None;
    let go = {
        let done = done.clone();
        move |s: &mut App| act(s, done.clone())
    };
    let label = if busy { "Removing…" } else { "Remove" };
    let remove = kit::button(cx, "ai.remove.go", label, Kind::Danger, go);
    let dialog = Dialog {
        title,
        words: Some(words),
        body: failed
            .map(|w| notice(cx, Tone::Danger, said(w), None))
            .into_iter()
            .collect(),
        foot: vec![
            kit::button(cx, "ai.remove.cancel", "Cancel", Kind::Secondary, close).into(),
            remove.busy(busy).disabled(!live(s)).into(),
        ],
        width: 420.0,
    };
    kit::dialog(cx, "ai.remove", dialog, close)
}
