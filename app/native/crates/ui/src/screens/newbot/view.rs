//! How New bot looks: the form, each repo as it comes in, and what went wrong.

use link::calls::projects::{Known, Use};
use link::calls::repo::{self, tilde};
use rune::{Cx, El, IntoTextStr, Key, KeyEvent, TextEdit, Tx, TxHandler, col, el, row, text, text_input};

use super::discovery::{self, Block, Pick, Repo};
use super::flow::{Copy, Job, Phase, Row};
use super::{Note, State, settings};
use crate::State as App;
use crate::glyph::{Glyph, glyph};
use crate::icons::{self, icon};
use crate::kit::{self, Kind};
use crate::screens::settings::Page;
use crate::theme::{self, QUICK, Theme, Weight, radius};

const NAME: &str = "newbot.name";
pub const ADD: &str = "newbot.add";
pub const PLUS: &str = "newbot.plus";
const FOUND: &str = "newbot.found";
/// Under a job's glyph and the space after it.
const INDENT: f32 = 30.0;

pub fn dialog(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let mine = &s.screens.newbot;
    let (w, h) = cx.window_size();
    let title = mine.flow.title();
    let parts = match &mine.flow.phase {
        Phase::Form => form(s, cx, t),
        Phase::Failed { message, fix, .. } => failed(cx, t, message, fix.as_deref()),
        Phase::Creating { .. } | Phase::Made(_) => progress(mine, cx, t),
    };
    let mut head = theme::xl().strong();
    head.tracking = -0.015;
    let head = text(title.clone()).font(head).color(t.text).role("heading").wrap();
    // A fifth down, and higher in a short window: its list needs the room.
    let top = (h * 0.2).min((h - 480.0) / 2.0).max(24.0);
    let card = col()
        .key("newbot")
        .role("dialog")
        .label(title)
        .w(480f32.min(w - 32.0))
        .max_h(h - top - 24.0)
        .radius(radius::CARD)
        .fill(t.raised)
        .hit()
        .child(el().px(24.0).pt(24.0).child(head))
        .children(parts)
        .modal(true, |s: &mut App| super::close(s));
    let card = super::drops(t.sheet_lift(card).transition(theme::pop(cx.is_reduced_motion())));
    let over = el()
        .key("newbot-over")
        .absolute(0.0, 0.0)
        .w(w)
        .h(h)
        .fill(t.settings_scrim)
        .on_press(|s: &mut App, _: &mut Tx| super::close(s))
        .transition(theme::fade())
        .child(col().w_full().pt(top).items_center().child(card));
    crate::kit::covers(over)
}

/// The whole window, while something it can use is held over it.
pub fn drop_here(cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let (w, h) = cx.window_size();
    let words = "Drop a folder or a repo link to add it as a bot";
    let place = row()
        .center()
        .absolute(8.0, 8.0)
        .w(w - 16.0)
        .h(h - 16.0)
        .radius(radius::MD)
        .fill(t.bg.alpha(0.85))
        .border(2.0, t.accent)
        .border_dash(6.0, 5.0)
        .child(text(words).font(theme::lg().strong()).color(t.text));
    el().key("newbot-drop").absolute(0.0, 0.0).w(w).h(h).role("status").child(place)
}

fn small(words: impl IntoTextStr, color: rune::Color) -> El {
    text(words).font(theme::sm()).color(color).wrap()
}

/// A line about the repos, in line with their names.
fn line(words: impl IntoTextStr, color: rune::Color) -> El {
    small(words, color).px(8.0).py(4.0)
}

fn body(cx: &Cx<App>) -> El {
    col()
        .key("newbot.body")
        .w_full()
        .shrink()
        .min_h(0.0)
        .px(16.0)
        .pt(16.0)
        .pb(8.0)
        .scroll(rune::ScrollSpec::default())
        .motion(if cx.is_reduced_motion() { rune::Spring::NONE } else { theme::TRAVEL })
}

fn foot() -> El {
    col().w_full().gap(8.0).px(24.0).pt(12.0).pb(24.0)
}

fn buttons(buttons: [Option<El>; 2]) -> El {
    row().w_full().justify_end().items_center().gap(8.0).children(buttons.into_iter().flatten())
}

