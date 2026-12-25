//! Models with their settings, saved under a name the chat's `/` offers.

use link::calls::models::{Act, Chip, Effort, Preset, Speed};
use rune::{Cx, El, TextEdit, Tx, row};

use super::row::{boxed, input, select};
use super::settings::parts::{
    Card, Tone, card as titled, entry, list, live, loading, note, notice, said,
};
use super::{act, again, words};
use crate::State as App;
use crate::kit::{self, Item, Kind, Menu, item};
use crate::theme;

const NAME: &str = "ai.preset.name";

#[derive(Clone, PartialEq)]
enum On {
    Add,
    Rename(String),
}

/// The form, while it is open.
#[derive(Default)]
pub struct State {
    on: Option<On>,
    name: TextEdit,
    /// The first model there is until one is chosen.
    model: Option<String>,
    level: Option<Effort>,
    speed: Option<Speed>,
}

fn mine(s: &mut App) -> &mut State {
    &mut s.screens.models.presets
}

fn catalog(s: &App) -> &[Chip] {
    s.screens
        .models
        .read
        .catalog
        .last
        .as_ref()
        .map_or(&[], |c| &c.models)
}

fn chosen(s: &App) -> Option<&Chip> {
    let (all, id) = (catalog(s), s.screens.models.presets.model.as_ref());
    all.iter()
        .find(|m| Some(&m.model) == id)
        .or_else(|| all.first())
}

fn busy(s: &App) -> bool {
    let of = |a: &Act| {
        matches!(
            a,
            Act::AddPreset(_) | Act::RenamePreset(..) | Act::DeletePreset(_)
        )
    };
    s.screens.models.doing.iter().any(of)
}

fn start(s: &mut App, on: On) {
    let was = if let On::Rename(name) = &on {
        name.as_str()
    } else {
        ""
    };
    let name = TextEdit::new(was);
    *mine(s) = State {
        on: Some(on),
        name,
        ..State::default()
    };
    let mine = &mut s.screens.models;
    mine.failed.retain(|(a, _)| {
        !matches!(
            a,
            Act::AddPreset(_) | Act::RenamePreset(..) | Act::DeletePreset(_)
        )
    });
    mine.focus = Some(NAME.into());
}

fn save(s: &mut App) {
    let form = &s.screens.models.presets;
    let name = form.name.text.trim().to_owned();
    if name.is_empty() || busy(s) {
        return;
    }
    let done = match &form.on {
        Some(On::Rename(old)) if *old != name => Act::RenamePreset(old.clone(), name),
        Some(On::Add) => {
            let Some(m) = chosen(s) else { return };
            Act::AddPreset(Preset {
                name,
                model: m.model.clone(),
                level: form.level.clone(),
                speed: form.speed.clone(),
            })
        }
        _ => return,
    };
    act(s, done);
}

/// A field with a menu of all there is to choose from.
fn choose<T: Clone + PartialEq + 'static>(
    cx: &Cx<App>,
    key: &'static str,
    label: &'static str,
    now: T,
    all: Vec<(T, String)>,
    pick: fn(&mut App, T),
) -> El {
    let shown = all
        .iter()
        .find(|(it, _)| *it == now)
        .map_or(String::new(), |(_, w)| w.clone());
    select(cx, key, label, shown, "", false, move |s, _| {
        let (all, now) = (all.clone(), now.clone());
        s.menu = Some(Menu::under(key, label, move |_| {
            let one = |(it, words): &(T, String)| -> Item {
                let to = it.clone();
                item(words.clone(), move |s, _| pick(s, to.clone()))
                    .checked(*it == now)
                    .into()
            };
            all.iter().map(one).collect()
        }));
    })
}

