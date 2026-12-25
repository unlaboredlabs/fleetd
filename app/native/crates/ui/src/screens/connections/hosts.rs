//! GitHub, GitCafe and Origin: a card each on the page Connections of Settings. GitCafe and Origin have a page of their
//! own behind it: the guide that sets the workspace's app up there, what it reaches, the rules that hold its pull
//! requests, and giving it up.

use std::collections::{BTreeMap, BTreeSet};

use link::calls::connections::{
    Act as Doing, Ask, Guide, HostApp, HostGuide, HostIs, HostTest, Left, Repos, Rules, What,
};
use link::model::{BotId, Conn, Trouble};
use rune::{Cx, El, TextEdit, Tx, col, row, text};

use super::dialogs::{self, Dialog, Over};
use super::{View, begin, busy, doing, github, guide, mine, model, open, rows, sheet};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, Kind};
use crate::screens::settings::parts::{
    self, Card, Kept, Leaf, Tone, card, entry, leaf, notice, setting,
};
use crate::screens::settings::{self, Page, cloud};
use crate::theme::{self, Theme, Weight};

/// A page says this many of its repos; how many more there are, in a word.
const SHOWN: usize = 8;

/// What is typed on a host's page and on GitHub's card. It goes with the page.
pub struct Typed {
    pub app: TextEdit,
    pub key_id: TextEdit,
    pub slug: TextEdit,
    pub key: TextEdit,
    pub installation: TextEdit,
    pub organization: TextEdit,
}

impl Default for Typed {
    fn default() -> Self {
        Typed {
            app: TextEdit::new(""),
            key_id: TextEdit::new(""),
            slug: TextEdit::new(""),
            key: TextEdit::new("").secure(),
            installation: TextEdit::new(""),
            organization: TextEdit::new(""),
        }
    }
}

/// How a disconnect ended, or what still holds it.
pub struct Ended {
    pub said: String,
    pub look: Option<String>,
}

#[derive(Default)]
pub struct State {
    /// The page of Settings is open.
    pub on: bool,
    pub guide: Kept<Guide>,
    /// What the guide was asked for last: something else in it asks again.
    asked_guide: Option<HostGuide>,
    pub repos: BTreeMap<String, Kept<Repos>>,
    pub rules: BTreeMap<String, Kept<Rules>>,
    /// The repos of each bot, by their keys.
    pub bots: Option<Vec<(BotId, Vec<String>)>>,
    /// The repo of each open pull request, by its bot.
    pub waiting: BTreeMap<BotId, Vec<String>>,
    asked_repos: BTreeSet<String>,
    asked_rules: BTreeSet<String>,
    asked_waiting: BTreeSet<BotId>,
    pub ended: BTreeMap<String, Ended>,
    /// What the last answer to a disconnect said, with the workspace's own line it went with.
    held: BTreeMap<String, (String, String)>,
    /// The guide stands on the open page, though the host is connected or gone.
    pub guiding: bool,
    /// Another app or key for a host whose app is saved already.
    pub again: bool,
    pub typed: Typed,
    /// GitHub: the App goes under an organization.
    pub under: bool,
    pub organization: TextEdit,
    /// Its own Cancel ended the trip: nothing more to say of it.
    pub stopped: bool,
    /// The page of GitHub that finishes a removal.
    pub left: Option<String>,
    /// The workspace let the person's account go, but GitHub kept fleetd's access.
    pub account_kept: bool,
}

/// GitCafe and Origin, in the order they stand.
const HOSTS: [(&str, &str, &str); 2] = [
    ("gitcafe", "GitCafe", "admin.gitcafe"),
    ("origin", "Origin", "admin.origin"),
];

pub fn name_of(host: &str) -> &str {
    HOSTS.iter().find(|h| h.0 == host).map_or(host, |h| h.1)
}

fn reveal(host: &str) -> &'static str {
    HOSTS.iter().find(|h| h.0 == host).map_or("admin.gitcafe", |h| h.2)
}

/// Origin's install link works only with the address it comes back to; GitCafe's page shows the id without one.
pub fn needs_return(host: &str) -> bool {
    host == "origin"
}

fn count(n: usize, one: &str) -> String {
    format!("{n} {one}{}", if n == 1 { "" } else { "s" })
}

/// The host of a repo's key.
fn host_of(repo: &str) -> &'static str {
    match repo.split_once('/').map(|(host, _)| host) {
        Some("git.cafe") => "gitcafe",
        Some("origin.cursor.com") => "origin",
        _ => "github",
    }
}

