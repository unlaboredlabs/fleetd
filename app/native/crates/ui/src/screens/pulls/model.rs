//! The list: a bot's pull requests in the order somebody acts on them, with what merges now among them. Today's app's
//! `prs/listModel.ts` and `train/model.ts`; no element is made here.

use std::collections::{HashMap, HashSet};

use link::calls::pulls::{Change, Check, Pull, Row};

use super::words::{self, Hint, Stand, Tone, council, merged, open};

/// The same one however its repo is spelled: hosts don't tell capitals apart.
pub fn same(repo: &str, number: u32) -> (String, u32) {
    (repo.to_lowercase(), number)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stage {
    Rebasing,
    Ci,
    Merging,
}

fn stage(state: &str) -> Option<Stage> {
    match state {
        "rebasing" => Some(Stage::Rebasing),
        "ci" => Some(Stage::Ci),
        "merging" => Some(Stage::Merging),
        _ => None,
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Member {
    pub pull: Pull,
    /// Its title, or its branch while the list doesn't have it.
    pub title: String,
}

/// What merges now on one repo's train: a pull request, or several that go through one CI run together.
#[derive(Clone, Debug, PartialEq)]
pub struct Moving {
    pub repo: String,
    /// Where the one furthest behind is: they move together.
    pub stage: Stage,
    pub members: Vec<Member>,
    /// When it came to this stage.
    pub since: i64,
    /// Its CI passed and it waits for those behind it: the hub's note, from "waiting up to" on.
    pub waiting: Option<String>,
}

/// How the hub's note on one that passed CI and waits begins.
const PASSED: &str = "passed, ";

/// The busiest train first.
pub fn moving(changes: &[Change], rows: &[Row]) -> Vec<Moving> {
    let titles: HashMap<_, _> = rows
        .iter()
        .filter(|r| !r.title.is_empty())
        .map(|r| (same(&r.repo, r.number), &r.title))
        .collect();
    // Only GitHub's train takes several at once; two at work elsewhere are two.
    let train = |c: &Change| {
        let number = if words::github(&c.repo) { 0 } else { c.number };
        same(&c.repo, number)
    };
    let mut trains: Vec<((String, u32), Vec<&Change>)> = Vec::new();
    for c in changes.iter().filter(|c| stage(&c.state).is_some()) {
        let of = train(c);
        match trains.iter_mut().find(|t| t.0 == of) {
            Some(t) => t.1.push(c),
            None => trains.push((of, vec![c])),
        }
    }
    let mut all: Vec<Moving> = trains
        .into_iter()
        .map(|(_, mut of)| {
            of.sort_by_key(|c| (c.position.unwrap_or(u32::MAX), c.created));
            let member = |c: &&Change| Member {
                pull: Pull {
                    repo: c.repo.clone(),
                    number: c.number,
                },
                title: titles
                    .get(&same(&c.repo, c.number))
                    .map_or_else(|| c.branch.clone(), |t| (*t).clone()),
            };
            let at = |s: Stage| of.iter().any(|c| stage(&c.state) == Some(s));
            let waiting = of
                .iter()
                .filter(|c| words::github(&c.repo) && c.state == "ci")
                .filter_map(|c| c.note.as_deref()?.strip_prefix(PASSED))
                .find(|n| n.starts_with("waiting up to "));
            Moving {
                repo: of[0].repo.clone(),
                stage: [Stage::Rebasing, Stage::Ci]
                    .into_iter()
                    .find(|s| at(*s))
                    .unwrap_or(Stage::Merging),
                members: of.iter().map(member).collect(),
                since: of.iter().map(|c| c.updated.0).max().unwrap_or(0),
                waiting: waiting.map(String::from),
            }
        })
        .collect();
    all.sort_by(|a, b| {
        let by = b.members.len().cmp(&a.members.len());
        by.then_with(|| a.repo.cmp(&b.repo))
    });
    all
}

impl Moving {
    pub fn key(&self) -> String {
        let of = &self.members[0].pull;
        format!("moving.{}#{}", of.repo, of.number)
    }

    pub fn word(&self) -> &'static str {
        match self.stage {
            Stage::Rebasing => "Rebasing",
            Stage::Ci if self.waiting.is_some() => "CI passed",
            Stage::Ci => "Running CI",
            Stage::Merging => "Merging",
        }
    }

    /// What the train does at it.
    pub fn line(&self) -> String {
        let n = self.members.len();
        match (self.stage, n) {
            (Stage::Rebasing, 1) => "Bringing it up to date with the base.".into(),
            (Stage::Rebasing, _) => format!("Building one branch from {n} PRs on the base."),
            (Stage::Ci, _) if self.waiting.is_some() => {
                let rest = self.waiting.as_deref().unwrap_or_default();
                format!("CI passed; {rest}, so they land together.")
            }
            (Stage::Ci, 1) => "CI runs on it as it would land.".into(),
            (Stage::Ci, _) => format!("One CI run for all {n}; green, they land together."),
            (Stage::Merging, 1) => "CI passed; it is landing now.".into(),
            (Stage::Merging, _) => format!("CI passed; all {n} land as one commit."),
        }
    }
}

/// A lone one's checks under it, failed first, then running, then passed: the first two whole, the rest while there is
/// room; and how many more there are.
pub fn checks(all: &[Check]) -> (Vec<(&Check, Hint)>, usize) {
    const ROOM: usize = 6;
    let mut lines: Vec<_> = all
        .iter()
        .map(|c| {
            let mut says = words::check_word(c);
            // Passed in a way of its own ("skipped") isn't a pass to celebrate.
            if says.tone == Tone::Done && says.text != "passed" {
                says.tone = Tone::Idle;
            }
            (c, says)
        })
        .collect();
    let order = |t: Tone| match t {
        Tone::Failed => 0,
        Tone::Working => 1,
        Tone::Done => 2,
        _ => 3,
    };
    lines.sort_by(|a, b| {
        let by = order(a.1.tone).cmp(&order(b.1.tone));
        by.then_with(|| a.0.name.cmp(&b.0.name))
    });
    let must = lines.iter().filter(|l| order(l.1.tone) < 2).count();
    let more = lines.len().saturating_sub(ROOM.max(must));
    lines.truncate(lines.len() - more);
    (lines, more)
}

/// What a row says under its title.
pub struct Meta {
    /// Why the train holds it or sent it back, for the hover.
    pub why: Option<String>,
    pub stands: Stand,
    pub checks: Option<Hint>,
    pub review: Option<Hint>,
}

pub fn meta(r: &Row) -> Meta {
    let (open, council) = (open(r), council(r));
    let stands = words::stands(r);
    let review = words::reviews(r, None).filter(|h| {
        // On the train its state already says that it passed review; the workspace's verdict says more.
        open && (r.queue.is_none() || h.tone != Tone::Done || council.is_some())
    });
    // The state says already that they failed or run.
    let said = r
        .queue
        .as_ref()
        .is_some_and(|q| q.state == "ci_failed" || q.state == "ci");
    let checks = r.checks.as_ref().filter(|_| open && !said);
    // A stopped review's hold repeats its why.
    let stopped = council.is_some_and(|c| c.verdict == "needs-you");
    Meta {
        why: words::why(r).filter(|_| open && !stopped),
        stands,
        checks: checks.and_then(words::checks_short),
        review,
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Group {
    Look,
    Line,
    Open,
}

fn group(r: &Row) -> Group {
    let m = meta(r);
    let tones = [
        Some(m.stands.tone),
        m.checks.map(|h| h.tone),
        m.review.map(|h| h.tone),
    ];
    let look = |t: &Tone| matches!(t, Tone::NeedsYou | Tone::Failed);
    if words::waits_on(r.queue.as_ref()).is_some() || tones.iter().flatten().any(look) {
        Group::Look
    } else if r.queue.is_some() {
        Group::Line
    } else {
        Group::Open
    }
}

/// One thing in the list. Rows and cards by their place in what the list is made from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Item {
    Group(&'static str, usize),
    Card(usize),
    Row(usize),
    /// The merged and closed ones, folded under their count until opened.
    Fold(&'static str, usize),
    Nothing,
    /// There are older ones to read.
    More,
}

pub const MERGING: &str = "Merging now";
pub const LINE: &str = "In line";

/// The whole list from top to bottom: those that need a look, what merges now, the line behind it in the train's order,
/// the other open ones, then the merged and closed ones. Nothing at all is an empty list.
pub fn items(rows: &[Row], cards: &[Moving], rest: bool, more: bool) -> Vec<Item> {
    let mut out = Vec::new();
    if rows.is_empty() && cards.is_empty() {
        return out;
    }
    let carded: HashSet<_> = cards
        .iter()
        .flat_map(|c| &c.members)
        .map(|m| same(&m.pull.repo, m.pull.number))
        .collect();
    let (mut look, mut line, mut other, mut done) = (vec![], vec![], vec![], vec![]);
    for (i, r) in rows.iter().enumerate() {
        if !open(r) {
            done.push(i);
        } else if !carded.contains(&same(&r.repo, r.number)) {
            match group(r) {
                Group::Look => look.push(i),
                Group::Line => line.push(i),
                Group::Open => other.push(i),
            }
        }
    }
    line.sort_by_key(|i| {
        let at = rows[*i].queue.as_ref().and_then(|q| q.position);
        at.unwrap_or(u32::MAX)
    });
    let nothing = look.len() + line.len() + other.len() + cards.len() == 0;
    let mut put = |label, of: Vec<usize>| {
        if !of.is_empty() {
            out.push(Item::Group(label, of.len()));
            out.extend(of.into_iter().map(Item::Row));
        }
    };
    put("Needs a look", look);
    if !cards.is_empty() {
        out.push(Item::Group(MERGING, 0));
        out.extend((0..cards.len()).map(Item::Card));
    }
    let mut put = |label, of: Vec<usize>| {
        if !of.is_empty() {
            out.push(Item::Group(label, of.len()));
            out.extend(of.into_iter().map(Item::Row));
        }
    };
    put(LINE, line);
    put("Open", other);
    if nothing {
        out.push(Item::Nothing);
    }
    if !done.is_empty() {
        let all = done.iter().all(|i| merged(&rows[*i]));
        let label = if all { "Merged" } else { "Merged and closed" };
        out.push(Item::Fold(label, done.len()));
        if rest {
            out.extend(done.into_iter().map(Item::Row));
        }
    }
    if more {
        out.push(Item::More);
    }
    out
}
