//! One of them in the list's place: an artifact with its versions, or a file in the way its kind is read.

use std::sync::Arc;

use link::calls::files::{Artifact, Ask, Doc, Looked, Sent, Show, To, Trouble};
use link::model::BotId;
use rune::{Cx, El, Image, SurfaceFit, Tx, col, el, row, text};

use super::{Body, Open, What, again, grid, lines, list, open_report, pdf, save_as, say, take, tree};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{Item, Kind, Menu, Selects, button, icon_button, item};
use crate::screens::blocks::document;
use crate::theme::{self, Weight, radius};

pub(super) fn view(s: &App, cx: &mut Cx<App>, open: &Open) -> El {
    let back = button(cx, "files.back", "All artifacts", Kind::Quiet, |s: &mut App, tx: &mut Tx| {
        super::back(s, tx);
    });
    let back = row().w_full().h(36.0).pt(4.0).px(8.0).items_center().child(back.icon(&icons::CHEVRON_LEFT).build());
    let what = match &open.what {
        What::Report { .. } => report(s, cx, open),
        What::File { .. } => file(s, cx, open),
    };
    col().w_full().h_full().child(back).child(what)
}

fn failed(cx: &Cx<App>, what: &str, trouble: &Trouble) -> El {
    let t = theme::of(cx);
    let says = match trouble {
        Trouble::Offline => format!("Couldn’t read {what}. This app isn’t connected."),
        Trouble::Forbidden(why) => return list::note(t, why.clone()),
        Trouble::Says(why) => format!("Couldn’t read {what}. {why}"),
    };
    let retry = |s: &mut App, _: &mut Tx| again(s);
    list::note(t, says).child(button(cx, "files.again", "Try again", Kind::Secondary, retry).build())
}

/// Words on a page of their own, as wide as the tab.
fn page(s: &App, cx: &mut Cx<App>, id: &str, words: &Arc<str>) -> El {
    let wide = s.screens.files.across;
    let place = col().key("files.page").w_full().grow(1.0).min_h(0.0);
    let place = place.on_layout(|s: &mut App, [_, _, w, _]| s.screens.files.across = w);
    place.children((wide > 0.0).then(|| document(s, cx, id, words, wide)))
}

fn head(cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let head = col().w_full().pt(12.0).px(16.0).pb(12.0).gap(8.0);
    head.border_sides([0.0, 0.0, 1.0, 0.0], t.hairline)
}

fn title(cx: &Cx<App>, says: &str) -> El {
    let t = theme::of(cx);
    let words = text(says.to_string()).font(theme::lg().medium()).color(t.text);
    words.wrap_anywhere().role("heading").selects(t)
}

fn quiet(cx: &Cx<App>, says: impl Into<String>) -> El {
    let font = theme::xs().features("'tnum' 1");
    text(says.into()).font(font).color(theme::of(cx).quiet)
}

