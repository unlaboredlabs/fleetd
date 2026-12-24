//! A bot's own first page: how it looks, its repositories, its computer, its models and how much it runs.

use link::calls::bots::{Act, Bot, Done, Read, Set};
use link::model::BotId;
use rune::{Cx, El, Tx, el, text};

use super::super::newbot::manage;
use super::super::settings::parts::{
    Leaf, Row, card, leaf, live, plain_card, setting,
};
use super::super::settings::{self, Page};
use super::bits::swatches;
use super::{
    ADMINS, agents, computer, fleet, kept, may, picture, record, repos, set, setting_to, settings_of,
    unset, words,
};
use crate::State as App;
use crate::face::{self, Look};
use crate::kit::{self, Kind};
use crate::theme;

#[derive(Default)]
pub struct State {
    pub agents: agents::State,
    pub computer: computer::State,
    pub picture: picture::State,
    pub repos: repos::State,
}

pub(super) fn reads(s: &App, bot: &BotId, out: &mut Vec<Read>) {
    out.extend([Read::Settings(bot.clone()), Read::Computer(bot.clone(), None)]);
    if !settings::cloud(s) {
        out.push(Read::Boxes);
    }
    if let Some(it) = record(s, bot) {
        out.extend(computer::others(it).map(|repo| Read::Computer(bot.clone(), Some(repo.into()))));
    }
}

pub(super) fn tick(s: &mut App, now: f64, tx: &mut Tx) {
    if let Some(bot) = super::whose(s) {
        agents::tick(s, &bot, now, tx);
    }
}

pub(super) fn leave(s: &mut App, bot: &BotId) {
    agents::leave(s, bot);
}

pub(super) fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
    if s.screens.settings.page != Page::Bot {
        return None;
    }
    let bot = record(s, &super::whose(s)?)?;
    picture::layer(s, cx, bot).or_else(|| repos::layer(s, cx, bot))
}

pub(super) fn did(s: &mut App, act: Act, done: Done) {
    match (act, done) {
        (Act::Picture(_, photo), _) => picture::did(s, photo.as_ref()),
        (Act::Rebuild(bot, repo), Done::Building(image)) => computer::did(s, &bot, repo, image),
        (Act::AddRepo(..), Done::Added(it)) => repos::added(s, &it),
        (Act::AddRepo(..), Done::There(folder)) => repos::there(s, folder),
        (Act::RemoveRepo(_, name), Done::Removed(next)) => repos::removed(s, &name, next),
        (Act::Agents(..), Done::Paused(stopped)) => agents::did(s, stopped),
        (Act::Agents(..), _) => agents::did(s, 0),
        _ => {}
    }
}

/// Brings an archived bot back.
pub(super) fn back(s: &App, cx: &Cx<App>, bot: &Bot, key: String) -> El {
    let id = bot.id();
    let press = move |s: &mut App| manage::archive(s, &id, false);
    kit::button(cx, key, "Bring back", Kind::Secondary, press).disabled(!live(s)).build()
}

fn look_row(s: &App, cx: &mut Cx<App>, bot: &Bot) -> Row {
    let id = bot.id();
    let dark = theme::of(cx).dark;
    let word = |it: &Option<String>| it.clone().unwrap_or_default();
    // One without its own has the look its id gives it, which is what is drawn as chosen.
    let look = Look::new(&id.to_string(), &word(&bot.color), &word(&bot.shape));
    let color = setting_to(s, &id, |set| match set {
        Set::Color(it) => Some(it.as_str()),
        _ => None,
    });
    let shape = setting_to(s, &id, |set| match set {
        Set::Shape(it) => Some(it.as_str()),
        _ => None,
    });
    let color = face::color_named(color.unwrap_or(&look.color));
    let shape = shape.unwrap_or(&look.shape).to_string();
    let enabled = live(s);
    let shapes = face::SHAPES.iter().map(|name| {
        // Faces are kept by their id and size: one id for all would draw them all alike.
        let look = Look::new(&format!("look.{name}"), color, name);
        (*name, face::bot(cx, &look, Default::default(), 20.0))
    });
    let shapes: Vec<_> = shapes.collect();
    let dots = face::COLORS.iter().map(|name| (*name, el().size(16.0, 16.0).radius(8.0).fill(face::body(name, dark))));
    let dots: Vec<_> = dots.collect();
    let (a, b) = (id.clone(), id);
    let shapes = swatches(cx, "look.shape", "Shape", &shape, enabled, shapes.into_iter(), move |s, name| {
        set(s, &a, Set::Shape(name.into()));
    });
    let dots = swatches(cx, "look.color", "Color", color, enabled, dots.into_iter(), move |s, name| {
        set(s, &b, Set::Color(name.into()));
    });
    let hint = match bot.avatar {
        Some(_) => "Its bot's shape and color, which show when you remove its image.",
        None => "Its bot's shape and color, wherever it shows, on every device.",
    };
    let both = rune::col().w_full().gap(4.0).child(shapes).child(dots);
    let out = setting(cx, "Look").reveal("projects.look").hint(hint).below(both);
    match unset(s, cx, |set| matches!(set, Set::Color(_) | Set::Shape(_))) {
        Some(why) => out.below(why),
        None => out,
    }
}

