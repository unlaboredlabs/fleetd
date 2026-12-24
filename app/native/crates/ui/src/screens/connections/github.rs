//! GitHub: the workspace's App on its card in Settings › Connections, and the person's own account on Settings › Account.

use link::calls::connections::{
    Account, Act as Doing, Ask, GitHub, GitHubApp, GitHubTest, Installation, What,
};
use link::model::Trouble;
use rune::{Cx, El, col, el, row, text};

use super::dialogs::{self, Dialog, Over};
use super::hosts::{outside, outside_words, quiet, ticked};
use super::{begin, busy, doing, guide, mine, model, rows};
use crate::State as App;
use crate::kit::{self, Kind, field::field};
use crate::screens::settings::parts::{self, Row, Tone, card, live, note, setting};
use crate::screens::settings::{self, Page, admin, cloud};
use crate::theme::{self, Theme};

const APP: &str = "connections.github";

/// "acme: all 31 repositories", "acme: acme/web and acme/api", "acme: 12 chosen repositories".
fn reach(it: &Installation) -> String {
    let n = it.count;
    let word = if n == 1 { "repository" } else { "repositories" };
    let what = if it.all {
        format!("all {n} {word}")
    } else if !it.repos.is_empty() && it.repos.len() == n as usize {
        model::listed(&it.repos)
    } else {
        format!("{n} chosen {word}")
    };
    format!("{}: {what}", it.account)
}

/// An organization's login, as in github.com/acme.
fn is_login(name: &str) -> bool {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '-';
    name.len() <= 39 && !name.starts_with('-') && !name.is_empty() && name.chars().all(word)
}

/// The team wants the person's own GitHub first, whatever the last read said.
fn first(why: &Trouble) -> bool {
    matches!(why.code.as_str(), "409" | "connect_first" | "github_connect_first")
}

fn plain(t: &Theme, words: &str) -> El {
    text(words).font(theme::sm()).color(t.text).wrap().max_w_full()
}

fn below(row: Row, all: impl IntoIterator<Item = El>) -> Row {
    all.into_iter().fold(row, |row, el| row.below(el))
}

fn buttons(all: Vec<El>) -> El {
    row().gap(8.0).flex_wrap().children(all)
}

fn installs(t: &Theme, app: &GitHubApp) -> El {
    if app.installations.is_empty() {
        return plain(t, "Not installed yet: install it on the repositories fleetd works on, then Test.");
    }
    let one = |it: &Installation| plain(t, &reach(it)).role("listitem");
    let out = col().w_full().gap(4.0).role("list").label("Installed on");
    out.children(app.installations.iter().map(one))
}

fn last_test(cx: &Cx<App>, test: &GitHubTest) -> El {
    let t = theme::of(cx);
    let (at, said) = (model::ago(test.at.0, cx.unix_ms()), test.said.trim());
    if test.ok {
        return ticked(t, &format!("{said} Checked {at}."), Tone::Success);
    }
    let words = format!("Failed {at}: {said}");
    kit::said(t, &words, theme::sm(), t.warning).role("alert")
}

fn cancel(cx: &Cx<App>, key: &str) -> El {
    let press = |s: &mut App| {
        mine(s).hosted.stopped = true;
        s.send(Ask::StopGitHub.into());
    };
    parts::words_button(cx, key, "Cancel", Tone::Quiet, true, press)
}

/// Off to GitHub in the browser.
fn set_out(s: &mut App, act: Doing, ask: Ask) {
    let me = &mut mine(s).hosted;
    me.stopped = false;
    me.left = None;
    me.account_kept = false;
    mine(s).doing.remove(&Doing::GitHubPage);
    begin(s, act, ask);
}

/// How the last trip ended short. Its own Cancel needs no telling.
fn ending<'a>(s: &'a App, act: &Doing) -> Option<&'a Trouble> {
    let why = doing(s, act).flatten()?;
    let own = s.screens.connections.hosted.stopped && why.code == "cancelled";
    (!own).then_some(why)
}

fn told(t: &Theme, why: &Trouble) -> El {
    match why.code.as_str() {
        "approval" => plain(t, &parts::said(why)).role("status"),
        _ => rows::problem(t, &parts::said(why)),
    }
}

/// Said once after a removal, with the page of GitHub that finishes it.
fn removed(s: &App, cx: &Cx<App>, words: &str, button: &str, more: &str) -> Option<El> {
    let url = s.screens.connections.hosted.left.as_ref()?;
    let go = outside_words(cx, "connections.github.finish", button.into(), format!("{url}{more}"));
    let out = row().gap(8.0).flex_wrap().items_center().role("status");
    Some(out.child(plain(theme::of(cx), words)).child(go))
}

