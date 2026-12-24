//! A call through Google as the thing it sends: the mail, the invitation, the changed event or the shared file, on a
//! sheet of its own.

use std::sync::LazyLock;

use link::calls::approvals::google::{
    App, GoogleAsk, Kind, Line, Sheet, TitleAs, Tone, first_of, person, sheet as read,
};
use rune::{Cx, El, Pixels, SurfaceFit, col, el, row, text};

use super::frame::{self, Paper, tint};
use super::say::Say;
use crate::State;
use crate::theme::{self, Weight};

/// Google's own marks, drawn at 72 pixels: 36 points on a sharp screen.
static MARKS: [LazyLock<Option<Pixels>>; 3] = [
    LazyLock::new(|| drawn(include_bytes!("marks/gmail.png"))),
    LazyLock::new(|| drawn(include_bytes!("marks/calendar.png"))),
    LazyLock::new(|| drawn(include_bytes!("marks/drive.png"))),
];

fn drawn(png: &[u8]) -> Option<Pixels> {
    let (w, h, rgba) = rune::image::png_rgba_bytes(png)?;
    Some(Pixels::from_rgba(w, h, rgba))
}

fn mark(app: App, size: f32) -> El {
    let (pixels, name) = match app {
        App::Gmail => (&MARKS[0], "Gmail"),
        App::Calendar => (&MARKS[1], "Google Calendar"),
        App::Drive => (&MARKS[2], "Google Drive"),
    };
    let el = el().size(size, size).role("img").label(name);
    match &**pixels {
        Some(pixels) => el.pixels_fit(pixels, SurfaceFit::Fit),
        None => el,
    }
}

/// Who asks, for what, and the Google account it goes out from.
pub fn head(p: &Paper, ask: &GoogleAsk, cx: &Cx<State>) -> El {
    p.head(cx, |s| {
        s.own(if p.open { "wants to " } else { "asked to " });
        s.own(ask.wants);
        if let Some((how, address)) = &ask.account {
            s.own(" ").own(how).own(" ").name(address);
        }
    })
}

pub fn sheet(p: &Paper, ask: &GoogleAsk) -> El {
    let mail = matches!(ask.kind, Kind::Mail | Kind::Reply);
    let page = read(ask);
    let title = page.title.as_ref().map(|(words, how)| {
        let style = match how {
            TitleAs::Name => frame::title(),
            TitleAs::Quiet => {
                let mut style = frame::title();
                style.weight = theme::md().weight;
                style
            }
            TitleAs::Id => theme::md().mono().medium().lh(24.0),
        };
        let quiet = *how == TitleAs::Quiet;
        let title = p.title(style, |s| p.long(s, "title", words, false));
        if quiet { title.color(p.t.quiet) } else { title }
    });
    let (over, under) = if mail { (None, title) } else { (title, None) };
    let small = mail || page.day.is_some();
    let top = row()
        .w_full()
        .gap(12.0)
        .child(lines(p, "above", &page.above).children(over).grow(1.0))
        .children(small.then(|| mark(ask.app, 20.0)));
    let after_title = under.is_some();
    let rest = (!page.lines.is_empty()).then(|| {
        let lines = lines(p, "lines", &page.lines);
        // They read on from the title over them; a mail's title stands alone.
        if after_title { lines } else { lines.mt(-10.0) }
    });
    let words = ask.text.as_ref().map(|(label, words)| {
        p.line(theme::body(), |s| p.long(s, "text", words, true))
            .role("group")
            .label(label.to_string())
    });
    let content = col()
        .grow(1.0)
        .min_w(0.0)
        .gap(12.0)
        .pt(14.0)
        .px(16.0)
        .pb(16.0)
        .child(top)
        .children(under)
        .children(rest)
        .children(words);
    p.paper()
        .children((!mail).then(|| leaf(p, ask.app, &page)))
        .child(content)
}

/// The sheet's left edge: the event's day as a calendar's leaf, or the file's mark.
fn leaf(p: &Paper, app: App, page: &Sheet) -> El {
    let t = p.t;
    let small = |words: String| text(words).font(theme::sm()).color(t.quiet);
    let leaf = col()
        .w(if p.wide <= 340.0 { 72.0 } else { 88.0 })
        .items_center()
        .px(4.0)
        .py(14.0)
        .fill(tint(t));
    let Some(day) = &page.day else {
        return leaf.child(mark(app, 36.0).mt(2.0));
    };
    let old = page.old_day.as_ref().map(|old| {
        let long = old.len();
        small(old.clone())
            .strikes([(0, long, Some(t.faint))])
            .mb(8.0)
    });
    leaf.children(old)
        .child(small(day.month.clone()))
        .child(text(day.day.clone()).font(frame::figure()).color(t.text))
        .child(small(day.weekday.into()))
}

fn lines(p: &Paper, place: &str, all: &[Line]) -> El {
    let each = all.iter().enumerate().map(|(i, line)| {
        let place = format!("{place}{i}");
        let style = if line.large {
            theme::body()
        } else {
            theme::md()
        };
        p.line(style, |s| {
            if let Some(word) = line.word {
                s.quiet(|s| {
                    s.own(word).own(" ");
                });
            }
            if line.old {
                s.struck(|s| people(p, s, &place, line));
            } else {
                people(p, s, &place, line);
            }
            for (n, piece) in line.pieces.iter().enumerate() {
                let place = format!("{place}.{n}");
                let words = |s: &mut Say| {
                    if piece.own {
                        s.own(&piece.text);
                    } else if piece.who {
                        someone(p, s, &place, &piece.text);
                    } else {
                        exact(p, s, &place, &piece.text);
                    }
                };
                match piece.tone {
                    None => words(s),
                    Some(Tone::Quiet) => {
                        s.quiet(words);
                    }
                    Some(Tone::Strong | Tone::New) => {
                        s.medium(words);
                    }
                    Some(Tone::Old) => {
                        s.struck(words);
                    }
                }
            }
        })
    });
    col().min_w(0.0).gap(2.0).children(each)
}

/// One field, its start alone while it is long.
fn exact(p: &Paper, s: &mut Say, place: &str, text: &str) {
    s.apart(|s| p.long(s, place, text, false));
}

/// Someone, by name with the address beside it, or by the address alone.
fn someone(p: &Paper, s: &mut Say, place: &str, text: &str) {
    let (name, address) = person(text);
    let Some(name) = name else {
        return exact(p, s, place, address);
    };
    exact(p, s, &format!("{place}n"), name);
    s.own(" ").quiet(|s| exact(p, s, place, address));
}

/// Everyone in a list, its start alone while it is long.
fn people(p: &Paper, s: &mut Say, place: &str, line: &Line) {
    let all = p.whole(place);
    let first = first_of(line.people.len());
    let shown = if all { line.people.len() } else { first };
    for (i, who) in line.people[..shown].iter().enumerate() {
        s.own(if i == 0 { "" } else { ", " });
        let place = format!("{place}/{i}");
        let strong = line.strong.as_ref().is_none_or(|only| only.contains(who));
        if strong && !line.old {
            s.medium(|s| someone(p, s, &place, who));
        } else {
            someone(p, s, &place, who);
        }
    }
    if first < line.people.len() {
        let more = format!("and {} more", line.people.len() - first);
        s.own(" ")
            .link(p.place(place), if all { "Show less" } else { &more });
    }
}