fn cancel(cx: &Cx<App>) -> El {
    let close = |s: &mut App, _: &mut Tx| super::close(s);
    kit::button(cx, "newbot.cancel", "Cancel", Kind::Secondary, close).into()
}

/// A field of its own size, without words above it.
fn input(
    t: &Theme,
    key: &'static str,
    label: &str,
    edit: &TextEdit,
    at: fn(&mut App) -> &mut TextEdit,
    size: (rune::TextStyle, f32),
    placeholder: (&str, rune::Color),
) -> El {
    let (style, height) = size;
    let y = (height - style.line_height) / 2.0;
    text_input(edit, style)
        .key(key)
        .label(label)
        .single_line()
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .placeholder(placeholder.0, placeholder.1)
        .on_edit(at)
        .on_input_change(|s: &mut App, _: &mut Tx| super::edited(s))
        .autofocus()
        .on_mount(move |_: &mut App, tx: &mut Tx| tx.focus(key, true))
        .w_full()
        .h(height)
        .px(12.0)
        .py(y)
        .radius(radius::MD)
        .fill(t.field_bg)
        .border(1.0, t.field_border)
        .hover_border(t.field_border_hover)
        .focus_border(t.field_border_focus)
        .focus_ring(3.0, 0.0, t.field_border_focus.alpha(if t.dark { 0.3 } else { 0.22 }))
        .focus_ring_always()
}

fn form(s: &App, cx: &Cx<App>, t: &'static Theme) -> Vec<El> {
    let mine = &s.screens.newbot;
    let form = &mine.form;
    let placeholder = form.repos.first().map_or("Name", Repo::base);
    let mut style = theme::md();
    (style.size, style.line_height) = (15.0, 20.0);
    let problem = super::name_problem(&form.name.text);
    let name = input(
        t,
        NAME,
        "Name",
        &form.name,
        |s| &mut s.screens.newbot.form.name,
        (style, 40.0),
        (placeholder, t.quiet),
    )
    .invalid(problem.is_some())
    .on_submit(|s: &mut App, _: &mut Tx| super::create(s));
    let name = col().w_full().px(24.0).pt(16.0).gap(4.0).child(name);
    let name = name.children(problem.map(|p| small(p, t.danger).role("alert")));

    let plus = |s: &mut App, tx: &mut Tx| super::add_field(s, tx);
    let plus = kit::icon_button(cx, PLUS, &icons::PLUS, "Add a repo", 28.0, plus);
    let words = text("Repos").font(theme::md().strong()).color(t.text).role("heading");
    let head = row().w_full().h(32.0).pl(8.0).items_center().child(words.grow(1.0)).child(plus);
    let mut repos = body(cx).child(head).children(form.repos.iter().map(|r| taken(cx, t, r)));
    if form.adding.is_some() {
        repos = repos.child(adding(s, cx, t));
    } else if form.repos.is_empty() {
        repos = repos.child(line("None. It works in a folder of its own.", t.quiet));
    }
    if let Some(Note { says, problem }) = &form.note {
        let color = if *problem { t.warning } else { t.quiet };
        repos = repos.child(kit::said(t, says, theme::sm(), color).wrap().px(8.0).py(4.0).role("status"));
    }

    let block = mine.block();
    let nothing = block == Some(Block::Nothing);
    let mut foot = foot().child(merges(s, cx, t));
    if nothing {
        foot = foot.child(nothing_runs(s, cx, t));
    } else if form.looking {
        let looking = small("Looking for machines…", t.quiet);
        let dots = glyph(t, Glyph::Thinking, "newbot", 3.0);
        foot = foot.child(row().gap(8.0).items_center().role("status").child(dots).child(looking));
    } else {
        let why = match block {
            Some(Block::Says(why)) => Some(why),
            _ => None,
        };
        let why = form.refused.clone().or(why);
        foot = foot.children(why.map(|w| small(w, t.warning).role("alert")));
    }
    let create = |s: &mut App, _: &mut Tx| super::create(s);
    let create = kit::button(cx, "newbot.create", "Create", Kind::Primary, create);
    let create = create.disabled(nothing || form.looking).build();
    vec![name, repos, foot.child(buttons([Some(cancel(cx)), Some(create)]))]
}

