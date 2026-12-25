//! What an agent or a lead did, in plain words: one labeller for every place a step is read ("Edited `index.html`",
//! "Ran the tests", "Clicked “Search”"). A file goes by its name, never its path; a page by its title, never its URL; a
//! step that touched nothing (a shell fragment, a tool's own help) says nothing at all. Machine text in a phrase comes in
//! backticks, for whoever draws it; [`plain`] drops them.
//!
//! These are today's words (app/desktop/src/shared/steps.ts); steps.json holds that file's own answers, and the test
//! here holds this one to them.

/// While it runs, or once done.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tense {
    Now,
    Done,
}

/// A phrase in both tenses.
type Said = (&'static str, &'static str);

/// Steps that read as one when they come in a row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Group {
    /// Agents started: each counts.
    Spawn(Tense),
    /// Files under one verb: each file counts once.
    Files(&'static str),
}

impl Group {
    pub fn many(&self, n: usize) -> String {
        match self {
            Group::Spawn(Tense::Now) => format!("Starting {}", plural(n, "an agent", "agents")),
            Group::Spawn(Tense::Done) => format!("Started {}", plural(n, "an agent", "agents")),
            Group::Files(verb) => format!("{verb} {}", plural(n, "a file", "files")),
        }
    }
    /// The same run, whatever its tense.
    pub fn joins(&self, other: &Group) -> bool {
        match (self, other) {
            (Group::Spawn(_), Group::Spawn(_)) => true,
            (Group::Files(a), Group::Files(b)) => a == b,
            _ => false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Phrase {
    pub text: String,
    pub group: Option<Group>,
}

impl From<String> for Phrase {
    fn from(text: String) -> Self {
        Phrase { text, group: None }
    }
}

/// One step in words.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Label {
    /// Present tense while it runs.
    pub text: String,
    /// The command, path, URL or tool it was, whole; `None` when the words say all of it.
    pub raw: Option<String>,
    /// "failed", "failed, exit 1": only when the step itself failed.
    pub failed: Option<String>,
    pub running: bool,
    /// A thought of the model's, or a message: read as prose, quiet.
    pub prose: bool,
    pub group: Option<Group>,
    /// When it began, for a list that says so.
    pub at: i64,
}

/// What an agent does this moment, as the live feed says it.
#[derive(Clone, Copy, Debug, Default)]
pub struct Doing<'a> {
    pub kind: &'a str,
    pub text: Option<&'a str>,
    pub path: Option<&'a str>,
    pub pattern: Option<&'a str>,
    pub name: Option<&'a str>,
    pub server: Option<&'a str>,
    pub detail: Option<&'a str>,
}

/// One action of an agent's log.
#[derive(Clone, Copy, Debug, Default)]
pub struct Action<'a> {
    pub kind: &'a str,
    pub summary: &'a str,
    pub target: Option<&'a str>,
    pub running: bool,
    pub failed: bool,
    pub exit: Option<i64>,
}

fn say(s: Said, tense: Tense) -> &'static str {
    match tense {
        Tense::Now => s.0,
        Tense::Done => s.1,
    }
}

// ---- Names ----

/// What JavaScript's `\s` takes: today's words were written against it.
fn blank(c: char) -> bool {
    c != '\u{85}' && (c.is_whitespace() || c == '\u{feff}')
}

fn word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// A path's last part: `src/app/index.html` is `index.html`.
pub fn file_name(path: &str) -> &str {
    let path = path.trim_matches(blank);
    match path.trim_end_matches('/').rsplit('/').next() {
        Some("") | None => path,
        Some(name) => name,
    }
}

/// A URL's site, without `www.`; `None` for no URL.
pub fn site_of(url: &str) -> Option<String> {
    let url = url.trim_matches(blank);
    let (scheme, rest) = url.split_once("://")?;
    let mut letters = scheme.chars();
    let named = letters.next().is_some_and(|c| c.is_ascii_alphabetic())
        && letters.all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c));
    let host = rest
        .split(|c| "/?#".contains(c) || blank(c))
        .next()
        .unwrap_or_default();
    if !named || host.is_empty() {
        return None;
    }
    let host = host.split_once('@').map_or(host, |(_, h)| h).to_lowercase();
    Some(host.strip_prefix("www.").map(Into::into).unwrap_or(host))
}

/// `example.com/x`, as agent-browser takes it: no scheme, a dot, and nothing odd before the path.
fn bare_site(url: &str) -> bool {
    let host = url.split('/').next().unwrap_or_default();
    let (host, port) = match host.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (host, None),
    };
    let labels: Vec<&str> = host.split('.').collect();
    labels.len() > 1
        && labels
            .iter()
            .all(|l| !l.is_empty() && l.chars().all(|c| word(c) || c == '-'))
        && port.is_none_or(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
}

