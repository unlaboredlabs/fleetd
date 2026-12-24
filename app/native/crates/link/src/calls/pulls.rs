//! Pull requests, their reviews and changes, and what the merge train is moving.
//!
//! The window says what is on show (`Ask::Watch`, `Ask::Open`), and this reads it, reads it again when the hub says it
//! moved, and never asks twice for what is already on its way. What was read is the window's to keep: a file's diff
//! comes a page at a time and is one text per page, so a change of many thousand lines costs little more than its
//! letters.

use std::time::Duration;

use super::Desk;
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::BotId;
use crate::row::id_json;
use crate::wire;
use crate::wire::{Shape, Time, Wire};

/// Lines of a diff read at a time.
pub const DIFF_PAGE: u32 = 200;
/// Changes read of each state of the train, the hub's most.
const TRAIN_MOST: u64 = 100;
/// A change in one of these states is what the train moves now; those behind it are in the list already.
const MOVING: [&str; 3] = ["rebasing", "ci", "merging"];

wire! {
    Checks = "ChecksSummary" { state "state": String, failed "failed": u32, passed "passed": u32, pending "pending": u32 }

    Summary = "ReviewSummary" {
        state "state": String,
        done "done": u32,
        needed "needed": u32,
        blocking "blocking": Option<u32>,
        people "people": Option<u32>,
        github "github": Option<String>,
    }

    Writer = "PrAuthor" {
        login "login": Option<String>,
        role "role": Option<String>,
        profile "profile": Option<String>,
        title "title": Option<String>,
    }

    Queue = "PrQueue" {
        state "state": String,
        held_for "heldFor": Option<String>,
        length "length": u32,
        position "position": Option<u32>,
        reason "reason": Option<String>,
        merge_rule "mergeRule": Option<String>,
    }

    Lane = "PrCouncilLane" {
        task "taskId": Option<String>,
        effort "effort": Option<String>,
        company "company": String,
        model "model": String,
        verdict "verdict": String,
    }
    Proof = "PrCouncilProof" { kind "kind": String, command "command": Option<String>, test "test": Option<String>, url "url": Option<String> }
    Finding = "PrCouncilFinding" {
        bucket "bucket": String,
        state "state": Option<String>,
        claim "claim": String,
        by "by": String,
        after "after": Option<String>,
        at "at": Option<String>,
        path "path": Option<String>,
        line "line": Option<u32>,
        proof "proof": Option<Proof>,
        task "taskId": Option<String>,
    }
    Choice = "PrCouncilChoice" { id "id": String, label "label": String }
    Limit = "PrCouncilAsk" { limit "limit": String, why "why": String, revision "revision": Option<String>, choices "choices": Vec<Choice> }
    /// The workspace's one verdict on a pull request.
    Council = "PrCouncil" {
        verdict "verdict": String,
        line "line": String,
        short "short": String,
        round "round": u32,
        rounds "rounds": u32,
        current "current": bool,
        ask "ask": Option<Limit>,
        lanes "lanes": Vec<Lane>,
        findings "findings": Vec<Finding>,
    }

    /// A pull request as the list has it.
    Row = "PrRow" {
        repo "repo": String,
        number "number": u32,
        url "url": String,
        title "title": String,
        state "state": String,
        branch "branch": Option<String>,
        author "author": Writer,
        created "createdAt": Time,
        updated "updatedAt": Time,
        merged "mergedAt": Option<Time>,
        urgent "urgent": bool,
        checks "checks": Option<Checks>,
        review "review": Summary,
        council "council": Option<Box<Council>>,
        queue "queue": Option<Queue>,
    }
    List = "PrListOutput" {
        at "at": Time,
        rows "prs": Vec<Row>,
        host_error "githubError": Option<String>,
        next "nextCursor": Option<String>,
    }

    Check = "PrCheck" {
        name "name": String,
        state "state": String,
        conclusion "conclusion": Option<String>,
        started "startedAt": Option<Time>,
        ended "completedAt": Option<Time>,
        url "url": Option<String>,
    }
    Review = "PrReviewEntry" {
        agent "agent": Option<Writer>,
        login "login": Option<String>,
        at "at": Time,
        verdict "verdict": String,
        current "current": bool,
        blocking "blocking": Option<u32>,
        suggested "nonBlocking": Option<u32>,
        text "text": String,
    }
    Step = "PrQueueStep" { at "at": Time, to "to": String }

    Slot = "ReviewSlot" { model "model": String, effort "effort": String }
    Connection = "AiModelConnection" { name "name": String }
    Model = "AiModel" {
        id "id": String,
        name "name": String,
        company "company": String,
        connection "connection": Option<Connection>,
        effort "defaultEffort": String,
        efforts "efforts": Vec<String>,
        off "off": bool,
        fast "fast": bool,
        refused "refused": Option<String>,
    }
    /// Who reviews it, and who could.
    Assigned = "ReviewAssignment" { head "headSha": String, revision "revision": String, reviewers "reviewers": Vec<Slot>, models "models": Vec<Model> }

    /// A pull request, whole.
    One = "PrGetOutput" {
        row "pr": Row,
        body "body": String,
        base "baseBranch": Option<String>,
        added "additions": Option<u32>,
        removed "deletions": Option<u32>,
        files "changedFiles": Option<u32>,
        checks "checks": Vec<Check>,
        reviews "reviews": Vec<Review>,
        history "history": Vec<Step>,
        assigned "reviewAssignment": Option<Assigned>,
        host_error "githubError": Option<String>,
    }

    File = "PrFile" {
        path "path": String,
        was "previousPath": Option<String>,
        status "status": String,
        added "additions": u32,
        removed "deletions": u32,
        /// Lines there are to read; none when the host shows no diff of it.
        lines "diffLines": Option<u32>,
    }
    Files = "PrFilesOutput" { head "headSha": Option<String>, files "files": Vec<File>, total "total": u32, next "nextOffset": Option<u32> }

    LineIn = "DiffLine" { kind "kind": String, old "old": Option<u32>, new "new": Option<u32>, text "text": String, cut "cut": bool }
    Diff = "PrDiffOutput" { head "headSha": Option<String>, page "lines": Page, total "total": u32, none "noDiff": bool }

    /// One the train moves now.
    Change = "Change" {
        id "changeId": String,
        repo "repo": String,
        number "prNumber": u32,
        branch "branch": String,
        state "state": String,
        position "position": Option<u32>,
        created "createdAt": Time,
        updated "updatedAt": Time,
        note "lastError": Option<String>,
    }
    Changes = "ChangesListOutput" { changes "changes": Vec<Change> }
    Agent = "AgentRow" { id "laneId": String, title "title": String, role "role": String, status "status": String, model "modelName": Option<String>, pr "pr": Option<Pull> }
    /// Which one: its repo as the hub names it, and its number there.
    Pull = "PrRef" { repo "repo": String, number "number": u32 }
    Agents = "AgentsListOutput" { agents "agents": Vec<Agent> }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Same,
    Added,
    Removed,
    Hunk,
}

