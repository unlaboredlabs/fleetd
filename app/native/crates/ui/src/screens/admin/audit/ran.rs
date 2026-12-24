//! What a bot did without asking, newest first: the same again and again is one row. The newest few, and behind "Show
//! all" the rest in a list of its own height, which reads what is older as it nears its end.

use link::calls::admin::Ask;
use link::calls::admin::audit::{Allowed, Leave, Ran};
use link::calls::approvals::hidden::marked;
use link::model::{Bot, BotId, Trouble};
use rune::{Cx, El, ScrollPos, ScrollSpec, Tx, col, row, text};

use super::super::{boxed, usage::tnum};
use super::{in_chat, table};
use crate::State as App;
use crate::kit::menu::{Item, item};
use crate::kit::{self, Kind};
use crate::screens::settings::parts::{self, Kept, Tone, list, live, notice, said, setting};
use crate::theme;

/// Rows before "Show all".
const SHOWN: usize = 5;
/// The whole list's height, and how near its end the next page is read.
const TALL: f32 = 420.0;
const NEAR: f32 = 160.0;
const HINT: &str = "Actions the checker let through, or that ran because the bot never asks, newest first, with the reason. Show in chat takes you to each one in the chat.";

#[derive(Default)]
pub struct Mine {
    /// The newest of it, of `of`'s.
    pub kept: Kept<Ran>,
    pub of: Option<BotId>,
    /// The link knows it since the page opened.
    pub told: bool,
    pub pick: Option<BotId>,
    all: Option<All>,
}

/// All of it as far as it is read, from what was the newest when it was opened.
struct All {
    ran: Ran,
    busy: bool,
    trouble: Option<Trouble>,
}

impl Mine {
    /// What was read is another bot's than the one shown from now on.
    pub fn other(&mut self) {
        *self = Mine { pick: self.pick.take(), ..Mine::default() };
    }

    pub fn closed(self) -> Mine {
        Mine { kept: self.kept, of: self.of, ..Mine::default() }
    }

    pub fn older(&mut self, got: Result<Ran, Trouble>) {
        let Some(all) = self.all.as_mut().filter(|a| a.busy) else {
            return;
        };
        all.busy = false;
        match got {
            Ok(more) => {
                all.ran.log.extend(more.log);
                all.ran.older = more.older;
            }
            Err(why) => all.trouble = Some(why),
        }
    }
}

fn sorted(s: &App) -> Vec<&Bot> {
    let mut all: Vec<_> = s.bots.iter().collect();
    all.sort_by_key(|b| b.title.to_lowercase());
    all
}

/// The one picked here, else the filter's, else the first by name.
pub fn bot(s: &App) -> Option<&Bot> {
    let all = sorted(s);
    let mine = &s.screens.admin.audit;
    let picked = all.iter().find(|b| Some(&b.id) == mine.ran.pick.as_ref());
    let named = || all.iter().find(|b| Some(&b.id.project) == mine.filter.bot.as_ref());
    picked.or_else(named).or(all.first()).copied()
}

pub fn card(s: &App, cx: &Cx<App>) -> Option<El> {
    let bot = bot(s)?;
    let mine = &s.screens.admin.audit.ran;
    let mut card = parts::card(cx, "Ran without asking").reveal("audit.approved");
    let several = s.bots.len() > 1;
    if several {
        let label = "Bot whose actions ran without asking";
        let pick = boxed(cx, "audit.ran.bot", label, &bot.title, true, picks);
        card = card.aside(pick.w(200.0).justify_between());
    }
    let title = if several { "Newest first" } else { &bot.title };
    let what = format!("what {} did", bot.title);
    let rows = mine.kept.view(s, cx, &what, super::again, |it| vec![log(s, cx, &bot.id, title, it)]);
    Some(card.children(rows).into())
}

fn picks(s: &App) -> Vec<Item> {
    let now = bot(s).map(|b| &b.id);
    let one = |b: &Bot| {
        let id = b.id.clone();
        let press = move |s: &mut App, _: &mut Tx| s.screens.admin.audit.ran.pick = Some(id.clone());
        item(b.title.clone(), press).checked(Some(&b.id) == now).into()
    };
    sorted(s).into_iter().map(one).collect()
}

/// Runs of the same, as the newest of each and how many it stands for.
fn fold(log: &[Allowed]) -> Vec<(&Allowed, usize)> {
    let same = |a: &Allowed, b: &Allowed| a.what == b.what && a.by == b.by;
    log.chunk_by(same).map(|run| (&run[0], run.len())).collect()
}

