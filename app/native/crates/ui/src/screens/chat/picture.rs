//! Pictures in a message: their room is kept from the first frame, their bytes are asked for once they are in sight.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;

use link::model::{BotId, Command, Image, Message};
use rune::{El, ImageCache, SurfaceFit, Tx, row, text};

use super::Look;
use crate::State;
use crate::icons::{self, icon};
use crate::screens::files::picture as files;
use crate::theme::{Theme, Weight, radius};

#[derive(Default)]
pub struct Pictures {
    cache: RefCell<Option<ImageCache>>,
    /// Makes the view run once a picture is decoded, on a thread of its own.
    pub waker: Option<rune::Waker>,
    ready: HashMap<String, Result<rune::Image, ()>>,
    /// As they came: a small one is its own original.
    whole: HashMap<String, Arc<[u8]>>,
    asked: HashSet<String>,
}

/// A bot's or a person's own picture, by what the hub names it, and not one of a message.
fn is_portrait(name: &str) -> bool {
    name.starts_with("bot/") || name.starts_with("person/")
}

impl Pictures {
    /// A portrait to ask for, the first time it is met.
    pub(crate) fn unmet(&mut self, picture: Option<&String>) -> Option<Command> {
        let attachment = picture.filter(|p| !self.asked.contains(*p))?.clone();
        self.asked.insert(attachment.clone());
        Some(Command::Image { attachment })
    }

    /// A round portrait, once it is here.
    pub(crate) fn portrait(&self, picture: Option<&String>, size: f32) -> Option<El> {
        let image = self.ready.get(picture?)?.as_ref().ok()?;
        let here = image.is_ready() && image.error().is_none();
        here.then(|| {
            row()
                .size(size, size)
                .clip_rounded(size / 2.0)
                .pixels_fit(image.pixels(), SurfaceFit::Fill)
                .a11y_hidden()
        })
    }

    /// How many portraits are here, for the memos of what wears them.
    pub(crate) fn portraits(&self) -> usize {
        let worn = |(name, i): &(&String, &Result<rune::Image, ()>)| {
            is_portrait(name) && i.as_ref().is_ok_and(rune::Image::is_ready)
        };
        self.ready.iter().filter(worn).count()
    }

    /// Another chat opens: this one's pictures go, and its portraits stay.
    pub(super) fn leave(&mut self) {
        self.whole.clear();
        self.ready.retain(|name, _| is_portrait(name));
        self.asked.retain(|name| is_portrait(name));
    }

    pub(crate) fn came(&mut self, attachment: String, bytes: Vec<u8>) {
        if bytes.is_empty() {
            self.ready.insert(attachment, Err(()));
            return;
        }
        let mut cache = self.cache.borrow_mut();
        let cache = cache.get_or_insert_with(|| self.fresh());
        if is_portrait(&attachment) {
            let image = cache.load_scaled(bytes, 64.0, 2.0);
            self.ready.insert(attachment, Ok(image));
            return;
        }
        // Twice the largest it is drawn at: sharp on every screen, and no more memory than that.
        let bytes: Arc<[u8]> = bytes.into();
        let image = files::decoded(cache, bytes.clone(), 480.0);
        self.whole.insert(attachment.clone(), bytes);
        self.ready.insert(attachment, Ok(image));
    }

    fn fresh(&self) -> ImageCache {
        ImageCache::new(self.waker.clone().unwrap_or_else(|| Arc::new(|| {})))
    }

    /// One that isn't sent yet, for the box.
    pub(super) fn small(&self, bytes: &[u8]) -> rune::Image {
        self.cache.borrow_mut().get_or_insert_with(|| self.fresh()).load_scaled(bytes.to_vec(), 96.0, 2.0)
    }

    /// Its file as it came, unless it isn't here.
    pub(crate) fn bytes(&self, attachment: &str) -> Option<Arc<[u8]>> {
        self.whole.get(attachment).cloned()
    }

    /// The picture as the chat has it; an error when it can't be shown.
    pub(in crate::screens) fn get(&self, attachment: &str) -> Option<Result<&rune::Image, ()>> {
        let image = self.ready.get(attachment)?;
        Some(image.as_ref().ok().filter(|i| i.error().is_none()).ok_or(()))
    }

    /// Whether it has to be asked for: the first time only.
    pub(in crate::screens) fn lacks(&mut self, attachment: &str) -> bool {
        self.asked.insert(attachment.to_string())
    }

    /// Until every picture here is decoded, for a picture of the window.
    pub fn wait(&self) {
        for image in self.ready.values().flatten() {
            let _ = image.wait();
        }
    }

    /// What of a message's pictures is here, for its row's memo.
    pub(super) fn version(&self, m: &Message) -> u32 {
        let of = |i: &Image| match self.ready.get(&i.attachment) {
            Some(Ok(image)) => 1 + u32::from(image.is_ready()) + 2 * u32::from(image.error().is_some()),
            Some(Err(())) => 5,
            None => 0,
        };
        let blocks = m.parts.iter().filter_map(|p| match &p.block {
            Some(link::model::Block::Image { image, .. }) => Some(image),
            _ => None,
        });
        m.images
            .iter()
            .chain(blocks)
            .fold(0, |sum: u32, i| sum.wrapping_mul(7) + of(i))
    }
}

