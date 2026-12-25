//! The reports a bot's words link: `[Title](artifact:<name>)` or a bare `artifact:<name>`, one version of it as
//! `artifact:<name>@<version>`, another bot's as `artifact:<bot>/<name>`. Each has its card under the words.

use std::borrow::Cow;
use std::hash::{DefaultHasher, Hash, Hasher};

use link::calls::files::{Ask, Summary, Trouble};
use link::model::{Author, Bot, BotId, Message};
use rune::{El, Tx, col, row, text};

use super::{Got, say};
use crate::State as App;
use crate::icons::icon;
use crate::screens::part::Place;
use crate::theme::{self, QUICK, Theme, Weight, radius};

const SCHEME: &str = "artifact:";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Target<'a> {
    bot: Option<&'a str>,
    name: &'a str,
    version: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Linked<'a> {
    /// A titled link's own words.
    words: Option<&'a str>,
    to: Target<'a>,
}

/// How much of the text's start `fits` takes.
fn run(of: &str, fits: impl Fn(u8) -> bool) -> usize {
    of.bytes().position(|b| !fits(b)).unwrap_or(of.len())
}

/// `[<bot>/]<name>[@<version>]` at the start of the text, and how long it is.
fn target(of: &str) -> Option<(Target<'_>, usize)> {
    let word = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-');
    let n = run(of, word);
    let named = (1..=64).contains(&n)
        && of.as_bytes()[0].is_ascii_alphanumeric()
        && of.as_bytes().get(n) == Some(&b'/');
    let bot = named.then(|| &of[..n]);
    let from = if named { n + 1 } else { 0 };
    let rest = &of[from..];
    let mut end = run(rest, |b| b.is_ascii_lowercase() || b.is_ascii_digit());
    if end == 0 {
        return None;
    }
    while rest.as_bytes().get(end) == Some(&b'-') {
        match run(&rest[end + 1..], |b| b.is_ascii_lowercase() || b.is_ascii_digit()) {
            0 => break,
            n => end += 1 + n,
        }
    }
    let (name, mut end) = (&rest[..end], from + end);
    let digits = of[end..].strip_prefix('@').map_or("", |v| &v[..run(v, |b| b.is_ascii_digit())]);
    let version = (!digits.starts_with('0') && digits.len() < 10).then(|| digits.parse().ok()).flatten();
    if version.is_some() {
        end += 1 + digits.len();
    }
    Some((Target { bot, name, version }, end))
}

/// Every link to a report outside code, with where it stands.
fn each<'a>(md: &'a str, mut found: impl FnMut(std::ops::Range<usize>, Linked<'a>)) {
    let bytes = md.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let rest = &md[i..];
        let step = match bytes[i] {
            b'`' if rest.starts_with("```") => rest[3..].find("```").map_or(rest.len(), |n| n + 6),
            b'`' => {
                let end = rest[1..].find(['`', '\n']).filter(|n| rest.as_bytes()[n + 1] == b'`');
                end.map_or(1, |n| n + 2)
            }
            b'[' => titled(rest).map_or(1, |(link, n)| {
                found(i..i + n, link);
                n
            }),
            b'a' if rest.starts_with(SCHEME) => {
                let glued = |b: u8| b.is_ascii_alphanumeric() || b"_/:.(<[-".contains(&b);
                let more = |b: &u8| b.is_ascii_alphanumeric() || b"_/@-".contains(b);
                let free = i == 0 || !glued(bytes[i - 1]);
                match target(&rest[SCHEME.len()..]).filter(|_| free) {
                    Some((to, n)) if !bytes.get(i + SCHEME.len() + n).is_some_and(more) => {
                        let n = SCHEME.len() + n;
                        found(i..i + n, Linked { words: None, to });
                        n
                    }
                    _ => SCHEME.len(),
                }
            }
            _ => rest.chars().next().map_or(1, char::len_utf8),
        };
        i += step;
    }
}

fn titled(of: &str) -> Option<(Linked<'_>, usize)> {
    let end = of.find([']', '\n']).filter(|n| *n > 1)?;
    let at = of[end..].strip_prefix("](artifact:")?;
    let (to, n) = target(at)?;
    let words = Some(&of[1..end]);
    at[n..].starts_with(')').then(|| (Linked { words, to }, of.len() - at.len() + n + 1))
}

fn linked(md: &str) -> Vec<Linked<'_>> {
    let mut out: Vec<Linked> = Vec::new();
    if md.contains(SCHEME) {
        each(md, |_, l| {
            if out.iter().all(|o| o.to != l.to) {
                out.push(l);
            }
        });
    }
    out
}