/// A row that only opens another page.
pub(super) fn opens(cx: &Cx<App>, name: &'static str, title: &str, hint: &str, to: &str, page: Page) -> Row {
    let press = move |s: &mut App| settings::show(s, page);
    let button = kit::button(cx, format!("{name}.open"), to, Kind::Secondary, press);
    setting(cx, title).reveal(name).hint(hint).control(button)
}

/// A switch, off to the touch while the bot can't be asked or `may` says no.
pub(super) fn switch(
    s: &App,
    cx: &Cx<App>,
    name: &'static str,
    title: &str,
    on: bool,
    may: bool,
    to: impl Fn(&mut App, bool) + 'static,
) -> Row {
    let press = move |s: &mut App| to(s, !on);
    let switch = kit::switch(cx, format!("{name}.switch"), title, on, !(may && live(s)), press);
    setting(cx, title).reveal(name).control(switch)
}

fn profile(s: &App, cx: &mut Cx<App>, bot: &Bot) -> El {
    let id = bot.id();
    let of = id.clone();
    let rename = kit::button(cx, "bot.rename", "Rename…", Kind::Secondary, move |s: &mut App| manage::rename(s, &of));
    let named = text(bot.title.clone()).font(theme::md()).color(theme::of(cx).text).truncate().max_w(280.0);
    let name = setting(cx, "Name").reveal("projects.name");
    let name = name.hint("How fleetd shows the bot. Its folder keeps its own name.");
    let name = name.control(named).control(rename.disabled(!live(s)));
    let out = card(cx, "Bot profile").child(picture::row_of(s, cx, bot)).child(look_row(s, cx, bot)).child(name);
    let simple = setting_to(s, &id, |set| match set {
        Set::Simple(on) => Some(*on),
        _ => None,
    });
    let known = bot.simple.is_some();
    // One from before it had this isn't asked for it.
    if !known && record(s, &id).is_some() {
        return out.into();
    }
    let on = simple.or(bot.simple).unwrap_or(false);
    let row = switch(s, cx, "projects.simple", "Simple", on, known && simple.is_none(), move |s, on| {
        set(s, &id, Set::Simple(on));
    });
    let row = row.line("Show requests, tasks and reminders on one page for everyone using this bot.");
    out.child(with(row, unset(s, cx, |set| matches!(set, Set::Simple(_))))).into()
}

/// The row, and what went wrong with it.
pub(super) fn with(row: Row, why: Option<El>) -> Row {
    match why {
        Some(why) => row.below(why),
        None => row,
    }
}

fn issues(s: &App, cx: &Cx<App>, bot: &Bot) -> Option<El> {
    let hosts = words::hosts(bot.repos.iter().filter_map(|r| r.key.as_deref()));
    let some = hosts.iter().any(|h| !h.full);
    if some && !hosts.iter().any(|h| h.full) {
        return Some(setting(cx, "Start orders from issues").line("GitHub only for now.").into());
    }
    let (id, known) = (bot.id(), bot.issues?);
    let now = setting_to(s, &id, |set| match set {
        Set::Issues(on) => Some(*on),
        _ => None,
    });
    let on = now.unwrap_or(known);
    let row = switch(s, cx, "issues", "Start orders from GitHub issues", on, now.is_none(), move |s, on| {
        set(s, &id, Set::Issues(on));
    });
    let row = row.hint(
        "When someone with write access adds the fleetd label to an issue in its repos, the bot starts an order for it. \
         fleetd comments on the issue when it starts and when its PR lands.",
    );
    let row = if some { row.line("GitHub only for now.") } else { row };
    Some(with(row, unset(s, cx, |set| matches!(set, Set::Issues(_)))).into())
}

fn variables(s: &App, cx: &Cx<App>) -> Row {
    const WHAT: &str = "Given to every agent the bot starts. They are kept in the bot's vault.";
    if s.features.iter().any(|f| f == "vault") {
        return opens(cx, "projects.env", "Environment variables", WHAT, "Open Vault", Page::BotVault);
    }
    let row = setting(cx, "Environment variables").reveal("projects.env").hint("Given to every agent the bot starts.");
    row.line("They need a vault, which this workspace's fleetd is too old for.")
}