/// One run of blanks is one space.
fn squeezed(s: &str) -> String {
    s.split(blank)
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn units(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// The last part of a page's title, when a separator stands between its own name and its site's.
fn title_site(title: &str) -> Option<&str> {
    // The title is squeezed: a separator is one character between two spaces, and one can't share a space with the next.
    let mut last = None;
    let mut from = 0;
    while let Some(at) = title[from..].find(' ').map(|i| from + i) {
        let mut next = title[at + 1..].chars();
        match (next.next(), next.next()) {
            (Some(c), Some(' ')) if "-–—|·:".contains(c) => {
                from = at + 1 + c.len_utf8() + 1;
                last = Some(&title[from..]);
            }
            _ => from = at + 1,
        }
    }
    last
}

/// A page as a person names it: its site from its title when the title ends with one, else a short title, else its site.
pub fn page_name(title: Option<&str>, url: Option<&str>) -> Option<String> {
    let title = squeezed(title.unwrap_or_default());
    let nothing = ["about:blank", "untitled", "new tab"].contains(&&*title.to_lowercase());
    if !title.is_empty() && !nothing && site_of(&title).is_none() {
        if let Some(last) = title_site(&title)
            && (2..=24).contains(&units(last))
        {
            return Some(last.into());
        }
        if units(&title) <= 40 {
            return Some(title);
        }
    }
    let url = url.unwrap_or_default().trim_matches(blank);
    if url.is_empty() {
        return None;
    }
    if url.eq_ignore_ascii_case("about:blank") {
        return Some("a blank page".into());
    }
    if url
        .get(..5)
        .is_some_and(|s| s.eq_ignore_ascii_case("file:"))
    {
        let name = if url.contains('$') {
            "a file"
        } else {
            file_name(url)
        };
        return Some(name.into());
    }
    let site = site_of(url).or_else(|| {
        bare_site(url)
            .then(|| site_of(&format!("https://{url}")))
            .flatten()
    });
    site.filter(|s| !s.contains('$'))
}

/// Words that read as words: a short button label or search, never a pattern or a ref.
fn quotable(s: Option<&str>) -> Option<&str> {
    let s = s?.trim_matches(blank);
    let mut chars = s.chars();
    let first = chars.next()?;
    let reads = |c: char| c.is_alphabetic() || c.is_numeric();
    (units(s) <= 32 && reads(first) && chars.all(|c| reads(c) || " '’.,&!?+-".contains(c)))
        .then_some(s)
}

fn plural(n: usize, one: &str, many: &str) -> String {
    if n == 1 {
        one.into()
    } else {
        format!("{n} {many}")
    }
}

/// Machine text in a phrase.
fn code(s: &str) -> String {
    format!("`{}`", s.replace('`', ""))
}

/// A phrase as plain words, its machine text unmarked.
pub fn plain(text: &str) -> String {
    text.replace('`', "")
}

// ---- Shell ----

/// A command line's words, as a shell splits them, with `|`, `;`, `&` and newlines (as `;`) for words of their own.
pub fn shell_words(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut now: Option<String> = None;
    let mut quote = None;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if let Some(q) = quote {
            let into = now.get_or_insert_default();
            match c {
                c if c == q => quote = None,
                '\\' if q == '"' && chars.peek().is_some() => into.extend(chars.next()),
                c => into.push(c),
            }
        } else if c == '\'' || c == '"' {
            quote = Some(c);
            now.get_or_insert_default();
        } else if c == '\\' && chars.peek().is_some() {
            now.get_or_insert_default().extend(chars.next());
        } else if blank(c) || "|;&".contains(c) {
            out.extend(now.take());
            match c {
                '\n' => out.push(";".into()),
                ' ' | '\t' | '\r' => {}
                c => out.push(c.into()),
            }
        } else {
            now.get_or_insert_default().push(c);
        }
    }
    out.extend(now);
    out
}

/// The word that ends the heredoc a line opens, if it opens one: `<<-? *(['"]?)NAME\1`.
fn heredoc(line: &str) -> Option<&str> {
    let mut from = 0;
    while let Some(at) = line[from..].find("<<").map(|i| from + i) {
        let rest = line[at + 2..]
            .strip_prefix('-')
            .unwrap_or(&line[at + 2..])
            .trim_start_matches(blank);
        let quote = rest.chars().next().filter(|c| "'\"".contains(*c));
        let name = quote.map_or(rest, |_| &rest[1..]);
        let end = name
            .find(|c| !(word(c) || c == '-'))
            .unwrap_or(name.len());
        let starts = name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_');
        if starts && quote.is_none_or(|q| name[end..].starts_with(q)) {
            return Some(&name[..end]);
        }
        from = at + 1;
    }
    None
}

/// A heredoc's body is the script, not the command.
fn without_heredocs(command: &str) -> String {
    let mut out = Vec::new();
    let mut until: Option<&str> = None;
    for line in command.split('\n') {
        match until {
            Some(end) => {
                if line.trim_matches(blank) == end {
                    until = None;
                }
            }
            None => {
                out.push(line);
                until = heredoc(line);
            }
        }
    }
    out.join("\n")
}

/// One simple command of a line.
#[derive(Debug)]
struct Part {
    words: Vec<String>,
    /// A pipe fed it.
    piped: bool,
    /// The files it writes by redirection, never /dev/null.
    writes: Vec<String>,
}

/// Shell words that open or close a compound command: the command they hold is what runs.
const KEYWORDS: &[&str] = &[
    "do", "then", "else", "elif", "if", "while", "until", "!", "{", "(", "time",
];
/// Lines of a compound command that are only its frame.
const FRAME: &[&str] = &[
    "for", "done", "fi", "esac", "case", "}", ")", "function", "in",
];

/// The functions a line defines, and the program each body starts with: `ab(){ agent-browser "$@"; }`.
fn aliases(command: &str) -> Vec<(&str, &str)> {
    let named = |c: char| word(c) || c == '-';
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(at) = command[from..].find("()").map(|i| from + i) {
        let before = command[from..at].trim_end_matches(blank);
        let run = before
            .rfind(|c| !named(c))
            .map_or(0, |i| i + before[i..].chars().next().map_or(1, char::len_utf8));
        // A name starts with a letter: what a regex would find first in the run.
        let name = before[run..].trim_start_matches(|c: char| c.is_ascii_digit() || c == '-');
        from = at + 2;
        let Some(body) = command[from..].trim_start_matches(blank).strip_prefix('{') else {
            continue;
        };
        let body = body.trim_start_matches(blank);
        let end = body
            .find(|c| !(named(c) || c == '.' || c == '/'))
            .unwrap_or(body.len());
        if !name.is_empty() && end > 0 {
            out.push((name, &body[..end]));
            from = command.len() - body.len() + end;
        }
    }
    out
}

/// A command line as its simple commands, in order: split at `&&`, `||`, `;`, `|`, newlines and `$(…)`.
fn parts_of(command: &str) -> Vec<Part> {
    let bare = without_heredocs(command)
        .replace("$(", " ; ")
        .replace('`', " ; ");
    let words = shell_words(&bare);
    let mut out: Vec<Part> = Vec::new();
    let mut now: Vec<String> = Vec::new();
    let mut piped = false;
    let push = |now: &mut Vec<String>, piped: bool, out: &mut Vec<Part>| {
        if !now.is_empty() {
            let words = std::mem::take(now);
            let writes = writes_of(&words);
            out.push(Part {
                words,
                piped,
                writes,
            });
        }
    };
    let mut i = 0;
    while i < words.len() {
        let w = &words[i];
        if w == "|" || w == ";" || w == "&" {
            // `2>&1`, `&>`, `>&2`: a redirection, not a split.
            if w == "&"
                && let Some(prev) = now.last_mut()
                && prev.ends_with(['<', '>'])
            {
                prev.push('&');
                prev.push_str(words.get(i + 1).map_or("", String::as_str));
                i += 2;
                continue;
            }
            push(&mut now, piped, &mut out);
            let double = words.get(i + 1) == Some(w);
            piped = w == "|" && !double;
            i += 1 + usize::from(double);
            continue;
        }
        now.push(w.clone());
        i += 1;
    }
    push(&mut now, piped, &mut out);
    let aliases = aliases(command);
    out.into_iter()
        .filter_map(|mut p| {
            p.words = clean_words(&p.words);
            let first = p.words.first_mut()?;
            // The last of a name counts, as the last one defined does.
            if let Some((_, runs)) = aliases.iter().rev().find(|(name, _)| name == first) {
                *first = (*runs).into();
            }
            (!FRAME.contains(&first.as_str()) && !first.ends_with(['(', ')', '{', '}']))
                .then_some(p)
        })
        .collect()
}

/// `2>`, `>>`: what follows the digits and the one or two arrows of a redirection of output.
fn arrow(w: &str) -> Option<&str> {
    let rest = w.trim_start_matches(|c: char| c.is_ascii_digit());
    let rest = rest.strip_prefix('>')?;
    Some(rest.strip_prefix('>').unwrap_or(rest))
}

fn writes_of(words: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for (i, w) in words.iter().enumerate() {
        let Some(file) = arrow(w).filter(|_| !w.contains('&')) else {
            continue;
        };
        let file = if file.is_empty() {
            words.get(i + 1).map_or("", String::as_str)
        } else {
            file
        };
        if !file.is_empty() && !file.starts_with("/dev/") {
            out.push(file.into());
        }
    }
    out
}

/// `NAME=value`.
fn assigns(w: &str) -> bool {
    w.split_once('=').is_some_and(|(name, _)| {
        name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') && name.chars().all(word)
    })
}

/// A simple command without what only sets it up: redirections, `VAR=value`, and wrappers (env, timeout, sudo).
fn clean_words(words: &[String]) -> Vec<String> {
    let redirects = |w: &str| {
        w.trim_start_matches(|c: char| c.is_ascii_digit())
            .starts_with(['<', '>'])
            || w.starts_with("&>")
    };
    let kept: Vec<&String> = words
        .iter()
        .enumerate()
        .filter(|(i, w)| {
            // The file a bare `>` or `2>` writes to goes with it.
            let named = *i > 0 && arrow(&words[i - 1]) == Some("");
            !redirects(w) && !named
        })
        .map(|(_, w)| w)
        .collect();
    let at = |i: usize| kept.get(i).map(|w| w.as_str());
    let mut i = 0;
    while let Some(w) = at(i) {
        match w {
            w if assigns(w) || KEYWORDS.contains(&w) => i += 1,
            "env" => {
                i += 1;
                while let Some(w) = at(i).filter(|w| w.starts_with('-') || assigns(w)) {
                    i += if w == "-u" { 2 } else { 1 };
                }
            }
            "sudo" | "nice" | "command" | "exec" | "nohup" | "fleetd-heavy" | "stdbuf" => i += 1,
            "timeout" => {
                i += 1;
                while at(i).is_some_and(|w| w.starts_with('-')) {
                    i += 1;
                }
                i += 1;
            }
            _ => break,
        }
    }
    kept.into_iter().skip(i).cloned().collect()
}

/// What sets up a line rather than doing its work.
const SETUP: &[&str] = &[
    "cd", "pushd", "popd", "export", "set", "unset", "source", ".", "mkdir", "true", ":", "local",
    "trap", "ulimit", "umask", "shopt", "eval",
];
/// Echoes and waits: said only when they are all a line does.
const QUIET: &[&str] = &["echo", "printf", "sleep", "date"];
/// What a pipe feeds to look at its output: never the step itself.
const FILTERS: &[&str] = &[
    "head", "tail", "grep", "rg", "sed", "awk", "jq", "wc", "sort", "uniq", "cut", "tr", "cat",
    "tee", "less", "more", "column", "xargs", "fold", "nl", "base64", "fmt",
];
/// Looking up a tool rather than using it.
const NOTHING: &[&str] = &["which", "type", "man", "whatis", "whereis", "hash", "help"];
const TEST_TOOLS: &[&str] = &[
    "vitest", "jest", "pytest", "mocha", "rspec", "phpunit", "ava", "tap", "karma", "playwright",
];

fn program(words: &[String]) -> String {
    file_name(words.first().map_or("", String::as_str)).to_lowercase()
}

/// The words after the first that aren't flags.
fn args(words: &[String]) -> impl Iterator<Item = &str> + Clone {
    words
        .iter()
        .skip(1)
        .map(String::as_str)
        .filter(|w| !w.starts_with('-'))
}

/// A file someone would name: an extension or a slash, and no shell or glob noise.
fn looks_like_file(w: &str) -> bool {
    let extension = w.rsplit_once('.').is_some_and(|(_, e)| {
        (1..=8).contains(&e.len()) && e.chars().all(|c| c.is_ascii_alphanumeric())
    });
    let numbers = w.strip_suffix('p').unwrap_or(w);
    let range = !numbers.is_empty()
        && numbers.split(',').count() <= 2
        && numbers
            .split(',')
            .all(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()));
    !w.is_empty()
        && w.chars().all(|c| word(c) || "~./@+${}-".contains(c))
        && (extension || w.contains('/'))
        && !w.starts_with('-')
        && !range
}

