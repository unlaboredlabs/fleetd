//! The panel's Phone tab: the real iPhone plugged into a Mac, which agents borrow one at a time. A card for each such
//! phone says how it stands, what its setup lacks, who holds it and who waits; under them this bot's earlier uses. The
//! screen of who borrows it opens in the tab's place (`sessions::pane`).

use link::calls::screens::{Ask, Borrower, Host, Lend, Lent, Phone, Session};
use link::conn::CallError;
use link::model::{Conn, Machine};
use rune::{Align, Color, Cx, El, ScrollSpec, TextStyle, Tx, col, row, text};

use super::{Tab, frame, look::Look, page};
use crate::State as App;
use crate::glyph::{Glyph, glyph};
use crate::icons::{self, icon};
use crate::kit::{self, Button, Kind, Toast, empty};
use crate::screens::sessions::{self, Stands};
use crate::screens::{Place, go};
use crate::theme::{self, Theme, Weight, radius};
use crate::words;

/// Who holds a phone is said by its Mac now and then, with no event: read this often while the tab shows, in seconds.
const EVERY: f64 = 10.0;
/// What a phone can't be lent without. Its test runner is built at the first lend, and its camera only makes the
/// picture smooth.
const NEEDED: [&str; 3] = ["trusted", "developer_mode", "signing"];
/// The small picture of who holds it: a phone's shape.
const PICTURE: (f32, f32) = (44.0, 95.0);

#[derive(Default)]
pub struct Phones {
    /// The Macs that were asked to do something with theirs, and haven't answered.
    busy: Vec<String>,
    /// What there was as they were last read: the machines, and this bot's live uses.
    read: Option<(Vec<Machine>, Vec<String>)>,
    due: Option<f64>,
}

/// The Macs that lend their phone, by name.
fn macs(s: &App) -> Vec<&Host> {
    let known = s.screens.sessions.hosts.as_ref().and_then(|h| h.as_ref().ok());
    let lends = |h: &&Host| h.phone.as_ref().is_some_and(|p| p.on);
    let mut all: Vec<_> = known.into_iter().flatten().filter(lends).collect();
    all.sort_by_key(|h| h.name.to_lowercase());
    all
}

fn has(s: &App) -> bool {
    s.features.iter().any(|f| f == "browser_sessions")
}

/// Whether a Mac lends its phone.
pub fn any(s: &App) -> bool {
    has(s) && !macs(s).is_empty()
}

/// This bot's uses of one, newest first.
fn uses(s: &App) -> impl Iterator<Item = &Session> {
    let all = s.open.as_ref().map_or(&[][..], |bot| s.screens.sessions.of(bot));
    all.iter().filter(|x| x.phone)
}

/// Reads the phones as the panel comes on show, when a machine or a use of this bot changes, and while the tab shows.
/// When to look again.
pub fn tick(s: &mut App, now: f64) -> Option<f64> {
    let live = matches!(s.conn, Conn::Live { .. });
    let on = frame::on_show(s);
    if on.is_none() || !live || !has(s) {
        let mine = &mut s.screens.panel.phones;
        (mine.read, mine.due) = (None, None);
        return None;
    }
    let using = uses(s).filter(|x| Stands::of(x).is_live());
    let using: Vec<String> = using.map(|x| x.id.clone()).collect();
    let mine = &s.screens.panel.phones;
    let same = matches!(&mine.read, Some((all, was)) if *all == s.machines && *was == using);
    let tab = on == Some(Tab::Phone);
    if !same || tab && mine.due.is_none_or(|due| now >= due) {
        let read = Some((s.machines.clone(), using));
        s.send(Ask::Hosts.into());
        let mine = &mut s.screens.panel.phones;
        (mine.read, mine.due) = (read, Some(now + EVERY));
    }
    let mine = &mut s.screens.panel.phones;
    mine.due = mine.due.filter(|_| tab);
    mine.due
}

