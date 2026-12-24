//! An agent that ended: how it went, its report, the files it changed, its commits, and all its steps.

use link::calls::agents::{Changed, Lane, Role, Status, Task};
use link::calls::plan::feed::pull_of;
use link::model::Conn;
use rune::{Cx, El, ScrollSpec, Span, Tx, col, el, rich, row, text};

use super::feed;
use super::look::Look;
use super::page::{self, Page};
use super::words;
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::Selects as _;
use crate::kit::{Button, Kind};
use crate::screens::chat::{self, blocks};
use crate::screens::chat::markdown;
use crate::screens::chat::prose::{self, Ink};
use crate::screens::{Place, go, pulls};
use crate::theme::{self, QUICK, Weight, radius};

/// A file's words stand in as far as those of one that opens.
const INDENT: f32 = 30.0;

pub fn view(s: &App, cx: &mut Cx<App>, look: Look, page: &Page) -> El {
    let stopped = super::agent(s).is_some_and(|t| s.screens.panel.stopped.contains(t));
    let task = match &page.task {
        // Read before the stop came to the workspace it still says that it runs.
        Some(Ok(task)) if !stopped || ended(&task.of.state).is_some() => task,
        _ if stopped => return page::blank(cx, "Stopped", ""),
        Some(Err(e)) if e.code == "not_found" => {
            return page::blank(cx, "This agent isn’t here", "The workspace has no such agent any more.");
        }
        Some(Err(_)) => {
            let line = "Its result can’t be read now. The chat says how it went.";
            return page::blank(cx, "This agent isn’t running now", line);
        }
        _ if super::agent(s).is_none() => {
            let line = "It finished, or was stopped. The chat says how it went.";
            return page::blank(cx, "This agent isn’t running now", line);
        }
        _ if matches!(s.conn, Conn::Live { .. } | Conn::Starting) => return el().busy(true),
        _ => return page::note(&look, "This agent shows once you’re connected.").padding(16.0),
    };
    let (repo, number) = pull(task).unzip();
    let file = page.file.as_deref();
    let report = report(s, cx, &look, page, task);
    let files = files(s, cx, &look, task, repo.as_deref().zip(number), file);
    let steps = task.of.thread.is_some().then(|| steps(s, look, page));
    let body = col()
        .w_full()
        .gap(20.0)
        .padding(16.0)
        .child(group(&look, "Report", None, report))
        .children(files)
        .children(commits(&look, task))
        .children(steps);
    let body = col()
        .key("finished.scroll")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec::default())
        .child(body);
    col().w_full().h_full().child(head(s, &look, task)).child(body)
}

fn pull(task: &Task) -> Option<(String, u64)> {
    let of = &task.of;
    let left = of.result.as_ref().and_then(|r| r.pr.as_deref());
    pull_of(of.pr.as_deref().or(left)?)
}

/// How it ended.
fn ended(state: &str) -> Option<&'static str> {
    match state {
        "done" => Some("Finished"),
        "failed" => Some("Failed"),
        "cancelled" => Some("Stopped"),
        _ => None,
    }
}

fn role(kind: &str) -> Role {
    match kind {
        "write" => Role::Implementer,
        "read" => Role::Reader,
        "review" => Role::Reviewer,
        "verify" => Role::Verifier,
        "qa" => Role::Qa,
        other => Role::Other(other.into()),
    }
}

/// As a list would have it, for what is said of an agent there too.
fn lane(task: &Task) -> Lane {
    let of = &task.of;
    Lane {
        id: of.id.clone(),
        task: Some(of.id.clone()),
        title: of.title.clone(),
        role: role(&of.kind),
        status: Status::Done,
        reason: None,
        branch: of.branch.clone(),
        effort: of.effort.clone(),
        model: of.model.clone(),
        model_name: of.model_name.clone(),
        profile: of.profile.clone(),
        pr: None,
        started: of.started,
        ended: of.ended,
        waiting: None,
        thread: of.thread.clone(),
        sandbox: None,
        live: None,
    }
}

