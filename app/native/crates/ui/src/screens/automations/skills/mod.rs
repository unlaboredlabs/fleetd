//! What an agent can be taught: a bot's skills on a page of its settings, and the workspace's among what every bot
//! gets. One opens in the list's place, to be read, changed, turned off, or taken back to a version it had.
//!
//! `tick` says whose are on show. An act is in `doing` by the skill's name until it is answered.

mod list;
mod one;
mod words;

use std::collections::BTreeMap;

use link::calls::skills::{Ask, Did, Heard, List, Of, Origin, Place, Skill, Text, Version};
use link::model::{BotId, Trouble};
use rune::{Cx, El, TextEdit};

use crate::State as App;
use crate::kit::Toast;
use crate::screens::chat::markdown::{self, Block};
use crate::screens::settings::parts::{Kept, Leaf, leaf, note, said};
use crate::screens::settings::{self, Page};

#[derive(Default)]
pub struct State {
    /// Whose the link was told are on show.
    told: Option<Place>,
    /// Whose `list` is, which stays when the page is left.
    of: Option<Place>,
    pub(super) list: Kept<List>,
    one: Option<One>,
    /// Asked for by its name before the list was there.
    wanted: Option<String>,
    asks: Asks,
    doing: BTreeMap<String, (Place, Doing)>,
    /// What came of the last act, and whether it went well.
    echo: Option<(bool, String)>,
    // What is typed: a new one's name, a source and one of its skills, a SKILL.md and why it changed.
    name: TextEdit,
    source: TextEdit,
    only: TextEdit,
    pub(super) draft: TextEdit,
    why: TextEdit,
}

/// The dialog over the page. An error in it is why it is still there.
#[derive(Debug, Default, PartialEq)]
enum Asks {
    #[default]
    Nothing,
    New(Option<String>),
    Install(Option<String>),
    Delete(String, Option<String>),
}

#[derive(Clone, Debug, PartialEq)]
enum Doing {
    Create,
    Install,
    Save(String),
    Restore,
    Off(bool),
    Update,
    Delete,
}

/// The one that is open.
struct One {
    origin: Origin,
    name: String,
    text: Kept<Text>,
    body: Vec<Block>,
    view: View,
    /// The text the draft began from.
    from: String,
    /// The version that is unfolded, and why it couldn't be read.
    picked: Option<u64>,
    lost: Option<String>,
    /// The versions read so far: they never change.
    texts: BTreeMap<u64, String>,
    /// What the picked one changed.
    patch: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum View {
    Read,
    History,
    Edit,
}

/// An install has no name yet.
const INSTALL: &str = "";

impl State {
    fn find(&self, origin: &Origin, name: &str) -> Option<&Skill> {
        let all = &self.list.last.as_ref()?.skills;
        all.iter().find(|x| x.origin == *origin && x.name == name)
    }

    fn is(&self, name: &str) -> Option<&Doing> {
        self.doing.get(name).map(|(_, doing)| doing)
    }

    /// Whether the dialog on show is the one a skill of that name is made in.
    fn names(&self, name: &str) -> bool {
        matches!(self.asks, Asks::New(_)) && words::slug(&self.name.text) == name
    }

    /// Whether the open one has words nobody saved.
    fn unsaved(&self) -> bool {
        let editing = self.one.as_ref().filter(|one| one.view == View::Edit);
        editing.is_some_and(|one| self.draft.text != one.from)
    }
}

impl One {
    fn of(&self, version: Option<u64>) -> Of {
        Of {
            origin: self.origin.as_str().into(),
            name: self.name.clone(),
            version,
        }
    }

    fn versions(&self) -> &[Version] {
        self.text.last.as_ref().map_or(&[], |t| &t.versions)
    }

