//! An order's page: where it stands, its agents at work and finished, and its pull requests.

use std::collections::HashSet;

use link::calls::agents::{Lane, OrderPage, Role, Status};
use link::model::Conn;
use rune::{Cx, El, ScrollSpec, Tx, col, el, row, text};

use super::finished::group;
use super::look::Look;
use super::page::{self, Page};
use super::words;
use crate::State as App;
use crate::screens::{Place, go};
use crate::theme::{self, QUICK, Weight, radius};

fn phase(word: &str) -> &str {
    match word {
        "stopped" => "Stopped",
        "done" => "Done",
        "waiting_on_you" => "Waiting on you",
        "working" => "Working",
        "reviewing" => "In review",
        "merging" => "Merging",
        "queued" => "Queued",
        "planning" => "Planning",
        "idle" => "Idle",
        other => other,
    }
}

/// Its agents, each once and without its lead: those at work, then those that ended.
fn agents(page: &OrderPage) -> [Vec<&Lane>; 2] {
    let mut seen = HashSet::new();
    let all = page.order.lanes.iter().chain(&page.done);
    let all = all.filter(|l| l.role != Role::Lead && seen.insert(&*l.id));
    let (over, at_work) = all.partition(|l| l.status.settled());
    [at_work, over]
}

fn line(look: &Look, key: String, says: &str, more: &str, strong: bool, place: Place) -> El {
    let t = look.t;
    let style = theme::xs();
    let more = text(more.to_string()).font(if strong { style.strong() } else { style }).nowrap();
    row()
        .key(key)
        .role("link")
        .w_full()
        .items_baseline()
        .gap(12.0)
        .px(8.0)
        .py(4.0)
        .radius(radius::SM)
        .focusable(true)
        .hover_fill(t.row_hover)
        .hover_motion(QUICK, QUICK)
        .focus_ring(2.0, -2.0, t.focus)
        .on_press(move |s: &mut App, tx: &mut Tx| go(s, place.clone(), tx))
        .child(
            text(says.to_string())
                .font(theme::sm())
                .color(t.text)
                .truncate()
                .min_w(0.0)
                .grow(1.0)
                .help_when_truncated(says.to_string()),
        )
        .child(more.color(if strong { t.text } else { t.quiet }))
}

pub fn view(s: &App, cx: &mut Cx<App>, look: &Look, page: &Page) -> El {
    let t = look.t;
    let of = match &page.about {
        Some(Ok(of)) => of,
        Some(Err(e)) if e.code == "not_found" => {
            return page::blank(cx, "This order isn’t here", "The workspace has no such order any more.");
        }
        Some(Err(_)) => {
            let line = "It reads again once the workspace answers.";
            return page::blank(cx, "This order can’t be read now", line);
        }
        None if matches!(s.conn, Conn::Live { .. } | Conn::Starting) => return el().busy(true),
        None => return page::note(look, "This order shows once you’re connected.").padding(16.0),
    };
    let order = &of.order;
    let asks = order.phase == "waiting_on_you";
    let state = text(phase(&order.phase).to_string()).nowrap();
    let state = if asks { state.font(theme::xs().strong()).color(t.text) } else { state.font(theme::xs()).color(t.text) };
    let detail = order.detail.as_ref().map(|d| {
        let words = text(d.clone()).font(theme::xs()).color(t.quiet).truncate().min_w(0.0).shrink();
        words.help_when_truncated(d.clone())
    });
    let top = row()
        .w_full()
        .items_baseline()
        .gap(6.0)
        .child(state)
        .children(detail.is_some().then(|| text("·").font(theme::xs()).color(t.faint)))
        .children(detail);
    let [at_work, over] = agents(of);
    let none = at_work.is_empty() && over.is_empty();
    let rows = |label: &str, lanes: Vec<&Lane>| {
        let one = |l: &Lane| {
            let id = l.task.clone().unwrap_or_else(|| l.id.clone());
            let place = Place::Agent(order.bot.clone(), id);
            let waits = l.status == Status::Waiting;
            line(look, format!("order.{}", l.id), &l.title, words::state(&l.status), waits, place)
        };
        let list = col().mx(-8.0).role("list").children(lanes.iter().map(|l| one(l)));
        (!lanes.is_empty()).then(|| group(look, label, None, list))
    };
    let prs = order.prs.iter().map(|pr| {
        let place = Place::Pull(order.bot.clone(), pr.repo.clone(), pr.number);
        let says = format!("PR #{}", pr.number);
        line(look, format!("order.{}#{}", pr.repo, pr.number), &says, &pr.repo, false, place)
    });
    let prs = (!order.prs.is_empty())
        .then(|| group(look, "Pull requests", None, col().mx(-8.0).role("list").children(prs)));
    let body = col()
        .w_full()
        .gap(20.0)
        .px(16.0)
        .pt(12.0)
        .pb(16.0)
        .children(rows("At work", at_work))
        .children(rows("Finished", over))
        .children(none.then(|| page::note(look, "No agents yet.")))
        .children(prs);
    let body = col().key("order.scroll").w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec::default()).child(body);
    let head = page::head(look).child(top).child(page::title(look, &order.title));
    col().w_full().h_full().child(head).child(body)
}
