//! A PDF: its pages one under another at the panel's width, or zoomed. Only those near the view are drawn, by a
//! second run of the program, and kept. Their words are picked and copied by their places on the page.

use std::ops::Range;
use std::path::PathBuf;
use std::sync::Arc;

use rune::{
    Cursor, Cx, Drag, DragAutoScroll, El, Key, KeyEvent, Phase, Pixels, PointerPress, ScrollPos, SurfaceFit, Tx,
    Waker, col, el, row, text,
};

use super::say;
use crate::State as App;
use crate::icons;
use crate::kit::{Item, Kind, Menu, button, icon_button, item};
use crate::theme::{self, radius};

mod run;
mod words;

use run::{News, Run, Wish};
use words::Words;

const ZOOMS: [f32; 7] = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0, 3.0];
const FIT: usize = 2;
/// Room around the pages, and between two.
const SIDE: f32 = 16.0;
const GAP: f32 = 12.0;
/// The longest side Rune draws a picture with.
const LONGEST: f32 = 4096.0;
/// The most pixels of pages out of sight.
const AHEAD: f32 = 16e6;

struct Page {
    /// Its height for a width of 1.
    tall: f32,
    /// With the width in pixels it was drawn for.
    drawn: Option<(u32, Pixels)>,
    words: Option<Words>,
    lost: bool,
}

/// A page, and a place between two of its characters.
type Spot = (usize, usize);

pub struct Pdf {
    run: Run,
    /// None yet, or nothing of it can be shown: whether for want of a password.
    pages: Option<Vec<Page>>,
    shut: Option<bool>,
    zoom: usize,
    /// How wide the pages are, and where each begins and the last one's follower would.
    wide: f32,
    tops: Vec<f32>,
    offset: [f32; 2],
    viewport: [f32; 2],
    density: f32,
    /// The pages there are elements for, and the one being read.
    built: Range<usize>,
    at: usize,
    wished: Vec<Wish>,
    picked: Option<[Spot; 2]>,
    /// Waits for the words of every page that is picked.
    copies: bool,
}

impl Pdf {
    pub fn open(file: Arc<[u8]>, program: Option<PathBuf>, wake: Option<Waker>) -> Pdf {
        Pdf {
            run: Run::open(file, program, wake),
            pages: None,
            shut: None,
            zoom: FIT,
            wide: 0.0,
            tops: vec![SIDE],
            offset: [0.0; 2],
            viewport: [0.0; 2],
            density: 1.0,
            built: 0..0,
            at: 0,
            wished: Vec::new(),
            picked: None,
            copies: false,
        }
    }