/// A package script's name in words.
fn script_said(name: &str) -> Option<Said> {
    let n = name.to_lowercase();
    let starts = |all: &[&str]| all.iter().any(|w| n.starts_with(w));
    let has = |all: &[&str]| all.iter().any(|w| n.contains(w));
    Some(if starts(&["test", "e2e"]) || has(&[":test", "spec"]) {
        TESTS
    } else if has(&["typecheck", "tsc", "types"]) {
        TYPES
    } else if starts(&["lint"]) {
        LINT
    } else if starts(&["fmt", "format"]) {
        FORMAT
    } else if starts(&["check"]) {
        CHECKS
    } else if starts(&["build"]) {
        BUILD
    } else if starts(&["dev", "start", "serve", "preview"]) {
        START
    } else {
        return None;
    })
}

const TESTS: Said = ("Running the tests", "Ran the tests");
const TYPES: Said = ("Checking types", "Checked types");
const LINT: Said = ("Running the linter", "Ran the linter");
const FORMAT: Said = ("Formatting the code", "Formatted the code");
const CHECKS: Said = ("Running the checks", "Ran the checks");
const BUILD: Said = ("Building the app", "Built the app");
const START: Said = ("Starting the app", "Started the app");
const INSTALL: Said = ("Installing packages", "Installed packages");
const COMMAND: Said = ("Running a command", "Ran a command");
const SCRIPT: Said = ("Running a script", "Ran a script");
const SEARCH: Said = ("Searching the code", "Searched the code");
const RUN: Said = ("Running", "Ran");

fn git(sub: &str) -> Said {
    match sub {
        "status" => ("Checking git status", "Checked git status"),
        "diff" => ("Looking at the changes", "Looked at the changes"),
        "log" | "blame" => ("Reading the history", "Read the history"),
        "show" => ("Looking at a commit", "Looked at a commit"),
        "add" => ("Staging changes", "Staged changes"),
        "commit" => ("Committing", "Committed"),
        "push" => ("Pushing", "Pushed"),
        "pull" => ("Pulling the latest", "Pulled the latest"),
        "fetch" => ("Fetching", "Fetched"),
        "checkout" | "switch" => ("Switching branches", "Switched branches"),
        "branch" => ("Checking branches", "Checked branches"),
        "rebase" => ("Rebasing", "Rebased"),
        "merge" => ("Merging", "Merged"),
        "merge-tree" => ("Checking the merge", "Checked the merge"),
        "stash" => ("Stashing changes", "Stashed changes"),
        "reset" => ("Resetting changes", "Reset changes"),
        "restore" => ("Restoring files", "Restored files"),
        "clone" => ("Cloning the repo", "Cloned the repo"),
        "cherry-pick" => ("Picking a commit", "Picked a commit"),
        "worktree" => ("Setting up a working copy", "Set up a working copy"),
        "tag" => ("Tagging", "Tagged"),
        "rm" => ("Removing files", "Removed files"),
        "mv" => ("Moving files", "Moved files"),
        _ => ("Checking git", "Checked git"),
    }
}

fn gh(sub: &str) -> Option<Said> {
    Some(match sub {
        "pr create" => ("Opening a PR", "Opened a PR"),
        "pr merge" => ("Merging the PR", "Merged the PR"),
        "pr comment" => ("Commenting on the PR", "Commented on the PR"),
        "pr review" => ("Reviewing the PR", "Reviewed the PR"),
        "pr edit" => ("Editing the PR", "Edited the PR"),
        "pr checkout" => ("Checking out the PR", "Checked out the PR"),
        "pr" => ("Checking the PR", "Checked the PR"),
        "run" | "workflow" => ("Checking CI", "Checked CI"),
        "issue" => ("Checking issues", "Checked issues"),
        "release" => ("Checking releases", "Checked releases"),
        "repo" => ("Checking the repo", "Checked the repo"),
        "api" => ("Asking GitHub", "Asked GitHub"),
        _ => return None,
    })
}

fn device(verb: &str) -> Option<Said> {
    Some(match verb {
        "tap" | "click" => ("Tapping", "Tapped"),
        "press" => ("Pressing", "Pressed"),
        "fill" => ("Typing in", "Typed in"),
        "type" => ("Typing", "Typed"),
        "swipe" => ("Swiping", "Swiped"),
        "scroll" => ("Scrolling", "Scrolled"),
        "open" | "launch" => ("Opening", "Opened"),
        "install" => ("Installing", "Installed"),
        "back" => ("Going back", "Went back"),
        "home" => ("Going to the home screen", "Went to the home screen"),
        "screenshot" => ("Taking a screenshot", "Took a screenshot"),
        "snapshot" => ("Reading the screen", "Read the screen"),
        _ => return None,
    })
}

/// "Read `index.html`", "Read 3 files", or `none` when no file was named.
fn files_said<'a>(
    files: impl Iterator<Item = &'a str>,
    verb: Said,
    tense: Tense,
    none: Option<Said>,
) -> Phrase {
    let v = say(verb, tense);
    let mut names: Vec<&str> = Vec::new();
    for name in files.map(file_name) {
        if !names.contains(&name) {
            names.push(name);
        }
    }
    match names[..] {
        [] => none
            .map_or_else(|| format!("{v} a file"), |n| say(n, tense).into())
            .into(),
        [name] => Phrase {
            text: format!("{v} {}", code(name)),
            group: Some(Group::Files(v)),
        },
        _ => format!("{v} {} files", names.len()).into(),
    }
}

