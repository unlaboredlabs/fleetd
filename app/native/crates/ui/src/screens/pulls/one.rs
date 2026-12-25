//! One pull request, in the list's place: the way back and, at the line's end, its changes and its page on its site;
//! its title and where it stands; then what it waits on, its description, checks, reviews, and its way to main so far.

use link::calls::pulls::{Act, Agent, Ask, Check, One, Pull, Read, Review, Row, Step};
use link::model::Conn;
use rune::{Cx, El, GridTrack, ScrollSpec, Tx, col, el, rich, row, text};

use super::list::{check_icon, checks_mark};
use super::words::{self, Tone};
use super::{Kept, Look, Name, council, open};
use crate::State as App;
use crate::glyph::{Glyph, glyph};
use crate::icons;
use crate::kit::{self, Button, Kind, dot, icon_button};
use crate::screens::chat::prose::{self, Ink};
use crate::screens::{Place, go};
use crate::theme::{self, QUICK, Theme, Weight, radius};

/// Passed checks fold away past this many, so the failing ones stay in sight.
const PASSED: usize = 5;
const STEPS: usize = 4;
/// The widest a page reads well.
const MEASURE: f32 = 720.0;

pub fn view(s: &App, cx: &Cx<App>, name: &Name, look: Look) -> El {
    let t = look.t;
    let live = matches!(s.conn, Conn::Live { .. });
    let held = s.open.as_ref().and_then(|b| s.screens.pulls.bots.get(b));
    let pull = held.and_then(|h| h.named(name));
    let page = col().key("pull").w_full().h_full();
    let number = match name {
        Name::Known(p) => p.number,
        Name::Number(n) => *n,
    };
    let Some(pull) = pull else {
        // Known by its number alone: the list has it or not.
        let read = held.is_some_and(|h| h.read);
        let says = match (read, live) {
            (true, _) => format!("#{number} isn’t in this bot"),
            (_, false) => format!("#{number} shows once you’re connected."),
            _ => format!("Loading #{number}…"),
        };
        return page.child(top(look, None)).child(note(t, says, None));
    };
    let kept = s.screens.pulls.kept(&pull);
    let one = kept.and_then(|k| k.one.as_deref());
    let failed = kept.is_some_and(|k| k.failed.is_some());
    let from = held.and_then(|h| h.row(&pull));
    // The list is read again more often than the page, and says less.
    let Some(r) = one.map(|o| &o.row).or(from) else {
        let (says, again) = if !live {
            (format!("#{number} shows once you’re connected."), false)
        } else if failed {
            (format!("Couldn’t load #{number}."), true)
        } else {
            (format!("Loading #{number}…"), false)
        };
        let retry = again.then(|| retry(look, &pull));
        return page.child(top(look, None)).child(note(t, says, retry));
    };
    let changes = held.is_some_and(|h| h.route.changes);
    let tools = tools(s, cx, r, one, changes, live);
    let page = page.child(top(look, Some(tools))).child(head(r, one, look));
    if changes {
        return page.child(super::diff::view(s, cx, &pull, one, look));
    }
    let rest = match one {
        Some(one) => rest(s, cx, r, one, kept.expect("one was read of it"), look),
        None if !live => vec![note(
            t,
            format!("The rest of #{number} shows once you’re connected."),
            None,
        )],
        None if failed => vec![note(
            t,
            format!("Couldn’t load the rest of #{number}."),
            Some(retry(look, &pull)),
        )],
        None => vec![note(t, "Loading…".into(), None).busy(true)],
    };
    let working = kept
        .filter(|k| words::open(r) && !k.agents.is_empty())
        .map(|k| at_work(s, &k.agents, look));
    let said = held.is_some_and(|h| h.host_error.is_some());
    let measure = col()
        .w_full()
        .max_w(MEASURE)
        .gap(24.0)
        .children(one.filter(|_| !said).and_then(|o| host_notice(t, r, o)))
        .child(summary(cx, r, one, live, look))
        .children(working)
        .children(rest);
    page.child(
        col()
            .key(format!("pull.page.{}#{}", pull.repo, pull.number))
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .scroll(ScrollSpec::default())
            .pt(16.0)
            .px(16.0)
            .pb(32.0)
            .child(measure),
    )
}