    /// Why nothing of it can be shown.
    pub fn shut(&self) -> Option<&'static str> {
        Some(match self.shut? {
            true => "This PDF has a password, so it can’t be shown here.",
            false => "This PDF couldn’t be shown here.",
        })
    }

    fn pages(&self) -> &[Page] {
        self.pages.as_deref().unwrap_or_default()
    }

    fn known(&mut self, at: usize) -> Option<&mut Page> {
        self.pages.as_mut()?.get_mut(at)
    }

    fn sheet(&self) -> [f32; 2] {
        let under = self.tops.last().map_or(0.0, |y| y - GAP + SIDE);
        [self.viewport[0].max(self.wide + 2.0 * SIDE), under]
    }

    fn left(&self) -> f32 {
        ((self.sheet()[0] - self.wide) / 2.0).round()
    }

    fn high(&self, at: usize) -> f32 {
        self.tops[at + 1] - self.tops[at] - GAP
    }

    /// The page this height is on, or the one before the gap there.
    fn page(&self, y: f32) -> usize {
        let last = self.pages().len().saturating_sub(1);
        self.tops.partition_point(|top| *top <= y).saturating_sub(1).min(last)
    }

    fn across(&self, from: f32, to: f32) -> Range<usize> {
        self.page(from)..(self.page(to) + 1).min(self.pages().len())
    }

    /// Sets the pages at this zoom in a view of this size. Says where the view then has to stand, for what is read
    /// to stay under the eyes.
    fn place(&mut self, zoom: usize, viewport: [f32; 2]) -> Option<(f32, f32)> {
        let fit = (viewport[0] - 2.0 * SIDE).max(200.0);
        let wide = (fit * ZOOMS[zoom]).round();
        let line = viewport[1] / 3.0;
        let read = self.page(self.offset[1] + line);
        let before = (self.wide, self.tops.get(read).copied(), self.left(), self.viewport[0]);
        (self.zoom, self.viewport) = (zoom, viewport);
        if wide == self.wide && self.tops.len() == self.pages().len() + 1 {
            self.look();
            return None;
        }
        self.wide = wide;
        self.tops = vec![SIDE];
        let mut top = SIDE;
        for page in self.pages.iter().flatten() {
            top += (wide * page.tall).round() + GAP;
            self.tops.push(top);
        }
        let mut to = None;
        if let (was, Some(top), left, across) = before
            && was > 0.0
            && !self.pages().is_empty()
        {
            let grown = wide / was;
            let most = self.sheet();
            let y = self.tops[read] + (self.offset[1] + line - top) * grown - line;
            let x = self.left() + (self.offset[0] + across / 2.0 - left) * grown - viewport[0] / 2.0;
            let clamped = |at: f32, i: usize| at.min(most[i] - viewport[i]).max(0.0).round();
            // The top stays the top.
            let y = if self.offset[1] <= SIDE { self.offset[1] } else { y };
            self.offset = [clamped(x, 0), clamped(y, 1)];
            to = Some((self.offset[0], self.offset[1]));
        }
        self.look();
        to
    }

    /// The view moved, or what is in it changed: true when other pages have to be built.
    fn look(&mut self) -> bool {
        let [y, high] = [self.offset[1], self.viewport[1]];
        let built = self.across(y - high, y + 2.0 * high);
        let at = self.page(y + high / 3.0);
        let new = built != self.built || at != self.at;
        (self.built, self.at) = (built, at);
        self.wish();
        new
    }

    /// Asks for the pages in sight, then those a view around while they are light, then the words to be copied.
    /// Pictures of all others go.
    fn wish(&mut self) {
        let (y, high) = (self.offset[1], self.viewport[1]);
        if high <= 0.0 || self.pages().is_empty() {
            return;
        }
        let seen = self.across(y, y + high);
        let mut near: Vec<usize> = seen.clone().chain(seen.end..self.built.end).collect();
        near.extend((self.built.start..seen.start).rev());
        let mut left = AHEAD;
        let mut drawn = Vec::new();
        for at in near {
            let pixels = self.pixels(at);
            if !seen.contains(&at) {
                left -= (pixels * pixels) as f32 * self.pages()[at].tall;
                if left < 0.0 {
                    break;
                }
            }
            drawn.push((at, pixels));
        }
        let copied = self.copies.then(|| self.range()).flatten();
        let copied = copied.map_or(0..0, |(from, to)| from.0..to.0 + 1);
        let mut wishes = Vec::new();
        for (i, page) in self.pages.iter_mut().flatten().enumerate() {
            if !drawn.iter().any(|(at, _)| *at == i) {
                page.drawn = None;
                if !copied.contains(&i) {
                    page.words = None;
                }
            }
        }
        let pages = self.pages();
        for (at, pixels) in drawn {
            let page = &pages[at];
            if !page.lost && page.drawn.as_ref().is_none_or(|(for_, _)| *for_ != pixels) {
                wishes.push((at as u32, pixels));
            }
        }
        let wanted = |i: &usize| pages[*i].words.is_none() && !pages[*i].lost;
        wishes.extend(copied.filter(wanted).map(|i| (i as u32, 0)));
        if wishes != self.wished {
            self.wished = wishes.clone();
            self.run.wish(wishes);
        }
    }

    fn pixels(&self, at: usize) -> u32 {
        let wide = self.wide * self.density;
        wide.min(LONGEST).min(LONGEST / self.pages()[at].tall).max(1.0).round() as u32
    }

    /// Takes what the second run said; true when that is to be drawn.
    fn hear(&mut self) -> bool {
        let mut any = false;
        while let Ok(news) = self.run.news.try_recv() {
            self.take(news);
            any = true;
        }
        if any {
            self.wish();
        }
        any
    }

    /// Whether every page in sight is drawn, or won't be.
    pub(super) fn settled(&self) -> bool {
        self.shut.is_some() || (self.pages.is_some() && self.viewport[1] > 0.0 && self.wished.is_empty())
    }

    fn take(&mut self, news: News) {
        match news {
            News::Opened(all) => {
                let page = |tall| Page { tall, drawn: None, words: None, lost: false };
                self.pages = Some(all.into_iter().map(page).collect());
                self.place(self.zoom, self.viewport);
            }
            News::Shut(locked) => self.shut = Some(locked),
            News::Lost(at) => {
                if let Some(page) = self.known(at as usize) {
                    page.lost = true;
                }
            }
            News::Page { at, wide, picture, words } => {
                if let Some(page) = self.known(at as usize) {
                    page.words = Some(words);
                    if let Some(picture) = picture {
                        page.drawn = Some((wide, picture));
                    }
                }
            }
        }
    }

    fn again(&mut self, at: usize) {
        if let Some(page) = self.known(at) {
            page.lost = false;
        }
        self.wish();
    }

    /// What is picked, from its first spot to its last.
    fn range(&self) -> Option<(Spot, Spot)> {
        let [a, b] = self.picked?;
        (a != b).then(|| (a.min(b), a.max(b)))
    }

    /// The part of this page that is picked.
    fn part(&self, at: usize) -> Option<Range<usize>> {
        let (from, to) = self.range()?;
        if at < from.0 || at > to.0 {
            return None;
        }
        Some(if at == from.0 { from.1 } else { 0 }..if at == to.0 { to.1 } else { usize::MAX })
    }

    /// What is picked in words, once all of them are here.
    fn copied(&self) -> Option<String> {
        let (from, to) = self.range()?;
        let mut out = String::new();
        for at in from.0..=to.0 {
            let page = self.pages().get(at)?;
            let Some(words) = &page.words else {
                if page.lost {
                    continue;
                }
                return None;
            };
            if !out.is_empty() && !out.ends_with('\n') {
                out.push('\n');
            }
            out += &words.text(self.part(at)?);
        }
        Some(out)
    }

    fn copy(&mut self) {
        self.copies = self.range().is_some();
        self.wish();
    }

    /// Another pick, or none: what the one before was to be copied for is over.
    fn pick(&mut self, picked: Option<[Spot; 2]>) {
        if self.picked != picked {
            (self.picked, self.copies) = (picked, false);
            self.wish();
        }
    }

    fn pick_all(&mut self) {
        let last = self.pages().len().saturating_sub(1);
        self.pick(Some([(0, 0), (last, usize::MAX)]));
    }

    /// How many of the pages that are picked have their words here, and of how many.
    fn copying(&self) -> Option<(usize, usize)> {
        let (from, to) = self.range().filter(|_| self.copies)?;
        let picked = self.pages().get(from.0..=to.0)?;
        Some((picked.iter().filter(|p| p.words.is_some()).count(), picked.len()))
    }

    fn spot(&self, x: f32, y: f32) -> Spot {
        let at = self.page(y);
        let Some(page) = self.pages().get(at) else { return (0, 0) };
        let place = [(x - self.left()) / self.wide, (y - self.tops[at]) / self.wide];
        match &page.words {
            Some(words) => (at, words.near(place[0], place[1])),
            None => (at, if place[1] > page.tall / 2.0 { usize::MAX } else { 0 }),
        }
    }

    fn dragged(&mut self, d: &Drag) {
        let spot = self.spot(d.x, d.y);
        if d.phase != Phase::Down {
            // A word or a line that was pressed stays whole until the pointer goes on.
            if let Some(picked) = self.picked.as_mut().filter(|_| d.clicks < 2) {
                picked[1] = spot;
            }
            return;
        }
        self.copies = false;
        self.picked = Some(match (self.pages().get(spot.0).and_then(|p| p.words.as_ref()), self.picked) {
            (Some(words), _) if d.clicks > 1 => {
                let word = words.around(spot.1, d.clicks > 2);
                [(spot.0, word.start), (spot.0, word.end)]
            }
            (_, Some([from, _])) if d.press_mods().shift => [from, spot],
            _ => [spot, spot],
        });
    }

    /// Where a key takes the view.
    fn step(&self, e: &KeyEvent) -> Option<(f32, f32)> {
        let [x, y] = self.offset;
        let page = (self.viewport[1] - 40.0).max(40.0);
        let most = self.sheet();
        let (x, y) = match &e.key {
            Key::Up => (x, y - 40.0),
            Key::Down => (x, y + 40.0),
            Key::Left => (x - 40.0, y),
            Key::Right => (x + 40.0, y),
            Key::PageUp => (x, y - page),
            Key::PageDown => (x, y + page),
            Key::Text(key) if key == " " => (x, y + if e.mods.shift { -page } else { page }),
            Key::Home => (x, 0.0),
            Key::End => (x, most[1]),
            _ => return None,
        };
        let within = |at: f32, i: usize| at.min(most[i] - self.viewport[i]).max(0.0);
        Some((within(x, 0), within(y, 1)))
    }
}

