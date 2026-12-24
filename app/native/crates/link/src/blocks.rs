//! What a lead sends besides words: tables, charts, changes, cards. Read from the hub's JSON into what the window draws;
//! a block this build can't draw is none, and its words stand in for it.

use std::borrow::Cow;

use crate::json::Json;
use crate::model::{File, Image};

/// The block schema this build reads (the hub's `BLOCK_VERSION`).
const VERSION: u64 = 1;

/// What a lead sends besides words (`ChatBlock` in today's contracts, version 1).
#[derive(Clone, Debug, PartialEq)]
pub enum Block {
    Table {
        title: String,
        columns: Vec<String>,
        rows: Vec<Vec<String>>,
    },
    Chart {
        kind: ChartKind,
        title: String,
        unit: String,
        x: Vec<String>,
        series: Vec<(String, Vec<Option<f64>>)>,
        stacked: bool,
        horizontal: bool,
    },
    /// `patch` holds each file's hunks, unified.
    Diff {
        title: String,
        files: Vec<DiffFile>,
    },
    Pr {
        repo: String,
        number: u64,
        title: String,
        /// open, merged, closed, draft; empty while unknown.
        state: String,
        /// It stands for the changes themselves: they open there.
        changes: bool,
    },
    Agent {
        id: String,
        title: String,
        /// The hub's word: working, done, failed, waiting, queued…
        state: String,
    },
    Checklist {
        title: String,
        items: Vec<CheckItem>,
    },
    Image {
        image: Image,
        caption: String,
    },
    File {
        file: File,
        caption: String,
    },
    /// An agent's running page, opened through the workspace by the link's `name`; `port` 0 while unknown.
    Preview {
        name: String,
        port: u32,
        label: String,
    },
    /// Buttons, each answering with its own words as a `Send`; empty is Approve and Deny.
    Ask {
        question: String,
        options: Vec<String>,
        answered: Option<String>,
    },
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ChartKind {
    #[default]
    Line,
    Area,
    Bar,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct DiffFile {
    pub path: String,
    pub added: u32,
    pub removed: u32,
    pub patch: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct CheckItem {
    pub text: String,
    pub done: bool,
    /// Being worked on now.
    pub active: bool,
}

/// The block, when this build can draw it: a kind and version it knows, with the fields its drawing reads.
pub fn read(b: Json<'_>) -> Option<Block> {
    if b.get("v")?.u64()? != VERSION {
        return None;
    }
    let text = |key: &str| word(b, key).map(Cow::into_owned).unwrap_or_default();
    let strings = |j: Json<'_>| -> Option<Vec<String>> {
        j.items()?.map(|s| s.str().map(Cow::into_owned)).collect()
    };
    let title = text("title");
    Some(match &*word(b, "kind")? {
        "table" => Block::Table {
            title,
            columns: strings(b.get("columns")?)?,
            rows: b
                .get("rows")?
                .items()?
                .map(strings)
                .collect::<Option<_>>()?,
        },
        "chart" => {
            let x = strings(b.get("x")?)?;
            let series: Vec<(String, Vec<Option<f64>>)> = b
                .get("series")?
                .items()?
                .map(|s| {
                    let values: Vec<_> = s.get("values")?.items()?.map(|v| v.f64()).collect();
                    let name = word(s, "name").unwrap_or_default().into_owned();
                    (values.len() == x.len()).then_some((name, values))
                })
                .collect::<Option<_>>()?;
            if x.is_empty() || series.is_empty() {
                return None;
            }
            let yes = |key: &str| b.get(key).and_then(Json::bool) == Some(true);
            Block::Chart {
                kind: match word(b, "chart").as_deref() {
                    Some("bar") => ChartKind::Bar,
                    Some("area") => ChartKind::Area,
                    _ => ChartKind::Line,
                },
                title,
                unit: text("unit"),
                stacked: yes("stacked"),
                horizontal: yes("horizontal"),
                x,
                series,
            }
        }
        "diff" => match (b.get("files"), b.get("pr")) {
            (Some(files), None) => Block::Diff {
                title,
                files: files
                    .items()?
                    .map(|f| {
                        let patch = strings(f.get("hunks")?)?.join("\n");
                        let count = |c: char| patch.lines().filter(|l| l.starts_with(c)).count();
                        Some(DiffFile {
                            path: word(f, "path")?.into_owned(),
                            added: count('+') as u32,
                            removed: count('-') as u32,
                            patch,
                        })
                    })
                    .collect::<Option<_>>()?,
            },
            // A pull request's changes: it opens there.
            (None, Some(pr)) => pull(pr, true)?,
            _ => return None,
        },
        "pr" => pull(b, false)?,
        "agent" => match (word(b, "taskId"), b.get("threadRef")) {
            (Some(id), None) => Block::Agent {
                id: id.into_owned(),
                title: String::new(),
                state: String::new(),
            },
            (None, Some(thread)) => Block::Agent {
                id: word(thread, "threadId")?.into_owned(),
                title: String::new(),
                state: String::new(),
            },
            _ => return None,
        },
        "checklist" => Block::Checklist {
            title,
            items: b
                .get("items")?
                .items()?
                .map(|i| {
                    Some(CheckItem {
                        text: word(i, "text")?.into_owned(),
                        done: i.get("done").and_then(Json::bool) == Some(true),
                        active: i.get("active").and_then(Json::bool) == Some(true),
                    })
                })
                .collect::<Option<_>>()?,
        },
        kind @ ("image" | "file" | "clip") => {
            let number = |key: &str| b.get(key).and_then(Json::u64).unwrap_or(0);
            let (attachment, name) = (word(b, "attachmentId")?.into_owned(), text("name"));
            let caption = text("caption");
            // A clip is a moving picture where the workspace takes no video.
            if kind == "image" || (kind == "clip" && text("mime").starts_with("image/")) {
                Block::Image {
                    image: Image {
                        attachment,
                        name,
                        width: number("width") as u32,
                        height: number("height") as u32,
                    },
                    caption,
                }
            } else {
                Block::File {
                    file: File {
                        attachment,
                        name,
                        bytes: number("bytes"),
                        mime: text("mime"),
                    },
                    caption,
                }
            }
        }
        "preview" => Block::Preview {
            name: word(b, "name")?.into_owned(),
            port: b.get("port").and_then(Json::u64).unwrap_or(0) as u32,
            label: text("label"),
        },
        "ask" => {
            let options = b.get("options").map(strings).unwrap_or(Some(Vec::new()))?;
            if options.is_empty() && b.get("options").is_some() {
                return None;
            }
            Block::Ask {
                question: word(b, "question")?.into_owned(),
                options,
                answered: None,
            }
        }
        _ => return None,
    })
}

fn pull(b: Json<'_>, changes: bool) -> Option<Block> {
    Some(Block::Pr {
        repo: word(b, "repo")?.into_owned(),
        number: b.get("number")?.u64()?,
        title: word(b, "title").unwrap_or_default().into_owned(),
        state: String::new(),
        changes,
    })
}

fn word<'a>(j: Json<'a>, key: &str) -> Option<Cow<'a, str>> {
    j.get(key)?.str()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block(json: &str) -> Option<Block> {
        read(Json::parse_str(&format!(r#"{{"v":1,{json}}}"#)).unwrap())
    }

    #[test]
    fn changes_are_their_own_lines_or_a_pull_requests() {
        let own = block(
            r#""kind":"diff","files":[{"path":"a.ts","hunks":["@@ -1 +1,2 @@\n-a\n+b\n+c"]}]"#,
        );
        let Some(Block::Diff { title, files }) = own else {
            panic!("{own:?}")
        };
        assert_eq!((&*title, files[0].added, files[0].removed), ("", 2, 1));
        let pull = |changes| Block::Pr {
            repo: "a/b".into(),
            number: 4,
            title: String::new(),
            state: String::new(),
            changes,
        };
        assert_eq!(
            block(r#""kind":"diff","pr":{"repo":"a/b","number":4}"#),
            Some(pull(true))
        );
        assert_eq!(
            block(r#""kind":"pr","repo":"a/b","number":4"#),
            Some(pull(false))
        );
        assert_eq!(block(r#""kind":"diff""#), None);
    }

    #[test]
    fn a_preview_is_known_by_its_links_name() {
        let shown = Block::Preview {
            name: "a1b2".into(),
            port: 5173,
            label: "The page".into(),
        };
        assert_eq!(
            block(r#""kind":"preview","name":"a1b2","port":5173,"label":"The page""#),
            Some(shown)
        );
        let bare = Block::Preview {
            name: "a1b2".into(),
            port: 0,
            label: String::new(),
        };
        assert_eq!(block(r#""kind":"preview","name":"a1b2""#), Some(bare));
        assert_eq!(block(r#""kind":"preview""#), None);
    }

    #[test]
    fn one_newer_or_half_there_is_none() {
        assert_eq!(
            read(Json::parse_str(r#"{"v":2,"kind":"pr","repo":"a/b","number":4}"#).unwrap()),
            None
        );
        assert_eq!(
            block(r#""kind":"chart","x":["a","b"],"series":[{"name":"n","values":[1]}]"#),
            None
        );
        assert_eq!(block(r#""kind":"poll""#), None);
    }
}
