//! The computer a bot's agents start on: the saved copy of it, and building that anew.

use link::calls::bots::{Act, Bot, Image, ImageState, Read};
use link::model::BotId;
use rune::{Cx, El, Tx, el, text};

use super::super::settings::parts::{
    Card, Tone, card, live, setting, words_button,
};
use super::repos::own;
use super::words::{ago, provider, size};
use super::{act, computer_of, doing, failed, kept};
use crate::State as App;
use crate::kit::{self, Kind};
use crate::theme::{self, radius};

#[derive(Default)]
pub struct State {
    /// Whose log is out: a repository's, or the bot's own.
    log: Option<Option<String>>,
    /// What Rebuild answered, and the copy it answered over: it counts until the workspace says something newer.
    built: Vec<(Option<String>, Option<Image>, Image)>,
}

fn mine(s: &mut App) -> &mut State {
    &mut s.screens.bots.general.computer
}

/// The other repositories have a computer each, read by name; their folder's own bot has the first.
pub(super) fn others(bot: &Bot) -> impl Iterator<Item = &str> {
    let id = bot.id();
    bot.repos.iter().filter(move |r| !own(r, &id)).map(|r| r.name.as_str())
}

pub(super) fn did(s: &mut App, bot: &BotId, repo: Option<String>, image: Image) {
    let over = computer_of(s, bot, repo.as_deref()).and_then(|it| it.image.clone());
    let state = mine(s);
    state.built.retain(|(of, ..)| *of != repo);
    state.built.push((repo, over, image));
}

/// "Built 3h ago · 4.2 GB", and how it stands.
fn line(image: &Image, now: i64) -> (String, Tone) {
    let last = image.built.map(|at| format!(" · last built {}", ago(at.0, now))).unwrap_or_default();
    match image.state {
        ImageState::Building => (format!("Building…{last}"), Tone::Quiet),
        ImageState::Failed => {
            let at = image.failed.map(|at| format!(" {}", ago(at.0, now))).unwrap_or_default();
            (format!("Failed{at}{last}"), Tone::Danger)
        }
        ImageState::Ready => {
            let at = image.built.map(|at| format!(" {}", ago(at.0, now))).unwrap_or_default();
            let bytes = image.bytes.map(|n| format!(" · {}", size(n))).unwrap_or_default();
            (format!("Built{at}{bytes}"), Tone::Quiet)
        }
        _ => ("Not built yet".into(), Tone::Quiet),
    }
}

/// A card for each: the bot's own first.
pub(super) fn cards(s: &App, cx: &Cx<App>, bot: &Bot) -> Vec<El> {
    let id = bot.id();
    let name = bot.repos.iter().find(|r| own(r, &id)).map(|r| r.name.as_str());
    let more: Vec<&str> = others(bot).collect();
    let mut out = Vec::new();
    if name.is_some() || more.is_empty() {
        let title = match more.is_empty() {
            true => "Computer".to_string(),
            false => format!("Computer: {}", name.unwrap_or(&bot.title)),
        };
        out.push(one(s, cx, &id, None, title));
    }
    out.extend(more.into_iter().map(|repo| one(s, cx, &id, Some(repo), format!("Computer: {repo}"))));
    // The search finds the first of them.
    let first = out.remove(0).reveal("projects.computer");
    std::iter::once(first).chain(out).map(El::from).collect()
}