fn remove(cx: &Cx<App>, label: &str) -> El {
    let press = |s: &mut App| dialogs::over(s, Over::GitHubOff);
    parts::words_button(cx, "connections.github.off", label, Tone::Quiet, true, press)
}

/// The workspace's GitHub, for its admins.
pub fn admin_card(s: &App, cx: &Cx<App>) -> El {
    let me = &s.screens.connections;
    let out = card(cx, "GitHub").reveal("admin.github");
    let old = |why: &Trouble| why.code == "not_found";
    if me.github.last.is_none() && me.github.trouble.as_ref().is_some_and(old) {
        let words = "This workspace is too old for a GitHub App. Update fleetd on the workspace first.";
        return out.child(note(cx, words)).into();
    }
    let again = |s: &mut App| s.send(Ask::Show(What::GitHub).into());
    let body = me.github.view(s, cx, "GitHub", again, |it| {
        vec![match (&it.app, cloud(s)) {
            (None, true) => note(cx, "GitHub isn't set up on this service."),
            (Some(app), true) => on_cloud(s, cx, app, it.me.as_ref()),
            (app, false) => of_its_own(s, cx, app.as_ref(), it.me.as_ref()),
        }]
    });
    out.children(body).into()
}

/// fleetd's own App on a team of fleetd cloud: where the team installed it, after the person's own GitHub.
fn on_cloud(s: &App, cx: &Cx<App>, app: &GitHubApp, me: Option<&Account>) -> El {
    let t = theme::of(cx);
    let none = app.installations.is_empty();
    let (testing, paging) = (busy(s, &Doing::GitHubTest), busy(s, &Doing::GitHubPage));
    let waiting = busy(s, &Doing::Account);
    let going = testing || paging || waiting;
    let refused = doing(s, &Doing::GitHubPage).flatten();
    let connect = me.is_none_or(|m| m.lapsed == Some(true)) || refused.is_some_and(first);
    let mut out = setting(cx, &app.name);
    if !none {
        let press = |s: &mut App| begin(s, Doing::GitHubTest, Ask::GitHubTest);
        let label = if testing { "Testing…" } else { "Test" };
        let test = kit::button(cx, "connections.github.test", label, Kind::Secondary, press);
        out = out.control(test.disabled(going)).below(installs(t, app));
    } else if !connect {
        out = out.below(plain(t, "Signed in to GitHub. No repositories connected."));
    }
    let mut all = Vec::new();
    if waiting {
        all.push(cancel(cx, "connections.github.cancel"));
    }
    all.push(if connect {
        let label = if waiting { "Waiting for GitHub…" } else { "Connect GitHub" };
        let press = |s: &mut App| set_out(s, Doing::Account, Ask::Account);
        kit::button(cx, APP, label, Kind::Primary, press).disabled(going).into()
    } else {
        let (label, kind) = match none {
            true => ("Choose repositories", Kind::Primary),
            false => ("Install on more repositories", Kind::Secondary),
        };
        let press = |s: &mut App| set_out(s, Doing::GitHubPage, Ask::GitHubPage);
        let button = kit::button(cx, APP, label, kind, press).icon(&crate::icons::EXTERNAL_LINK);
        button.disabled(going).into()
    });
    if !none {
        all.push(remove(cx, "Remove"));
    }
    out = out.below(buttons(all));
    let test = app.test.as_ref().map(|test| last_test(cx, test));
    let wrong = [
        refused,
        ending(s, &Doing::Account),
        doing(s, &Doing::GitHubTest).flatten(),
    ];
    let wrong = wrong.into_iter().flatten().map(|why| told(t, why));
    let gone = removed(s, cx, "Taken off this workspace.", "Uninstall on GitHub", "");
    below(out, test.into_iter().chain(wrong).chain(gone)).into()
}

