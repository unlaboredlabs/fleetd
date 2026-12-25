//! A chat's picture, large, over everything: fit to the window, its caption under it. Escape, the cross or a press
//! beside it closes it; ← and → step through the pictures it opened with. A press on it zooms in there and another
//! fits it again; a pinch or ⌘ with the wheel zooms about the pointer, and zoomed in, a drag or the wheel moves it.

use std::rc::Rc;

use link::model::{Block, BotId, Command, Image, Message};
use rune::{Anim, Cursor, Cx, Drag, El, IntoPressHandler, Key, KeyEvent, Phase, SurfaceFit, Tx};
use rune::{col, el, row, text};

use crate::State;
use crate::icons;
use crate::kit::icon_button;
use crate::screens::files::picture;
use crate::theme::{self, QUICK, radius};

/// How far a picture zooms past fitting the window, and the steps + and − take.
const MOST: f32 = 8.0;
const PRESS: f32 = 2.5;
const STEP: f32 = 1.5;
/// A pointer that moved less than this has pressed, not dragged.
const STILL: f32 = 3.0;
/// Its room above, under the tools, and below.
const ABOVE: f32 = 52.0;
const BELOW: f32 = 32.0;

/// The pictures it steps through, as they were when it opened, and how the one on show stands.
pub struct Viewing {
    shots: Vec<(Image, String)>,
    at: usize,
    view: View,
    /// Where the view was when the button went down.
    held: Option<View>,
    /// The last change glides there: a press or a key, not what follows the hand.
    glides: bool,
    /// The caption's height once it is laid out.
    under: Option<f32>,
}

/// `z` times as large as it fits, its middle this far from the stage's.
#[derive(Clone, Copy, Debug, PartialEq)]
struct View {
    z: f32,
    x: f32,
    y: f32,
}

const FIT: View = View { z: 1.0, x: 0.0, y: 0.0 };

/// The picture as it fits, and the stage it stands on.
#[derive(Clone, Copy, Debug)]
struct Room {
    picture: (f32, f32),
    stage: (f32, f32),
}

impl View {
    /// Zoomed to `z` about a point of the stage, from its middle: what is under it stays under it.
    fn about(self, z: f32, (x, y): (f32, f32), room: Room) -> View {
        let z = z.clamp(1.0, MOST);
        let k = z / self.z;
        View {
            z,
            x: x - (x - self.x) * k,
            y: y - (y - self.y) * k,
        }
        .within(room)
    }

    /// Never past an edge it could cover.
    fn within(self, room: Room) -> View {
        if self.z <= 1.0 {
            return FIT;
        }
        let most = |picture: f32, stage: f32| ((picture * self.z - stage) / 2.0).max(0.0);
        let x = most(room.picture.0, room.stage.0);
        let y = most(room.picture.1, room.stage.1);
        View {
            z: self.z,
            x: self.x.clamp(-x, x),
            y: self.y.clamp(-y, y),
        }
    }

    /// Whether a point of the stage, from its middle, is on the picture.
    fn has(self, (x, y): (f32, f32), room: Room) -> bool {
        let on = |p: f32, v: f32, side: f32| (p - v).abs() <= side * self.z / 2.0;
        on(x, self.x, room.picture.0) && on(y, self.y, room.picture.1)
    }
}

/// Every picture of a message, in order, with what is said under it.
fn of(m: &Message) -> impl Iterator<Item = (Image, String)> {
    let blocks = m.parts.iter().filter_map(|p| match &p.block {
        Some(Block::Image { image, caption }) => Some((image.clone(), caption.clone())),
        _ => None,
    });
    blocks.chain(m.images.iter().map(|i| (i.clone(), String::new())))
}