fn retry(look: Look, pull: &Pull) -> El {
    let pull = pull.clone();
    let again = move |s: &mut App, _: &mut Tx| {
        s.screens.pulls.keep(&pull).failed = None;
        s.send(Ask::Read(Read::One(pull.clone())).into());
    };
    Button::new(look.t, look.still, "pull.retry", "Retry", Kind::Secondary, again).build()
}

pub(super) fn note(t: &Theme, says: String, retry: Option<El>) -> El {
    row()
        .w_full()
        .flex_wrap()
        .items_center()
        .gap(8.0)
        .px(16.0).py(16.0)
        .role(if retry.is_some() { "alert" } else { "status" })
        .child(text(says).font(theme::md()).color(t.quiet).wrap())
        .children(retry)
}

fn top(look: Look, tools: Option<Vec<El>>) -> El {
    let back = |s: &mut App, tx: &mut Tx| open(s, None, tx);
    let back = Button::new(look.t, look.still, "pull.back", "All pull requests", Kind::Quiet, back)
        .icon(&icons::CHEVRON_LEFT);
    row()
        .w_full()
        .flex_wrap()
        .items_center()
        .min_h(32.0)
        .pt(4.0)
        .px(8.0)
        .child(back.build())
        .children(
            tools.map(|tools| {
            let row = row().items_center().justify_end().grow(1.0).gap(4.0);
            row.children(tools)
        }),
        )
}

fn tools(
    s: &App,
    cx: &Cx<App>,
    r: &Row,
    one: Option<&One>,
    changes: bool,
    live: bool,
) -> Vec<El> {
    let pull = r.pull();
    let mut all = Vec::new();
    if words::can_hurry(r) {
        let (on, of) = (!r.urgent, pull.clone());
        let (words, help) = if on {
            ("Mark urgent", words::MARK_URGENT)
        } else {
            ("Remove priority", words::UNMARK_URGENT)
        };
        let busy = s.screens.pulls.acting.contains(&pull);
        let hurry = move |s: &mut App, _: &mut Tx| {
            s.screens.pulls.acting.push(of.clone());
            s.send(Ask::Act(of.clone(), Act::Urgent(on)).into());
        };
        let hurry = kit::button(cx, "pull.urgent", words, Kind::Quiet, hurry);
        all.push(hurry.busy(busy).disabled(!live).build().help(help));
    }
    let toggle = move |s: &mut App, tx: &mut Tx| {
        super::changes(s, !changes, s.screens.pulls.side);
        tx.instant();
    };
    let kind = if changes { Kind::Secondary } else { Kind::Quiet };
    let count = one.and_then(|o| o.files).map(|n| {
        let style = theme::md().features("'tnum' 1");
        text(words::stat(n)).font(style).color(theme::of(cx).faint)
    });
    all.push(
        kit::button(cx, "pull.changes", "Changes", kind, toggle)
            .build()
            .children(count)
            .checked(changes)
            .help(if changes {
                "Back to the pull request"
            } else {
                "The files it changes, and their diff"
            }),
    );
    let url = r.url.clone();
    let words = format!("Open on {}", words::host(&r.repo));
    all.push(icon_button(
        cx,
        "pull.site",
        &icons::EXTERNAL_LINK,
        &words,
        28.0,
        move |_: &mut App, tx: &mut Tx| prose::open(&url, tx),
    ));
    all
}

