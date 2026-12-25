//! The repositories a bot works in: what each is, one more, one less.

use link::calls::bots::{Act, Bot, NewRepo, Repo, RepoAdded, There};
use link::model::BotId;
use rune::{Cx, El, TextEdit, Tx};

use super::super::settings::parts::{
    Card, Leaf, Tone, add_button, card, entry, leaf, list, live, notice, plain_card, said, setting, words_button,
};
use super::words::{self, hosted, hosts, tilde};
use super::{act, doing, record, settings_of};
use crate::State as App;
use crate::icons;
use crate::kit::{self, Dialog, Kind, Selects, Toast};
use crate::theme;

/// The most letters of a repository's own name.
const MOST: usize = 32;

#[derive(Default)]
pub struct State {
    /// Which one is open, by its name.
    open: Option<String>,
    /// Which one is about to go.
    going: Option<String>,
    adding: Option<Adding>,
    from: TextEdit,
    name: TextEdit,
}

#[derive(Default)]
struct Adding {
    /// The folder that holds it already: use it, or make a copy?
    there: Option<String>,
}

fn mine(s: &mut App) -> &mut State {
    &mut s.screens.bots.general.repos
}

fn state(s: &App) -> &State {
    &s.screens.bots.general.repos
}

/// Whether the repository is the bot's own folder.
pub(super) fn own(repo: &Repo, bot: &BotId) -> bool {
    repo.checkout == *bot
}

/// Any but the folder the bot is; on fleetd's computers that one too, which was only cloned there.
fn may_go(repo: &Repo, bot: &BotId) -> bool {
    !own(repo, bot) || hosted(bot)
}

fn shown(repo: &Repo) -> &str {
    repo.key.as_deref().map_or(&repo.name, words::repo)
}

/// Where its files are.
fn folder(s: &App, repo: &Repo) -> String {
    let of = || record(s, &repo.checkout).filter(|b| b.id() == repo.checkout).map(|b| b.root.clone());
    repo.path.clone().or_else(of).unwrap_or_else(|| repo.checkout.project.clone())
}

fn row_key(repo: &Repo) -> String {
    format!("repo.{}", repo.name)
}

pub(super) fn code(s: &App, cx: &Cx<App>, bot: &Bot) -> Card {
    let id = bot.id();
    let root = settings_of(s, &id).map_or(&bot.root, |it| &it.root);
    let out = card(cx, "Code").reveal("projects.repos").hint(format!("In {}", tilde(root)));
    let out = out.aside(add_button(cx, "repo.add", "Add a repo", live(s), |s: &mut App| {
        let mine = mine(s);
        (mine.from, mine.name) = Default::default();
        mine.adding = Some(Adding::default());
    }));
    if bot.repos.is_empty() {
        return out.child(setting(cx, "Repos").line(format!("No repo, a plain folder: {}", tilde(root))));
    }
    out.child(list(
        "Repos",
        bot.repos.iter().map(|repo| {
            let name = repo.name.clone();
            let it = entry(cx, row_key(repo), shown(repo)).icon(&icons::GIT_BRANCH);
            let it = match &repo.base {
                Some(base) => it.meta(base),
                None => it,
            };
            it.opens(move |s: &mut App| mine(s).open = Some(name.clone())).into()
        }),
    ))
}

/// One that was opened, in the page's place.
pub(super) fn opened(s: &App, cx: &Cx<App>, bot: &Bot) -> Option<Leaf> {
    let name = state(s).open.as_ref()?;
    let repo = bot.repos.iter().find(|r| r.name == *name)?;
    let t = theme::of(cx);
    let fact = |title: &str, value: Option<&str>, none: &str| {
        let words = rune::text(value.unwrap_or(none).to_string()).wrap();
        let words = match value {
            Some(_) => words.font(theme::xs().mono()).color(t.text).selects(t),
            None => words.font(theme::md()).color(t.quiet),
        };
        setting(cx, title).control(words)
    };
    let from = folder(s, repo);
    let out = leaf().title(shown(repo)).back("General", row_key(repo), |s: &mut App, _: &mut Tx| {
        mine(s).open = None;
    });
    let facts = plain_card(cx)
        .child(fact("Pushes to", repo.key.as_deref().map(words::repo), "None"))
        .child(fact("Base branch", repo.base.as_deref(), "Not known yet"))
        .child(setting(cx, "Folder").below(rune::text(from).font(theme::xs().mono()).color(t.text).wrap().selects(t)));
    if !may_go(repo, &bot.id()) {
        return Some(out.child(facts));
    }
    let name = repo.name.clone();
    let go = words_button(cx, "repo.remove", "Remove…", Tone::Danger, live(s), move |s: &mut App| {
        mine(s).going = Some(name.clone());
    });
    let words = if own(repo, &bot.id()) { "Its agents stop, and the bot runs with no repo." } else { "Its agents stop. Its folder stays." };
    Some(out.child(facts).child(plain_card(cx).child(setting(cx, "Remove this repo").line(words).control(go))))
}

