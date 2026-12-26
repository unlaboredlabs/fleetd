//! What needs you, over the message box: how many approvals and secrets the bot waits on, else the questions of its
//! newest message, and Show goes to them, one a press. Else why it is blocked, else what there is to look at.

use link::calls::approvals::{About, Item};
use link::calls::{admin, plan};
use link::model::{Author, Block, BotId, Conn, Look as LookAt, Message, Part, Turn, Wants};
use rune::{Color, El, Tx, row, text};

use super::{LIST, Look, Row, capsule};
use crate::State;
use crate::icons;
use crate::kit::icon_button;
use crate::screens::settings::{Page, pages};
use crate::screens::{self, Offer, Place, Screen};
use crate::screens::palette::Group;
use crate::theme::{self, QUICK, Theme, Weight};
use crate::words;

const SHOW: &str = "Show what the bot is waiting on";

#[derive(Debug, PartialEq)]
struct Waiting {
    what: String,
    /// The messages it is about, in the chat's order.
    at: Vec<String>,
    /// Questions may be hidden until there is a new one; an approval stops the bot until it is given.
    questions: bool,
}

fn many(n: usize, one: &str) -> String {
    format!("{n} {one}{}", if n == 1 { "" } else { "s" })
}

/// The loaded cards by what they ask, and how many more there are of each kind.
fn counted(items: &[&Item], approvals: usize, mut secrets: usize, memory: usize) -> String {
    let (mut inputs, mut sign_ins) = (0, 0);
    let mut kinds = vec![None; approvals];
    for item in items {
        match &item.about {
            About::Secret { field: None, .. } => secrets += 1,
            About::Secret { .. } => inputs += 1,
            About::SignIn { .. } => sign_ins += 1,
            About::Command(_) => kinds.push(Some("command")),
            About::Bot(_) => kinds.push(Some("new bot")),
            _ => kinds.push(None),
        }
    }
    let approve = match kinds.first() {
        None => String::new(),
        Some(Some(kind)) if kinds.iter().all(|k| *k == Some(kind)) => {
            format!("{} to approve", many(kinds.len(), kind))
        }
        Some(_) => format!("{} to approve", kinds.len()),
    };
    let count = |n: usize, one: &str, end: &str| match n {
        0 => String::new(),
        n => format!("{} {end}", many(n, one)),
    };
    let all = [
        approve,
        count(memory, "memory line", "to keep or not"),
        count(sign_ins, "sign-in", "to fill in"),
        count(inputs, "secure input", "to enter"),
        count(secrets, "secret", "to enter"),
    ];
    all.into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(", ")
}

/// The questions in a bubble's words: its list's items that ask, else one for a line that ends in a question.
pub(crate) fn questions(words: &str, asks: bool) -> usize {
    let mark = |line: &str| {
        line.split_whitespace()
            .any(|w| w.trim_end_matches(['*', '_', '`', ')', '"']).ends_with('?'))
    };
    let item = |line: &str| {
        let digits = line.trim_start_matches(|c: char| c.is_ascii_digit());
        let numbered = (1..=2).contains(&(line.len() - digits.len()));
        (numbered && digits.starts_with(['.', ')']))
            || ["- ", "* ", "+ "].iter().any(|b| line.starts_with(b))
    };
    let lines = || words.lines().map(str::trim);
    let items = lines().filter(|l| item(l) && mark(l)).count();
    if items > 0 {
        return items;
    }
    if asks {
        return usize::from(!words.trim().is_empty());
    }
    let code = words.trim_start().starts_with("```");
    let ends = |l: &str| {
        !l.starts_with(['>', '|'])
            && l.trim_end_matches(['*', '_', '`', ')', '"', ' ']).ends_with('?')
    };
    usize::from(!code && lines().any(ends))
}

/// How much a message asks, but for its parts that were answered.
fn asked(m: &Message, answered: impl Fn(usize) -> bool) -> usize {
    let cards = |p: &&Part| matches!(p.block, Some(Block::Ask { .. }));
    let open = || m.parts.iter().enumerate().filter(|(i, _)| !answered(*i)).map(|(_, p)| p);
    if m.parts.iter().any(|p| cards(&p)) {
        let waits = |p: &&Part| {
            !p.dismissed && !matches!(&p.block, Some(Block::Ask { answered: Some(_), .. }))
        };
        return open().filter(cards).filter(waits).count();
    }
    if m.parts.is_empty() {
        return if answered(0) { 0 } else { questions(&m.text, false) };
    }
    let words = open().filter(|p| p.block.is_none());
    words.map(|p| questions(&p.text, p.asks)).sum()
}

