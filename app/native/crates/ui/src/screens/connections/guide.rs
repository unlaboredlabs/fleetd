//! The guide that makes the workspace's app on GitCafe or Origin: a key made on the person's own computer, the host's
//! form filled in with what fleetd needs, the ids and the key typed back, the install, a test. What is done says so and
//! folds away.

use link::calls::connections::{
    Act as Doing, Ask, Guide, HostApp, HostGuide, HostIs, HostKey, install,
};
use link::model::Conn;
use link::seal::Secret;
use rune::{Cx, El, TextEdit, Tx, col, row, text, text_input};

use super::hosts::{self, Typed, name_of, needs_return, outside, problem, quiet};
use super::{State, begin, busy, doing, mine, rows};
use crate::State as App;
use crate::icons;
use crate::kit::{self, Kind, field::field};
use crate::screens::settings::parts::{self, Kept, Tone, notice};
use crate::theme::{self, Theme, Weight};

/// The longest name either host takes for an app.
const NAME: usize = 34;

/// The address this app reaches the workspace by.
fn address(s: &App) -> &str {
    match &s.conn {
        Conn::Live { hub, .. } | Conn::Connecting { hub, .. } => hub,
        _ => "",
    }
}

/// What the workspace's app is called on a code host: "fleetd on Acme".
pub fn app_name(s: &App) -> String {
    let named = s.workspaces.iter().find(|w| w.id == s.workspace).map(|w| w.name.trim().to_owned());
    let named = named.filter(|n| !n.is_empty()).or_else(|| {
        let host = install::host_of(address(s))?;
        host.split('.').next().filter(|n| !n.is_empty()).map(str::to_owned)
    });
    let name = format!("fleetd on {}", named.as_deref().unwrap_or("my workspace"));
    name.chars().take(NAME).collect::<String>().trim_end().to_owned()
}

/// An organization's name, as in its address.
fn is_organization(name: &str) -> bool {
    let fine = |c: char| c.is_ascii_alphanumeric() || "._-".contains(c);
    name.len() <= 63 && name.starts_with(|c: char| c.is_ascii_alphanumeric()) && name.chars().all(fine)
}

/// Where the host sends the browser back after the install: as registered with the app, else as it can be now.
fn way_back(s: &App, host: &str) -> Option<String> {
    let me = &s.screens.connections;
    let app = me.hosts.last.as_ref().and_then(|all| all.iter().find(|a| a.host == host));
    let kept = app.and_then(|a| a.redirect.clone());
    kept.or_else(|| install::back(me.sign_ins.last.as_ref()?, address(s)))
}

/// What the guide is asked for; none while the way back isn't known, as its values name it.
pub fn input(s: &App, host: &str) -> Option<HostGuide> {
    let me = &s.screens.connections;
    if me.sign_ins.last.is_none() && me.sign_ins.trouble.is_none() {
        return None;
    }
    let organization = me.hosted.typed.organization.text.trim();
    let organization = (host == "gitcafe" && is_organization(organization)).then(|| organization.to_owned());
    Some(HostGuide {
        host: host.into(),
        name: Some(app_name(s)),
        organization,
        redirect: way_back(s, host),
    })
}

/// The ids to type back once the app is made, with their names on the form.
const IDS: [(&str, &str); 3] = [("appId", "App ID"), ("keyId", "Key ID"), ("slug", "Slug")];

/// What the guide has the person enter on the host is in the form already.
pub fn prefill(typed: &mut Typed, guide: &Guide) {
    for (id, label) in IDS {
        let ends = format!(": {label}");
        let same = guide.values.iter().find(|v| v.label == label || v.label.ends_with(&ends));
        let Some(same) = same.filter(|_| guide.needs.iter().any(|n| n == id)) else { continue };
        let edit = edit_of(typed, id);
        if edit.text.trim().is_empty() {
            *edit = TextEdit::new(&same.value);
        }
    }
}

fn edit_of<'a>(typed: &'a mut Typed, id: &str) -> &'a mut TextEdit {
    match id {
        "keyId" => &mut typed.key_id,
        "slug" => &mut typed.slug,
        _ => &mut typed.app,
    }
}