/// `acme/shop` of `git.cafe/acme/shop`.
fn path_of(repo: &str) -> &str {
    repo.split_once('/').map_or(repo, |(_, path)| path)
}

fn is_path(path: &str) -> bool {
    let Some((owner, name)) = path.split_once('/') else { return false };
    let word = |c: char| c.is_ascii_alphanumeric() || c == '-';
    let owned = owner.len() <= 39 && owner.starts_with(|c: char| c.is_ascii_alphanumeric());
    let named = (1..=100).contains(&name.len()) && !matches!(name, "." | "..");
    owned && owner.chars().all(word) && named && name.chars().all(|c| word(c) || "._".contains(c))
}

/// These repos' own of a host, each once, by name.
fn on_host<'a>(host: &str, repos: impl IntoIterator<Item = &'a String>) -> Vec<String> {
    let mine = |r: &&String| host_of(r) == host && is_path(path_of(r));
    let all: BTreeSet<&String> = repos.into_iter().filter(mine).collect();
    all.into_iter().cloned().collect()
}

/// What the workspace said a host answered, with what to do where that is only to try again.
pub fn with_next(host: &str, words: &str) -> String {
    let name = name_of(host);
    if words.starts_with(&format!("{name} can't be reached")) {
        let next = "Check that the workspace's machine is online, then try again.";
        return format!("{} What you saved is kept. {next}", model::sentence(words));
    }
    if words.starts_with(&format!("{name} didn't answer")) {
        return format!("{} What you saved is kept: try again in a few minutes.", model::sentence(words));
    }
    words.into()
}

fn uninstall_first(name: &str) -> String {
    format!("Uninstall fleetd on {name} to finish.")
}

/// A host's state in a line, and why it needs someone. `repos`: what the app reaches, once that was read.
pub fn state_line(app: &HostApp, repos: Option<&Repos>) -> (String, Option<String>) {
    let name = name_of(&app.host);
    let failed = app.test.as_ref().filter(|t| !t.ok).map(|t| t.said.clone());
    match app.state {
        HostIs::Disconnecting => {
            let said = app.leaving.as_ref().map(|l| l.said.clone());
            let said = said.unwrap_or_else(|| uninstall_first(name));
            (format!("Disconnecting. {said}"), Some(said))
        }
        // A state only a newer workspace knows. It isn't known to be broken, so it doesn't look it.
        HostIs::Other(_) => (format!("Added on {name}"), None),
        HostIs::Setup => {
            let line = failed.unwrap_or_else(|| format!("Not finished: install the app on {name}."));
            (line.clone(), Some(line))
        }
        HostIs::Connected => {
            let to = format!("Connected to {}", app.account.as_deref().unwrap_or(name));
            if let Some(why) = failed.or_else(|| repos.and_then(|r| r.problem.clone())) {
                return (format!("{to}. {}", model::sentence(&why)), Some(why));
            }
            if !app.missing.is_empty() {
                let lacks = count(app.missing.len(), "permission");
                let needs = format!("{name} didn't give fleetd {lacks} it needs.");
                return (format!("{to}. {needs}"), Some(needs));
            }
            let line = match repos {
                Some(all) => format!("{to} · {}", count(all.repos.len(), "repo")),
                None => format!("{to}."),
            };
            (line, None)
        }
    }
}

/// Why a host needs someone, for its line in the list.
pub fn needs(app: &HostApp) -> Option<String> {
    state_line(app, None).1
}

/// A branch's advice without its rules that hold fleetd's pull requests, which are said one by one.
fn advice(rules: &Rules) -> Option<String> {
    let said = rules.said.as_ref().filter(|_| rules.open)?;
    let left = rules.blocking.iter().fold(said.clone(), |all, rule| all.replacen(&rule.said, "", 1));
    let left = left.split_whitespace().collect::<Vec<_>>().join(" ");
    (!left.is_empty()).then_some(left)
}

fn app<'a>(s: &'a App, host: &str) -> Option<&'a HostApp> {
    s.screens.connections.hosts.last.as_ref()?.iter().find(|a| a.host == host)
}

/// The host whose page is open.
fn shown(s: &App) -> Option<&str> {
    match &s.screens.connections.nav.view {
        View::Host(host) if s.screens.connections.hosted.on => Some(host),
        _ => None,
    }
}