/// A dot and a word: where something stands.
pub(super) fn chip(t: &Theme, tone: Tone, word: &str) -> El {
    let (mark, color) = match tone {
        Tone::NeedsYou => (t.warning, t.text),
        Tone::Failed => (t.danger, t.danger),
        Tone::Working => (t.text, t.quiet),
        Tone::Quiet => (t.quiet, t.quiet),
        Tone::Idle => (t.faint, t.quiet),
        Tone::Done => (t.success, t.quiet),
    };
    let style = if tone == Tone::NeedsYou {
        theme::xs().strong()
    } else {
        theme::xs()
    };
    row()
        .items_center()
        .gap(6.0)
        .child(dot(mark, 6.0))
        .child(text(word.to_string()).font(style).color(color).nowrap())
}

fn head(r: &Row, one: Option<&One>, look: Look) -> El {
    let t = look.t;
    let state = words::stands(r);
    let xs = theme::xs().features("'tnum' 1");
    let site = words::host(&r.repo);
    let of = if words::github(&r.repo) {
        format!("#{}", r.number)
    } else {
        format!("#{} · {site}", r.number)
    };
    let urgent = (r.urgent && words::open(r)).then(|| {
        let word = text("Urgent").font(theme::xs().medium()).color(t.text);
        word.focusable(true).help(words::URGENT)
    });
    let title = words::title(r).into_owned();
    col()
        .w_full()
        .gap(8.0)
        .pt(8.0)
        .px(16.0)
        .child(
            text(title.clone())
                .font(theme::lg().strong())
                .color(t.text)
                .wrap()
                .max_lines(3)
                .help_when_truncated(title)
                .selectable(true)
                .role("heading"),
        )
        .child(
            row()
                .flex_wrap()
                .items_center()
                .gaps(4.0, 12.0)
                .min_h(20.0)
                .child(chip(t, state.tone, &state.word))
                .children(urgent)
                .child(
                    text(of)
                        .font(xs)
                        .color(t.quiet)
                        .focusable(true)
                        .help(words::whereabouts(r, one)),
                )
                .children(one.and_then(|o| lines(t, o.added?, o.removed?))),
        )
}

/// "+120 −8", the added green and the removed red.
pub(super) fn lines(t: &Theme, added: u32, removed: u32) -> Option<El> {
    let added = format!("+{}", words::stat(added));
    let all = format!("{added} −{}", words::stat(removed));
    let n = added.len();
    let spans = vec![
        rune::Span::new(0, n).color(t.success),
        rune::Span::new(n + 1, all.len()).color(t.danger),
    ];
    let el = rich(all, spans).font(theme::xs().features("'tnum' 1"));
    Some(el.color(t.quiet).nowrap())
}

fn host_notice(t: &Theme, r: &Row, one: &One) -> Option<El> {
    let why = one.host_error.as_ref()?;
    let site = words::host(&r.repo);
    let says = if r.checks.is_some() {
        words::unanswered(std::iter::once(r), site)
    } else {
        format!("{site} couldn’t be reached, so the description, checks and files may be missing.")
    };
    Some(
        col()
            .gap(2.0)
            .role("status")
            .child(text(says).font(theme::sm()).color(t.warning).wrap())
            .child(kit::said(t, why, theme::xs(), t.quiet).wrap()),
    )
}