/// What waits on me, of this kind and not loaded: a card that is goes by its own state, which may be newer.
fn elsewhere(s: &State, kind: Wants) -> impl Iterator<Item = &str> {
    let all = turn(s).map_or(&[][..], |t| &t.open);
    let unloaded = |id: &str| !s.messages.iter().any(|m| m.id == id);
    all.iter()
        .filter(move |o| o.kind == kind && to_me(s, o.person.as_deref()) && unloaded(&o.message))
        .map(|o| &*o.message)
}

/// What waits on a teammate shows in the chat, not here.
fn to_me(s: &State, person: Option<&str>) -> bool {
    person.is_none_or(|p| s.me.id.is_empty() || p == s.me.id)
}

fn turn(s: &State) -> Option<&Turn> {
    s.turns.get(s.open.as_ref()?)
}

fn waiting(s: &State, now: i64, h24: bool) -> Option<Waiting> {
    let open = |m: &&Message| {
        // An import is no request of its bot's: it waits in its message alone.
        let asks = |item: &Item| !item.imports() && s.cards.waits(item);
        m.card.as_deref().is_some_and(asks) && to_me(s, m.whom.as_deref())
    };
    let cards: Vec<&Message> = s.messages.iter().filter(open).collect();
    // A line of the bot's memory is asked of each admin: the one for me, loaded or not.
    let memory = turn(s).map_or(&[][..], |t| &t.open).iter();
    let memory = memory.filter(|o| o.kind == Wants::Memory && o.person.as_deref() == Some(&*s.me.id));
    let memory: Vec<&str> = memory.map(|o| &*o.message).collect();
    // The rest of the workspace's list is of older pages.
    let mut at: Vec<&str> = elsewhere(s, Wants::Approval).collect();
    let approvals = at.len();
    at.extend(elsewhere(s, Wants::Secret));
    let secrets = at.len() - approvals;
    at.extend(cards.iter().map(|m| &*m.id));
    at.extend(&memory);
    if !at.is_empty() {
        let items: Vec<&Item> = cards.iter().filter_map(|m| m.card.as_deref()).collect();
        return Some(Waiting {
            what: counted(&items, approvals, secrets, memory.len()),
            at: at.into_iter().map(Into::into).collect(),
            questions: false,
        });
    }
    // Only a bot that says it waits: a question in passing asks nothing of you.
    if !super::open_bot(s).is_some_and(|b| b.needs_you) {
        return None;
    }
    // No further back than messages are missing: one of them may have answered.
    let whole = s.screens.chat.gaps.last().copied().unwrap_or(0);
    let known = s.messages.iter().rev().take_while(|m| m.seq == 0 || m.seq > whole);
    let mut answered = Vec::new();
    let mut import = false;
    for m in known {
        // The hub takes an import's words for a question of its bot's.
        import |= m.card.as_ref().is_some_and(|c| c.imports());
        match (&m.author, &m.reply_to) {
            // An answer to one bubble answers that one, whoever gave it.
            (Author::Human, Some(q)) => {
                answered.push((&*q.id, q.part as usize));
                continue;
            }
            (Author::Human, None) if m.mine => return None,
            (Author::Lead, _) if m.relay.is_none() && to_me(s, m.whom.as_deref()) => {}
            _ => continue,
        }
        let n = asked(m, |part| answered.contains(&(&*m.id, part)));
        if n > 0 {
            let when = match words::day(now) - words::day(m.at) {
                0 => format!("at {}", words::clock(m.at, h24)),
                _ => words::day_line(m.at, now, h24),
            };
            return Some(Waiting {
                what: format!("{}, asked {when}", many(n, "question")),
                at: vec![m.id.clone()],
                questions: true,
            });
        }
    }
    // Only a page that isn't loaded can hold what it waits for. A stop waits for no reply, and says itself what for.
    let stopped = super::open_bot(s).is_some_and(|b| b.stopped);
    (!import && !stopped && s.screens.chat.heard && (s.more || whole > 0)).then(|| Waiting {
        what: "a reply".into(),
        at: Vec::new(),
        questions: false,
    })
}

fn next(s: &mut State, at: &[String], tx: &mut Tx) {
    let shown = s.screens.chat.shown.as_ref();
    let was = shown.and_then(|id| at.iter().position(|a| a == id));
    let to = was.map_or(0, |i| (i + 1) % at.len());
    s.screens.chat.shown = Some(at[to].clone());
    s.screens.chat.goto = Some(at[to].clone());
    super::goto(s, tx);
}

/// How long a message to look at waits to be: past it, it fades by itself.
const FADES: i64 = 24 * 60 * 60 * 1000;
/// In view this long, a message has been looked at.
const SEEN: f64 = 1.0;