// What it needs

/// Its page opens.
pub fn enter(s: &mut App, host: &str) {
    let guiding = app(s, host).is_none_or(|a| a.state != HostIs::Connected);
    let kept = app(s, host).map(|a| (a.app.clone(), a.key.clone(), a.slug.clone()));
    let me = &mut mine(s).hosted;
    me.typed = Typed::default();
    me.guide = Kept::default();
    me.asked_guide = None;
    me.guiding = guiding;
    me.again = false;
    if let Some((app, key_id, slug)) = kept {
        me.typed.app = TextEdit::new(&app);
        me.typed.key_id = TextEdit::new(key_id.unwrap_or_default());
        me.typed.slug = TextEdit::new(slug.unwrap_or_default());
    }
    for act in [Doing::HostKey, Doing::HostInstalled, Doing::HostTest, Doing::HostOff] {
        let act = act(host.to_owned());
        mine(s).doing.retain(|at, why| *at != act || why.is_none());
    }
}

/// The card of a host in Settings, from the sheet.
pub fn open_card(s: &mut App, host: &str, tx: &mut Tx) {
    super::close(s);
    settings::show_at(s, Page::Hosts, reveal(host), tx);
}

/// The window has the person again, maybe from the host's own page: what may have changed there is read again.
pub(super) fn again(s: &mut App) {
    let me = &mut mine(s).hosted;
    me.asked_repos.clear();
    me.asked_rules.clear();
    s.send(Ask::Show(What::Hosts).into());
    s.send(Ask::Show(What::GitHub).into());
}

/// Asks for what the page on show needs and doesn't know yet. It runs before each frame.
pub fn fill(s: &mut App) {
    if !s.screens.connections.hosted.on {
        if mine(s).hosted.asked_guide.is_some() || !s.screens.connections.hosted.asked_repos.is_empty() {
            mine(s).hosted.leave();
        }
        return;
    }
    if shown(s).is_none() && !s.screens.connections.hosted.typed.key.text.is_empty() {
        mine(s).hosted.typed = Typed::default();
    }
    if !matches!(s.conn, Conn::Live { .. }) {
        return;
    }
    let mut asks = Vec::new();
    let own = !cloud(s);
    let apps = s.screens.connections.hosts.last.clone().unwrap_or_default();
    let connected = |a: &&HostApp| a.state == HostIs::Connected;
    let open = shown(s).map(str::to_owned);
    if own {
        for app in apps.iter().filter(connected) {
            if mine(s).hosted.asked_repos.insert(app.host.clone()) {
                asks.push(Ask::HostRepos(app.host.clone()));
            }
        }
    }
    if let Some(host) = &open {
        let is = apps.iter().find(|a| a.host == *host).map(|a| a.state.clone());
        let me = &s.screens.connections;
        let live = is == Some(HostIs::Connected);
        if own && live && !me.hosted.guiding {
            let bots = me.hosted.bots.iter().flatten().flat_map(|(_, repos)| repos);
            for repo in on_host(host, bots) {
                if mine(s).hosted.asked_rules.insert(repo.clone()) {
                    asks.push(Ask::HostRules(repo));
                }
            }
        }
        if own && is != Some(HostIs::Disconnecting) && (!live || s.screens.connections.hosted.guiding) {
            let wants = guide::input(s, host);
            if wants.is_some() && wants != s.screens.connections.hosted.asked_guide {
                asks.extend(wants.clone().map(Ask::HostGuide));
                mine(s).hosted.asked_guide = wants;
            }
        }
    }
    if let Some(Dialog { over: Over::HostOff(host), .. }) = &s.screens.connections.dialog {
        let stops: Vec<BotId> = stops(s, host).into_iter().map(|(id, _)| id).collect();
        for bot in stops {
            if mine(s).hosted.asked_waiting.insert(bot.clone()) {
                asks.push(Ask::Open(bot));
            }
        }
    }
    for ask in asks {
        s.send(ask.into());
    }
}

impl State {
    /// The page is left: what was typed goes, and what was read is read again the next time.
    fn leave(&mut self) {
        let on = self.on;
        let keep = std::mem::take(self);
        self.on = on;
        self.repos = keep.repos;
        self.rules = keep.rules;
        self.bots = keep.bots;
    }

    /// "Try again": the next frame asks for it.
    pub fn guide_again(&mut self) {
        self.asked_guide = None;
        self.guide.trouble = None;
    }