fn mine(s: &mut App) -> Option<&mut Pdf> {
    match super::shown_mut(s) {
        Some(super::Body::Pdf(pdf)) => Some(pdf),
        _ => None,
    }
}

/// Takes what was drawn since, and copies what now can be.
pub(super) fn tick(s: &mut App, tx: &mut Tx) -> bool {
    let density = tx.scale();
    let Some(pdf) = mine(s) else { return false };
    if pdf.density != density {
        pdf.density = density;
        pdf.wish();
    }
    let mut draw = pdf.hear();
    if pdf.copies
        && let Some(words) = pdf.copied()
    {
        tx.copy(words);
        pdf.copies = false;
        pdf.wish();
        draw = true;
    }
    draw
}

const VIEW: &str = "files.pdf";

fn zoom(to: usize) -> impl Fn(&mut App, &mut Tx) + 'static {
    move |s, tx| {
        let Some(pdf) = mine(s) else { return };
        if let Some((x, y)) = pdf.place(to, pdf.viewport) {
            tx.scroll_to_instant(VIEW, x, y);
        }
    }
}

fn on_key(s: &mut App, e: &KeyEvent, tx: &mut Tx) -> bool {
    let Some(pdf) = mine(s) else { return false };
    // With Shift or Alt they are the app's own.
    let command = |key| e.is_command(key) && !e.mods.shift && !e.mods.alt;
    if command('a') {
        pdf.pick_all();
    } else if command('c') && pdf.range().is_some() {
        pdf.copy();
    } else if e.key == Key::Escape && pdf.range().is_some() {
        pdf.pick(None);
    } else if !e.mods.cmd
        && !e.mods.alt
        && let Some((x, y)) = pdf.step(e)
    {
        tx.scroll_to_instant(VIEW, x, y);
    } else {
        return false;
    }
    true
}

