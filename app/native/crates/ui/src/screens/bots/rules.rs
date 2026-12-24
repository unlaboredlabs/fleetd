//! What a bot may do by itself: who merges, what it asks about, what it pays with and what it may use.

use link::calls::bots::{Act, Asks, Got, Merger, Read, Set};
use link::model::BotId;
use rune::{Cx, El};

use super::super::settings::parts::{Leaf, Tone, card, leaf, live, notice, said, setting, words_button};
use super::super::settings::{self, Page};
use super::bits::pick;
use super::general::{known, opens, switch, with};
use super::{
    ADMINS, act, computer_of, doing, failed, kept, may, merging, pay, record, set, setting_to, settings_of, unset,
};
use crate::State as App;
use crate::kit::{self, Dialog, Kind, Toast};

#[derive(Default)]
pub struct State {
    pub merging: merging::State,
    pub pay: pay::State,
    /// Whether to forget its sign-ins is being asked.
    forgetting: bool,
}

pub(super) fn reads(s: &App, bot: &BotId, out: &mut Vec<Read>) {
    out.extend([Read::Settings(bot.clone()), Read::Computer(bot.clone(), None), Read::Approvals(bot.clone())]);
    pay::reads(s, bot, out);
}

pub(super) fn did(s: &mut App, act: Act) {
    match act {
        Act::Card(..) => pay::did(s),
        Act::Set(_, Set::Rules(saved)) => merging::did(s, saved),
        Act::ForgetSignins(_) => {
            s.screens.bots.rules.forgetting = false;
            let more = "Its next browser session starts signed out.";
            s.toast = Some(Toast::new("Browser sign-ins forgotten", more).good());
        }
        _ => {}
    }
}

const ASKING: [(u8, &str); 3] = [(0, "When unsure"), (1, "Always"), (2, "Never")];

fn number(asks: &Asks) -> u8 {
    match asks {
        Asks::Checker => 0,
        Asks::Ask => 1,
        Asks::Yolo => 2,
        _ => 9,
    }
}

fn asks(s: &App, cx: &Cx<App>, bot: &BotId, may: bool) -> El {
    let title = "Ask me before it acts";
    let out = setting(cx, title).reveal("projects.approvals").hint(
        "Before its lead sends, shares or confirms something.\n\n\
         When unsure: A separate AI model checks each risky action first. What you asked for runs and shows as one line in \
         the chat; it asks you when unsure, and blocks anything that looks planted by a website or email. It sees the \
         action, never the mail or pages the lead read.\n\n\
         Always: Every send, share, first visit to a site and final confirm waits for you on a card.\n\n\
         Never: Nothing asks, and each action shows in the Audit log. A new bot starts here.\n\n\
         Whatever the answer: no moving money or trading, no passwords or keys sent out, and nothing that would wipe the \
         computer. A purchase with your card fills at the checkout without asking; paying through a connected app or a \
         payment command asks you first.",
    );
    let read = kept(s, &Read::Approvals(bot.clone()));
    let now = match &read.last {
        Some(Got::Approvals(it)) => Some(number(&it.now.mode)),
        _ => None,
    };
    if let (None, Some(why), true) = (now, &read.trouble, live(s)) {
        let again = kit::button(cx, "approvals.again", "Try again", Kind::Secondary, super::again);
        let words = format!("Couldn't read this setting. {}", said(why));
        return out.below(notice(cx, Tone::Danger, words, Some(again.into()))).into();
    }
    let chosen = doing(s, bot, |act| match act {
        Act::Approvals(_, asks) => Some(number(asks)),
        _ => None,
    });
    let of = bot.clone();
    let shown = chosen.or(now);
    let enabled = live(s) && may && chosen.is_none() && now.is_some();
    let choice = pick(cx, "approvals", title, &ASKING, shown.unwrap_or(9), enabled, move |s, to| {
        if Some(to) != shown {
            let to = [Asks::Checker, Asks::Ask, Asks::Yolo][usize::from(to)].clone();
            act(s, Act::Approvals(of.clone(), to));
        }
    });
    with(out.control(choice), failed(s, cx, |act| matches!(act, Act::Approvals(..)))).into()
}