/// A picture alone is itself; several are one strip of even tiles, `most` wide at the most.
pub(super) fn strip(s: &State, images: &[&Image], l: &Look, most: f32) -> El {
    if let [one] = images {
        return alone(s, one, l, (360.0, 280.0), radius::SM);
    }
    let wide = most.min(480.0);
    let shown = images.len().min(4);
    let each = (wide - 4.0 * (shown as f32 - 1.0)) / shown as f32;
    let tiles = images[..shown].iter().enumerate().map(|(i, image)| {
        let r = radius::SM;
        let left = if i == 0 { r } else { 0.0 };
        let right = if i + 1 == shown { r } else { 0.0 };
        let more = images.len() - shown;
        let tile = drawn(s, image, l, SurfaceFit::Fill)
            .size(each, 128.0)
            .corners([left, right, right, left]);
        if i + 1 == shown && more > 0 {
            tile.border(0.0, l.t.border).child(
                row()
                    .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
                    .center()
                    .fill(rune::Color::BLACK.alpha(0.5))
                    .child(
                        text(format!("+{more}"))
                            .font(rune::TextStyle::new(20.0, 400.0).strong())
                            .color(rune::Color::WHITE),
                    ),
            )
        } else {
            tile
        }
    });
    row()
        .gap(4.0)
        .role("group")
        .label(format!("{} images", images.len()))
        .children(tiles.collect::<Vec<_>>())
}

/// One picture within `most`, its own shape kept before it is here.
pub(super) fn alone(s: &State, i: &Image, l: &Look, most: (f32, f32), round: f32) -> El {
    let (w, h) = (i.width as f32, i.height as f32);
    let (w, h) = if w > 0.0 && h > 0.0 {
        let k = (most.0.min(l.wide) / w).min(most.1 / h).min(1.0);
        ((w * k).round().max(48.0), (h * k).round().max(48.0))
    } else {
        (240.0, 140.0)
    };
    drawn(s, i, l, SurfaceFit::Fit).size(w, h).radius(round)
}

fn drawn(s: &State, i: &Image, l: &Look, fit: SurfaceFit) -> El {
    let t = l.t;
    let name = if i.name.is_empty() { "Image" } else { &i.name };
    let key = format!("picture.{}", i.attachment);
    let el = row()
        .key(key)
        .center()
        .fill(t.bubble)
        .border(1.0, t.border)
        .clip_rounded(0.0)
        .role("img")
        .label(name.to_string());
    let pictures = &s.screens.chat.pictures;
    match pictures.ready.get(&i.attachment) {
        Some(Ok(image)) if image.error().is_none() => {
            let id = i.attachment.clone();
            let el = el
                .pixels_fit(image.pixels(), fit)
                .cursor(rune::Cursor::ZoomIn)
                .focusable(true)
                .on_press(move |s: &mut State, _: &mut Tx| super::viewer::open(s, &id));
            match &s.open {
                Some(bot) => offers(s, el, l.t, bot, i),
                None => el,
            }
        }
        Some(_) => el.child(icon(&icons::IMAGE_OFF, 16.0, t.quiet)),
        None => {
            let id = i.attachment.clone();
            el.on_visible(move |s: &mut State, seen: bool, _: &mut Tx| {
                if seen && s.screens.chat.pictures.asked.insert(id.clone()) {
                    s.send(Command::Image {
                        attachment: id.clone(),
                    });
                }
            })
        }
    }
}

/// Saving and copying it: a button over its corner while the pointer is on it, and the menu of a right press.
pub(in crate::screens) fn offers(s: &State, el: El, t: &Theme, bot: &BotId, i: &Image) -> El {
    let of = Rc::new((bot.clone(), i.clone()));
    let menu = of.clone();
    let busy = files::busy(s, &i.attachment);
    let name = if i.name.is_empty() { "image" } else { &i.name };
    let save = t
        .glass_lift(row())
        .key(format!("picture.{}.save", i.attachment))
        .pin(None, Some(8.0), Some(8.0), None)
        .size(32.0, 32.0)
        .center()
        .radius(radius::PILL)
        .fill(t.raised)
        .hover_fill(crate::theme::toward(t.raised, t.text, 0.06))
        .border(1.0, t.glass_edge_open)
        .cursor(rune::Cursor::Pointer)
        .role("button")
        .label(format!("Save {name}"))
        .help("Save to Downloads")
        .focusable(true)
        .disabled(busy)
        .group_opacity(if busy { 1.0 } else { 0.0 }, 1.0)
        .on_press(move |s: &mut State, _: &mut Tx| files::download(s, &of.0, &of.1))
        .child(icon(&icons::DOWNLOAD, 14.0, if busy { t.quiet } else { t.text }));
    el.hover_group()
        .on_secondary_press(move |s: &mut State, p, _: &mut Tx| {
            s.menu = Some(files::menu(p, &menu.0, &menu.1));
        })
        .child(save)
}
