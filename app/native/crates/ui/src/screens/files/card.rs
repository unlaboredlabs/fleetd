//! A file in a message, as a card: its kind, name and size, with Open and Save. While it is on its way the card says
//! how much of it is here, over a thin bar along its foot, and Cancel stops it.

use link::calls::files::{Ask, Sent, To};
use link::model::{BotId, Block, File, Message};
use link::wire::Time;
use rune::{El, Tx, col, el, row, text};

use super::{Way, open_file, say, shows, take};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{Button, Kind, Menu};
use crate::screens::panel::Tab;
use crate::screens::part::Place;
use crate::theme::{self, QUICK, Theme, radius};

fn sent(f: &File) -> Sent {
    Sent {
        id: f.attachment.clone(),
        name: f.name.clone(),
        mime: f.mime.clone(),
        bytes: f.bytes,
        at: Time(0),
    }
}

/// What the window shows opens beside the chat, everything else in this computer's app for it.
pub(super) fn open(s: &mut App, bot: &BotId, file: &Sent, tx: &mut Tx) {
    let tab = Place::Tab(bot.clone(), Tab::Artifacts);
    if !shows(file) || !(s.screens.files.on || crate::screens::has(&tab)) {
        return take(s, bot, file, To::Open);
    }
    if !s.screens.files.on {
        crate::screens::go(s, tab, tx);
    }
    open_file(s, bot, file);
}

pub(crate) fn open_sent(s: &mut App, bot: &BotId, file: &File, tx: &mut Tx) {
    open(s, bot, &sent(file), tx);
}

/// How far the files of a message are, for the chat's memo of its row; 0 while none is on its way.
pub(crate) fn moves(s: &App, m: &Message) -> u64 {
    let ways = &s.screens.files.ways;
    if ways.is_empty() {
        return 0;
    }
    let blocks = m.parts.iter().filter_map(|p| match &p.block {
        Some(Block::File { file, .. }) => Some(file),
        _ => None,
    });
    let on = m.files.iter().chain(blocks).filter_map(|f| ways.get(&f.attachment));
    on.fold(0, |n: u64, w| n.wrapping_mul(31).wrapping_add(w.done + 1).wrapping_add(w.total))
}

/// A caption that only says the file's name again isn't one.
pub(crate) fn own_caption<'a>(caption: &'a str, name: &str) -> Option<&'a str> {
    let said = caption.trim();
    let bare = said.strip_prefix('`').and_then(|s| s.strip_suffix('`')).unwrap_or(said);
    let same = bare.to_lowercase() == name.trim().to_lowercase();
    (!bare.is_empty() && !same).then_some(said)
}

fn words(f: &File, way: Option<Way>) -> String {
    match way {
        Some(w) if w.total > 0 => say::part(w.done, w.total),
        Some(w) if w.opens => "Opening…".into(),
        _ if f.bytes == 0 => say::kind(&f.name, &f.mime).into(),
        _ => format!("{} · {}", say::kind(&f.name, &f.mime), say::size(f.bytes)),
    }
}

fn track(t: &'static Theme, name: &str, way: Way, still: bool) -> El {
    let share = (way.done as f32 / way.total as f32).clamp(0.0, 1.0);
    let bar = el()
        .w_frac(share)
        .h(2.0)
        .fill(t.accent_fill);
    let verb = if way.opens { "Opening" } else { "Saving" };
    row()
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .items_end()
        .clip_rounded(radius::CARD - 1.0)
        .inert()
        .role("progressbar")
        .label(format!("{verb} {name}"))
        .range_value(f64::from((share * 100.0).round()), 0.0, 100.0)
        .child(if still { bar.frame_motion(rune::Anim::INSTANT) } else { bar.frame_motion(QUICK) })
}

