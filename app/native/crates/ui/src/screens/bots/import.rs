//! Your memory, brought from another assistant: a prompt to ask it with, and a field for its answer.

use link::calls::bots::{Act, Done, Got, Imported, Read};
use rune::{Cx, El, TextEdit, Tx, col, el, row, text};

use super::super::settings::parts::{Tone, card, list, live, loading, notice, said, setting};
use super::super::{Place, go, settings};
use super::bits::grow;
use super::memory::{mine, state};
use super::{act, failed, kept, words};
use crate::State as App;
use crate::kit::{self, Kind, Selects};
use crate::theme::{self, Weight, radius};

const COPIED_MS: i64 = 1500;

#[derive(Default)]
pub struct State {
    open: bool,
    answer: TextEdit,
    copied: i64,
    went: Option<Went>,
}

enum Went {
    In(Imported),
    NoBot,
}

impl State {
    #[cfg(test)]
    pub fn typed(&self) -> &str {
        &self.answer.text
    }
    pub fn unsaved(mut self) -> State {
        self.open &= !self.answer.text.trim().is_empty();
        State { open: self.open, answer: self.answer, ..State::default() }
    }
}

pub(super) fn did(s: &mut App, done: Done) {
    let mine = &mut mine(s).import;
    mine.went = match done {
        Done::Imported(it) => {
            mine.answer = TextEdit::default();
            Some(Went::In(it))
        }
        Done::NoBot => Some(Went::NoBot),
        _ => None,
    };
}

fn entries(n: usize) -> String {
    if n == 1 { "1 entry".into() } else { format!("{n} entries") }
}

/// How many went in, then what was left out and why.
fn summary(it: &Imported) -> String {
    let count = |why: &str| it.skipped.iter().filter(|x| x.why == why).count();
    let (there, secret) = (count("duplicate"), count("secret"));
    let head = match it.added.len() {
        0 if count("full") > 0 => "Nothing was added: your memory is full.".into(),
        0 if it.skipped.is_empty() => "Nothing to add: the answer held nothing about you.".into(),
        0 if there == it.skipped.len() => "Nothing new to add: your memory already says it.".into(),
        0 => "Nothing was added.".to_string(),
        n => format!("Added {} to your memory.", entries(n)),
    };
    let skipped = [(there, "already there"), (secret, "holding a secret")];
    let skipped: Vec<String> = skipped.iter().filter(|(n, _)| *n > 0).map(|(n, why)| format!("{n} {why}")).collect();
    if skipped.is_empty() { head } else { format!("{head} Skipped {}.", skipped.join(", ")) }
}

fn step(cx: &Cx<App>, title: &str, control: Option<El>, under: Vec<El>) -> El {
    let title = text(title.to_string()).font(theme::md().medium()).color(theme::of(cx).text).wrap();
    let head = row().w_full().items_center().justify_between().gap(16.0).child(title.shrink().min_w(0.0)).children(control);
    col().w_full().gap(8.0).py(10.0).child(head).children(under)
}

fn ask(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let read = kept(s, &Read::ImportWords);
    let prompt = match &read.last {
        Some(Got::ImportWords(it)) => Some(it),
        _ => None,
    };
    let until = state(s).import.copied + COPIED_MS;
    let copied = cx.unix_ms() < until;
    if copied {
        cx.wake_at_unix(until);
    }
    let words = prompt.cloned().unwrap_or_default();
    let press = move |s: &mut App, tx: &mut Tx| {
        tx.copy(&words);
        mine(s).import.copied = crate::now();
    };
    let label = if copied { "Copied" } else { "Copy prompt" };
    let button = kit::button(cx, "import.copy", label, Kind::Secondary, press).disabled(prompt.is_none()).build();
    let shown = match (prompt, &read.trouble) {
        (Some(words), _) => {
            let words = text(words.clone()).font(theme::xs()).color(t.quiet).w_full().wrap().selects(t).key("import.words");
            el().key("import.prompt")
                .w_full()
                .max_h(160.0)
                .radius(radius::MD)
                .fill(t.settings_fill)
                .scroll(rune::ScrollSpec::default())
                .role("group")
                .label("The prompt to copy")
                .child(col().w_full().padding(12.0).child(words))
        }
        (None, Some(why)) => {
            let again = kit::button(cx, "import.again", "Try again", Kind::Secondary, super::again).build();
            notice(cx, Tone::Danger, said(why), Some(again))
        }
        (None, None) => loading(cx),
    };
    step(cx, "1. Copy this prompt into a chat with your other AI assistant", Some(button), vec![shown])
}