fn menu(s: &App) -> Vec<Item> {
    let some = matches!(super::shown(s), Some(super::Body::Pdf(pdf)) if pdf.range().is_some());
    let does = |run: fn(&mut Pdf)| {
        move |s: &mut App, tx: &mut Tx| {
            tx.focus(VIEW, false);
            if let Some(pdf) = mine(s) {
                run(pdf);
            }
        }
    };
    vec![
        item("Copy", does(Pdf::copy)).icon(&icons::COPY).disabled(!some).into(),
        item("Select all", does(Pdf::pick_all)).into(),
    ]
}

fn page(cx: &Cx<App>, pdf: &Pdf, at: usize) -> El {
    let t = theme::of(cx);
    let page = &pdf.pages()[at];
    let (wide, high) = (pdf.wide, pdf.high(at));
    let place = el()
        .key(format!("pdf.page.{}", at + 1))
        .absolute(pdf.left(), pdf.tops[at])
        .size(wide, high)
        .radius(radius::XS)
        .box_shadow(theme::ring(t.hairline));
    if page.lost && page.drawn.is_none() {
        let again = move |s: &mut App, tx: &mut Tx| {
            // The button goes, and the keys would with it.
            tx.focus(VIEW, false);
            if let Some(pdf) = mine(s) {
                pdf.again(at);
            }
        };
        let retry = button(cx, format!("pdf.again.{}", at + 1), "Try again", Kind::Secondary, again);
        let says = text("This page couldn’t be shown.").font(theme::md()).color(t.quiet);
        let note = col().w_full().h_full().center().gap(8.0).role("alert").child(says);
        return place.fill(t.bg).child(note.child(retry.icon(&icons::ROTATE_CW).build()));
    }
    let mut place = place.fill(rune::Color::WHITE).role("img").label(format!("Page {}", at + 1));
    if let Some((_, picture)) = &page.drawn {
        let picture = el().size(wide, high).radius(radius::XS).pixels_fit(picture, SurfaceFit::Fill);
        place = place.cursor(Cursor::Text).child(picture);
    }
    let picked = pdf.part(at).zip(page.words.as_ref()).map(|(part, words)| words.shapes(part));
    place.children(picked.into_iter().flatten().map(|[l, t, r, b]| {
        let shape = el().absolute(l * wide, t * wide).size((r - l) * wide, (b - t) * wide);
        shape.fill(theme::named(false).focus.alpha(0.3)).inert().a11y_hidden()
    }))
}

