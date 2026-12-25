//! Files, pictures and artifacts, opened and saved: the panel's Artifacts tab, with the list of both, and one of them
//! in the list's place.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use link::calls::files::{Artifact, Ask, Doc, Framed, Heard, Listing, Looked, Sent, Show, To, Trouble, kind};
use link::model::BotId;
use rune::{Cx, El, Tx};

use super::panel::Tab;
use super::part::Place;
use super::Part;
use crate::State as App;
use crate::kit::{Item, Toast, item};

mod card;
mod grid;
mod lines;
mod links;
mod list;
mod open;
mod pdf;
pub mod picture;
mod say;
mod tree;

pub(crate) use card::{card, moves, open_sent, own_caption};
pub(crate) use links::{cards, follow, marked, seen, wanted};
pub(crate) use say::size;

/// What was read last, and why it couldn't be read again: a list stays on show when the link goes.
struct Got<T> {
    good: Option<T>,
    trouble: Option<Trouble>,
}

impl<T> Default for Got<T> {
    fn default() -> Self {
        Got {
            good: None,
            trouble: None,
        }
    }
}

impl<T> Got<T> {
    fn came(&mut self, got: Result<T, Trouble>) {
        match got {
            Ok(good) => {
                self.good = Some(good);
                self.trouble = None;
            }
            Err(e) => self.trouble = Some(e),
        }
    }
}

/// An artifact with its words as its page takes them; none for a web page, which may have a web view.
struct Report {
    of: Arc<Artifact>,
    words: Arc<str>,
    web: Option<rune::NativeView>,
}

enum What {
    /// At the newest version when none is named.
    Report {
        name: String,
        version: Option<u64>,
        got: Got<Report>,
    },
    File {
        file: Sent,
        got: Got<Looked>,
        body: Box<Body>,
        sheet: usize,
    },
}

/// What a file's view keeps, made once as the file comes.
#[derive(Default)]
enum Body {
    #[default]
    None,
    Page(Arc<str>),
    Lines(lines::Lines),
    Tree(tree::Tree),
    Grid(grid::Grid),
    Picture(rune::Image),
    Pdf(Box<pdf::Pdf>),
}

struct Open {
    bot: BotId,
    what: What,
}

/// A file on its way to this computer: how far, of how much.
#[derive(Clone, Copy, PartialEq)]
pub(crate) struct Way {
    pub done: u64,
    /// 0 while it isn't known.
    pub total: u64,
    /// To be opened, not kept.
    pub opens: bool,
}

/// Makes the view of a report that is a web page.
pub type Web = fn(Framed) -> Option<rune::NativeView>;

#[derive(Default)]
pub struct State {
    /// The tab is on show.
    on: bool,
    /// The panel is, on whichever tab.
    beside: bool,
    lists: Vec<(BotId, Got<Arc<Listing>>)>,
    open: Option<Open>,
    /// Grows with every change of what is on show, for the memos.
    version: u64,
    /// By the file's id.
    ways: BTreeMap<String, Way>,
    /// Here now, to be opened with this computer's app at the next frame.
    ready: Vec<PathBuf>,
    /// The same for a report in the browser.
    page: Option<String>,
    /// Whether text wraps, once the person said.
    wrap: Option<bool>,
    /// How wide a page has it, once it was laid out.
    across: f32,
    /// The chat's pictures that are on show large or being copied.
    originals: Vec<picture::Original>,
    cache: Option<Arc<rune::ImageCache>>,
    /// Shows a report that is a web page in the window, where this computer can; else the browser does.
    web: Option<Web>,
    /// What draws a PDF's pages, when it isn't this program itself.
    pages: Option<PathBuf>,
}

impl State {
    fn list(&self, bot: &BotId) -> Option<&Got<Arc<Listing>>> {
        self.lists.iter().find(|(b, _)| b == bot).map(|(_, l)| l)
    }

    pub(crate) fn way(&self, file: &str) -> Option<Way> {
        self.ways.get(file).copied()
    }
}