fn report(s: &App, cx: &mut Cx<App>, open: &Open) -> El {
    let What::Report { name, version, got } = &open.what else {
        return row();
    };
    let t = theme::of(cx);
    let Some(r) = &got.good else {
        return match &got.trouble {
            Some(e) => failed(cx, "the artifact", e),
            None => list::loading(t, "Loading the artifact"),
        };
    };
    let now = s.shell.now.unwrap_or_else(|| cx.unix_ms());
    let h24 = cx.uses_24_hour_time();
    let this = &r.of.this;
    let newest = r.of.versions.iter().map(|v| v.version).max().unwrap_or(this.version);
    let mut tools = row().w_full().min_h(26.0).gap(8.0).items_center();
    if r.of.versions.len() > 1 {
        const KEY: &str = "files.version";
        let pick = move |s: &mut App, _: &mut Tx| {
            s.menu = Some(Menu::under(KEY, "Versions", move |s| versions(s, now, h24)).min_w(260.0));
        };
        let on = s.menu.as_ref().is_some_and(|m| m.is_at(KEY));
        let says = say::version(this, newest, now, h24);
        tools = tools.child(
            row()
                .key(KEY)
                .h(36.0)
                .min_w(0.0)
                .shrink()
                .pl(12.0)
                .pr(10.0)
                .gap(8.0)
                .items_center()
                .radius(radius::SM)
                .border(1.0, t.field_border)
                .fill(if on { t.hover } else { t.raised })
                .hover_fill(t.hover)
                .cursor(rune::Cursor::Pointer)
                .role("button")
                .label(format!("Version: {says}"))
                .expanded(on)
                .focusable(true)
                .on_press(pick)
                .child(text(says).font(theme::md()).color(t.text).truncate().min_w(0.0).shrink())
                .child(icon(&icons::CHEVRON_DOWN, 12.0, t.quiet)),
        );
    } else {
        tools = tools.child(quiet(cx, say::line(this, now, h24)));
    }
    if this.version < newest {
        let (bot, name) = (open.bot.clone(), name.clone());
        let show = move |s: &mut App, _: &mut Tx| open_report(s, bot.clone(), name.clone(), None);
        tools = tools.child(button(cx, "files.newest", "Show the newest", Kind::Quiet, show).build());
    }
    // Another version is on its way, or couldn't be read, while this one stays.
    if version.is_some_and(|v| v != this.version) && got.trouble.is_none() {
        tools = tools.child(quiet(cx, "Loading…"));
    }
    let head = head(cx).child(title(cx, &this.title)).child(tools);
    let words = if let Some(view) = &r.web {
        // White until the report says otherwise, as a page in a browser. The view lies on top, so the line is around it, and
        // Rune takes it away behind a dialog: under the drawing it would stay, but a window drawn on the CPU is black there.
        let page = el().key("files.web").w_full().h_full().radius(radius::SM - 1.0).native_view(view);
        let page = col().w_full().h_full().padding(1.0).radius(radius::SM).fill(rune::Color::WHITE).child(page);
        let page = page.border(1.0, t.hairline).role("group").label(this.title.clone());
        col().w_full().grow(1.0).min_h(0.0).padding(12.0).child(page)
    } else if this.format == "html" {
        web(cx, &r.of)
    } else {
        page(s, cx, &format!("artifact.{name}"), &r.words)
    };
    // What was read last stands while the link is down.
    let stands = version.is_none_or(|v| v == this.version);
    let trouble = got.trouble.as_ref().filter(|e| !(stands && **e == Trouble::Offline));
    let trouble = trouble.map(|e| failed(cx, "that version", e));
    col().w_full().grow(1.0).min_h(0.0).child(head).children(trouble).child(words)
}

/// A report that is a web page: the browser shows it, held apart there (link: calls/files/web.rs).
fn web(cx: &Cx<App>, of: &Arc<Artifact>) -> El {
    let says = "This report is a web page. It opens in your browser, where it can run but not load or send anything.";
    let of = of.clone();
    let press = move |s: &mut App, _: &mut Tx| s.send(Ask::Page(of.clone()).into());
    let open = button(cx, "files.browser", "Open in browser", Kind::Primary, press).icon(&icons::EXTERNAL_LINK);
    let words = text(says).font(theme::md()).color(theme::of(cx).quiet);
    let place = col().w_full().padding(16.0).gap(12.0).items_start();
    place.child(words.wrap()).child(open.build())
}

fn versions(s: &App, now: i64, h24: bool) -> Vec<Item> {
    let Some(Open {
        bot,
        what: What::Report { name, got, .. },
    }) = &s.screens.files.open
    else {
        return Vec::new();
    };
    let Some(r) = &got.good else {
        return Vec::new();
    };
    let mut all: Vec<_> = r.of.versions.iter().collect();
    all.sort_by_key(|v| std::cmp::Reverse(v.version));
    let newest = all.first().map_or(0, |v| v.version);
    let one = |v: &&link::calls::files::Version| {
        let (bot, name, n) = (bot.clone(), name.clone(), v.version);
        let to = (n != newest).then_some(n);
        let show = move |s: &mut App, _: &mut Tx| open_report(s, bot.clone(), name.clone(), to);
        item(say::version(v, newest, now, h24), show).checked(n == r.of.this.version).into()
    };
    all.iter().map(one).collect()
}

