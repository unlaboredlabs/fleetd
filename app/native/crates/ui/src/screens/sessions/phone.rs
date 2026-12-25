//! A phone from the front: its display in its border, larger while one looks closer, and its buttons beside it.

use link::calls::screens::{Act, Press, Session};
use rune::{
    Align, Color, Cursor, Cx, Drag, El, Icon, Key, KeyEvent, Phase, Side, TextEdit, Tx, WheelEvent, col, el, row, text,
};

use super::body::{self, Front};
use super::hands;
use super::live;
use super::model::Stands;
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::menu::{Item, Menu, item};
use crate::kit::{self, Kind, button};
use crate::theme::{self, QUICK, Theme, radius};

const GAP: f32 = 16.0;
/// What a device has beside it, at most, on both sides together.
const BESIDE: f32 = 216.0;
/// Under the device: its agent's line.
const BELOW: f32 = 26.0;
const MORE: &str = "phone.more";
const TEXT_SIZE: &str = "phone.text";
const POSTURE: &str = "phone.posture";

macro_rules! posture {
    ($($name:ident $title:literal $body:literal;)*) => {
        $(static $name: Icon = Icon {
            name: $title,
            view: 24.0,
            body: concat!(
                r#"<g fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">"#,
                $body,
                "</g>",
            ),
        };)*
    };
}
posture! {
    CLOSED "PhoneClosed" r#"<rect x="7" y="3" width="10" height="18" rx="2.5"/>"#;
    BOOK "PhoneBook" r#"<path d="M12 6.5 4 3.5v14l8 3z"/><path d="M12 6.5l8-3v14l-8 3z"/>"#;
    OPEN "PhoneOpen" r#"<rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M12 5v14"/>"#;
    LAPTOP "PhoneLaptop" r#"<path d="M6 4h12a1.5 1.5 0 0 1 1.5 1.5V14h-15V5.5A1.5 1.5 0 0 1 6 4z"/><path d="M4.5 14 2 19.5h20L19.5 14"/>"#;
}

/// How each way to fold it is called by the hub and by a person.
static POSTURES: &[(&str, &str, &Icon)] = &[
    ("closed", "Closed", &CLOSED),
    ("half-open", "Book", &BOOK),
    ("open", "Open", &OPEN),
    ("laptop", "Laptop", &LAPTOP),
];

const TEXT_SIZES: &[(&str, &str)] = &[
    ("extra-small", "Extra small"),
    ("small", "Small"),
    ("medium", "Medium"),
    ("large", "Large (default)"),
    ("extra-large", "Extra large"),
    ("extra-extra-large", "Extra extra large"),
    ("extra-extra-extra-large", "Largest"),
    ("accessibility-medium", "Accessibility medium"),
    ("accessibility-large", "Accessibility large"),
    ("accessibility-extra-large", "Accessibility extra large"),
    ("accessibility-extra-extra-large", "Accessibility extra extra large"),
    ("accessibility-extra-extra-extra-large", "Accessibility largest"),
];

const PLACES: &[(&str, &str)] = &[
    ("Cupertino", "37.3349,-122.0090"),
    ("New York", "40.7128,-74.0060"),
    ("London", "51.5072,-0.1276"),
    ("Tokyo", "35.6764,139.6500"),
];

pub(super) fn word(press: &Press) -> &'static str {
    match press {
        Press::RotateLeft => "Rotate left",
        Press::RotateRight => "Rotate right",
        Press::Fold => "Fold",
        Press::Home => "Home",
        Press::Back => "Back",
        Press::Lock => "Lock",
        Press::Shake => "Shake",
        Press::Appearance => "Dark appearance",
        Press::TextSize => "Text size",
        Press::Location => "Location",
        Press::Screenshot => "Screenshot",
        _ => "This control",
    }
}

/// How close one looks, and where: how far the device's middle is from its place's.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Zoom {
    pub by: f32,
    x: f32,
    y: f32,
    /// A person who has it looks closer first: until then their hands are the phone's.
    pub inspect: bool,
}