/// A simple command's words, or `None` when it says nothing of its own.
fn part_said(words: &[String], tense: Tense) -> Option<Phrase> {
    let p = program(words);
    let t = |s: Said| Some(Phrase::from(String::from(say(s, tense))));
    let ran = |what: &str| Some(Phrase::from(format!("{} {}", say(RUN, tense), code(what))));
    let has = |w: &str| words.iter().any(|x| x == w);
    let sub = args(words).next();
    if has("--help") || has("-h") || sub == Some("help") || NOTHING.contains(&&*p) {
        return None;
    }
    let files = || args(words).filter(|w| looks_like_file(w));
    match &*p {
        "agent-browser" => {
            return browser_said(&words[1..], tense, Page::default()).map(Into::into);
        }
        "agent-device" => {
            let mut rest = args(words);
            let Some(s) = device(&rest.next().unwrap_or_default().to_lowercase()) else {
                return t(("Using the phone", "Used the phone"));
            };
            let what = rest.collect::<Vec<_>>().join(" ");
            return match quotable(Some(&what)) {
                None => t(s),
                Some(what) => Some(format!("{} “{what}”", say(s, tense)).into()),
            };
        }
        "git" => return t(git(sub.unwrap_or_default())),
        "gh" => {
            let two = args(words).take(2).collect::<Vec<_>>().join(" ");
            let s = gh(&two).or_else(|| gh(sub.unwrap_or_default()));
            return t(s.unwrap_or(("Using GitHub", "Used GitHub")));
        }
        "cargo" | "go" => {
            return t(match sub.unwrap_or_default() {
                "test" => TESTS,
                "run" => ("Running the app", "Ran the app"),
                "build" => BUILD,
                "check" | "clippy" | "vet" => CHECKS,
                "fmt" => FORMAT,
                "install" | "add" | "get" => INSTALL,
                _ => COMMAND,
            });
        }
        "make" => {
            return match sub {
                None | Some("build" | "all") => t(BUILD),
                Some(sub) => script_said(sub).map_or_else(|| ran(&format!("make {sub}")), t),
            };
        }
        "tsc" | "tsc-rs" | "mypy" | "pyright" => return t(TYPES),
        "eslint" | "ruff" | "biome" | "oxlint" | "stylelint" | "shellcheck" => return t(LINT),
        "prettier" | "gofmt" | "black" | "rustfmt" => {
            return t(if has("--check") || has("-c") {
                ("Checking the format", "Checked the format")
            } else {
                FORMAT
            });
        }
        "vite" | "next" | "expo" => {
            return t(if matches!(sub, Some("build" | "export")) {
                BUILD
            } else {
                START
            });
        }
        "xcodebuild" | "gradle" | "gradlew" => return t(if has("test") { TESTS } else { BUILD }),
        "pip" | "pip3" | "brew" | "apt" | "apt-get" => {
            return t(if matches!(sub, Some("install" | "add")) {
                INSTALL
            } else {
                ("Checking packages", "Checked packages")
            });
        }
        "rg" | "grep" | "ag" | "ack" | "git-grep" => {
            return match quotable(sub) {
                None => t(SEARCH),
                Some(what) => Some(searched(what, tense).into()),
            };
        }
        "find" | "fd" | "locate" | "ls" | "tree" | "du" => {
            return t(("Looking through the files", "Looked through the files"));
        }
        "cat" | "head" | "tail" | "less" | "bat" | "nl" | "wc" | "file" | "stat" | "xxd"
        | "hexdump" | "jq" | "diff" | "cmp" | "sed" | "awk" => {
            // Their first word is their script, unless -e or -f gave it.
            let given = has("-e") || has("-f") || has("--expression");
            let skip = usize::from(matches!(&*p, "sed" | "awk" | "jq") && !given);
            let files = args(words).skip(skip).filter(|w| looks_like_file(w));
            if p == "sed" && words.iter().any(|w| w.starts_with("-i")) {
                return Some(files_said(files, ("Editing", "Edited"), tense, None));
            }
            let none = Some(("Reading files", "Read files"));
            return Some(files_said(files, ("Reading", "Read"), tense, none));
        }
        "tee" => return Some(files_said(files(), ("Writing", "Wrote"), tense, None)),
        "touch" => return Some(files_said(files(), ("Creating", "Created"), tense, None)),
        "cp" | "rsync" => {
            let none = Some(("Copying files", "Copied files"));
            let one = files().take(1);
            return Some(files_said(one, ("Copying", "Copied"), tense, none));
        }
        "mv" => {
            let none = Some(("Moving files", "Moved files"));
            return Some(files_said(
                files().take(1),
                ("Moving", "Moved"),
                tense,
                none,
            ));
        }
        "rm" | "rmdir" => {
            let none = Some(("Deleting files", "Deleted files"));
            return Some(files_said(files(), ("Deleting", "Deleted"), tense, none));
        }
        "chmod" | "chown" | "ln" => return t(("Setting up files", "Set up files")),
        "curl" | "wget" | "http" | "xh" => {
            return match args(words).find_map(site_of) {
                None => t(("Fetching a page", "Fetched a page")),
                Some(site) => {
                    let v = say(("Fetching", "Fetched"), tense);
                    Some(format!("{v} {}", code(&site)).into())
                }
            };
        }
        "ssh" | "scp" => {
            let host = sub.unwrap_or_default();
            let host = host.split_once('@').map_or(host, |(_, h)| h);
            let host = host.split(':').next().unwrap_or_default();
            let v = say(("Working on", "Worked on"), tense);
            return Some(match host {
                "" => format!("{v} another machine").into(),
                host => format!("{v} {}", code(host)).into(),
            });
        }
        "docker" | "podman" => {
            return t(match sub {
                Some("build") => ("Building an image", "Built an image"),
                Some("compose") => ("Starting containers", "Started containers"),
                _ => ("Using a container", "Used a container"),
            });
        }
        "kill" | "pkill" | "killall" => return t(("Stopping a process", "Stopped a process")),
        "ps" | "pgrep" | "lsof" | "ss" | "netstat" | "top" | "free" | "df" | "uptime" | "nproc"
        | "systemctl" | "journalctl" => {
            return t(("Checking the machine", "Checked the machine"));
        }
        "mac" => {
            return t(if has("sim") {
                ("Starting an iPhone simulator", "Started an iPhone simulator")
            } else {
                ("Working on the Mac", "Worked on the Mac")
            });
        }
        "ffmpeg" | "convert" | "magick" | "sips" => {
            return t(("Making an image", "Made an image"));
        }
        "zip" | "unzip" | "tar" => return t(("Packing files", "Packed files")),
        "fleetd" => {
            return ran(&sub.map_or_else(|| "fleetd".into(), |s| format!("fleetd {s}")));
        }
        "sleep" => return t(("Waiting", "Waited")),
        _ => {}
    }
    if TEST_TOOLS.contains(&&*p) {
        return t(TESTS);
    }
    if ["npm", "pnpm", "yarn", "bun", "npx", "bunx", "pnpx", "deno"].contains(&&*p) {
        let rest: Vec<String> = args(words).map(Into::into).collect();
        let named = |name: &str| script_said(name).map_or_else(|| ran(name), t);
        return match rest.first().map(String::as_str) {
            None => t(SCRIPT),
            Some("test" | "t") => t(TESTS),
            Some("install" | "i" | "ci" | "add") => t(INSTALL),
            Some("run" | "run-script") => match rest.get(1) {
                None => t(SCRIPT),
                Some(name) => named(name),
            },
            Some("x" | "exec" | "dlx") => part_said(&rest[1..], tense),
            Some(_) if matches!(&*p, "npx" | "bunx" | "pnpx") => part_said(&rest, tense),
            Some(file) if looks_like_file(file) => ran(file_name(file)),
            Some(name) => named(name),
        };
    }
    let python = p
        .strip_prefix("python")
        .is_some_and(|v| v.chars().all(|c| c.is_ascii_digit() || c == '.'));
    let shells = [
        "node", "ruby", "perl", "php", "bash", "sh", "zsh", "osascript", "swift",
    ];
    if python || shells.contains(&&*p) {
        let inline = matches!(words.get(1).map(String::as_str), Some("-c" | "-e"));
        if let Some(file) = sub.filter(|f| looks_like_file(f) && !inline) {
            return ran(file_name(file));
        }
        // `perl -pi -e … file`: an edit.
        let edits = |w: &String| w.starts_with("-i") || w.starts_with("-pi");
        if p == "perl" && words.iter().any(edits) {
            return Some(files_said(files(), ("Editing", "Edited"), tense, None));
        }
        return t(SCRIPT);
    }
    let lower = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || "_.+-".contains(c);
    if p.len() <= 31
        && p.starts_with(|c: char| c.is_ascii_lowercase())
        && p.chars().all(lower)
        && !p.contains("..")
    {
        return ran(&p);
    }
    t(COMMAND)
}