fn on(hosts: &str) -> String {
    if hosts.is_empty() { String::new() } else { format!(" on {hosts}") }
}

/// Who merges its pull requests; only an admin may say.
fn merges(s: &App, cx: &Cx<App>, t: &'static Theme) -> El {
    let form = &s.screens.newbot.form;
    let on = on(&discovery::hosts(&form.repos));
    if !settings::admin(s) {
        let words = format!("You merge its pull requests{on} once they're reviewed and their tests pass.");
        return small(words, t.quiet).pb(8.0);
    }
    let toggle = |s: &mut App, _: &mut Tx| {
        let merges = &mut s.screens.newbot.form.merges;
        *merges = !*merges;
    };
    merges_switch(cx, "newbot.merges", &on, form.merges, toggle).pb(8.0)
}

/// The switch of an admin, here and in Get started. `on`: " on GitHub", when that is known.
pub(in crate::screens) fn merges_switch(
    cx: &Cx<App>,
    key: &str,
    on: &str,
    is: bool,
    toggle: fn(&mut App, &mut Tx),
) -> El {
    let t = theme::of(cx);
    let label = "Let fleetd merge";
    let what = format!(
        "fleetd merges each pull request once it's reviewed and its tests pass. Off, you merge them{on}."
    );
    let words = col()
        .grow(1.0)
        .min_w(0.0)
        .on_press(toggle)
        .role("none")
        .child(text(label).font(theme::md()).color(t.text))
        .child(text(what).font(theme::sm()).color(t.quiet).wrap());
    let switch = kit::switch(cx, key, label, is, false, toggle);
    row().w_full().gap(8.0).items_start().child(switch.mt(1.0)).child(words)
}

fn link(cx: &Cx<App>, key: &str, words: &str, page: Page) -> El {
    let go = move |s: &mut App, _: &mut Tx| super::to_settings(s, page);
    kit::button(cx, key, words, Kind::Link, go).into()
}

fn beside(words: El, link: Option<El>) -> El {
    row().w_full().flex_wrap().gap(8.0).items_center().child(words).children(link)
}

fn nothing_runs(s: &App, cx: &Cx<App>, t: &'static Theme) -> El {
    let says = "Nothing runs agents yet.";
    if !settings::admin(s) {
        let says = format!("{says} Ask an owner or admin to connect a computer.");
        return small(says, t.warning).role("alert");
    }
    let link = link(cx, "newbot.machines", "Connect a computer", Page::Machines);
    beside(small(says, t.warning), Some(link)).role("alert")
}

fn kind(t: &Theme, repo: &Repo) -> El {
    let glyph = match repo {
        Repo::Clone(_) => &icons::CLOUD_DOWNLOAD,
        Repo::Folder { .. } => &icons::FOLDER,
    };
    icon(glyph, 14.0, t.quiet)
}

fn named(t: &Theme, words: String) -> El {
    let help = words.clone();
    text(words).font(theme::md()).color(t.text).truncate().help_when_truncated(help).min_w(0.0).shrink()
}

/// Quiet words after a name, in what room it leaves.
fn detail(t: &Theme, words: impl IntoTextStr) -> El {
    text(words).font(theme::sm()).color(t.quiet).truncate().min_w(78.0).grow(1.0).flex_basis(0.0)
}

fn plain_row(key: String) -> El {
    row().key(key).w_full().h(32.0).gap(8.0).pl(8.0).items_center().radius(radius::SM)
}

fn cross(cx: &Cx<App>, key: String, label: String, press: impl Into<TxHandler>) -> El {
    kit::icon_button(cx, key, &icons::X, label, 28.0, press.into())
}

/// One repo of the bot to be.
fn taken(cx: &Cx<App>, t: &'static Theme, repo: &Repo) -> El {
    let (key, shown) = (repo.key(), repo.shown());
    let what = match repo {
        Repo::Clone(r) => format!("Cloned from {}", repo::host(r).name()),
        Repo::Folder { .. } => "A folder on the machine".into(),
    };
    let id = format!("newbot.repo.{key}");
    let out = TxHandler::new(move |s: &mut App, _: &mut Tx| super::leave_out(s, &key));
    let out = cross(cx, format!("{id}.out"), format!("Remove {shown}"), out);
    plain_row(id)
        .pr(4.0)
        .hover_group()
        .hover_motion(QUICK, QUICK)
        .hover(t.hover)
        .child(kind(t, repo).role("img").label(what))
        .child(named(t, shown).grow(1.0))
        .child(out.group_opacity(0.0, 1.0))
}