impl Default for Zoom {
    fn default() -> Self {
        Zoom {
            by: 1.0,
            x: 0.0,
            y: 0.0,
            inspect: false,
        }
    }
}

impl Zoom {
    fn fit(self) -> Zoom {
        Zoom {
            inspect: self.inspect,
            ..Zoom::default()
        }
    }

    /// Never past the edge of what is `w` by `h` at its smallest.
    fn pan(self, dx: f32, dy: f32, (w, h): (f32, f32)) -> Zoom {
        if self.by == 1.0 {
            return self.fit();
        }
        let hold = |at: f32, span: f32| {
            let edge = span * (self.by - 1.0) / 2.0;
            at.clamp(-edge, edge)
        };
        Zoom {
            x: hold(self.x + dx, w),
            y: hold(self.y + dy, h),
            ..self
        }
    }

    /// What is at `x`, `y` from the middle stays there.
    fn magnify(self, factor: f32, (x, y): (f32, f32), size: (f32, f32)) -> Zoom {
        let by = (self.by * factor).clamp(1.0, 4.0);
        let change = 1.0 - by / self.by;
        Zoom { by, ..self }.pan((x - self.x) * change, (y - self.y) * change, size)
    }
}

/// How large the device and its buttons are in `room`.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Fit {
    rail: f32,
    /// The buttons are a row under a device that lies in a tall place.
    under: bool,
    /// The device at its smallest.
    w: f32,
    h: f32,
    /// The whole, and the place in it where the device may grow.
    wide: f32,
    glass: f32,
}

/// One without buttons, in the middle of `room`.
fn alone((w, h): (f32, f32), aspect: f32) -> Fit {
    let dw = (h * aspect).min(w).max(60.0);
    Fit {
        rail: 0.0,
        under: false,
        w: dw,
        h: dw / aspect,
        wide: w,
        glass: w,
    }
}

fn fit((w, h): (f32, f32), aspect: f32) -> Fit {
    let rail = if h < 510.0 || w < 490.0 {
        36.0
    } else if h < 570.0 {
        38.0
    } else {
        42.0
    };
    let gutter = rail + GAP;
    if aspect > 1.0 && w / h < 1.6 {
        let tall = (h - gutter).max(80.0);
        let dw = w.min(tall * aspect);
        return Fit {
            rail,
            under: true,
            w: dw,
            h: dw / aspect,
            wide: w.min(dw + BESIDE),
            glass: w.min(dw + BESIDE),
        };
    }
    let dw = (h * aspect).min(w - gutter).max(60.0);
    let wide = w.min(dw + BESIDE);
    let right = (wide - gutter - dw).clamp(0.0, gutter);
    Fit {
        rail,
        under: false,
        w: dw,
        h: dw / aspect,
        wide,
        glass: wide - gutter - right,
    }
}

fn look(s: &mut App, to: impl FnOnce(Zoom) -> Zoom, tx: &mut Tx) {
    let look = &mut s.screens.sessions.here.look;
    let next = to(*look);
    if next == *look {
        tx.live_only();
    }
    *look = next;
}