fn signins(s: &App, cx: &Cx<App>, bot: &BotId) -> El {
    let out = setting(cx, "Browser sign-ins").reveal("projects.signins").hint(
        "Its browser sessions start signed in to the sites it signed into before, on every computer. The workspace stores \
         them encrypted, for this bot alone.",
    );
    let kept = [computer_of(s, bot, None), settings_of(s, bot)].into_iter().flatten().find_map(|it| it.signins);
    if kept == Some(false) {
        return out.line("None kept yet.").into();
    }
    let press = |s: &mut App| s.screens.bots.rules.forgetting = true;
    let words = "Forget browser sign-ins…";
    out.control(words_button(cx, "signins.forget", words, Tone::Danger, live(s), press)).into()
}

pub(super) fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
    if s.screens.settings.page != Page::Rules || !s.screens.bots.rules.forgetting {
        return None;
    }
    let bot = super::whose(s)?;
    let busy = doing(s, &bot, |act| matches!(act, Act::ForgetSignins(_)).then_some(())).is_some();
    let close = move |s: &mut App| {
        if !busy {
            s.screens.bots.rules.forgetting = false;
            s.screens.bots.failed.retain(|(act, _)| !matches!(act, Act::ForgetSignins(_)));
        }
    };
    let go = move |s: &mut App| act(s, Act::ForgetSignins(bot.clone()));
    let label = if busy { "Forgetting…" } else { "Forget browser sign-ins" };
    let dialog = Dialog {
        title: "Forget browser sign-ins?".into(),
        words: Some(
            "Its next browser session, on any computer, starts signed out of every site. Its chat, memory, folder, vault \
             logins and allowed sites stay."
                .into(),
        ),
        body: failed(s, cx, |act| matches!(act, Act::ForgetSignins(_))).into_iter().collect(),
        foot: vec![
            kit::button(cx, "signins.keep", "Cancel", Kind::Secondary, close).disabled(busy).build(),
            kit::button(cx, "signins.go", label, Kind::Danger, go).busy(busy).disabled(!live(s) && !busy).build(),
        ],
        width: 440.0,
    };
    Some(kit::dialog(cx, "signins.asks", dialog, close))
}

pub(super) fn page(s: &App, cx: &mut Cx<App>, id: &BotId) -> Leaf {
    let bot = known(s, id);
    let may = may(s, id);
    let lost = super::lost(s, cx, &[Read::Fleet, Read::Settings(id.clone())], &format!("{}'s settings", bot.title));
    let mut rules = card(cx, "Rules");
    if !may {
        rules = rules.intro(ADMINS);
    }
    rules = rules.child(merging::who(s, cx, &bot, may));
    // How is fleetd's to choose only while fleetd merges.
    if merging::merger(s, &bot) == Merger::Fleetd {
        rules = rules.child(merging::how(s, cx, &bot, may));
    }
    // One from before it had this isn't asked for it.
    if bot.proof.is_some() || record(s, id).is_none() {
        let now = setting_to(s, id, |set| match set {
            Set::Proof(on) => Some(*on),
            _ => None,
        });
        let (of, on) = (id.clone(), now.or(bot.proof).unwrap_or(false));
        let title = "Check changes on screens before merge";
        let free = may && bot.proof.is_some() && now.is_none();
        let row = switch(s, cx, "projects.proof", title, on, free, move |s, on| set(s, &of, Set::Proof(on)));
        let row = row.hint("An agent tries each change a person can see, on the pull request's own build, before it merges.");
        rules = rules.child(with(row, unset(s, cx, |set| matches!(set, Set::Proof(_)))));
    }
    rules = rules.child(asks(s, cx, id, may)).child(pay::row_of(s, cx, id, may));
    if settings::cloud(s) && settings::admin(s) {
        let hint = "The most this bot may spend on fleetd's computers in a month.";
        rules = rules.child(opens(cx, "projects.limit", "Spend limit", hint, "Open Billing", Page::Billing));
    }
    let hint = "The apps and tools its lead and agents may use.";
    let uses = card(cx, "It can use")
        .child(connections(cx, hint))
        .child(signins(s, cx, id));
    leaf().children(lost).child(rules).child(uses)
}

/// Connections is a sheet of its own, not a page of Settings.
fn connections(cx: &Cx<App>, hint: &str) -> El {
    let press = |s: &mut App, tx: &mut rune::Tx| {
        settings::close(s);
        super::super::go(s, super::super::Place::Connections, tx);
    };
    let button = kit::button(cx, "mcp.open", "Open Connections", Kind::Secondary, press);
    setting(cx, "Connections").reveal("projects.mcp").hint(hint).control(button).into()
}
