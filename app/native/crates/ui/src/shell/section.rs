//! A section of the person's own: named in a dialog, moved and removed from its label's menu.

use std::hash::{BuildHasher, RandomState};

use link::model::{BotId, HIDDEN, Section};
use rune::{Cx, El, TextEdit, Tx};

use super::place;
use crate::State;
use crate::icons;
use crate::kit::{self, Dialog, Item, Kind, Toast, button, item};

const NAME_MAX: usize = 40;
const SECTIONS_MAX: usize = 50;

pub struct Naming {
    of: Of,
    /// Its name until now, or the bot that moves into a new one.
    was: String,
    edit: TextEdit,
}

enum Of {
    New(BotId),
    Old(String),
}

pub fn new(s: &mut State, bot: BotId, title: &str) {
    let alone = |x: &Section| x.bots == [bot.clone()];
    if s.sections.iter().filter(|x| !alone(x)).count() >= SECTIONS_MAX {
        let title = format!("Up to {SECTIONS_MAX} sections");
        s.toast = Some(Toast::new(title, "Remove one to make another."));
        return;
    }
    s.shell.naming = Some(Naming {
        of: Of::New(bot),
        was: title.into(),
        edit: TextEdit::new(""),
    });
}

pub fn menu(s: &State, id: &str) -> Vec<Item> {
    let shown = place::own_shown(s);
    let at = shown.iter().position(|x| x == id).unwrap_or(0);
    let name = s
        .sections
        .iter()
        .find(|x| x.id == id)
        .map(|x| x.name.clone());
    let name = name.unwrap_or_default();
    let own = || id.to_string();
    let (rename, up, down, remove) = (own(), own(), own(), own());
    vec![
        item("Rename…", move |s, _| {
            s.shell.naming = Some(Naming {
                of: Of::Old(rename.clone()),
                was: name.clone(),
                edit: TextEdit::new(&name),
            });
        })
        .icon(&icons::PENCIL)
        .into(),
        item("Move up", move |s, tx| {
            place::reorder(s, &up, at.saturating_sub(1));
            tx.animated();
        })
        .icon(&icons::ARROW_UP)
        .disabled(at == 0)
        .into(),
        item("Move down", move |s, tx| {
            place::reorder(s, &down, at + 1);
            tx.animated();
        })
        .icon(&icons::ARROW_DOWN)
        .disabled(at + 1 >= shown.len())
        .into(),
        Item::Line,
        item("Remove section", move |s, tx| {
            let rest = s.sections.iter().filter(|x| x.id != remove);
            let rest = rest.cloned().collect();
            place::set_sections(s, rest);
            tx.animated();
        })
        .icon(&icons::TRASH_2)
        .into(),
    ]
}

fn problem(s: &State, n: &Naming) -> Option<String> {
    let name = n.edit.text.trim();
    let length = name.chars().count();
    if length > NAME_MAX {
        return Some(format!(
            "Keep it to {NAME_MAX} characters: this one has {length}"
        ));
    }
    let own = |x: &Section| matches!(&n.of, Of::Old(id) if *id == x.id);
    let taken = |x: &Section| x.id != HIDDEN && x.name == name && !own(x);
    s.sections
        .iter()
        .any(taken)
        .then(|| format!("You already have a section named “{name}”"))
}

fn ready(s: &State, n: &Naming) -> bool {
    let name = n.edit.text.trim();
    !name.is_empty() && problem(s, n).is_none() && !(matches!(n.of, Of::Old(_)) && name == n.was)
}

fn save(s: &mut State, tx: &mut Tx) {
    let Some(n) = s.shell.naming.take() else {
        return;
    };
    if !ready(s, &n) {
        s.shell.naming = Some(n);
        return;
    }
    let name = n.edit.text.trim().to_string();
    let mut all = s.sections.clone();
    match n.of {
        Of::New(bot) => {
            for section in &mut all {
                section.bots.retain(|b| *b != bot);
            }
            all.push(Section {
                id: new_id(),
                name,
                bots: vec![bot],
            });
            all.retain(|x| !x.bots.is_empty());
        }
        Of::Old(id) => {
            for section in all.iter_mut().filter(|x| x.id == id) {
                section.name.clone_from(&name);
            }
        }
    }
    place::set_sections(s, all);
    tx.animated();
}

/// A random UUID, as today's app names a section.
fn new_id() -> String {
    let mut n = [0; 2].map(|_: u8| RandomState::new().hash_one(crate::now()));
    n[0] = n[0] & !0xf000 | 0x4000;
    n[1] = n[1] & !(0b11 << 62) | 0b10 << 62;
    format!(
        "{:08x}-{:04x}-{:04x}-{:04x}-{:012x}",
        n[0] >> 32,
        n[0] >> 16 & 0xffff,
        n[0] & 0xffff,
        n[1] >> 48,
        n[1] & 0xffff_ffff_ffff
    )
}

pub fn dialog(s: &State, cx: &mut Cx<State>) -> Option<El> {
    let n = s.shell.naming.as_ref()?;
    let (title, words, done) = match &n.of {
        Of::New(_) => (
            "New section".to_string(),
            format!(
                "{} moves into it. Sections are yours: nobody else sees them.",
                n.was
            ),
            "Create",
        ),
        Of::Old(_) => (
            format!("Rename {}", n.was),
            "Its chats stay in it.".to_string(),
            "Rename",
        ),
    };
    let field = kit::field::field(cx, "section.name", "Name", &n.edit, |s| {
        match &mut s.shell.naming {
            Some(n) => &mut n.edit,
            None => &mut s.shell.spare,
        }
    })
    .error(problem(s, n))
    .autofocus()
    .on_submit(save)
    .build();
    let close = |s: &mut State, _: &mut Tx| s.shell.naming = None;
    Some(kit::dialog(
        cx,
        "section",
        Dialog {
            title,
            words: Some(words),
            body: vec![field],
            foot: vec![
                button(cx, "section.cancel", "Cancel", Kind::Secondary, close).into(),
                button(cx, "section.save", done, Kind::Primary, save)
                    .disabled(!ready(s, n))
                    .into(),
            ],
            width: 420.0,
        },
        close,
    ))
}