fn models(s: &App, cx: &mut Cx<App>, id: &BotId) -> El {
    let out = card(cx, "Models & limits");
    let out = out.child(opens(
        cx,
        "agents.models",
        "Bot's models",
        "Which model its lead and its agents run on.",
        "Open AI & models",
        Page::Models,
    ));
    let out = out.child(agents::row_of(s, cx, id));
    let Some(kept) = settings_of(s, id).and_then(|it| it.own_machines) else {
        return out.into();
    };
    let of = fleet(s).and_then(|f| f.machines.iter().find(|m| m.id == id.machine));
    let machine = of.map_or(&id.machine, |m| &m.name);
    let now = setting_to(s, id, |set| match set {
        Set::OwnMachines(on) => Some(*on),
        _ => None,
    });
    let (may, bot) = (may(s, id), id.clone());
    let title = "Use only this bot's machine";
    let on = now.unwrap_or(kept);
    let row = switch(s, cx, "own-machine", title, on, may && now.is_none(), move |s, on| {
        set(s, &bot, Set::OwnMachines(on));
    });
    let row = row.hint(format!(
        "Agents wait for {machine} when it's full instead of running on fleetd's computers. The lead can use machine \
         tools only on {machine}."
    ));
    let row = if may { row } else { row.line(ADMINS) };
    out.child(with(row, unset(s, cx, |set| matches!(set, Set::OwnMachines(_))))).into()
}

fn foot(s: &App, cx: &mut Cx<App>, bot: &Bot) -> El {
    let id = bot.id();
    let archive = match bot.archived {
        Some(at) => {
            let line = format!("Archived {}.", words::when(at.0, cx.uses_24_hour_time()));
            let back = back(s, cx, bot, "archive".into());
            setting(cx, "Archive bot").line(line).control(back)
        }
        None => {
            let of = id.clone();
            let press = move |s: &mut App| manage::archive(s, &of, true);
            let button = kit::button(cx, "archive", "Archive", Kind::Secondary, press).disabled(!live(s));
            setting(cx, "Archive bot").control(button).hint(
                "Takes it out of the sidebar and stops its lead. Its chat, memory, folder and settings stay, and it \
                 comes back as it was.",
            )
        }
    };
    let out = plain_card(cx).child(archive.reveal("projects.archive"));
    if !settings::admin(s) {
        return out.into();
    }
    let press = move |s: &mut App| manage::remove(s, &id);
    let button = kit::button(cx, "delete", "Delete…", Kind::Danger, press).disabled(!live(s));
    let row = setting(cx, "Delete bot").reveal("projects.delete").control(button);
    out.child(row.hint("Its chats, agents and settings go. It asks first, and says what would be lost.")).into()
}

/// What the sidebar knows of a bot, until the workspace says the rest.
fn stand_in(s: &App, id: &BotId) -> Bot {
    let known = s.bots.iter().find(|b| b.id == *id);
    let word = |it: Option<&String>| it.filter(|it| !it.is_empty()).cloned();
    Bot {
        machine: id.machine.clone(),
        project: id.project.clone(),
        title: known.map_or_else(|| id.project.clone(), |b| b.title.clone()),
        root: String::new(),
        archived: None,
        active: link::wire::Time(0),
        avatar: None,
        color: word(known.map(|b| &b.color)),
        shape: word(known.map(|b| &b.shape)),
        issues: None,
        proof: None,
        simple: None,
        merge_mode: None,
        merges: None,
        repos: Vec::new(),
    }
}

/// The bot, whatever is known of it.
pub(super) fn known(s: &App, id: &BotId) -> Bot {
    record(s, id).cloned().unwrap_or_else(|| stand_in(s, id))
}

pub(super) fn page(s: &App, cx: &mut Cx<App>, id: &BotId) -> Leaf {
    let bot = known(s, id);
    if let Some(leaf) = repos::opened(s, cx, &bot) {
        return leaf;
    }
    let read = [Read::Fleet, Read::Settings(id.clone())];
    let lost = super::lost(s, cx, &read, &format!("{}'s settings", bot.title));
    let code = match record(s, id) {
        Some(_) => repos::code(s, cx, &bot),
        None => card(cx, "Code").reveal("projects.repos").children(kept(s, &Read::Fleet).view(s, cx, "its repos", super::again, |_| Vec::new())),
    };
    let code = code.children(issues(s, cx, &bot)).child(variables(s, cx));
    leaf()
        .children(lost)
        .child(profile(s, cx, &bot))
        .child(code)
        .children(computer::cards(s, cx, &bot))
        .child(models(s, cx, id))
        .child(foot(s, cx, &bot))
}
