//! The models of each company: which ones Leads, Agents and Auto choose from, and those added by their ID.

use link::calls::models::{Act, Company, Done, Entry};
use rune::{Cx, El, TextEdit, Tx, el, row};

use super::row::{boxed, input, quiet};
use super::settings::parts::{
    Card, Leaf, Tone, card as titled, empty, entry, leaf, list, live, loading, note, notice, said,
    setting,
};
use super::{At, act, again, ask, open, providers, sub, words};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, Kind};
use crate::theme;

const HINT: &str = "The models switched on here are the ones the Leads and Agents menus offer, the lead's Models list \
                    names and Auto picks from. A pick on a model switched off later keeps running on it.";
const FIELD: &str = "ai.add.id";

/// The ID typed to add, and how the last one went.
#[derive(Default)]
pub struct State {
    id: TextEdit,
    added: Option<String>,
}

impl State {
    pub fn added(&mut self, id: &str, got: Done) {
        self.id = TextEdit::new("");
        self.added = Some(match got {
            Done::Said(next) => next,
            _ => format!("{id} is on."),
        });
    }
}

fn mine(s: &mut App) -> &mut State {
    &mut s.screens.models.available
}

fn editor(s: &App) -> bool {
    s.screens
        .models
        .read
        .available
        .last
        .as_ref()
        .is_some_and(|a| a.can_edit)
}

/// Why the list can't be read anew.
pub fn unread(s: &App, cx: &Cx<App>) -> Option<El> {
    let why = s
        .screens
        .models
        .read
        .available
        .trouble
        .as_ref()
        .filter(|_| live(s))?;
    let words = format!("Couldn't read the models: {}", said(why));
    let retry = kit::button(cx, "ai.models.again", "Try again", Kind::Secondary, again);
    Some(notice(cx, Tone::Danger, words, Some(retry.into())))
}

/// "Available models", where the companies have no pages of their own.
pub fn card(s: &App, cx: &mut Cx<App>) -> Card {
    let read = &s.screens.models.read.available;
    let out = titled(cx, "Available models")
        .reveal("ai.models")
        .hint(HINT)
        .children(unread(s, cx));
    let Some(all) = &read.last else {
        return out.children(read.trouble.is_none().then(|| loading(cx)));
    };
    let connected: Vec<_> = all.companies.iter().filter(|c| c.connected).collect();
    if connected.is_empty() {
        return out.child(note(cx, "Connect a company above to pick its models."));
    }
    let rows = connected.into_iter().map(|c| {
        let on = c
            .models
            .iter()
            .filter(|m| s.screens.models.offered(m))
            .count();
        let row = entry(
            cx,
            format!("ai.models.{}", c.company),
            words::company_of(&c.company),
        );
        let row = row.meta(format!("{on} of {} enabled", c.models.len()));
        match Company::of(&c.company) {
            Some(of) => row.opens(move |s: &mut App| open(s, At::Offers(of))).into(),
            None => row.into(),
        }
    });
    out.child(list("Companies' models", rows))
}

/// A company's models on a page of their own.
pub fn page(s: &App, cx: &mut Cx<App>, c: Company) -> Leaf {
    let mut out = leaf().title(format!("{} models", words::company(c)));
    if editor(s) {
        out = out.child(custom(s, cx, c));
    }
    let out = out.child(models(s, cx, c, false));
    sub(s, out, format!("ai.models.{}", c.id()))
}

fn wrong<'a>(s: &'a App, c: Company) -> Option<&'a link::model::Trouble> {
    s.screens
        .models
        .wrong(|a| matches!(a, Act::AddModel(of, _) if *of == c))
}

fn testing(s: &App, c: Company) -> bool {
    s.screens
        .models
        .doing
        .iter()
        .any(|a| matches!(a, Act::AddModel(of, _) if *of == c))
}

fn add(s: &mut App, c: Company) {
    let id = s.screens.models.available.id.text.trim().to_owned();
    if id.is_empty() || testing(s, c) {
        return;
    }
    mine(s).added = None;
    act(s, Act::AddModel(c, id));
}

fn typed(s: &mut App, _: &mut Tx) {
    mine(s).added = None;
    s.screens
        .models
        .failed
        .retain(|(a, _)| !matches!(a, Act::AddModel(..)));
}

fn button(s: &App, cx: &Cx<App>, c: Company, kind: Kind) -> kit::Button {
    let busy = testing(s, c);
    let label = if busy { "Testing…" } else { "Test and add" };
    let none = s.screens.models.available.id.text.trim().is_empty();
    kit::button(cx, "ai.add.go", label, kind, move |s: &mut App| add(s, c))
        .busy(busy)
        .disabled(none || !live(s))
}

/// The field to add a model by its ID.
fn typing(s: &App, cx: &Cx<App>, c: Company, hint: &str) -> El {
    let t = theme::of(cx);
    let label = format!("{} model ID", words::company(c));
    let edit = &s.screens.models.available.id;
    let field = input(t, FIELD, &label, hint, edit, |s| &mut mine(s).id)
        .on_input_change(typed)
        .on_submit(move |s: &mut App, _: &mut Tx| add(s, c));
    let field = boxed(t, field);
    if testing(s, c) || !live(s) {
        field.disabled(true).opacity(0.5)
    } else {
        field
    }
}

