//! The skills an agent gets, a new one, and one from somewhere else.

use link::calls::skills::{Ask, List, Place, Skill};
use rune::{Cx, El, TextEdit, Tx, text};

use super::{Asks, Doing, INSTALL, View, act, mine, opens, own, words};
use crate::State as App;
use crate::kit::field::field;
use crate::kit::menu::item;
use crate::kit::{self, Dialog, Kind, Menu};
use crate::screens::automations::list::now;
use crate::screens::settings::parts::{
    Tone, add_button, card as titled, entry, list as listed, live, note, notice,
};
use crate::screens::settings::bot;
use crate::theme;

const ADD: &str = "skills.add";
const NAME: &str = "skills.name";
const SOURCE: &str = "skills.source";

pub(super) fn key(skill: &Skill) -> String {
    format!("skill.{}/{}", skill.origin.as_str(), skill.name)
}

/// Whose they are, as a sentence has it.
fn whose(s: &App, place: &Place) -> String {
    match place {
        Some(_) => bot(s).map_or("this bot".into(), |b| b.title.clone()),
        None => "every bot".into(),
    }
}

pub(super) fn card(s: &App, cx: &mut Cx<App>, place: &Place) -> El {
    let it = &s.screens.automations.skills;
    let retry = |s: &mut App| {
        if let Some(place) = mine(s).of.clone() {
            s.send(Ask::Show(place).into());
        }
    };
    let on = it.of.as_ref() == Some(place);
    let adds = |s: &mut App| {
        let items = |s: &App| {
            let off = !live(s);
            let new = |s: &mut App, _: &mut Tx| {
                let mine = mine(s);
                (mine.asks, mine.name) = (Asks::New(None), TextEdit::default());
            };
            let install = |s: &mut App, _: &mut Tx| {
                let mine = mine(s);
                mine.asks = Asks::Install(None);
                (mine.source, mine.only) = (TextEdit::default(), TextEdit::default());
            };
            vec![
                item("New skill…", new).disabled(off).into(),
                item("Install from a source…", install).disabled(off).into(),
            ]
        };
        s.menu = Some(Menu::new(kit::At::UnderEnd(ADD.into()), "Add a skill", items));
    };
    let mut out = titled(cx, "Skills")
        .reveal("skills")
        .aside(add_button(cx, ADD, "Add a skill", live(s) && on && it.list.last.is_some(), adds));
    if place.is_some() {
        let whose = whose(s, place);
        out = out.hint(format!(
            "Step-by-step workflows {whose}'s agents can follow: those in its repo, its own, and the workspace-wide \
             ones. If two have the same name, the first one listed is used. Type $ in the chat to name one."
        ));
    }
    if let Some((good, says)) = it.echo.as_ref().filter(|_| it.one.is_none()) {
        out = out.child(echoed(cx, *good, says));
    }
    if !on {
        return out.children(super::Kept::<List>::default().view(s, cx, "the skills", retry, |_| Vec::new())).into();
    }
    let rows = it.list.view(s, cx, "the skills", retry, |l| {
        let mut out: Vec<El> = l.no_repo.iter().map(|why| note(cx, why)).collect();
        let mut all: Vec<&Skill> = l.skills.iter().collect();
        all.sort_by_key(|x| words::rank(&x.origin));
        if all.is_empty() {
            out.push(note(cx, "No skills yet."));
        } else {
            out.push(listed("Skills", all.into_iter().map(|x| row(s, cx, place, x))));
        }
        out
    });
    out.children(rows).into()
}

pub(super) fn echoed(cx: &Cx<App>, good: bool, says: &str) -> El {
    if !good {
        return notice(cx, Tone::Danger, says, None);
    }
    let words = text(says).font(theme::sm()).color(theme::of(cx).quiet).wrap();
    words.role("status").pb(8.0)
}

fn row(s: &App, cx: &Cx<App>, place: &Place, skill: &Skill) -> El {
    let about = if skill.about.is_empty() { "No description." } else { &skill.about };
    let mut hint = vec![about.to_string()];
    hint.extend(words::installed(skill));
    hint.push(words::meta(skill, &s.me.name, now(s), cx.uses_24_hour_time()));
    let mut out = entry(cx, key(skill), &skill.name);
    if place.is_some() {
        out = out.meta(words::origin(&skill.origin));
    }
    if skill.off {
        out = out.meta("Off");
    }
    if let Some(why) = words::shadowed(skill) {
        out = out.below(notice(cx, Tone::Warning, why, None));
    }
    let (origin, name) = (skill.origin.clone(), skill.name.clone());
    out.hint(hint.join(" · "))
        .opens(move |s: &mut App| opens(s, origin.clone(), name.clone(), View::Read))
        .into()
}