fn head(s: &App, look: &Look, task: &Task) -> El {
    let t = look.t;
    let of = &task.of;
    let lane = lane(task);
    let says = |words: &str| text(words.to_string()).font(look.figures(theme::xs())).color(t.quiet).nowrap();
    let state = match ended(&of.state) {
        Some("Failed") => says("Failed").font(theme::xs().strong()).color(t.danger),
        Some("Finished") => says("Finished").color(t.success),
        Some(word) => says(word),
        None => says("Not running"),
    };
    let ran = of.started.zip(of.ended).filter(|(from, to)| to.0 >= from.0);
    let ran = ran.map(|(from, to)| says(&format!("ran {}", words::worked_for(to.0 - from.0))));
    let top = row()
        .w_full()
        .h(20.0)
        .items_center()
        .gap(6.0)
        .child(state)
        .children(ran)
        .children(page::pill(look, &lane));
    // Its pull request and not its branch, which carries a name nobody gave it.
    let pr = pull(task).map(|(repo, number)| page::pull(look, &of.bot, &repo, number, None));
    let told = of.thread.as_ref().map(|thread| page::told(look, &of.bot, thread, &lane.role));
    let replay = replay(s, look, task);
    let links = (pr.is_some() || told.is_some() || replay.is_some()).then(|| {
        // A quiet button's words, not its unseen edge, stand in line with the title.
        let quiet = pr.is_none();
        let links = row().w_full().flex_wrap().gap(4.0).items_center().children(pr).children(told).children(replay);
        if quiet { links.ml(-10.0) } else { links }
    });
    page::head(look)
        .child(top)
        .child(page::title(look, &of.title))
        .children(page::origin(s, look, &of.bot, Some(&of.order), of.size.as_deref()))
        .children(links)
}

/// What its screens kept: the newest opens.
fn replay(s: &App, look: &Look, task: &Task) -> Option<El> {
    let all = s.screens.sessions.of(&task.of.bot).iter();
    let mut kept = all.filter(|x| x.task.as_deref() == Some(&*task.of.id) && !x.files.is_empty());
    let newest = kept.next()?;
    let label = match kept.count() {
        0 => "Replay its screen".to_string(),
        more => format!("Replay its screens ({})", more + 1),
    };
    let place = Place::Live(newest.bot.clone(), newest.id.clone());
    let press = move |s: &mut App, tx: &mut Tx| go(s, place.clone(), tx);
    Some(Button::new(look.t, look.still, "page.replay", label, Kind::Quiet, press).build())
}

/// A quiet label over what it names.
pub fn group(look: &Look, label: &str, count: Option<El>, body: El) -> El {
    let label_ = text(label.to_string()).font(theme::xs()).color(look.t.faint).role("heading");
    col()
        .w_full()
        .gap(4.0)
        .role("group")
        .label(label.to_string())
        .child(row().gap(8.0).items_baseline().child(label_).children(count))
        .child(body)
}

fn count(look: &Look, words: String) -> El {
    text(words).font(look.figures(theme::xs())).color(look.t.faint)
}

fn report(s: &App, cx: &mut Cx<App>, look: &Look, page: &Page, task: &Task) -> El {
    let left = task.of.result.as_ref().is_some_and(|r| !r.tail.trim().is_empty());
    let m = &page.report;
    if !left || m.parts.is_empty() {
        return page::note(look, "It left no report.");
    }
    let wide = (super::width(s, cx) - 32.0).max(1.0);
    let l = chat::Look { t: look.t, now: look.now, h24: look.h24, wide, still: look.still, sent: false, simple: false };
    let ink = Ink::page(look.t, s.screens.chat.flips());
    let parts = m.parts.iter().enumerate().map(|(i, part)| {
        let id = format!("{}.{i}", m.id);
        match &part.block {
            Some(block) => {
                let drawn = blocks::block(s, block, part, &id, m, &l);
                if blocks::is_wide(block) { drawn.w_full() } else { drawn }
            }
            None => {
                let words = page.words.get(i).map_or(&[][..], Vec::as_slice);
                prose::blocks(ink, &format!("{id}."), words, theme::md())
            }
        }
    });
    col().w_full().max_w(688.0).gap(8.0).children(parts)
}

/// The report's words, each part read once.
pub fn read(task: &Task) -> Vec<Vec<markdown::Block>> {
    let words = task.report.iter().map(|p| if p.block.is_none() { &*p.text } else { "" });
    words.map(markdown::read).collect()
}

/// "+12 −3", each in its colour; one that has no lines to count is a picture or the like.
fn changed(look: &Look, added: u32, removed: u32) -> El {
    let t = look.t;
    let mut words = String::new();
    let mut spans = Vec::new();
    for (n, sign, ink) in [(added, '+', t.success), (removed, '−', t.danger)] {
        if n > 0 {
            if !words.is_empty() {
                words.push_str("  ");
            }
            let start = words.len();
            words.push_str(&format!("{sign}{n}"));
            spans.push(Span::new(start, words.len()).color(ink));
        }
    }
    if words.is_empty() {
        return text("binary").font(theme::xs()).color(t.faint);
    }
    rich(words, spans).font(look.figures(theme::xs())).color(t.quiet).nowrap()
}