/// A line of a page: where its words end in the page's text, and its numbers in the old and the new file (0: none).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Line {
    pub kind: Kind,
    /// Longer than the hub sends, and cut.
    pub cut: bool,
    pub old: u32,
    pub new: u32,
    end: u32,
}

/// Lines that follow each other in one file's diff.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Page {
    text: String,
    pub lines: Vec<Line>,
}

impl Page {
    pub fn words(&self, i: usize) -> &str {
        let from = i.checked_sub(1).map_or(0, |p| self.lines[p].end as usize);
        &self.text[from..self.lines[i].end as usize]
    }

    pub fn push(&mut self, kind: Kind, old: u32, new: u32, words: &str, cut: bool) {
        self.text.push_str(words);
        self.lines.push(Line {
            kind,
            cut,
            old,
            new,
            end: self.text.len() as u32,
        });
    }
}

impl Wire for Page {
    fn wire(j: Json<'_>) -> Option<Self> {
        let mut page = Page::default();
        for line in j.items()?.filter_map(LineIn::wire) {
            let kind = match line.kind.as_str() {
                "add" => Kind::Added,
                "del" => Kind::Removed,
                "hunk" => Kind::Hunk,
                _ => Kind::Same,
            };
            let (old, new) = (line.old.unwrap_or(0), line.new.unwrap_or(0));
            page.push(kind, old, new, &line.text, line.cut);
        }
        page.text.shrink_to_fit();
        page.lines.shrink_to_fit();
        Some(page)
    }
    fn shape() -> Shape {
        Vec::<LineIn>::shape()
    }
}

impl Row {
    pub fn pull(&self) -> Pull {
        Pull {
            repo: self.repo.clone(),
            number: self.number,
        }
    }
}

/// Something to read: what it is for, and what its answer is known by.
#[derive(Clone, Debug, PartialEq)]
pub enum Read {
    /// A bot's pull requests: the first page, or the one a `next` named.
    List(BotId, Option<String>),
    /// What the train moves now.
    Train(BotId),
    One(Pull),
    /// The agents of a bot at work on it.
    Agents(BotId, Pull),
    /// Its files from this one on.
    Files(Pull, u32),
    /// A page of a file's diff, from this line on.
    Diff(Pull, String, u32),
}