fn answer(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let mine_ = &state(s).import;
    let busy = s.screens.bots.doing.iter().any(|act| matches!(act, Act::Import(_)));
    let field = grow(cx, "import.answer", "The other assistant's answer", &mine_.answer, (6, 16), theme::md(), |s| {
        &mut mine(s).import.answer
    });
    let field = field.placeholder("Paste your memory details here", t.quiet).disabled(busy);
    let press = |s: &mut App| {
        let mine = &mut mine(s).import;
        mine.went = None;
        let text = mine.answer.text.clone();
        act(s, Act::Import(text));
    };
    let label = if busy { "Adding to Memory…" } else { "Add to Memory" };
    let ready = live(s) && !mine_.answer.text.trim().is_empty();
    let button = kit::button(cx, "import.add", label, Kind::Primary, press).busy(busy).disabled(!ready && !busy);
    let says = if busy {
        "Your Claude is reading it; this can take a minute."
    } else {
        "Everyone on this workspace can read what it writes."
    };
    let says = text(says).font(theme::xs()).color(t.quiet).wrap().shrink().min_w(0.0).role("status");
    let mut under = vec![field, row().w_full().items_center().gap(12.0).child(button.build()).child(says)];
    match &mine_.went {
        Some(Went::In(it)) => under.extend(went(cx, it)),
        Some(Went::NoBot) => {
            let press = |s: &mut App, tx: &mut Tx| {
                settings::close(s);
                go(s, Place::NewBot, tx);
            };
            let button = kit::button(cx, "import.bot", "Add a bot", Kind::Secondary, press).build();
            let words = "Import memory runs in a bot, and there is none yet. Add one, then import again.";
            under.push(notice(cx, Tone::Danger, words, Some(button)));
        }
        None => under.extend(failed(s, cx, |act| matches!(act, Act::Import(_)))),
    }
    step(cx, "2. Paste the answer below to add it to your memory", None, under)
}

fn went(cx: &Cx<App>, it: &Imported) -> Vec<El> {
    let t = theme::of(cx);
    let small = |words: String| text(words).font(theme::xs()).color(t.quiet).wrap();
    let mut out = vec![text(summary(it)).font(theme::sm()).color(t.text).wrap().role("status")];
    let full: Vec<El> = it.skipped.iter().filter(|x| x.why == "full").map(|x| small(format!("• {}", x.text)).role("listitem")).collect();
    if !full.is_empty() {
        out.push(small(format!(
            "{} didn't fit under your memory's cap of {} characters, so the more lasting ones went in first. Trim your \
             memory, then import again to add these:",
            entries(full.len()),
            words::grouped(it.cap)
        )));
        out.push(list("Left out", full));
    }
    out
}

/// None on a hub that can't.
pub(super) fn card_of(s: &App, cx: &Cx<App>) -> Option<El> {
    let read = kept(s, &Read::ImportWords);
    if read.last.is_none() && read.trouble.as_ref().is_some_and(|why| why.code == "not_found") {
        return None;
    }
    let it = &state(s).import;
    let open = it.open;
    let press = |s: &mut App| {
        let it = &mut mine(s).import;
        it.open = !it.open;
    };
    let label = if open { "Close" } else { "Import…" };
    let button = kit::button(cx, "import.open", label, if open { Kind::Quiet } else { Kind::Secondary }, press).build();
    let hint = "Bring what another AI assistant knows about you, so you don't teach it all again.";
    let mut row = setting(cx, "Import from another assistant").hint(hint).control(button.expanded(open));
    if let (false, Some(Went::In(done))) = (open, &it.went) {
        row = row.line(summary(done));
    }
    let mut out = card(cx, "Import memory").reveal("import-memory").child(row);
    if open {
        out = out.child(ask(s, cx)).child(answer(s, cx));
    }
    Some(out.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use link::calls::bots::{Added, Skipped};

    #[test]
    fn an_import_says_what_went_in_and_what_not() {
        let it = |added: usize, skipped: &[&str]| {
            let one = |why: &&str| Skipped { text: "x".into(), why: why.to_string() };
            let added = vec![Added { text: "x".into(), replaced: None }; added];
            summary(&Imported { added, skipped: skipped.iter().map(one).collect(), cap: 9, chars: 9, prompt: String::new() })
        };
        assert_eq!(it(1, &[]), "Added 1 entry to your memory.");
        assert_eq!(it(2, &["duplicate", "secret"]), "Added 2 entries to your memory. Skipped 1 already there, 1 holding a secret.");
        assert_eq!(it(0, &[]), "Nothing to add: the answer held nothing about you.");
        assert_eq!(it(0, &["duplicate"]), "Nothing new to add: your memory already says it. Skipped 1 already there.");
        assert_eq!(it(0, &["full", "duplicate"]), "Nothing was added: your memory is full. Skipped 1 already there.");
        assert_eq!(it(0, &["secret"]), "Nothing was added. Skipped 1 holding a secret.");
    }
}