fn one(s: &App, cx: &Cx<App>, bot: &BotId, repo: Option<&str>, title: String) -> Card {
    let out = card(cx, title).hint("Ask the lead in chat to change what runs on a fresh computer.");
    let read = Read::Computer(bot.clone(), repo.map(Into::into));
    let what = repo.map_or("its computer".to_string(), |repo| format!("the computer of {repo}"));
    let out = out.children(kept(s, &read).view(s, cx, &what, super::again, |_| Vec::new()));
    let Some(it) = computer_of(s, bot, repo) else { return out };
    let commands = it.setup.commands.len();
    let state = &s.screens.bots.general.computer;
    let answered = state.built.iter().find(|(of, over, _)| of.as_deref() == repo && *over == it.image);
    let image = answered.map(|(.., image)| image).or(it.image.as_ref());
    let shown = image.filter(|i| i.state != ImageState::None || (commands > 0 && i.place.is_some()));
    let Some(image) = shown else {
        let words = match commands {
            0 => "Nothing is set up on a fresh computer yet.",
            _ => "Its machine keeps no copy of a set-up computer: every agent runs setup.",
        };
        return out.child(setting(cx, "Computer image").line(words));
    };
    let key = |what: &str| format!("computer.{}.{what}", repo.unwrap_or("own"));
    let mut hint = "Agents start from this saved copy of a set-up computer instead of running setup each time. It rebuilds \
                    in the background when the setup changes; until it's ready, agents start on a fresh computer and run setup."
        .to_string();
    if let Some(place) = image.place.as_deref().filter(|p| provider(p) != *p) {
        hint += &format!(" Kept as saved on {}.", provider(place));
    }
    let (words, tone) = line(image, crate::now());
    let mut row = setting(cx, "Computer image").hint(hint);
    row = match tone {
        Tone::Danger => row.below(text(words).font(theme::sm()).color(theme::of(cx).danger).role("status")),
        _ => row.line(words),
    };
    let log = image.log.as_deref().filter(|log| image.state == ImageState::Failed && !log.is_empty());
    let out_now = state.log.as_ref().is_some_and(|of| of.as_deref() == repo);
    if log.is_some() {
        let of = repo.map(String::from);
        let (scroll, words) = (key("log"), if out_now { "Hide log" } else { "Log" });
        let press = move |s: &mut App, tx: &mut Tx| {
            let log = &mut mine(s).log;
            *log = if out_now { None } else { Some(of.clone()) };
            // It opens at its end, where the build failed.
            if !out_now {
                tx.scroll_to_bottom_instant(scroll.clone());
            }
        };
        row = row.control(words_button(cx, key("show"), words, Tone::Quiet, true, press));
    }
    if image.state != ImageState::Building && commands > 0 {
        let busy = doing(s, bot, |act| match act {
            Act::Rebuild(_, of) => (of.as_deref() == repo).then_some(()),
            _ => None,
        });
        let busy = busy.is_some();
        let (of, which) = (bot.clone(), repo.map(String::from));
        let press = move |s: &mut App| act(s, Act::Rebuild(of.clone(), which.clone()));
        let words = if busy { "Starting…" } else { "Rebuild" };
        row = row.control(kit::button(cx, key("build"), words, Kind::Secondary, press).busy(busy).disabled(!live(s)));
    }
    if let (Some(log), true) = (log, out_now) {
        row = row.below(page_of(cx, key("log"), log));
    }
    if let Some(why) = failed(s, cx, |act| matches!(act, Act::Rebuild(_, of) if of.as_deref() == repo)) {
        row = row.below(why);
    }
    out.child(row)
}

fn page_of(cx: &Cx<App>, key: String, log: &str) -> El {
    let t = theme::of(cx);
    let words = text(log.to_string()).font(theme::xs().mono()).color(t.text).wrap().selectable(true);
    el().key(key)
        .w_full()
        .max_h(320.0)
        .radius(radius::MD)
        .fill(t.settings_fill)
        .scroll(rune::ScrollSpec::default())
        .role("group")
        .label("Image build log")
        .child(el().w_full().padding(12.0).child(words))
}

#[cfg(test)]
mod tests {
    use super::*;
    use link::wire::Time;

    #[test]
    fn a_copy_says_how_it_stands() {
        const HOUR: i64 = 3_600_000;
        let image = |state| Image {
            state,
            place: None,
            built: Some(Time(HOUR)),
            started: None,
            failed: Some(Time(2 * HOUR)),
            bytes: Some(4_509_715_661),
            log: None,
        };
        let said = |state| line(&image(state), 4 * HOUR).0;
        assert_eq!(said(ImageState::Ready), "Built 3h ago · 4.2 GB");
        assert_eq!(said(ImageState::Building), "Building… · last built 3h ago");
        assert_eq!(said(ImageState::Failed), "Failed 2h ago · last built 3h ago");
        assert_eq!(said(ImageState::None), "Not built yet");
    }
}
