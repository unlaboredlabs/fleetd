//! A chat picture's own file. The chat has a small preview of it; the viewer and Copy want it whole: it is read once,
//! and dropped as soon as neither needs it.

use std::sync::Arc;

use link::calls::files::{Ask, Doc, Looked, Sent, To, Trouble};
use link::model::{BotId, Image};
use link::wire::Time;
use rune::{ImageCache, PointerPress, Tx};

use super::{cache, close_file, save_as, take};
use crate::State as App;
use crate::kit::{Menu, Toast, item};

/// As large as a window shows it, twice over for a sharp screen.
const WINDOW: f32 = 1600.0;
/// Every pixel there is, up to the most Rune draws a side.
const ALL: f32 = 4096.0;
/// The longest side of a preview (`link`'s space.rs): what is no larger came as itself.
const PREVIEW: u32 = 720;

pub(super) struct Original {
    id: String,
    name: String,
    bytes: Option<Arc<[u8]>>,
    /// Decoded for the window, and whole once somebody looks closer or copies it.
    fit: Option<rune::Image>,
    all: Option<rune::Image>,
    /// The viewer has it on show.
    seen: bool,
    copies: bool,
    /// Its file didn't come: whoever wants it next asks again.
    lost: bool,
}

fn ready(image: Option<&rune::Image>) -> Option<&rune::Image> {
    image.filter(|i| i.is_ready() && i.error().is_none())
}

/// A picture from its file; one that moves does.
pub(crate) fn decoded(cache: &ImageCache, bytes: Arc<[u8]>, side: f32) -> rune::Image {
    if bytes.starts_with(b"GIF8") {
        return cache.load(bytes);
    }
    cache.load_scaled(bytes, side, 2.0)
}

impl Original {
    pub(super) fn is(&self, id: &str) -> bool {
        self.id == id
    }

    /// Its every pixel, or what holds as many.
    fn whole(&self) -> Option<&rune::Image> {
        let small = |i: &&rune::Image| i.size().is_some_and(|[w, h]| w.max(h) < (WINDOW * 2.0) as u32);
        ready(self.all.as_ref()).or_else(|| ready(self.fit.as_ref()).filter(small))
    }

    fn failed(&self) -> bool {
        self.all.as_ref().or(self.fit.as_ref()).is_some_and(|i| i.error().is_some())
    }

    /// Whether it still has to be decoded whole.
    fn short(&self) -> bool {
        self.all.is_none() && self.whole().is_none() && ready(self.fit.as_ref()).is_some()
    }

    fn enlarge(&mut self, cache: &ImageCache) {
        if let Some(bytes) = self.bytes.clone().filter(|_| self.short()) {
            self.all = Some(decoded(cache, bytes, ALL));
        }
    }
}

fn sent(image: &Image) -> Sent {
    Sent {
        id: image.attachment.clone(),
        name: if image.name.is_empty() { "image.png".into() } else { image.name.clone() },
        mime: "image/*".into(),
        bytes: 0,
        at: Time(0),
    }
}

/// The picture's original, asked for unless it is here or on its way.
fn wanted<'a>(s: &'a mut App, bot: &BotId, image: &Image) -> &'a mut Original {
    let id = &image.attachment;
    let seen = s.screens.files.originals.extract_if(.., |o| o.id == *id && o.lost).any(|o| o.seen);
    let at = s.screens.files.originals.iter().position(|o| o.id == *id);
    let at = at.unwrap_or_else(|| {
        let side = image.width.max(image.height);
        let itself = (1..=PREVIEW).contains(&side).then(|| s.screens.chat.pictures.bytes(id)).flatten();
        let fit = itself.clone().map(|bytes| decoded(&cache(s), bytes, WINDOW));
        if itself.is_none() {
            let ask = Ask::Look {
                bot: bot.clone(),
                file: id.clone(),
                name: String::new(),
                mime: "image/*".into(),
            };
            s.send(ask.into());
        }
        let original = Original {
            id: id.clone(),
            name: image.name.clone(),
            bytes: itself,
            fit,
            all: None,
            seen,
            copies: false,
            lost: false,
        };
        s.screens.files.originals.push(original);
        s.screens.files.originals.len() - 1
    });
    &mut s.screens.files.originals[at]
}

/// The viewer shows it.
pub(crate) fn view(s: &mut App, bot: &BotId, image: &Image) {
    wanted(s, bot, image).seen = true;
}

/// The viewer went on to another, or closed.
pub(crate) fn leave(s: &mut App) {
    s.screens.files.originals.iter_mut().for_each(|o| o.seen = false);
    sweep(s);
}

