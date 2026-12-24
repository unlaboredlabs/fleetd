//! Making a watcher, or changing how often and at what it looks.

use link::calls::automations::Ask;
use rune::Cx;

use super::form::EVERY;
use super::{Doing, Open, act, back, list, mine, words};
use crate::State as App;
use crate::kit::field::field;
use crate::screens::settings::parts::{Leaf, card, choice, leaf, setting};

const WHAT: &str = "automations.what";

fn save(s: &mut App) {
    let mine = mine(s);
    let form = &mut mine.watcher;
    (form.tried, form.error) = (true, None);
    let id = form.id().to_string();
    let ask = match &form.was {
        Some(was) => {
            let Some(edit) = form.changes(was) else {
                return;
            };
            if edit == Default::default() {
                mine.open = Open::List;
                return;
            }
            Ask::Update(id.clone(), edit)
        }
        None => {
            let (Some(new), Some(bot)) = (form.made(), mine.of.clone()) else {
                return;
            };
            Ask::Create(bot, new)
        }
    };
    let name = match (&mine.watcher.was, &ask) {
        (_, Ask::Create(_, new)) => new.name.clone(),
        (Some(was), _) => was.name.clone(),
        _ => String::new(),
    };
    act(s, &id, Doing::Save(name), ask);
}

pub(super) fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    let form = &s.screens.automations.watcher;
    let mut out = card(cx, "What it watches");
    if form.was.is_none() && form.kinds.len() > 1 {
        let all: Vec<(usize, &str)> = form.kinds.iter().map(words::kind).enumerate().collect();
        let pick = |s: &mut App, at| mine(s).watcher.picks(at);
        out = out.child(setting(cx, "Watch").control(choice(cx, "automations.kind", "Watch", &all, form.kind, pick)));
    }
    if form.something() {
        let what = field(cx, WHAT, "What to watch", &form.what, |s| &mut mine(s).watcher.what)
            .placeholder("Watch the checkout errors in Sentry")
            .describe("One sentence. Each look is a small run of the lead with it.")
            .error(form.wrong().filter(|_| form.tried))
            .autofocus()
            .on_submit(|s, _| save(s));
        out = out.child(rune::col().w_full().py(8.0).child(what.build()));
    }
    let every: Vec<(usize, &str)> = EVERY.iter().map(|(_, words)| *words).enumerate().collect();
    let pick = |s: &mut App, at| mine(s).watcher.every = at;
    let often = choice(cx, "automations.every", "How often", &every, form.every, pick);
    let label = if form.was.is_some() { "Save" } else { "Watch" };
    out = out
        .child(setting(cx, "How often").control(often))
        .child(list::foot(s, cx, form.id(), label, form.error.as_ref(), save));
    let title = form.was.as_ref().map_or("New watcher".into(), |a| format!("Edit {}", a.name));
    let from = form.was.as_ref().map_or("automations.watch".into(), |a| list::key(&a.id));
    leaf().title(title).back("Automations", from, |s, _| back(s)).child(out)
}
