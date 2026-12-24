//! fleetd's own setups that fit the providers connected: who leads, who works and who reviews. A press shows what one
//! would change, each line of memory that already speaks of models among it, to keep or replace; nothing changes
//! before it is confirmed.

use link::calls::models::{Act, Change, Company, Lines, Preview, Setup, SetupModel, Setups};
use rune::{ColorSpan, Cx, El, col, row, text};

use super::row::quiet;
use super::settings::parts::{Tone, card as titled, choice, live, loading, note, notice, said};
use super::{act, again, has, marks, words};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, Dialog, Kind};
use crate::theme::{self, QUICK, Weight, radius};

const HINT: &str = "Who leads, who works and who reviews. A setup pins the Leads model and adds its rules to memory, \
                    where you can read and change them.";
const GAP: f32 = 20.0;

/// The question, while it is open.
#[derive(Default)]
pub struct State {
    /// Which to turn on; `Some(None)`: the one that is on, off.
    asked: Option<Option<String>>,
    /// The lines of memory to replace.
    replace: Vec<String>,
}

impl State {
    pub fn asked(&self) -> Option<Option<String>> {
        self.asked.clone()
    }
}

fn mine(s: &mut App) -> &mut State {
    &mut s.screens.models.setups
}

fn ask(s: &mut App, setup: Option<String>) {
    s.screens
        .models
        .failed
        .retain(|(a, _)| !matches!(a, Act::Setup(..)));
    s.screens.models.read.preview = None;
    *mine(s) = State {
        asked: Some(setup),
        replace: Vec::new(),
    };
}

fn busy(s: &App) -> bool {
    s.screens
        .models
        .doing
        .iter()
        .any(|a| matches!(a, Act::Setup(..)))
}

/// Memory changed under the question: what it shows is read again, and each line is asked about anew.
pub fn failed(s: &mut App, done: &Act) {
    if matches!(done, Act::Setup(..)) && mine(s).asked.is_some() {
        mine(s).replace.clear();
        again(s);
    }
}

/// Whether the page's first card may still come: until then nothing under it is drawn, so nothing moves.
pub fn waits(s: &App) -> bool {
    let read = &s.screens.models.read;
    has(s, "ai_setups")
        && live(s)
        && read.setups.last.is_none()
        && read.setups.trouble.is_none()
        && read.available.last.is_none()
        && read.available.trouble.is_none()
}

/// Whether one could be on: someone who has connected nothing is told nothing.
fn could_be_on(s: &App) -> bool {
    let mine = &s.screens.models;
    let connected = |c: Company| mine.offers(c).is_some_and(|o| o.connected);
    let claude = mine.accounts(Company::Claude);
    let paid =
        claude.is_some_and(|a| a.key.is_some() || a.me.as_ref().is_some_and(|m| m.plan.is_some()));
    connected(Company::Openai) || (connected(Company::Claude) && (!s.machines.is_empty() || paid))
}