pub(super) fn view(s: &App, cx: &mut Cx<App>, x: &Session, room: (f32, f32)) -> El {
    let t = theme::of(cx);
    let me = &s.screens.sessions;
    let front = body::front(x, live::size(s, x));
    let line = live::below(t, x);
    let tall = room.1 - if line.is_some() { BELOW } else { 0.0 };
    let live = Stands::of(x).is_live();
    let fit = if live { fit } else { alone }((room.0, tall), front.aspect);
    let zoom = me.here.look;
    let hands = hands::takes(s) && !zoom.inspect;
    let name = x.model.clone().unwrap_or_else(|| {
        let ios = x.kind == Some(link::calls::screens::Kind::Ios);
        if ios { "The iPhone" } else { "The phone" }.into()
    });

    let (w, h) = (fit.w * zoom.by, fit.h * zoom.by);
    let high = if fit.under { tall - fit.rail - GAP } else { tall };
    let size = (fit.w, fit.h);
    let device = device(s, t, x, &front, (w, h), hands.then_some(&*name))
        .absolute((fit.glass - w) / 2.0 + zoom.x, (high - h) / 2.0 + zoom.y);
    let mut glass = el().size(fit.glass, high);
    glass = if zoom.by > 1.0 { glass.clip_corners([0.0; 4]).child(device) } else { glass.child(device) };
    glass = glass.key("phone.glass").on_magnify(move |s: &mut App, e, tx| {
        let at = (e.x - fit.glass / 2.0, e.y - high / 2.0);
        look(s, |z| z.magnify(1.0 + e.delta, at, size), tx);
        true
    });
    if !hands {
        glass = closer(glass, &name, fit.glass, high, size, zoom);
    }
    let rail = live.then(|| rail(s, cx, x, &fit, tall, size));
    let whole = if fit.under {
        col().w(fit.wide).h(tall).items_center().gap(GAP).child(glass).children(rail)
    } else {
        row().w(fit.wide).h(tall).items_center().gap(GAP).children(rail).child(glass)
    };
    col().w_full().items_center().child(whole).children(line)
}

/// A drag moves it, a wheel or a pinch looks closer, two clicks show the whole again.
fn closer(glass: El, name: &str, w: f32, h: f32, size: (f32, f32), zoom: Zoom) -> El {
    glass
        .role("application")
        .label(format!("{name}: scroll to zoom, double-click or press 0 to fit"))
        .focusable(true)
        .no_focus_ring()
        .cursor(if zoom.by > 1.0 { Cursor::Grab } else { Cursor::Default })
        .on_drag({
            let last = std::cell::Cell::new((0.0, 0.0));
            move |s: &mut App, d: &mut Drag, tx: &mut Tx| {
                let (x, y) = if d.phase == Phase::Down { (0.0, 0.0) } else { last.get() };
                last.set((d.dx, d.dy));
                look(s, |z| z.pan(d.dx - x, d.dy - y, size), tx);
            }
        })
        .on_double_press(|s: &mut App, tx: &mut Tx| look(s, Zoom::fit, tx))
        .on_wheel(move |s: &mut App, e: WheelEvent, tx: &mut Tx| {
            let at = (e.x - w / 2.0, e.y - h / 2.0);
            let factor = (e.dy * if e.mods.ctrl { 0.01 } else { 0.002 }).exp();
            look(s, |z| z.magnify(factor, at, size), tx);
            true
        })
        .on_key(move |s: &mut App, e: &KeyEvent, tx: &mut Tx| {
            let step: Box<dyn FnOnce(Zoom) -> Zoom> = match &e.key {
                Key::Left => Box::new(move |z| z.pan(32.0, 0.0, size)),
                Key::Right => Box::new(move |z| z.pan(-32.0, 0.0, size)),
                Key::Up => Box::new(move |z| z.pan(0.0, 32.0, size)),
                Key::Down => Box::new(move |z| z.pan(0.0, -32.0, size)),
                Key::Home => Box::new(Zoom::fit),
                Key::Text(t) if t == "+" || t == "=" => Box::new(move |z| z.magnify(1.25, (0.0, 0.0), size)),
                Key::Text(t) if t == "-" => Box::new(move |z| z.magnify(0.8, (0.0, 0.0), size)),
                Key::Text(t) if t == "0" => Box::new(Zoom::fit),
                _ => return false,
            };
            look(s, step, tx);
            true
        })
}

