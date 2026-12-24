//! A bot's skills and the workspace's: the list, one's text and versions, and what a person changes of them.

use std::collections::BTreeSet;
use std::time::Duration;

use super::Desk;
use super::shown::{Shown, unread};
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::{BotId, Trouble};
use crate::row::id_json;
use crate::wire::{Shape, Time, Wire};
use crate::{names, wire};

/// A source is fetched from where it lives first.
const FETCH: Duration = Duration::from_secs(120);

wire! {
    Skill = "SkillSummary" {
        name "name": String,
        origin "origin": Origin,
        about "description": String,
        /// Its folder in the repo, for one that is there.
        path "path": Option<String>,
        files "files": Vec<String>,
        install "install": Option<Install>,
        changed "changed": Option<Version>,
        updated "updatedAt": Option<Time>,
        used "lastUsedAt": Option<Time>,
        off "off": bool,
        /// Another of the same name goes before it.
        shadowed "shadowedBy": Option<Origin>,
    }
    Install = "SkillInstall" { source "source": String, at "ref": String, commit "commit": String }
    Version = "SkillVersion" {
        number "version": u64,
        author "author": Author,
        by "by": String,
        at "at": Time,
        why "why": Option<String>,
    }
    ListOut = "SkillsListOutput" { skills "skills": Vec<Skill>, no_repo "repoUnavailable": Option<String> }
    GetOut = "SkillGetOutput" { text "text": String, versions "versions": Vec<Version> }
    /// Of a saved one and a restored one alike.
    SetOut = "SkillSetOutput" { skill "skill": Skill }
    InstallOut = "SkillInstallOutput" { installed "installed": Vec<Skill> }
    UpdateOut = "SkillUpdateOutput" { updated "updated": bool }
}

names! {
    Origin = "SkillOrigin" { Agents "repo_agents", Claude "repo_claude", Bot "project", Global "global" }
    Author = "SkillAuthor" { Agent "agent", Person "person" }
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &[
    "skill_delete",
    "skill_get",
    "skill_install",
    "skill_off",
    "skill_revert",
    "skill_set",
    "skill_update",
    "skills_list",
];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    vec![
        ListOut::shape(),
        GetOut::shape(),
        SetOut::shape(),
        InstallOut::shape(),
        UpdateOut::shape(),
    ]
}

/// A bot's own, or those every bot gets.
pub type Place = Option<BotId>;

