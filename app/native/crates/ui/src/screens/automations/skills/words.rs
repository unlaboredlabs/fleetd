//! What a skill's place, state and versions are called, the name one may have, and what a version changed.

use std::fmt::Write;

use link::calls::skills::{Author, Origin, Skill, Version};

use crate::words;

pub(super) fn origin(o: &Origin) -> &str {
    match o {
        Origin::Agents => "Repo · .agents/skills",
        Origin::Claude => "Repo · .claude/skills",
        Origin::Bot => "This bot",
        Origin::Global => "Workspace-wide",
        Origin::Other(name) => name,
    }
}

/// Which of the same name goes first.
pub(super) fn rank(o: &Origin) -> u8 {
    match o {
        Origin::Agents => 0,
        Origin::Claude => 1,
        Origin::Bot => 2,
        Origin::Global => 3,
        Origin::Other(_) => 4,
    }
}

pub(super) fn shadowed(skill: &Skill) -> Option<String> {
    let whose = match skill.shadowed.as_ref()? {
        Origin::Agents | Origin::Claude => "the repo's",
        Origin::Bot => "this bot's",
        _ => "the workspace-wide",
    };
    Some(format!("Overridden by {whose} skill of the same name."))
}

/// "Installed from acme/skills (v2), fixed at 4f2a9c1".
pub(super) fn installed(skill: &Skill) -> Option<String> {
    let it = skill.install.as_ref()?;
    let at = match &*it.at {
        "HEAD" => String::new(),
        at => format!(" ({at})"),
    };
    let commit = it.commit.get(..7).unwrap_or(&it.commit);
    Some(format!("Installed from {}{at}, fixed at {commit}", it.source))
}

/// "today 14:02", "yesterday 16:40", "Thu 14:02", then "12 Oct".
pub(super) fn when(at: i64, now: i64, h24: bool) -> String {
    let clock = || words::clock(at, h24);
    match words::day(now) - words::day(at) {
        0 => format!("today {}", clock()),
        1 => format!("yesterday {}", clock()),
        2..=5 => format!("{} {}", words::weekday(at), clock()),
        _ => words::date(at, now),
    }
}

/// Whose it is, as a line says it.
pub(super) fn by<'a>(v: &'a Version, me: &str) -> &'a str {
    if v.author == Author::Person && v.by == me { "you" } else { &v.by }
}

/// Who changed it last and when, then its last use.
pub(super) fn meta(skill: &Skill, me: &str, now: i64, h24: bool) -> String {
    let changed = match (&skill.changed, skill.updated) {
        (Some(v), _) => format!("Changed {} by {} · ", when(v.at.0, now, h24), by(v, me)),
        (None, Some(at)) => format!("Changed {} · ", when(at.0, now, h24)),
        (None, None) => String::new(),
    };
    let used = match skill.used {
        Some(at) => format!("used {}", when(at.0, now, h24)),
        None => "not used yet".into(),
    };
    super::super::cron::capital(&format!("{changed}{used}"))
}

/// "2 more files: a.md, b.sh"
pub(super) fn files(skill: &Skill) -> Option<String> {
    let n = skill.files.len();
    let s = if n == 1 { "" } else { "s" };
    (n > 0).then(|| format!("{n} more file{s}: {}", skill.files.join(", ")))
}

/// What a typed name becomes.
pub(super) fn slug(typed: &str) -> String {
    let mut out = String::new();
    for c in typed.trim().chars() {
        if c.is_whitespace() || c == '_' {
            if !out.ends_with(' ') {
                out.push(' ');
            }
        } else {
            out.extend(c.to_lowercase());
        }
    }
    out.replace(' ', "-")
}

/// Why it can't be the name of a new one.
pub(super) fn problem<'a>(name: &str, mut taken: impl Iterator<Item = &'a str>) -> Option<String> {
    let part = |p: &str| !p.is_empty() && p.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    if name.is_empty() {
        Some("Give it a name.".into())
    } else if name.len() > 64 || !name.split('-').all(part) {
        Some("Lowercase letters, digits and single hyphens only, at most 64 characters.".into())
    } else if taken.any(|t| t == name) {
        Some(format!("There is already a skill called {name} here."))
    } else {
        None
    }
}

/// What a new one begins with, as the hub's own do.
pub(super) fn template(name: &str) -> String {
    format!(
        "---\nname: {name}\n{ABOUT}\n---\n\n# {name}\n\nSteps the agent follows, in order.\n"
    )
}

const ABOUT: &str = "description: What this skill does, and when an agent should use it.";

/// A SKILL.md without what stands between its first two rules, which is for the agents.
pub(super) fn body(text: &str) -> &str {
    let text = text.trim_start_matches('\u{feff}');
    let mut lines = text.split_inclusive('\n');
    let Some(first) = lines.next() else {
        return text;
    };
    if first.trim_end() != "---" || !first.ends_with('\n') {
        return text;
    }
    let mut at = first.len();
    for line in lines {
        at += line.len();
        if line.starts_with("---") {
            return text[at..].trim_start();
        }
    }
    text
}

