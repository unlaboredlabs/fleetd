//! What used an item: its last twenty uses on its page, and all of them in a dialog, a hundred at a time.

use link::calls::vault::{Ask, Item, Outcome, PAGE, Used};
use link::model::Trouble;
use rune::{Cx, El, col, row, text};

use super::{Body, Sheet, bot_title, model, shell};
use crate::State as App;
use crate::kit::{self, Kind};
use crate::screens::settings::parts::{Kept, Row, Tone, entry, list, note, setting};
use crate::{theme, words};

/// Uses on an item's own page.
const LAST: usize = 20;

pub struct All {
    item: String,
    title: String,
    /// Where each page before this one began.
    before: Vec<Option<u64>>,
    /// Where the one on show begins: `None` for the newest.
    at: Option<u64>,
    got: Kept<(Vec<Used>, bool)>,
}

/// On its own page.
pub fn of_item(s: &App, cx: &Cx<App>, it: &Item, used: Option<&Vec<Used>>) -> Vec<El> {
    let head = setting(cx, "Activity");
    let Some(used) = used else {
        return vec![head.line("Loading…").into()];
    };
    if used.is_empty() {
        return vec![head.line("Not used yet.").into()];
    }
    let all = (used.len() >= LAST).then(|| {
        let (item, title) = (it.id.clone(), model::title(it).to_string());
        kit::button(cx, "vault.activity.all", "All activity", Kind::Secondary, move |s: &mut App| {
            let (before, got) = (Vec::new(), Kept::default());
            let all = All { item: item.clone(), title: title.clone(), before, at: None, got };
            s.screens.vault.sheet(Body::Activity(all));
            s.send(Ask::Activity { item: item.clone(), before: None }.into());
        })
    });
    let head = all.into_iter().fold(head, Row::control);
    vec![head.into(), uses(s, cx, &used[..used.len().min(LAST)])]
}

fn uses(s: &App, cx: &Cx<App>, used: &[Used]) -> El {
    let (now, h24) = (super::now(s), cx.uses_24_hour_time());
    let t = theme::of(cx);
    let one = |e: &Used| -> El {
        let (what, more) = model::use_of(e, |id| bot_title(s, id));
        let when = text(model::moment(e.at, now, h24)).font(theme::sm()).color(t.quiet);
        let when = when.help(words::day_line(e.at, now, h24));
        let mut row = entry(cx, format!("vault.use.{}", e.n), what).control(when);
        match e.outcome {
            Outcome::Failed => row = row.state("failed", Tone::Danger),
            Outcome::Refused => row = row.state("refused", Tone::Danger),
            _ => {}
        }
        if !more.is_empty() {
            row = row.line(more);
        }
        row.into()
    };
    list("Activity", used.iter().map(one))
}

pub fn heard(s: &mut App, item: &str, before: Option<u64>, got: Result<(Vec<Used>, bool), Trouble>) {
    if let Some(Sheet { body: Body::Activity(all), .. }) = &mut s.screens.vault.sheet
        && all.item == item
        && all.at == before
    {
        all.got.heard(got);
    }
}

fn turn(s: &mut App, older: bool) {
    let Some(Sheet { body: Body::Activity(all), .. }) = &mut s.screens.vault.sheet else {
        return;
    };
    if older {
        let last = all.got.last.as_ref().and_then(|(used, _)| used.last()).map(|e| e.n);
        if last.is_none() {
            return;
        }
        all.before.push(all.at);
        all.at = last;
    } else {
        all.at = all.before.pop().flatten();
    }
    all.got = Kept::default();
    again(s);
}

fn again(s: &mut App) {
    if let Some(Sheet { body: Body::Activity(all), .. }) = &s.screens.vault.sheet {
        let ask = Ask::Activity { item: all.item.clone(), before: all.at };
        s.send(ask.into());
    }
}

pub fn dialog(s: &App, cx: &Cx<App>, all: &All) -> El {
    let rows = all.got.view(s, cx, "the activity", again, |(used, _)| match used.is_empty() {
        true => vec![note(cx, "Nothing earlier.")],
        false => vec![uses(s, cx, used)],
    });
    let more = all.got.last.as_ref().is_some_and(|(_, more)| *more);
    let page = |key: &str, words: &str, on: bool, older: bool| {
        let go = move |s: &mut App| turn(s, older);
        kit::button(cx, key, words, Kind::Secondary, go).disabled(!on).build()
    };
    let mut foot = Vec::new();
    if more || !all.before.is_empty() {
        let from = all.before.len() * PAGE + 1;
        let to = from - 1 + all.got.last.as_ref().map_or(0, |(used, _)| used.len());
        let t = theme::of(cx);
        let said = if to >= from { format!("{from} to {to}") } else { String::new() };
        foot.push(row().grow(1.0).self_center().child(text(said).font(theme::sm()).color(t.quiet)));
        foot.push(page("vault.newer", "Newer", !all.before.is_empty(), false));
        foot.push(page("vault.older", "Older", more, true));
    }
    foot.push(kit::button(cx, "vault.done", "Done", Kind::Secondary, super::close).build());
    let title = format!("{}: all activity", all.title);
    shell(cx, title, None, vec![col().w_full().children(rows)], foot, super::WIDE)
}