impl Part for State {
    fn wide(s: &App, tab: Tab) -> bool {
        tab == Tab::Artifacts && wide(s)
    }

    fn back(s: &mut App, tab: Tab, tx: &mut Tx) -> bool {
        tab == Tab::Artifacts && back(s, tx)
    }

    fn tab(s: &mut App, tab: Option<Tab>) {
        let on = tab == Some(Tab::Artifacts);
        if s.screens.files.on && !on {
            close(s);
        }
        s.screens.files.on = on;
        // Whichever tab is on show: this one joins the row once there is something in the list.
        let beside = tab.is_some();
        if beside && !s.screens.files.beside {
            read_list(s);
        }
        s.screens.files.beside = beside;
    }

    fn bot(s: &mut App) {
        close(s);
        if s.screens.files.beside {
            read_list(s);
        }
    }

    fn tick(s: &mut App, _: f64, tx: &mut Tx) -> bool {
        let ready = std::mem::take(&mut s.screens.files.ready);
        let mut draw = picture::tick(s, tx) | pdf::tick(s, tx);
        for path in ready {
            if let Err(e) = tx.open_path(&path) {
                let name = path.file_name().unwrap_or_default().to_string_lossy();
                s.toast = Some(Toast::new(format!("Couldn’t open {name}"), e.to_string()).bad());
                draw = true;
            }
        }
        if let Some(at) = s.screens.files.page.take() {
            let opened = |s: &mut App, did: Result<(), rune::OpenUrlError>, _: &mut Tx| {
                if let Err(e) = did {
                    unopened(s, e.to_string());
                }
            };
            if let Err(e) = tx.open_url_then(&at, opened) {
                unopened(s, e.to_string());
                draw = true;
            }
        }
        draw
    }

    fn takes(to: &Place) -> bool {
        matches!(to, Place::Artifact(bot, ..) if super::has(&Place::Tab(bot.clone(), Tab::Artifacts)))
    }

    fn go(s: &mut App, to: Place, tx: &mut Tx) {
        let Place::Artifact(bot, name, version) = to else {
            return;
        };
        super::go(s, Place::Tab(bot.clone(), Tab::Artifacts), tx);
        open_report(s, bot, name, version);
    }
}

fn unopened(s: &mut App, why: String) {
    s.toast = Some(Toast::new("Couldn’t open the report", why).bad());
}

fn read_list(s: &App) {
    if let Some(bot) = &s.open {
        s.send(Ask::List(bot.clone()).into());
    }
}

/// The pictures decoded here, on threads of their own.
fn cache(s: &mut App) -> Arc<rune::ImageCache> {
    let waker = s.screens.chat.pictures.waker.clone();
    let made = || Arc::new(rune::ImageCache::new(waker.unwrap_or_else(|| Arc::new(|| {}))));
    s.screens.files.cache.get_or_insert_with(made).clone()
}

/// A check has no program of its own that draws pages: this one does it.
pub fn pages_from(s: &mut App, program: PathBuf) {
    s.screens.files.pages = Some(program);
}

/// The program's own way to show web pages in its window.
pub fn web_with(s: &mut App, web: Web) {
    s.screens.files.web = Some(web);
}

/// Whether the pages of the PDF on show are drawn: a picture of the window waits for them.
pub fn settled(s: &App) -> bool {
    !matches!(shown(s), Some(Body::Pdf(pdf)) if !pdf.settled())
}