/// The device itself, `w` by `h`; `hands` names it while its display takes a person's.
fn device(s: &App, t: &'static Theme, x: &Session, f: &Front, (w, h): (f32, f32), hands: Option<&str>) -> El {
    let black = Color::BLACK;
    let metal = Color::srgba(f.metal);
    let (dw, dh) = (w * (1.0 - 2.0 * f.side), h * (1.0 - 2.0 * f.over));
    let inner = f.inner.map(|r| r * w);
    let glass = el().size(dw, dh).clip_corners(inner).child(live::picture(s, t, x, (dw, dh)));
    let glass = match hands {
        Some(name) => hands::on(glass, (dw, dh), name),
        None => glass,
    };
    let part = |[l, u, pw, ph]: [f32; 4], w: f32, h: f32| {
        let size = (pw * w, ph * h);
        el().absolute(l * w, u * h).size(size.0, size.1).radius(size.0.min(size.1) / 2.0)
    };
    let mut display = el().size(dw, dh).absolute(w * f.side, h * f.over).child(glass);
    if let Some(island) = f.island {
        display = display.child(part(island, dw, dh).fill(black));
    }
    if let Some(down) = f.crease {
        let line = if down {
            el().absolute((dw / 2.0).round(), 0.0).size(1.0, dh)
        } else {
            el().absolute(0.0, (dh / 2.0).round()).size(dw, 1.0)
        };
        display = display.child(line.fill(black.alpha(0.14)));
    }
    let lens = f.lens.map(|lens| {
        part(lens, w, h)
            .radial_gradient(
                [0.4, 0.38],
                0.7,
                [
                    (0.18, Color::srgba(0x2a30_40ff)),
                    (0.46, Color::srgba(0x1012_16ff)),
                    (1.0, Color::srgba(0x0505_06ff)),
                ],
            )
            .border(0.5, Color::WHITE.alpha(0.08))
    });
    let edge = rune::Shadow {
        spread: 1.5,
        color: metal,
        ..rune::Shadow::default()
    };
    el().size(w, h)
        .corners(f.outer.map(|r| r * w))
        .fill(Color::srgba(0x0c0c_0dff))
        .border(1.0, Color::WHITE.alpha(0.1))
        .box_shadow(edge)
        .box_shadow(theme::drop(1.0, 2.0, 0.0, black.alpha(0.12)))
        .box_shadow(theme::drop(18.0, 40.0, -16.0, black.alpha(0.35)))
        .child(display)
        .children(lens)
}

fn press(s: &mut App, press: Press, value: Option<String>) {
    let Some(session) = s.screens.sessions.shown().map(|x| x.id.clone()) else {
        return;
    };
    super::act(s, Act::Press { session, press, value });
}

struct Tool {
    key: String,
    icon: &'static Icon,
    label: String,
    on: bool,
    /// Drawn as the one that is in the way of the others.
    strong: bool,
    run: crate::screens::Act,
}

fn tool(key: &str, icon: &'static Icon, label: &str, run: impl Fn(&mut App, &mut Tx) + 'static) -> Tool {
    Tool {
        key: key.into(),
        icon,
        label: label.into(),
        on: false,
        strong: false,
        run: std::rc::Rc::new(run),
    }
}

impl Tool {
    fn draw(self, t: &Theme, rail: f32) -> El {
        let size = rail - 8.0;
        let color = if self.strong {
            t.bg
        } else if self.on {
            t.text
        } else {
            t.quiet
        };
        let el = row()
            .center()
            .size(size, size)
            .radius(radius::ROW)
            .hover_group()
            .role("button")
            .label(self.label.clone())
            .help(self.label)
            .key(self.key)
            .focusable(true)
            .hover_motion(QUICK, QUICK)
            .on_press(move |s: &mut App, tx: &mut Tx| (self.run)(s, tx))
            .child(icon(self.icon, 16.0, color).group_color(if self.strong { t.bg } else { t.text }));
        match (self.strong, self.on) {
            (true, _) => el.fill(t.text),
            (_, true) => el.fill(t.hover),
            _ => el.hover_fill(t.hover),
        }
    }
}