fn ask(s: &mut App, mac: &str, act: Lend) {
    let busy = &mut s.screens.panel.phones.busy;
    if !busy.iter().any(|m| m == mac) {
        busy.push(mac.into());
        s.send(Ask::Phone(mac.into(), act).into());
    }
}

/// What came of what a person did with a Mac's phone.
pub fn heard(s: &mut App, mac: &str, how: Result<Lent, CallError>) {
    s.screens.panel.phones.busy.retain(|m| m != mac);
    match how {
        Ok(lent) => {
            let known = s.screens.sessions.hosts.as_mut().and_then(|h| h.as_mut().ok());
            let host = known.into_iter().flatten().find(|h| h.id == mac);
            if let (Some(host), Some(phone)) = (host, lent.phone) {
                host.phone = Some(phone);
            }
            s.toast = Some(Toast::new(lent.next, ""));
        }
        Err(why) => {
            let more = [Some(why.message), why.fix].into_iter().flatten().collect::<Vec<_>>();
            s.toast = Some(Toast::new("Not done", more.join(" ")).bad());
        }
    }
    s.send(Ask::Hosts.into());
}

/// How it stands, in a word: what is in its way first, then who has it.
fn stands(t: &Theme, phone: &Phone, online: bool) -> (&'static str, Color) {
    let lacks = |c: &link::calls::screens::PhoneCheck| !c.ok && NEEDED.contains(&&*c.id);
    if !online {
        ("Mac offline", t.warning)
    } else if phone.name.is_none() || phone.connection.as_deref() == Some("none") {
        ("Unplugged", t.warning)
    } else if phone.checks.iter().any(lacks) {
        ("Setup left", t.warning)
    } else if phone.locked == Some(true) {
        ("Locked", t.warning)
    } else if let Some(holder) = &phone.holder {
        (if holder.person == Some(true) { "In use" } else { "Lent" }, t.success)
    } else {
        ("Free", t.quiet)
    }
}

/// "iPhone 16 · iOS 27.2 · USB · on Studio"
fn about(host: &Host, phone: &Phone) -> String {
    let by = phone.name.as_ref().map(|_| match phone.connection.as_deref() {
        Some("usb") => "USB".into(),
        Some("wifi") => "Wi-Fi".into(),
        _ => "not connected".into(),
    });
    let os = phone.os.as_ref().map(|os| format!("iOS {os}"));
    let parts = [phone.model.clone(), os, by, Some(format!("on {}", host.name))];
    parts.into_iter().flatten().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" · ")
}

fn name(who: &Borrower) -> &str {
    if who.you == Some(true) { "You" } else { &who.title }
}

pub fn tab(s: &App, cx: &mut Cx<App>, look: Look) -> El {
    let page = col().w_full().h_full();
    let live = matches!(s.conn, Conn::Live { .. });
    let none = |cx: &Cx<App>, line: &str| empty(cx, "No iPhone is turned on", line, Vec::new());
    if live && !has(s) {
        return page.child(none(cx, "This workspace’s hub is too old to lend one. Update it first."));
    }
    match &s.screens.sessions.hosts {
        Some(Ok(_)) => {}
        Some(Err(why)) if live => {
            let again = kit::button(cx, "phone.again", "Retry", Kind::Secondary, |s: &mut App, _: &mut Tx| {
                s.screens.sessions.hosts = None;
                s.send(Ask::Hosts.into());
            });
            return page.child(empty(cx, "Couldn’t read the phones", &*why.message, vec![again.build()]));
        }
        _ if live || s.conn == Conn::Starting => return page.busy(true),
        _ => return page.child(page::note(&look, "The phones show once you’re connected.").padding(16.0)),
    }
    let macs = macs(s);
    if macs.is_empty() {
        return page.child(none(cx, "An admin turns one on on its Mac’s page: Settings › Workspace › Machines."));
    }
    let mut cards = Vec::new();
    for host in macs {
        if let Some(phone) = &host.phone {
            cards.push(card(s, cx, look, host, phone, live));
        }
    }
    let past: Vec<&Session> = uses(s).filter(|x| !Stands::of(x).is_live()).collect();
    let earlier = (!past.is_empty()).then(|| {
        let head = kit::group(look.t, "Recent uses", past.len(), None);
        let rows: Vec<El> = past.into_iter().map(|x| sessions::row(s, cx, x)).collect();
        // The rows' own padding reaches past the cards' edge, so their marks stand where the cards' do.
        col().w_full().child(head).children(rows)
    });
    page.child(
        col()
            .key("phone.scroll")
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .px(12.0)
            .pt(8.0)
            .pb(16.0)
            .gap(8.0)
            .scroll(ScrollSpec::default())
            .children(cards)
            .children(earlier),
    )
}