/// What it steps through from a picture: the strip that one is in alone, else every picture of the chat, each once.
fn shots(messages: &[Message], attachment: &str) -> Vec<(Image, String)> {
    let is = |i: &Image| i.attachment == attachment;
    if let Some(m) = messages.iter().find(|m| m.images.len() > 1 && m.images.iter().any(is)) {
        return m.images.iter().map(|i| (i.clone(), String::new())).collect();
    }
    let mut all: Vec<(Image, String)> = Vec::new();
    for shot in messages.iter().flat_map(of) {
        if !all.iter().any(|(i, _)| i.attachment == shot.0.attachment) {
            all.push(shot);
        }
    }
    all
}

pub fn open(s: &mut State, attachment: &str) {
    let shots = shots(&s.messages, attachment);
    let Some(at) = shots.iter().position(|(i, _)| i.attachment == attachment) else {
        return;
    };
    show(s, shots, at);
}

/// One picture that stands in no message's list: a card's.
pub fn alone(s: &mut State, image: &Image, caption: &str) {
    show(s, vec![(image.clone(), caption.into())], 0);
}

fn show(s: &mut State, shots: Vec<(Image, String)>, at: usize) {
    s.screens.chat.viewing = Some(Viewing {
        shots,
        at,
        view: FIT,
        held: None,
        glides: false,
        under: None,
    });
    on_show(s);
}

/// The one on show is asked for: its preview when the chat never had it in sight, and its original.
fn on_show(s: &mut State) {
    picture::leave(s);
    let Some(bot) = s.open.clone() else { return };
    let chat = &mut s.screens.chat;
    let Some(image) = chat.viewing.as_ref().map(|v| v.shots[v.at].0.clone()) else {
        return;
    };
    if chat.pictures.lacks(&image.attachment) {
        let attachment = image.attachment.clone();
        s.send(Command::Image { attachment });
    }
    picture::view(s, &bot, &image);
}

fn step(s: &mut State, by: isize) {
    let Some(v) = &mut s.screens.chat.viewing else { return };
    let to = v.at.checked_add_signed(by).filter(|i| *i < v.shots.len());
    if let Some(at) = to {
        (v.at, v.view, v.held, v.under) = (at, FIT, None, None);
        v.glides = false;
        on_show(s);
    }
}

pub(super) fn close(s: &mut State) {
    s.screens.chat.viewing = None;
    picture::leave(s);
}

/// The view as it is to be, `glides` there or at once.
fn turn(s: &mut State, room: Room, glides: bool, to: impl FnOnce(View) -> View) {
    let Some(v) = &mut s.screens.chat.viewing else { return };
    v.view = to(v.view);
    v.glides = glides;
    let side = room.picture.0.max(room.picture.1) * v.view.z;
    let id = v.shots[v.at].0.attachment.clone();
    if v.view.z > 1.0 {
        picture::closer(s, &id, side);
    }
}

fn zoom(s: &mut State, room: Room, z: impl Fn(f32) -> f32) {
    turn(s, room, true, |v| v.about(z(v.z), (0.0, 0.0), room));
}

/// A press and a drag, on the picture or beside it.
fn drag(s: &mut State, d: &Drag, room: Room) {
    let Some(v) = &mut s.screens.chat.viewing else { return };
    let from = (d.start_x - d.w / 2.0, d.start_y - d.h / 2.0);
    let on = |view: View| view.has(from, room);
    match d.phase {
        Phase::Down => v.held = Some(v.view),
        Phase::Move => {
            let Some(was) = v.held.filter(|h| h.z > 1.0 && on(*h)) else { return };
            let to = View {
                x: was.x + d.dx,
                y: was.y + d.dy,
                ..was
            };
            turn(s, room, false, |_| to.within(room));
        }
        Phase::Up => {
            let Some(was) = v.held.take() else { return };
            if d.cancelled || d.dx.abs() + d.dy.abs() > STILL {
                return;
            }
            if !on(was) {
                close(s);
            } else if was.z > 1.0 {
                turn(s, room, true, |_| FIT);
            } else {
                turn(s, room, true, |v| v.about(PRESS, from, room));
            }
        }
    }
}