/// Where it is and what it waits on, then its facts. What the list's row doesn't settle is left open, never said to be
/// none.
fn summary(cx: &Cx<App>, r: &Row, one: Option<&One>, live: bool, look: Look) -> El {
    let t = look.t;
    let (state, is_open) = (words::stands(r), words::open(r));
    let verdict = words::council(r);
    let (style, color) = match state.tone {
        Tone::Failed => (theme::md().strong(), t.danger),
        Tone::NeedsYou => (theme::md().strong(), t.warning),
        Tone::Done => (theme::md(), t.success),
        _ => (theme::md(), t.text),
    };
    let queue = r.queue.as_ref();
    let yours = words::waits_on(queue) == Some(words::Waits::You);
    let stopped = verdict.as_ref().is_some_and(|c| c.verdict == "needs-you");
    // Waiting for you, who merges says why; a stopped review says it itself. Never the sentence twice.
    let why = queue
        .and_then(|q| q.reason.as_deref())
        .filter(|why| is_open && !yours && !stopped && !why.is_empty() && *why != state.sentence);
    let where_ = col()
        .w_full()
        .gap(2.0)
        .child(text(state.sentence.clone()).font(style).color(color).wrap())
        .children(why.map(|w| kit::said(t, w, theme::sm(), t.quiet).wrap().selectable(true)));

    let sm = |words: String, color| {
        text(words)
            .font(theme::sm().features("'tnum' 1"))
            .color(color)
            .wrap()
    };
    let unread = || sm("…".into(), t.quiet);
    let site = words::host(&r.repo);
    let mut facts: Vec<(&str, Vec<El>)> = Vec::new();

    let checks = match r.checks.as_ref().and_then(words::checks_word) {
        Some(all) => checks_mark(t, &all, theme::sm(), t.text),
        None if one.is_none() => unread(),
        None if r.checks.is_none() => sm(format!("Not known: {site} wasn’t reached."), t.quiet),
        None => sm("No checks.".into(), t.quiet),
    };
    facts.push(("Checks", vec![checks]));

    // What a closed one keeps of its reviews is only in its own read.
    let reviews = (one.is_some() || is_open)
        .then(|| words::reviews(r, one.map(|o| &o.reviews[..])))
        .flatten();
    let mut said = vec![match reviews {
        Some(h) => {
            let color = match h.tone {
                Tone::Failed => t.danger,
                Tone::NeedsYou => t.warning,
                _ => t.text,
            };
            sm(h.text, color)
        }
        None if one.is_none() => unread(),
        None => sm("None asked for.".into(), t.quiet),
    }];
    let assigned = one.and_then(|o| o.assigned.as_ref());
    let assigned = assigned.filter(|a| r.state == "open" && is_open && !a.reviewers.is_empty());
    said.extend(assigned.map(|a| super::reviewers::line(cx, r, a, live)));
    let label = if verdict.is_some() { "Review" } else { "Reviews" };
    facts.push((label, said));

    let rule = queue.and_then(|q| q.merge_rule.as_deref());
    if let Some(rule) = rule.filter(|r| !r.is_empty()) {
        facts.push(("Who merges", vec![sm(words::sentence(rule), t.text)]));
    }

    let mut by = vec![match words::author(&r.author, &r.repo) {
        Some(who) => sm(who, t.text),
        None if one.is_none() => unread(),
        None => sm("Not known.".into(), t.quiet),
    }];
    let asked = r.author.title.as_ref();
    by.extend(asked.filter(|a| !a.is_empty() && **a != r.title).map(|a| {
        text(format!("Asked to: {a}"))
            .font(theme::xs())
            .color(t.quiet)
            .wrap()
    }));
    facts.push(("Written by", by));

    let opened = words::when(r.created.0, look.now, look.h24);
    let then = match r.merged {
        Some(at) => format!(" · merged {}", words::when(at.0, look.now, look.h24)),
        None => format!(" · updated {}", words::when(r.updated.0, look.now, look.h24)),
    };
    let quiet = rune::Span::new(opened.len(), opened.len() + then.len()).color(t.quiet);
    let opened = rich(opened + &then, vec![quiet])
        .font(theme::sm().features("'tnum' 1"))
        .color(t.text)
        .wrap();
    facts.push(("Opened", vec![opened]));

    let last = facts.len() - 1;
    let mut grid = row()
        .w_full()
        .grid_columns(&[GridTrack::fit_content(160.0), GridTrack::fr(1.0)])
        .pt(13.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], t.hairline);
    for (i, (label, value)) in facts.into_iter().enumerate() {
        let under = if i == last { 0.0 } else { 8.0 };
        let label = text(label).font(theme::xs()).color(t.quiet).nowrap();
        grid = grid
            .child(
                row()
                    .h(20.0 + under)
                    .items_center()
                    .pr(24.0)
                    .pb(under)
                    .child(label),
            )
            .child(col().min_w(0.0).gap(2.0).pt(1.0).pb(under + 1.0).children(value));
    }
    col()
        .w_full()
        .gap(12.0)
        .py(13.0)
        .px(17.0)
        .radius(radius::CARD)
        .fill(t.raised)
        .border(1.0, t.hairline)
        .role("group")
        .label("Summary")
        .child(where_)
        .child(grid)
}