/// Its buttons: how one looks at it, and while a person has it, what one can do to it.
fn rail(s: &App, cx: &mut Cx<App>, x: &Session, fit: &Fit, tall: f32, size: (f32, f32)) -> El {
    let t = theme::of(cx);
    let me = &s.screens.sessions;
    let mine = hands::takes(s);
    let has = |p: &Press| mine && x.controls.contains(p);
    let mut groups: Vec<Vec<Tool>> = Vec::new();

    let mut look_at = Vec::new();
    if mine {
        let on = me.here.look.inspect;
        let label = if on { "Return to control" } else { "Inspect · Zoom and drag to pan" };
        let mut inspect = tool("phone.inspect", &icons::ORBIT, label, |s, tx| {
            hands::let_go(s);
            let look = &mut s.screens.sessions.here.look;
            look.inspect = !look.inspect;
            tx.focus(if look.inspect { "phone.glass" } else { hands::PAGE }, false);
        });
        (inspect.on, inspect.strong) = (on, on);
        look_at.push(inspect);
    }
    let by = |factor: f32| move |s: &mut App, tx: &mut Tx| look(s, |z| z.magnify(factor, (0.0, 0.0), size), tx);
    look_at.push(tool("phone.in", &icons::ZOOM_IN, "Zoom in · Pinch or scroll while inspecting", by(1.25)));
    look_at.push(tool("phone.out", &icons::ZOOM_OUT, "Zoom out", by(0.8)));
    look_at.push(tool("phone.fit", &icons::FOCUS, "Fit", |s, tx| look(s, Zoom::fit, tx)));
    groups.push(look_at);

    let mut buttons = Vec::new();
    if has(&Press::Home) {
        buttons.push(tool("phone.home", &icons::HOUSE, "Home", |s, _| press(s, Press::Home, None)));
    }
    if has(&Press::RotateLeft) {
        let turn = |s: &mut App, _: &mut Tx| press(s, Press::RotateLeft, None);
        buttons.push(tool("phone.rotate", &icons::ROTATE_CCW, "Rotate", turn));
    }
    groups.push(buttons);

    let mut looks = Vec::new();
    if has(&Press::Appearance) {
        let dark = x.appearance.as_deref() == Some("dark");
        let (glyph, label, to) = if dark {
            (&icons::SUN, "Light appearance", "light")
        } else {
            (&icons::MOON, "Dark appearance", "dark")
        };
        looks.push(tool("phone.appearance", glyph, label, move |s, _| {
            press(s, Press::Appearance, Some(to.into()));
        }));
    }
    if has(&Press::TextSize) {
        let now = TEXT_SIZES.iter().find(|(id, _)| x.text_size.as_deref() == Some(id));
        let label = now.map_or("Text size".into(), |(_, word)| format!("Text size: {word}"));
        looks.push(tool(TEXT_SIZE, &icons::TYPE, &label, |s, _| {
            s.menu = Some(Menu::under(TEXT_SIZE, "Text size", text_sizes));
        }));
    }
    if has(&Press::Screenshot) {
        let shot = |s: &mut App, _: &mut Tx| press(s, Press::Screenshot, None);
        looks.push(tool("phone.shot", &icons::CAMERA, "Screenshot", shot));
    }
    groups.push(looks);

    let more = [Press::RotateRight, Press::Back, Press::Lock, Press::Shake, Press::Location];
    if more.iter().any(has) {
        groups.push(vec![tool(MORE, &icons::ELLIPSIS, "More", |s, _| {
            s.menu = Some(Menu::under(MORE, "More controls", others));
        })]);
    }

    if has(&Press::Fold) {
        let ways = POSTURES.iter().filter(|(id, ..)| x.folds.iter().any(|f| f == id));
        if fit.under || tall < 460.0 {
            let now = POSTURES.iter().find(|(id, ..)| x.fold.as_deref() == Some(id)).unwrap_or(&POSTURES[0]);
            groups.push(vec![tool(POSTURE, now.2, &format!("Posture: {}", now.1), |s, _| {
                s.menu = Some(Menu::under(POSTURE, "Posture", postures));
            })]);
        } else {
            groups.push(
                ways.map(|(id, word, glyph)| {
                    let mut way = tool(&format!("phone.fold.{id}"), glyph, word, move |s, _| fold(s, id));
                    way.on = x.fold.as_deref() == Some(id);
                    way
                })
                .collect(),
            );
        }
    }

    let mut parts = Vec::new();
    for group in groups.into_iter().filter(|g| !g.is_empty()) {
        if !parts.is_empty() {
            let line = el().fill(t.hairline);
            parts.push(if fit.under { line.size(1.0, 18.0).mx(4.0) } else { line.size(18.0, 1.0).my(4.0) });
        }
        parts.extend(group.into_iter().map(|b| b.draw(t, fit.rail)));
    }
    let rail = if fit.under { row().h(fit.rail) } else { col().w(fit.rail) };
    rail
        .padding(4.0)
        .items_center()
        .radius(radius::ROW + 4.0)
        .fill(t.raised)
        .role("toolbar")
        .label("The phone’s controls")
        .box_shadow(theme::ring(t.hairline))
        .box_shadow(theme::drop(2.0, 6.0, 0.0, Color::BLACK.alpha(0.04)))
        .box_shadow(theme::drop(6.0, 22.0, 0.0, Color::BLACK.alpha(0.02)))
        .children(parts)
}