fn form(s: &App, cx: &Cx<App>, on: &On) -> El {
    let t = theme::of(cx);
    let mine = &s.screens.models.presets;
    let busy = busy(s);
    let field = input(t, NAME, "Preset name", "Name", &mine.name, |s| {
        &mut self::mine(s).name
    })
    .max_len(64)
    .on_submit(|s: &mut App, _: &mut Tx| save(s))
    .autofocus();
    let field = boxed(t, field).w(132.0);
    let mut out = row().role("form").items_center().gap(8.0).flex_wrap();
    out = out.child(if busy {
        field.disabled(true).opacity(0.5)
    } else {
        field
    });
    if let Some(m) = chosen(s).filter(|_| *on == On::Add) {
        let all = catalog(s);
        let models = all
            .iter()
            .map(|x| (x.model.clone(), words::name_from(x, all)))
            .collect();
        let to = |s: &mut App, id| {
            let form = self::mine(s);
            (form.model, form.level, form.speed) = (Some(id), None, None);
        };
        out =
            out.child(choose(cx, "ai.preset.model", "Model", m.model.clone(), models, to).w(190.0));
        if !m.levels.is_empty() {
            let mut all = vec![(None, "Default effort".into())];
            all.extend(
                m.levels
                    .iter()
                    .map(|l| (Some(l.clone()), l.as_str().into())),
            );
            let to = |s: &mut App, it| self::mine(s).level = it;
            out = out.child(
                choose(
                    cx,
                    "ai.preset.effort",
                    "Effort",
                    mine.level.clone(),
                    all,
                    to,
                )
                .w(136.0),
            );
        }
        if !m.speeds.is_empty() {
            let mut all = vec![(None, "Standard".into())];
            all.extend(
                m.speeds
                    .iter()
                    .map(|x| (Some(x.clone()), words::speed(x).into())),
            );
            let to = |s: &mut App, it| self::mine(s).speed = it;
            out = out.child(
                choose(cx, "ai.preset.speed", "Speed", mine.speed.clone(), all, to).w(116.0),
            );
        }
    }
    let name = mine.name.text.trim();
    let same =
        matches!(on, On::Rename(old) if old == name) || (*on == On::Add && chosen(s).is_none());
    let send = kit::button(cx, "ai.preset.save", "Save", Kind::Primary, save);
    let send = send
        .busy(busy)
        .disabled(name.is_empty() || same || !live(s));
    let close = |s: &mut App| {
        *self::mine(s) = State::default();
        s.screens.models.failed.clear();
    };
    let cancel = kit::button(cx, "ai.preset.cancel", "Cancel", Kind::Ghost, close).disabled(busy);
    out.child(El::from(send)).child(El::from(cancel))
}

pub fn card(s: &App, cx: &mut Cx<App>) -> Card {
    let mine = &s.screens.models;
    let (catalog, read, on) = (catalog(s), &mine.read, &mine.presets.on);
    let (busy, live) = (busy(s), live(s));
    let mut out = titled(cx, "Presets").reveal("ai.presets");
    out = out.intro("Type / in chat to pick one of your saved models and settings.");
    if on.is_none() {
        let add = kit::button(
            cx,
            "ai.preset.add",
            "Add preset",
            Kind::Secondary,
            |s: &mut App| start(s, On::Add),
        );
        let ready = live && !busy && !catalog.is_empty() && read.presets.last.is_some();
        out = out.aside(add.disabled(!ready));
    }
    let trouble = read
        .presets
        .trouble
        .as_ref()
        .or(read.catalog.trouble.as_ref())
        .filter(|_| live);
    if let Some(why) = trouble {
        let retry = kit::button(cx, "ai.presets.again", "Try again", Kind::Secondary, again);
        out = out.child(notice(
            cx,
            Tone::Danger,
            format!("Couldn't read your presets: {}", said(why)),
            Some(retry.into()),
        ));
    }
    let of = |a: &Act| {
        matches!(
            a,
            Act::AddPreset(_) | Act::RenamePreset(..) | Act::DeletePreset(_)
        )
    };
    out = out.children(
        mine.wrong(of)
            .map(|why| notice(cx, Tone::Danger, said(why), None)),
    );
    if read.catalog.last.is_some() && catalog.is_empty() {
        out = out.child(note(cx, "Connect a model to add a preset."));
    }
    if *on == Some(On::Add) {
        out = out.child(form(s, cx, &On::Add).py(8.0));
    }
    let Some(all) = &read.presets.last else {
        return out.children(trouble.is_none().then(|| loading(cx)));
    };
    if all.is_empty() {
        return out;
    }
    let rows = all.iter().map(|p| {
        let key = format!("ai.preset.{}", p.name);
        let mut row = entry(cx, key.clone(), p.name.clone()).meta(words::preset(catalog, p));
        if read.catalog.last.is_some() && !words::offered(catalog, p) {
            row = row.state("Unavailable", Tone::Quiet);
        }
        let renames = On::Rename(p.name.clone());
        if *on == Some(renames.clone()) {
            return row.below(form(s, cx, &renames)).into();
        }
        let off = busy || on.is_some() || !live;
        let name = p.name.clone();
        let rename = move |s: &mut App| start(s, renames.clone());
        let delete = move |s: &mut App| act(s, Act::DeletePreset(name.clone()));
        let rename = kit::button(cx, format!("{key}.rename"), "Rename", Kind::Ghost, rename);
        let delete = kit::button(cx, format!("{key}.delete"), "Delete", Kind::Ghost, delete);
        row.control(rename.disabled(off))
            .control(delete.disabled(off))
            .into()
    });
    out.child(list("Presets", rows.collect::<Vec<_>>()))
}
