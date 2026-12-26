//! A bot's own picture: chosen or dropped, moved and scaled under a circle, then kept as the square around it.

use std::path::{Path, PathBuf};

use link::calls::bots::{Act, Bot, Photo};
use rune::image::{ImageLimits, RasterFormat, probe_raster_with_format};
use rune::{Cx, Drag, El, Image, ImageCache, Phase, SurfaceFit, Tx, WheelEvent, col, el, row};

use super::super::settings::parts::{Tone, live, notice, said, setting, words_button};
use super::bits::{Slid, Slider, slider};
use super::{act, doing, failed};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, Dialog, Kind};
use crate::theme::{self, radius};

const STAGE: f32 = 300.0;
const CIRCLE: f32 = 240.0;
const MOST: f32 = 5.0;
const SHOWN: f32 = 44.0;

#[derive(Default)]
pub struct State {
    picked: Option<Picked>,
    /// A file is held over it.
    over: bool,
    /// Why the file isn't one it takes.
    why: Option<String>,
}

struct Picked {
    path: PathBuf,
    image: Image,
    at: View,
    /// Where the picture stood when the pointer took it.
    held: (f32, f32),
}

/// How the picture lies under the circle: its size in its own pixels, how far it is zoomed in, and how far its middle
/// is from the circle's.
#[derive(Clone, Copy, Debug, PartialEq)]
struct View {
    w: f32,
    h: f32,
    zoom: f32,
    x: f32,
    y: f32,
}

impl View {
    fn new([w, h]: [u32; 2]) -> View {
        View { w: w as f32, h: h as f32, zoom: 1.0, x: 0.0, y: 0.0 }
    }

    /// Points for each of its pixels: at a zoom of 1 the shorter side spans the circle.
    fn scale(&self) -> f32 {
        CIRCLE / self.w.min(self.h).max(1.0) * self.zoom
    }

    /// Moved there, or as far as the circle stays covered.
    fn to(mut self, x: f32, y: f32) -> View {
        let reach = |side: f32| ((side * self.scale() - CIRCLE) / 2.0).max(0.0);
        let (wide, high) = (reach(self.w), reach(self.h));
        (self.x, self.y) = (x.clamp(-wide, wide), y.clamp(-high, high));
        self
    }

    /// Zoomed, with the point `x, y` from the circle's middle kept where it is.
    fn zoomed(mut self, zoom: f32, x: f32, y: f32) -> View {
        let zoom = zoom.clamp(1.0, MOST);
        let by = zoom / self.zoom;
        self.zoom = zoom;
        self.to(x - (x - self.x) * by, y - (y - self.y) * by)
    }

    /// The square around the circle, in the picture's own pixels.
    fn square(&self) -> (u64, u64, u64) {
        let s = self.scale();
        let size = (CIRCLE / s).round().min(self.w.min(self.h)).max(1.0);
        let at = |side: f32, moved: f32| {
            let from = (side * s / 2.0 - moved - CIRCLE / 2.0) / s;
            from.round().clamp(0.0, side - size) as u64
        };
        (at(self.w, self.x), at(self.h, self.y), size as u64)
    }
}

fn mine(s: &mut App) -> &mut State {
    &mut s.screens.bots.general.picture
}

fn read(path: &Path) -> Result<(Vec<u8>, [u32; 2]), String> {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let bytes = std::fs::read(path).map_err(|_| format!("{name} couldn't be read."))?;
    let known = probe_raster_with_format(&bytes, ImageLimits::new());
    let (info, _) = match known {
        Ok(it) if matches!(it.1, RasterFormat::Png | RasterFormat::Jpeg | RasterFormat::Webp) => it,
        Ok(_) => return Err(format!("{name} isn't a png, jpeg or webp image.")),
        Err(_) if link::files::mime(&name, &bytes).is_some_and(|m| m.starts_with("image/")) => {
            return Err(format!("{name} couldn't be read as an image."));
        }
        Err(_) => return Err(format!("{name} isn't a png, jpeg or webp image.")),
    };
    Ok((bytes, info.upright_size.unwrap_or(info.encoded_size)))
}

pub(super) fn take(s: &mut App, path: &Path) {
    let waker = s.screens.chat.pictures.waker.clone();
    let mine = mine(s);
    mine.over = false;
    match read(path) {
        Err(why) => mine.why = Some(why),
        Ok((bytes, size)) => {
            let cache = ImageCache::new(waker.unwrap_or_else(|| std::sync::Arc::new(|| {})));
            mine.why = None;
            mine.picked = Some(Picked {
                path: path.into(),
                // As large as it is at the most zoom a person looks at for long, on a screen of two pixels a point.
                image: cache.load_scaled(bytes, STAGE * 2.0, 2.0),
                at: View::new(size),
                held: (0.0, 0.0),
            });
        }
    }
}