fn section(t: &Theme, title: &str, aside: Option<String>, body: Vec<El>) -> El {
    let aside = aside.filter(|a| !a.is_empty()).map(|a| {
        text(a)
            .font(theme::xs().features("'tnum' 1"))
            .color(t.quiet)
            .nowrap()
    });
    let title_ = text(title.to_string())
        .font(theme::sm().strong())
        .color(t.text)
        .role("heading");
    col()
        .w_full()
        .min_w(0.0)
        .gap(8.0)
        .role("group")
        .label(title)
        .child(row().items_center().gap(8.0).child(title_).children(aside))
        .children(body)
}

/// The agents at work on it now, its reviewers or a fixer: each opens its own.
fn at_work(s: &App, agents: &[Agent], look: Look) -> El {
    let t = look.t;
    let line = |a: &Agent| {
        let mark = match a.status.as_str() {
            "starting" | "working" | "stalled" => Glyph::Working,
            _ => Glyph::Queued,
        };
        let place = s.open.clone().map(|b| Place::Agent(b, a.id.clone()));
        let el = row()
            .key(format!("pull.agent.{}", a.id))
            .w_full()
            .items_center()
            .gap(8.0)
            .min_h(32.0)
            .px(8.0)
            .radius(radius::ROW)
            .child(glyph(t, mark, &a.id, 2.0))
            .child(
                text(a.title.clone())
                    .font(theme::sm())
                    .color(t.text)
                    .truncate()
                    .help_when_truncated(a.title.clone())
                    .grow(1.0)
                    .min_w(0.0),
            )
            .children(a.model.clone().map(|m| {
                text(m)
                    .font(theme::xs())
                    .color(t.quiet)
                    .nowrap()
            }));
        match place.filter(crate::screens::has) {
            Some(place) => el
                .role("link")
                .hover_fill(t.hover)
                .hover_motion(QUICK, QUICK)
                .focusable(true)
                .focus_ring(2.0, -2.0, t.focus)
                .on_press(move |s: &mut App, tx: &mut Tx| go(s, place.clone(), tx)),
            None => el,
        }
    };
    let rows = col().mx(-8.0).children(agents.iter().map(line));
    section(t, "At work on it now", None, vec![rows])
}

