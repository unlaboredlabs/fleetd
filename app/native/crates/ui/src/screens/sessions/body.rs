//! A phone's or tablet's shape: how its display, its border, its corners and its island lie to each other, from its
//! model's name and its picture. Lengths are millimetres.

use link::calls::screens::{Kind, Session, Turned};

const PX: f32 = 25.4 / 460.0;

/// A point at 3x.
const fn pt(n: f32) -> f32 {
    n * 3.0 * PX
}

/// A display as its device stands upright. Corners: upper left, upper right, lower right, lower left.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Panel {
    w: f32,
    h: f32,
    corners: [f32; 4],
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Mark {
    /// An island or a camera in the display, by its middle and size.
    Island { x: f32, y: f32, w: f32, h: f32 },
    /// A front camera in the border at the middle of the right edge.
    Lens(f32),
}

/// The metal's colour.
const SILVER: u32 = 0xc9cc_d1ff;
const STAR_WHITE: u32 = 0xe3dd_d2ff;
const GRAPHITE: u32 = 0x3b3d_42ff;

/// How a device looks from the front, turned as it is held. Lengths are shares: of the frame's width, or where `y` or
/// `h` says so of its height.
#[derive(Clone, Debug, PartialEq)]
pub struct Front {
    /// Width over height, of the frame and of the display in it.
    pub aspect: f32,
    pub display: f32,
    /// The border beside the display and over it.
    pub side: f32,
    pub over: f32,
    pub outer: [f32; 4],
    pub inner: [f32; 4],
    /// Left, top, width, height in the display.
    pub island: Option<[f32; 4]>,
    /// The same in the whole frame.
    pub lens: Option<[f32; 4]>,
    /// Whether an open one's fold runs down its middle; false: across.
    pub crease: Option<bool>,
    pub metal: u32,
}

struct Phone {
    names: &'static [&'static str],
    height: f32,
    corner: f32,
    island: bool,
}

/// The first whose word is in an iPhone's name.
const IPHONES: &[Phone] = &[
    // The years of the notch.
    Phone {
        names: &["X", "Xs", "Xʀ", "XR", "11", "12", "13", "14", "16e", "17e", "18e", "19e"],
        height: 2532.0,
        corner: 47.0,
        island: false,
    },
    Phone {
        names: &["Air"],
        height: 2736.0,
        corner: 62.0,
        island: true,
    },
    Phone {
        names: &["Max"],
        height: 2868.0,
        corner: 62.0,
        island: true,
    },
    Phone {
        names: &["Pro"],
        height: 2622.0,
        corner: 62.0,
        island: true,
    },
];
const IPHONE: Phone = Phone {
    names: &[],
    height: 2622.0,
    corner: 55.0,
    island: true,
};

/// By how a name begins: height and pixels an inch of its display, its corners in points, its border.
const IPADS: &[(&str, f32, f32, f32, f32)] = &[
    ("iPad Pro 13-inch", 2752.0, 264.0, 30.0, 8.4),
    ("iPad Pro 11-inch", 2420.0, 264.0, 30.0, 8.5),
    ("iPad Pro (12.9-inch) (3", 2732.0, 264.0, 18.0, 8.9),
    ("iPad Pro (12.9-inch) (4", 2732.0, 264.0, 18.0, 8.9),
    ("iPad Pro (12.9-inch) (5", 2732.0, 264.0, 18.0, 8.9),
    ("iPad Pro (12.9-inch) (6", 2732.0, 264.0, 18.0, 8.9),
    ("iPad Pro (11-inch)", 2388.0, 264.0, 18.0, 9.0),
    ("iPad Air 13-inch", 2732.0, 264.0, 18.0, 8.9),
    ("iPad Air 11-inch", 2360.0, 264.0, 18.0, 10.3),
    ("iPad Air (4th", 2360.0, 264.0, 18.0, 10.3),
    ("iPad Air (5th", 2360.0, 264.0, 18.0, 10.3),
    ("iPad mini (A20", 2316.0, 326.0, 47.0, 8.0),
    ("iPad mini (A17 Pro)", 2266.0, 326.0, 21.5, 9.4),
    ("iPad mini (6th", 2266.0, 326.0, 21.5, 9.4),
    ("iPad (A16)", 2360.0, 264.0, 25.0, 10.8),
    ("iPad (10th", 2360.0, 264.0, 25.0, 10.8),
];

const COVER: Panel = Panel {
    w: 1398.0 * PX,
    h: 2034.0 * PX,
    // The square ones are the hinge's.
    corners: [pt(8.0), pt(59.0), pt(59.0), pt(8.0)],
};
const INNER: Panel = Panel {
    w: 2853.0 * PX,
    h: 2007.0 * PX,
    corners: [pt(55.0); 4],
};

fn is_phone_name(name: &str, words: &[&str]) -> bool {
    name.split(|c: char| !c.is_alphanumeric()).any(|w| words.contains(&w))
}