/// The words with a bare reference made a link, in the code voice.
pub(crate) fn marked(md: &str) -> Cow<'_, str> {
    if !md.contains(SCHEME) {
        return md.into();
    }
    let (mut out, mut done) = (String::new(), 0);
    each(md, |at, l| {
        if l.words.is_none() {
            let bare = &md[at.clone()];
            out.push_str(&md[done..at.start]);
            out.push_str(&format!("[`{bare}`]({bare})"));
            done = at.end;
        }
    });
    if done == 0 {
        return md.into();
    }
    out.push_str(&md[done..]);
    out.into()
}

/// A bot's name in a link: its title's letters and digits, small, a hyphen between.
fn slug(title: &str) -> String {
    let mut out = String::new();
    for c in title.trim().to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
        if out.len() >= 40 {
            break;
        }
    }
    out.truncate(out.trim_end_matches('-').len());
    out
}

/// The one bot a link names, by its id or its title; none for a name two of them have.
fn named<'a>(bots: &'a [Bot], name: &str) -> Option<&'a BotId> {
    let by_id = bots.iter().any(|b| b.id.project == name);
    let low = name.to_ascii_lowercase();
    let mut all = bots.iter().filter(|b| if by_id { b.id.project == name } else { slug(&b.title) == low });
    let one = all.next()?;
    all.next().is_none().then_some(&one.id)
}

fn bot_of<'a>(s: &'a App, to: Target) -> Option<&'a BotId> {
    match to.bot {
        Some(name) => named(&s.bots, name),
        None => s.open.as_ref(),
    }
}

enum Stands<'a> {
    Listed(&'a Summary),
    /// The list isn't here yet.
    Coming,
    /// The workspace doesn't list it.
    Not,
}

fn stands<'a>(s: &'a App, bot: &BotId, name: &str) -> Stands<'a> {
    match s.screens.files.list(bot) {
        Some(Got { good: Some(all), .. }) => {
            all.artifacts.iter().find(|a| a.name == name).map_or(Stands::Not, Stands::Listed)
        }
        Some(Got { trouble: Some(Trouble::Says(_) | Trouble::Forbidden(_)), .. }) => Stands::Not,
        _ => Stands::Coming,
    }
}

fn texts(m: &Message) -> impl Iterator<Item = &str> {
    let whole = m.parts.is_empty().then_some(m.text.as_str());
    let parts = m.parts.iter().filter(|p| p.block.is_none()).map(|p| p.text.as_str());
    let lead = m.author == Author::Lead && !m.mine;
    whole.into_iter().chain(parts).filter(move |t| lead && t.contains(SCHEME))
}

/// Asks for the lists the messages' links need, once each.
pub(crate) fn wanted(s: &mut App) {
    let mut bots: Vec<BotId> = Vec::new();
    for l in s.messages.iter().flat_map(texts).flat_map(linked) {
        if let Some(bot) = bot_of(s, l.to)
            && s.screens.files.list(bot).is_none()
            && !bots.contains(bot)
        {
            bots.push(bot.clone());
        }
    }
    for bot in bots {
        s.screens.files.lists.push((bot.clone(), Got::default()));
        s.send(Ask::List(bot).into());
    }
}

/// What a message's cards show, for the chat's memo of its row; 0 when it links none.
pub(crate) fn seen(s: &App, m: &Message) -> u64 {
    let mut all = texts(m).flat_map(linked).peekable();
    if all.peek().is_none() {
        return 0;
    }
    let mut hash = DefaultHasher::new();
    for l in all {
        match bot_of(s, l.to).map(|bot| stands(s, bot, l.to.name)) {
            Some(Stands::Listed(a)) => (a.newest.version, &a.newest.title).hash(&mut hash),
            Some(Stands::Coming) => 1.hash(&mut hash),
            Some(Stands::Not) | None => 2.hash(&mut hash),
        }
    }
    hash.finish()
}

/// Opens the report an `artifact:` link names; false for any other link.
pub(crate) fn follow(s: &mut App, to: &str, tx: &mut Tx) -> bool {
    let Some(of) = to.trim().strip_prefix(SCHEME) else {
        return false;
    };
    if let Some((to, n)) = target(of)
        && n == of.len()
        && let Some(bot) = bot_of(s, to).cloned()
    {
        crate::screens::go(s, Place::Artifact(bot, to.name.into(), to.version), tx);
    }
    true
}

/// The cards of the reports the words link, each once, in the order they are first named.
pub(crate) fn cards(s: &App, t: &'static Theme, words: &str, id: &str) -> Option<El> {
    let cards: Vec<El> = linked(words).into_iter().filter_map(|l| card(s, t, l, id)).collect();
    (!cards.is_empty()).then(|| col().w_full().gap(8.0).mt(8.0).children(cards))
}