/// How adding one went.
fn went(s: &App, cx: &Cx<App>, c: Company) -> Option<El> {
    if let Some(why) = wrong(s, c) {
        return Some(
            quiet(cx, said(why))
                .color(theme::of(cx).danger)
                .role("alert"),
        );
    }
    let words = s.screens.models.available.added.clone()?;
    Some(quiet(cx, words).role("status"))
}

/// "Custom models": where there is room to say what it is for.
fn custom(s: &App, cx: &mut Cx<App>, c: Company) -> Card {
    let hint = format!(
        "Type {}'s own ID for a model this list doesn't have. fleetd checks it against the key's models list, else \
         makes one tiny call on it, and saves it only if that works.",
        words::company(c)
    );
    let example = match c {
        Company::Claude => "claude-…",
        Company::Google => "gemini-…",
        Company::Openai => "gpt-…",
        Company::Xai => "grok-…",
    };
    let field = typing(s, cx, c, example).w(200.0);
    let mut row = setting(cx, "Add a model ID").hint(hint).control(field);
    row = row.control(button(s, cx, c, Kind::Secondary));
    if let Some(went) = went(s, cx, c) {
        row = row.below(went.mt(-6.0));
    }
    titled(cx, "Custom models").child(row)
}

/// The same in one field, over the list it adds to.
fn inline(s: &App, cx: &Cx<App>, c: Company) -> El {
    let t = theme::of(cx);
    let some = !s.screens.models.available.id.text.trim().is_empty();
    let field = typing(s, cx, c, "Add a model by its ID")
        .w_full()
        .pl(34.0)
        .pr(if some { 118.0 } else { 12.0 });
    let glyph =
        row()
            .absolute(11.0, 0.0)
            .h(36.0)
            .items_center()
            .child(icon(&icons::PLUS, 15.0, t.quiet));
    let go = some.then(|| {
        let go = El::from(button(s, cx, c, Kind::Quiet)).h(26.0);
        row()
            .absolute(0.0, 5.0)
            .w_full()
            .pr(5.0)
            .justify_end()
            .hover_passes_below()
            .child(go)
    });
    let field = el().w_full().child(field).child(glyph).children(go);
    rune::col()
        .w_full()
        .gap(8.0)
        .pb(8.0)
        .child(field)
        .children(went(s, cx, c))
}

/// "Models": each a switch. On its company's page, `inline`, the field to add one stands over them.
pub fn models(s: &App, cx: &mut Cx<App>, c: Company, inlined: bool) -> Card {
    let mut out = titled(cx, "Models").children(unread(s, cx));
    let editor = editor(s);
    let Some(offers) = s.screens.models.offers(c) else {
        let waits = s.screens.models.read.available.last.is_none();
        return out.children(
            (waits && s.screens.models.read.available.trouble.is_none()).then(|| loading(cx)),
        );
    };
    if editor && inlined {
        out = out.child(inline(s, cx, c));
    } else if !editor {
        out = out.child(note(
            cx,
            "Only the workspace's owners and admins switch models on or off.",
        ));
    }
    if offers.models.is_empty() {
        return out.child(empty(cx, "No models yet", el()));
    }
    out.children(
        offers
            .models
            .iter()
            .map(|m| line(s, cx, m, editor))
            .collect::<Vec<_>>(),
    )
}

fn line(s: &App, cx: &Cx<App>, m: &Entry, editor: bool) -> El {
    let on = s.screens.models.offered(m);
    let (id, fast) = (m.id.clone(), m.fast);
    let of = |a: &Act| matches!(a, Act::Model { id, fast, .. } if *id == m.id && *fast == m.fast);
    let line = match s.screens.models.wrong(of) {
        Some(why) => Some((format!("Not changed: {}", said(why)), true)),
        None => words::entry(m, on),
    };
    let key = format!("ai.model.{}{}", m.id, if m.fast { "+fast" } else { "" });
    let mut out = setting(cx, m.name.clone());
    if m.custom && editor {
        let gone = Act::RemoveModel(m.id.clone());
        let remove = kit::button(
            cx,
            format!("{key}.remove"),
            "Remove",
            Kind::Quiet,
            move |s: &mut App| {
                ask(s, gone.clone());
            },
        );
        out = out.control(remove.disabled(!live(s)));
    }
    let toggle = move |s: &mut App| {
        act(
            s,
            Act::Model {
                id: id.clone(),
                fast,
                on: !on,
            },
        )
    };
    out = out.control(kit::switch(
        cx,
        key,
        &m.name,
        on,
        !(editor && live(s)),
        toggle,
    ));
    match line {
        Some((words, true)) => {
            out = out.below(
                quiet(cx, words)
                    .color(theme::of(cx).danger)
                    .role("alert")
                    .mt(-8.0),
            );
        }
        Some((words, false)) => out = out.line(words),
        None => {}
    }
    out.into()
}

/// "Remove X?"
pub fn question(s: &App, cx: &mut Cx<App>, act: &Act) -> Option<El> {
    let Act::RemoveModel(id) = act else {
        return None;
    };
    let all = s
        .screens
        .models
        .read
        .available
        .last
        .iter()
        .flat_map(|a| &a.companies);
    let m = all.flat_map(|c| &c.models).find(|m| m.id == *id)?;
    let keeps = if m.pinned {
        " The picks on it keep running on it."
    } else {
        ""
    };
    let words = format!("{id} leaves this list; add it again to bring it back.{keeps}");
    Some(providers::removing(
        s,
        cx,
        act,
        format!("Remove {}?", m.name),
        words,
    ))
}