/// The workspace names an id it refused by its own name for it; the form calls it by its label.
pub fn in_form_words(words: &str) -> String {
    let labels = IDS.iter().chain(&[("installationId", "Installation ID")]);
    for (id, label) in labels {
        if let Some(rest) = words.strip_prefix(id).and_then(|w| w.strip_prefix(": ")) {
            return format!("{label}: {rest}");
        }
    }
    words.into()
}

/// The form of step 3 has all it needs.
fn ready(me: &State, guide: &Guide, blocked: bool) -> bool {
    let typed = &me.hosted.typed;
    let filled = |id: &str| match id {
        "appId" => !typed.app.text.trim().is_empty(),
        "keyId" => !typed.key_id.text.trim().is_empty(),
        "slug" => !typed.slug.text.trim().is_empty(),
        _ => true,
    };
    !blocked && !typed.key.text.trim().is_empty() && guide.needs.iter().all(|id| filled(id))
}

/// The ids and the key as typed. The key goes straight into the call.
fn save(s: &mut App, host: &str) {
    let redirect = way_back(s, host);
    let blocked = redirect.is_none() && needs_return(host);
    let me = mine(s);
    let Some(guide) = me.hosted.guide.last.as_ref().filter(|g| ready(me, g, blocked)) else { return };
    let typed = &me.hosted.typed;
    let asked = |id: &str, edit: &TextEdit| {
        let words = edit.text.trim();
        (guide.needs.iter().any(|n| n == id) && !words.is_empty()).then(|| words.to_owned())
    };
    let key = HostKey {
        host: host.into(),
        app: typed.app.text.trim().into(),
        key_id: asked("keyId", &typed.key_id),
        slug: asked("slug", &typed.slug),
        redirect,
        key: Secret::new(typed.key.text.as_str()),
    };
    begin(s, Doing::HostKey(host.into()), Ask::HostKey(key));
}

fn connect(s: &mut App, host: &str) {
    let act = Doing::HostInstalled(host.into());
    let Some(id) = install::id_in(&mine(s).hosted.typed.installation.text) else { return };
    if !busy(s, &act) {
        begin(s, act, Ask::HostInstalled { host: host.into(), id });
    }
}

// Drawn

/// One numbered step: its number, its title, what to do.
fn part(t: &Theme, n: usize, title: &str, body: Vec<El>) -> El {
    let style = theme::sm().strong();
    let number = text(n.to_string()).font(style).color(t.faint).w(8.5).shrink_by(0.0);
    let title = text(title).font(style).color(t.text).role("heading").wrap().min_w(0.0);
    let head = row().w_full().gap(8.0).child(number).child(title);
    let body = col().w_full().items_start().gap(8.0).pl(16.0).children(body);
    let out = col().w_full().gap(8.0).role("group").child(head).child(body);
    if n == 1 {
        return out.pb(12.0);
    }
    let line = col().w_full().h(1.0).fill(t.hairline);
    col().w_full().child(line).child(out.pt(16.0).pb(12.0))
}

fn done(t: &Theme, words: &str) -> El {
    hosts::ticked(t, words, Tone::Quiet)
}

/// A value of the guide: words to follow, or something to paste with its own Copy.
fn value(s: &App, cx: &Cx<App>, ix: usize, label: &str, value: &str, last: bool) -> El {
    let t = theme::of(cx);
    let name = text(label).font(theme::sm().lh(20.0)).color(t.quiet).wrap().w(150.0).shrink_by(0.0);
    let plain = ["on", "off", "private", "public"].iter().any(|w| w.eq_ignore_ascii_case(value));
    let shown = if plain {
        row().grow(1.0).min_w(0.0).child(text(value).font(theme::sm().lh(20.0)).color(t.text).wrap())
    } else {
        let words = text(value).font(theme::xs().mono().lh(18.0)).color(t.text).wrap_anywhere();
        let words = words.selectable(true).grow(1.0).min_w(0.0);
        let copy = rows::copy_icon(s, cx, format!("connections.guide.{ix}"), label, value.to_owned());
        row().grow(1.0).min_w(0.0).gap(8.0).items_center().child(words).child(copy)
    };
    let line = row().w_full().gap(12.0).items_start().py(8.0).child(name).child(shown);
    let rule = (!last).then(|| col().w_full().h(1.0).fill(t.hairline));
    col().w_full().child(line).children(rule)
}

