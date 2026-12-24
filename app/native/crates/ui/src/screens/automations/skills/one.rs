//! One skill: what it says, every version it had, and the person's own change to it.

use link::calls::skills::{Ask, Origin, Place, Skill, Version};
use rune::{Cx, El, TextEdit, Tx, col, row};

use super::{Asks, Doing, One, View, act, back, list, mine, own, pick, read, words};
use crate::State as App;
use crate::kit::field::field;
use crate::kit::menu::{Item, item};
use crate::kit::{self, Kind};
use crate::screens::automations::list::now;
use crate::screens::blocks::change;
use crate::screens::chat::prose::{self, Ink};
use crate::screens::settings::parts::{
    Leaf, Tone, card, choice, entry, leaf, list as listed, live, loading, more_button, note, notice, plain_card,
    setting, words_button,
};
use crate::screens::settings::{Page, admin, show};
use crate::theme;

const DRAFT: &str = "skill.draft";
/// The hub keeps no more of a reason.
const WHY: usize = 300;

pub(super) fn page(s: &App, cx: &mut Cx<App>, place: &Place, one: &One) -> Leaf {
    let it = &s.screens.automations.skills;
    let from = format!("skill.{}/{}", one.origin.as_str(), one.name);
    let to = if place.is_some() { "Skills" } else { "Bot defaults" };
    let out = leaf().title(&one.name).back(to, from, |s, _| back(s));
    let Some(skill) = it.find(&one.origin, &one.name) else {
        if it.list.last.is_none() {
            return out.child(plain_card(cx).child(loading(cx)));
        }
        let gone = format!("There is no skill called {}. It was deleted, or it was never this bot's.", one.name);
        return out.child(plain_card(cx).child(note(cx, gone)));
    };
    if one.view == View::Edit {
        return out.child(editor(s, cx, one));
    }
    let out = out.child(about(s, cx, place, one, skill));
    let n = one.versions().len();
    let count = if n > 0 { format!("History {n}") } else { "History".into() };
    let views = [(View::Read, "Skill"), (View::History, &*count)];
    let look = |s: &mut App, view| {
        let Some(one) = &mut mine(s).one else { return };
        one.view = view;
        // What changed last is what a person comes for.
        let newest = one.versions().first().map(|v| v.number);
        if let (View::History, None, Some(v)) = (view, one.picked, newest) {
            pick(s, v);
        }
    };
    let title = if one.view == View::Read { "What it says" } else { "Its versions" };
    let mut card = card(cx, title);
    // A file of the repo has its history there.
    if matches!(one.origin, Origin::Bot | Origin::Global) {
        card = card.aside(choice(cx, "skill.view", "Show", &views, one.view, look));
    }
    let rows = one.text.view(s, cx, "the skill", read, |now| match one.view {
        View::History => history(s, cx, place, one, skill),
        _ if words::body(&now.text).trim().is_empty() => vec![note(cx, "It has no words yet.")],
        _ => {
            let ink = Ink::page(theme::of(cx), s.screens.chat.flips());
            let id = format!("skill.{}.", one.name);
            vec![col().w_full().pb(8.0).child(prose::blocks(ink, &id, &one.body, theme::md()))]
        }
    });
    out.child(card.children(rows))
}

