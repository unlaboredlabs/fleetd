//! The workspace's own guide for a Mac that agents use, a part at a time.

use link::calls::machines::{Stretch, Value};
use rune::{Cx, El, Tx, col, row, text};

use super::{COPIED_MS, State};
use crate::State as App;
use crate::icons;
use crate::kit::{self, Kind, Selects};
use crate::theme::{self, Weight};

/// The parts for a Mac; none where the workspace has no such guide, or it wasn't read yet.
pub(super) fn parts(mine: &State) -> &[Stretch] {
    mine.setup.iter().find(|step| step.id == "mac").map_or(&[], |step| &step.parts)
}

/// One part under its number: what to do, where, and what to run.
pub(super) fn part(s: &App, cx: &Cx<App>, n: usize, it: &Stretch) -> El {
    let t = theme::of(cx);
    let strong = theme::sm().strong();
    let number = text(n.to_string()).font(strong).color(t.faint).shrink_by(0.0);
    let title = text(it.title.clone()).font(strong).color(t.text).role("heading").wrap().min_w(0.0).shrink();
    let optional = it.optional.then(|| text("Optional").font(theme::xs()).color(t.faint).shrink_by(0.0));
    let head = row().w_full().gap(8.0).child(number).child(title).children(optional);
    let note = it.note.as_ref().map(|note| text(note.clone()).font(theme::sm()).color(t.quiet).wrap());
    let links = it.links.iter().map(|link| {
        let to = link.url.clone();
        let open = move |_: &mut App, tx: &mut Tx| {
            let _ = tx.open_url(&to);
        };
        kit::button(cx, format!("guide.link.{}", link.url), &*link.label, Kind::Secondary, open).build()
    });
    let links = (!it.links.is_empty()).then(|| row().flex_wrap().gap(8.0).children(links));
    let values = it.values.iter().enumerate().map(|(ix, v)| value(s, cx, format!("guide.{n}.{ix}"), v));
    let body = col().w_full().items_start().gap(8.0).pl(16.0).children(note).children(links).children(values);
    col().w_full().gap(6.0).py(8.0).role("group").child(head).child(body)
}

fn value(s: &App, cx: &Cx<App>, key: String, it: &Value) -> El {
    let t = theme::of(cx);
    let label = text(it.label.clone()).font(theme::sm()).color(t.quiet).wrap();
    let shown = if it.plain {
        text(it.value.clone()).font(theme::sm()).color(t.text).wrap()
    } else {
        let words = text(it.value.clone()).font(theme::xs().mono().lh(18.0)).color(t.text).wrap_anywhere().selects(t);
        let words = words.grow(1.0).min_w(0.0);
        let copy = (!it.filled).then(|| copy_icon(s, cx, key, &it.label, &it.value));
        row().w_full().items_start().gap(8.0).child(words).children(copy)
    };
    let note = it.note.as_ref().map(|note| text(note.clone()).font(theme::xs()).color(t.faint).wrap());
    col().w_full().gap(2.0).child(label).child(shown).children(note)
}

/// Copy as an icon, which is a tick for a moment.
fn copy_icon(s: &App, cx: &Cx<App>, key: String, label: &str, words: &str) -> El {
    let until = match &s.screens.machines.copied {
        Some((at, when)) if *at == key => when + COPIED_MS,
        _ => 0,
    };
    let copied = cx.unix_ms() < until;
    if copied {
        cx.wake_at_unix(until);
    }
    let (glyph, label) = match copied {
        true => (&icons::CHECK, "Copied".into()),
        false => (&icons::COPY, format!("Copy {label}")),
    };
    let (words, at) = (words.to_string(), key.clone());
    let press = move |s: &mut App, tx: &mut Tx| {
        tx.copy(&words);
        s.screens.machines.copied = Some((at.clone(), crate::now()));
    };
    kit::icon_button(cx, key, glyph, label, 24.0, press).shrink_by(0.0)
}