fn values<'a>(s: &App, cx: &Cx<App>, from: usize, all: impl ExactSizeIterator<Item = (&'a str, &'a str)>) -> El {
    let end = all.len();
    let one = |(ix, (label, words)): (usize, (&str, &str))| value(s, cx, from + ix, label, words, ix + 1 == end);
    col().w_full().children(all.enumerate().map(one))
}

/// The host returns only to an https address: without one, how to get it, before the app is registered without it.
fn no_way_back(s: &App, cx: &Cx<App>, name: &str) -> Vec<El> {
    let Some(signs) = &s.screens.connections.sign_ins.last else { return Vec::new() };
    let at = address(s);
    let t = theme::of(cx);
    let off = busy(s, &Doing::Https) || busy(s, &Doing::ReturnPage);
    let (act, words, action) = match install::way_back(signs, at) {
        install::WayBack::Https => {
            let label = match busy(s, &Doing::Https) {
                true => "Giving it one…",
                false => "Give the workspace an https address",
            };
            let give = |s: &mut App| begin(s, Doing::Https, Ask::Https);
            let give = kit::button(cx, "connections.guide.https", label, Kind::Secondary, give);
            let words = format!("{name} can't send you back here with the installation's id: it needs an https address, and {at} isn't one. Give the workspace one before you make the app.");
            (Doing::Https, words, give)
        }
        install::WayBack::Switch => {
            let on = |s: &mut App| begin(s, Doing::ReturnPage, Ask::ReturnPage(true));
            let on = kit::button(cx, "connections.guide.return", "Turn it on", Kind::Secondary, on);
            let words = format!("{name} can't send you back here with the installation's id: the sign-in return page is off. Turn it on before you make the app.");
            (Doing::ReturnPage, words, on)
        }
    };
    let why = doing(s, &act).flatten().map(|why| rows::problem(t, &parts::said(why)));
    let notice = notice(cx, Tone::Warning, words, Some(action.disabled(off).into()));
    std::iter::once(notice).chain(why).collect()
}

/// The private key: pasted whole, line breaks and all, and never shown, not even how long it is.
fn key_field(cx: &Cx<App>, edit: &TextEdit, off: bool) -> El {
    let t = theme::of(cx);
    let label = text("Private key").font(theme::md().medium()).color(t.text).a11y_hidden();
    let focus = t.field_border_focus;
    let input = text_input(edit, theme::xs().mono().lh(20.0))
        .key("connections.host.key")
        .label("Private key")
        .placeholder("The whole file from step 1", t.faint)
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .on_edit(|s: &mut App| &mut mine(s).hosted.typed.key)
        .w_full()
        .h(56.0)
        .px(12.0)
        .py(8.0)
        .radius(10.0)
        .fill(t.field_bg)
        .border(1.0, t.field_border)
        .hover_border(t.field_border_hover)
        .focus_border(focus)
        .focus_ring(3.0, 0.0, focus.alpha(if t.dark { 0.3 } else { 0.22 }))
        .focus_ring_always()
        .disabled(off);
    let input = if off { input.opacity(0.5) } else { input };
    col().w_full().gap(4.0).child(label).child(input)
}

fn fields(all: impl IntoIterator<Item = El>) -> El {
    col().w_full().max_w(440.0).gap(12.0).children(all)
}