/// What the link says.
pub fn heard(s: &mut App, heard: Heard) {
    if let Heard::Looked { file, got } = &heard {
        picture::came(s, file, got);
    }
    let cache = cache(s);
    let wake = s.screens.chat.pictures.waker.clone();
    let mine = &mut s.screens.files;
    mine.version += 1;
    match heard {
        Heard::Listed { bot, all } => {
            if !mine.lists.iter().any(|(b, _)| *b == bot) {
                mine.lists.push((bot.clone(), Got::default()));
            }
            if let Some((_, list)) = mine.lists.iter_mut().find(|(b, _)| *b == bot) {
                list.came(all);
            }
        }
        Heard::Artifact {
            bot,
            name,
            version,
            got,
        } => {
            let Some(open) = mine.open.as_mut().filter(|o| o.bot == bot) else {
                return;
            };
            if let What::Report {
                name: n,
                version: v,
                got: held,
            } = &mut open.what
                && *n == name
                && *v == version
            {
                // The same again: its page stays as it is.
                if let (Some(good), Ok(of)) = (&held.good, &got)
                    && good.of == *of
                {
                    held.trouble = None;
                    return;
                }
                let shows = mine.web;
                held.came(got.map(|of| {
                    let html = of.this.format == "html";
                    let web = shows.filter(|_| html).and_then(|web| web(Framed::new(&of)?));
                    let words = if html { "" } else { &of.content };
                    Report {
                        words: words.into(),
                        web,
                        of,
                    }
                }));
            }
        }
        Heard::Page { at, .. } => match at {
            Ok(at) => mine.page = Some(at),
            Err(why) => unopened(s, why),
        },
        Heard::Looked { file, got } => {
            let Some(What::File {
                file: f,
                got: held,
                body,
                sheet,
            }) = mine.open.as_mut().map(|o| &mut o.what)
            else {
                return;
            };
            if f.id != file {
                return;
            }
            if let Ok(looked) = &got {
                **body = match (&looked.doc, looked.show) {
                    (Doc::Bytes(bytes), Show::Pdf) => {
                        Body::Pdf(pdf::Pdf::open(bytes.clone(), mine.pages.clone(), wake).into())
                    }
                    _ => Body::of(looked, &cache),
                };
                if let Doc::Book { at, .. } = looked.doc {
                    *sheet = at;
                }
            }
            held.came(got);
        }
        Heard::Taking { file, done, total } => {
            if let Some(way) = mine.ways.get_mut(&file) {
                (way.done, way.total) = (done, total);
            }
        }
        Heard::Took { file, to, result } => took(s, &file, &to, result),
    }
}

impl Body {
    fn of(looked: &Looked, cache: &rune::ImageCache) -> Body {
        match (&looked.doc, looked.show) {
            (Doc::Text(text), Show::Markdown) => Body::Page(text.clone()),
            (Doc::Text(text), Show::Code(lang)) => Body::Lines(lines::Lines::of(text, lang)),
            (Doc::Text(text), _) => Body::Lines(lines::Lines::of(text, "")),
            (Doc::Json(text), _) => Body::Tree(tree::Tree::of(text)),
            (Doc::Table(table) | Doc::Book { table, .. }, _) => Body::Grid(grid::Grid::of(table)),
            (Doc::Bytes(bytes), Show::Image) => {
                Body::Picture(picture::decoded(cache, bytes.clone(), 1200.0))
            }
            (Doc::Bytes(_), _) => Body::None,
        }
    }
}

fn took(s: &mut App, file: &str, to: &To, result: Result<PathBuf, String>) {
    let mine = &mut s.screens.files;
    mine.ways.remove(file);
    match (result, to) {
        (Ok(path), To::Open) => mine.ready.push(path),
        (Ok(path), _) => {
            let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
            let show = move |s: &mut App, tx: &mut Tx| {
                if let Err(e) = tx.reveal_path(&path) {
                    s.toast = Some(Toast::new("Couldn’t show the file", e.to_string()).bad());
                }
            };
            let place = if *to == To::Downloads { " to Downloads" } else { "" };
            let toast = Toast::new(format!("Saved {name}{place}"), "").good();
            s.toast = Some(toast.action("Show", show));
        }
        // Cancelled.
        (Err(why), _) if why.is_empty() => {}
        (Err(why), to) => {
            let verb = if matches!(to, To::Open) { "open" } else { "save" };
            let title = format!("Couldn’t {verb} the file");
            s.toast = Some(Toast::new(title, why).bad());
        }
    }
}