/// What only its own read says.
fn rest(s: &App, cx: &Cx<App>, r: &Row, one: &One, kept: &Kept, look: Look) -> Vec<El> {
    let t = look.t;
    let ink = Ink::page(t, &s.screens.chat.flips);
    let quiet = |says: &str| {
        text(says.to_string())
            .font(theme::sm())
            .color(t.quiet)
            .wrap()
    };
    let site = words::host(&r.repo);
    let id = format!("pull.{}#{}", r.repo, r.number);
    let mut all = Vec::new();

    let body = if kept.body.is_empty() {
        quiet("No description.")
    } else {
        prose::blocks(ink, &format!("{id}.body."), &kept.body, theme::md())
    };
    all.push(section(t, "Description", None, vec![body]));

    let aside = r.checks.as_ref().map(words::checks_all);
    let body = if one.checks.is_empty() && r.checks.is_none() {
        vec![quiet(&format!("Not known: {site} wasn’t reached."))]
    } else if one.checks.is_empty() {
        vec![quiet("No checks on this version.")]
    } else {
        checks(cx, r, &one.checks, kept.checks, look)
    };
    all.push(section(t, "Checks", aside, body));

    let verdict = words::council(r);
    if let Some(c) = &verdict {
        let round = format!("Round {} of {}", c.round, c.rounds);
        let body = council::view(s, r, c, kept, look);
        all.push(section(t, "Review", Some(round), vec![body]));
    }
    if !(verdict.is_some() && one.reviews.is_empty()) {
        let title = match verdict {
            Some(_) => format!("{site} reviews"),
            None => "Reviews".into(),
        };
        let n = one.reviews.len();
        let aside = (n > 1).then(|| n.to_string());
        let body = if n == 0 {
            quiet("No reviews yet.")
        } else {
            let each = one.reviews.iter().enumerate().map(|(i, v)| {
                let read = kept.reviews.get(i).map_or(&[][..], |b| b);
                let at = format!("{id}.review{i}.");
                review(ink, r, v, read, &at, look)
            });
            col().w_full().gap(16.0).role("list").children(each)
        };
        all.push(section(t, &title, aside, vec![body]));
    }
    if !one.history.is_empty() {
        let body = history(&one.history, kept.steps, look);
        all.push(section(t, "On its way to main", None, body));
    }
    all
}

fn unfold(look: Look, key: &str, words: String, set: fn(&mut Kept)) -> El {
    let press = move |s: &mut App, _: &mut Tx| super::with_open(s, set);
    let button = Button::new(look.t, look.still, key, words, Kind::Quiet, press);
    row().child(button.build())
}

fn checks(cx: &Cx<App>, r: &Row, all: &[Check], whole: bool, look: Look) -> Vec<El> {
    let t = look.t;
    let sorted = words::sorted(all);
    let first = sorted
        .iter()
        .position(|c| !matches!(c.state.as_str(), "failing" | "pending"));
    let cut = match first {
        Some(at) if !whole => (at + PASSED).min(sorted.len()),
        _ => sorted.len(),
    };
    let site = words::host(&r.repo);
    let line = |(i, c): (usize, &&Check)| {
        let says = words::check_word(c);
        let plain = says.tone == Tone::Done && says.text == "passed";
        let word = (!plain).then(|| {
            let color = if says.tone == Tone::Failed {
                t.danger
            } else {
                t.quiet
            };
            text(says.text.clone())
                .font(theme::xs())
                .color(color)
                .nowrap()
        });
        let took = words::took(c).map(|w| {
            row().min_w(38.0).justify_end().child(
                text(w)
                    .font(theme::xs().features("'tnum' 1"))
                    .color(t.faint)
                    .nowrap(),
            )
        });
        let site = c.url.clone().map(|url| {
            icon_button(
                cx,
                format!("pull.check.{i}"),
                &icons::EXTERNAL_LINK,
                format!("Open {} on {site}", c.name),
                28.0,
                move |_: &mut App, tx: &mut Tx| prose::open(&url, tx),
            )
        });
        row()
            .w_full()
            .items_center()
            .gap(8.0)
            .min_h(if i == 0 { 32.0 } else { 33.0 })
            .pl(12.0)
            .pr(4.0)
            .border_sides([if i == 0 { 0.0 } else { 1.0 }, 0.0, 0.0, 0.0], t.hairline)
            .role("listitem")
            .child(check_icon(t, says.tone).label(says.text.clone()))
            .child(
                text(c.name.clone())
                    .font(theme::sm().features("'calt' 0, 'liga' 0"))
                    .color(t.text)
                    .truncate()
                    .help_when_truncated(c.name.clone())
                    .selectable(true)
                    .grow(1.0)
                    .min_w(0.0),
            )
            .children(word)
            .children(took)
            .children(site)
    };
    let list = col()
        .w_full()
        .px(1.0)
        .py(1.0)
        .radius(radius::CARD)
        .border(1.0, t.hairline)
        .role("list")
        .children(sorted[..cut].iter().enumerate().map(line));
    let more = (cut < sorted.len()).then(|| {
        let words = format!("Show {} more", sorted.len() - cut);
        unfold(look, "pull.checks.more", words, |k| k.checks = true)
    });
    std::iter::once(list).chain(more).collect()
}