/// One Mac's phone.
fn card(s: &App, cx: &mut Cx<App>, look: Look, host: &Host, phone: &Phone, live: bool) -> El {
    let t = look.t;
    let (word, color) = stands(t, phone, host.online);
    let quiet = |words: &str| text(words.to_string()).font(theme::sm()).color(t.quiet);
    let title = phone.name.as_deref().unwrap_or("No iPhone plugged in").to_string();
    let label = phone.name.clone().unwrap_or(format!("{}’s iPhone", host.name));
    let head = row()
        .w_full()
        .items_start()
        .gap(8.0)
        .child(icon(&icons::SMARTPHONE, 16.0, t.quiet).mt(2.0))
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(text(title).font(theme::md().strong()).color(t.text).align(Align::Start).wrap().role("heading"))
                .child(quiet(&about(host, phone)).align(Align::Start).wrap()),
        )
        .child(text(word).font(theme::sm().medium()).color(color).nowrap().mt(1.0));
    let problem = phone.problem.as_ref().map(|why| {
        text(why.clone()).font(theme::sm()).color(t.warning).align(Align::Start).wrap()
    });
    let todo: Vec<El> = phone
        .checks
        .iter()
        .filter(|c| !c.ok)
        .map(|c| {
            let line = |el: El| el.align(Align::Start).wrap();
            let fix = c.fix.as_ref().map(|fix| line(kit::said(t, fix, theme::sm(), t.quiet)));
            let label = line(text(c.label.clone()).font(theme::sm()).color(t.text));
            row()
                .role("listitem")
                .w_full()
                .items_start()
                .gap(8.0)
                // The hub names a step as it is once done: the empty mark says it isn't.
                .child(row().w(16.0).h(18.0).center().child(icon(&icons::CIRCLE_DASHED, 14.0, t.quiet)))
                .child(col().grow(1.0).shrink().min_w(0.0).child(label).children(fix))
        })
        .collect();
    let todo = (!todo.is_empty()).then(|| col().role("list").label("Setup left").w_full().gap(8.0).children(todo));

    let busy = s.screens.panel.phones.busy.contains(&host.id);
    // The hub would refuse it.
    let may = host.operates != Some(false);
    let can = live && host.online && may;
    let act = |key: &str, label: &str, kind, act: Lend, help: &str| {
        let id = host.id.clone();
        let button = Button::new(t, look.still, format!("phone.{key}/{id}"), label, kind, move |s: &mut App, _: &mut Tx| {
            ask(s, &id, act.clone());
        });
        let help = if may { help.to_string() } else { format!("Only someone who may run things on {} can do this.", host.name) };
        let el = button.busy(busy).disabled(!can).build();
        if help.is_empty() { el } else { el.help(help) }
    };
    let holder = phone.holder.as_ref().map(|who| {
        let end = (who.you != Some(true)).then(|| {
            let help = "Ends the lend now: the agent’s next phone command says so, and the next in line gets the phone.";
            act("end", "End", Kind::Quiet, Lend::End, help)
        });
        held(s, cx, look, host, who, end)
    });
    let waits = (!phone.line.is_empty()).then(|| {
        let rows = phone.line.iter().enumerate().map(|(i, who)| {
            let place = text(format!("{}.", i + 1)).font(look.figures(theme::sm())).color(t.quiet);
            let name = text(name(who).to_string()).font(theme::sm()).color(t.text).align(Align::Start);
            row()
                .role("listitem")
                .w_full()
                .items_start()
                .gap(6.0)
                .child(row().min_w(16.0).child(place))
                .child(name.grow(1.0).shrink().min_w(0.0).wrap())
        });
        let rows = col().role("list").label("Waiting").w_full().gap(4.0).children(rows);
        col().w_full().gap(4.0).child(quiet("Waiting")).child(rows)
    });
    let is = |who: &Borrower| who.you == Some(true);
    // One who took over an agent's lend gives it back to the agent.
    let mine = phone.holder.as_ref().is_some_and(|h| is(h) || h.paused == Some(true));
    let yours = if mine {
        act("back", "Hand back", Kind::Secondary, Lend::HandBack, "")
    } else if phone.line.iter().any(is) {
        act("leave", "Leave the line", Kind::Secondary, Lend::HandBack, "")
    } else {
        let help = "You go ahead of every agent: the one holding it now waits while you use it.";
        act("use", "I’m using it", Kind::Secondary, Lend::Use, help)
    };
    col()
        .key(format!("phone/{}", host.id))
        .role("region")
        .label(format!("{label}, {word}"))
        .w_full()
        .gap(12.0)
        .padding(12.0)
        .radius(radius::CARD)
        .fill(t.raised)
        .border(1.0, t.hairline)
        .child(head)
        .children(problem)
        .children(todo)
        .children(holder)
        .children(waits)
        .child(row().w_full().justify_end().child(yours))
}