fn looks(s: &State, now: i64) -> impl Iterator<Item = &LookAt> {
    let all = turn(s).map_or(&[][..], |t| &t.looks);
    all.iter().filter(move |l| now - l.at < FADES && !s.screens.chat.looked_at.contains(l))
}

/// It was seen, or put aside unseen: it goes at once.
fn done(s: &mut State, look: LookAt, aside: bool) {
    let Some(bot) = s.open.clone() else {
        return;
    };
    s.screens.chat.looked_at.push(look.clone());
    s.send(plan::Ask::Look { bot, look, aside }.into());
}

/// The workspace doesn't know it: it waits again.
pub(crate) fn unseen(s: &mut State, look: &LookAt) {
    let chat = &mut s.screens.chat;
    chat.looked_at.retain(|l| l != look);
    if !chat.refused.contains(look) {
        chat.refused.push(look.clone());
    }
}

fn look(s: &mut State, look: LookAt, tx: &mut Tx) {
    s.screens.chat.goto = Some(look.message.clone());
    super::goto(s, tx);
    done(s, look, false);
}

/// Whether one to look at is among these rows.
pub(super) fn among(s: &State, seen: &std::ops::Range<usize>) -> bool {
    in_sight(s, seen).is_some()
}

fn in_sight<'a>(s: &'a State, seen: &std::ops::Range<usize>) -> Option<(&'a LookAt, usize)> {
    let refused = &s.screens.chat.refused;
    let mut all = looks(s, crate::now()).filter(|l| !refused.contains(l)).peekable();
    all.peek()?;
    let rows = s.screens.chat.rows.get(seen.start..seen.end.min(s.screens.chat.rows.len()))?;
    let at = |l: &LookAt| {
        rows.iter().position(|r| {
            matches!(*r, Row::Message { at, .. } | Row::Card(at) if s.messages.get(at).is_some_and(|m| m.id == l.message))
        })
    };
    all.find_map(|l| Some((l, seen.start + at(l)?)))
}

/// One that stands in view for a moment is seen, with nothing pressed. Asked of the layout only while there is one.
pub(super) fn tick(s: &mut State, now: f64, tx: &mut Tx) {
    let chat = &s.screens.chat;
    let on = chat.attended.get() && screens::shown(s) == Screen::Chat;
    let found = in_sight(s, &chat.sight).filter(|_| on);
    let Some((look, row)) = found.map(|(l, i)| (l.clone(), super::row_key(s, i))) else {
        s.screens.chat.looking = None;
        return;
    };
    // Until its second is up there is nothing new to ask.
    if matches!(&chat.looking, Some((was, since)) if *was == look && now - since < SEEN - 0.01) {
        return;
    }
    let list = format!("{LIST}.{}", s.open.as_ref().map(ToString::to_string).unwrap_or_default());
    // Asked for side by side: a read within a read waits for a frame of its own, and each would ask for the next.
    let view = std::rc::Rc::new(std::cell::Cell::new(None));
    let of = view.clone();
    tx.read_layout(list, move |_: &mut State, view, _: &mut Tx| of.set(view));
    tx.read_layout(row, move |s: &mut State, at, tx: &mut Tx| {
        let (Some(view), Some(at)) = (view.get(), at) else {
            return;
        };
        let chat = &mut s.screens.chat;
        let shows = (at[1] + at[3]).min(view[1] + view[3]) - at[1].max(view[1]);
        if shows < at[3].min(view[3]) / 2.0 {
            chat.looking = None;
        } else if matches!(&chat.looking, Some((was, _)) if *was == look) {
            chat.looking = None;
            done(s, look, false);
        } else {
            chat.looking = Some((look, now));
            tx.wake_at_key(crate::wake::LOOK, now + SEEN);
        }
    });
}

fn offered(id: &str, title: &str, also: &'static [&'static str], run: impl Fn(&mut State, &mut Tx) + 'static) -> Offer {
    Offer {
        id: id.into(),
        title: title.into(),
        detail: String::new(),
        group: Group::Actions,
        also,
        run: std::rc::Rc::new(move |s, tx| {
            s.turn(Screen::Chat);
            run(s, tx);
        }),
    }
}

