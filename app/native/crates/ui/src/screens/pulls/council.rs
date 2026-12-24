//! A review as one verdict: the line a person reads, a chip per model that reviewed it, what a stopped one asks, then
//! what must be fixed, what became a follow-up, and the notes, folded.

use link::calls::pulls::{Act, Ask, Council, Finding, Limit, Row};
use link::model::Conn;
use rune::{El, IntoPressHandler, Tx, col, el, row, text};

use super::words;
use super::{Chosen, Kept, Look};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{Button, Kind, Selects, dot};
use crate::screens::chat::prose;
use crate::screens::{Place, go, has};
use crate::theme::{self, Theme, Weight, radius};

pub fn view(s: &App, r: &Row, c: &Council, kept: &Kept, look: Look) -> El {
    let t = look.t;
    let color = if c.verdict == "needs-you" {
        t.warning
    } else {
        t.text
    };
    let lanes = (!c.lanes.is_empty()).then(|| {
        row()
            .flex_wrap()
            .gap(8.0)
            .role("list")
            .label("Reviewers")
            .children(c.lanes.iter().map(|l| lane(t, l)))
    });
    let groups = words::GROUPS.iter().filter_map(|(bucket, title)| {
        let of = c.findings.iter().filter(|f| words::group(f) == *bucket);
        let of: Vec<_> = of.collect();
        (!of.is_empty()).then(|| group(s, bucket, title, &of, kept, look))
    });
    col()
        .w_full()
        .min_w(0.0)
        .gap(12.0)
        .child(
            text(c.line.clone())
                .font(theme::md().strong())
                .color(color)
                .wrap(),
        )
        .children(lanes)
        .children(c.ask.as_ref().map(|a| ask(s, r, a, kept, look)))
        .children(groups)
}

fn lane(t: &'static Theme, l: &link::calls::pulls::Lane) -> El {
    let mark = match l.verdict.as_str() {
        "approved" => icon(&icons::CHECK, 12.0, t.success),
        "blocked" => icon(&icons::X, 12.0, t.danger),
        _ => {
            let ring = el().size(6.0, 6.0).radius(radius::PILL);
            row().w(12.0).center().child(ring.border(1.0, t.faint))
        }
    };
    let (name, says) = (words::lane_name(l), words::lane_words(l));
    row()
        .items_center()
        .gap(4.0)
        .h(24.0)
        .px(9.0)
        .radius(radius::XS)
        .border(1.0, t.hairline)
        .role("listitem")
        .label(format!("{name}: {says}"))
        .focusable(true)
        .help(says)
        .child(mark)
        .child(text(name).font(theme::xs()).color(t.text).nowrap())
}

/// The review stopped at a limit: why, and what a person can do about it.
fn ask(s: &App, r: &Row, a: &Limit, kept: &Kept, look: Look) -> El {
    let t = look.t;
    let sm = |words: String, color| text(words).font(theme::sm()).color(color).wrap();
    let chosen = kept.chosen.as_ref().filter(|c| c.revision == a.revision);
    let body = match chosen {
        Some(c) if c.done => sm(format!("{}: done.", words::choice(a, &c.choice)), t.quiet),
        _ => {
            let going = chosen.filter(|c| c.problem.is_none());
            let live = matches!(s.conn, Conn::Live { .. });
            let choice = |(i, c): (usize, &link::calls::pulls::Choice)| {
                let kind = if i == 0 { Kind::Primary } else { Kind::Secondary };
                let (pull, id, revision) = (r.pull(), c.id.clone(), a.revision.clone());
                let press = move |s: &mut App, _: &mut Tx| {
                    s.screens.pulls.keep(&pull).chosen = Some(Chosen {
                        choice: id.clone(),
                        revision: revision.clone(),
                        done: false,
                        problem: None,
                    });
                    let act = Act::Choose {
                        choice: id.clone(),
                        revision: revision.clone(),
                    };
                    s.send(Ask::Act(pull.clone(), act).into());
                };
                let key = format!("pull.choice.{}", c.id);
                let mine = going.is_some_and(|g| g.choice == c.id);
                Button::new(t, look.still, key, words::choice(a, &c.id), kind, press)
                    .busy(mine)
                    .disabled(!live || (going.is_some() && !mine))
                    .build()
            };
            row()
                .flex_wrap()
                .gap(8.0)
                .children(a.choices.iter().enumerate().map(choice))
        }
    };
    let problem = chosen.and_then(|c| c.problem.clone());
    col()
        .w_full()
        .gap(8.0)
        .py(13.0)
        .border_sides([1.0, 0.0, 1.0, 0.0], t.hairline)
        .role("group")
        .label("Review limit")
        .child(sm(a.why.clone(), t.text))
        .child(body)
        .children(problem.map(|p| sm(p, t.danger).role("alert")))
}