/// A workspace of the person's own makes its own App: until it is made, installed and signed in to, one button goes
/// there and picks up where it was.
fn of_its_own(s: &App, cx: &Cx<App>, app: Option<&GitHubApp>, me: Option<&Account>) -> El {
    let t = theme::of(cx);
    let hosted = &s.screens.connections.hosted;
    let me = me.filter(|m| m.lapsed != Some(true));
    if let Some((app, me)) = app.filter(|a| !a.installations.is_empty()).zip(me) {
        let out = setting(cx, "GitHub").line(format!("Connected as {}.", me.login)).below(installs(t, app));
        let failed = app.test.as_ref().filter(|t| !t.ok).map(|test| last_test(cx, test));
        let url = format!("{}/installations/new", app.html_url.trim_end_matches('/'));
        let add = outside(cx, "connections.github.add", "Add repositories".into(), Kind::Secondary, url);
        return below(out, failed).below(buttons(vec![add, remove(cx, "Remove")])).into();
    }
    let waiting = busy(s, &Doing::GitHub);
    let ended = ending(s, &Doing::GitHub);
    let typed = hosted.organization.text.trim();
    let under = hosted.under && app.is_none();
    let wrong = under && !typed.is_empty() && !is_login(typed);
    let blocked = under && !is_login(typed);
    let label = match (waiting, ended.is_some()) {
        (true, _) => "Waiting for GitHub…",
        (_, true) => "Try again",
        _ => "Connect GitHub",
    };
    let go = kit::button(cx, APP, label, Kind::Primary, connect).disabled(waiting || blocked);
    let mut out = setting(cx, "GitHub").line(match app {
        None => "Pick the repos fleetd works on, in one trip to GitHub.",
        Some(_) => "Not finished yet: GitHub picks up where you left off.",
    });
    if waiting {
        out = out.control(cancel(cx, "connections.github.cancel"));
    }
    out = out.control(go);
    if under {
        let input = field(cx, "connections.github.organization", "Organization", &hosted.organization, |s: &mut App| {
            &mut mine(s).hosted.organization
        });
        let input = input.mono().placeholder("acme").disabled(waiting).on_submit(|s, _| connect(s));
        let input = input.error(wrong.then_some("An organization's login, as in github.com/acme."));
        out = out.below(col().w_full().max_w(440.0).child(input.build()));
    }
    if app.is_none() && !waiting {
        let label = match under {
            true => "Use my own account instead",
            false => "Use an organization instead",
        };
        let press = |s: &mut App| {
            let me = &mut mine(s).hosted;
            me.under = !me.under;
        };
        out = out.below(kit::button(cx, "connections.github.under", label, Kind::Link, press));
    }
    let gone = removed(s, cx, "Removed from the workspace.", "Delete it on GitHub", "/advanced");
    let over = (app.is_some() && !waiting).then(|| {
        let press = |s: &mut App| dialogs::over(s, Over::GitHubOff);
        El::from(kit::button(cx, "connections.github.off", "Start over", Kind::Link, press)).mt(1.0).mb(1.0)
    });
    below(out, ended.map(|why| told(t, why)).into_iter().chain(gone).chain(over)).into()
}

fn connect(s: &mut App) {
    let hosted = &s.screens.connections.hosted;
    let made = s.screens.connections.github.last.as_ref().is_some_and(|g| g.app.is_some());
    let typed = hosted.organization.text.trim();
    if busy(s, &Doing::GitHub) || (hosted.under && !made && !is_login(typed)) {
        return;
    }
    let organization = (hosted.under && !made).then(|| typed.to_owned());
    let name = guide::app_name(s);
    set_out(s, Doing::GitHub, Ask::GitHub { name, organization });
}

pub fn off(s: &App, cx: &Cx<App>, it: &Dialog) -> El {
    let app = s.screens.connections.github.last.as_ref().and_then(|g| g.app.as_ref());
    if cloud(s) {
        let words = "Agents stop working on its repositories. It stays installed on GitHub until you uninstall it there.";
        let title = "Take GitHub off this workspace?".into();
        return dialogs::ask(cx, it, title, words, "Remove", "Removing…");
    }
    let title = match app {
        Some(app) => format!("Remove {} from the workspace?", app.name),
        None => "Remove GitHub?".into(),
    };
    let words = "The workspace forgets the App and its keys, and goes back to each machine's own GitHub login. GitHub keeps the App until you delete it there.";
    dialogs::ask(cx, it, title, words, "Remove", "Removing…")
}

// The person's own