pub fn card(s: &App, cx: &mut Cx<App>) -> Option<El> {
    if !has(s, "ai_setups") {
        return None;
    }
    let read = &s.screens.models.read.setups;
    let Some(view) = &read.last else {
        if read.trouble.is_none() || !live(s) || !could_be_on(s) {
            return None;
        }
        let words = "Couldn't load this just now. A setup that is on stays on.";
        let retry = kit::button(cx, "ai.setup.again", "Try again", Kind::Secondary, again);
        let said = notice(cx, Tone::Quiet, words, Some(retry.into()));
        return Some(
            titled(cx, "Recommended setup")
                .reveal("ai.setup")
                .child(said)
                .into(),
        );
    };
    let Setups { can_edit, all, on } = view;
    let first = on.as_ref().map(|on| &on.setup).or(all.first())?;
    let (t, edit) = (theme::of(cx), *can_edit);
    let mut aside = row().items_center().gap(12.0);
    if let Some(on) = on {
        let (word, color) = if on.drift.is_empty() {
            ("On", t.success)
        } else {
            ("Changed since", t.warning)
        };
        aside = aside.child(text(word).font(theme::sm()).color(color));
    }
    let opens = |key: &str, label: &str, kind: Kind, setup: Option<String>| {
        let go = move |s: &mut App| ask(s, setup.clone());
        El::from(kit::button(cx, format!("ai.setup.{key}"), label, kind, go).disabled(!live(s)))
    };
    if edit {
        aside = aside.child(match on {
            None => opens("on", "Turn on", Kind::Primary, Some(first.id.clone())),
            Some(_) => opens("off", "Turn off", Kind::Secondary, None),
        });
    }
    let mut out = titled(cx, "Recommended setup")
        .reveal("ai.setup")
        .hint(HINT)
        .aside(aside);
    out = out.child(roles(cx, first).pt(2.0).pb(12.0));
    if let Some(on) = on {
        let still = edit && all.iter().any(|x| x.id == first.id);
        if !on.drift.is_empty() {
            let words = format!("This no longer matches: {}.", on.drift.join(", "));
            let again = still.then(|| {
                opens(
                    "match",
                    "Match again",
                    Kind::Secondary,
                    Some(first.id.clone()),
                )
            });
            out = out.child(notice(cx, Tone::Warning, words, again).mb(8.0));
        } else if on.newer {
            let see = edit.then(|| {
                opens(
                    "newer",
                    "See what changed",
                    Kind::Secondary,
                    Some(first.id.clone()),
                )
            });
            out = out.child(
                notice(
                    cx,
                    Tone::Quiet,
                    "fleetd has a newer version of this setup.",
                    see,
                )
                .mb(8.0),
            );
        }
    }
    let others: Vec<&Setup> = all.iter().filter(|x| x.id != first.id).collect();
    if !others.is_empty() {
        let head = text("Other setups")
            .font(theme::sm())
            .color(t.quiet)
            .pb(4.0);
        let rows = others.into_iter().map(|x| other(s, cx, x, edit));
        let list = col()
            .w_full()
            .role("list")
            .label("Other setups")
            .children(rows.collect::<Vec<_>>());
        let edge = [1.0, 0.0, 0.0, 0.0];
        out = out.child(
            col()
                .w_full()
                .pt(12.0)
                .border_sides(edge, t.hairline)
                .child(head)
                .child(list),
        );
    }
    Some(out.into())
}

/// Three columns, as wide as what stands in them.
fn columns(all: [El; 3]) -> El {
    let [a, b, c] = all;
    let out = row().w_full().gap(GAP).items_start();
    out.child(a.grow(4.0).w(0.0))
        .child(b.grow(6.0).w(0.0))
        .child(c.grow(7.0).w(0.0))
}

fn model(cx: &Cx<App>, m: &SetupModel, mark: f32, style: rune::TextStyle) -> El {
    let t = theme::of(cx);
    let name = text(m.name.clone()).font(style).color(t.text).truncate();
    row()
        .items_center()
        .gap(8.0)
        .max_w_full()
        .child(marks::mark_of(t, &m.company, mark))
        .child(name.shrink().min_w(0.0))
}

/// Who leads, who works, who reviews, side by side, each with how.
fn roles(cx: &Cx<App>, setup: &Setup) -> El {
    let one = |role: &str, who: &[SetupModel], how: &str| {
        let who = who
            .iter()
            .map(|m| model(cx, m, 16.0, theme::md().medium()))
            .collect::<Vec<_>>();
        let who = col().w_full().gap(6.0).children(who);
        let out = col().role("group").label(role).gap(8.0);
        out.child(quiet(cx, role)).child(who).child(quiet(cx, how))
    };
    columns([
        one("Leads", std::slice::from_ref(&setup.lead), "High"),
        one(
            "Agents",
            &setup.agents,
            "High for hard work\nMedium for small changes",
        ),
        one("Reviews", &setup.reviews, &setup.reviewed),
    ])
}

/// One of the others: its models in a line, under the columns of the first.
fn other(s: &App, cx: &Cx<App>, setup: &Setup, edit: bool) -> El {
    let t = theme::of(cx);
    let some = |who: &[SetupModel]| {
        let who = who
            .iter()
            .map(|m| model(cx, m, 14.0, theme::sm()))
            .collect::<Vec<_>>();
        row().flex_wrap().gap(12.0).children(who)
    };
    let all = columns([
        some(std::slice::from_ref(&setup.lead)),
        some(&setup.agents),
        some(&setup.reviews),
    ]);
    let id = setup.id.clone();
    let out = rune::el().w_full().role("listitem");
    let line = row()
        .key(format!("ai.setup.{id}"))
        .role("button")
        .label(format!("{} setup", words::setup(setup)))
        .w_full()
        .min_h(36.0)
        .py(6.0)
        .items_center()
        .child(all.items_center());
    if !(edit && live(s)) {
        return out.child(line.disabled(true));
    }
    let chevron = icon(&icons::CHEVRON_RIGHT, 15.0, t.quiet);
    let chevron = row()
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .items_center()
        .justify_end()
        .child(chevron);
    let line = line
        .focusable(true)
        .mx(-8.0)
        .px(8.0)
        .radius(radius::SM)
        .hover(t.hover)
        .press(t.selected)
        .hover_motion(QUICK, QUICK)
        .focus_ring(2.0, -2.0, t.focus)
        .on_press(move |s: &mut App| ask(s, Some(id.clone())));
    out.child(line).child(chevron.hover_passes_below())
}