/// "a GitHub URL", as this bot's other repositories are.
fn address(bot: &Bot) -> String {
    let on = hosts(bot.repos.iter().filter_map(|r| r.key.as_deref()));
    match on.as_slice() {
        [] => "a GitHub URL".into(),
        [one] if one.name == "Origin" => "an Origin URL".into(),
        [one] => format!("a {} URL", one.name),
        _ => "a repo URL".into(),
    }
}

/// Why this can't be added as it is typed: each field's own.
fn problems(from: &str, name: &str) -> (Option<&'static str>, Option<&'static str>) {
    let (from, name) = (from.trim(), name.trim());
    let near = ["~", "."].contains(&from) || ["~/", "./", "../"].iter().any(|p| from.starts_with(p));
    let fits = name.len() <= MOST && name.bytes().all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'));
    (
        near.then_some("Give the folder's full path on the machine, such as /home/me/src/api."),
        (!fits).then_some("Small letters, digits and dashes, 32 at most."),
    )
}

fn add(s: &mut App, bot: &BotId, there: Option<There>) {
    let mine = mine(s);
    let (from, name) = (mine.from.text.trim().to_string(), mine.name.text.trim().to_string());
    if from.is_empty() || problems(&from, &name) != (None, None) || !live(s) {
        return;
    }
    act(s, Act::AddRepo(bot.clone(), NewRepo { from, name: (!name.is_empty()).then_some(name), there }));
}

fn close(s: &mut App) {
    if !s.screens.bots.doing.iter().any(|act| matches!(act, Act::AddRepo(..) | Act::RemoveRepo(..))) {
        let mine = mine(s);
        (mine.adding, mine.going) = (None, None);
        let failed = &mut s.screens.bots.failed;
        failed.retain(|(act, _)| !matches!(act, Act::AddRepo(..) | Act::RemoveRepo(..)));
    }
}

pub(super) fn added(s: &mut App, it: &RepoAdded, here: bool) {
    if here {
        close(s);
    }
    let into = if it.apart.is_some() { "Cloning a separate copy into" } else { "Cloning into" };
    let (title, more) = match &it.add {
        Some(_) => (format!("{into} {}", tilde(&it.path)), "It shows here once the clone ends.".into()),
        None => ("Repo added".into(), it.next.clone().unwrap_or_default()),
    };
    s.toast = Some(Toast::new(title, more).good());
}

pub(super) fn there(s: &mut App, folder: String) {
    if let Some(adding) = &mut mine(s).adding {
        adding.there = Some(folder);
    }
}

pub(super) fn removed(s: &mut App, name: &str, next: Option<String>, here: bool) {
    if here {
        close(s);
        mine(s).open = None;
    }
    s.toast = Some(Toast::new(format!("{name} removed"), next.unwrap_or_default()).good());
}