fn card(s: &App, t: &'static Theme, l: Linked, id: &str) -> Option<El> {
    let bot = bot_of(s, l.to)?;
    let newest = match stands(s, bot, l.to.name) {
        Stands::Listed(a) => Some(&a.newest),
        Stands::Coming => None,
        Stands::Not => return None,
    };
    let title = newest.map_or(l.words.unwrap_or(l.to.name), |v| &v.title).to_string();
    let format = newest.map_or("md", |v| &v.format);
    let meta = newest.map(|v| {
        let version = l.to.version.unwrap_or(v.version);
        let version = (version > 1 || l.to.version.is_some()).then(|| format!("version {version}"));
        let all = [Some(say::format(format)), version, Some(v.by.clone())];
        all.into_iter().flatten().filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" · ")
    });
    let to = Place::Artifact(bot.clone(), l.to.name.into(), l.to.version);
    let key = format!("report.{id}.{}/{}@{}", l.to.bot.unwrap_or(""), l.to.name, l.to.version.unwrap_or(0));
    let line = |words: String, style| text(words).font(style).truncate();
    let words = col()
        .grow(1.0)
        .min_w(0.0)
        .gap(2.0)
        .child(line(title.clone(), theme::body().medium()).color(t.text))
        // Its line is held while the list loads, so that the card doesn't grow as it comes.
        .child(line(meta.unwrap_or_else(|| " ".into()), theme::xs()).color(t.quiet));
    let glyph = row().h(theme::body().line_height).items_center().child(icon(say::format_glyph(format), 18.0, t.quiet));
    Some(
        row()
            .key(key)
            .w(420.0)
            .max_w_full()
            .px(12.0)
            .py(8.0)
            .gap(12.0)
            .items_start()
            .radius(radius::CARD)
            .border(1.0, t.hairline)
            .fill(t.raised)
            .hover(t.hover)
            .hover_motion(QUICK, QUICK)
            .cursor(rune::Cursor::Pointer)
            .role("button")
            .label(format!("Open {title}"))
            .focusable(true)
            .on_press(move |s: &mut App, tx: &mut Tx| crate::screens::go(s, to.clone(), tx))
            .child(glyph)
            .child(words),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn said(md: &str) -> Vec<String> {
        let one = |l: Linked| {
            let Target { bot, name, version } = l.to;
            format!("{}|{}|{name}|{}", l.words.unwrap_or(""), bot.unwrap_or(""), version.unwrap_or(0))
        };
        linked(md).into_iter().map(one).collect()
    }

    #[test]
    fn links_are_found_outside_code_each_once() {
        assert_eq!(said("See [The sweep](artifact:sweep@3) and artifact:sweep."), ["The sweep||sweep|3", "||sweep|0"]);
        assert_eq!(said("[é](artifact:a-b) [x](artifact:a-b) artifact:shop/plan-2"), ["é||a-b|0", "|shop|plan-2|0"]);
        let none = [
            "`artifact:a`",
            "```\nartifact:a\n[x](artifact:b)\n```",
            "```\nartifact:a",
            "xartifact:a",
            "(artifact:a)",
            "https://x.dev/artifact:a",
            "artifact:a@0",
            "artifact:a-",
            "artifact:A",
            "artifact:a/b/c",
            "[x](artifact:a b)",
            "artifact:",
        ];
        for md in none {
            assert!(said(md).is_empty(), "{md}");
        }
        assert_eq!(said("a ` b artifact:c"), ["||c|0"]);
    }

    #[test]
    fn a_bare_one_reads_as_a_link() {
        let md = "Done: artifact:sweep@2, `artifact:x`";
        assert_eq!(marked(md), "Done: [`artifact:sweep@2`](artifact:sweep@2), `artifact:x`");
        assert!(matches!(marked("[a](artifact:b)"), Cow::Borrowed(_)));
    }

    #[test]
    fn another_bot_is_found_by_its_id_or_its_only_title() {
        let bot = |project: &str, title: &str| Bot {
            id: BotId {
                machine: "devbox".into(),
                project: project.into(),
            },
            title: title.into(),
            ..Bot::default()
        };
        let bots = [bot("p1", "Unlabored  Labs!"), bot("p2", "Shop"), bot("p3", "shop"), bot("shop-b", "p2")];
        let found = |name| named(&bots, name).map(|b| b.project.as_str());
        assert_eq!(found("unlabored-labs"), Some("p1"));
        assert_eq!(found("Unlabored-Labs"), Some("p1"));
        assert_eq!(found("shop"), None);
        assert_eq!(found("p2"), Some("p2"));
        assert_eq!(found("other"), None);
    }
}