fn key_form(s: &App, cx: &Cx<App>, host: &str, guide: &Guide, blocked: bool, stuck: bool) -> Vec<El> {
    let me = &s.screens.connections;
    let typed = &me.hosted.typed;
    let act = Doing::HostKey(host.into());
    let saving = busy(s, &act);
    let has = |id: &str| guide.needs.iter().any(|n| n == id);
    let mut all = Vec::new();
    if has("appId") {
        all.push(field(cx, "connections.host.app", "App ID", &typed.app, |s: &mut App| &mut mine(s).hosted.typed.app).mono().disabled(saving).build());
    }
    if has("keyId") {
        all.push(field(cx, "connections.host.key-id", "Key ID", &typed.key_id, |s: &mut App| &mut mine(s).hosted.typed.key_id).mono().disabled(saving).build());
    }
    if has("slug") {
        all.push(field(cx, "connections.host.slug", "Slug", &typed.slug, |s: &mut App| &mut mine(s).hosted.typed.slug).mono().disabled(saving).build());
    }
    all.push(key_field(cx, &typed.key, saving));
    let of = host.to_owned();
    let label = if saving { "Saving…" } else { "Save" };
    let go = kit::button(cx, "connections.host.save", label, Kind::Primary, move |s: &mut App| save(s, &of));
    let go = go.disabled(saving || !ready(me, guide, blocked));
    let cancel = (me.hosted.again && !stuck).then(|| {
        let press = |s: &mut App| {
            let hosted = &mut mine(s).hosted;
            hosted.again = false;
            hosted.typed.key = TextEdit::new("").secure();
        };
        parts::words_button(cx, "connections.host.keep", "Cancel", Tone::Quiet, !saving, press)
    });
    let foot = row().gap(8.0).child(El::from(go)).children(cancel);
    let mut out = vec![fields(all), foot];
    if blocked {
        let words = format!("You can save once {} can send you back here: see step 2.", name_of(host));
        out.push(quiet(theme::of(cx), &words));
    }
    out.extend(problem(s, cx, host, &act));
    out
}

fn install_step(s: &App, cx: &Cx<App>, app: Option<&HostApp>, back: Option<String>) -> Vec<El> {
    let t = theme::of(cx);
    let Some(app) = app else { return vec![quiet(t, "Once the key is saved.")] };
    let (host, name) = (app.host.as_str(), name_of(&app.host));
    let live = app.state == HostIs::Connected;
    let mut out = Vec::new();
    if live {
        out.push(done(t, &format!("Installed on {}.", app.account.as_deref().unwrap_or(name))));
    }
    out.push(quiet(t, &match back {
        Some(_) => format!("Pick the repos your bots work on. {name} then sends you to a page with the installation's id: paste the id here, or that page's whole address."),
        None => format!("Pick the repos your bots work on, then paste the installation's id from {name} here."),
    }));
    let url = app.install.clone().filter(|_| !(needs_return(host) && app.redirect.is_none()));
    if let Some(url) = url {
        let go = move |tx: &mut Tx| {
            if let Some(url) = install::page(&url, back.as_deref()) {
                let _ = tx.open_url(&url);
            }
        };
        let button = kit::button(cx, "connections.host.install", format!("Install on {name}"), Kind::Secondary, go);
        out.push(button.icon(&icons::EXTERNAL_LINK).into());
    }
    let act = Doing::HostInstalled(host.into());
    let going = busy(s, &act);
    let typed = &s.screens.connections.hosted.typed.installation;
    let id = install::id_in(&typed.text);
    let wrong = !typed.text.trim().is_empty() && id.is_none();
    let wrong = wrong.then_some("Paste the id, or the whole address of the page that shows it.");
    let of = host.to_owned();
    let input = field(cx, "connections.host.installation", "Installation ID", typed, |s: &mut App| {
        &mut mine(s).hosted.typed.installation
    });
    let input = input.mono().error(wrong).disabled(going).on_submit(move |s, _| connect(s, &of));
    out.push(fields([input.build()]));
    let (label, kind) = match (going, live) {
        (true, true) => ("Connecting…", Kind::Secondary),
        (true, false) => ("Connecting…", Kind::Primary),
        (false, true) => ("Use this installation", Kind::Secondary),
        (false, false) => ("Connect", Kind::Primary),
    };
    let of = host.to_owned();
    let press = move |s: &mut App| connect(s, &of);
    let go = kit::button(cx, "connections.host.connect", label, kind, press);
    out.push(go.disabled(going || id.is_none()).into());
    out.extend(problem(s, cx, host, &act));
    out
}