fn searched(what: &str, tense: Tense) -> String {
    let v = say(("Searching", "Searched"), tense);
    format!("{v} for {}", code(what))
}

/// A command line in words, or `None` when it does nothing of its own: a shell fragment, setup alone, a lookup of a tool.
/// Its first part that does something speaks for it; a pipe's filters and the setup before it never do, and a wait only
/// when it is all the line does.
pub fn command_said(command: &str, tense: Tense) -> Option<Phrase> {
    let mut quiet = None;
    // A line that drives the browser speaks by its weightiest step.
    let mut browser: Option<(u8, String)> = None;
    let mut first: Option<Phrase> = None;
    for part in parts_of(command) {
        let p = program(&part.words);
        let named = |c: char| word(c) || ".+@~/$-".contains(c);
        if p.is_empty()
            || !part.words[0].chars().all(named)
            || SETUP.contains(&&*p)
            || part.piped && FILTERS.contains(&&*p)
        {
            continue;
        }
        // `cat > notes.md`, `echo … >> log.txt`: writing that file.
        if matches!(&*p, "cat" | "echo" | "printf") && !part.writes.is_empty() {
            let files = part.writes.iter().map(String::as_str);
            first.get_or_insert_with(|| files_said(files, ("Writing", "Wrote"), tense, None));
            continue;
        }
        if QUIET.contains(&&*p) {
            if p == "sleep" {
                quiet.get_or_insert_with(|| {
                    Phrase::from(String::from(say(("Waiting", "Waited"), tense)))
                });
            }
            continue;
        }
        if p == "agent-browser" {
            let words = &part.words[1..];
            let rank = browser_rank(words);
            if let Some(said) = browser_said(words, tense, Page::default())
                && browser.as_ref().is_none_or(|(r, _)| rank < *r)
            {
                browser = Some((rank, said));
            }
            continue;
        }
        if first.is_none() {
            first = part_said(&part.words, tense);
        }
    }
    browser
        .map(|(_, said)| said.into())
        .or(first)
        .or(quiet)
}

// ---- The browser ----

/// The page a step was on, as far as it is known.
#[derive(Clone, Copy, Debug, Default)]
pub struct Page<'a> {
    pub title: Option<&'a str>,
    pub url: Option<&'a str>,
}

/// agent-browser's own words: its help and setup, which touch no page.
const BROWSER_NOTHING: &[&str] = &[
    "skills",
    "help",
    "version",
    "install",
    "--version",
    "session",
    "connect",
    "profiler",
    "trace",
    "addinitscript",
    "dialog",
];
/// Its flags that take a value, before its command.
const BROWSER_VALUE_FLAGS: &[&str] = &[
    "--session",
    "--profile",
    "--cdp",
    "--port",
    "--timeout",
    "--state",
];

/// The browser command a line is about (the words after `agent-browser`, its flags left out): the weightiest of the
/// line's. `None` when the line drives no page.
pub fn browser_part(command: &str) -> Option<Vec<String>> {
    let mut best: Option<(u8, Vec<String>)> = None;
    for part in parts_of(command) {
        if program(&part.words) != "agent-browser" {
            continue;
        }
        let words = browser_command(&part.words[1..]);
        let Some(verb) = words.first() else { continue };
        if BROWSER_NOTHING.contains(&&*verb.to_lowercase())
            || !verb.starts_with(|c: char| c.is_ascii_alphabetic())
        {
            continue;
        }
        let rank = browser_rank(words);
        if best.as_ref().is_none_or(|(r, _)| rank < *r) {
            best = Some((rank, words.to_vec()));
        }
    }
    best.map(|(_, words)| words)
}

/// How much a browser command says of what happened on the page: lower says more.
fn browser_rank(words: &[String]) -> u8 {
    let verb = words.iter().find(|w| !w.starts_with('-'));
    match &*verb.map(|v| v.to_lowercase()).unwrap_or_default() {
        "open" | "goto" | "navigate" => 0,
        "click" | "dblclick" | "tap" | "fill" | "type" | "press" | "key" | "select" | "check"
        | "uncheck" | "find" | "upload" | "download" | "pdf" => 1,
        "eval" | "scroll" | "scrollintoview" | "reload" | "back" | "forward" | "close"
        | "keyboard" | "mouse" | "hover" | "record" => 2,
        "screenshot" | "snapshot" | "get" | "wait" => 3,
        _ => 4,
    }
}

const READ_PAGE: Said = ("Reading the page", "Read the page");
const CLICKED: Said = ("Clicking", "Clicked");
const CLICKED_PAGE: Said = ("Clicking on the page", "Clicked on the page");
const TYPED: Said = ("Typing into", "Typed into");
const TYPED_PAGE: Said = ("Typing into the page", "Typed into the page");

fn browser(verb: &str) -> Said {
    match verb {
        "snapshot" | "get" => READ_PAGE,
        "screenshot" => ("Taking a screenshot", "Took a screenshot"),
        "eval" => ("Running a script on the page", "Ran a script on the page"),
        "wait" => ("Waiting for the page", "Waited for the page"),
        "scroll" | "scrollintoview" => ("Scrolling the page", "Scrolled the page"),
        "reload" => ("Reloading the page", "Reloaded the page"),
        "back" => ("Going back", "Went back"),
        "forward" => ("Going forward", "Went forward"),
        "close" => ("Closing the browser", "Closed the browser"),
        "hover" => ("Pointing at the page", "Pointed at the page"),
        "set" => ("Setting up the browser", "Set up the browser"),
        "tab" => ("Switching tabs", "Switched tabs"),
        "record" => ("Recording the screen", "Recorded the screen"),
        "console" => ("Reading the page’s console", "Read the page’s console"),
        "errors" => ("Reading the page’s errors", "Read the page’s errors"),
        "network" => ("Reading the page’s requests", "Read the page’s requests"),
        "mouse" => ("Moving the pointer", "Moved the pointer"),
        "keyboard" => ("Typing", "Typed"),
        "upload" => ("Uploading a file", "Uploaded a file"),
        "download" => ("Downloading a file", "Downloaded a file"),
        "pdf" => ("Saving the page as a PDF", "Saved the page as a PDF"),
        "cookies" | "state" | "storage" => (
            "Using the browser’s sign-ins",
            "Used the browser’s sign-ins",
        ),
        _ => ("Using the browser", "Used the browser"),
    }
}

/// agent-browser's command and what follows it, without the flags before it.
fn browser_command(words: &[String]) -> &[String] {
    let mut i = 0;
    while let Some(w) = words.get(i).filter(|w| w.starts_with("--")) {
        i += if BROWSER_VALUE_FLAGS.contains(&w.as_str()) {
            2
        } else {
            1
        };
    }
    words.get(i..).unwrap_or_default()
}

/// A browser target's name when it is one: `text=Search`, a label; never a ref (`@e3`) or a selector.
pub fn browser_target_name(target: Option<&str>) -> Option<&str> {
    let target = target?;
    let name = target
        .strip_prefix("text=")
        .filter(|n| !n.is_empty() && !n.contains('\n'))
        .unwrap_or(target);
    if target.starts_with('@') || name.contains(|c| "#.[]>:=()".contains(c)) {
        return None;
    }
    quotable(Some(name))
}