/// Lines compared pair by pair at most: two texts with nothing in common are shown whole.
const PAIRS: usize = 4_000_000;
const AROUND: usize = 3;

/// What makes `new` of `old`, as a patch with three lines around each change; empty when nothing does.
pub(super) fn patch(old: &str, new: &str) -> String {
    let (a, b): (Vec<&str>, Vec<&str>) = (old.lines().collect(), new.lines().collect());
    let same = |(x, y): &(&&str, &&str)| x == y;
    let head = a.iter().zip(&b).take_while(same).count();
    let tail = a[head..].iter().rev().zip(b[head..].iter().rev()).take_while(same).count();
    let (x, y) = (&a[head..a.len() - tail], &b[head..b.len() - tail]);
    // Each line with what became of it: ' ' stays, '-' goes, '+' comes.
    let mut all: Vec<(char, &str)> = a[..head].iter().map(|l| (' ', *l)).collect();
    between(x, y, &mut all);
    all.extend(a[a.len() - tail..].iter().map(|l| (' ', *l)));

    let mut near = vec![false; all.len()];
    for (i, _) in all.iter().enumerate().filter(|(_, (c, _))| *c != ' ') {
        let to = (i + AROUND + 1).min(all.len());
        near[i.saturating_sub(AROUND)..to].fill(true);
    }
    let mut out = String::new();
    let (mut from, mut to, mut open) = (1, 1, false);
    for ((mark, line), near) in all.into_iter().zip(near) {
        if near && !open {
            // Where it stands; the counts are what nobody here reads.
            let _ = writeln!(out, "@@ -{from} +{to} @@");
        }
        open = near;
        if near {
            let _ = writeln!(out, "{mark}{line}");
        }
        from += u32::from(mark != '+');
        to += u32::from(mark != '-');
    }
    out
}

/// The longest run of lines both have stays, the others go and come.
fn between<'a>(a: &[&'a str], b: &[&'a str], out: &mut Vec<(char, &'a str)>) {
    let (n, m) = (a.len(), b.len());
    if n == 0 || m == 0 || n.saturating_mul(m) > PAIRS {
        out.extend(a.iter().map(|l| ('-', *l)));
        out.extend(b.iter().map(|l| ('+', *l)));
        return;
    }
    let wide = m + 1;
    let mut best = vec![0u16; (n + 1) * wide];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            best[i * wide + j] = if a[i] == b[j] {
                best[(i + 1) * wide + j + 1] + 1
            } else {
                best[(i + 1) * wide + j].max(best[i * wide + j + 1])
            };
        }
    }
    let (mut i, mut j) = (0, 0);
    while i < n || j < m {
        if i < n && j < m && a[i] == b[j] {
            out.push((' ', a[i]));
            (i, j) = (i + 1, j + 1);
        } else if j == m || (i < n && best[(i + 1) * wide + j] >= best[i * wide + j + 1]) {
            out.push(('-', a[i]));
            i += 1;
        } else {
            out.push(('+', b[j]));
            j += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_is_made_of_what_is_typed() {
        assert_eq!(slug("  Release  notes_v2 "), "release-notes-v2");
        let taken = || ["release"].into_iter();
        assert_eq!(problem("release-notes", taken()), None);
        assert_eq!(problem("", taken()).as_deref(), Some("Give it a name."));
        for bad in ["a--b", "-a", "a-", "é", "a.b", &"a".repeat(65)] {
            assert!(problem(bad, taken()).unwrap().starts_with("Lowercase"), "{bad}");
        }
        assert!(problem("release", taken()).unwrap().starts_with("There is already"));
    }

    #[test]
    fn a_body_has_no_frontmatter() {
        assert_eq!(body(&template("x")), "# x\n\nSteps the agent follows, in order.\n");
        assert_eq!(body("\u{feff}---\r\na: b\r\n---\r\n\r\nWords"), "Words");
        for whole in ["# x", "--- not\nwords", "---\nnever closed", "---", ""] {
            assert_eq!(body(whole), whole);
        }
    }

    #[test]
    fn a_patch_says_what_changed_and_where() {
        assert_eq!(patch("a\nb\n", "a\nb\n"), "");
        assert_eq!(patch("", "a\nb\n"), "@@ -1 +1 @@\n+a\n+b\n");
        let old = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n";
        let new = old.replace("2\n3", "2\nthree").replace("11\n12\n", "11\n");
        let said = "@@ -1 +1 @@\n 1\n 2\n-3\n+three\n 4\n 5\n 6\n@@ -9 +9 @@\n 9\n 10\n 11\n-12\n";
        assert_eq!(patch(old, &new.replace("1three", "12")), said);
        // What moved goes in one place and comes in the other.
        assert_eq!(patch("a\nb\nc", "b\nc\na"), "@@ -1 +1 @@\n-a\n b\n c\n+a\n");
        // Two long texts with nothing in common don't hold the window.
        let long = |c: &str| format!("{c}\n").repeat(3000);
        assert_eq!(patch(&long("a"), &long("b")).lines().count(), 6001);
    }
}