/// What turning it on, or the one that is on off, changes, and the button that does it.
pub fn dialog(s: &App, cx: &mut Cx<App>) -> Option<El> {
    let mine = &s.screens.models;
    let asked = mine.setups.asked()?;
    let view = mine.read.setups.last.as_ref();
    let from = view.and_then(|v| v.on.as_ref()).map(|on| &on.setup);
    let find = |id: &String| {
        let listed = view.and_then(|v| v.all.iter().find(|x| x.id == *id));
        listed.or(from.filter(|x| x.id == *id))
    };
    let setup = asked.as_ref().and_then(find);
    let (title, label) = match (&asked, from) {
        (None, _) => ("Turn off this setup?", "Turn off"),
        (Some(id), Some(from)) if from.id != *id => ("Switch to this setup?", "Switch"),
        (Some(_), Some(_)) => ("Match this setup again?", "Match again"),
        (Some(_), None) => ("Turn on this setup?", "Turn on"),
    };
    let busy = busy(s);
    let kept = mine
        .read
        .preview
        .as_ref()
        .filter(|(of, _)| *of == asked)
        .map(|(_, kept)| kept);
    let preview = kept.and_then(|k| k.last.as_deref());
    let t = theme::of(cx);
    let mut body: Vec<El> = setup.map(|x| roles(cx, x)).into_iter().collect();
    let lined = !body.is_empty();
    let unread = kept.and_then(|k| k.trouble.as_ref());
    match preview {
        Some(p) => body.extend(changes(s, cx, p, asked.is_none(), lined, busy)),
        None if unread.is_none() => body.push(col().w_full().min_h(240.0).child(loading(cx))),
        None => {}
    }
    let refused = mine
        .wrong(|a| matches!(a, Act::Setup(..)))
        .or(unread)
        .map(said);
    let wrong = refused.or_else(|| preview.and_then(|p| p.full.clone()));
    body.extend(wrong.map(|w| {
        text(w)
            .font(theme::sm())
            .color(t.danger)
            .wrap()
            .role("alert")
    }));
    let close = |s: &mut App| {
        if !self::busy(s) {
            *self::mine(s) = State::default();
        }
    };
    let go = move |s: &mut App| {
        let State { asked, replace } = &s.screens.models.setups;
        if let Some(setup) = asked.clone().filter(|_| !self::busy(s)) {
            let replace = replace.clone();
            act(s, Act::Setup(setup, replace));
        }
    };
    let ready = live(s) && preview.is_some_and(|p| p.full.is_none());
    let label = if busy { "Saving…" } else { label };
    let go = kit::button(cx, "ai.setup.go", label, Kind::Primary, go)
        .busy(busy)
        .disabled(!ready);
    let cancel =
        kit::button(cx, "ai.setup.cancel", "Cancel", Kind::Secondary, close).disabled(busy);
    let dialog = Dialog {
        title: title.into(),
        words: None,
        body: vec![col().w_full().gap(16.0).pt(2.0).pb(1.0).children(body)],
        foot: vec![cancel.into(), go.into()],
        width: 641.0,
    };
    Some(kit::dialog(cx, "ai.setup.ask", dialog, close))
}

/// What changes on the left, how on the right, under the roles' first two columns.
fn change(cx: &Cx<App>, what: El, how: El) -> El {
    let _ = cx;
    let out = row().w_full().gap(GAP).items_start().role("listitem");
    out.child(what.w((641.0 - 32.0 - 2.0 * GAP) * 4.0 / 17.0))
        .child(how.grow(1.0).w(0.0))
}