fn tool(cx: &Cx<App>, key: &str, label: &str, press: impl Fn(&mut App, &mut Tx) + 'static) -> El {
    button(cx, key, label, Kind::Quiet, press).build()
}

/// Opens it with this computer's own app, or says how far it is.
fn in_app(s: &App, cx: &Cx<App>, bot: &BotId, file: &Sent, kind: Kind) -> El {
    let (b, f) = (bot.clone(), file.clone());
    let way = s.screens.files.way(&file.id);
    let label = match way {
        Some(w) if w.total > 0 => say::part(w.done, w.total),
        Some(_) => "Opening…".into(),
        None => "Open in app".into(),
    };
    let press = move |s: &mut App, _: &mut Tx| take(s, &b, &f, To::Open);
    button(cx, "files.app", label, kind, press)
        .icon(&icons::EXTERNAL_LINK)
        .disabled(way.is_some())
        .build()
        .help("Open in this computer’s app for it")
}

fn save(cx: &Cx<App>, bot: &BotId, file: &Sent) -> El {
    let (bot, file) = (bot.clone(), file.clone());
    let press = move |_: &mut App, tx: &mut Tx| save_as(&bot, &file, tx);
    icon_button(cx, "files.save", &icons::DOWNLOAD, "Save…", 26.0, press)
}

/// Whether text goes on in the next line; code keeps its lines until the person says otherwise.
fn wraps(s: &App, body: &Body) -> bool {
    let code = matches!(body, Body::Lines(l) if l.is_code());
    s.screens.files.wrap.unwrap_or(!code)
}

fn tools(s: &App, cx: &Cx<App>, body: &Body) -> Option<El> {
    let t = theme::of(cx);
    let tools = row().gap(4.0).items_center();
    let change = |unfold: bool| {
        move |s: &mut App, _: &mut Tx| {
            if let Some(Body::Tree(tree)) = super::shown_mut(s) {
                if unfold { tree.unfold_all() } else { tree.fold_all() }
                s.screens.files.version += 1;
            }
        }
    };
    match body {
        Body::Tree(_) => Some(
            tools
                .child(tool(cx, "files.unfold", "Unfold all", change(true)))
                .child(tool(cx, "files.fold", "Fold all", change(false))),
        ),
        Body::Lines(_) => {
            let on = wraps(s, body);
            let press = move |s: &mut App, _: &mut Tx| {
                s.screens.files.wrap = Some(!on);
                s.screens.files.version += 1;
            };
            let label = if on { "Don’t wrap lines" } else { "Wrap lines" };
            let mut wrap = icon_button(cx, "files.wrap", &icons::WRAP_TEXT, label, 26.0, press).checked(on);
            if on {
                wrap = wrap.fill(t.selected);
            }
            Some(tools.child(wrap))
        }
        _ => None,
    }
}