fn files(
    s: &App,
    cx: &mut Cx<App>,
    look: &Look,
    task: &Task,
    pull: Option<(&str, u64)>,
    open: Option<&str>,
) -> Option<El> {
    let files = &task.of.result.as_ref()?.files;
    if files.is_empty() {
        return None;
    }
    let sum = |of: fn(&Changed) -> u32| files.iter().map(of).sum::<u32>();
    let (added, removed) = (sum(|f| f.added), sum(|f| f.removed));
    let mut says = files.len().to_string();
    for (n, sign) in [(added, '+'), (removed, '−')] {
        if n > 0 {
            says += if says.contains('·') { " " } else { " · " };
            says += &format!("{sign}{n}");
        }
    }
    let mut list = col().mx(-8.0).role("list");
    for f in files {
        let shown = open == Some(&*f.path);
        let changes = pull.filter(|_| shown).map(|(repo, number)| pulls::diff(s, cx, repo, number, &f.path));
        let changes = changes.map(|d| col().w_full().px(8.0).pt(2.0).pb(8.0).child(d));
        list = list.child(col().w_full().role("listitem").child(file(look, f, pull, shown)).children(changes));
    }
    Some(group(look, "Files changed", Some(count(look, says)), list))
}

fn file(look: &Look, f: &Changed, pull: Option<(&str, u64)>, open: bool) -> El {
    let t = look.t;
    let (dir, name) = f.path.rsplit_once('/').unwrap_or(("", &f.path));
    let name = text(name.to_string()).font(theme::sm()).color(t.text).truncate_middle().min_w(0.0).shrink();
    let dir = text(dir.to_string()).font(theme::xs()).color(t.faint).truncate_middle().min_w(0.0).grow(1.0);
    let line = row().w_full().items_center().gap(8.0).min_h(28.0).py(2.0).px(8.0).help(f.path.clone());
    let words = row().grow(1.0).min_w(0.0).items_baseline().gap(8.0).child(name).child(dir);
    let stat = changed(look, f.added, f.removed);
    let Some((repo, number)) = pull else {
        return line.pl(INDENT).child(words).child(stat);
    };
    let (repo, path) = (repo.to_string(), f.path.clone());
    let turn = if open { std::f32::consts::FRAC_PI_2 } else { 0.0 };
    line.key(format!("file.{path}"))
        .role("button")
        .label(format!("{path}, {} added, {} removed", f.added, f.removed))
        .expanded(open)
        .focusable(true)
        .radius(radius::SM)
        .hover_fill(t.row_hover)
        .hover_motion(QUICK, QUICK)
        .focus_ring(2.0, -2.0, t.focus)
        .on_press(move |s: &mut App, _: &mut Tx| {
            let Some(page) = &mut s.screens.panel.page else { return };
            page.file = (!open).then(|| path.clone());
            if !open {
                pulls::want_diff(s, &repo, number, &path);
            }
        })
        .child(icon(&icons::CHEVRON_RIGHT, 14.0, t.faint).rotate(turn).rotate_motion(QUICK))
        .child(words)
        .child(stat)
}

fn commits(look: &Look, task: &Task) -> Option<El> {
    let t = look.t;
    let all = &task.of.result.as_ref()?.commits;
    if all.is_empty() {
        return None;
    }
    let rows = all.iter().map(|c| {
        let sha = text(c.sha.clone()).font(theme::xs().mono()).color(t.faint).nowrap().selects(t);
        let subject = text(c.subject.clone()).font(theme::sm()).color(t.text).truncate().min_w(0.0);
        let subject = subject.grow(1.0).help_when_truncated(c.subject.clone());
        row().w_full().role("listitem").items_baseline().gap(12.0).py(3.0).child(sha).child(subject)
    });
    let list = col().w_full().role("list").children(rows);
    Some(group(look, "Commits", Some(count(look, all.len().to_string())), list))
}

fn steps(s: &App, look: Look, page: &Page) -> El {
    let feed = &page.feed;
    let body = if !feed.is_empty() {
        feed::rows(s, look)
    } else if feed.failed {
        page::note(&look, "Its steps can’t be read now.")
    } else if feed.known() {
        page::note(&look, "No steps kept.")
    } else {
        el().h(20.0).busy(true).label("Loading its steps")
    };
    group(&look, "Steps", None, body)
}
