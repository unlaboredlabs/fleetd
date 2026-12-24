//! A lead's proposal for a new bot (`project_propose`), read from what its approval card shows: all that approving it
//! makes. The same as `app/desktop/src/shared/proposal.ts`.

use super::value::Value;
use super::{By, Now, State};

#[derive(Clone, Debug, PartialEq)]
pub struct Proposal {
    pub title: String,
    /// The repository it is cloned from; none for a bot without one.
    pub repo: Option<String>,
    pub machine: String,
    pub path: String,
    /// The id the new bot will have, which its shape and color come from; none from an older hub.
    pub bot: Option<String>,
}

/// None for one that can't be read, which shows as any change does.
pub fn read(input: &str) -> Option<Proposal> {
    let input = Value::read(input)?;
    let said = |name| input.get(name).and_then(Value::text).map(String::from);
    Some(Proposal {
        title: said("title")?,
        repo: said("repo"),
        machine: said("machineId")?,
        path: said("path")?,
        bot: said("projectId"),
    })
}

/// Where a proposed bot is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stage {
    Waiting,
    /// Approved and being made; its repository may be cloning.
    Creating,
    Created,
    Declined,
    /// Taken back by the lead.
    Withdrawn,
    /// Its turn was over before the person answered.
    Expired,
    Failed,
    /// A card from before bots' ids were reserved: nothing says when its bot is there.
    Approved,
}

impl Stage {
    /// `made`: the bot is in the list of bots already.
    pub fn of(now: &Now, proposal: &Proposal, made: bool) -> Self {
        match now.state {
            State::Ran => Self::Created,
            State::Open => Self::Waiting,
            State::Failed => Self::Failed,
            State::Approved if proposal.bot.is_none() => Self::Approved,
            State::Approved if made => Self::Created,
            State::Approved => Self::Creating,
            _ => match now.by {
                Some(By::Hub) => Self::Expired,
                Some(By::Asker) => Self::Withdrawn,
                Some(By::Person) | None => Self::Declined,
            },
        }
    }

    /// The card's word where its buttons were; empty while it waits. `percent`: how far a clone is.
    pub fn words(self, clones: bool, percent: Option<u8>) -> String {
        match self {
            Self::Creating if !clones => "Creating",
            Self::Creating => return percent.map_or("Cloning".into(), |p| format!("Cloning {p}%")),
            Self::Waiting => "",
            Self::Created => "Created",
            Self::Declined => "Declined",
            Self::Withdrawn => "Withdrawn",
            Self::Expired => "Expired",
            Self::Failed => "Not created",
            Self::Approved => "Approved",
        }
        .into()
    }
}

/// How far a whole clone is, never less than `seen`, the farthest so far; none until git counts. Git counts each part
/// of a clone from 0 again; these are each part's share of the whole.
pub fn clone_percent(phase: &str, percent: Option<f64>, seen: Option<u8>) -> Option<u8> {
    let (from, to) = match phase {
        "receiving" => (0.0, 80.0),
        "resolving" => (80.0, 92.0),
        "checking_out" => (92.0, 99.0),
        "inspecting" => (99.0, 99.0),
        _ => return seen,
    };
    let at = from + (to - from) * percent.unwrap_or(0.0).clamp(0.0, 100.0) / 100.0;
    Some(seen.unwrap_or(0).max(at as u8))
}

/// A repository as a person reads it: its path, and where it is when that isn't GitHub.
pub fn repo_text(repo: &str) -> String {
    if let Some(path) = repo.strip_prefix("git.cafe/") {
        format!("{path} on GitCafe")
    } else if let Some(path) = repo.strip_prefix("origin.cursor.com/") {
        format!("{path} on Origin")
    } else {
        repo.into()
    }
}

/// What the card's Details list: why the bot wasn't made, if it wasn't, then all that Create makes. `computer`: its
/// name, for its id. While it waits that is where it would start now; Create takes another when that one is offline.
pub fn details(
    made: &Proposal,
    computer: &str,
    stage: Stage,
    why: Option<&str>,
) -> Vec<(&'static str, String)> {
    let mut rows = Vec::new();
    if let Some(why) = why.filter(|w| !w.is_empty()) {
        rows.push(("Problem", why.to_string()));
    }
    rows.push(("Name", made.title.clone()));
    if let Some(repo) = &made.repo {
        rows.push(("Repository", repo_text(repo)));
    }
    rows.push(("Folder", made.path.clone()));
    rows.push((
        if stage == Stage::Waiting {
            "Starts on"
        } else {
            "Computer"
        },
        computer.to_string(),
    ));
    rows.push(("Open to", "Everyone in this workspace".to_string()));
    rows
}

#[cfg(test)]
mod tests {
    use super::{Stage, clone_percent, details, read, repo_text};

    const GARDEN: &str = r#"{"machineId":"devbox","path":"/home/dev/garden","repo":null,"title":"Garden","projectId":"b9"}"#;

    #[test]
    fn reads_the_reserved_id_and_none_from_an_older_hub() {
        let made = read(GARDEN).unwrap();
        assert_eq!(
            (made.bot.as_deref(), made.repo.as_deref(), &*made.machine),
            (Some("b9"), None, "devbox")
        );
        assert_eq!(
            read(&GARDEN.replace(r#","projectId":"b9""#, ""))
                .unwrap()
                .bot,
            None
        );
        assert_eq!(read(r#"{"title":"Garden"}"#), None);
    }

    #[test]
    fn says_how_far_a_clone_is_only_when_it_knows() {
        assert_eq!(Stage::Creating.words(true, Some(42)), "Cloning 42%");
        assert_eq!(Stage::Creating.words(true, None), "Cloning");
        assert_eq!(Stage::Creating.words(false, Some(42)), "Creating");
        assert_eq!(Stage::Waiting.words(false, None), "");
    }

    #[test]
    fn counts_a_clone_as_one_never_backwards() {
        assert_eq!(clone_percent("starting", Some(100.0), None), None);
        let mut seen = None;
        let steps = [
            ("receiving", Some(50.0)),
            ("receiving", Some(100.0)),
            ("resolving", None),
            ("resolving", Some(50.0)),
            ("checking_out", Some(100.0)),
            ("inspecting", None),
            ("receiving", Some(5.0)),
        ];
        let all = steps.map(|(phase, percent)| {
            seen = clone_percent(phase, percent, seen);
            seen.unwrap()
        });
        assert_eq!(all, [40, 80, 80, 86, 99, 99, 99]);
    }

    #[test]
    fn lists_all_that_will_be_made_with_no_empty_facts() {
        let mut made = read(GARDEN).unwrap();
        let labels =
            |rows: Vec<(&'static str, String)>| rows.into_iter().map(|r| r.0).collect::<Vec<_>>();
        assert_eq!(
            labels(details(&made, "Devbox", Stage::Waiting, None)),
            ["Name", "Folder", "Starts on", "Open to"]
        );
        made.repo = Some("git.cafe/acme/shop".into());
        let rows = details(&made, "Devbox", Stage::Failed, Some("No space."));
        assert_eq!(rows[2].1, "acme/shop on GitCafe");
        assert_eq!(
            labels(rows),
            [
                "Problem",
                "Name",
                "Repository",
                "Folder",
                "Computer",
                "Open to"
            ]
        );
        assert_eq!(repo_text("acme/shop"), "acme/shop");
    }
}