fn about(s: &App, cx: &mut Cx<App>, place: &Place, one: &One, skill: &Skill) -> El {
    let it = &s.screens.automations.skills;
    let ours = skill.origin == own(place);
    let kept = matches!(skill.origin, Origin::Bot | Origin::Global);
    let busy = it.is(&skill.name).is_some();
    let mut out = setting(cx, words::origin(&skill.origin));
    if !skill.about.is_empty() {
        out = out.line(&skill.about);
    }
    if ours {
        let ready = live(s) && one.text.last.is_some() && !busy;
        out = out.control(kit::button(cx, "skill.edit", "Edit", Kind::Secondary, edit).disabled(!ready));
    }
    if let (Some(bot), true) = (place.clone(), kept) {
        let (name, off) = (skill.name.clone(), skill.off);
        let (going, off) = match it.is(&name) {
            Some(Doing::Off(to)) => (true, *to),
            _ => (false, off),
        };
        let toggle = move |s: &mut App| {
            let bot = bot.clone();
            act(s, &name, Doing::Off(!off), |_| Ask::Off(bot, name.clone(), !off));
        };
        out = out.control(kit::switch(cx, "skill.on", "Its agents get it", !off, !live(s) || (busy && !going), toggle));
    }
    if ours {
        let (name, installed) = (skill.name.clone(), skill.install.is_some());
        out = out.control(more_button(cx, "skill.more", &skill.name, move |s| {
            let it = &s.screens.automations.skills;
            let off = !live(s) || it.is(&name).is_some();
            let mut out = Vec::new();
            if installed {
                let name = name.clone();
                let update = move |s: &mut App, _: &mut Tx| {
                    act(s, &name, Doing::Update, |place| Ask::Update(place, name.clone()));
                };
                out.push(item("Update to the newest version", update).disabled(off || it.unsaved()).into());
                out.push(Item::Line);
            }
            let name = name.clone();
            let ask = move |s: &mut App, _: &mut Tx| mine(s).asks = Asks::Delete(name.clone(), None);
            out.push(item("Delete…", ask).danger().disabled(off).into());
            out
        }));
    }
    let mut lines = vec![words::meta(skill, &s.me.name, now(s), cx.uses_24_hour_time())];
    lines.extend(words::installed(skill));
    lines.extend(words::files(skill));
    let quiet = |words: String| {
        let words = rune::text(words).font(theme::sm()).color(theme::of(cx).quiet);
        words.wrap().selectable(true)
    };
    let mut under = col().w_full().gap(4.0).children(lines.into_iter().map(quiet));
    if !kept {
        let there = skill.path.as_deref().unwrap_or("SKILL.md");
        under = under.child(quiet(format!("It is a file in the repo ({there}): change it there.")));
    } else if !ours {
        under = under.child(quiet("Every bot gets this one. The switch is for this bot alone.".into()));
    }
    out = out.below(under);
    if !ours && kept && admin(s) {
        let open = |s: &mut App| show(s, Page::BotDefaults);
        let open = words_button(cx, "skill.defaults", "Open bot defaults", Tone::Quiet, true, open);
        out = out.below(open.ml(-10.0));
    }
    if let Some(why) = words::shadowed(skill) {
        out = out.below(notice(cx, Tone::Warning, why, None));
    }
    if it.is(&skill.name) == Some(&Doing::Update) {
        out = out.below(list::echoed(cx, true, "Looking for a newer version…"));
    } else if let Some((good, says)) = &it.echo {
        out = out.below(list::echoed(cx, *good, says));
    }
    plain_card(cx).child(out).into()
}

fn edit(s: &mut App) {
    let mine = mine(s);
    let Some(one) = &mut mine.one else { return };
    let Some(now) = &one.text.last else { return };
    one.from.clone_from(&now.text);
    one.view = View::Edit;
    (mine.draft, mine.why, mine.echo) = (TextEdit::new(&now.text), TextEdit::default(), None);
}

fn save(s: &mut App) {
    let mine = mine(s);
    let Some(one) = &mut mine.one else { return };
    if one.text.last.is_none() {
        return;
    }
    let (text, name) = (mine.draft.text.to_string(), one.name.clone());
    if text == one.from {
        one.view = View::Read;
        return;
    }
    let why = mine.why.text.trim().chars().take(WHY).collect();
    act(s, &name, Doing::Save(text.clone()), |place| Ask::Set {
        place,
        name: name.clone(),
        text,
        why,
        create: false,
    });
}

fn editor(s: &App, cx: &mut Cx<App>, one: &One) -> El {
    let it = &s.screens.automations.skills;
    let saving = matches!(it.is(&one.name), Some(Doing::Save(_)));
    let ready = one.text.last.is_some();
    let trouble = one.text.trouble.is_some() && !ready;
    let mut out = plain_card(cx);
    if trouble || !ready {
        return out.children(one.text.view(s, cx, "the skill", read, |_| Vec::new())).into();
    }
    // The lead writes them too.
    if one.text.last.as_ref().is_some_and(|now| now.text != one.from) && !saving {
        let whose = one.versions().first().map_or(String::new(), |v| {
            format!(" by {}, as version {}", words::by(v, &s.me.name), v.number)
        });
        let says = format!("It was changed meanwhile{whose}. Saving puts yours in its place; its history keeps both.");
        out = out.child(notice(cx, Tone::Warning, says, None).key("skill.meanwhile").mb(12.0));
    }
    let draft = field(cx, DRAFT, "SKILL.md", &it.draft, |s| &mut mine(s).draft)
        .mono()
        .rows(12, 32)
        .describe("Its first lines name it and say when to use it; the steps follow. The next session gets your change.")
        .disabled(saving)
        .autofocus()
        .build();
    let why = field(cx, "skill.why", "What changed", &it.why, |s| &mut mine(s).why)
        .placeholder("Use the new portal address")
        .describe("Optional. Kept with the version, beside the lead's own reasons.")
        .disabled(saving)
        .on_submit(|s, _| save(s))
        .build();
    // Beside the button that asked: the top may be far away.
    let failed = it.echo.iter().filter(|(good, _)| !good);
    let failed: Vec<_> = failed.map(|(_, why)| notice(cx, Tone::Danger, why, None).key("skill.failed")).collect();
    let label = if saving { "Saving…" } else { "Save" };
    let cancel = |s: &mut App| {
        if let Some(one) = &mut mine(s).one {
            one.view = View::Read;
        }
    };
    let foot = row()
        .w_full()
        .gap(8.0)
        .pb(8.0)
        .child(kit::button(cx, "skill.save", label, Kind::Primary, save).busy(saving).disabled(!live(s)).build())
        .child(words_button(cx, "skill.cancel", "Cancel", Tone::Quiet, !saving, cancel));
    out.child(col().key("skill.form").w_full().gap(16.0).children([draft, why]).children(failed).child(foot)).into()
}