fn file(s: &App, cx: &mut Cx<App>, open: &Open) -> El {
    let What::File {
        file,
        got,
        body,
        sheet,
    } = &open.what
    else {
        return row();
    };
    let t = theme::of(cx);
    let bot = &open.bot;
    let glyph: &'static rune::Icon = say::glyph(&file.mime);
    let shut = matches!(&**body, Body::Pdf(pdf) if pdf.shut().is_some());
    let elsewhere = shut || got.good.as_ref().is_some_and(|l| l.show == Show::App);
    let top = row()
        .w_full()
        .gap(8.0)
        .items_start()
        .child(row().h(24.0).items_center().child(icon(glyph, 16.0, t.quiet)))
        .child(title(cx, &file.name).grow(1.0).min_w(0.0))
        .children((!elsewhere).then(|| in_app(s, cx, bot, file, Kind::Quiet)))
        .children((!elsewhere).then(|| save(cx, bot, file)));
    let line = format!("{} · {}", say::kind(&file.name, &file.mime), say::size(file.bytes));
    let line = row()
        .w_full()
        .min_h(26.0)
        .gap(8.0)
        .items_center()
        .child(quiet(cx, line).grow(1.0))
        .children(tools(s, cx, body));
    let under = match (&got.good, &got.trouble) {
        (_, Some(e)) => failed(cx, "the file", e),
        (None, None) => list::loading(t, "Loading the file"),
        (Some(looked), None) => inside(s, cx, bot, file, looked, body, *sheet),
    };
    let under = col().w_full().grow(1.0).min_h(0.0).child(under);
    col().w_full().grow(1.0).min_h(0.0).child(head(cx).child(top).child(line)).child(under)
}

fn inside(s: &App, cx: &mut Cx<App>, bot: &BotId, file: &Sent, looked: &Looked, body: &Body, sheet: usize) -> El {
    let t = theme::of(cx);
    let id = &file.id;
    let start = looked.cut.map(|_| {
        let says = format!("Showing the first 1 MB of {}. Open it in its app for the rest.", file.name);
        quiet(cx, says).wrap().pt(12.0).px(16.0)
    });
    let with = |view: El| col().w_full().grow(1.0).min_h(0.0).children(start.clone()).child(view);
    match body {
        Body::Page(words) => with(page(s, cx, id, words)),
        Body::Lines(l) => with(lines::view(s, cx, l, id, wraps(s, body))),
        Body::Tree(tree) => with(tree::view(s, cx, tree, id)),
        Body::Grid(g) => {
            let (tabs, more) = match &looked.doc {
                Doc::Book { sheets, table, .. } => {
                    let tabs = (sheets.len() > 1).then(|| grid::sheets(t, sheets, sheet));
                    (tabs, table.more.then_some("Showing the first 10,000 rows."))
                }
                Doc::Table(table) if table.more || looked.cut.is_some() => {
                    (None, Some("Showing the first 10,000 rows or 4 MB."))
                }
                _ => (None, None),
            };
            let note = more.map(|m| format!("{m} Open it in its app for the rest."));
            grid::view(s, cx, g, id, tabs, note)
        }
        Body::Picture(image) => picture(cx, file, image),
        Body::Pdf(pdf) if pdf.shut().is_none() => pdf::view(cx, pdf, id),
        Body::Pdf(_) | Body::None => {
            let words = match body {
                Body::Pdf(pdf) => pdf.shut().unwrap_or_default().to_string(),
                _ => format!("This {} opens in its own app.", say::noun(&file.name, &file.mime)),
            };
            let words = text(words).font(theme::md()).color(t.quiet);
            let does = row().gap(8.0).items_center();
            let does = does.child(in_app(s, cx, bot, file, Kind::Secondary)).child(save(cx, bot, file));
            col().w_full().padding(16.0).gap(12.0).items_start().child(words.wrap()).child(does)
        }
    }
}

fn picture(cx: &Cx<App>, file: &Sent, image: &Image) -> El {
    let t = theme::of(cx);
    if let Some(why) = image.error() {
        return list::note(t, format!("Couldn’t show the picture. {why}"));
    }
    if !image.is_ready() {
        return list::loading(t, "Loading the picture");
    }
    let [w, h] = image.size().unwrap_or([1, 1]).map(|n| n as f32);
    // As large as it is, or as fits.
    let shown = el().key("files.picture").aspect_fit(w / h).max_w(w).max_h(h).radius(radius::MD);
    let shown = shown.pixels_fit(image.pixels(), SurfaceFit::Fill).role("img").label(file.name.clone());
    row().w_full().grow(1.0).min_h(0.0).padding(16.0).center().child(shown)
}