/// What a person does to one.
#[derive(Clone, Debug, PartialEq)]
pub enum Act {
    /// Ahead of other work, or back to its place.
    Urgent(bool),
    /// One of the choices of a review that stopped at a limit.
    Choose {
        choice: String,
        revision: Option<String>,
    },
    /// Other reviewers than those `head` and `revision` were seen with.
    Reviewers {
        head: String,
        revision: String,
        reviewers: Vec<Slot>,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub enum Ask {
    /// The list of this bot is on show, or none is. It is read now and whenever it changed.
    Watch(Option<BotId>),
    /// This one is on show in its bot, with its changes or without, or none is. The same goes for it.
    Open(Option<(BotId, Pull)>, bool),
    /// These show as cards elsewhere: each is read now unless it was among them, and again when one of them moved.
    Cards(Vec<Pull>),
    Read(Read),
    Act(Pull, Act),
}

/// `Err` is in words to show.
pub type Answer<T> = Result<T, String>;

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {
    List(BotId, Option<String>, Answer<List>),
    Train(BotId, Answer<Vec<Change>>),
    One(Pull, Answer<Box<One>>),
    Agents(Pull, Answer<Vec<Agent>>),
    Files(Pull, u32, Answer<Files>),
    Diff(Pull, String, u32, Answer<Diff>),
    /// The person's act went through, or why it didn't.
    Did(Pull, Act, Answer<()>),
}

pub enum Tag {
    Read(Read),
    /// One of the train's states.
    Train(BotId),
    Act(Pull, Act),
    /// What moved meanwhile may be read.
    Rested,
}

/// Between two reads that the hub's events ask for: a burst of them is one read more.
const REST: Duration = Duration::from_secs(1);

/// What moved and is still to be read.
#[derive(Clone, Copy, Default, PartialEq)]
struct Moved {
    list: bool,
    one: bool,
    changes: bool,
    cards: bool,
}

/// A bot's train while it is read: how many of its states are still to come, and what the others said.
struct Train {
    bot: BotId,
    left: usize,
    have: Vec<Change>,
    failed: Option<String>,
}

#[derive(Default)]
pub struct Area {
    list: Option<BotId>,
    open: Option<(BotId, Pull)>,
    changes: bool,
    cards: Vec<Pull>,
    moved: Moved,
    resting: bool,
    /// On their way, and whether each was wanted again meanwhile.
    flying: Vec<(Read, bool)>,
    /// One of each bot: the person may go on to another while the first is on its way.
    trains: Vec<Train>,
    /// The link was down when something was asked: what is on show is to be read once it is up.
    lost: bool,
}

impl Area {
    /// One on its way isn't asked twice; `moved` since, it goes out again once it is here.
    fn read(&mut self, desk: &mut dyn Desk<Self>, read: Read, moved: bool) {
        if let Some(on) = self.flying.iter_mut().find(|f| f.0 == read) {
            on.1 |= moved;
            return;
        }
        let (tool, input) = match &read {
            Read::List(bot, next) => {
                let input = Obj::new().raw("projectRef", &id_json(bot));
                (
                    "pr_list",
                    input.maybe(next.as_deref(), |o, c| o.str("cursor", c)),
                )
            }
            Read::Train(bot) => {
                self.trains.push(Train {
                    bot: bot.clone(),
                    left: MOVING.len(),
                    have: Vec::new(),
                    failed: None,
                });
                self.flying.push((read.clone(), false));
                // Each state is a read of its own, so that what moves is never cut by how many wait.
                for state in MOVING {
                    let input = Obj::new()
                        .raw("projectRef", &id_json(bot))
                        .str("state", state)
                        .num("limit", TRAIN_MOST)
                        .end();
                    desk.call(
                        "changes_list",
                        &input,
                        CALL_TIMEOUT,
                        Tag::Train(bot.clone()),
                    );
                }
                return;
            }
            Read::One(pull) => ("pr_get", of(pull)),
            Read::Agents(bot, _) => (
                "agents_list",
                Obj::new().raw("projectRef", &id_json(bot)),
            ),
            Read::Files(pull, from) => {
                let from = (*from > 0).then_some(*from);
                (
                    "pr_files",
                    of(pull).maybe(from, |o, n| o.num("offset", n.into())),
                )
            }
            Read::Diff(pull, path, from) => {
                let input = of(pull).str("path", path).num("offset", (*from).into());
                ("pr_diff", input.num("limit", DIFF_PAGE.into()))
            }
        };
        self.flying.push((read.clone(), false));
        desk.call(tool, &input.end(), CALL_TIMEOUT, Tag::Read(read));
    }

    /// It is here; one that was wanted again meanwhile goes out once more.
    fn came(&mut self, desk: &mut dyn Desk<Self>, read: &Read) {
        let Some(i) = self.flying.iter().position(|f| f.0 == *read) else {
            return;
        };
        if self.flying.swap_remove(i).1 {
            self.read(desk, read.clone(), false);
        }
    }

    /// Reads what is on show, of these; `again` what is on its way already.
    fn show(&mut self, desk: &mut dyn Desk<Self>, moved: Moved, again: bool) {
        if let Some(bot) = self.list.clone().filter(|_| moved.list) {
            self.read(desk, Read::List(bot.clone(), None), again);
            if moved.changes {
                self.read(desk, Read::Train(bot), again);
            }
        }
        if let Some((bot, pull)) = self.open.clone().filter(|_| moved.one) {
            self.read(desk, Read::One(pull.clone()), again);
            self.read(desk, Read::Agents(bot, pull.clone()), again);
            if self.changes && moved.changes {
                self.read(desk, Read::Files(pull, 0), again);
            }
        }
        if moved.cards {
            for pull in self.cards.clone() {
                let open = moved.one && self.open.as_ref().is_some_and(|o| o.1 == pull);
                if !open {
                    self.read(desk, Read::One(pull), again);
                }
            }
        }
    }

    /// Now, or with what else moves until the last read has rested.
    fn stir(&mut self, desk: &mut dyn Desk<Self>) {
        if self.moved == Moved::default() || self.resting {
            return;
        }
        self.resting = true;
        desk.later(REST, Tag::Rested);
        let moved = std::mem::take(&mut self.moved);
        self.show(desk, moved, true);
    }
}

const ALL: Moved = Moved {
    list: true,
    one: true,
    changes: true,
    cards: true,
};

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        match ask {
            Ask::Watch(bot) => {
                self.list = bot;
                self.show(desk, Moved { one: false, cards: false, ..ALL }, false);
            }
            Ask::Open(open, changes) => {
                let more = self.open == open && changes && !self.changes;
                let same = self.open == open;
                (self.open, self.changes) = (open, changes);
                match &self.open {
                    // Turned to its changes: only those are new.
                    Some((_, pull)) if more => {
                        let files = Read::Files(pull.clone(), 0);
                        self.read(desk, files, false);
                    }
                    Some(_) if !same => self.show(desk, Moved { list: false, cards: false, ..ALL }, false),
                    _ => {}
                }
            }
            Ask::Cards(cards) => {
                let had = std::mem::replace(&mut self.cards, cards);
                for pull in self.cards.clone() {
                    if !had.contains(&pull) {
                        self.read(desk, Read::One(pull), false);
                    }
                }
            }
            Ask::Read(read) => self.read(desk, read, false),
            Ask::Act(pull, act) => {
                let (tool, input) = match &act {
                    Act::Urgent(on) => ("pr_priority", of(&pull).bool("urgent", *on)),
                    Act::Choose { choice, revision } => {
                        let input = of(&pull).str("choice", choice);
                        let input = input.maybe(revision.as_deref(), |o, r| o.str("revision", r));
                        ("review_choose", input)
                    }
                    Act::Reviewers {
                        head,
                        revision,
                        reviewers,
                    } => {
                        let input = of(&pull).str("headSha", head).str("revision", revision);
                        let input = input.raw("reviewers", &slots(reviewers));
                        ("review_amend", input.bool("confirm", true))
                    }
                };
                desk.call(tool, &input.end(), CALL_TIMEOUT, Tag::Act(pull, act));
            }
        }
    }