/// Who holds it, since when and for which app; its small picture and Watch while that is an agent of this bot.
fn held(s: &App, cx: &mut Cx<App>, look: Look, host: &Host, who: &Borrower, end: Option<El>) -> El {
    let t = look.t;
    let using = uses(s).find(|x| Stands::of(x).is_live() && Some(&x.id) == who.session.as_ref());
    let watch = using.map(|x| {
        let place = Place::Live(x.bot.clone(), x.id.clone());
        move |s: &mut App, tx: &mut Tx| go(s, place.clone(), tx)
    });
    let picture = using.zip(watch.clone()).map(|(x, watch)| {
        let still = sessions::small(s, cx, x, PICTURE).unwrap_or_else(|| {
            row()
                .center()
                .size(PICTURE.0, PICTURE.1)
                .radius(radius::XS)
                .fill(t.inset)
                .border(1.0, t.hairline)
                .child(glyph(t, Glyph::Working, &x.id, 3.0))
        });
        row()
            .key(format!("phone.picture/{}", host.id))
            .role("button")
            .label("Watch the iPhone")
            .focusable(true)
            .radius(radius::XS)
            .focus_ring(2.0, 2.0, t.focus)
            .cursor(rune::Cursor::Pointer)
            .on_press(watch)
            .child(still)
    });
    let mut under: Vec<String> = Vec::new();
    under.extend(who.since.map(|at| format!("since {}", words::clock(at.0, look.h24))));
    under.extend((who.paused == Some(true)).then(|| "a person has control".into()));
    let small = |words: String, style: TextStyle| text(words).font(style).color(t.quiet).align(Align::Start).wrap();
    let under = (!under.is_empty()).then(|| small(under.join(" · "), look.figures(theme::xs())));
    let app = who.app.clone().map(|app| small(app, theme::xs().mono()));
    let by = if who.person == Some(true) { "In use by" } else { "Held by" };
    row()
        .w_full()
        .items_center()
        .gap(12.0)
        .children(picture)
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(text(by).font(theme::sm()).color(t.quiet))
                .child(text(name(who).to_string()).font(theme::sm()).color(t.text).align(Align::Start).wrap().max_lines(2))
                .children(under)
                .children(app),
        )
        .child(
            row()
                .gap(4.0)
                .children(watch.map(|watch| {
                    Button::new(t, look.still, format!("phone.watch/{}", host.id), "Watch", Kind::Quiet, watch).build()
                }))
                .children(end),
        )
}