fn bare(e: &KeyEvent) -> bool {
    !(e.mods.shift || e.mods.alt || e.mods.cmd || e.mods.ctrl)
}

/// The add field: Return adds what is picked, up and down move, Escape closes it and not the dialog.
fn adding(s: &App, cx: &Cx<App>, t: &'static Theme) -> El {
    let known = &s.screens.newbot.known;
    let form = &s.screens.newbot.form;
    let what = if known.hosts.is_empty() { "GitHub" } else { "repo's" };
    let what = format!("owner/repo, a {what} URL, or a folder's path");
    let list = form.adding.as_ref().map_or(&[][..], |a| &a.list);
    let mut field = input(
        t,
        ADD,
        "Repo to add",
        &form.text,
        |s| &mut s.screens.newbot.form.text,
        (theme::md(), 36.0),
        (&what, t.faint),
    )
    .role("combobox")
    .expanded(!list.is_empty())
    .controls(FOUND)
    .on_submit(add)
    .on_input_key(|s: &mut App, e: &KeyEvent, tx: &mut Tx| match e.key {
        Key::Escape => {
            super::close_field(s, tx);
            true
        }
        Key::Down if bare(e) => step(s, true),
        Key::Up if bare(e) => step(s, false),
        _ => false,
    });
    let mut over = None;
    if s.screens.newbot.this_one().is_some() {
        field = field.pr(88.0);
        let browse = kit::button(cx, "newbot.browse", "Browse…", Kind::Ghost, super::browse).build();
        over = Some(row().absolute(0.0, 4.0).w_full().pr(4.0).justify_end().child(browse));
    }
    let field = el().w_full().h(36.0).child(field).children(over);
    col().w_full().gap(4.0).pt(4.0).child(field).children(under(s, cx, t))
}

fn add(s: &mut App, tx: &mut Tx) {
    let form = &s.screens.newbot.form;
    let picked = form.adding.as_ref().and_then(|a| a.list.get(form.picked));
    if let Some(repo) = picked.map(|p| p.repo.clone()) {
        super::pick(s, repo, tx);
    }
}

/// The next or the one before, around the ends.
fn step(s: &mut App, down: bool) -> bool {
    let form = &mut s.screens.newbot.form;
    let n = form.adding.as_ref().map_or(0, |a| a.list.len());
    if n > 0 {
        form.picked = (form.picked + if down { 1 } else { n - 1 }) % n;
    }
    n > 0
}

/// What the add field found, or why nothing.
fn under(s: &App, cx: &Cx<App>, t: &'static Theme) -> Vec<El> {
    let known = &s.screens.newbot.known;
    let form = &s.screens.newbot.form;
    let Some(search) = &form.adding else {
        return Vec::new();
    };
    if let Some(other) = discovery::other_host(&form.text.text) {
        return vec![line(other, t.warning)];
    }
    let refused = search.refused.as_ref().map(|r| line(r.clone(), t.warning));
    let hosts: Vec<&str> = known.hosts.iter().map(String::as_str).collect();
    // GitHub is theirs to connect, right here.
    let connect = settings::cloud(s) && settings::admin(s);
    let mut out = Vec::new();
    if !search.list.is_empty() {
        let rows = search.list.iter().enumerate().map(|(i, p)| found(t, p, i, i == form.picked));
        out.push(col().key(FOUND).w_full().role("listbox").label("Found").children(rows));
    } else if known.finds.is_none() {
        let all: Vec<&str> = ["GitHub"].into_iter().chain(hosts).collect();
        let all = discovery::listed(&all, "and");
        out.push(line(format!("Looking for repos on your machines and on {all}…"), t.quiet).role("status"));
    } else if let Some(empty) = search.empty.filter(|_| refused.is_none()) {
        let check = "Check GitHub access";
        let (more, link) = if connect {
            (String::new(), Some(link(cx, "newbot.github", check, Page::Account)))
        } else if settings::cloud(s) {
            (" Ask a workspace admin to check GitHub access.".into(), None)
        } else if hosts.is_empty() {
            (format!(" {check} with `gh auth status`, or enter a folder path."), None)
        } else {
            let hosts = discovery::listed(&hosts, "and");
            let which = format!("or which repos fleetd's app has on {hosts}, or enter a folder path.");
            (format!(" {check} with `gh auth status`, {which}"), None)
        };
        let words = kit::said(t, &format!("{empty}{more}"), theme::sm(), t.quiet).wrap();
        out.push(beside(words, link).px(8.0).py(4.0).role("status"));
    } else if refused.is_none() {
        for p in known.finds.iter().flat_map(|f| &f.problems) {
            out.push(if p.github && connect {
                let words = small("GitHub's repos show here once GitHub is connected.", t.quiet);
                let link = link(cx, "newbot.github", "Connect GitHub", Page::Account);
                beside(words, Some(link)).px(8.0).py(4.0)
            } else {
                kit::said(t, &p.says, theme::sm(), t.quiet).wrap().px(8.0).py(4.0)
            });
        }
    }
    out.extend(refused);
    out
}