fn group(
    s: &App,
    bucket: &str,
    title: &str,
    all: &[&Finding],
    kept: &Kept,
    look: Look,
) -> El {
    let t = look.t;
    let notes = bucket == "note";
    let fold = notes.then(|| {
        let press = |s: &mut App, tx: &mut Tx| {
            super::with_open(s, |k| k.notes = !k.notes);
            tx.instant();
        };
        let words = if kept.notes { "Hide" } else { "Show" };
        Button::new(t, look.still, "pull.notes", words, Kind::Quiet, press)
            .build()
            .expanded(kept.notes)
    });
    let head = row()
        .items_center()
        .gap(8.0)
        .min_h(28.0)
        .child(
            text(title.to_string())
                .font(theme::sm().strong())
                .color(t.text)
                .role("heading"),
        )
        .child(
            text(all.len().to_string())
                .font(theme::xs().features("'tnum' 1"))
                .color(t.quiet),
        )
        .children(fold);
    let list = (!notes || kept.notes).then(|| {
        let each = all.iter().enumerate();
        col()
            .w_full()
            .pt(1.0)
            .border_sides([1.0, 0.0, 0.0, 0.0], t.hairline)
            .role("list")
            .children(each.map(|(i, f)| finding(s, bucket, i, f, look)))
    });
    col()
        .w_full()
        .min_w(0.0)
        .gap(4.0)
        .role("group")
        .label(title.to_string())
        .child(head)
        .children(list)
}

fn finding(s: &App, bucket: &str, i: usize, f: &Finding, look: Look) -> El {
    let t = look.t;
    let fixed = f.state.as_deref() == Some("fixed");
    let mark = match bucket {
        "followup" => icon(&icons::CORNER_DOWN_RIGHT, 14.0, t.quiet),
        _ if fixed => icon(&icons::CHECK, 14.0, t.success).label("Fixed"),
        "must" => dot(t.danger, 7.0),
        "note" => dot(t.faint, 5.0),
        _ => el(),
    };
    // Where, who found it or how it was proven, and what became of it.
    let xs = |words: String, color| text(words).font(theme::xs()).color(color).truncate();
    let mut parts = Vec::new();
    if let Some((short, full)) = words::finding_place(f) {
        let place = text(short).font(theme::xs().mono()).color(t.quiet);
        parts.push(place.truncate().focusable(true).help(full));
    }
    let proof = f.proof.as_ref().filter(|p| p.kind == "test");
    if let Some((proof, url)) = proof.and_then(|p| Some((p, p.url.clone()?))) {
        let name = proof.test.as_ref().or(proof.command.as_ref());
        let words = if f.by.is_empty() {
            "proven by a failing test"
        } else {
            &f.by
        };
        let press = move |_: &mut App, tx: &mut Tx| prose::open(&url, tx);
        let link = link(t, format!("pull.test.{bucket}{i}"), words, t.link, press);
        let help = name.map_or("Open the test".to_string(), Clone::clone);
        parts.push(link.child(icon(&icons::EXTERNAL_LINK, 11.0, t.link)).help(help));
    } else if !f.by.is_empty() {
        parts.push(xs(f.by.clone(), t.quiet));
    }
    if let Some(after) = f.after.as_ref().filter(|a| !a.is_empty()) {
        parts.push(if bucket == "followup" {
            let words = format!("Task: {after}");
            let task = f.task.clone().zip(s.open.clone());
            let task = task.map(|(task, bot)| Place::Agent(bot, task));
            match task.filter(has) {
                Some(place) => {
                    let press = move |s: &mut App, tx: &mut Tx| go(s, place.clone(), tx);
                    link(t, format!("pull.task.{i}"), &words, t.text, press)
                }
                None => xs(words, t.text),
            }
        } else {
            let again = bucket == "must" && !fixed;
            xs(after.clone(), if again { t.warning } else { t.quiet })
        });
    }
    let n = parts.len();
    // Every part has its dot before it, and the line's left edge clips the one that starts a row.
    let part = |p: El| {
        let dot = row().w(13.0).justify_center();
        let dot = dot.child(text("·").font(theme::xs()).color(t.faint));
        row().max_w_full().min_w(0.0).child(dot.a11y_hidden()).child(p.min_w(0.0))
    };
    let meta = (n > 0).then(|| {
        let line = row().ml(-13.0).flex_wrap().gaps(2.0, 0.0);
        let line = line.children(parts.into_iter().map(part));
        col().w_full().clip_x().child(line)
    });
    row()
        .w_full()
        .min_w(0.0)
        .items_start()
        .gap(8.0)
        .pt(8.0)
        .pb(9.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], t.hairline)
        .role("listitem")
        .child(row().center().w(16.0).h(20.0).child(mark))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(2.0)
                .child(
                    text(f.claim.clone())
                        .font(theme::sm())
                        .color(if fixed { t.quiet } else { t.text })
                        .wrap()
                        .selects(t),
                )
                .children(meta),
        )
}

fn link<M>(
    t: &Theme,
    key: String,
    words: &str,
    color: rune::Color,
    press: impl IntoPressHandler<M>,
) -> El {
    let words = text(words.to_string()).font(theme::xs()).color(color);
    row()
        .key(key)
        .items_center()
        .gap(3.0)
        .role("link")
        .hover_group()
        .focusable(true)
        .focus_ring(2.0, 1.0, t.focus)
        .on_press(press)
        .child(words.truncate())
}
