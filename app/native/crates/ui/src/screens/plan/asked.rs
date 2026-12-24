//! What the lead asked of other bots' leads, a group of the Plan tab: one row an ask, opening in place to the whole
//! message and the orders that came of it.

use link::calls::plan::asked::{Stand, stand, summary};
use link::calls::plan::{AskOrder, Asked, OrderState};
use rune::{Color, El, Tx, col, el, text};

use super::held;
use super::parts::{self, Look};
use crate::State as App;
use crate::kit::{Selects, dot};
use crate::screens::{Place, go};
use crate::theme::{self, Theme, Weight, radius};

fn tone(t: &Theme, stand: Stand) -> Color {
    match stand {
        Stand::Waiting => t.faint,
        Stand::Working => t.text,
        Stand::Merged | Stand::Done => t.success,
        Stand::Stopped => t.quiet,
    }
}

pub fn row(s: &App, look: &Look, key: &str, at: usize, handle: &str, folded: bool) -> El {
    let Some(this) = held(s).map(|h| &h.todo) else {
        return el();
    };
    let Some(ask) = this.asks.got.as_ref().and_then(|a| a.asks.get(at)) else {
        return el();
    };
    let open = this.opened.contains(handle);
    let mut out = col().child(line(s, look, key, ask, folded, open));
    if open {
        out = out.child(detail(s, look, key, ask, folded));
    }
    out
}

fn line(s: &App, look: &Look, key: &str, ask: &Asked, folded: bool, open: bool) -> El {
    let t = look.t;
    let stands = stand(&ask.orders);
    let over = matches!(stands, Stand::Merged | Stand::Done | Stand::Stopped);
    let style = if over { theme::md() } else { theme::md().medium() };
    let ink = if over { t.quiet } else { t.text };
    let words = super::plain(s, &summary(&ask.text));
    let chip = rune::row()
        .h(20.0)
        .items_center()
        .gap(6.0)
        .help(stands.hint())
        .child(dot(tone(t, stands), 6.0))
        .child(text(stands.word()).font(theme::xs()).color(t.quiet));
    let quiet = |words: String| text(words).font(theme::xs()).color(t.quiet);
    let mut meta = rune::row()
        .gap(8.0)
        .min_w(0.0)
        .child(quiet(ask.title.clone()).truncate().min_w(0.0).shrink())
        .child(quiet("·".into()).a11y_hidden())
        .child(quiet(look.short(ask.at.0)).help(look.whole(ask.at.0)));
    if folded {
        meta = meta
            .child(quiet("·".into()).a11y_hidden())
            .child(quiet("Folded into an earlier ask".into()).truncate().min_w(0.0));
    }
    let handle = ask.handle.clone();
    parts::seat(look, key)
        .label(format!("{words}, {}", stands.word()))
        .expanded(open)
        .items_start()
        .gap(12.0)
        .padding(8.0)
        .radius(radius::ROW)
        .hover(t.hover)
        .on_press(move |s: &mut App, _: &mut Tx| {
            let Some(bot) = s.open.clone() else {
                return;
            };
            s.screens.plan.change(&bot, |h| {
                let opened = &mut h.todo.opened;
                if !opened.remove(&handle) {
                    opened.insert(handle.clone());
                }
            });
        })
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(2.0)
                .child(
                    text(words)
                        .font(style)
                        .color(ink)
                        .max_lines(if open { 1 } else { 2 })
                        .wrap_anywhere()
                        .min_w(0.0),
                )
                .child(meta),
        )
        .child(chip)
}

/// Where it went and what came of it, then the lead's message in full.
fn detail(s: &App, look: &Look, key: &str, ask: &Asked, folded: bool) -> El {
    let t = look.t;
    let quiet = |words: String| text(words).font(theme::xs()).color(t.quiet);
    let to = ask.to.clone();
    let chat = parts::link(look, format!("{key}/to"), &*ask.title, t.text, move |s, _| {
        s.open_chat(to.clone(), None);
    });
    let chat = chat.help(format!("Open {}’s chat", ask.title));
    let whole = quiet(format!("· {}", look.whole(ask.at.0)));
    let orders = match (folded, ask.orders.len()) {
        (true, _) => "Folded into",
        (_, 2..) => "Orders",
        _ => "Order",
    };
    let many = ask.orders.len() > 1;
    let mut all = col().gap(4.0).min_w(0.0);
    for (i, order) in ask.orders.iter().enumerate() {
        all = all.child(came(s, look, format!("{key}/order.{i}"), ask, order, many));
    }
    if ask.orders.is_empty() {
        let none = "None yet: its lead hasn’t opened one, or answered in its chat";
        all = all.child(quiet(none.into()).wrap());
    }
    // As wide as the widest of its words, so that what they name stands in one line.
    let names = if folded { 79.0 } else { 46.0 };
    let fact = |name: &str, what: El| {
        rune::row()
            .items_start()
            .child(rune::row().w(names).child(quiet(name.into())))
            .child(what.grow(1.0).min_w(0.0))
    };
    let bot = s.open.clone().unwrap_or_default();
    col()
        .gap(12.0)
        .pt(4.0)
        .px(8.0)
        .pb(12.0)
        .child(
            col()
                .gap(4.0)
                .child(fact("To", rune::row().gap(4.0).child(chat).child(whole)))
                .child(fact(orders, all)),
        )
        .child(
            parts::said(s, &bot, ask.text.trim(), theme::sm(), t.text)
                .wrap_anywhere()
                .selects(t),
        )
}

/// An order that came of it: its title, opening it, and how it stands.
fn came(s: &App, look: &Look, key: String, ask: &Asked, order: &AskOrder, many: bool) -> El {
    let t = look.t;
    let place = Place::Order(ask.to.clone(), order.id.clone());
    let title = parts::link(look, key, &*order.title, t.text, move |s, tx| {
        go(s, place.clone(), tx);
    });
    let word = many.then(|| {
        text(Stand::of(order).word())
            .font(theme::xs())
            .color(t.quiet)
    });
    let line = rune::row().gap(8.0).min_w(0.0).child(title).children(word);
    let head = order.headline.as_ref();
    let head = head.filter(|_| order.state == OrderState::Open).map(|h| {
        text(super::plain(s, h))
            .font(theme::xs())
            .color(t.quiet)
            .wrap()
    });
    col().min_w(0.0).child(line).children(head)
}
