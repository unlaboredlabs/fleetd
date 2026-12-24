//! The list: a bot's artifacts, then the files of its chat, the newest first.

use link::calls::files::{Sent, Summary, Trouble};
use link::model::BotId;
use rune::{Cx, El, GrowthSpec, ScrollSpec, Tx, col, el, memo, row, text};

use super::say;
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{Kind, Menu, button};
use crate::theme::{self, Theme, Weight, radius};
use crate::words;

#[derive(Clone, Copy)]
struct Look {
    t: &'static Theme,
    now: i64,
    h24: bool,
}

#[derive(Clone, Copy)]
enum Row {
    Artifact(usize),
    Label,
    File(usize),
}

/// Two quiet bars where the words come.
pub(super) fn loading(t: &'static Theme, says: &str) -> El {
    let bar = || el().h(12.0).radius(6.0).fill(t.selected);
    col()
        .w_full()
        .padding(16.0)
        .gap(12.0)
        .role("status")
        .label(says.to_string())
        .child(bar().w_full())
        .child(row().w_full().child(bar().grow(7.0)).child(el().grow(3.0)))
}

/// A line where something should be, and what can be done about it.
pub(super) fn note(t: &'static Theme, says: impl Into<String>) -> El {
    let says = text(says.into()).font(theme::md()).color(t.quiet).wrap();
    row().w_full().padding(16.0).gap(8.0).items_center().child(says.shrink())
}

pub(super) fn view(s: &App, cx: &mut Cx<App>) -> El {
    let t = theme::of(cx);
    let list = s.open.as_ref().and_then(|b| s.screens.files.list(b));
    let page = col().w_full().h_full();
    let Some(all) = list.and_then(|l| l.good.clone()) else {
        return page.child(match list.and_then(|l| l.trouble.as_ref()) {
            Some(Trouble::Offline) => note(t, "Artifacts show once you’re connected."),
            Some(Trouble::Forbidden(why)) => note(t, why.clone()),
            Some(Trouble::Says(_)) => note(t, "Couldn’t read the artifacts.").child(
                button(cx, "files.again", "Retry", Kind::Secondary, |s: &mut App, _: &mut Tx| super::again(s)).build(),
            ),
            None => loading(t, "Loading the artifacts"),
        });
    };
    if all.artifacts.is_empty() && all.files.is_empty() {
        let line = |says: &'static str, style, color| text(says).font(style).color(color).wrap().align(rune::Align::Center);
        return page.center().padding(24.0).gap(4.0).child(line("No artifacts yet", theme::md().medium(), t.text)).child(
            line("The reports and files the lead shares show here.", theme::sm(), t.quiet),
        );
    }
    let look = Look {
        t,
        now: s.shell.now.unwrap_or_else(|| cx.unix_ms()),
        h24: cx.uses_24_hour_time(),
    };
    let (artifacts, files) = (all.artifacts.len(), all.files.len());
    let labels = usize::from(files > 0);
    let at = move |i: usize| match i {
        i if i < artifacts => Row::Artifact(i),
        i if i == artifacts => Row::Label,
        i => Row::File(i - artifacts - 1),
    };
    let bot = s.open.clone().unwrap_or_default();
    let names = all.clone();
    let env = (t.dark, look.h24, words::day(look.now));
    let build = move |s: &App, i: usize| match at(i) {
        Row::Artifact(i) => {
            let a = &all.artifacts[i];
            let v = &a.newest;
            memo(artifact_key(a), (v.version, v.at.0, &v.title, env), || artifact(look, &bot, a))
        }
        Row::Label => label(t, files),
        Row::File(i) => {
            let f = &all.files[i];
            let busy = s.screens.files.way(&f.id).is_some();
            memo(file_key(f), (busy, env), || file(look, &bot, f, busy))
        }
    };
    let rows = col()
        .key("files.rows")
        .w_full()
        .growth(GrowthSpec::default())
        .virtual_rows(
            artifacts + labels + files,
            36.0,
            move |_: &App, i| {
                match at(i) {
                    Row::Artifact(i) => format!("a.{}", names.artifacts[i].name),
                    Row::Label => "files".into(),
                    Row::File(i) => format!("f.{}", names.files[i].id),
                }
                .into()
            },
            build,
        )
        .virtual_rows_version((s.screens.files.version, env))
        .role("list")
        .label("Artifacts and files");
    page.child(
        col()
            .key("files.list")
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .pt(4.0)
            .px(8.0)
            .pb(16.0)
            .scroll(ScrollSpec::default())
            .child(rows),
    )
}

