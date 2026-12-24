//! What is typed and not sent, kept as it is typed: it is there again after a crash, a power cut or an ordinary quit.
//! It stays in the app's own folder, readable by the person only, and never reaches the log.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use link::model::BotId;

type Drafts = BTreeMap<BotId, String>;

fn file(dir: &Path) -> PathBuf {
    dir.join("drafts")
}

pub fn read(dir: &Path) -> Drafts {
    parse(&std::fs::read_to_string(file(dir)).unwrap_or_default())
}

pub fn save(dir: &Path, drafts: &Drafts) {
    let text = write(drafts);
    let contents = (!text.is_empty()).then(|| text.into_bytes());
    super::save(file(dir), contents);
}

/// One draft a line: machine, project, words, with tabs between and `\` before what would break that.
fn write(drafts: &Drafts) -> String {
    let field = |s: &str| {
        s.replace('\\', "\\\\")
            .replace('\n', "\\n")
            .replace('\r', "\\r")
            .replace('\t', "\\t")
    };
    drafts
        .iter()
        .filter(|(_, text)| !text.is_empty())
        .map(|(bot, text)| {
            let fields = [&bot.machine, &bot.project, text].map(|s| field(s));
            fields.join("\t") + "\n"
        })
        .collect()
}

fn parse(text: &str) -> Drafts {
    let plain = |s: &str| {
        let mut out = String::with_capacity(s.len());
        let mut chars = s.chars();
        while let Some(c) = chars.next() {
            out.push(match (c, c == '\\') {
                (_, true) => match chars.next() {
                    Some('n') => '\n',
                    Some('r') => '\r',
                    Some('t') => '\t',
                    Some(other) => other,
                    None => break,
                },
                (c, false) => c,
            });
        }
        out
    };
    text.split('\n')
        .filter_map(|line| {
            let mut fields = line.split('\t').map(plain);
            let bot = BotId {
                machine: fields.next()?,
                project: fields.next()?,
            };
            Some((bot, fields.next()?))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drafts_come_back_as_they_were() {
        let bot = |project: &str| BotId {
            machine: "devbox".into(),
            project: project.into(),
        };
        let words = "two\nlines\r\n\twith \\n and \\ and größer 🚀";
        let drafts = Drafts::from([
            (bot("a"), words.into()),
            (bot("b"), String::new()),
            (bot("c"), "x".into()),
        ]);
        let back = parse(&write(&drafts));
        assert_eq!(back.len(), 2);
        assert_eq!(back[&bot("a")], words);
        assert_eq!(parse("broken"), Drafts::new());
        assert_eq!(write(&Drafts::new()), "");
    }
}