/// The best there is of it: the original, or the chat's own until that is here. An error when neither can be shown.
fn best<'a>(s: &'a State, image: &Image) -> Option<Result<&'a rune::Image, ()>> {
    let id = &image.attachment;
    match picture::best(s, id) {
        Some(whole) => Some(Ok(whole)),
        None => s.screens.chat.pictures.get(id),
    }
}

/// Over the whole window, the sidebar too.
pub fn layer(s: &State, cx: &mut Cx<State>) -> Option<El> {
    let v = s.screens.chat.viewing.as_ref()?;
    let bot = s.open.clone()?;
    let (image, caption) = v.shots.get(v.at)?;
    let t = theme::of(cx);
    let (w, h) = cx.window_size();
    let many = v.shots.len() > 1;
    let words = many || !caption.is_empty();
    // The caption's gap and one line of it, until its own height is known.
    let under = if words { 8.0 + v.under.unwrap_or(18.0) } else { 0.0 };
    let stage = ((w - 128.0).max(48.0), (h - ABOVE - BELOW - under).max(48.0));
    let got = best(s, image);
    let own = match got {
        _ if image.width > 0 && image.height > 0 => Some([image.width, image.height]),
        Some(Ok(i)) => i.size(),
        _ => None,
    };
    let own = own.map_or((240.0, 140.0), |[w, h]| (w as f32, h as f32));
    let k = (stage.0 / own.0).min(stage.1 / own.1).min(1.0);
    let room = Room {
        picture: ((own.0 * k).round().max(1.0), (own.1 * k).round().max(1.0)),
        stage,
    };
    let name = if image.name.is_empty() { "Image" } else { &image.name };
    let label = if caption.is_empty() { name } else { caption };
    let shown = match got {
        Some(Ok(pixels)) => large(cx, v, pixels, room, label),
        got => {
            let says = if got.is_some() { "Couldn’t load this." } else { "Loading…" };
            text(says).font(theme::sm()).color(t.quiet)
        }
    };
    let view = v.view;
    let menu = (bot.clone(), image.clone());
    let place = el()
        .key("viewer.stage")
        .size(stage.0, stage.1)
        .center()
        .child(shown)
        .on_drag(move |s: &mut State, d: &mut Drag, _: &mut Tx| drag(s, d, room))
        .on_secondary_press_local(move |s: &mut State, p, _: &mut Tx| {
            if view.has((p.x - p.w / 2.0, p.y - p.h / 2.0), room) {
                s.menu = Some(picture::menu(p.window(), &menu.0, &menu.1));
            }
        })
        .on_magnify(move |s: &mut State, e, _: &mut Tx| {
            let p = (e.x - stage.0 / 2.0, e.y - stage.1 / 2.0);
            turn(s, room, false, |v| v.about(v.z * (1.0 + e.delta), p, room));
            true
        })
        .on_wheel(move |s: &mut State, e, _: &mut Tx| {
            let p = (e.x - stage.0 / 2.0, e.y - stage.1 / 2.0);
            if e.mods.cmd {
                turn(s, room, false, |v| v.about(v.z * (e.dy / 200.0).exp(), p, room));
            } else {
                let to = |v: View| View { x: v.x + e.dx, y: v.y + e.dy, ..v };
                turn(s, room, false, |v| to(v).within(room));
            }
            true
        });
    let place = if view.z > 1.0 { place.clip_soft(0.0) } else { place };
    let words = words.then(|| said(cx, v, caption));
    let side = |key: &str, glyph, says: &str, by: isize| {
        let (left, right) = if by < 0 { (Some(12.0), None) } else { (None, Some(12.0)) };
        icon_button(cx, key, glyph, says, 32.0, move |s: &mut State, _: &mut Tx| step(s, by))
            .pin(left, Some((h - 32.0) / 2.0), right, None)
    };
    let before = (v.at > 0).then(|| side("viewer.before", &icons::CHEVRON_LEFT, "Previous image", -1));
    let after = (v.at + 1 < v.shots.len())
        .then(|| side("viewer.after", &icons::CHEVRON_RIGHT, "Next image", 1));
    let shut = icon_button(cx, "viewer.close", &icons::X, "Close", 32.0, |s: &mut State, _: &mut Tx| close(s))
        .autofocus();
    let press = |s: &mut State, _: &mut Tx| close(s);
    Some(crate::kit::covers(
        col()
            .key("viewer")
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .pt(ABOVE)
            .pb(BELOW)
            .center()
            .gap(8.0)
            .fill(t.bg.alpha(0.94))
            .role("dialog")
            .label(label.to_string())
            .on_key(move |s: &mut State, e: &KeyEvent, _: &mut Tx| {
                match &e.key {
                    Key::Left => step(s, -1),
                    Key::Right => step(s, 1),
                    Key::Text(c) if c == "+" || c == "=" => zoom(s, room, |z| z * STEP),
                    Key::Text(c) if c == "-" => zoom(s, room, |z| z / STEP),
                    Key::Text(c) if c == "0" => zoom(s, room, |_| 1.0),
                    _ => return false,
                }
                true
            })
            .on_press(press)
            .modal_handler(true, IntoPressHandler::into_tx_handler(press))
            .transition(theme::fade())
            .child(place)
            .children(words)
            .child(shut.pin(None, Some(12.0), Some(12.0), None))
            .child(tools(s, cx, &bot, v, room))
            .children(before)
            .children(after),
    ))
}