    fn answer(
        &mut self,
        desk: &mut dyn Desk<Self>,
        tag: Tag,
        answer: Result<Json<'_>, CallError>,
    ) {
        self.lost |= matches!(&answer, Err(e) if e.code == "offline" || e.code == "disconnected");
        match tag {
            Tag::Read(read) => {
                let heard = match read.clone() {
                    Read::List(bot, next) => Heard::List(bot, next, take(answer)),
                    Read::One(pull) => Heard::One(pull, take(answer).map(Box::new)),
                    Read::Agents(_, pull) => {
                        let mut out = take::<Agents>(answer).map(|all| all.agents);
                        if let Ok(all) = &mut out {
                            let over = |a: &Agent| {
                                matches!(a.status.as_str(), "done" | "failed" | "cancelled")
                            };
                            all.retain(|a| a.pr.as_ref() == Some(&pull) && !over(a));
                        }
                        Heard::Agents(pull, out)
                    }
                    Read::Files(pull, from) => Heard::Files(pull, from, take(answer)),
                    Read::Diff(pull, path, from) => Heard::Diff(pull, path, from, take(answer)),
                    // Each of its states has a tag of its own.
                    Read::Train(_) => return,
                };
                desk.say(heard);
                self.came(desk, &read);
            }
            Tag::Train(bot) => {
                let Some(i) = self.trains.iter().position(|t| t.bot == bot) else {
                    return;
                };
                let train = &mut self.trains[i];
                match take::<Changes>(answer) {
                    Ok(more) => {
                        let have = &mut train.have;
                        more.changes.into_iter().for_each(|c| newer(have, c));
                    }
                    Err(why) => train.failed = Some(why),
                }
                train.left -= 1;
                if train.left == 0 {
                    // One read that failed fails them all: half a train says nothing true.
                    let all = self.trains.swap_remove(i);
                    let all = all.failed.map_or(Ok(all.have), Err);
                    desk.say(Heard::Train(bot.clone(), all));
                    self.came(desk, &Read::Train(bot));
                }
            }
            Tag::Act(pull, act) => {
                let out = answer.map(drop).map_err(|e| words(&e));
                desk.say(Heard::Did(pull.clone(), act, out));
                // What it did shows at once, or what is true instead.
                let on = Moved { changes: false, cards: false, ..ALL };
                self.show(desk, on, true);
                if self.cards.contains(&pull) && self.open.as_ref().is_none_or(|o| o.1 != pull) {
                    self.read(desk, Read::One(pull), true);
                }
            }
            Tag::Rested => {}
        }
    }

