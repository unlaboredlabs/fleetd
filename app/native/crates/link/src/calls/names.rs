//! Who and what a message can name: the bots and teammates behind the composer's `@`, a bot's skills behind its `$`.
//! Each is read when the person starts such a word, so there is nothing to keep up to date here.

use super::Desk;
use super::shown::Shown;
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::{BotId, Mention, Named};
use crate::row::id_json;
use crate::wire;
use crate::wire::{Shape, Wire};

wire! {
    BotIn = "ChatMentionableBot" { machine "machineId": String, project "projectId": String, title "title": String }
    PersonIn = "ChatMentionablePerson" { id "personId": String, name "name": String, avatar "avatar": Option<String> }
    NamesOut = "ChatMentionsOutput" { bots "bots": Vec<BotIn>, people "people": Vec<PersonIn> }
    SkillIn = "SkillSummary" { name "name": String, about "description": String, hidden "shadowedBy": Option<String> }
    SkillsOut = "SkillsListOutput" { skills "skills": Vec<SkillIn> }
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &["chat_mentions", "skills_list"];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    vec![NamesOut::shape(), SkillsOut::shape()]
}

/// The bot in whose chat the word is.
#[derive(Clone, Debug, PartialEq)]
pub enum Ask {
    Names(BotId),
    Skills(BotId),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    Names(BotId, Vec<One>),
    Skills(BotId, Vec<Skill>),
}

/// The bots first, then the people, as the hub sorts them.
#[derive(Clone, Debug, PartialEq)]
pub struct One {
    pub is: Mention,
    /// A person's; a bot's face is in the list of bots.
    pub picture: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Skill {
    pub name: String,
    pub about: String,
}

pub enum Tag {
    Names(BotId),
    Skills(BotId),
}

#[derive(Default)]
pub struct Area {
    names: Shown<BotId>,
    skills: Shown<BotId>,
}

fn names(desk: &mut dyn Desk<Area>, bot: Option<BotId>) {
    if let Some(bot) = bot {
        let input = Obj::new().raw("projectRef", &id_json(&bot)).end();
        desk.call("chat_mentions", &input, CALL_TIMEOUT, Tag::Names(bot));
    }
}

fn skills(desk: &mut dyn Desk<Area>, bot: Option<BotId>) {
    if let Some(bot) = bot {
        let input = Obj::new().raw("projectRef", &id_json(&bot)).end();
        desk.call("skills_list", &input, CALL_TIMEOUT, Tag::Skills(bot));
    }
}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        match ask {
            Ask::Names(bot) => names(desk, self.names.show(Some(bot))),
            Ask::Skills(bot) => skills(desk, self.skills.show(Some(bot))),
        }
    }

    /// Without an answer there is nothing to offer, and the word is sent as it was typed.
    fn answer(
        &mut self,
        desk: &mut dyn Desk<Self>,
        tag: Tag,
        answer: Result<Json<'_>, CallError>,
    ) {
        let answer = answer.ok();
        match tag {
            Tag::Names(bot) => {
                if let Some(out) = answer.and_then(NamesOut::wire) {
                    let bots = out.bots.into_iter().map(|b| One {
                        is: Mention {
                            who: Named::Bot(BotId {
                                machine: b.machine,
                                project: b.project,
                            }),
                            name: b.title,
                        },
                        picture: None,
                    });
                    let people = out.people.into_iter().map(|p| One {
                        picture: p.avatar.map(|a| format!("person/{}/{a}", p.id)),
                        is: Mention {
                            who: Named::Person(p.id),
                            name: p.name,
                        },
                    });
                    desk.say(Heard::Names(bot, bots.chain(people).collect()));
                }
                names(desk, self.names.came());
            }
            Tag::Skills(bot) => {
                if let Some(out) = answer.and_then(SkillsOut::wire) {
                    let used = out.skills.into_iter().filter(|s| s.hidden.is_none());
                    let all = used.map(|s| Skill {
                        name: s.name,
                        about: s.about,
                    });
                    desk.say(Heard::Skills(bot, all.collect()));
                }
                skills(desk, self.skills.came());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calls::trial::Trial;

    #[test]
    fn whom_and_what_a_message_can_name() {
        let bot = BotId {
            machine: "devbox".into(),
            project: "website".into(),
        };
        let mut t = Trial::<Area>::default();
        t.ask(Ask::Names(bot.clone()));
        t.ask(Ask::Skills(bot.clone()));
        t.answer("chat_mentions", r#"{"bots":[{"machineId":"devbox","projectId":"shop","title":"Shop"}],"people":[{"personId":"ada","name":"Ada","avatar":"a1"}]}"#);
        t.answer("skills_list", r#"{"skills":[{"name":"tone","description":"How we write"},{"name":"tone","description":"Older","shadowedBy":"project"}]}"#);
        let [Heard::Names(_, names), Heard::Skills(_, skills)] = &t.table.said[..] else {
            panic!("{:?}", t.table.said)
        };
        let of: Vec<_> = names.iter().map(|n| (n.is.name.as_str(), n.picture.as_deref())).collect();
        assert_eq!(of, [("Shop", None), ("Ada", Some("person/ada/a1"))]);
        assert_eq!(skills.len(), 1);
    }
}