fn review(
    ink: Ink,
    r: &Row,
    v: &Review,
    read: &[crate::screens::chat::markdown::Block],
    id: &str,
    look: Look,
) -> El {
    let t = look.t;
    let (verdict, found) = (words::verdict(v), words::found(v));
    let blocked = v.blocking.is_some_and(|n| n > 0);
    let mut when = words::when(v.at.0, look.now, look.h24);
    if !v.current {
        when += " · an earlier version";
    }
    let head = row()
        .w_full()
        .flex_wrap()
        .items_center()
        .gaps(2.0, 8.0)
        .child(
            text(words::reviewer(v, &r.repo))
                .font(theme::sm().strong())
                .color(t.text),
        )
        .child(chip(t, verdict.tone, &verdict.text))
        .children((!found.is_empty()).then(|| {
            text(found)
                .font(theme::xs())
                .color(if blocked { t.danger } else { t.quiet })
        }))
        .child(
            // At the line's end, on whichever line it falls.
            row().grow(1.0).justify_end().child(
                text(when)
                    .font(theme::xs().features("'tnum' 1"))
                    .color(t.quiet)
                    .nowrap(),
            ),
        );
    let body = (!read.is_empty()).then(|| {
        row()
            .w_full()
            .min_w(0.0)
            .pl(12.0)
            .border_sides([0.0, 0.0, 0.0, 2.0], t.hairline)
            .child(prose::blocks(ink, id, read, theme::md()))
    });
    col()
        .w_full()
        .min_w(0.0)
        .gap(8.0)
        .role("listitem")
        .opacity(if v.current { 1.0 } else { 0.72 })
        .child(head)
        .children(body)
}

/// Its way to main: newest first, a dot per move on one thin line.
fn history(steps: &[Step], whole: bool, look: Look) -> Vec<El> {
    let t = look.t;
    let known: Vec<_> = steps
        .iter()
        .filter_map(|s| Some((s.at.0, words::step(&s.to)?)))
        .collect();
    let cut = if whole { known.len() } else { known.len().min(STEPS) };
    let line = |(i, (at, says)): (usize, &(i64, &str))| {
        let (first, last) = (i == 0, i + 1 == cut);
        let color = if first { t.text } else { t.quiet };
        let rail = match (first, last) {
            (true, true) => None,
            (true, false) => Some((9.0, 19.0)),
            (false, true) => Some((0.0, 9.0)),
            (false, false) => Some((0.0, 28.0)),
        };
        let rail = rail.map(|(from, high)| {
            el().absolute(3.0, from).w(1.0).h(high).fill(t.hairline)
        });
        row()
            .w_full()
            .h(28.0)
            .items_center()
            .pb(8.0)
            .gap(12.0)
            .pl(16.0)
            .role("listitem")
            .children(rail)
            .child(
                dot(if first { t.text } else { t.border }, 7.0).absolute(0.0, 6.0),
            )
            .child(text(says.to_string()).font(theme::sm()).color(color))
            .child(el().grow(1.0))
            .child(
                text(words::when(*at, look.now, look.h24))
                    .font(theme::xs().features("'tnum' 1"))
                    .color(t.faint)
                    .nowrap(),
            )
    };
    let list = col()
        .w_full()
        .role("list")
        .children(known[..cut].iter().enumerate().map(line));
    let more = (cut < known.len()).then(|| {
        let words = format!("Show {} earlier", known.len() - cut);
        unfold(look, "pull.steps.more", words, |k| k.steps = true)
    });
    std::iter::once(list).chain(more).collect()
}