/// Brings a file to this computer; nothing while it is on its way already.
pub fn take(s: &mut App, bot: &BotId, file: &Sent, to: To) {
    let mine = &mut s.screens.files;
    if mine.ways.contains_key(&file.id) {
        return;
    }
    let way = Way {
        done: 0,
        total: 0,
        opens: matches!(to, To::Open),
    };
    mine.ways.insert(file.id.clone(), way);
    mine.version += 1;
    let ask = Ask::Take {
        bot: bot.clone(),
        file: file.id.clone(),
        name: file.name.clone(),
        mime: file.mime.clone(),
        to,
    };
    s.send(ask.into());
}

/// What is on show of the file that is open.
fn shown(s: &App) -> Option<&Body> {
    match &s.screens.files.open.as_ref()?.what {
        What::File { body, .. } => Some(body),
        What::Report { .. } => None,
    }
}

fn shown_mut(s: &mut App) -> Option<&mut Body> {
    match &mut s.screens.files.open.as_mut()?.what {
        What::File { body, .. } => Some(body),
        What::Report { .. } => None,
    }
}

/// Another sheet of the workbook on show; the last one stays until it comes.
fn sheet(s: &mut App, at: usize) {
    if let Some(Open {
        what: What::File { file, sheet, .. },
        ..
    }) = &mut s.screens.files.open
        && *sheet != at
    {
        *sheet = at;
        let ask = Ask::Sheet {
            file: file.id.clone(),
            sheet: at,
        };
        s.send(ask.into());
    }
}

/// Asks where, then saves it there.
pub(crate) fn save_as(bot: &BotId, file: &Sent, tx: &mut Tx) {
    let options = rune::FileDialogOptions {
        file_name: Some(kind::safe_name(&file.name, &file.mime)),
        ..Default::default()
    };
    let (bot, file) = (bot.clone(), file.clone());
    tx.save_file(options, move |s: &mut App, to, _| match to {
        Ok(Some(to)) => take(s, &bot, &file, To::Save(to)),
        Ok(None) => {}
        Err(e) => {
            let title = format!("Couldn’t save {}", file.name);
            s.toast = Some(Toast::new(title, e.to_string()).bad());
        }
    });
}

/// Whether the window shows it; what it can't goes to this computer's own app.
fn shows(file: &Sent) -> bool {
    Show::of(&file.name, &file.mime) != Show::App
}

pub fn open_file(s: &mut App, bot: &BotId, file: &Sent) {
    if !shows(file) {
        return take(s, bot, file, To::Open);
    }
    close(s);
    let ask = Ask::Look {
        bot: bot.clone(),
        file: file.id.clone(),
        name: file.name.clone(),
        mime: file.mime.clone(),
    };
    s.send(ask.into());
    let what = What::File {
        file: file.clone(),
        got: Got::default(),
        body: Box::default(),
        sheet: 0,
    };
    let mine = &mut s.screens.files;
    mine.wrap = None;
    mine.version += 1;
    mine.open = Some(Open {
        bot: bot.clone(),
        what,
    });
}

pub fn open_report(s: &mut App, bot: BotId, name: String, version: Option<u64>) {
    if shown(s).is_some() {
        close(s);
    }
    s.send(
        Ask::Artifact {
            bot: bot.clone(),
            name: name.clone(),
            version,
        }
        .into(),
    );
    let mine = &mut s.screens.files;
    mine.version += 1;
    // Another version of the one on show takes its place once it is here.
    let held = match mine.open.take() {
        Some(Open {
            bot: b,
            what: What::Report { name: n, got, .. },
        }) if b == bot && n == name => Got {
            good: got.good,
            trouble: None,
        },
        _ => Got::default(),
    };
    let what = What::Report {
        name,
        version,
        got: held,
    };
    mine.open = Some(Open { bot, what });
}

/// Back to the list; false when that is what is on show.
fn close(s: &mut App) -> bool {
    let Some(open) = s.screens.files.open.take() else {
        return false;
    };
    s.screens.files.version += 1;
    match open.what {
        What::Report { .. } => s.send(Ask::Left.into()),
        What::File { file, .. } => close_file(s, file.id),
    }
    true
}