    /// The one before a version, when it is still kept.
    fn before(&self, version: u64) -> Option<u64> {
        let all = self.versions();
        let at = all.iter().position(|v| v.number == version)?;
        all.get(at + 1).map(|v| v.number)
    }
}

fn mine(s: &mut App) -> &mut State {
    &mut s.screens.automations.skills
}

/// The skills a person changes here: a bot's own on its page, the workspace's on theirs.
fn own(place: &Place) -> Origin {
    if place.is_some() { Origin::Bot } else { Origin::Global }
}

/// Whether an act of this place's page is with the skill of this origin: another may have the same name. The switch is
/// for the workspace's own too.
fn meant(place: &Place, doing: &Doing, origin: &Origin) -> bool {
    *origin == own(place) || (matches!(doing, Doing::Off(_)) && *origin == Origin::Global)
}

/// One act with one skill at a time.
fn act(s: &mut App, name: &str, doing: Doing, ask: impl FnOnce(Place) -> Ask) {
    let mine = mine(s);
    let Some(place) = mine.of.clone() else {
        return;
    };
    if mine.doing.contains_key(name) {
        return;
    }
    mine.echo = None;
    mine.doing.insert(name.into(), (place.clone(), doing));
    s.send(ask(place).into());
}

/// Opens one of the list.
fn opens(s: &mut App, origin: Origin, name: String, view: View) {
    let mine = mine(s);
    let one = One {
        origin,
        name,
        text: Kept::default(),
        body: Vec::new(),
        view,
        from: String::new(),
        picked: None,
        lost: None,
        texts: BTreeMap::new(),
        patch: None,
    };
    (mine.draft, mine.why, mine.echo) = (TextEdit::default(), TextEdit::default(), None);
    mine.one = Some(one);
    read(s);
}

/// Reads the open one as it is now.
fn read(s: &mut App) {
    let mine = mine(s);
    if let (Some(one), Some(place)) = (&mine.one, mine.of.clone()) {
        let ask = Ask::Read(place, one.of(None));
        s.send(ask.into());
    }
}

fn back(s: &mut App) {
    let mine = mine(s);
    (mine.one, mine.echo) = (None, None);
}

/// Unfolds a version, or folds it: what it changed is of two texts, each read once.
fn pick(s: &mut App, version: u64) {
    let mine = mine(s);
    let (Some(one), Some(place)) = (&mut mine.one, mine.of.clone()) else {
        return;
    };
    (one.patch, one.lost) = (None, None);
    if one.picked == Some(version) {
        one.picked = None;
        return;
    }
    one.picked = Some(version);
    let two = [Some(version), one.before(version)];
    let missing = two.into_iter().flatten().filter(|v| !one.texts.contains_key(v));
    let asks: Vec<_> = missing.map(|v| Ask::Read(place.clone(), one.of(Some(v)))).collect();
    compare(one);
    asks.into_iter().for_each(|ask| s.send(ask.into()));
}

fn compare(one: &mut One) {
    let Some(version) = one.picked else { return };
    let before = one.before(version).map(|v| one.texts.get(&v));
    let old = match before {
        Some(None) => return,
        Some(Some(old)) => old,
        None => "",
    };
    if let Some(new) = one.texts.get(&version) {
        one.patch = Some(words::patch(old, new));
    }
}

/// Opens one by its name, from where it is spoken of.
pub fn open(s: &mut App, bot: BotId, name: &str) {
    let place = Some(bot.clone());
    settings::open_bot(s, bot, Page::Skills);
    let mine = mine(s);
    if mine.of.as_ref() != Some(&place) {
        (mine.list, mine.of) = (Kept::default(), Some(place));
    }
    mine.one = None;
    mine.wanted = Some(name.into());
    // A page that comes on show reads its list first.
    if mine.told == mine.of {
        wanted(s);
    }
}

fn wanted(s: &mut App) {
    let mine = mine(s);
    let (Some(list), Some(name)) = (&mine.list.last, &mine.wanted) else {
        return;
    };
    // The one that is used, of several.
    let there = list.skills.iter().find(|x| x.name == *name && x.shadowed.is_none());
    let origin = there.map_or(Origin::Bot, |x| x.origin.clone());
    let name = name.clone();
    mine.wanted = None;
    opens(s, origin, name, View::Read);
}

/// Whose are to be on show.
fn shown(s: &App) -> Option<Place> {
    let settings = &s.screens.settings;
    match settings.page {
        Page::Skills if settings.open => settings::bot_id(s).map(Some),
        Page::BotDefaults if settings.open => Some(None),
        _ => None,
    }
}

pub(super) fn tick(s: &mut App) {
    let want = shown(s);
    let mine = mine(s);
    if want == mine.told {
        return;
    }
    mine.told = want.clone();
    (mine.asks, mine.echo) = (Asks::Nothing, None);
    let Some(place) = want else {
        // What was typed is still there when the page is opened again.
        if !mine.unsaved() {
            mine.one = None;
        }
        mine.wanted = None;
        return s.send(Ask::Leave.into());
    };
    if mine.of.as_ref() != Some(&place) {
        (mine.list, mine.of, mine.one) = (Kept::default(), Some(place.clone()), None);
    }
    s.send(Ask::Show(place).into());
    read(s);
}

pub(super) fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
    shown(s).and_then(|_| list::dialog(s, cx))
}