fn found(t: &'static Theme, pick: &Pick, at: usize, on: bool) -> El {
    let repo = pick.repo.clone();
    let mut row = plain_row(format!("{FOUND}.{at}"))
        .pr(8.0)
        .role("option")
        .label(pick.name.clone())
        .a11y_selected(on)
        .preserve_focus_on_press(true)
        .on_hover_change(move |s: &mut App, over: bool, _: &mut Tx| {
            if over {
                s.screens.newbot.form.picked = at;
            }
        })
        .on_press(move |s: &mut App, tx: &mut Tx| super::pick(s, repo.clone(), tx))
        .child(kind(t, &pick.repo).a11y_hidden())
        .child(named(t, pick.name.clone()));
    if on {
        row = row.fill(t.selected);
    }
    if !pick.detail.is_empty() {
        row = row.child(detail(t, pick.detail.clone()));
    }
    row
}

fn failed(cx: &Cx<App>, t: &'static Theme, message: &str, fix: Option<&str>) -> Vec<El> {
    let said = |words: &str, color| kit::said(t, words, theme::md(), color).wrap().px(8.0).pb(8.0);
    let body = body(cx).key("newbot.failed").role("alert").child(said(message, t.text));
    let body = body.children(fix.map(|f| said(f, t.quiet)));
    let back = |s: &mut App, _: &mut Tx| super::back(s);
    let back = kit::button(cx, "newbot.back", "Back", Kind::Primary, back).build();
    vec![body, foot().child(buttons([Some(cancel(cx)), Some(back)]))]
}

/// Made, or being made: each repo as it comes in.
fn progress(mine: &State, cx: &Cx<App>, t: &'static Theme) -> Vec<El> {
    let running = mine.flow.busy();
    let mut body = body(cx);
    if let Phase::Made(bot) = &mine.flow.phase
        && !super::ours(&bot.id.machine)
    {
        let at = text(format!("In {}", tilde(&bot.path))).font(theme::sm()).color(t.quiet);
        body = body.child(at.truncate().help_when_truncated(tilde(&bot.path)).px(8.0).pb(4.0));
    }
    let body = body.children(mine.flow.jobs.iter().map(|j| job(mine, cx, t, j)));
    let close = |s: &mut App, _: &mut Tx| super::close(s);
    let (words, label) = if running {
        (Some(small("Closing this doesn't stop it.", t.quiet).grow(1.0)), "Hide")
    } else {
        (None, "Done")
    };
    let done = kit::button(cx, "newbot.done", label, Kind::Primary, close).build();
    vec![body, foot().child(buttons([words, Some(done)]))]
}