/// The person's own GitHub, in the card "Connected" of Settings › Account.
pub fn account_row(s: &App, cx: &Cx<App>) -> Option<El> {
    let me = &s.screens.connections;
    let row = setting(cx, "GitHub").reveal("github.account");
    let t = theme::of(cx);
    let color = me.github.last.as_ref().and_then(|it| it.me.as_ref()).map(|me| match me.lapsed {
        Some(true) => t.warning,
        _ => t.quiet,
    });
    let Some(it) = &me.github.last else {
        return Some(marked(t, color, match &me.github.trouble {
            _ if !live(s) => row.line("Not connected. Connect to a workspace to connect your GitHub."),
            Some(why) => {
                let again = |s: &mut App| s.send(Ask::Show(What::GitHub).into());
                let again = kit::button(cx, "github.account.again", "Try again", Kind::Secondary, again);
                row.says(Tone::Danger, parts::said(why)).control(again)
            }
            None => row.line("Loading…"),
        }));
    };
    Some(marked(t, color, account(s, cx, row, it)))
}

fn account(s: &App, cx: &Cx<App>, row: Row, it: &GitHub) -> Row {
    let t = theme::of(cx);
    let Some(app) = &it.app else {
        if cloud(s) {
            return row.line("GitHub isn't set up on this service.");
        }
        if !admin(s) {
            let words = "This workspace has no GitHub App yet. An admin creates it in Settings › Connections.";
            return row.line(words);
        }
        let press = |s: &mut App, tx: &mut rune::Tx| {
            settings::show_at(s, Page::Hosts, "admin.github", tx);
        };
        let go = kit::button(cx, "github.account.app", "Open Connections", Kind::Secondary, press);
        return row.line("This workspace has no GitHub App yet.").control(go);
    };
    let row = row.hint(format!(
        "The pull requests agents open for the orders you start open as this account. You sign in through the workspace's GitHub App, {}. The workspace keeps your access token, renews it and never shows it. GitHub ends the connection if you revoke it there or don't use it for six months.",
        app.name
    ));
    let waiting = busy(s, &Doing::Account);
    let lapsed = it.me.as_ref().is_some_and(|m| m.lapsed == Some(true));
    let row = match &it.me {
        Some(me) if lapsed => row.says(
            Tone::Warning,
            format!("GitHub no longer accepts your connection as {}. Connect again to open pull requests.", me.login),
        ),
        Some(me) => {
            let since = crate::words::date(me.since.0, cx.unix_ms());
            row.line(format!("{} · since {since}", me.login))
        }
        None => row.line("Not connected: agents that would open a pull request for you can't start."),
    };
    let row = if waiting {
        let go = kit::button(cx, "github.account.go", "Waiting for GitHub…", Kind::Primary, |_: &mut App| {});
        row.control(cancel(cx, "github.account.cancel")).control(go.disabled(true))
    } else if it.me.is_none() || lapsed {
        let label = if lapsed { "Connect again" } else { "Connect GitHub" };
        let press = |s: &mut App| set_out(s, Doing::Account, Ask::Account);
        row.control(kit::button(cx, "github.account.go", label, Kind::Primary, press))
    } else {
        row
    };
    let row = if it.me.is_some() && !waiting {
        row.control(parts::more_button(cx, "github.account.more", "GitHub", |_| {
            let off = |s: &mut App, _: &mut rune::Tx| dialogs::over(s, Over::AccountOff);
            vec![kit::item("Disconnect", off).danger().into()]
        }))
    } else {
        row
    };
    let kept = s.screens.connections.hosted.account_kept && it.me.is_none();
    let kept = kept.then(|| {
        let words = "The workspace forgot your account, but GitHub didn't confirm that fleetd's access ended. Check it under Applications in GitHub's settings.";
        quiet(t, words).role("status")
    });
    below(row, ending(s, &Doing::Account).map(|why| told(t, why)).into_iter().chain(kept))
}

/// A dot before the row's title says how it stands: colour only where someone has to act, a ring while it isn't there.
fn marked(t: &Theme, color: Option<rune::Color>, row: Row) -> El {
    let dot = el().size(8.0, 8.0).radius(4.0).absolute(0.0, 0.0);
    let dot = match color {
        Some(color) => dot.fill(color),
        None => dot.border(1.5, t.faint),
    };
    // In the middle of the title's line, which stands in the middle of a row without a second one.
    el().w_full().pl(20.0).child(El::from(row)).child(dot.mt(12.0))
}

pub fn account_off(cx: &Cx<App>, it: &Dialog) -> El {
    let words = "The workspace cancels its access at GitHub and forgets it. Until you connect again, your orders' agents can't use GitHub, and agents that change code can't start.";
    dialogs::ask(cx, it, "Disconnect your GitHub?".into(), words, "Disconnect", "Disconnecting…")
}
