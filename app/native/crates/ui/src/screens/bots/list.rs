//! Every bot: one opens its own pages, an archived one comes back.

use link::calls::bots::{Bot, Read};
use link::model::BotId;
use rune::{Cx, El, TextEdit, Tx};

use super::super::settings::parts::{
    Leaf, card, empty, entry, leaf, list, live, note, plain_card,
};
use super::super::settings::{self, Page};
use super::super::{Place, go};
use super::bits::search;
use super::{fleet, kept};
use crate::State as App;
use crate::face::{self, Look};
use crate::icons;
use crate::kit::{self, Kind};

const FIND: &str = "bots.search";

pub struct State {
    typed: TextEdit,
}

impl Default for State {
    fn default() -> Self {
        State { typed: TextEdit::new("") }
    }
}

fn key(id: &BotId) -> String {
    format!("bot.{id}")
}

/// Settings came to another page: back from a bot, its row is in sight again.
pub(super) fn came(s: &mut App, before: Option<(Page, Option<BotId>)>, tx: &mut Tx) {
    let here = s.screens.bots.on.as_ref().is_some_and(|(page, _)| *page == Page::Bots);
    if let (true, Some((_, Some(bot)))) = (here, before) {
        tx.scroll_into_view(key(&bot));
    }
}

/// By its title or a repository's name.
fn matches(bot: &Bot, typed: &str) -> bool {
    let has = |words: &str| words.to_lowercase().contains(typed);
    has(&bot.title) || bot.repos.iter().any(|r| has(&r.name))
}

fn repos(bot: &Bot) -> String {
    let names: Vec<&str> = bot.repos.iter().map(|r| r.name.as_str()).collect();
    names.join(" · ")
}

fn found(s: &App) -> (Vec<&Bot>, Vec<&Bot>) {
    let typed = s.screens.bots.list.typed.text.trim().to_lowercase();
    let all = fleet(s).map(|f| f.bots.as_slice()).unwrap_or_default();
    let mut all: Vec<&Bot> = all.iter().filter(|b| matches(b, &typed)).collect();
    all.sort_by_cached_key(|b| b.title.to_lowercase());
    all.into_iter().partition(|b| b.archived.is_none())
}

fn open(s: &mut App, id: BotId) {
    settings::open_bot(s, id, Page::Bot);
}

/// A bot's face, in its picture or its own look.
pub(super) fn portrait(s: &App, cx: &Cx<App>, bot: &Bot, size: f32) -> El {
    let id = bot.id();
    let picture = s.bots.iter().find(|b| b.id == id);
    let own = s.screens.chat.pictures.portrait(picture.and_then(|b| b.picture.as_ref()), size);
    own.unwrap_or_else(|| {
        let word = |it: &Option<String>| it.clone().unwrap_or_default();
        let look = Look::new(&id.to_string(), &word(&bot.color), &word(&bot.shape));
        let mood = picture.map(crate::shell::mood).unwrap_or_default();
        face::bot(cx, &look, mood, size)
    })
    .a11y_hidden()
}

fn new_bot(cx: &Cx<App>, enabled: bool) -> El {
    kit::button(cx, "bots.new", "New bot", Kind::Primary, |s: &mut App, tx: &mut Tx| {
        settings::close(s);
        go(s, Place::NewBot, tx);
    })
    .disabled(!enabled)
    .build()
}

pub(super) fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    let out = leaf();
    let out = if settings::admin(s) {
        let press = |s: &mut App| settings::show(s, Page::BotDefaults);
        let defaults = kit::button(cx, "bots.defaults", "Bot defaults", Kind::Secondary, press);
        out.aside(defaults.icon(&icons::SLIDERS_HORIZONTAL))
    } else {
        out
    };
    let Some(all) = fleet(s) else {
        let rows = kept(s, &Read::Fleet).view(s, cx, "the bots", super::again, |_| Vec::new());
        return out.child(card(cx, "All bots").children(rows));
    };
    if all.bots.is_empty() {
        let first = empty(cx, "No bots yet", new_bot(cx, live(s)));
        return out.child(plain_card(cx).child(first));
    }
    // What is known stands under why there is nothing newer.
    let lost = kept(s, &Read::Fleet).view(s, cx, "the bots", super::again, |_| Vec::new());
    let (active, archived) = found(s);
    let typed = &s.screens.bots.list.typed;
    let field = search(cx, FIND, "Search bots", typed, |s| &mut s.screens.bots.list.typed, |s, _| {
        let (active, archived) = found(s);
        if let Some(id) = active.first().or(archived.first()).map(|b| b.id()) {
            open(s, id);
        }
    });
    let searching = !typed.text.trim().is_empty();
    let count = super::words::count(active.len() as u64, "bot");
    let row = |bot: &&Bot| {
        let id = bot.id();
        let about = std::iter::once(bot.title.clone()).chain(bot.repos.iter().map(|r| r.name.clone()));
        let hint: Vec<String> = about.collect();
        entry(cx, key(&id), &bot.title)
            .picture(portrait(s, cx, bot, 28.0))
            .hint(hint.join(" · "))
            .opens(move |s: &mut App| open(s, id.clone()))
            .into()
    };
    let mut main = card(cx, "All bots")
        .aside(rune::text(count).font(crate::theme::sm()).color(crate::theme::of(cx).quiet).role("status"))
        .children(lost)
        .child(rune::col().w_full().pb(8.0).child(field));
    main = match (active.is_empty(), archived.is_empty(), searching) {
        (false, ..) => main.child(list("All bots", active.iter().map(row))),
        (_, true, true) => main.child(note(cx, "No bots found.")),
        (_, _, true) => main,
        _ => main.child(empty(cx, "Every bot is archived", new_bot(cx, live(s)))),
    };
    let out = out.child(main);
    if archived.is_empty() {
        return out;
    }
    let away = archived.iter().map(|bot| {
        let id = bot.id();
        let it = entry(cx, key(&id), &bot.title).picture(portrait(s, cx, bot, 24.0));
        let it = if bot.repos.is_empty() { it } else { it.hint(repos(bot)) };
        let (back, here) = (super::general::back(s, cx, bot, format!("back.{id}")), id.clone());
        it.control(back).opens(move |s: &mut App| open(s, here.clone())).into()
    });
    out.child(card(cx, "Archived").child(list("Archived", away)))
}