fn create(s: &mut App, tx: &mut Tx) {
    let mine = mine(s);
    let name = words::slug(&mine.name.text);
    let ours = own(mine.of.as_ref().unwrap_or(&None));
    let all = mine.list.last.iter().flat_map(|l| &l.skills);
    let taken = all.filter(|x| x.origin == ours).map(|x| &*x.name);
    let wrong = words::problem(&name, taken);
    let stop = wrong.is_some();
    mine.asks = Asks::New(wrong);
    if stop {
        return tx.focus(NAME, true);
    }
    act(s, &name, Doing::Create, |place| Ask::Set {
        place,
        text: words::template(&name),
        name: name.clone(),
        why: String::new(),
        create: true,
    });
}

fn install(s: &mut App, _: &mut Tx) {
    let mine = mine(s);
    let (source, only) = (mine.source.text.trim().to_string(), words::slug(&mine.only.text));
    if source.is_empty() {
        return;
    }
    mine.asks = Asks::Install(None);
    act(s, INSTALL, Doing::Install, |place| Ask::Install { place, source, only });
}

fn delete(s: &mut App, _: &mut Tx) {
    let Asks::Delete(name, error) = &mut mine(s).asks else {
        return;
    };
    *error = None;
    let name = name.clone();
    act(s, &name, Doing::Delete, |place| Ask::Delete(place, name.clone()));
}

pub(super) fn dialog(s: &App, cx: &mut Cx<App>) -> Option<El> {
    let it = &s.screens.automations.skills;
    let place = it.of.as_ref()?;
    let whose = whose(s, place);
    let live = live(s);
    // A delete on its way is waited for; the others go on without their dialog, and say how they went.
    let deletes = matches!(&it.asks, Asks::Delete(name, _) if it.is(name).is_some());
    let close = move |s: &mut App| {
        if !deletes {
            mine(s).asks = Asks::Nothing;
        }
    };
    let cancel = |words| kit::button(cx, "skills.cancel", words, Kind::Secondary, close);
    let go = |words, going: bool, can: bool, look, go: fn(&mut App, &mut Tx)| {
        let out = kit::button(cx, "skills.go", words, look, go);
        out.busy(going).disabled(!live || !can).into()
    };
    let d = match &it.asks {
        Asks::Nothing => return None,
        Asks::New(error) => {
            let name = words::slug(&it.name.text);
            let making = it.is(&name) == Some(&Doing::Create);
            let says = if !name.is_empty() && name != it.name.text {
                format!("Saved as {name}")
            } else {
                "Lowercase, with hyphens: release-notes".into()
            };
            let typed = field(cx, NAME, "Name", &it.name, |s| &mut mine(s).name)
                .placeholder("release-notes")
                .describe(says)
                .error(error.clone())
                .disabled(making)
                .autofocus()
                .on_change(|s, _| mine(s).asks = Asks::New(None))
                .on_submit(create)
                .build();
            Dialog {
                title: "New skill".into(),
                words: Some(format!("For {whose}. It starts from a template you then edit.")),
                body: vec![typed],
                foot: vec![
                    cancel("Cancel").into(),
                    go(if making { "Creating…" } else { "Create" }, making, !name.is_empty(), Kind::Primary, create),
                ],
                width: 520.0,
            }
        }
        Asks::Install(error) => {
            let going = it.is(INSTALL).is_some();
            let source = field(cx, SOURCE, "Source", &it.source, |s| &mut mine(s).source)
                .placeholder("vercel-labs/agent-skills")
                .describe("owner/repo, owner/repo@skill, a GitHub URL (…/tree/<branch>/<folder> too) or a git URL.")
                .disabled(going)
                .autofocus()
                .on_submit(install)
                .build();
            let only = field(cx, "skills.only", "Only this skill", &it.only, |s| &mut mine(s).only)
                .placeholder("web-design-guidelines")
                .describe("Leave empty for every skill the source has.")
                .disabled(going)
                .on_submit(install)
                .build();
            let mut body = vec![source, only];
            body.extend(error.iter().map(|why| notice(cx, Tone::Danger, why, None)));
            let can = !it.source.text.trim().is_empty();
            Dialog {
                title: "Install skills".into(),
                words: Some(format!(
                    "Into {whose}, fixed at the version fetched now. Nothing updates on its own: use Update to get a \
                     newer version."
                )),
                body,
                foot: vec![
                    cancel(if going { "Close" } else { "Cancel" }).into(),
                    go(if going { "Installing…" } else { "Install" }, going, can, Kind::Primary, install),
                ],
                width: 520.0,
            }
        }
        Asks::Delete(name, error) => {
            let says = match place {
                Some(_) => {
                    "It goes with its history. The lead's next session doesn't get it, though it may save a new one \
                     if it works the task out again."
                }
                None => "It goes with its history. Agents that start after this don't get it.",
            };
            Dialog {
                title: format!("Delete {name}?"),
                words: Some(says.into()),
                body: error.iter().map(|why| notice(cx, Tone::Danger, why, None)).collect(),
                foot: vec![
                    cancel("Keep it").disabled(deletes).into(),
                    go("Delete", deletes, true, Kind::Danger, delete),
                ],
                width: 520.0,
            }
        }
    };
    Some(kit::dialog(cx, "skills.asks", d, close))
}