/// The picture itself, as it stands.
fn large(cx: &Cx<State>, v: &Viewing, pixels: &rune::Image, room: Room, label: &str) -> El {
    let t = theme::of(cx);
    let fit = v.view.z <= 1.0;
    let mut picture = el().key(format!("viewer.{}", v.at)).size(room.picture.0, room.picture.1);
    if fit {
        picture = t.sheet_lift(picture.radius(radius::MD));
    }
    let glide: Anim = if v.glides { QUICK.into() } else { Anim::INSTANT };
    picture
        .pixels_fit(pixels.pixels(), SurfaceFit::Fit)
        .cursor(match v.held {
            _ if fit => Cursor::ZoomIn,
            Some(_) => Cursor::Grabbing,
            None => Cursor::Grab,
        })
        .role("img")
        .label(label.to_string())
        .scale(v.view.z)
        .scale_motion(glide)
        .offset(v.view.x, v.view.y)
        .offset_motion(glide)
}

fn said(cx: &Cx<State>, v: &Viewing, caption: &str) -> El {
    let t = theme::of(cx);
    let words = (!caption.is_empty())
        .then(|| text(caption.to_string()).font(theme::sm()).color(t.text).wrap_anywhere().align(rune::Align::Center));
    let count = (v.shots.len() > 1).then(|| {
        text(format!("{} of {}", v.at + 1, v.shots.len()))
            .font(theme::xs().features("'tnum' 1"))
            .color(t.quiet)
    });
    row()
        .key("viewer.says")
        .max_w(640.0)
        .gap(8.0)
        .items_baseline()
        .hit()
        .on_layout(|s: &mut State, [_, _, _, h]| {
            if let Some(v) = &mut s.screens.chat.viewing {
                v.under = Some(h);
            }
        })
        .children(words.map(|w| w.min_w(0.0).shrink()))
        .children(count)
}