/// An agent-browser command (the words after `agent-browser`) in words; `None` for its help and setup.
pub fn browser_said(words: &[String], tense: Tense, page: Page<'_>) -> Option<String> {
    let rest = browser_command(words);
    let at = |i: usize| rest.get(i).map(String::as_str);
    let verb = at(0)?.to_lowercase();
    if BROWSER_NOTHING.contains(&&*verb) || !verb.starts_with(|c: char| c.is_ascii_lowercase()) {
        return None;
    }
    let v = |s: Said| Some(String::from(say(s, tense)));
    let on = |name: Option<&str>, on: Said, else_: Said| match name {
        Some(name) => Some(format!("{} “{name}”", say(on, tense))),
        None => v(else_),
    };
    match &*verb {
        "open" | "goto" | "navigate" => {
            let url = at(1).or(page.url);
            let opened = say(("Opening", "Opened"), tense);
            let Some(name) = page_name(page.title, url) else {
                return Some(format!("{opened} a page"));
            };
            // A page by its title in words; by its site (no title known), as machine text.
            let site = url.is_some_and(|u| {
                site_of(u).as_ref() == Some(&name)
                    || site_of(&format!("https://{u}")).as_ref() == Some(&name)
            });
            Some(if site {
                format!("{opened} {}", code(&name))
            } else {
                format!("{opened} {name}")
            })
        }
        "click" | "dblclick" | "tap" => on(browser_target_name(at(1)), CLICKED, CLICKED_PAGE),
        "fill" | "type" => on(browser_target_name(at(1)), TYPED, TYPED_PAGE),
        "press" | "key" => match at(1) {
            None => v(("Pressing a key", "Pressed a key")),
            Some(key) => Some(format!("{} {key}", say(("Pressing", "Pressed"), tense))),
        },
        "select" => on(
            quotable(at(2)),
            ("Choosing", "Chose"),
            ("Choosing an option", "Chose an option"),
        ),
        "check" | "uncheck" => v(("Ticking a box", "Ticked a box")),
        "find" => {
            // find role button --name "Search" click
            let name = match rest.iter().position(|w| w == "--name") {
                Some(i) => quotable(at(i + 1)),
                None => quotable(at(2)),
            };
            match &*rest.last()?.to_lowercase() {
                "click" => on(name, CLICKED, CLICKED_PAGE),
                "fill" | "type" => on(name, TYPED, TYPED_PAGE),
                _ => v(READ_PAGE),
            }
        }
        verb => v(browser(verb)),
    }
}

/// Whether a browser step failed, and why. agent-browser says so itself ("✗ <why>", or "✓"), and either outranks the
/// shell's exit, which may be a command chained after it; with neither, the exit counts only for a line of one command.
pub fn browser_failed(command: &str, ok: bool, result: Option<&str>) -> Option<String> {
    let mut lines = result
        .unwrap_or_default()
        .split('\n')
        .map(|l| l.trim_matches(blank));
    if let Some(bad) = lines.clone().find_map(|l| l.strip_prefix('✗')) {
        // Its first sentence, without its end.
        let bad = bad.trim_matches(blank);
        let end = bad
            .match_indices('.')
            .find(|(i, _)| bad[i + 1..].starts_with(blank))
            .map_or(bad.len(), |(i, _)| i);
        let why = &bad[..end];
        let why = why.strip_suffix(['.', ':']).unwrap_or(why);
        return Some(match why {
            "" => "failed".into(),
            why => format!("failed: {why}"),
        });
    }
    if ok || lines.any(|l| l.starts_with('✓')) {
        return None;
    }
    let does = |p: &Part| {
        let name = program(&p.words);
        !SETUP.contains(&&*name) && !(p.piped && FILTERS.contains(&&*name))
    };
    let does = parts_of(command).iter().filter(|p| does(p)).count();
    (does == 1).then(|| "failed".into())
}

/// The page an `open` landed on, from agent-browser's own answer: "✓ <title>", then its URL.
pub fn opened_title(result: Option<&str>) -> Option<String> {
    let title = result?
        .split('\n')
        .find_map(|l| l.trim_matches(blank).strip_prefix('✓'))?
        .trim_matches(blank);
    let first = title
        .find(|c| !word(c))
        .map_or(title, |end| &title[..end]);
    let done = title == "Done"
        || ["Screenshot", "State", "Saved", "Clicked", "Filled"].contains(&first);
    (!title.is_empty() && !done).then(|| title.into())
}

// ---- Tools ----

/// fleetd's own tools, agents' and leads'.
fn fleetd(tool: &str) -> Option<Said> {
    Some(match tool {
        "spawn_agent" => ("Starting an agent", "Started an agent"),
        "message_agent" | "agent_message" => ("Messaging an agent", "Messaged an agent"),
        "agents" => ("Checking on the agents", "Checked on the agents"),
        "agent_messages" => (
            "Reading the agents’ messages",
            "Read the agents’ messages",
        ),
        "stop_agent" => ("Stopping an agent", "Stopped an agent"),
        "brief" => ("Writing a brief", "Wrote a brief"),
        "brief_read" => ("Reading the brief", "Read the brief"),
        "checklist" => ("Updating the checklist", "Updated the checklist"),
        "plan" => ("Planning", "Planned"),
        "decide" | "decisions_record" => ("Noting a decision", "Noted a decision"),
        "decisions_search" => ("Looking up decisions", "Looked up decisions"),
        "close" => ("Closing the order", "Closed the order"),
        "remember" => ("Remembering", "Remembered"),
        "forget" => ("Forgetting a note", "Forgot a note"),
        "memory_read" => ("Reading its memory", "Read its memory"),
        "nudge" => ("Setting a reminder", "Set a reminder"),
        "reply" => ("Replying", "Replied"),
        "automation_create" => ("Setting up an automation", "Set up an automation"),
        "automation_update" => ("Changing an automation", "Changed an automation"),
        "automation_delete" => ("Deleting an automation", "Deleted an automation"),
        "automation_run" => ("Running an automation", "Ran an automation"),
        "automation_list" | "automation_runs" => ("Checking automations", "Checked automations"),
        "skill_install" => ("Adding a skill", "Added a skill"),
        "skill_save" => ("Saving a skill", "Saved a skill"),
        "gated_run" => ("Asking to run a command", "Asked to run a command"),
        "request_secret" => ("Asking you for a value", "Asked you for a value"),
        "ask_lead" => ("Asking the lead", "Asked the lead"),
        "report" => ("Filing its review", "Filed its review"),
        "review_read" => ("Reading review findings", "Read review findings"),
        "wait_ci" => ("Waiting on CI", "Waited on CI"),
        "monitor" => ("Watching a command", "Watched a command"),
        "start_helper" => ("Starting a helper", "Started a helper"),
        "change_enqueue" => ("Queueing a PR", "Queued a PR"),
        "chat_file" => ("Sending a file", "Sent a file"),
        "chat_search" => ("Searching the chat", "Searched the chat"),
        "chat_read" => ("Reading the chat", "Read the chat"),
        "publish_artifact" => ("Publishing a report", "Published a report"),
        "artifact_read" => ("Reading a report", "Read a report"),
        "attachment_read" => ("Opening a file", "Opened a file"),
        "session_start" => ("Opening a screen", "Opened a screen"),
        "session_end" => ("Closing the screen", "Closed the screen"),
        "desktop" => ("Using the screen", "Used the screen"),
        "request_takeover" => ("Asking you to take over", "Asked you to take over"),
        "request_sign_in" => ("Asking you to sign in", "Asked you to sign in"),
        "fill_credential" => ("Signing in", "Signed in"),
        "fill_address" => ("Filling in an address", "Filled in an address"),
        "purchase_request" => ("Checking out", "Checked out"),
        "vault_items" => ("Checking the vault", "Checked the vault"),
        "vault_store" => ("Saving to the vault", "Saved to the vault"),
        "vault_share" => ("Sharing a variable", "Shared a variable"),
        "repo_add" => ("Adding a repo", "Added a repo"),
        "repo_create" => ("Creating a repo", "Created a repo"),
        "repo_remove" => ("Removing a repo", "Removed a repo"),
        "factory_status" => ("Checking the workspace", "Checked the workspace"),
        "confirm_step" => ("Confirming a step", "Confirmed a step"),
        "project_message" => ("Messaging another bot", "Messaged another bot"),
        _ => return None,
    })
}