fn history(s: &App, cx: &Cx<App>, place: &Place, one: &One, skill: &Skill) -> Vec<El> {
    let all = one.versions();
    if all.is_empty() {
        let says = "No history yet: it was written before fleetd kept versions. Its next change starts one.";
        return vec![note(cx, says)];
    }
    let ours = skill.origin == own(place);
    let rows = all.iter().enumerate().map(|(i, v)| version(s, cx, one, v, i == 0, ours));
    vec![listed("Versions", rows)]
}

fn version(s: &App, cx: &Cx<App>, one: &One, v: &Version, newest: bool, ours: bool) -> El {
    let (n, open) = (v.number, one.picked == Some(v.number));
    let at = words::when(v.at.0, now(s), cx.uses_24_hour_time());
    let mut out = entry(cx, format!("skill.version.{n}"), format!("Version {n}"))
        .meta(format!("{} · {at}", words::by(v, &s.me.name)))
        .opens(move |s: &mut App| pick(s, n))
        .unfolded(open);
    if newest {
        out = out.state("Current", Tone::Accent);
    }
    if let Some(why) = &v.why {
        out = out.line(why);
    }
    if !open {
        return out.into();
    }
    let change = match (&one.patch, &one.lost) {
        (_, Some(why)) => {
            let again = move |s: &mut App| {
                if let Some(one) = &mut mine(s).one {
                    one.picked = None;
                }
                pick(s, n);
            };
            let again = kit::button(cx, "skill.version.again", "Try again", Kind::Secondary, again);
            notice(cx, Tone::Danger, format!("Couldn't read what changed: {why}"), Some(again.into()))
        }
        (None, None) => loading(cx),
        (Some(patch), None) if patch.is_empty() => note(cx, "The same text as the version before."),
        (Some(patch), None) => {
            let t = theme::of(cx);
            let id = format!("skill.{}.{n}", one.name);
            let whole = s.screens.chat.flips().contains(&format!("{id}/all"));
            let says = match one.before(n) {
                Some(before) => format!("Version {before} to {n}"),
                None => format!("Version {n}, as first kept"),
            };
            let lines = change::alone(t, &id, "SKILL.md", patch, whole, cx.is_reduced_motion()).label(says);
            let lines = lines.border(1.0, t.hairline).radius(theme::radius::MD);
            lines.clip_rounded(theme::radius::MD)
        }
    };
    out = out.below(change);
    if !newest && ours {
        let name = one.name.clone();
        let going = s.screens.automations.skills.is(&name) == Some(&Doing::Restore);
        let busy = s.screens.automations.skills.is(&name).is_some();
        let restore = move |s: &mut App| {
            act(s, &name, Doing::Restore, |place| Ask::Revert(place, name.clone(), n));
        };
        let label = if going { "Restoring…".into() } else { format!("Restore version {n}") };
        let restore = kit::button(cx, format!("skill.restore.{n}"), label, Kind::Secondary, restore);
        let says = "Adds a new version with this text; nothing is lost.";
        let says = rune::text(says).font(theme::sm()).color(theme::of(cx).quiet).wrap();
        let foot = row().w_full().items_center().gap(12.0);
        let restore = restore.busy(going).disabled(busy || !live(s)).build();
        out = out.below(foot.child(restore).child(says.grow(1.0).min_w(0.0)));
    }
    out.into()
}