    pub fn heard_guide(&mut self, got: Result<Guide, Trouble>) {
        // An answer for a page that was left is nobody's.
        let wanted = self.asked_guide.as_ref().map(|g| g.host.as_str());
        if got.as_ref().is_ok_and(|g| Some(g.host.as_str()) != wanted) {
            return;
        }
        if let Ok(guide) = &got {
            guide::prefill(&mut self.typed, guide);
        }
        self.guide.heard(got);
    }

    pub fn heard_left(&mut self, host: String, left: Left) {
        if left.done {
            self.held.remove(&host);
            let said = left.said;
            self.ended.insert(host, Ended { said, look: left.uninstall });
        } else if let Some(line) = left.line {
            self.held.insert(host, (line, left.said));
        }
    }

    /// The workspace's apps, before and now: one it forgot by itself has nothing left to say so.
    pub fn heard_apps(&mut self, was: &[HostApp], now: &[HostApp]) {
        let has = |all: &[HostApp], host: &str| all.iter().any(|a| a.host == host);
        for old in was {
            let left = old.state == HostIs::Disconnecting && !has(now, &old.host);
            if left && !self.ended.contains_key(&old.host) {
                let name = name_of(&old.host);
                let said = format!("This workspace has forgotten its {name} app and its key.");
                self.ended.insert(old.host.clone(), Ended { said, look: None });
            }
        }
        // Another app is set up: how the last one went is over.
        self.ended.retain(|host, _| has(was, host) || !has(now, host));
    }
}

/// Whether this host's page is the one open: what is typed is of that one.
pub fn on_page(me: &super::State, host: &str) -> bool {
    matches!(&me.nav.view, View::Host(on) if on == host)
}

pub fn did(me: &mut super::State, act: &Doing) {
    let its = matches!(act, Doing::HostKey(host) | Doing::HostInstalled(host) if on_page(me, host));
    let hosted = &mut me.hosted;
    match act {
        Doing::HostKey(host) => {
            if its {
                hosted.again = false;
                hosted.typed.key = TextEdit::new("").secure();
            }
            hosted.ended.remove(host);
        }
        Doing::HostInstalled(host) => {
            if its {
                hosted.typed.installation = TextEdit::new("");
            }
            hosted.asked_repos.remove(host);
            hosted.asked_rules.clear();
        }
        Doing::HostTest(host) => {
            hosted.asked_repos.remove(host);
            hosted.asked_rules.clear();
        }
        Doing::GitHub => {
            hosted.under = false;
            hosted.organization = TextEdit::new("");
        }
        _ => {}
    }
}

/// The bots a disconnect stops, with their repos there.
fn stops(s: &App, host: &str) -> Vec<(BotId, Vec<String>)> {
    let all = s.screens.connections.hosted.bots.iter().flatten();
    let there = all.map(|(id, repos)| (id.clone(), on_host(host, repos)));
    let known = |id: &BotId| s.bots.iter().any(|b| b.id == *id);
    there.filter(|(id, repos)| !repos.is_empty() && known(id)).collect()
}

// Drawn

/// GitHub, GitCafe and Origin, then everything else the workspace is connected to.
pub fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    if let Some(host) = shown(s) {
        let from = s.screens.connections.nav.from_list.clone();
        let out = leaf().title(name_of(host)).back("Connections", from, super::back);
        return out.child(col().w_full().gap(22.0).children(host_page(s, cx, host)));
    }
    if let Some(open) = sheet::inline_page(s, cx) {
        return open;
    }
    let mut out = vec![github::admin_card(s, cx)];
    out.extend(cards(s, cx));
    let hosts = col().w_full().gap(22.0).children(out);
    leaf().child(hosts).children(sheet::inline(s, cx))
}