/// Claude's own tools.
fn claude(tool: &str) -> Option<Said> {
    Some(match tool {
        "TodoWrite" => ("Planning", "Updated its plan"),
        "Task" | "Agent" => ("Starting a helper", "Started a helper"),
        "WebSearch" => ("Searching the web", "Searched the web"),
        "WebFetch" => ("Reading the web", "Read the web"),
        "NotebookEdit" => ("Editing a notebook", "Edited a notebook"),
        "ExitPlanMode" => ("Planning", "Planned"),
        "KillShell" => ("Stopping a command", "Stopped a command"),
        "BashOutput" => ("Checking a command", "Checked a command"),
        "Monitor" => ("Watching a command", "Watched a command"),
        _ => return None,
    })
}

/// The tools of agents that run over ACP that do what one of Claude's does.
fn acp(tool: &str) -> &str {
    match tool {
        "read_file" | "view_file" | "list_dir" => "Read",
        "grep_files" | "grep_search" => "Grep",
        "glob_files" | "find_by_name" => "Glob",
        "web_fetch" | "read_url_content" => "WebFetch",
        "web_search" | "search_web" => "WebSearch",
        "edit_file" | "replace_file_content" => "Edit",
        "write_file" | "write_to_file" => "Write",
        "subagent" => "Task",
        tool => tool,
    }
}

/// What an older fx titled a call by, as the steps of its runs kept it: the tool it was.
fn fx_title(summary: &str) -> Option<&'static str> {
    Some(match summary {
        "Reading" => "read_file",
        "Searching" => "grep_files",
        "Matching" => "glob_files",
        "Fetching" => "web_fetch",
        "Editing" => "edit_file",
        "Writing" => "write_file",
        "Opening" | "Using" | "Searching toolbox" => "toolbox",
        "Reading saved output" => "read_tool_result",
        _ => return None,
    })
}

/// A tool call's name from what a step kept as its summary.
fn kept_tool_name(summary: &str) -> String {
    let s = summary.trim_matches(blank);
    if let Some(fx) = fx_title(s) {
        return fx.into();
    }
    // An MCP tool's title was "<server> <tool>".
    let lower = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    if let Some((server, tool)) = s.split_once(' ')
        && server.starts_with(lower)
        && server.chars().all(|c| word(c) || c == '-')
        && tool.starts_with(lower)
        && tool.chars().all(word)
    {
        return format!("mcp__{server}__{tool}");
    }
    s.split(blank).next().unwrap_or_default().into()
}

/// A tool call in words, by its name and what it acted on; `None`: it touched nothing.
pub fn tool_said(
    given: &str,
    target: Option<&str>,
    tense: Tense,
    server: Option<&str>,
) -> Option<Phrase> {
    if server.is_none() && matches!(given, "toolbox" | "read_tool_result") {
        return None;
    }
    let name = if server.is_none() { acp(given) } else { given };
    let mcp = name.strip_prefix("mcp__").and_then(|n| n.split_once("__"));
    let server = server.or(mcp.map(|m| m.0));
    let tool = mcp.map_or(name, |m| m.1);
    let t = |s: Said| Some(Phrase::from(String::from(say(s, tense))));
    let ours = fleetd(tool);
    if server == Some("fleetd") || server.is_none() && ours.is_some() && claude(tool).is_none() {
        let train = tool.starts_with("change_") || tool.starts_with("review_");
        let said = match ours {
            Some(said) => said,
            None if train => ("Moving a PR along", "Moved a PR along"),
            None => ("Checking with fleetd", "Checked with fleetd"),
        };
        let group = (tool == "spawn_agent").then_some(Group::Spawn(tense));
        let text = say(said, tense).into();
        return Some(Phrase { text, group });
    }
    if let Some(server) = server {
        // As people read it: "Paper", "Notion", "Linear".
        let mut rest = server.chars();
        let name = match rest.next() {
            None => "a connection".into(),
            Some(c) => c.to_uppercase().chain(rest).collect::<String>(),
        };
        return Some(format!("{} {name}", say(("Using", "Used"), tense)).into());
    }
    let file = || target.filter(|t| !t.is_empty());
    match tool {
        "Skill" | "ToolSearch" | "ListMcpResourcesTool" | "ReadMcpResourceTool" | "LS" => None,
        "Read" | "NotebookRead" => Some(files_said(
            file().into_iter(),
            ("Reading", "Read"),
            tense,
            None,
        )),
        "Grep" | "Glob" => match quotable(target) {
            None => t(SEARCH),
            Some(what) => Some(searched(what, tense).into()),
        },
        "WebFetch" => match target.and_then(site_of) {
            None => t(("Reading the web", "Read the web")),
            Some(site) => {
                Some(format!("{} {}", say(("Reading", "Read"), tense), code(&site)).into())
            }
        },
        "WebSearch" => match quotable(target) {
            None => t(("Searching the web", "Searched the web")),
            Some(what) => {
                let v = say(("Searching the web for", "Searched the web for"), tense);
                Some(format!("{v} “{what}”").into())
            }
        },
        "Edit" | "MultiEdit" => Some(files_said(
            target.into_iter(),
            ("Editing", "Edited"),
            tense,
            None,
        )),
        "Write" => Some(files_said(
            target.into_iter(),
            ("Writing", "Wrote"),
            tense,
            None,
        )),
        tool => t(claude(tool).unwrap_or(("Working", "Worked"))),
    }
}

// ---- What is read ----

/// What a lead or an agent does this moment, in words. `None` while it only thinks or writes: its glyph says that.
pub fn doing(d: &Doing<'_>) -> Option<String> {
    match d.kind {
        "read" => Some(match (d.path.filter(|p| !p.is_empty()), quotable(d.pattern)) {
            (Some(path), _) => format!("Reading {}", code(file_name(path))),
            (None, Some(what)) => searched(what, Tense::Now),
            (None, None) => SEARCH.0.into(),
        }),
        "edit" => Some(format!(
            "Editing {}",
            code(file_name(d.path.unwrap_or_default()))
        )),
        "command" => Some(
            command_said(d.text.unwrap_or_default(), Tense::Now)
                .map_or_else(|| COMMAND.0.into(), |p| p.text),
        ),
        "web" => {
            let detail = d.detail.filter(|d| !d.is_empty() && !d.contains(' '));
            let site = detail.and_then(|d| site_of(&format!("https://{d}")));
            Some(site.map_or_else(
                || "Searching the web".into(),
                |s| format!("Reading {}", code(&s)),
            ))
        }
        "planning" => Some("Planning".into()),
        "compacting" => Some("Tidying its notes".into()),
        "starting" => d.text.map(Into::into),
        "tool" => {
            tool_said(d.name.unwrap_or_default(), None, Tense::Now, d.server).map(|p| p.text)
        }
        _ => None,
    }
}

/// Text cut short by its sender ends at its last whole sentence, or with an ellipsis after its last whole word.
pub fn whole_sentences(text: &str) -> String {
    let t = squeezed(text);
    if t.is_empty() || t.ends_with(|c| ".!?:…)\"”’]".contains(c)) {
        return t;
    }
    let far = |at: Option<usize>| at.filter(|at| units(&t[..*at]) > 20);
    let end = [". ", "! ", "? "].iter().filter_map(|e| t.rfind(e)).max();
    if let Some(end) = far(end) {
        return t[..end + 1].into();
    }
    match far(t.rfind(' ')) {
        Some(space) => format!("{}…", &t[..space]),
        None => format!("{t}…"),
    }
}