/// One's text: as it is now, or as a version had it.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Of {
    pub origin: String,
    pub name: String,
    pub version: Option<u64>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Ask {
    /// This place's are on show now; asked again, they are read again.
    Show(Place),
    /// Nobody looks at the list any more.
    Leave,
    Read(Place, Of),
    /// `create`: only when there is none of the name yet.
    Set {
        place: Place,
        name: String,
        text: String,
        why: String,
        create: bool,
    },
    Revert(Place, String, u64),
    Off(BotId, String, bool),
    Delete(Place, String),
    /// `only`: one skill of a source that has several; empty: all.
    Install {
        place: Place,
        source: String,
        only: String,
    },
    Update(Place, String),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    List {
        place: Place,
        list: Result<List, Trouble>,
    },
    Text {
        place: Place,
        of: Of,
        text: Result<Text, Trouble>,
    },
    /// An act on the skill of this name is over; an install has none.
    Did {
        name: String,
        out: Result<Did, Trouble>,
    },
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct List {
    pub skills: Vec<Skill>,
    /// Why the repo's own aren't among them.
    pub no_repo: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Text {
    pub text: String,
    /// Newest first.
    pub versions: Vec<Version>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Did {
    /// As this version, when the hub keeps them.
    Saved(Option<u64>),
    Restored(Option<u64>),
    Off(bool),
    Deleted,
    Installed(Vec<String>),
    /// Whether there was anything newer.
    Updated(bool),
}

/// What an act's answer says.
#[derive(Clone, Copy)]
pub enum Says {
    Saved,
    Restored,
    Off(bool),
    Deleted,
    Installed,
    Updated,
}

pub enum Tag {
    List(Place),
    Text(Place, Of),
    Did(String, Says),
}

/// What is on show, and what is on its way.
#[derive(Default)]
pub struct Area {
    list: Shown<Place>,
    text: Shown<(Place, Of)>,
    busy: BTreeSet<String>,
}

fn scope(place: &Place) -> Obj {
    match place {
        Some(bot) => Obj::new()
            .str("scope", "project")
            .raw("projectRef", &id_json(bot)),
        None => Obj::new().str("scope", "global"),
    }
}

fn list(desk: &mut dyn Desk<Area>, place: Option<Place>) {
    if let Some(place) = place {
        let input = Obj::new()
            .maybe(place.as_ref(), |o, bot| o.raw("projectRef", &id_json(bot)))
            .end();
        desk.call("skills_list", &input, CALL_TIMEOUT, Tag::List(place));
    }
}

fn read(desk: &mut dyn Desk<Area>, one: Option<(Place, Of)>) {
    if let Some((place, of)) = one {
        let input = Obj::new()
            .str("origin", &of.origin)
            .maybe(place.as_ref(), |o, bot| o.raw("projectRef", &id_json(bot)))
            .str("name", &of.name)
            .maybe(of.version, |o, v| o.num("version", v))
            .end();
        desk.call("skill_get", &input, CALL_TIMEOUT, Tag::Text(place, of));
    }
}

impl Area {
    /// Reads what is on show again.
    fn reread(&mut self, desk: &mut dyn Desk<Self>) {
        list(desk, self.list.want());
        read(desk, self.text.want());
    }

    /// One thing at a time with each skill: a second press while the first is on its way does nothing.
    fn change(
        &mut self,
        desk: &mut dyn Desk<Self>,
        tool: &str,
        name: String,
        input: Obj,
        says: Says,
    ) {
        let timeout = match says {
            Says::Installed | Says::Updated => FETCH,
            _ => CALL_TIMEOUT,
        };
        if self.busy.insert(name.clone()) {
            desk.call(tool, &input.end(), timeout, Tag::Did(name, says));
        }
    }
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        match ask {
            Ask::Show(place) => list(desk, self.list.show(Some(place))),
            Ask::Leave => {
                self.list.show(None);
                self.text.show(None);
            }
            // A version never changes, so it is read once; the text of now is kept as it is.
            Ask::Read(place, of) if of.version.is_some() => read(desk, Some((place, of))),
            Ask::Read(place, of) => read(desk, self.text.show(Some((place, of)))),
            Ask::Set {
                place,
                name,
                text,
                why,
                create,
            } => {
                let mut input = scope(&place).str("name", &name).str("text", &text);
                if create {
                    input = input.bool("create", true);
                }
                if !why.is_empty() {
                    input = input.str("why", &why);
                }
                self.change(desk, "skill_set", name, input, Says::Saved);
            }
            Ask::Revert(place, name, version) => {
                let input = scope(&place).str("name", &name).num("version", version);
                self.change(desk, "skill_revert", name, input, Says::Restored);
            }
            Ask::Off(bot, name, off) => {
                let input = Obj::new()
                    .raw("projectRef", &id_json(&bot))
                    .str("name", &name)
                    .bool("off", off);
                self.change(desk, "skill_off", name, input, Says::Off(off));
            }
            Ask::Delete(place, name) => {
                let input = scope(&place).str("name", &name);
                self.change(desk, "skill_delete", name, input, Says::Deleted);
            }
            Ask::Install {
                place,
                source,
                only,
            } => {
                let mut input = scope(&place).str("source", &source);
                if !only.is_empty() {
                    input = input.str("skill", &only);
                }
                self.change(desk, "skill_install", String::new(), input, Says::Installed);
            }
            Ask::Update(place, name) => {
                let input = scope(&place).str("name", &name);
                self.change(desk, "skill_update", name, input, Says::Updated);
            }
        }
    }

    fn answer(
        &mut self,
        desk: &mut dyn Desk<Self>,
        tag: Tag,
        answer: Result<Json<'_>, CallError>,
    ) {
        match tag {
            Tag::List(place) => {
                let got = answer
                    .and_then(|j| ListOut::wire(j).ok_or_else(unread))
                    .map(|o| List {
                        skills: o.skills,
                        no_repo: o.no_repo,
                    })
                    .map_err(Into::into);
                desk.say(Heard::List { place, list: got });
                list(desk, self.list.came());
            }
            Tag::Text(place, of) => {
                let now = of.version.is_none();
                let text = answer
                    .and_then(|j| GetOut::wire(j).ok_or_else(unread))
                    .map(|o| Text {
                        text: o.text,
                        versions: o.versions,
                    })
                    .map_err(Into::into);
                desk.say(Heard::Text { place, of, text });
                if now {
                    read(desk, self.text.came());
                }
            }
            Tag::Did(name, says) => {
                self.busy.remove(&name);
                let saved = |j| {
                    let skill = SetOut::wire(j).ok_or_else(unread)?.skill;
                    Ok(skill.changed.map(|v| v.number))
                };
                let out = answer
                    .and_then(|j| match says {
                        Says::Saved => saved(j).map(Did::Saved),
                        Says::Restored => saved(j).map(Did::Restored),
                        Says::Off(off) => Ok(Did::Off(off)),
                        Says::Deleted => Ok(Did::Deleted),
                        Says::Installed => {
                            let made = InstallOut::wire(j).ok_or_else(unread)?.installed;
                            Ok(Did::Installed(made.into_iter().map(|s| s.name).collect()))
                        }
                        Says::Updated => {
                            let o = UpdateOut::wire(j).ok_or_else(unread)?;
                            Ok(Did::Updated(o.updated))
                        }
                    })
                    .map_err(Into::into);
                if out == Ok(Did::Deleted) && self.text.on().is_some_and(|(_, of)| of.name == name) {
                    self.text.show(None);
                }
                desk.say(Heard::Did { name, out });
                self.reread(desk);
            }
        }
    }

    fn event(&mut self, desk: &mut dyn Desk<Self>, kind: &str, _: Json<'_>) {
        if kind == "skills.changed" {
            self.reread(desk);
        }
    }

    fn connected(&mut self, desk: &mut dyn Desk<Self>, _: bool) {
        self.reread(desk);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calls::trial::Trial;

    #[test]
    fn one_is_read_saved_and_deleted() {
        let bot = BotId {
            machine: "devbox".into(),
            project: "website".into(),
        };
        let of = |version| Of {
            origin: "project".into(),
            name: "tone".into(),
            version,
        };
        let mut t = Trial::<Area>::default();
        t.ask(Ask::Read(Some(bot.clone()), of(None)));
        assert_eq!(
            t.answer("skill_get", r#"{"skill":{},"text":"t"}"#),
            r#"{"origin":"project","projectRef":{"machineId":"devbox","projectId":"website"},"name":"tone"}"#
        );
        t.ask(Ask::Read(Some(bot.clone()), of(Some(2))));
        t.answer("skill_get", r#"{"skill":{},"text":"t"}"#);
        t.ask(Ask::Set {
            place: None,
            name: "tone".into(),
            text: "t".into(),
            why: String::new(),
            create: true,
        });
        assert_eq!(
            t.answer("skill_set", r#"{"skill":{"name":"tone","origin":"global","description":"","changed":{"version":3,"author":"person","by":"Ada","at":"2026-10-19T07:00:00Z"}}}"#),
            r#"{"scope":"global","name":"tone","text":"t","create":true}"#
        );
        // The text on show is read again after any change, but not once it is gone.
        let again = t.answer("skill_get", r#"{"skill":{},"text":"t2"}"#);
        assert!(!again.contains("version"));
        t.ask(Ask::Delete(Some(bot), "tone".into()));
        t.answer("skill_delete", r#"{"ok":true}"#);
        assert!(t.table.calls.is_empty());
        let did = t.table.said.into_iter().filter_map(|h| match h {
            Heard::Did { out, .. } => out.ok(),
            _ => None,
        });
        assert_eq!(
            did.collect::<Vec<_>>(),
            [Did::Saved(Some(3)), Did::Deleted]
        );
    }
}