    fn event(&mut self, desk: &mut dyn Desk<Self>, kind: &str, event: Json<'_>) {
        let area = kind.split('.').next().unwrap_or_default();
        let (pull, review) = (matches!(area, "change" | "pr"), area == "review");
        if !(pull || review || area == "task") {
            return;
        }
        let here = |bot: &BotId| BotId::wire(event).is_none_or(|of| of == *bot);
        self.moved.list |= self.list.as_ref().is_some_and(here);
        self.moved.one |= self.open.as_ref().is_some_and(|o| here(&o.0));
        self.moved.changes |= pull && (self.moved.list || self.moved.one);
        // Agents say something all the time; a card shows none of it.
        self.moved.cards |= (pull || review) && !self.cards.is_empty();
        self.stir(desk);
    }

    fn connected(&mut self, desk: &mut dyn Desk<Self>, resumed: bool) {
        if std::mem::take(&mut self.lost) || !resumed {
            self.show(desk, ALL, true);
        }
    }

    fn back(&mut self, desk: &mut dyn Desk<Self>, _: Tag) {
        self.resting = false;
        self.stir(desk);
    }
}

const UNREADABLE: &str =
    "The workspace answered something this app can’t read. Update the app.";

fn take<T: Wire>(answer: Result<Json<'_>, CallError>) -> Answer<T> {
    let json = answer.map_err(|e| words(&e))?;
    T::wire(json).ok_or_else(|| UNREADABLE.into())
}

/// Each change once: one that moved between two reads, as it was last.
fn newer(all: &mut Vec<Change>, change: Change) {
    match all.iter_mut().find(|c| c.id == change.id) {
        Some(had) if had.updated < change.updated => *had = change,
        Some(_) => {}
        None => all.push(change),
    }
}

fn of(pull: &Pull) -> Obj {
    Obj::new()
        .str("repo", &pull.repo)
        .num("number", pull.number.into())
}

fn slots(slots: &[Slot]) -> String {
    let one = |s: &Slot| {
        Obj::new()
            .str("model", &s.model)
            .str("effort", &s.effort)
            .end()
    };
    format!("[{}]", slots.iter().map(one).collect::<Vec<_>>().join(","))
}

/// What went wrong and what to do about it, as sentences.
fn words(e: &CallError) -> String {
    let whole = |s: &str| {
        let s = s.trim();
        let end = if s.ends_with(['.', '!', '?']) { "" } else { "." };
        format!("{s}{end}")
    };
    match e.fix.as_deref().filter(|f| !f.trim().is_empty()) {
        Some(fix) => format!("{} {}", whole(&e.message), whole(fix)),
        None => e.message.clone(),
    }
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &[
    "agents_list",
    "changes_list",
    "pr_diff",
    "pr_files",
    "pr_get",
    "pr_list",
    "pr_priority",
    "review_amend",
    "review_choose",
];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    vec![
        List::shape(),
        One::shape(),
        Files::shape(),
        Diff::shape(),
        Changes::shape(),
        Agents::shape(),
    ]
}

#[cfg(test)]
mod tests;