/// Another shape is another picture: one sees the whole of it first.
fn fold(s: &mut App, id: &str) {
    let look = &mut s.screens.sessions.here.look;
    *look = look.fit();
    press(s, Press::Fold, Some(id.into()));
}

fn postures(s: &App) -> Vec<Item> {
    let Some(x) = s.screens.sessions.shown() else {
        return Vec::new();
    };
    let ways = POSTURES.iter().filter(|(id, ..)| x.folds.iter().any(|f| f == id));
    ways.map(|(id, word, glyph)| {
        let on = x.fold.as_deref() == Some(id);
        item(*word, move |s, _| fold(s, id)).icon(glyph).checked(on).into()
    })
    .collect()
}

fn text_sizes(s: &App) -> Vec<Item> {
    let now = s.screens.sessions.shown().and_then(|x| x.text_size.as_deref());
    TEXT_SIZES
        .iter()
        .map(|(id, word)| {
            item(*word, move |s, _| press(s, Press::TextSize, Some((*id).into()))).checked(now == Some(id)).into()
        })
        .collect()
}

fn others(s: &App) -> Vec<Item> {
    let Some(x) = s.screens.sessions.shown() else {
        return Vec::new();
    };
    let all: [(Press, &'static Icon); 4] = [
        (Press::RotateRight, &icons::ROTATE_CW),
        (Press::Back, &icons::ARROW_LEFT),
        (Press::Lock, &icons::LOCK),
        (Press::Shake, &icons::VIBRATE),
    ];
    let known = all.into_iter().filter(|(p, _)| x.controls.contains(p));
    let mut items: Vec<Item> = known
        .map(|(p, glyph)| item(word(&p), move |s, _| press(s, p.clone(), None)).icon(glyph).into())
        .collect();
    if x.controls.contains(&Press::Location) {
        let place = item("Location…", |s, tx| {
            s.screens.sessions.here.placing = true;
            tx.focus(FIELD, true);
        });
        items.push(place.icon(&icons::MAP_PIN).into());
    }
    items
}

const FIELD: &str = "phone.place";

/// "51.5, -0.12" as the phone takes it; none for what is no place on Earth.
fn place(typed: &str) -> Option<String> {
    let mut parts = typed.split(|c: char| c == ',' || c.is_whitespace()).filter(|p| !p.is_empty());
    let mut next = |most: f64| parts.next()?.parse::<f64>().ok().filter(|n| n.abs() <= most);
    let (lat, lon) = (next(90.0)?, next(180.0)?);
    parts.next().is_none().then(|| format!("{lat},{lon}"))
}

fn go(s: &mut App, to: String) {
    let here = &mut s.screens.sessions.here;
    here.placing = false;
    here.place = TextEdit::new("");
    press(s, Press::Location, Some(to));
}

/// Where the phone is to believe it is: a few cities, or one typed.
pub(super) fn location(s: &App, cx: &mut Cx<App>, _: &Session) -> [El; 2] {
    let t = theme::of(cx);
    let cities = PLACES.iter().map(|(name, at)| {
        row()
            .w_full()
            .h(28.0)
            .px(8.0)
            .items_center()
            .radius(radius::SM)
            .hover_fill(t.hover)
            .role("button")
            .label(*name)
            .key(format!("phone.place.{name}"))
            .focusable(true)
            .on_press(move |s: &mut App, _: &mut Tx| go(s, (*at).into()))
            .child(text(*name).font(theme::md()).color(t.text))
    });
    let set = |s: &mut App, _: &mut Tx| {
        if let Some(to) = place(&s.screens.sessions.here.place.text) {
            go(s, to);
        }
    };
    let edit = &s.screens.sessions.here.place;
    let typed = kit::field::field(cx, FIELD, "Latitude and longitude", edit, |s| &mut s.screens.sessions.here.place)
        .placeholder("Lat, lon")
        .on_submit(set)
        .build();
    let ready = place(&edit.text).is_some();
    let body = col().w(220.0).gap(2.0).children(cities).child(
        row()
            .w_full()
            .mt(4.0)
            .pt(8.0)
            .gap(8.0)
            .items_end()
            .border_sides([1.0, 0.0, 0.0, 0.0], t.hairline)
            .child(typed.grow(1.0).min_w(0.0))
            .child(button(cx, "phone.place.set", "Set", Kind::Secondary, set).disabled(!ready).tall().build()),
    );
    let close = |s: &mut App, _: &mut Tx| s.screens.sessions.here.placing = false;
    kit::popover(cx, "phone.places", MORE, Side::Right, Align::Center, body, close)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_place_is_two_numbers_on_earth() {
        assert_eq!(place(" 51.5, -0.12 ").as_deref(), Some("51.5,-0.12"));
        assert_eq!(place("51.5 -0.12").as_deref(), Some("51.5,-0.12"));
        for wrong in ["", "51.5", "91,0", "0,181", "1,2,3", "north,west", "NaN,1"] {
            assert_eq!(place(wrong), None, "{wrong}");
        }
    }

    #[test]
    fn looking_closer_keeps_the_point_under_the_pointer_and_never_leaves_the_edge() {
        let size = (200.0, 400.0);
        let z = Zoom::default().magnify(2.0, (50.0, 100.0), size);
        assert_eq!((z.by, z.x, z.y), (2.0, -50.0, -100.0));
        assert_eq!(z.pan(1000.0, 1000.0, size).x, 100.0);
        assert_eq!(z.magnify(100.0, (0.0, 0.0), size).by, 4.0);
        let whole = z.magnify(0.1, (50.0, 0.0), size);
        assert_eq!(whole, Zoom::default());
        assert_eq!(whole.pan(5.0, 5.0, size), whole);
    }

    #[test]
    fn a_device_never_outgrows_its_place() {
        for room in [(900.0, 700.0), (320.0, 600.0), (380.0, 300.0), (1600.0, 900.0), (500.0, 900.0)] {
            for aspect in [0.46, 0.7, 1.4, 2.17] {
                let f = fit(room, aspect);
                let across = if f.under { f.w } else { f.w + f.rail + GAP };
                let down = if f.under { f.h + f.rail + GAP } else { f.h };
                assert!(across <= room.0 + 0.5 && down <= room.1 + 0.5, "{room:?} {aspect} {f:?}");
                assert!(f.glass + 0.5 >= f.w, "{room:?} {aspect} {f:?}");
            }
        }
    }
}