pub(super) fn layer(s: &App, cx: &mut Cx<App>, bot: &Bot) -> Option<El> {
    let state = state(s);
    let why = |s: &App, cx: &Cx<App>| {
        let mut all = s.screens.bots.failed.iter();
        let (_, why) = all.find(|(act, _)| matches!(act, Act::AddRepo(..) | Act::RemoveRepo(..)))?;
        Some(notice(cx, Tone::Danger, said(why), None))
    };
    if let Some(name) = &state.going {
        let repo = bot.repos.iter().find(|r| r.name == *name)?;
        let id = bot.id();
        let busy = doing(s, &id, |act| matches!(act, Act::RemoveRepo(..)).then_some(())).is_some();
        let gone = name.clone();
        let go = move |s: &mut App| act(s, Act::RemoveRepo(id.clone(), gone.clone()));
        let label = if busy { "Removing…" } else { "Remove repo" };
        let dialog = Dialog {
            title: format!("Remove {name} from {}?", bot.title),
            words: Some(ends(s, repo, bot)),
            body: why(s, cx).into_iter().collect(),
            foot: vec![
                kit::button(cx, "repo.keep", "Keep it", Kind::Secondary, close).disabled(busy).build(),
                kit::button(cx, "repo.go", label, Kind::Danger, go).busy(busy).disabled(!live(s)).build(),
            ],
            width: 520.0,
        };
        return Some(kit::dialog(cx, "repo.going", dialog, close));
    }
    let adding = state.adding.as_ref()?;
    let id = bot.id();
    let busy = doing(s, &id, |act| matches!(act, Act::AddRepo(..)).then_some(())).is_some();
    let press = |there: Option<There>| {
        let id = id.clone();
        move |s: &mut App, _: &mut Tx| add(s, &id, there)
    };
    let cancel = |cx: &Cx<App>| kit::button(cx, "repo.cancel", "Cancel", Kind::Secondary, close).disabled(busy).build();
    if let Some(folder) = &adding.there {
        let at = if folder.is_empty() { String::new() } else { format!(" at {}", tilde(folder)) };
        let choice = |cx: &Cx<App>, key: &str, label: &str, kind, there| {
            kit::button(cx, key, label, kind, press(Some(there))).disabled(busy || !live(s)).build()
        };
        let dialog = Dialog {
            title: "This repo is on the machine already".into(),
            words: Some(format!("There's already a copy{at}. No other bot uses it.")),
            body: why(s, cx).into_iter().collect(),
            foot: vec![
                cancel(cx),
                choice(cx, "repo.copy", "Make a separate copy", Kind::Secondary, There::Copy),
                choice(cx, "repo.same", "Use the same copy", Kind::Primary, There::Use),
            ],
            width: 520.0,
        };
        return Some(kit::dialog(cx, "repo.there", dialog, close));
    }
    let (from, name) = (&state.from, &state.name);
    let (bad_from, bad_name) = problems(&from.text, &name.text);
    let ready = !from.text.trim().is_empty() && bad_from.is_none() && bad_name.is_none();
    let source = kit::field::field(cx, "repo.from", "Repo", from, |s: &mut App| &mut mine(s).from)
        .placeholder(&format!("/path/to/a/folder, or {}", address(bot)))
        .describe("A folder on the bot's machine, or an address to clone there.")
        .error(bad_from)
        .disabled(busy)
        .autofocus()
        .on_submit(press(None));
    let named = kit::field::field(cx, "repo.name", "Name", name, |s: &mut App| &mut mine(s).name)
        .placeholder("Optional")
        .error(bad_name)
        .disabled(busy)
        .on_submit(press(None));
    let label = if busy { "Adding…" } else { "Add repo" };
    let dialog = Dialog {
        title: "Add a repo".into(),
        words: None,
        body: [source.build(), named.build()].into_iter().chain(why(s, cx)).collect(),
        foot: vec![
            cancel(cx),
            kit::button(cx, "repo.new", label, Kind::Primary, press(None))
                .busy(busy)
                .disabled(!busy && !(ready && live(s)))
                .build(),
        ],
        width: 520.0,
    };
    Some(kit::dialog(cx, "repo.adding", dialog, close))
}

/// What goes with it, and what stays.
fn ends(s: &App, repo: &Repo, bot: &Bot) -> String {
    if !own(repo, &bot.id()) {
        return format!("Its agents stop. Its folder stays at {}, files and all.", folder(s, repo));
    }
    let pushed = repo.key.as_deref().map(|key| {
        let path = key.split_once('/').map_or(key, |(_, path)| path);
        format!(" What was pushed to {path} stays on {}.", words::host(key).name)
    });
    format!(
        "Its agents stop, and the bot runs with no repo: its folder on fleetd's computers starts empty.{} You can add another repo after.",
        pushed.unwrap_or_default()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_needs_its_whole_path_and_a_name_small_letters() {
        for near in ["~", "~/src/web", "./web", "../web", " . "] {
            assert!(problems(near, "").0.is_some(), "{near}");
        }
        for good in ["/srv/web", "https://github.com/acme/web", "acme/web", ".dotfiles"] {
            assert_eq!(problems(good, "web-2"), (None, None), "{good}");
        }
        assert!(problems("/srv/web", "My Web").1.is_some());
        assert!(problems("/srv/web", &"a".repeat(33)).1.is_some());
    }
}