fn cards(s: &App, cx: &Cx<App>) -> Vec<El> {
    let hosts = &s.screens.connections.hosts;
    let Some(apps) = &hosts.last else {
        let served = s.screens.settings.about().serves("host_app_get");
        let trouble = hosts.trouble.as_ref().filter(|_| parts::live(s));
        // An older workspace has no such apps.
        if !served || trouble.is_some_and(|why| why.code == "not_found") {
            return Vec::new();
        }
        let again = |s: &mut App| s.send(Ask::Show(What::Hosts).into());
        let unread = |out: Card, what: &str| -> El {
            let body = hosts.view(s, cx, what, again, |_| Vec::new());
            out.children(body).into()
        };
        if trouble.is_some() {
            let both = "GitCafe and Origin";
            return vec![unread(card(cx, both), both)];
        }
        // Their places are there while the answer is on its way: the search may have led here.
        let place = |(host, name, _): &(&str, &str, _)| unread(card(cx, *name).reveal(reveal(host)), name);
        return if cloud(s) { Vec::new() } else { HOSTS.iter().map(place).collect() };
    };
    if cloud(s) {
        return apps.iter().map(|app| host_card(s, cx, &app.host, Some(app))).collect();
    }
    let of = |host: &str| apps.iter().find(|a| a.host == host);
    HOSTS.iter().map(|(host, ..)| host_card(s, cx, host, of(host))).collect()
}

fn host_card(s: &App, cx: &Cx<App>, host: &str, app: Option<&HostApp>) -> El {
    let name = name_of(host);
    let out = card(cx, name).reveal(reveal(host));
    let of = host.to_owned();
    let key = format!("connections.host.{host}");
    // On fleetd cloud fleetd's own app is there: the person only picks the repos.
    let offered = cloud(s) && app.is_some_and(|a| a.state == HostIs::Setup);
    if offered {
        let act = Doing::HostPage(of.clone());
        let going = busy(s, &act);
        let row = setting(cx, name);
        let row = match doing(s, &act).flatten() {
            Some(why) => row.says(Tone::Danger, parts::said(why)),
            None => row.line(format!("Choose which {name} repos your bots can use.")),
        };
        let label = if going { "Connecting…".into() } else { format!("Connect {name}") };
        let press = move |s: &mut App| begin(s, act.clone(), Ask::HostPage(of.clone()));
        let button = kit::button(cx, key, label, Kind::Primary, press).disabled(going);
        return out.child(row.control(button)).into();
    }
    let from = key.clone();
    let press = move |s: &mut App, tx: &mut Tx| open(s, View::Host(of.clone()), &from, tx);
    let Some(app) = app else {
        let row = setting(cx, name).line(format!("Let your bots work on repos hosted on {name}."));
        let button = kit::button(cx, key, format!("Connect {name}"), Kind::Primary, press);
        return out.child(row.control(button)).into();
    };
    let repos = s.screens.connections.hosted.repos.get(host).and_then(|r| r.last.as_ref());
    let (line, needs) = state_line(app, repos.filter(|_| !cloud(s)));
    let row = entry(cx, key, name).line(line).opens(press);
    let row = match needs {
        Some(why) => row.needs(why),
        None => row,
    };
    out.child(parts::list(name, [row.into()])).into()
}

/// A tick before good news; `Quiet` is what is simply done, in the text's own colour.
pub fn ticked(t: &Theme, words: &str, tone: Tone) -> El {
    let color = if tone == Tone::Quiet { t.text } else { rows::ink(t, tone) };
    let mark = icon(&icons::CHECK, 14.0, color).mt(2.0).shrink_by(0.0);
    let words = kit::said(t, words, theme::sm(), color).min_w(0.0).shrink();
    row().max_w_full().gap(4.0).items_start().role("status").child(mark).child(words)
}

pub fn quiet(t: &Theme, words: &str) -> El {
    kit::said(t, words, theme::sm(), t.quiet)
}

/// What the last Test said, or the workspace's own later look, and when it was.
pub fn test_line(cx: &Cx<App>, host: &str, test: &HostTest, missing: bool, early: bool) -> El {
    let t = theme::of(cx);
    let said = with_next(host, test.said.trim());
    let at = model::ago(test.at.0, cx.unix_ms());
    let tone = |tone: Tone| rows::ink(t, tone);
    if test.ok {
        let words = format!("{said} Checked {at}.");
        return match missing {
            true => kit::said(t, &words, theme::sm(), tone(Tone::Warning)).role("status"),
            false => ticked(t, &words, Tone::Success),
        };
    }
    // Before the install a test can't pass: what it says is what is still to do.
    let (words, tint, role) = match early {
        true => (said, Tone::Warning, "status"),
        false => (format!("Failed {at}: {said}"), Tone::Danger, "alert"),
    };
    kit::said(t, &words, theme::sm(), tone(tint)).role(role)
}

/// Why an act of this host didn't happen.
pub fn problem(s: &App, cx: &Cx<App>, host: &str, act: &Doing) -> Option<El> {
    let why = doing(s, act).flatten()?;
    let words = with_next(host, &guide::in_form_words(&parts::said(why)));
    Some(rows::problem(theme::of(cx), &words))
}