/// Zoom, Copy and Save, left of the cross.
fn tools(s: &State, cx: &Cx<State>, bot: &BotId, v: &Viewing, room: Room) -> El {
    let t = theme::of(cx);
    let z = v.view.z;
    let of: Rc<(BotId, Image)> = Rc::new((bot.clone(), v.shots[v.at].0.clone()));
    let busy = picture::busy(s, &of.1.attachment);
    let off = |el: El, off: bool| if off { el.disabled(true).opacity(0.4) } else { el };
    let out = icon_button(cx, "viewer.out", &icons::MINUS, "Zoom out", 32.0, move |s: &mut State, _: &mut Tx| {
        zoom(s, room, |z| z / STEP);
    });
    let more = icon_button(cx, "viewer.in", &icons::PLUS, "Zoom in", 32.0, move |s: &mut State, _: &mut Tx| {
        zoom(s, room, |z| z * STEP);
    });
    let (says, does) = if z > 1.0 {
        (format!("{}%", (z * 100.0).round()), "Fit to the window")
    } else {
        ("Fit".into(), "Zoomed to fit")
    };
    let fit = row()
        .key("viewer.fit")
        .min_w(44.0)
        .h(32.0)
        .center()
        .radius(radius::SM)
        .hover_fill(t.hover)
        .role("button")
        .label(does)
        .help(if z > 1.0 { does } else { "Zoom" })
        .focusable(true)
        .on_press(move |s: &mut State, _: &mut Tx| zoom(s, room, |_| 1.0))
        .child(text(says).font(theme::xs().features("'tnum' 1")).color(t.quiet));
    let copied = of.clone();
    let copy = icon_button(cx, "viewer.copy", &icons::COPY, "Copy image", 32.0, move |s: &mut State, _: &mut Tx| {
        picture::copy(s, &copied.0, &copied.1);
    });
    let name = if of.1.name.is_empty() { "image" } else { &of.1.name };
    let label = format!("Save {name}");
    let save = icon_button(cx, "viewer.save", &icons::DOWNLOAD, label, 32.0, move |s: &mut State, _: &mut Tx| {
        picture::download(s, &of.0, &of.1);
    });
    row()
        .pin(None, Some(12.0), Some(48.0), None)
        .gap(4.0)
        .items_center()
        .hit()
        .child(off(out.help("Zoom out"), z <= 1.0))
        .child(fit)
        .child(off(more.help("Zoom in"), z >= MOST))
        .child(el().w(8.0))
        .child(off(copy.help("Copy image"), busy))
        .child(off(save.help("Save to Downloads"), busy))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOM: Room = Room {
        picture: (400.0, 200.0),
        stage: (500.0, 300.0),
    };

    #[test]
    fn what_is_under_the_pointer_stays_there() {
        let p = (100.0, 20.0);
        let v = FIT.about(4.0, p, ROOM);
        // The picture's own point there: the pointer from its middle, over the zoom.
        assert_eq!(((p.0 - v.x) / v.z, (p.1 - v.y) / v.z), p);
        let v = v.about(2.0, p, ROOM);
        assert_eq!(((p.0 - v.x) / v.z, (p.1 - v.y) / v.z), p);
    }

    #[test]
    fn it_never_leaves_an_edge_bare() {
        let far = View { z: 2.0, x: 900.0, y: -900.0 };
        // 800 × 400 on 500 × 300: 150 and 50 to each side.
        assert_eq!(far.within(ROOM), View { z: 2.0, x: 150.0, y: -50.0 });
        // 480 wide still fits the stage: it stays in the middle.
        assert_eq!(View { z: 1.2, ..far }.within(ROOM), View { z: 1.2, x: 0.0, y: 0.0 });
        assert_eq!(FIT.about(2.0, (0.0, 0.0), ROOM).about(0.1, (90.0, 9.0), ROOM), FIT);
        assert_eq!(FIT.about(100.0, (0.0, 0.0), ROOM).z, MOST);
    }

    fn image(id: &str) -> Image {
        Image {
            attachment: id.into(),
            ..Image::default()
        }
    }

    #[test]
    fn a_strip_steps_through_itself_and_a_picture_through_the_chat() {
        let one = |ids: &[&str]| Message {
            images: ids.iter().map(|i| image(i)).collect(),
            ..Message::default()
        };
        let chat = [one(&["a"]), one(&["b", "c"]), one(&["a"]), one(&["d"])];
        let ids = |of: &str| shots(&chat, of).into_iter().map(|(i, _)| i.attachment).collect::<Vec<_>>();
        assert_eq!(ids("c"), ["b", "c"]);
        assert_eq!(ids("d"), ["a", "b", "c", "d"]);
    }
}