/// One step of an agent's log in words, or `None` for a step that touched nothing.
pub fn action(a: &Action<'_>) -> Option<Label> {
    let tense = if a.running { Tense::Now } else { Tense::Done };
    let failed = a.failed.then(|| {
        a.exit
            .map_or_else(|| "failed".into(), |code| format!("failed, exit {code}"))
    });
    let base = Label {
        failed,
        running: a.running,
        ..Label::default()
    };
    let summary = a.summary.trim_matches(blank);
    let with = |p: Phrase, raw: Option<&str>| Label {
        text: p.text,
        group: p.group,
        raw: raw.map(Into::into),
        ..base.clone()
    };
    match a.kind {
        "command" => {
            let said = command_said(summary, tense).or_else(|| {
                base.failed.as_ref()?;
                Some(String::from(say(COMMAND, tense)).into())
            })?;
            Some(with(said, Some(summary)))
        }
        "file_change" => {
            // The path; an older runner's, "Edit <path>".
            let verb = ["Edit", "MultiEdit", "Write", "NotebookEdit"]
                .iter()
                .find_map(|v| a.summary.strip_prefix(v).filter(|r| r.starts_with(blank)));
            let path = verb.unwrap_or(a.summary).trim_matches(blank);
            let verb = if a.summary.starts_with("Write ") {
                ("Writing", "Wrote")
            } else {
                ("Editing", "Edited")
            };
            let path = Some(path).filter(|p| !p.is_empty());
            Some(with(files_said(path.into_iter(), verb, tense, None), path))
        }
        "tool_call" => {
            if let Some(thought) = a.summary.strip_prefix("Thinking:") {
                let text = whole_sentences(thought);
                return (!text.is_empty()).then(|| Label {
                    text,
                    prose: true,
                    ..Label::default()
                });
            }
            let name = kept_tool_name(a.summary);
            let Some(said) = tool_said(&name, a.target, tense, None) else {
                // A call that touches nothing says nothing, unless it failed.
                base.failed.as_ref()?;
                let tried = match &*name {
                    "toolbox" | "ToolSearch" => "Looked for a tool",
                    "read_tool_result" => "Read saved output",
                    _ => "Used a tool",
                };
                return Some(with(String::from(tried).into(), None));
            };
            let raw = a
                .target
                .or_else(|| name.starts_with("mcp__").then_some(&*name));
            Some(with(said, raw))
        }
        // A start's step, a retry, an error: already words, and kept whole.
        _ => Some(Label {
            text: summary.into(),
            prose: true,
            ..base
        }),
    }
}

/// Steps as a list reads them: those that read as one in a row merge ("Started 3 agents", "Read 4 files"), and the same
/// words twice in a row show once. `each` step comes back as the row it is on.
pub fn merge(labels: impl IntoIterator<Item = Label>) -> Vec<Label> {
    let mut out: Vec<Label> = Vec::new();
    // The run being merged: how many steps, and the different words among them.
    let mut steps = 1;
    let mut words: Vec<String> = Vec::new();
    for l in labels {
        if let Some(prev) = out
            .last_mut()
            .filter(|p| p.failed.is_none() && l.failed.is_none() && !p.running)
        {
            if let (Some(a), Some(b)) = (&prev.group, &l.group)
                && a.joins(b)
            {
                steps += 1;
                if !words.contains(&l.text) {
                    words.push(l.text.clone());
                }
                let n = match b {
                    Group::Spawn(_) => steps,
                    Group::Files(_) => words.len(),
                };
                *prev = if n == 1 {
                    l
                } else {
                    Label {
                        text: b.many(n),
                        raw: None,
                        ..l
                    }
                };
                continue;
            }
            if prev.text == l.text {
                prev.running = l.running;
                continue;
            }
        }
        steps = 1;
        words = vec![l.text.clone()];
        out.push(l);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use link::json::Json;

    /// What today's app says of the same lines: `[command, now, done, browser part]`, written by steps.mjs.
    const TODAY: &str = include_str!("steps.json");

    fn text(j: Option<Json<'_>>) -> Option<String> {
        j?.str().map(|s| s.into_owned())
    }

    fn rows(key: &str) -> Vec<Vec<Json<'static>>> {
        let all = Json::parse_str(TODAY).unwrap().get(key).unwrap();
        let all: Vec<Vec<_>> = all
            .items()
            .unwrap()
            .map(|r| r.items().unwrap().collect())
            .collect();
        assert!(all.len() > 100, "{} of {key}", all.len());
        all
    }

    /// Fails with all that differ, not with the first.
    fn same<T: PartialEq + std::fmt::Debug>(all: impl Iterator<Item = (String, T, T)>) {
        let wrong: Vec<_> = all
            .filter(|(_, ours, theirs)| ours != theirs)
            .map(|(of, ours, theirs)| format!("{of:?}\n  ours   {ours:?}\n  theirs {theirs:?}"))
            .collect();
        assert!(wrong.is_empty(), "{} differ:\n{}", wrong.len(), wrong.join("\n"));
    }

    #[test]
    fn commands_read_as_they_do_today() {
        same(rows("commands").into_iter().map(|r| {
            let line = text(r.first().copied()).unwrap();
            let said = |t| command_said(&line, t).map(|p| p.text);
            let part = browser_part(&line).map(|w| w.join("\u{1f}"));
            let ours = [said(Tense::Now), said(Tense::Done), part];
            let theirs = [1, 2, 3].map(|i| text(r.get(i).copied()));
            (line, ours, theirs)
        }));
    }

    #[test]
    fn steps_read_as_they_do_today() {
        same(rows("actions").into_iter().map(|r| {
            let field = |i: usize| text(r.get(i).copied());
            let (kind, summary, target) = (field(0).unwrap(), field(1).unwrap(), field(2));
            let l = action(&Action {
                kind: &kind,
                summary: &summary,
                target: target.as_deref(),
                running: r[3].bool() == Some(true),
                failed: r[4].bool() == Some(true),
                exit: r[5].f64().map(|n| n as i64),
            });
            let l = l.map(|l| (l.text, l.raw, l.failed, l.running, l.prose));
            let theirs = field(6).map(|text| {
                let yes = |i: usize| r[i].bool() == Some(true);
                (text, field(7), field(8), yes(9), yes(10))
            });
            (format!("{kind} {summary} {target:?}"), l, theirs)
        }));
    }

    #[test]
    fn the_browser_reads_as_it_does_today() {
        same(rows("pages").into_iter().map(|r| {
            let field = |i: usize| text(r.get(i).copied());
            let (title, url) = (field(0), field(1));
            let ours = page_name(title.as_deref(), url.as_deref());
            (format!("{title:?} {url:?}"), ours, field(2))
        }));
        same(rows("results").into_iter().map(|r| {
            let field = |i: usize| text(r.get(i).copied());
            let (line, result) = (field(0).unwrap(), field(2));
            let ok = r[1].bool() == Some(true);
            let failed = browser_failed(&line, ok, result.as_deref());
            let title = opened_title(result.as_deref());
            (format!("{line} {result:?}"), [failed, title], [field(3), field(4)])
        }));
    }

    #[test]
    fn what_it_does_now() {
        let d = |kind| Doing {
            kind,
            ..Doing::default()
        };
        let path = Some("src/app/index.html");
        assert_eq!(
            doing(&Doing { path, ..d("edit") }).as_deref(),
            Some("Editing `index.html`")
        );
        let pattern = Some("a.*b");
        assert_eq!(
            doing(&Doing { pattern, ..d("read") }).as_deref(),
            Some("Searching the code")
        );
        let detail = Some("docs.rs/x");
        assert_eq!(
            doing(&Doing { detail, ..d("web") }).as_deref(),
            Some("Reading `docs.rs`")
        );
        assert_eq!(doing(&d("thinking")), None);
        assert_eq!(doing(&d("a kind from tomorrow")), None);
    }

    #[test]
    fn runs_of_steps_read_as_one() {
        let of = |kind, summary, target| {
            action(&Action {
                kind,
                summary,
                target,
                ..Action::default()
            })
        };
        let read = |f| of("tool_call", "Read", Some(f));
        let spawn = || of("tool_call", "mcp__fleetd__spawn_agent", None);
        let all = [
            read("a/x.rs"),
            read("b/y.rs"),
            read("a/x.rs"),
            spawn(),
            spawn(),
            of("command", "cargo test", None),
            of("command", "cargo test -p ui", None),
        ];
        let words: Vec<_> = merge(all.into_iter().flatten())
            .into_iter()
            .map(|l| l.text)
            .collect();
        assert_eq!(words, ["Read 2 files", "Started 2 agents", "Ran the tests"]);
    }
}