/// Its buttons, as rows of the palette.
pub(super) fn offers(s: &State) -> Vec<Offer> {
    let at = waiting(s, 0, false).map(|w| w.at).filter(|at| !at.is_empty());
    let waits = at.map(|at| {
        offered("chat.showWaiting", SHOW, &["question", "approve", "answer"], move |s, tx| next(s, &at, tx))
    });
    let first = looks(s, crate::now()).next().cloned();
    let first = first.map(|it| {
        let run = move |s: &mut State, tx: &mut Tx| look(s, it.clone(), tx);
        offered("chat.showLook", "Show the next message to look at", &["nudge", "try"], run)
    });
    waits.into_iter().chain(first).collect()
}

/// Whether money is what stops it, an admin is told: the bill is read when the bot is newly blocked, or opened so.
/// Not before the workspace has said who they are.
pub(super) fn wanted(s: &mut State) {
    let told = pages::admin(s) && pages::cloud(s);
    let why = turn(s).and_then(|t| t.blocked.as_ref()).filter(|_| told);
    if why == s.screens.chat.billed.as_ref() {
        return;
    }
    let why = why.cloned();
    if why.is_some() {
        s.send(admin::Ask::Read(admin::What::Billing).into());
    }
    s.screens.chat.billed = why;
}

/// Which chat is open: another workspace may have a bot of the same id.
fn here(s: &State) -> Option<(String, BotId)> {
    Some((s.workspace.clone(), s.open.clone()?))
}

/// Whether all of it is on show over the message box: a line that points to what you look at only asks twice.
fn in_view(s: &State, cx: &rune::Cx<State>, at: &[String]) -> bool {
    let list = format!("{LIST}.{}", s.open.as_ref().map(ToString::to_string).unwrap_or_default());
    let (Some([_, y, _, h]), Some([_, dock])) = (cx.layout(&list), cx.layout_size(super::DOCK)) else {
        return false;
    };
    let (top, end) = (y, y + h - dock);
    let shows = |id: &String| {
        let row = s.screens.chat.rows.iter().position(|r| {
            matches!(*r, Row::Message { at, .. } | Row::Card(at) if s.messages.get(at).is_some_and(|m| m.id == *id))
        });
        // The view runs again as it comes and goes, not on every frame of a scroll.
        row.and_then(|i| {
            cx.window_layout_with(&super::row_key(s, i), move |[_, y, _, h]| {
                (y + h).min(end) - y.max(top) >= h.min(end - top) / 2.0
            })
        })
        .unwrap_or(false)
    };
    !at.is_empty() && at.iter().all(shows)
}

/// Over the message box, one at a time: what waits on you, else why the bot can't go on, else what there is to look at.
pub(super) fn pill(s: &State, cx: &mut rune::Cx<State>, l: &Look) -> Option<El> {
    if let Some(waiting) = waiting(s, l.now, l.h24) {
        let hid = here(s).and_then(|chat| s.screens.chat.hidden.get(&chat));
        let hidden = waiting.questions && hid == waiting.at.first();
        if !hidden && !in_view(s, cx, &waiting.at) {
            return Some(waits(s, cx, l, waiting));
        }
    }
    blocked(s, l).or_else(|| to_look(s, l))
}

/// The capsule: what it is, more on it, and what can be done.
fn says(l: &Look, key: &'static str, head: &str, tint: Color, more: String) -> El {
    let t = l.t;
    let more = (!more.is_empty()).then(|| small(t, more.clone()).truncate().shrink());
    capsule(t, row())
        .key(key)
        .h(28.0)
        .px(12.0)
        .gap(8.0)
        .shrink()
        .min_w(0.0)
        .role("status")
        .child(
            row()
                .shrink()
                .min_w(0.0)
                .gap(4.0)
                .child(text(head.to_string()).font(theme::xs().medium()).color(tint).nowrap())
                .children(more),
        )
}

fn small(t: &Theme, words: String) -> El {
    text(words).font(theme::xs()).color(t.quiet).nowrap()
}

fn does(t: &Theme, key: &'static str, says: &str, label: String, run: impl Fn(&mut State, &mut Tx) + 'static) -> El {
    row()
        .key(key)
        .role("button")
        .label(label)
        .focusable(true)
        .cursor(rune::Cursor::Pointer)
        .h(28.0)
        .items_center()
        .hover_motion(QUICK, QUICK)
        .on_press(run)
        .child(text(says.to_string()).font(theme::xs().medium()).color(t.link))
}