/// A page in the browser.
pub fn outside(cx: &Cx<App>, key: &str, label: String, kind: Kind, url: String) -> El {
    let go = move |tx: &mut Tx| {
        let _ = tx.open_url(&url);
    };
    kit::button(cx, key, label, kind, go).icon(&icons::EXTERNAL_LINK).into()
}

/// The same as only its words.
pub fn outside_words(cx: &Cx<App>, key: &str, label: String, url: String) -> El {
    let t = theme::of(cx);
    let go = move |tx: &mut Tx| {
        let _ = tx.open_url(&url);
    };
    let words = text(label.clone()).font(theme::md().medium()).color(t.text);
    let out = row().center().h(28.0).px(10.0).gap(8.0).radius(crate::theme::radius::SM);
    let out = out.key(key.to_owned()).role("link").label(label).focusable(true).hover(t.hover);
    out.child(icon(&icons::EXTERNAL_LINK, 14.0, t.text)).child(words).on_press(go)
}

fn host_page(s: &App, cx: &Cx<App>, host: &str) -> Vec<El> {
    let me = &s.screens.connections;
    let name = name_of(host);
    let app = app(s, host);
    if let Some(app) = app.filter(|a| a.state == HostIs::Disconnecting) {
        return vec![leaving(s, cx, app)];
    }
    let mut out = Vec::new();
    let live = app.filter(|a| a.state == HostIs::Connected);
    if let Some(end) = me.hosted.ended.get(host).filter(|_| app.is_none()) {
        let row = setting(cx, name).line(&end.said);
        let look = end.look.clone().map(|url| {
            outside(cx, "connections.host.look", format!("Look on {name}"), Kind::Secondary, url)
        });
        let row = look.into_iter().fold(row, |row, el| row.control(el));
        out.push(card(cx, "Disconnected").child(row).into());
    }
    let guiding = !cloud(s) && me.hosted.guiding;
    if guiding || live.is_none() {
        let done = live.map(|_| {
            let press = |s: &mut App| mine(s).hosted.guiding = false;
            kit::button(cx, "connections.host.done", "Done", Kind::Secondary, press)
        });
        let setup = card(cx, "Setup").children(guide::draw(s, cx, host, app));
        out.push(match done {
            Some(done) => setup.aside(done).into(),
            None => setup.into(),
        });
    } else if let Some(app) = live {
        out.push(connection(s, cx, app));
        if !cloud(s) {
            out.extend(branch_rules(s, cx, host));
        }
    }
    let know = card(cx, "What to know");
    let merging = format!("{name} has no way to test PRs together, so they merge one by one. People can still merge on {name}'s own page, past fleetd's reviews and checks, unless its rules stop them.");
    let pulls = "Opened as fleetd's app, with the person who asked named in the text.";
    let know = know.child(setting(cx, "Merging").line(merging));
    let know = know.child(setting(cx, "Pull requests").line(pulls));
    out.push(know.child(setting(cx, "Issues as orders").line("GitHub only for now.")).into());
    out.extend(app.map(|app| access(s, cx, app, live.is_some())));
    out
}

/// Connected: open the guide again, or give it up. Not finished: start over.
fn access(s: &App, cx: &Cx<App>, app: &HostApp, live: bool) -> El {
    let name = name_of(&app.host);
    let own = !cloud(s);
    let title = match (live, own) {
        (true, true) => "Setup and access",
        (true, false) => "Access",
        _ => "Start over",
    };
    let mut out = card(cx, title);
    if live && own && !s.screens.connections.hosted.guiding {
        let press = |s: &mut App| mine(s).hosted.guiding = true;
        let open = kit::button(cx, "connections.host.guide", "Open", Kind::Secondary, press);
        out = out.child(setting(cx, "Setup guide").control(open));
    }
    let (words, verb) = match live {
        true => (format!("Disconnect {name}"), "Disconnect"),
        false => ("Forget this app and its key".into(), "Forget"),
    };
    let host = app.host.clone();
    let ask = move |s: &mut App| {
        // How many wait may have changed since the last look.
        mine(s).hosted.asked_waiting.clear();
        dialogs::over(s, Over::HostOff(host.clone()));
    };
    let off = parts::words_button(cx, "connections.host.off", verb, Tone::Danger, true, ask);
    out.child(setting(cx, words).control(off)).into()
}