/// What the link says.
pub(crate) fn heard(s: &mut App, heard: Heard) {
    let mine = mine(s);
    match heard {
        Heard::List { place, list } => {
            if mine.of.as_ref() == Some(&place) {
                mine.list.heard(list);
                wanted(s);
            }
        }
        Heard::Text { place, of, text } => {
            let on = mine.of.as_ref() == Some(&place);
            let on = mine.one.as_mut().filter(|one| on && one.of(of.version) == of);
            if let Some(one) = on {
                read_one(one, &mut mine.draft, of.version, text);
            }
        }
        Heard::Did { name, out } => {
            if let Some((place, doing)) = mine.doing.remove(&name) {
                let on = mine.of.as_ref() == Some(&place);
                match out {
                    Ok(out) if on => did(s, &place, name, out, &doing),
                    Ok(_) => {}
                    Err(why) => failed(s, &place, name, &doing, said(&why), on),
                }
            }
        }
    }
}

fn read_one(one: &mut One, draft: &mut TextEdit, version: Option<u64>, text: Result<Text, Trouble>) {
    match (version, text) {
        (None, text) => {
            one.text.heard(text);
            let Some(now) = &one.text.last else { return };
            one.body = markdown::read(words::body(&now.text));
            // Nothing typed yet: the editor has what is newest.
            if draft.text == one.from && now.text != one.from {
                *draft = TextEdit::new(&now.text);
                one.from.clone_from(&now.text);
            }
        }
        (Some(v), Ok(text)) => {
            one.texts.insert(v, text.text);
            compare(one);
        }
        (Some(_), Err(why)) => one.lost = Some(said(&why)),
    }
}

/// Its text as it now is, before it is read again.
fn becomes(one: &mut One, text: String) {
    one.body = markdown::read(words::body(&text));
    one.from.clone_from(&text);
    if let Some(now) = &mut one.text.last {
        now.text = text;
    }
}