fn changes(s: &App, cx: &mut Cx<App>, p: &Preview, off: bool, lined: bool, busy: bool) -> Vec<El> {
    let t = theme::of(cx);
    let plain = |w: String| text(w).font(theme::md()).color(t.text).wrap();
    let faded = |w: String| plain(w).color(t.quiet);
    let moved = |c: &Change| {
        let words = format!("{} → {}", c.from, c.to);
        plain(words).color_spans_shared(std::rc::Rc::from([ColorSpan::new(
            0,
            c.from.len() as u32,
            t.quiet,
        )]))
    };
    let lines = |x: &Lines, gone: bool| match x.hidden {
        Some(n) => faded(format!(
            "{}, shown only to them",
            words::count(n as usize, "line")
        )),
        None => {
            let line = |w: &String| {
                if gone {
                    faded(w.clone())
                } else {
                    plain(w.clone())
                }
            };
            col()
                .w_full()
                .gap(8.0)
                .children(x.lines.iter().map(line).collect::<Vec<_>>())
        }
    };
    let mut rows: Vec<(String, El)> = Vec::new();
    rows.extend(p.leads.as_ref().map(|c| ("Leads".into(), moved(c))));
    rows.extend(p.agents.as_ref().map(|c| ("Agents".into(), moved(c))));
    if !p.on.is_empty() {
        rows.push(("Switches on".into(), plain(words::names(&p.on))));
    }
    for own in &p.own {
        let part = |p: &String| if p == "leads" { "Leads" } else { "Agents" };
        let parts: Vec<&str> = own.parts.iter().map(part).collect();
        rows.push((
            own.bot.clone(),
            plain(format!("Keeps its own {} model", words::listed(&parts))),
        ));
    }
    let to = if off { "Back in" } else { "Added to" };
    rows.extend(
        p.adds
            .iter()
            .map(|x| (format!("{to} {}", x.of), lines(x, false))),
    );
    rows.extend(
        p.removes
            .iter()
            .map(|x| (format!("Taken out of {}", x.of), lines(x, true))),
    );

    let block = |gap: f32, line: bool| {
        let out = col().w_full().gap(gap).role("list");
        if line {
            out.pt(17.0).border_sides([1.0, 0.0, 0.0, 0.0], t.hairline)
        } else {
            out
        }
    };
    let mut out = Vec::new();
    if rows.is_empty() {
        out.push(note(
            cx,
            if off {
                "Nothing else changes: its rules were edited or taken out already."
            } else {
                "Nothing changes: everything already matches."
            },
        ));
    } else {
        let rows = rows
            .into_iter()
            .map(|(what, how)| change(cx, faded(what), how));
        out.push(
            block(12.0, lined)
                .label("What changes")
                .children(rows.collect::<Vec<_>>()),
        );
    }
    if !p.conflicts.is_empty() {
        let replace = &s.screens.models.setups.replace;
        let rows = p.conflicts.iter().enumerate().map(|(i, c)| {
            let mut what = col();
            if i == 0 {
                what = what.child(faded("Already in memory".into()));
                let many = p.conflicts.len();
                what = what.children((many > 1).then(|| quiet(cx, words::count(many, "line"))));
            }
            let gone = replace.contains(&c.id);
            let line = if gone {
                faded(c.text.clone()).strikes([(0, c.text.len(), Some(t.quiet))])
            } else {
                plain(c.text.clone())
            };
            let of = (c.of != ["Your memory"]).then(|| quiet(cx, words::listed(&c.of)));
            let id = c.id.clone();
            let pick = move |s: &mut App, gone: bool| {
                let replace = &mut mine(s).replace;
                replace.retain(|x| *x != id);
                replace.extend(gone.then(|| id.clone()));
            };
            let key = format!("ai.setup.line.{}", c.id);
            let all = [(false, "Keep"), (true, "Replace")];
            let keep = choice(cx, &key, &format!("“{}”", c.text), &all, gone, pick)
                .mt(-6.0)
                .mb(-4.0);
            let keep = if busy {
                keep.disabled(true).opacity(0.5)
            } else {
                keep
            };
            let how = row().gap(16.0).items_start();
            let how = how
                .child(col().grow(1.0).w(0.0).child(line).children(of))
                .child(keep);
            change(cx, what, how)
        });
        let rows = rows.collect::<Vec<_>>();
        out.push(block(16.0, true).label("Already in memory").children(rows));
    }
    let reads = if off { "the change" } else { "the rules" };
    out.push(
        quiet(
            cx,
            format!("Running agents keep their model. A lead reads {reads} when it next starts."),
        )
        .pt(3.0),
    );
    out
}