/// A file isn't on show any more, unless it is somewhere else.
fn close_file(s: &App, id: String) {
    let mine = &s.screens.files;
    let open = matches!(&mine.open, Some(Open { what: What::File { file, .. }, .. }) if file.id == id);
    if !open && !mine.originals.iter().any(|o| o.is(&id)) {
        s.send(Ask::Close(id).into());
    }
}

/// Reads again what is on show and couldn't be read.
fn again(s: &mut App) {
    let mine = &mut s.screens.files;
    mine.version += 1;
    let bot = s.open.clone();
    let ask = match &mut mine.open {
        None => {
            let Some(bot) = bot else { return };
            if let Some((_, list)) = mine.lists.iter_mut().find(|(b, _)| *b == bot) {
                list.trouble = None;
            }
            Ask::List(bot)
        }
        Some(Open { bot, what }) => match what {
            What::Report { name, version, got } => {
                got.trouble = None;
                Ask::Artifact {
                    bot: bot.clone(),
                    name: name.clone(),
                    version: *version,
                }
            }
            What::File { file, got, .. } => {
                got.trouble = None;
                Ask::Look {
                    bot: bot.clone(),
                    file: file.id.clone(),
                    name: file.name.clone(),
                    mime: file.mime.clone(),
                }
            }
        },
    };
    s.send(ask.into());
}

/// What a file's row and card offer on a right press.
fn file_menu(bot: &BotId, file: &Sent) -> Vec<Item> {
    use crate::icons;
    let with = |run: fn(&mut App, &BotId, &Sent, &mut Tx)| {
        let (bot, file) = (bot.clone(), file.clone());
        move |s: &mut App, tx: &mut Tx| run(s, &bot, &file, tx)
    };
    let mut out = Vec::new();
    if shows(file) {
        out.push(item("Open", with(card::open)).into());
    }
    out.extend([
        item("Open in app", with(|s, b, f, _| take(s, b, f, To::Open))).icon(&icons::EXTERNAL_LINK).into(),
        Item::Line,
        item("Save…", with(|_, b, f, tx| save_as(b, f, tx))).icon(&icons::DOWNLOAD).into(),
        item("Save to Downloads", with(|s, b, f, _| take(s, b, f, To::Downloads))).into(),
    ]);
    out
}

/// The panel's Artifacts tab.
pub fn tab(s: &App, cx: &mut Cx<App>) -> El {
    match &s.screens.files.open {
        Some(open) => open::view(s, cx, open),
        None => list::view(s, cx),
    }
}

/// Whether the panel takes its wide width: one is open, read at a page's measure.
pub fn wide(s: &App) -> bool {
    s.screens.files.open.is_some()
}

/// How many artifacts and files the bot on show has; `None` until they are heard.
pub fn count(s: &App) -> Option<usize> {
    let all = s.screens.files.list(s.open.as_ref()?)?.good.as_ref()?;
    Some(all.artifacts.len() + all.files.len())
}

/// Closes what is open, for the list; false when the list is on show already.
pub fn back(s: &mut App, _: &mut Tx) -> bool {
    close(s)
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::channel;

    use link::calls;
    use link::model::Command;

    use super::*;

    #[test]
    fn the_list_is_read_with_the_panel_on_any_tab() {
        let (link, asked) = channel();
        let mut s = App {
            link: Some(link),
            open: Some(BotId::default()),
            ..App::default()
        };
        let lists = || {
            let list = |c: &Command| matches!(c, Command::Ask(calls::Ask::Files(Ask::List(_))));
            asked.try_iter().filter(list).count()
        };
        State::tab(&mut s, Some(Tab::Artifacts));
        assert_eq!(lists(), 1);
        State::tab(&mut s, None);
        State::bot(&mut s);
        assert_eq!(lists(), 0);
        State::tab(&mut s, Some(Tab::Agents));
        assert_eq!(lists(), 1);
        State::bot(&mut s);
        assert_eq!(lists(), 1);
    }
}