fn leaving(s: &App, cx: &Cx<App>, app: &HostApp) -> El {
    let t = theme::of(cx);
    let (host, name) = (&app.host, name_of(&app.host));
    let line = app.leaving.as_ref().map_or_else(|| uninstall_first(name), |l| l.said.clone());
    let held = s.screens.connections.hosted.held.get(host);
    let said = held.filter(|(of, _)| *of == line).map_or(&line, |(_, said)| said);
    let act = Doing::HostOff(host.clone());
    let going = busy(s, &act);
    let label = if going { "Checking…" } else { "Check again" };
    let (again, of) = (act.clone(), host.clone());
    let press = move |s: &mut App| begin(s, again.clone(), Ask::HostOff(of.clone()));
    let check = kit::button(cx, "connections.host.check", label, Kind::Secondary, press);
    let go = app.uninstall.clone().map(|url| {
        outside(cx, "connections.host.uninstall", format!("Uninstall on {name}"), Kind::Primary, url)
    });
    let foot = row().gap(8.0).flex_wrap().children(go).child(El::from(check.disabled(going)));
    let more = format!("Bots can't use {name} any more. fleetd checks every minute whether the app is gone. If it is and this stays, press Check again.");
    let row = setting(cx, app.account.as_deref().unwrap_or(name))
        .below(notice(cx, Tone::Warning, with_next(host, said), None))
        .below(foot)
        .below(quiet(t, &more));
    let row = problem(s, cx, host, &act).into_iter().fold(row, |row, el| row.below(el));
    card(cx, "Disconnecting").child(row).into()
}

/// The first of them, then how many more there are.
fn some(t: &Theme, label: String, all: &[String], color: rune::Color) -> Option<El> {
    let more = all.len().saturating_sub(SHOWN);
    let line = |words: &String| {
        text(words.as_str()).font(theme::sm().lh(20.0)).color(color).wrap().role("listitem")
    };
    let out = col().w_full().gap(4.0).role("list").label(label);
    let out = out.children(all.iter().take(SHOWN).map(line));
    let more = (more > 0).then(|| quiet(t, &format!("and {more} more")));
    (!all.is_empty()).then(|| out.children(more))
}

fn connection(s: &App, cx: &Cx<App>, app: &HostApp) -> El {
    let t = theme::of(cx);
    let (host, name) = (&app.host, name_of(&app.host));
    let kept = s.screens.connections.hosted.repos.get(host).filter(|_| !cloud(s));
    let repos = kept.and_then(|r| r.last.as_ref());
    let trouble = repos.and_then(|r| r.problem.as_ref());
    let mut out = setting(cx, app.account.as_deref().unwrap_or(name));
    if let Some(all) = repos.filter(|_| trouble.is_none()) {
        out = out.line(match all.repos.len() {
            0 => "No repos yet: give the app repos on its page there.".into(),
            n => format!("fleetd reaches {}", count(n, "repo")),
        });
    }
    out = out.control(test_button(s, cx, host, Kind::Secondary, true));
    if let Some(url) = app.uninstall.clone() {
        out = out.control(outside_words(cx, "connections.host.open", format!("Open {name}"), url));
    }
    if let Some(all) = repos {
        let paths: Vec<String> = all.repos.iter().map(|r| path_of(&r.repo).to_owned()).collect();
        let why = |r: &link::calls::connections::Refused| format!("{}: {}", path_of(&r.repo), r.why);
        let refused: Vec<String> = all.refused.iter().map(why).collect();
        let lists = some(t, format!("Repos on {name}"), &paths, t.text);
        let lists = lists.into_iter().chain(some(t, "Repos that can't be added".into(), &refused, t.quiet));
        out = lists.fold(out, |out, el| out.below(el));
    }
    let failed = app.test.as_ref().is_some_and(|t| !t.ok);
    if let Some(why) = trouble.filter(|_| !failed) {
        out = out.below(notice(cx, Tone::Danger, with_next(host, why), None));
    } else if let Some(why) = kept.and_then(|k| k.trouble.as_ref()).filter(|_| repos.is_none()) {
        out = out.below(quiet(t, &format!("Couldn't read its repos: {}", parts::said(why))));
    }
    if let Some(test) = &app.test {
        out = out.below(test_line(cx, host, test, !app.missing.is_empty(), false));
    }
    let wrong = problem(s, cx, host, &Doing::HostTest(host.clone()));
    let out = wrong.into_iter().fold(out, |out, el| out.below(el));
    card(cx, "Connection").child(out).into()
}