fn waits(s: &State, cx: &mut rune::Cx<State>, l: &Look, waiting: Waiting) -> El {
    let t = l.t;
    let of = waiting.at.len();
    let shown = s.screens.chat.shown.as_ref().and_then(|id| waiting.at.iter().position(|a| a == id));
    let which = shown.filter(|_| of > 1).map(|i| format!("{} of {of}", i + 1));
    let label = format!("Waiting on you: {}", waiting.what);
    let hide = waiting.questions.then(|| {
        let (chat, id) = (here(s), waiting.at[0].clone());
        icon_button(cx, "waiting.hide", &icons::X, "Hide until there’s a new question", 20.0, move |s: &mut State, _: &mut Tx| {
            s.screens.chat.hidden.extend(chat.clone().map(|chat| (chat, id.clone())));
        })
        .help("Hide until there’s a new question")
        .mr(-8.0)
    });
    let at = waiting.at;
    let show = (of > 0).then(|| does(t, "waiting.show", "Show", SHOW.into(), move |s, tx| next(s, &at, tx)));
    says(l, "waiting", "Waiting on you:", t.text, waiting.what)
        .label(label)
        .children(which.map(|w| small(t, w)))
        .children(show)
        .children(hide)
}

/// Why the bot can't go on, before you write to it in vain, and what would help. A bot at work or held says it itself.
fn blocked(s: &State, l: &Look) -> Option<El> {
    let t = l.t;
    let live = matches!(s.conn, Conn::Live { .. });
    let turn = turn(s).filter(|t| live && t.held.is_none())?;
    let why = turn.blocked.clone().filter(|_| !super::open_bot(s).is_some_and(|b| b.working))?;
    let admin = pages::admin(s);
    // A model, a plan or credits is the way out, whatever a machine of theirs does.
    let fix = turn.fix.as_deref().unwrap_or_default();
    let (connect, switch_on) = (fix == "connect_model", fix == "switch_on_model");
    let model = connect || switch_on;
    // Where fleetd's computers took over, its own machine is no obstacle.
    let mut own = s.machines.iter().filter(|m| !m.agents_mac && !m.runner).peekable();
    let alone = own.peek().is_none();
    let down = own.find(|m| m.status != "online" && s.open.as_ref().is_some_and(|b| b.machine == m.id));
    let down = down.filter(|_| admin && !turn.moved && !model && fix != "billing").map(|m| m.id.clone());
    let head = if why.is_empty() { "Blocked" } else { "Blocked:" };
    let label = format!("{head} {why}");
    let opens = |id: String| {
        move |s: &mut State, tx: &mut Tx| {
            screens::go(s, Place::Settings(Page::Machines), tx);
            screens::machines::show(s, &id);
        }
    };
    let page = |to: Page| move |s: &mut State, tx: &mut Tx| screens::go(s, Place::Settings(to), tx);
    let resume = |machine: String| {
        let going = screens::admin::resuming(s, &machine);
        let label = if going { "Resuming…" } else { "Resume" };
        let press = move |s: &mut State, _: &mut Tx| screens::admin::resume(s, &machine);
        does(t, "blocked.resume", label, label.into(), press).disabled(going)
    };
    let button = |key, says: &str, to| does(t, key, says, says.into(), page(to));
    let paid = admin && down.is_none() && !model && screens::admin::unpaid(s);
    Some(
        says(l, "blocked", head, t.danger, why)
            .label(label.trim_end().to_string())
            .children(turn.paused.clone().map(resume))
            .children(down.map(|id| does(t, "blocked.machine", "Open machine", "Open machine".into(), opens(id))))
            .children(connect.then(|| button("blocked.connect", "Connect", Page::Models)))
            .children((admin && switch_on).then(|| button("blocked.models", "AI & models", Page::Models)))
            .children(paid.then(|| button("blocked.billing", "Billing", Page::Billing)))
            .children((paid && alone).then(|| button("blocked.add", "Add a machine", Page::Machines))),
    )
}

fn to_look(s: &State, l: &Look) -> Option<El> {
    let all: Vec<&LookAt> = looks(s, l.now).collect();
    let first = (*all.first()?).clone();
    let (head, reason) = (format!("{} to look at:", all.len()), first.reason.clone());
    let aside = first.clone();
    Some(
        says(l, "looks", &head, l.t.text, reason.clone())
            .label(format!("{head} {reason}"))
            .child(does(l.t, "looks.show", "Show", format!("Show: {reason}"), move |s, tx| look(s, first.clone(), tx)))
            .child(does(l.t, "looks.aside", "Dismiss", format!("Dismiss: {reason}"), move |s, _| {
                done(s, aside.clone(), true);
            })),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_what_is_asked() {
        assert_eq!(questions("1. Copy link?\n2. Headline (\"40×\")?\nRec: as is.", false), 2);
        assert_eq!(questions("Done. Ship it?", false), 1);
        assert_eq!(questions("Is it? It is.", false), 0);
        assert_eq!(questions("```\nwhat?\n```", false), 0);
        assert_eq!(questions("Pick one", true), 1);
    }
}