/// Without a name, a picture of just a Duo's pixels, or a whole part of them, is one's.
fn duo_picture((w, h): (f32, f32)) -> bool {
    let (w, h) = (w.min(h), w.max(h));
    [(1398.0, 2034.0), (2007.0, 2853.0)].iter().any(|(pw, ph)| {
        [1.0, 2.0, 3.0, 4.0]
            .iter()
            .any(|k| (w * k - pw).abs() <= k + 1.0 && (h * k - ph).abs() <= k + 1.0)
    })
}

/// A display, the border around it and what is on it, standing upright.
fn upright(kind: &Kind, model: Option<&str>, shape: f32) -> (Panel, f32, Option<Mark>, u32) {
    let panel = |h: f32, corner: f32| Panel {
        w: h * shape,
        h,
        corners: [corner; 4],
    };
    if *kind == Kind::Android {
        return (panel(150.0, 6.0), 2.4, None, GRAPHITE);
    }
    let name = model.unwrap_or_default();
    if let Some((_, height, ppi, corner, border)) = IPADS.iter().find(|i| name.contains(i.0)) {
        let mm = 25.4 / ppi;
        return (panel(height * mm, corner * 2.0 * mm), *border, Some(Mark::Lens(2.4)), SILVER);
    }
    // One with a Home button isn't drawn as another.
    let home = is_phone_name(name, &["5", "5s", "5c", "6", "6s", "7", "8", "SE"]);
    if is_phone_name(name, &["iPhone"]) && !home {
        let late = name.contains("14 Pro");
        let known = |p: &&Phone| is_phone_name(name, p.names) && (p.island || !late);
        let phone = IPHONES.iter().find(known).unwrap_or(&IPHONE);
        let screen = panel(phone.height * PX, pt(phone.corner));
        let island = Mark::Island {
            x: 0.0,
            y: screen.h / 2.0 - pt(11.0 + 18.5),
            w: pt(125.0),
            h: pt(37.0),
        };
        return (screen, 2.6, phone.island.then_some(island), SILVER);
    }
    // Nothing is known of it: a plain dark slab, never another device.
    let h = if shape > 0.6 { 240.0 } else { 150.0 };
    (panel(h, h * shape * 0.05), h * shape * 0.045, None, GRAPHITE)
}

fn apart(a: f32, b: f32) -> f32 {
    (a / b).ln().abs().min((a * b).ln().abs())
}

/// How a phone's session looks around a picture of this size.
pub fn front(s: &Session, size: Option<(u32, u32)>) -> Front {
    let kind = super::model::kind(s);
    let model = s.model.as_deref();
    let size = size.filter(|(w, h)| *w > 0 && *h > 0).map(|(w, h)| (w as f32, h as f32));
    let duo = *kind == Kind::Ios
        && match model {
            Some(name) => is_phone_name(name, &["Duo"]),
            None => size.is_some_and(duo_picture),
        };
    let mut crease = false;
    let (panel, border, mark, metal) = if duo {
        let cover = match size {
            // The display whose shape is nearer the picture's is the one that is lit.
            Some((w, h)) => apart(w / h, COVER.w / COVER.h) <= apart(w / h, INNER.w / INNER.h),
            None => s.fold.as_deref().is_none_or(|f| f == "closed"),
        };
        crease = !cover;
        if cover {
            let hole = 0.07 * COVER.w;
            let camera = Mark::Island {
                x: (0.895 - 0.5) * COVER.w,
                y: (0.5 - 0.07) * COVER.h,
                w: hole,
                h: hole,
            };
            (COVER, 2.3, Some(camera), STAR_WHITE)
        } else {
            (INNER, 2.3, None, STAR_WHITE)
        }
    } else {
        let shape = size.map_or(1206.0 / 2622.0, |(w, h)| w.min(h) / w.max(h));
        upright(kind, model, shape)
    };
    let quarter = turn(panel, size, s.turned.as_ref());
    face(panel, border, mark, metal, quarter, crease)
}

/// Quarter turns to the left. The picture says whether it lies on its side, the hub on which.
fn turn(panel: Panel, size: Option<(f32, f32)>, said: Option<&Turned>) -> usize {
    let said = match said {
        Some(Turned::Left) => 1,
        Some(Turned::Down) => 2,
        Some(Turned::Right) => 3,
        _ => 0,
    };
    let Some((w, h)) = size else { return said };
    match (((panel.w < panel.h) != (w < h)), said % 2 == 1) {
        (true, false) => 1,
        (false, true) => 0,
        _ => said,
    }
}