/// The pages and the line under them, filling what they are given.
pub fn view(cx: &Cx<App>, pdf: &Pdf, id: &str) -> El {
    let t = theme::of(cx);
    let mut sheet = el().key("pages").size(pdf.sheet()[0], pdf.sheet()[1]);
    if pdf.pages.is_none() {
        // A sheet of letter paper stands in for the first.
        let blank = el().absolute(pdf.left(), SIDE).size(pdf.wide, (pdf.wide * 1.294).round());
        let blank = blank.radius(radius::XS).fill(rune::Color::WHITE).box_shadow(theme::ring(t.hairline));
        sheet = sheet.child(blank.role("status").label("Loading the PDF"));
    }
    let sheet = sheet
        .on_drag(|s: &mut App, d: &mut Drag, tx: &mut Tx| {
            if d.phase == Phase::Down {
                tx.focus(VIEW, false);
            }
            if let Some(pdf) = mine(s) {
                pdf.dragged(d);
            }
        })
        .on_secondary_press(|s: &mut App, p: PointerPress, _: &mut Tx| s.menu = Some(Menu::at(p, "PDF", menu)))
        .children(pdf.built.clone().map(|at| page(cx, pdf, at)));
    let pages = col()
        .key(VIEW)
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .fill(t.group)
        .scroll_xy()
        .scroll_drag_auto_scroll(DragAutoScroll::default().on_pointer_drag(true))
        .on_layout_tx(|s: &mut App, [_, _, w, h]: [f32; 4], tx: &mut Tx| {
            let Some(pdf) = mine(s) else { return };
            if let Some((x, y)) = pdf.place(pdf.zoom, [w, h]) {
                tx.scroll_to_instant(VIEW, x, y);
            }
        })
        .on_scroll_offset_state(|s: &mut App, at: ScrollPos, tx: &mut Tx| {
            let new = mine(s).is_some_and(|pdf| {
                pdf.offset = at.offset;
                pdf.look()
            });
            if !new {
                tx.live_only();
            }
        })
        .focusable(true)
        .no_focus_ring()
        .role("group")
        .label("PDF")
        .child(sheet);
    let place = col().key(format!("pdf.{id}")).w_full().grow(1.0).min_h(0.0).on_key(on_key);
    place.child(pages).child(foot(cx, pdf))
}

fn foot(cx: &Cx<App>, pdf: &Pdf) -> El {
    let t = theme::of(cx);
    let all = pdf.pages().len();
    let says = if let Some((done, of)) = pdf.copying() {
        format!("Copying: {} of {} {}", say::count(done), say::count(of), if of == 1 { "page" } else { "pages" })
    } else if all == 0 {
        "PDF".into()
    } else {
        format!("Page {} of {}", say::count(pdf.at + 1), say::count(all))
    };
    let font = theme::xs().features("'tnum' 1");
    let says = text(says).font(font).color(t.quiet).nowrap().grow(1.0).min_w(0.0).truncate();
    let step = |key: &str, glyph, label: &str, to: Option<usize>| {
        let el = icon_button(cx, key, glyph, label, 26.0, zoom(to.unwrap_or(pdf.zoom)));
        if to.is_some() { el } else { el.disabled(true).opacity(0.4) }
    };
    let less = step("pdf.out", &icons::MINUS, "Zoom out", pdf.zoom.checked_sub(1));
    let more = step("pdf.in", &icons::PLUS, "Zoom in", Some(pdf.zoom + 1).filter(|z| *z < ZOOMS.len()));
    let percent = format!("{}%", ZOOMS[pdf.zoom] * 100.0);
    let fit = row()
        .key("pdf.fit")
        .min_w(44.0)
        .h(26.0)
        .center()
        .radius(radius::SM)
        .hover_fill(t.hover)
        .cursor(Cursor::Pointer)
        .role("button")
        .label(format!("{percent}, fit to width"))
        .help("Fit to width")
        .focusable(true)
        .on_press(zoom(FIT))
        .child(text(percent).font(font).color(t.quiet));
    row()
        .w_full()
        .min_h(32.0)
        .pl(16.0)
        .pr(12.0)
        .items_center()
        .border_sides([1.0, 0.0, 0.0, 0.0], t.hairline)
        .child(says)
        .child(less)
        .child(fit)
        .child(more)
}