/// `id` tells one message's cards from another's. One with no attachment yet only shows.
pub(crate) fn card(s: &App, t: &'static Theme, f: &File, id: &str, still: bool) -> El {
    let way = s.screens.files.way(&f.attachment);
    let bot = s.open.clone().filter(|_| !f.attachment.is_empty());
    let glyph = say::glyph(&f.mime);
    let tint = say::tint(t, &f.mime);
    let says = words(f, way);
    let key = format!("{id}.{}", f.attachment);
    let words = col()
        .grow(1.0)
        .min_w(0.0)
        .gap(1.0)
        .child(text(f.name.clone()).font(theme::sm().mono()).color(t.text).truncate())
        .child(text(says.clone()).font(theme::xs().features("'tnum' 1")).color(t.quiet).truncate());
    let tile = row()
        .center()
        .size(40.0, 40.0)
        .radius(radius::MD)
        .fill(tint.alpha(0.14))
        .child(icon(glyph, 20.0, tint));
    let card = row()
        .key(format!("file.{key}"))
        .w(340.0)
        .max_w_full()
        .padding(8.0)
        .gap(12.0)
        .items_center()
        .radius(radius::CARD)
        .border(1.0, t.hairline)
        .fill(t.raised)
        .role("group")
        .label(format!("{}, {says}", f.name))
        .child(tile)
        .child(words);
    let Some(bot) = bot else { return card };
    let file = sent(f);
    let acts = row().gap(4.0).items_center();
    if let Some(way) = way {
        let id = file.id;
        let stop = move |s: &mut App, _: &mut Tx| s.send(Ask::Cancel(id.clone()).into());
        let stop = Button::new(t, still, format!("cancel.{key}"), "Cancel", Kind::Ghost, stop);
        let track = (way.total > 0).then(|| track(t, &f.name, way, still));
        return card.child(acts.child(stop.build())).children(track);
    }
    let (b, f) = (bot.clone(), file.clone());
    let press = move |s: &mut App, tx: &mut Tx| open(s, &b, &f, tx);
    let (b, f) = (bot.clone(), file.clone());
    let save = move |_: &mut App, tx: &mut Tx| super::save_as(&b, &f, tx);
    let (b, f) = (bot, file);
    let twice = press.clone();
    let save = row()
        .key(format!("save.{key}"))
        .center()
        .size(28.0, 28.0)
        .radius(radius::SM)
        .hover(t.hover)
        .hover_motion(QUICK, QUICK)
        .role("button")
        .label(format!("Save {}", f.name))
        .help("Save…")
        .focusable(true)
        .on_press(save)
        .child(icon(&icons::DOWNLOAD, 14.0, t.text));
    card.on_double_press(twice)
        .on_secondary_press(move |s: &mut App, at: rune::PointerPress, _: &mut Tx| {
            let (b, f) = (b.clone(), f.clone());
            s.menu = Some(Menu::at(at, "File", move |_| super::file_menu(&b, &f)));
        })
        .child(
            acts.child(Button::new(t, still, format!("open.{key}"), "Open", Kind::Secondary, press).build())
                .child(save),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_caption_says_more_than_the_name() {
        assert_eq!(own_caption(" `Stock.csv` ", "stock.csv"), None);
        assert_eq!(own_caption("  ", "stock.csv"), None);
        assert_eq!(own_caption("Stock, by city", "stock.csv"), Some("Stock, by city"));
    }

    #[test]
    fn it_says_how_far_it_is() {
        let f = File {
            name: "plan.pdf".into(),
            mime: "application/pdf".into(),
            bytes: 21_286_093,
            ..File::default()
        };
        let way = |done, total, opens| Some(Way { done, total, opens });
        assert_eq!(words(&f, None), "PDF · 20.3 MB");
        assert_eq!(words(&f, way(0, 0, true)), "Opening…");
        assert_eq!(words(&f, way(0, 0, false)), "PDF · 20.3 MB");
        assert_eq!(words(&f, way(4_299_162, 21_286_093, false)), "4.1 of 20.3 MB");
    }
}