fn log(s: &App, cx: &Cx<App>, bot: &BotId, title: &str, first: &Ran) -> El {
    let out = setting(cx, title).hint(HINT);
    if first.log.is_empty() {
        return out.line("Nothing yet.").into();
    }
    let rows = fold(&first.log);
    let all = s.screens.admin.audit.ran.all.as_ref();
    let out = if rows.len() > SHOWN || first.older.is_some() {
        let words = match (all, first.total) {
            (Some(_), _) => "Show fewer".into(),
            (None, Some(n)) => format!("Show all {n}"),
            (None, None) => "Show all".into(),
        };
        let button = kit::button(cx, "audit.ran.all", words, Kind::Quiet, flip);
        out.control(button.build().expanded(all.is_some()).mr(-10.0))
    } else {
        out
    };
    let few = |rows: Vec<(&Allowed, usize)>| {
        list("Ran without asking", rows.into_iter().map(|(e, n)| one(cx, bot, e, n)))
    };
    let Some(all) = all else {
        return out.below(few(rows.into_iter().take(SHOWN).collect())).into();
    };
    let older = all.ran.older.map(|_| {
        let words = if all.busy { "Loading…" } else { "Show older" };
        let button = kit::button(cx, "audit.ran.older", words, Kind::Quiet, older);
        let button = button.disabled(all.busy || !live(s)).build().ml(-10.0);
        row().py(4.0).child(button)
    });
    let why = all.trouble.as_ref().map(|why| notice(cx, Tone::Danger, said(why), None));
    let whole = col()
        .key("audit.ran.list")
        .w_full()
        .max_h(TALL)
        .scroll(ScrollSpec { stick_bottom: false })
        .on_scroll_offset_state(|s: &mut App, at: ScrollPos, tx: &mut Tx| {
            let all = s.screens.admin.audit.ran.all.as_ref();
            let ready = all.is_some_and(|a| a.trouble.is_none() && !a.busy && a.ran.older.is_some());
            if ready && live(s) && at.offset[1] + NEAR >= at.max[1] {
                older_of(s);
            } else {
                tx.live_only();
            }
        })
        .child(few(fold(&all.ran.log)))
        .children(why)
        .children(older);
    out.below(whole).into()
}

fn flip(s: &mut App) {
    let mine = &mut s.screens.admin.audit.ran;
    mine.all = match (&mine.all, &mine.kept.last) {
        (None, Some(first)) => Some(All { ran: first.clone(), busy: false, trouble: None }),
        _ => None,
    };
}

fn older(s: &mut App) {
    older_of(s);
}

fn older_of(s: &mut App) {
    let Some(all) = s.screens.admin.audit.ran.all.as_mut().filter(|a| !a.busy) else {
        return;
    };
    if let Some(before) = all.ran.older {
        (all.busy, all.trouble) = (true, None);
        s.send(Ask::Older(before).into());
    }
}

/// Why nobody was asked: the checker's reason, or that the bot never asks.
fn why(e: &Allowed) -> String {
    match (&e.by, &e.reason) {
        (Leave::Never, _) => "Set to never ask".into(),
        (_, Some(reason)) => format!("Checker: {reason}"),
        _ => "The checker let it through".into(),
    }
}

fn one(cx: &Cx<App>, bot: &BotId, e: &Allowed, times: usize) -> El {
    let t = theme::of(cx);
    let name = kit::said(t, &marked(&e.what, false), theme::md(), t.text).wrap();
    let times = (times > 1).then(|| format!("{times} times"));
    let times = times.map(|w| text(w).font(theme::sm()).color(t.quiet).nowrap());
    let name = row().max_w_full().items_baseline().gap(8.0).child(name.min_w(0.0).shrink()).children(times);
    let at = table::when(e.at.0, cx.unix_ms(), cx.uses_24_hour_time());
    let line = text(format!("{at} · {}", marked(&why(e), false)));
    let line = line.font(tnum(theme::sm())).color(t.quiet).wrap();
    let words = col().grow(1.0).min_w(0.0).items_start().gap(2.0).child(name).child(line);
    let key = format!("audit.ran.{}.{}", e.at.0, e.what);
    let show = e.message.clone().map(|message| {
        let bot = bot.clone();
        let press = move |s: &mut App| in_chat(s, bot.clone(), message.clone());
        kit::button(cx, format!("{key}.show"), "Show in chat", Kind::Quiet, press).build().mr(-10.0)
    });
    let out = row().key(key).w_full().role("listitem").label(e.what.clone());
    out.items_center().gap(12.0).min_h(44.0).py(6.0).child(words).children(show)
}