pub fn test_button(s: &App, cx: &Cx<App>, host: &str, kind: Kind, ready: bool) -> El {
    let act = Doing::HostTest(host.to_owned());
    let going = busy(s, &act);
    let host = host.to_owned();
    let press = move |s: &mut App| begin(s, act.clone(), Ask::HostTest(host.clone()));
    let label = if going { "Testing…" } else { "Test" };
    kit::button(cx, "connections.host.test", label, kind, press).disabled(going || !ready).into()
}

/// What the hosts' own rules ask of fleetd's pull requests, for each repo of the bots there.
fn branch_rules(s: &App, cx: &Cx<App>, host: &str) -> Option<El> {
    let t = theme::of(cx);
    let me = &s.screens.connections.hosted;
    let out = card(cx, "Branch rules");
    let bots = me.bots.as_ref()?;
    let repos = on_host(host, bots.iter().flat_map(|(_, repos)| repos));
    if repos.is_empty() {
        return None;
    }
    let one = |repo: &String| -> El {
        let path = path_of(repo);
        let kept = me.rules.get(repo);
        let Some(rules) = kept.and_then(|r| r.last.as_ref()) else {
            let row = setting(cx, path);
            return match kept.and_then(|r| r.trouble.as_ref()) {
                Some(why) => row.says(Tone::Danger, with_next(host, &parts::said(why))),
                None => row.line("Reading its rules…"),
            }
            .into();
        };
        let mut row = setting(cx, format!("{path}, {}", rules.branch));
        let advice = advice(rules);
        if rules.blocking.is_empty() && advice.is_none() {
            row = row.line("Nothing holds fleetd's pull requests.");
        }
        for rule in &rules.blocking {
            row = row.below(notice(cx, Tone::Warning, &rule.said, None));
        }
        let advice = advice.map(|words| quiet(t, &format!("Advice: {words}")));
        advice.into_iter().fold(row, |row, el| row.below(el)).into()
    };
    Some(out.children(repos.iter().map(one)).into())
}

/// The question before a host is given up.
pub fn off(s: &App, cx: &Cx<App>, it: &Dialog, host: &str) -> Option<El> {
    let t = theme::of(cx);
    let name = name_of(host);
    let setup = app(s, host)?.state == HostIs::Setup;
    if setup && !cloud(s) {
        let words = format!("The workspace forgets the app's ids and its key. The app itself stays on {name} until you delete it there.");
        let title = format!("Forget the {name} app?");
        return Some(dialogs::ask(cx, it, title, &words, "Forget", "Forgetting…"));
    }
    let me = &s.screens.connections.hosted;
    let stops = stops(s, host);
    let title = format!("Disconnect {name}?");
    let (verb, now) = ("Disconnect", "Disconnecting…");
    if stops.is_empty() {
        // Nobody knows yet whose repos are there: it can't say that no bot's are.
        let first = if me.bots.is_some() { "No bot works on a repo there. " } else { "" };
        let words = format!("{first}The workspace gives up its access to {name}.");
        return Some(dialogs::ask(cx, it, title, &words, verb, now));
    }
    let one = |(id, repos): &(BotId, Vec<String>)| {
        let title = s.bots.iter().find(|b| b.id == *id).map_or("", |b| b.title.as_str());
        let paths: Vec<&str> = repos.iter().map(|r| path_of(r)).collect();
        let waiting = me.waiting.get(id).map(|all| all.iter().filter(|r| host_of(r) == host).count());
        let waiting = waiting.map(|n| match n {
            0 => " · no open pull requests".into(),
            n => format!(" · {} waiting", count(n, "pull request")),
        });
        let words = format!("{}{}", paths.join(", "), waiting.unwrap_or_default());
        let title = text(title).font(theme::sm().medium()).color(t.text).wrap();
        col().w_full().gap(2.0).role("listitem").child(title).child(quiet(t, &words))
    };
    let list = col().w_full().gap(8.0).role("list").label("What stops");
    let list = list.children(stops.iter().map(one));
    let words = format!("These bots stop working on their repos there at once. Open pull requests stay on {name}, and fleetd no longer reviews or merges them.");
    Some(dialogs::ask_with(cx, it, title, &words, vec![list], verb, now))
}