fn sweep(s: &mut App) {
    let mine = &mut s.screens.files.originals;
    let done: Vec<String> = mine.extract_if(.., |o| !o.seen && !o.copies).map(|o| o.id).collect();
    for id in done {
        close_file(s, id);
    }
}

/// The viewer shows it `side` points long: every pixel is wanted once that is past the window's own size.
pub(crate) fn closer(s: &mut App, id: &str, side: f32) {
    if side <= WINDOW {
        return;
    }
    let cache = cache(s);
    if let Some(o) = s.screens.files.originals.iter_mut().find(|o| o.id == id) {
        o.enlarge(&cache);
    }
}

/// The best there is of it now; none until its file is here.
pub(crate) fn best<'a>(s: &'a App, id: &str) -> Option<&'a rune::Image> {
    let o = s.screens.files.originals.iter().find(|o| o.id == id)?;
    ready(o.all.as_ref()).or(ready(o.fit.as_ref()))
}

/// Being copied or saved.
pub(crate) fn busy(s: &App, id: &str) -> bool {
    let mine = &s.screens.files;
    mine.ways.contains_key(id) || mine.originals.iter().any(|o| o.id == id && o.copies)
}

pub fn copy(s: &mut App, bot: &BotId, image: &Image) {
    wanted(s, bot, image).copies = true;
}

pub(crate) fn download(s: &mut App, bot: &BotId, image: &Image) {
    take(s, bot, &sent(image), To::Downloads);
}

/// What a right press on a picture offers.
pub(crate) fn menu(p: PointerPress, bot: &BotId, image: &Image) -> Menu {
    let (bot, image) = (bot.clone(), image.clone());
    Menu::at(p, "Picture", move |_| {
        let ((b, i), (bot, image)) = ((bot.clone(), image.clone()), (bot.clone(), image.clone()));
        let save = move |_: &mut App, tx: &mut Tx| save_as(&b, &sent(&i), tx);
        let copies = move |s: &mut App, _: &mut Tx| copy(s, &bot, &image);
        vec![item("Save image…", save).into(), item("Copy image", copies).into()]
    })
}

/// The file is here, or why not.
pub(super) fn came(s: &mut App, file: &str, got: &Result<Looked, Trouble>) {
    let cache = cache(s);
    let Some(o) = s.screens.files.originals.iter_mut().find(|o| o.id == file) else {
        return;
    };
    let why = match got {
        Ok(Looked {
            doc: Doc::Bytes(bytes), ..
        }) => {
            o.lost = false;
            o.bytes = Some(bytes.clone());
            o.fit = Some(decoded(&cache, bytes.clone(), WINDOW));
            return;
        }
        Ok(_) => "It isn’t a picture.".to_string(),
        Err(Trouble::Offline) => "This app isn’t connected.".into(),
        Err(Trouble::Forbidden(why) | Trouble::Says(why)) => why.clone(),
    };
    o.lost = true;
    // The viewer keeps the preview.
    if std::mem::take(&mut o.copies) {
        let name = said(&o.name);
        s.toast = Some(Toast::new(format!("Couldn’t copy {name}"), why).bad());
        sweep(s);
    }
}

fn said(name: &str) -> &str {
    if name.is_empty() { "the image" } else { name }
}

/// Puts what is to be copied on the clipboard once it is decoded.
pub(super) fn tick(s: &mut App, tx: &mut Tx) -> bool {
    if !s.screens.files.originals.iter().any(|o| o.copies) {
        return false;
    }
    let cache = cache(s);
    let mut toast = None;
    for o in s.screens.files.originals.iter_mut().filter(|o| o.copies) {
        let name = said(&o.name).to_string();
        let failed = move |why: String| Toast::new(format!("Couldn’t copy {name}"), why).bad();
        if let Some(image) = o.whole() {
            tx.copy_image_then(image, move |s: &mut App, done, _| {
                s.toast = Some(match done {
                    Ok(()) => Toast::new("Image copied", ""),
                    Err(e) => failed(e.to_string()),
                });
            });
        } else if o.failed() {
            toast = Some(failed("This kind of image can’t be copied. Save it instead.".into()));
        } else {
            o.enlarge(&cache);
            continue;
        }
        o.copies = false;
    }
    let draw = toast.is_some() || s.screens.files.originals.iter().any(|o| !o.copies);
    if toast.is_some() {
        s.toast = toast;
    }
    sweep(s);
    draw
}

/// Until all of them are decoded, for a picture of the window.
pub fn wait(s: &App) {
    for o in &s.screens.files.originals {
        for image in [&o.fit, &o.all].into_iter().flatten() {
            let _ = image.wait();
        }
    }
}