/// The bot that has the copy in a clone's way, when the workspace didn't say that nobody does.
fn holder<'a>(mine: &'a State, repo: &Repo, copy: &Copy) -> Option<&'a str> {
    let (Phase::Made(bot), Repo::Clone(repo)) = (&mine.flow.phase, repo) else {
        return None;
    };
    if copy.free {
        return None;
    }
    let mut others = mine.known.bots.iter().filter(|b| {
        b.archived.is_none() && b.machine == bot.id.machine && b.project != bot.id.project
    });
    let holds = |b: &&Known| match &copy.at {
        Some(at) => discovery::trimmed(&b.root) == discovery::trimmed(at),
        None => b.repos.iter().any(|r| {
            r.checkout.project == b.project
                && r.checkout.machine == b.machine
                && r.key.as_deref().and_then(repo::of_key).is_some_and(|of| of.eq_ignore_ascii_case(repo))
        }),
    };
    others.find(holds).map(|b| b.title.as_str())
}

fn job(mine: &State, cx: &Cx<App>, t: &'static Theme, job: &Job) -> El {
    let shown = job.repo.shown();
    let id = format!("newbot.job.{}", job.key);
    let (dots, word) = match &job.row {
        Row::Waiting => (Glyph::Queued, "Waiting"),
        Row::Adding { .. } => (Glyph::Working, "Adding"),
        Row::Added { .. } => (Glyph::Done, "Added"),
        Row::Failed { .. } => (Glyph::Failed, "Failed"),
    };
    let dots = glyph(t, dots, &job.key, 2.0);
    let dots = row().center().w(14.0).role("img").label(word).child(dots);
    let mut line = plain_row(format!("{id}.row")).pr(4.0).child(dots).child(named(t, shown.clone()));
    let says = match &job.row {
        Row::Waiting => Some("Waiting for the bot".into()),
        Row::Adding { says, .. } => Some(says.clone()),
        Row::Added { archived: Some(bot) } => {
            let named = |b: &&Known| b.machine == bot.machine && b.project == bot.project;
            let title = mine.known.bots.iter().find(named);
            let title = title.map_or(&*bot.project, |b| &b.title);
            Some(format!("{title} archived: its chat stays"))
        }
        _ => None,
    };
    line = match says {
        Some(says) => line.child(detail(t, says).key(format!("{id}.says"))),
        None => line.child(el().grow(1.0)),
    };
    let mut out = col().key(id.clone()).w_full();
    let mut more = Vec::new();
    if let Row::Adding { part: Some(part), .. } = job.row {
        let part = part.clamp(0.0, 1.0);
        let full = el().h(3.0).grow(part).radius(2.0).fill(t.accent_fill);
        more.push(
            row()
                .h(3.0)
                .mb(4.0)
                .radius(2.0)
                .fill(t.hairline)
                .role("progressbar")
                .label(format!("Cloning {shown}"))
                .range_value(f64::from(part * 100.0).round(), 0.0, 100.0)
                .child(full)
                .child(el().grow(1.0 - part)),
        );
    }
    if let Row::Failed { says, copy } = &job.row {
        let again = |using: Option<Use>| {
            let key = job.key.clone();
            TxHandler::new(move |s: &mut App, _: &mut Tx| super::retry(s, &key, using))
        };
        if copy.is_none() {
            line = line.child(kit::button(cx, format!("{id}.retry"), "Retry", Kind::Secondary, again(None)).build());
        }
        let key = job.key.clone();
        let out = TxHandler::new(move |s: &mut App, _: &mut Tx| super::dismiss(s, &key));
        line = line.child(cross(cx, format!("{id}.out"), format!("Leave out {shown}"), out));
        let holder = copy.as_ref().and_then(|c| holder(mine, &job.repo, c));
        let says = match holder {
            Some(bot) => format!("{says} It is the bot {bot}'s."),
            None => says.clone(),
        };
        more.push(kit::said(t, &says, theme::sm(), t.quiet).wrap().pb(4.0));
        if copy.is_some() {
            let same = || kit::button(cx, format!("{id}.same"), "Use the same copy", Kind::Primary, again(Some(Use::Same)));
            let copy = kit::button(cx, format!("{id}.copy"), "Make a separate copy", Kind::Secondary, again(Some(Use::Separate)));
            let both = row().flex_wrap().gap(4.0).pb(4.0);
            more.push(both.children(holder.is_none().then(|| same().build())).child(copy.build()));
        }
    }
    out = out.child(line);
    if !more.is_empty() {
        out = out.child(col().w_full().pl(INDENT).pr(8.0).children(more));
    }
    out.transition(theme::fade())
}