fn choose(_: &mut App, tx: &mut Tx) {
    let kinds = ["png", "jpg", "jpeg", "webp"].map(String::from).to_vec();
    let options = rune::FileDialogOptions { filters: vec![("Images".into(), kinds)], ..Default::default() };
    tx.open_files(options, |s: &mut App, got, _| {
        if let Some(paths) = kit::chosen(s, got)
            && let Some(path) = paths.first()
        {
            take(s, path);
        }
    });
}

fn picturing(s: &App, bot: &Bot) -> Option<bool> {
    doing(s, &bot.id(), |act| match act {
        Act::Picture(_, photo) => Some(photo.is_some()),
        _ => None,
    })
}

pub(super) fn row_of(s: &App, cx: &mut Cx<App>, bot: &Bot) -> El {
    let t = theme::of(cx);
    let state = &s.screens.bots.general.picture;
    let doing = picturing(s, bot);
    let enabled = live(s) && doing.is_none();
    let over = el().absolute(0.0, 0.0).size(SHOWN, SHOWN).radius(SHOWN / 2.0).fill(rune::Color::BLACK.alpha(0.5));
    let over = over.child(row().size(SHOWN, SHOWN).center().child(icon(&icons::UPLOAD, 18.0, rune::Color::WHITE)));
    let over = if state.over { over } else { over.group_opacity(0.0, 1.0) };
    let label = format!("Upload an image for {}", bot.title);
    let target = el()
        .key("picture.target")
        .size(SHOWN, SHOWN)
        .radius(SHOWN / 2.0)
        .role("button")
        .label(label)
        .focusable(true)
        .focus_ring(2.0, 2.0, t.focus)
        .hover_group()
        .child(super::list::portrait(s, cx, bot, SHOWN));
    let target = if enabled {
        target
            .child(over.a11y_hidden())
            .on_press(choose)
            .on_drop_files(|s: &mut App, paths, _| {
                if let Some(path) = paths.first() {
                    take(s, path);
                }
            })
            .on_drop_hover_within(|s: &mut App, on, _| mine(s).over = on)
    } else {
        target.disabled(true)
    };
    let mut out = setting(cx, "Icon")
        .reveal("projects.picture")
        .hint("Shown with its chat on every device: the bot figure, which shows what it's doing, or an image of your own.")
        .control(target)
        .control(kit::button(cx, "picture.upload", "Upload image…", Kind::Secondary, choose).disabled(!enabled));
    if bot.avatar.is_some() {
        let id = bot.id();
        let label = if doing == Some(false) { "Removing…" } else { "Remove image" };
        let remove = move |s: &mut App| act(s, Act::Picture(id.clone(), None));
        out = out.control(words_button(cx, "picture.remove", label, Tone::Quiet, enabled, remove));
    }
    if let Some(why) = &state.why {
        out = out.below(notice(cx, Tone::Danger, why, None));
    }
    // While the picture is being placed, why it wasn't saved stands there.
    if state.picked.is_none()
        && let Some(why) = failed(s, cx, |act| matches!(act, Act::Picture(..)))
    {
        out = out.below(why);
    }
    out.into()
}

pub(super) fn did(s: &mut App, photo: Option<&Photo>, here: bool) {
    if photo.is_some() {
        if here {
            mine(s).picked = None;
        }
        s.toast = Some(kit::Toast::new("Image saved", "Its chat shows it now, here and on your phone.").good());
    }
}

fn close(s: &mut App) {
    let busy = s.screens.bots.doing.iter().any(|act| matches!(act, Act::Picture(..)));
    if !busy {
        mine(s).picked = None;
        s.screens.bots.failed.retain(|(act, _)| !matches!(act, Act::Picture(..)));
    }
}

fn looks(s: &mut App, how: impl FnOnce(View) -> View) {
    if let Some(picked) = &mut mine(s).picked {
        picked.at = how(picked.at);
    }
}

fn slid(s: &mut App, how: Slid) {
    looks(s, |v| match how {
        Slid::To(part) => v.zoomed(1.0 + part * (MOST - 1.0), 0.0, 0.0),
        Slid::By(by) => v.zoomed(v.zoom + by as f32 * 0.1, 0.0, 0.0),
        Slid::End(last) => v.zoomed(if last { MOST } else { 1.0 }, 0.0, 0.0),
        Slid::Let(_) => v,
    });
}

fn dragged(s: &mut App, d: &mut Drag, _: &mut Tx) {
    let Some(picked) = &mut mine(s).picked else { return };
    if d.phase == Phase::Down {
        picked.held = (picked.at.x, picked.at.y);
    }
    picked.at = picked.at.to(picked.held.0 + d.dx, picked.held.1 + d.dy);
}