fn did(s: &mut App, place: &Place, name: String, out: Did, doing: &Doing) {
    let mine = mine(s);
    let origin = own(place);
    let skills = mine.list.last.iter_mut().flat_map(|l| &mut l.skills);
    let open = mine.one.is_some();
    let one = mine.one.as_mut().filter(|one| one.name == name && meant(place, doing, &one.origin));
    let elsewhere = open && one.is_none();
    let numbered = |said: &str, v: Option<u64>| v.map(|v| format!("{said} as version {v}."));
    let says = match out {
        Did::Saved(_) if *doing == Doing::Create => {
            if let Some(list) = &mut mine.list.last {
                list.skills.push(made(origin.clone(), name.clone()));
            }
            // It starts from a template to be edited, unless its dialog was left meanwhile.
            if mine.names(&name) {
                mine.asks = Asks::Nothing;
                return opens(s, origin, name, View::Edit);
            }
            format!("{name} is made: open it to write its steps.")
        }
        Did::Saved(v) => {
            if let (Some(one), Doing::Save(text)) = (one, doing) {
                becomes(one, text.clone());
                one.view = View::Read;
            }
            numbered("Saved", v).unwrap_or("Saved. New sessions get it.".into())
        }
        Did::Restored(v) => {
            if let Some(one) = one {
                (one.picked, one.patch) = (None, None);
            }
            numbered("Restored", v).unwrap_or("Restored.".into())
        }
        Did::Off(off) => {
            skills.filter(|x| x.name == name && meant(place, doing, &x.origin)).for_each(|x| x.off = off);
            let says = if off { "Off: its next session doesn't get it." } else { "On: its next session gets it." };
            says.into()
        }
        Did::Deleted => {
            if matches!(&mine.asks, Asks::Delete(of, _) if *of == name) {
                mine.asks = Asks::Nothing;
            }
            mine.one.take_if(|one| one.name == name && one.origin == origin);
            if let Some(list) = &mut mine.list.last {
                list.skills.retain(|x| x.name != name || x.origin != origin);
            }
            return;
        }
        Did::Installed(names) => {
            if matches!(mine.asks, Asks::Install(_)) {
                mine.asks = Asks::Nothing;
            }
            let names = names.join(", ");
            format!("Installed {names}, fixed at the version fetched. Agents get it from their next start.")
        }
        Did::Updated(true) => "Updated to the newest commit.".into(),
        Did::Updated(false) => "Already at the newest commit.".into(),
    };
    // What names no skill is for the one it is of: not under another opened since.
    if !elsewhere || matches!(doing, Doing::Create | Doing::Install) {
        mine.echo = Some((true, says));
    }
}

/// A new one until the list is read again.
fn made(origin: Origin, name: String) -> Skill {
    Skill {
        name,
        origin,
        about: String::new(),
        path: None,
        files: Vec::new(),
        install: None,
        changed: None,
        updated: None,
        used: None,
        off: false,
        shadowed: None,
    }
}

/// `on`: its page is still there to say so.
fn failed(s: &mut App, place: &Place, name: String, doing: &Doing, why: String, on: bool) {
    let mine = mine(s);
    let on = on && mine.told.is_some();
    let names = mine.names(&name);
    let its = mine.one.as_ref().is_none_or(|one| one.name == name && meant(place, doing, &one.origin));
    match (&mut mine.asks, doing) {
        (Asks::New(error), Doing::Create) if on && names => *error = Some(why),
        (Asks::Install(error), Doing::Install) if on => *error = Some(why),
        (Asks::Delete(of, error), Doing::Delete) if on && *of == name => *error = Some(why),
        // Said where the person looks: on the open one, or on the list for what isn't of one.
        _ if on && its => mine.echo = Some((false, why)),
        _ => {
            let title = match doing {
                Doing::Create => format!("“{name}” isn't made"),
                Doing::Install => "Nothing is installed".into(),
                Doing::Save(_) => format!("“{name}” isn't saved"),
                _ => format!("“{name}” isn't changed"),
            };
            s.toast = Some(Toast::new(title, why).bad());
        }
    }
}

/// The skills of the open bot, as a page of Settings.
pub fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    let Some(bot) = settings::bot_id(s) else {
        return leaf().child(note(cx, "Skills belong to a bot: make one first."));
    };
    opened(s, cx).unwrap_or_else(|| leaf().child(list::card(s, cx, &Some(bot))))
}

/// The workspace's own, a card among what every bot gets. That page shows `opened` in its place when one is.
pub fn every_bot(s: &App, cx: &mut Cx<App>) -> Vec<El> {
    vec![list::card(s, cx, &None)]
}

/// The one that is open on the page on show.
pub fn opened(s: &App, cx: &mut Cx<App>) -> Option<Leaf> {
    let mine = &s.screens.automations.skills;
    let one = mine.one.as_ref()?;
    let place = shown(s)?;
    (mine.of.as_ref() == Some(&place)).then(|| one::page(s, cx, &place, one))
}