fn label(t: &'static Theme, files: usize) -> El {
    row()
        .w_full()
        .h(44.0)
        .pt(12.0)
        .pb(4.0)
        .px(8.0)
        .gap(8.0)
        .items_center()
        .role("heading")
        .child(text("Files").font(theme::md().lh(18.0).strong()).color(t.text))
        .child(text(say::count(files)).font(theme::xs().features("'tnum' 1")).color(t.faint))
}

fn line(l: Look, key: String, glyph: &'static rune::Icon, title: &str, at: i64, gives_way: bool) -> El {
    let t = l.t;
    row()
        .key(key)
        .w_full()
        .h(36.0)
        .px(8.0)
        .gap(8.0)
        .items_center()
        .radius(radius::ROW)
        .hover_group()
        .hover_fill(t.hover)
        .hover_motion(theme::QUICK, theme::QUICK)
        .press(t.selected)
        .cursor(rune::Cursor::Pointer)
        .role("button")
        .label(title.to_string())
        .focusable(true)
        .child(icon(glyph, 14.0, t.quiet))
        .child(text(title.to_string()).font(theme::md()).color(t.text).truncate().grow(1.0).min_w(0.0))
        .child(
            text(say::when(at, l.now, l.h24))
                .font(theme::xs().features("'tnum' 1"))
                .color(t.faint)
                .nowrap()
                .group_opacity(1.0, if gives_way { 0.0 } else { 1.0 }),
        )
}

/// A row's key: what its memo is found by too.
fn artifact_key(a: &Summary) -> String {
    format!("a.{}", a.name)
}

fn file_key(f: &Sent) -> String {
    format!("f.{}", f.id)
}

fn artifact(l: Look, bot: &BotId, a: &Summary) -> El {
    let v = &a.newest;
    let (bot, name) = (bot.clone(), a.name.clone());
    line(l, artifact_key(a), say::format_glyph(&v.format), &v.title, v.at.0, false)
        .help(say::detail(v))
        .on_press(move |s: &mut App, _: &mut Tx| super::open_report(s, bot.clone(), name.clone(), None))
}

fn file(l: Look, bot: &BotId, f: &Sent, busy: bool) -> El {
    let t = l.t;
    let says = format!("{} · {}", say::kind(&f.name, &f.mime), say::size(f.bytes));
    let (b, file) = (bot.clone(), f.clone());
    let opens = move |s: &mut App, _: &mut Tx| super::open_file(s, &b, &file);
    let (b, file) = (bot.clone(), f.clone());
    let menu = move |s: &mut App, p: rune::PointerPress, _: &mut Tx| {
        let (b, file) = (b.clone(), file.clone());
        s.menu = Some(Menu::at(p, file.name.clone(), move |_| super::file_menu(&b, &file)));
    };
    let (b, file) = (bot.clone(), f.clone());
    let save = row()
        .key(format!("save.{}", f.id))
        .center()
        .size(24.0, 24.0)
        .radius(radius::SM)
        .hover_fill(t.selected)
        .cursor(rune::Cursor::Pointer)
        .role("button")
        .label(format!("Save {}", f.name))
        .help("Save…")
        .focusable(true)
        .on_press(move |_: &mut App, tx: &mut Tx| super::save_as(&b, &file, tx))
        .child(icon(&icons::DOWNLOAD, 14.0, t.quiet))
        .group_opacity(0.0, 1.0);
    // The button takes the time's place while the row is pointed at.
    let row = line(l, file_key(f), say::glyph(&f.mime), &f.name, f.at.0, !busy)
        .help(says)
        .on_press(opens)
        .on_secondary_press(menu);
    if busy {
        return row.busy(true).opacity(0.6);
    }
    row.child(save.pin(Some(6.0), Some(6.0), None, None))
}