fn face(panel: Panel, border: f32, mark: Option<Mark>, metal: u32, quarter: usize, crease: bool) -> Front {
    let side = quarter % 2 == 1;
    let turned = |w: f32, h: f32| if side { (h, w) } else { (w, h) };
    let (w, h) = turned(panel.w, panel.h);
    let (fw, fh) = (w + border * 2.0, h + border * 2.0);
    // A place from the middle, its y up, as shares from the upper left once turned.
    let place = |x: f32, y: f32, mw: f32, mh: f32, (w, h): (f32, f32)| {
        let (x, y) = match quarter {
            0 => (x, y),
            1 => (-y, x),
            2 => (-x, -y),
            _ => (y, -x),
        };
        let (mw, mh) = turned(mw, mh);
        [0.5 + (x - mw / 2.0) / w, 0.5 - (y + mh / 2.0) / h, mw / w, mh / h]
    };
    let mut corners = panel.corners;
    corners.rotate_left(quarter);
    let (mut island, mut lens) = (None, None);
    match mark {
        Some(Mark::Island { x, y, w: mw, h: mh }) => island = Some(place(x, y, mw, mh, (w, h))),
        Some(Mark::Lens(d)) => {
            lens = Some(place((panel.w + border) / 2.0, 0.0, d, d, (fw, fh)));
        }
        None => {}
    }
    Front {
        aspect: fw / fh,
        display: w / h,
        side: border / fw,
        over: border / fh,
        outer: corners.map(|r| (r + border) / fw),
        inner: corners.map(|r| r / fw),
        island,
        lens,
        crease: crease.then_some(!side),
        metal,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn near(a: f32, b: f32) -> bool {
        (a - b).abs() < 0.002
    }

    fn phone(kind: Kind, model: Option<&str>) -> Session {
        let mut s = super::super::tests::session("S1");
        s.kind = Some(kind);
        s.model = model.map(Into::into);
        s
    }

    #[test]
    fn an_iphone_has_its_island_on_top_and_beside_when_it_lies_on_its_side() {
        let mut s = phone(Kind::Ios, Some("iPhone 17 Pro"));
        let up = front(&s, Some((603, 1311)));
        assert!(near(up.display, 603.0 / 1311.0) && up.aspect > up.display);
        let [x, y, w, h] = up.island.unwrap();
        assert!(near(x + w / 2.0, 0.5) && y < 0.02 && w > h, "{:?}", up.island);
        s.turned = Some(Turned::Left);
        let [x, y, _, h] = front(&s, Some((1311, 603))).island.unwrap();
        assert!(x < 0.02 && near(y + h / 2.0, 0.5));
        s.turned = Some(Turned::Right);
        let [x, _, w, _] = front(&s, Some((1311, 603))).island.unwrap();
        assert!(x + w > 0.98);
    }

    #[test]
    fn the_picture_says_how_it_lies_when_the_hub_is_behind() {
        let mut s = phone(Kind::Android, None);
        assert!(front(&s, Some((900, 400))).display > 1.0);
        s.turned = Some(Turned::Left);
        assert!(front(&s, Some((400, 900))).display < 1.0);
        assert!(front(&s, None).display > 1.0);
    }

    #[test]
    fn a_folding_phone_shows_the_display_that_is_lit() {
        let mut s = phone(Kind::Ios, Some("iPhone Duo"));
        let cover = front(&s, Some((699, 1017)));
        assert_eq!(cover.crease, None);
        assert!(cover.outer[0] < cover.outer[1], "the hinge's corners are square");
        assert!(cover.island.unwrap()[0] > 0.8);
        assert_eq!(front(&s, Some((1426, 1004))).crease, Some(true));
        assert_eq!(front(&s, Some((1004, 1426))).crease, Some(false));
        // Before its first picture, how it is folded.
        assert_eq!(front(&s, None).crease, None);
        s.fold = Some("open".into());
        assert_eq!(front(&s, None).crease, Some(true));
        s.model = None;
        assert_eq!(front(&s, Some((1426, 1004))).crease, Some(true));
    }

    #[test]
    fn a_device_nobody_knows_is_taken_for_no_other() {
        for name in [None, Some("iPhone SE (3rd generation)"), Some("iPhone 8"), Some("Some Phone")] {
            let f = front(&phone(Kind::Ios, name), Some((375, 667)));
            assert_eq!((f.island, f.lens, f.metal), (None, None, GRAPHITE), "{name:?}");
        }
        assert!(front(&phone(Kind::Ios, Some("iPhone 14")), None).island.is_none());
        assert!(front(&phone(Kind::Ios, Some("iPhone 14 Pro")), None).island.is_some());
        assert!(front(&phone(Kind::Ios, Some("iPhone 16e")), None).island.is_none());
        assert!(front(&phone(Kind::Ios, Some("iPhone 17")), None).island.is_some());
        let pad = front(&phone(Kind::Ios, Some("iPad Pro 11-inch (M5)")), Some((834, 1210)));
        assert!(pad.lens.unwrap()[0] > 0.9 && pad.island.is_none());
    }
}