fn wheeled(s: &mut App, e: WheelEvent, _: &mut Tx) -> bool {
    let middle = STAGE / 2.0;
    looks(s, |v| v.zoomed(v.zoom * (e.dy * 0.002).exp(), e.x - middle, e.y - middle));
    true
}

/// "Move and scale", over the page.
pub(super) fn layer(s: &App, cx: &mut Cx<App>, bot: &Bot) -> Option<El> {
    let picked = s.screens.bots.general.picture.picked.as_ref()?;
    let t = theme::of(cx);
    let busy = picturing(s, bot).is_some();
    let v = picked.at;
    let (w, h) = (v.w * v.scale(), v.h * v.scale());
    let (left, top) = ((STAGE - w) / 2.0 + v.x, (STAGE - h) / 2.0 + v.y);
    let mut stage = el()
        .key("picture.stage")
        .size(STAGE, STAGE)
        .radius(radius::CARD)
        .clip_rounded(radius::CARD)
        .fill(t.settings_fill)
        .cursor(rune::Cursor::Grab)
        .on_drag(dragged)
        .on_wheel(wheeled);
    if picked.image.is_ready() {
        let pixels = el().absolute(left, top).size(w, h).pixels_fit(picked.image.pixels(), SurfaceFit::Fill);
        stage = stage.child(pixels.inert());
    }
    // What is outside the circle goes away: a ring as wide as the stage's corners need.
    let wide = STAGE;
    let shade = el()
        .absolute((STAGE - CIRCLE) / 2.0 - wide, (STAGE - CIRCLE) / 2.0 - wide)
        .size(CIRCLE + wide * 2.0, CIRCLE + wide * 2.0)
        .radius(CIRCLE / 2.0 + wide)
        .border(wide, rune::Color::BLACK.alpha(0.5))
        .inert();
    let zoom = Slider {
        key: "picture.zoom",
        label: "Zoom",
        said: format!("{:.0}%", v.zoom * 100.0),
        value: v.zoom.into(),
        min: 1.0,
        max: MOST.into(),
        width: CIRCLE,
        enabled: !busy,
    };
    let middle = col().w_full().items_center().gap(16.0).child(stage.child(shade));
    let middle = middle.child(slider(cx, zoom, |s: &mut App, how, _| slid(s, how)));
    let why = s.screens.bots.failed.iter().find(|(act, _)| matches!(act, Act::Picture(..)));
    let why = why.map(|(_, why)| notice(cx, Tone::Danger, format!("Not saved. {}", said(why)), None));
    let (id, path) = (bot.id(), picked.path.clone());
    let save = move |s: &mut App| {
        let (x, y, size) = v.square();
        act(s, Act::Picture(id.clone(), Some(Photo { path: path.clone(), x, y, size })));
    };
    let ready = live(s) && picked.image.error().is_none();
    let dialog = Dialog {
        title: "Move and scale".into(),
        words: Some("Drag to move it, scroll or slide to zoom. What's inside the circle is kept.".into()),
        body: vec![middle].into_iter().chain(why).collect(),
        foot: vec![
            kit::button(cx, "picture.cancel", "Cancel", Kind::Secondary, close).disabled(busy).build(),
            kit::button(cx, "picture.save", if busy { "Saving…" } else { "Save" }, Kind::Primary, save)
                .busy(busy)
                .disabled(!ready)
                .build(),
        ],
        width: 380.0,
    };
    Some(kit::dialog(cx, "picture.place", dialog, close))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn at_first_the_middle_square_is_kept() {
        let v = View::new([800, 600]);
        assert_eq!(v.square(), (100, 0, 600));
        assert_eq!(v.to(0.0, 99.0).square(), (100, 0, 600), "it can't be moved off the circle");
        assert_eq!(v.to(999.0, 0.0).square(), (0, 0, 600));
        assert_eq!(v.to(-999.0, 0.0).square(), (200, 0, 600));
    }

    #[test]
    fn zooming_keeps_the_point_under_the_pointer() {
        let v = View::new([1000, 1000]);
        let at = |v: &View, x: f32| (x - v.x) / v.scale();
        let near = v.zoomed(2.0, 60.0, 0.0);
        assert!((at(&v, 60.0) - at(&near, 60.0)).abs() < 0.01);
        assert_eq!(v.zoomed(2.0, 0.0, 0.0).square(), (250, 250, 500));
        assert_eq!(v.zoomed(99.0, 0.0, 0.0).zoom, MOST);
        assert_eq!(near.zoomed(1.0, 0.0, 0.0).square(), (0, 0, 1000));
    }
}