pub fn draw(s: &App, cx: &Cx<App>, host: &str, app: Option<&HostApp>) -> Vec<El> {
    let again = |s: &mut App| mine(s).hosted.guide_again();
    let kept: &Kept<Guide> = &s.screens.connections.hosted.guide;
    kept.view(s, cx, "the guide", again, |guide| steps(s, cx, host, app, guide))
}

fn steps(s: &App, cx: &Cx<App>, host: &str, app: Option<&HostApp>, guide: &Guide) -> Vec<El> {
    let t = theme::of(cx);
    let name = name_of(host);
    let back = way_back(s, host);
    // Saved without a way back where the install link needs one: its ids and key again, with it.
    let stuck = app.is_some_and(|a| a.state == HostIs::Setup && a.redirect.is_none()) && needs_return(host);
    let saved = app.filter(|_| !s.screens.connections.hosted.again && !stuck);
    let making = format!("Make the app on {name}");
    let mut out = Vec::new();
    if let Some(app) = saved {
        out.push(part(t, 1, "Make a key for the app", vec![done(t, "Made.")]));
        out.push(part(t, 2, &making, vec![done(t, &format!("Made: app {}.", app.app))]));
        let sealed = match &app.key {
            Some(key) => format!("Saved, and the key {key} is sealed."),
            None => "Saved, and the key is sealed.".into(),
        };
        let other = if app.state == HostIs::Setup {
            let press = |s: &mut App| mine(s).hosted.again = true;
            kit::button(cx, "connections.host.other", "Use another app or key", Kind::Link, press).into()
        } else {
            quiet(t, "To use another app or key, disconnect first.")
        };
        out.push(part(t, 3, "Save its ids and key", vec![done(t, &sealed), other]));
    } else {
        let names = |ix: usize| if ix == 0 { "Write the key file" } else { "Print the public key" };
        let commands: Vec<(&str, &str)> =
            guide.commands.iter().enumerate().map(|(ix, c)| (names(ix), c.as_str())).collect();
        let run = "Run these on your own computer. The first writes the private key to a file, the second prints its public half.";
        let first = vec![quiet(t, run), values(s, cx, 0, commands.into_iter())];
        out.push(part(t, 1, "Make a key for the app", first));
        let mut body = Vec::new();
        if host == "gitcafe" {
            let typed = &s.screens.connections.hosted.typed.organization;
            let named = typed.text.trim();
            let wrong = !named.is_empty() && !is_organization(named);
            let input = field(cx, "connections.host.organization", "Organization", typed, |s: &mut App| {
                &mut mine(s).hosted.typed.organization
            });
            let input = input.mono().placeholder("acme");
            let input = input.error(wrong.then_some("The organization's name, as in its address."));
            body.push(fields([input.build()]));
        }
        let fill = format!("Fill in {name}'s form with these, and register the public key from step 1 on the app.");
        body.push(quiet(t, &fill));
        let page = guide.page.clone();
        body.push(outside(cx, "connections.host.make", format!("Open {name}"), Kind::Secondary, page));
        let from = guide.commands.len();
        let all = guide.values.iter().map(|v| (v.label.as_str(), v.value.as_str()));
        body.push(values(s, cx, from, all));
        if back.is_none() {
            body.extend(no_way_back(s, cx, name));
        }
        out.push(part(t, 2, &making, body));
        let blocked = back.is_none() && needs_return(host);
        out.push(part(t, 3, "Save its ids and key", key_form(s, cx, host, guide, blocked, stuck)));
    }
    out.push(part(t, 4, &format!("Install it on {name}"), install_step(s, cx, saved, back)));
    let mut test = vec![hosts::test_button(s, cx, host, Kind::Secondary, saved.is_some())];
    if let Some((app, said)) = saved.and_then(|a| Some((a, a.test.as_ref()?))) {
        let early = app.state == HostIs::Setup;
        test.push(hosts::test_line(cx, host, said, !app.missing.is_empty(), early));
    }
    test.extend(problem(s, cx, host, &Doing::HostTest(host.into())));
    out.push(part(t, 5, "Test", test));
    out
}
