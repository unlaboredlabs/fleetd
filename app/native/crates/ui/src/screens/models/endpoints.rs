//! An endpoint of the workspace's own: how it stands, the models it lists and which of them are on, and a page for each
//! of those.

use link::calls::models::{
    Act, Done, Edit, Effort, Endpoint, EndpointModel, Failure, ProblemKind, Tried,
};
use link::model::Trouble;
use rune::{Cx, El, Key, KeyEvent, TextEdit, Tx, col, el, row, text};

use super::endpoint_form as form;
use super::row::{boxed, input, tick};
use super::{At, act, ask, back, marks, now, open, sub, words};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, Item, Kind, Selects, Toast, field::field, item};
use crate::screens::settings::parts::{
    self, Card, Leaf, Tone, leaf, live, more_button, notice, plain_card, said, setting,
};
use crate::theme::{self, QUICK, Weight, radius};

const SEARCH: &str = "ai.sought";
const CONTEXT: &str = "ai.context";
/// The most rows a search shows; past it, a count.
const SHOWN: usize = 40;
/// The first few an endpoint lists, before any is on.
const FIRST: usize = 8;

#[derive(Default)]
pub struct State {
    /// What is typed in an endpoint's search; coming back from a model finds it as it was.
    pub sought: TextEdit,
    /// Those that show with nothing typed though they are off: a row never leaves from under the pointer.
    kept: Vec<String>,
    /// How much a model reads at once, as typed on its page.
    context: TextEdit,
    /// What is wrong with it, or with the model it is for.
    wrong: Option<String>,
    failed: Option<Failure>,
    pub form: form::State,
}

impl State {
    /// Forgets what was typed on the page that goes.
    pub fn leave(&mut self) {
        *self = State {
            sought: std::mem::take(&mut self.sought),
            ..State::default()
        };
    }
}

/// The levels a model takes when its endpoint doesn't say.
pub fn usual() -> Vec<Effort> {
    vec![Effort::Low, Effort::Medium, Effort::High]
}

fn sort(all: &mut [Endpoint]) {
    all.sort_by(|a, b| words::by_name(&a.name, &b.name));
}

/// One as it is now.
pub fn heard(mine: &mut super::State, one: Endpoint) {
    if let Some((_, list)) = mine.read.lists.iter_mut().find(|(id, _)| *id == one.id)
        && let Some(list) = &mut list.last
    {
        for m in &one.models {
            match list.iter_mut().find(|x| x.id == m.id) {
                Some(old) => old.clone_from(m),
                None => list.push(m.clone()),
            }
        }
    }
    let Some(got) = &mut mine.read.endpoints.last else {
        return;
    };
    match got.all.iter_mut().find(|e| e.id == one.id) {
        Some(old) => *old = one,
        None => got.all.push(one),
    }
    sort(&mut got.all);
}

pub fn edited(m: &mut EndpointModel, edit: &Edit) {
    match edit {
        Edit::On(on) => m.on = *on,
        Edit::Context(n) => (m.context, m.on) = (Some(*n), true),
        Edit::Levels(Some(levels)) => (m.levels, m.set) = (levels.clone(), true),
        Edit::Levels(None) => {
            m.levels = m.said.clone().unwrap_or_else(usual);
            m.set = false;
        }
    }
}

/// A model of it changed. One switched off is none of [`heard`]'s any more, and the list is read again only later.
pub fn turned(mine: &mut super::State, act: &Act) {
    let Act::EndpointModel(at, id, edit) = act else { return };
    let list = mine.read.lists.iter_mut().find(|(of, _)| of == at);
    let list = list.and_then(|(_, l)| l.last.as_mut());
    if let Some(m) = list.and_then(|l| l.iter_mut().find(|m| m.id == *id)) {
        edited(m, edit);
    }
}

fn name_of(s: &App, endpoint: &str) -> String {
    let e = s.screens.models.endpoint(endpoint);
    e.map(|e| e.name.clone()).unwrap_or_default()
}

fn model_of(s: &App, endpoint: &str, id: &str) -> Option<EndpointModel> {
    let mine = &s.screens.models;
    let read = mine
        .list(endpoint)
        .and_then(|l| l.last.as_ref()?.iter().find(|m| m.id == id));
    let m = read.or_else(|| mine.endpoint(endpoint)?.models.iter().find(|m| m.id == id))?;
    Some(mine.model_now(endpoint, m))
}

/// What didn't work and has no place on the page.
pub fn failed(s: &mut App, done: &Act, why: &Trouble) {
    let title = match done {
        Act::TestEndpoint(id) => format!("Couldn't test {}", name_of(s, id)),
        Act::EndpointModel(at, id, _)
            if matches!(s.screens.models.at.last(), Some(At::EndpointModel(..))) =>
        {
            format!(
                "Couldn't change {}",
                model_of(s, at, id).map_or(id.clone(), |m| m.name)
            )
        }
        Act::RemoveEndpointModel(at, id) => {
            format!(
                "Couldn't remove {}",
                model_of(s, at, id).map_or(id.clone(), |m| m.name)
            )
        }
        Act::Endpoint(of) if on(s, &form_of(of)) => return form::refused(s, said(why)),
        Act::Endpoint(of) => return left(s, of, said(why)),
        Act::AddEndpointModel(at, id, _) if !on(s, &At::AddModel(at.clone(), id.clone())) => {
            format!("Couldn't add {id}")
        }
        _ => return,
    };
    s.toast = Some(Toast::new(title, said(why)).bad());
}

/// The page an endpoint is saved from.
fn form_of(id: &Option<String>) -> At {
    id.clone().map_or(At::NewEndpoint, At::Edit)
}

fn on(s: &App, at: &At) -> bool {
    s.screens.models.at.last() == Some(at)
}

/// What a save came to once its page was left: the form on show may be another's.
fn left(s: &mut App, of: &Option<String>, why: String) {
    let title = match of {
        Some(id) => format!("Couldn't change {}", name_of(s, id)),
        None => "Couldn't add the endpoint".into(),
    };
    s.toast = Some(Toast::new(title, why).bad());
}

pub fn done(s: &mut App, done: &Act, got: Done) {
    let tried = match got {
        Done::Tried(tried) => tried,
        _ => Tried::Saved(String::new()),
    };
    match (done, tried) {
        (Act::TestEndpoint(id), Tried::Failed(why)) => {
            let title = format!("Couldn't test {}", name_of(s, id));
            s.toast = Some(Toast::new(title, why.text).bad());
        }
        (Act::TestEndpoint(id), Tried::NeedsModel) => {
            if s.screens.models.at.last() == Some(&At::Endpoint(id.clone())) {
                form::edit(s, id, true);
            }
        }
        // The page it was on may be long gone.
        (Act::Endpoint(None), Tried::Saved(id)) => {
            instead(s, &At::NewEndpoint, Some(At::Endpoint(id)))
        }
        (Act::Endpoint(Some(id)), Tried::Saved(_)) => instead(s, &At::Edit(id.clone()), None),
        (Act::Endpoint(of), tried) if !on(s, &form_of(of)) => {
            let why = match tried {
                Tried::Failed(why) => why.text,
                _ => form::NO_LIST.into(),
            };
            left(s, of, why);
        }
        (Act::Endpoint(_), Tried::Failed(why)) => form::failed(s, why),
        (Act::Endpoint(_), Tried::NeedsModel) => form::needs_model(s),
        (Act::AddEndpointModel(at, id, _), Tried::Saved(_)) => {
            let model = At::EndpointModel(at.clone(), id.clone());
            instead(s, &At::AddModel(at.clone(), id.clone()), Some(model));
        }
        (Act::AddEndpointModel(at, id, _), tried) if !on(s, &At::AddModel(at.clone(), id.clone())) => {
            let why = match tried {
                Tried::Failed(why) => why.text,
                _ => format!("{} doesn't know this model", name_of(s, at)),
            };
            s.toast = Some(Toast::new(format!("Couldn't add {id}"), why).bad());
        }
        (Act::AddEndpointModel(..), Tried::Failed(why)) => {
            s.screens.models.endpoints.failed = Some(why)
        }
        (Act::AddEndpointModel(at, ..), Tried::NeedsModel) => {
            let wrong = format!("{} doesn't know this model", name_of(s, at));
            s.screens.models.endpoints.wrong = Some(wrong);
        }
        (Act::RemoveEndpointModel(at, id), _) => {
            let mine = &mut s.screens.models;
            let list = mine.read.lists.iter_mut().find(|(of, _)| of == at);
            if let Some(list) = list.and_then(|(_, l)| l.last.as_mut()) {
                list.retain(|m| m.id != *id);
            }
            instead(s, &At::EndpointModel(at.clone(), id.clone()), None);
        }
        _ => {}
    }
}

/// `to` in the place of a page that has done its work, if that is still the one on show.
fn instead(s: &mut App, from: &At, to: Option<At>) {
    if on(s, from) {
        back(s);
        s.screens.models.at.extend(to);
    }
}

fn can_edit(s: &App) -> bool {
    s.screens
        .models
        .read
        .endpoints
        .last
        .as_ref()
        .is_some_and(|e| e.can_edit)
}

/// The field a page begins at, where it has one to fill.
pub fn first(s: &App, at: &At) -> Option<&'static str> {
    match at {
        At::NewEndpoint => Some(form::ADDRESS),
        At::AddModel(..) => Some(CONTEXT),
        At::EndpointModel(of, id) => {
            let unknown = model_of(s, of, id).is_some_and(|m| m.context.is_none());
            (unknown && can_edit(s)).then_some(CONTEXT)
        }
        At::Endpoint(id) => {
            let none = !all_of(s, s.screens.models.endpoint(id)?)
                .iter()
                .any(|m| m.on);
            (none && can_edit(s)).then_some(SEARCH)
        }
        _ => None,
    }
}

pub fn page(s: &App, cx: &mut Cx<App>) -> Leaf {
    match s.screens.models.at.last() {
        Some(At::NewEndpoint) => {
            let out = leaf().title("Add an endpoint").child(form::card(s, cx));
            sub(s, out, "ai.endpoint.add")
        }
        Some(At::Edit(id)) => {
            let title = format!("Edit {}", name_of(s, id));
            sub(
                s,
                leaf().title(title).child(form::card(s, cx)),
                "ai.endpoint.more",
            )
        }
        Some(At::AddModel(at, id)) => add(s, cx, at, id),
        Some(At::EndpointModel(at, id)) => model(s, cx, at, id),
        Some(At::Endpoint(id)) => match s.screens.models.endpoint(id) {
            Some(e) => endpoint(s, cx, e),
            None => sub(s, leaf(), String::new()),
        },
        _ => leaf(),
    }
}

fn more(id: &str) -> Vec<Item> {
    let (edit, gone) = (id.to_owned(), Act::RemoveEndpoint(id.into()));
    vec![
        item("Edit…", move |s, _| form::edit(s, &edit, false)).into(),
        item("Remove…", move |s, _| ask(s, gone.clone()))
            .danger()
            .into(),
    ]
}

fn endpoint(s: &App, cx: &mut Cx<App>, e: &Endpoint) -> Leaf {
    let t = theme::of(cx);
    let mut out = leaf()
        .title(e.name.clone())
        .mark(marks::letter(cx, &e.name).my(4.0));
    if can_edit(s) {
        let id = e.id.clone();
        out = out.aside(more_button(cx, "ai.endpoint.more", &e.name, move |_| {
            more(&id)
        }));
    }
    let address = text(e.address.clone())
        .font(theme::sm().mono())
        .color(t.quiet);
    let address = address.truncate().shrink().min_w(0.0).selects(t);
    let mut at = setting(cx, "Address").control(address);
    match &e.problem {
        None => {
            at = at.control(tick(
                t,
                format!("Worked {}", words::when(e.tested, now(cx))),
            ))
        }
        Some(problem) => {
            let action = can_edit(s).then(|| {
                let id = e.id.clone();
                if problem.kind == ProblemKind::Key {
                    let go = move |s: &mut App| form::edit(s, &id, false);
                    return kit::button(cx, "ai.endpoint.key", "Replace key", Kind::Secondary, go)
                        .into();
                }
                let test = Act::TestEndpoint(id);
                let busy = s.screens.models.busy(&test);
                let label = if busy { "Testing…" } else { "Test again" };
                let go = move |s: &mut App| act(s, test.clone());
                let again = kit::button(cx, "ai.endpoint.test", label, Kind::Secondary, go);
                again.busy(busy).disabled(!live(s)).into()
            });
            at = at.below(
                notice(
                    cx,
                    Tone::Warning,
                    words::problem(e, problem, now(cx)),
                    action,
                )
                .mt(4.0),
            );
        }
    }
    if !e.missing_on.is_empty() {
        let name = |id: &String| {
            let known = s.machines.iter().find(|m| m.id == *id);
            words::place(known.map_or(id, |m| &m.name)).to_owned()
        };
        let names: Vec<String> = e.missing_on.iter().map(name).collect();
        let have = if names.len() == 1 { "doesn't" } else { "don't" };
        let words = format!("{} {have} have the key yet", names.join(", "));
        at = at.below(notice(cx, Tone::Warning, words, None).mt(4.0));
    }
    out = out
        .child(lone(plain_card(cx).child(at)))
        .child(models(s, cx, e));
    sub(s, out, format!("ai.{}", e.id))
}

/// What a model is called in its endpoint's own list: the last part of its ID where it has no name, and the whole of it
/// where another looks the same.
fn called(m: &EndpointModel, all: &[EndpointModel]) -> String {
    if m.name != m.id {
        return m.name.clone();
    }
    let short = words::last_part(&m.id);
    let look = |x: &EndpointModel| {
        x.id != m.id
            && short
                == if x.name == x.id {
                    words::last_part(&x.id)
                } else {
                    &x.name
                }
    };
    if all.iter().any(look) {
        m.id.clone()
    } else {
        short.into()
    }
}

/// What the list shows.
struct Found {
    rows: Vec<EndpointModel>,
    /// By maker, each under its name.
    headed: bool,
    /// How many more a search found.
    more: usize,
    /// The ID typed, where the list doesn't have it.
    offered: Option<String>,
}

/// All it lists, as far as they were read.
fn all_of(s: &App, e: &Endpoint) -> Vec<EndpointModel> {
    let mine = &s.screens.models;
    let read = mine
        .list(&e.id)
        .and_then(|l| l.last.as_ref())
        .unwrap_or(&e.models);
    let all = read.iter().map(|m| mine.model_now(&e.id, m));
    all.filter(|m| m.on || can_edit(s)).collect()
}

fn found(s: &App, all: &[EndpointModel]) -> Found {
    let mine = &s.screens.models.endpoints;
    let typed = mine.sought.text.trim();
    let sought = words::sought(typed);
    let few = all.len() <= words::FEW;
    let none = !all.iter().any(|m| m.on);
    let shows = |(i, m): &(usize, &EndpointModel)| {
        if !sought.is_empty() {
            return words::finds(m, &sought);
        }
        // While none is on, the first it lists.
        few || m.on || mine.kept.contains(&m.id) || (none && mine.kept.is_empty() && *i < FIRST)
    };
    let mut rows: Vec<&EndpointModel> = all
        .iter()
        .enumerate()
        .filter(shows)
        .map(|(_, m)| m)
        .collect();
    let headed = words::in_order(&mut rows);
    let mut more = 0;
    if !sought.is_empty() {
        // A long list is cut, and the ID typed must never be cut off.
        rows.sort_by_key(|m| {
            if m.id == typed {
                0
            } else {
                1 + u8::from(!m.id.eq_ignore_ascii_case(typed))
            }
        });
        more = rows.len().saturating_sub(SHOWN);
        rows.truncate(SHOWN);
    }
    let new = can_edit(s) && words::valid_id(typed) && !all.iter().any(|m| m.id == typed);
    Found {
        rows: rows.into_iter().cloned().collect(),
        headed,
        more,
        offered: new.then(|| typed.into()),
    }
}

fn flip(s: &mut App, endpoint: &str, m: &EndpointModel) {
    let mine = &s.screens.models;
    if let Some(e) = mine
        .endpoint(endpoint)
        .filter(|_| mine.endpoints.sought.text.trim().is_empty())
    {
        let rows = found(s, &all_of(s, e)).rows;
        s.screens
            .models
            .endpoints
            .kept
            .extend(rows.into_iter().map(|m| m.id));
    }
    s.screens.models.endpoints.kept.push(m.id.clone());
    // Its size first: the one thing a model can't run without.
    if !m.on && m.context.is_none() {
        return open(s, At::EndpointModel(endpoint.into(), m.id.clone()));
    }
    act(
        s,
        Act::EndpointModel(endpoint.into(), m.id.clone(), Edit::On(!m.on)),
    );
}

fn sought(s: &mut App) -> &mut TextEdit {
    &mut s.screens.models.endpoints.sought
}

fn models(s: &App, cx: &mut Cx<App>, e: &Endpoint) -> Card {
    let t = theme::of(cx);
    let mine = &s.screens.models;
    let editor = can_edit(s);
    let read = mine.list(&e.id);
    let all = all_of(s, e);
    let (few, on) = (all.len() <= words::FEW, all.iter().filter(|m| m.on).count());
    let found = found(s, &all);
    let mut out = parts::card(cx, "Models");
    if on > 0 {
        out = out.aside(text(format!("{on} on")).font(theme::sm()).color(t.quiet));
    }
    if editor || !few {
        out = out.child(search(s, cx, e, all.len(), on == 0, &found));
    }
    if let Some(why) = read.and_then(|r| r.trouble.as_ref()).filter(|_| live(s)) {
        out = out.child(
            notice(
                cx,
                Tone::Danger,
                format!("Couldn't read its models: {}", said(why)),
                None,
            )
            .mb(4.0),
        );
    }
    let wrong = mine.wrong(|a| matches!(a, Act::EndpointModel(at, ..) if *at == e.id));
    out = out.children(wrong.map(|w| notice(cx, Tone::Danger, said(w), None).mb(4.0)));
    let mut list = Vec::new();
    let mut under = None;
    let quiet = |words: String| {
        text(words)
            .font(theme::sm())
            .color(t.quiet)
            .pt(10.0)
            .pb(4.0)
    };
    for m in &found.rows {
        // Those without a maker come first, under no heading; below an exact ID that has one, they need their own.
        if found.headed && m.maker != under {
            let maker = m.maker.clone().unwrap_or_else(|| "Other".into());
            list.push(
                text(maker)
                    .font(theme::xs().medium())
                    .color(t.quiet)
                    .pt(14.0)
                    .pb(2.0),
            );
            under.clone_from(&m.maker);
        }
        list.push(line(cx, e, m, called(m, &all), editor, live(s)));
    }
    if found.more > 0 {
        let match_ = if found.more == 1 { "matches" } else { "match" };
        list.push(quiet(format!("{} more {match_}", found.more)));
    }
    let reads = read.is_none_or(|r| r.last.is_none() && r.trouble.is_none());
    if list.is_empty() && found.offered.is_none() && !reads {
        let typed = mine.endpoints.sought.text.trim();
        list.push(quiet(match typed {
            "" => "No models on".into(),
            typed => format!("No model matches “{typed}”"),
        }));
    }
    if let Some(id) = found.offered {
        let words = kit::said(t, &format!("Add `{id}`"), theme::md(), t.text).truncate();
        let at = At::AddModel(e.id.clone(), id.clone());
        let add = pressed(cx, "ai.sought.add", format!("Add {id}"), move |s| {
            open(s, at.clone())
        });
        list.push(add.child(words.min_w(0.0)));
    }
    out.child(parts::list(format!("{}'s models", e.name), list))
}

fn search(s: &App, cx: &Cx<App>, e: &Endpoint, all: usize, none: bool, found: &Found) -> El {
    let t = theme::of(cx);
    let (editor, edit) = (can_edit(s), &s.screens.models.endpoints.sought);
    let many = if all <= words::FEW {
        String::new()
    } else {
        format!(" {all} models")
    };
    let hint = format!("Search{many}{}", if editor { " or type an ID" } else { "" });
    let label = if editor {
        "Search models or type an ID"
    } else {
        "Search models"
    };
    let only = found.offered.clone().filter(|_| found.rows.is_empty());
    let only = only.map(|id| At::AddModel(e.id.clone(), id));
    let mut field = input(t, SEARCH, label, &hint, edit, sought)
        .on_submit(move |s: &mut App, _: &mut Tx| {
            if let Some(at) = only.clone() {
                open(s, at);
            }
        })
        .on_input_key(|s: &mut App, e: &KeyEvent, _: &mut Tx| {
            let clears = e.key == Key::Escape && !sought(s).text.is_empty();
            if clears {
                *sought(s) = TextEdit::new("");
            }
            clears
        });
    if editor && none {
        field = field.on_mount(|_: &mut App, tx: &mut Tx| tx.focus(SEARCH, true));
    }
    let typed = !edit.text.is_empty();
    let field = boxed(t, field)
        .w_full()
        .pl(34.0)
        .pr(if typed { 36.0 } else { 12.0 });
    let glass =
        row()
            .absolute(11.0, 0.0)
            .h(36.0)
            .items_center()
            .child(icon(&icons::SEARCH, 15.0, t.quiet));
    let clear = typed.then(|| {
        let go = |s: &mut App, tx: &mut Tx| {
            *sought(s) = TextEdit::new("");
            tx.focus(SEARCH, true);
        };
        let x = kit::icon_button(cx, "ai.sought.clear", &icons::X, "Clear search", 26.0, go);
        row()
            .absolute(0.0, 5.0)
            .w_full()
            .pr(5.0)
            .justify_end()
            .hover_passes_below()
            .child(x)
    });
    el().w_full()
        .mb(8.0)
        .child(field)
        .child(glass)
        .children(clear)
}

/// A card whose page already names it: its rows alone, with less room over and under them.
pub fn lone(card: Card) -> El {
    El::from(card).py(11.0)
}

/// A row that is a button all along.
fn pressed(
    cx: &Cx<App>,
    key: impl Into<String>,
    label: String,
    go: impl Fn(&mut App) + 'static,
) -> El {
    let t = theme::of(cx);
    row()
        .key(key.into())
        .role("button")
        .label(label)
        .focusable(true)
        .h(38.0)
        .mx(-8.0)
        .px(8.0)
        .gap(12.0)
        .items_center()
        .radius(radius::ROW)
        .hover_group()
        .hover(t.hover)
        .hover_motion(QUICK, QUICK)
        .press(t.selected)
        .focus_ring(2.0, -2.0, t.focus)
        .on_press(go)
}

fn line(
    cx: &Cx<App>,
    e: &Endpoint,
    m: &EndpointModel,
    name: String,
    editor: bool,
    live: bool,
) -> El {
    let t = theme::of(cx);
    let own = m.name == m.id;
    let style = if own { theme::sm().mono() } else { theme::md() };
    let words = text(name.clone())
        .font(style)
        .color(t.text)
        .truncate()
        .min_w(0.0)
        .grow(1.0);
    let at = At::EndpointModel(e.id.clone(), m.id.clone());
    let key = format!("ai.of.{}", m.id);
    let mut out = pressed(cx, key.clone(), name.clone(), move |s| open(s, at.clone()));
    out = out.child(words.help(m.id.clone()));
    if m.gone {
        out = out.child(text("No longer listed").font(theme::sm()).color(t.warning));
    }
    out = out.child(icon(&icons::CHEVRON_RIGHT, 15.0, t.faint.alpha(0.0)).group_color(t.faint));
    if editor {
        let held = m.tools == Some(false) && !m.on;
        let (id, one) = (e.id.clone(), m.clone());
        let turn = move |s: &mut App| flip(s, &id, &one);
        let switch = kit::switch(cx, format!("{key}.on"), name, m.on, held || !live, turn);
        out = out.child(if held {
            row()
                .child(switch)
                .help("It can't use tools, which fleetd needs")
        } else {
            switch
        });
    }
    col().w_full().role("listitem").child(out)
}

/// A model's own page.
fn model(s: &App, cx: &mut Cx<App>, at: &str, id: &str) -> Leaf {
    let from = format!("ai.of.{id}");
    let (Some(e), Some(m)) = (s.screens.models.endpoint(at), model_of(s, at, id)) else {
        return sub(s, leaf().title(words::last_part(id)), from);
    };
    let t = theme::of(cx);
    let (editor, live) = (can_edit(s), live(s));
    let name = called(&m, &all_of(s, e));
    let mut out = leaf().title(name.clone());
    if editor {
        let mut aside = row().items_center().gap(8.0);
        if m.typed || m.gone {
            let gone = Act::RemoveEndpointModel(at.into(), id.into());
            aside = aside.child(more_button(cx, "ai.model.more", &name, move |_| {
                let gone = gone.clone();
                vec![
                    item("Remove", move |s, _| act(s, gone.clone()))
                        .danger()
                        .into(),
                ]
            }));
        }
        let (endpoint, one) = (e.id.clone(), m.clone());
        let turn = move |s: &mut App, tx: &mut Tx| {
            // Its size first: the one thing a model can't run without.
            if !one.on && one.context.is_none() {
                return tx.focus(CONTEXT, true);
            }
            act(
                s,
                Act::EndpointModel(endpoint.clone(), one.id.clone(), Edit::On(!one.on)),
            );
        };
        let held = (m.tools == Some(false) && !m.on) || !live;
        out = out.aside(aside.child(kit::switch(cx, "ai.model.on", name, m.on, held, turn)));
    }
    let quiet = |words: String| text(words).font(theme::md()).color(t.quiet);
    let own = text(m.id.clone()).font(theme::sm().mono()).color(t.quiet);
    let mut own = setting(cx, "ID").control(own.truncate().min_w(0.0).shrink().selects(t));
    if m.gone {
        own = own.below(notice(
            cx,
            Tone::Warning,
            format!("{} no longer lists this model", e.name),
            None,
        ));
    }
    let mut context = setting(cx, "Context");
    context = match m.context {
        Some(n) => context.control(quiet(format!("{} tokens", words::tokens(n)))),
        None if editor => context
            .hint("How much it reads at once. fleetd shortens a long chat before it is full.")
            .control(size(s, cx)),
        None => context.control(quiet("Not known".into())),
    };
    let mut price = setting(cx, "Price").control(quiet(words::price(m.price.as_ref(), m.varies)));
    if m.price.is_some() {
        price = price.hint("For a million tokens, in and out.");
    }
    let card = plain_card(cx)
        .child(own)
        .child(reasoning(cx, e, &m, editor, live));
    sub(s, out.child(lone(card.child(context).child(price))), from)
}

fn reasoning(cx: &Cx<App>, e: &Endpoint, m: &EndpointModel, editor: bool, live: bool) -> El {
    let t = theme::of(cx);
    let word = |l: &Effort| l.as_str().to_owned();
    let out = setting(cx, "Reasoning");
    if !editor {
        let all: Vec<String> = m.levels.iter().map(word).collect();
        let words = if all.is_empty() {
            "None".into()
        } else {
            all.join(", ")
        };
        return out
            .control(text(words).font(theme::md()).color(t.quiet))
            .into();
    }
    let set = {
        let (at, id) = (e.id.clone(), m.id.clone());
        move |s: &mut App, levels| {
            act(
                s,
                Act::EndpointModel(at.clone(), id.clone(), Edit::Levels(levels)),
            )
        }
    };
    let said = m.said.clone().unwrap_or_else(usual);
    let same = said.len() == m.levels.len() && said.iter().all(|l| m.levels.contains(l));
    let reset = (m.set && !same).then(|| {
        let set = set.clone();
        kit::button(
            cx,
            "ai.model.reset",
            "Reset",
            Kind::Quiet,
            move |s: &mut App| set(s, None),
        )
        .disabled(!live)
    });
    let one = |l: &Effort| {
        let (on, set) = (m.levels.contains(l), set.clone());
        let flipped = Effort::ALL
            .iter()
            .filter(|x| (*x == l) != m.levels.contains(x))
            .cloned();
        let flipped: Vec<Effort> = flipped.collect();
        let words = text(word(l)).font(if on {
            theme::md().medium()
        } else {
            theme::md()
        });
        let words = words.color(if on { t.text } else { t.faint });
        let out = row()
            .center()
            .h(28.0)
            .px(11.0)
            .radius(radius::SM)
            .hover_group()
            .focusable(true);
        out.key(format!("ai.level.{}", l.as_str()))
            .role("checkbox")
            .label(word(l))
            .checked(on)
            .fill(if on {
                t.settings_fill
            } else {
                t.settings_fill.alpha(0.0)
            })
            .hover_motion(QUICK, QUICK)
            .disabled(!live)
            .child(words.group_color(t.text))
            .on_press(move |s: &mut App| set(s, Some(flipped.clone())))
    };
    let levels = row()
        .gap(2.0)
        .role("group")
        .label("Reasoning levels")
        .children(Effort::ALL.iter().map(one));
    let hint = match m.said {
        None => format!(
            "{} doesn't say which levels this model takes. Switch on the ones it does.",
            e.name
        ),
        Some(_) => format!("{} says which levels it takes.", e.name),
    };
    let out = out.hint(hint);
    match reset {
        Some(reset) => out.control(reset).control(levels),
        None => out.control(levels),
    }
    .into()
}

fn context(s: &mut App) -> &mut TextEdit {
    &mut s.screens.models.endpoints.context
}

/// Saves the size typed on a model's page, which switches the model on.
fn save_size(s: &mut App) {
    let typed = &s.screens.models.endpoints.context.text;
    let Some(At::EndpointModel(at, id)) = s.screens.models.at.last().cloned() else {
        return;
    };
    if typed.trim().is_empty() {
        return;
    }
    match words::context(typed) {
        Ok(size) => act(s, Act::EndpointModel(at, id, Edit::Context(size))),
        Err(why) => s.screens.models.endpoints.wrong = Some(why.into()),
    }
}

/// How much a model reads at once, asked for on its page.
fn size(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let mine = &s.screens.models.endpoints;
    let field = input(
        t,
        CONTEXT,
        "Context in tokens",
        "128000",
        &mine.context,
        context,
    )
    .font(theme::xs().mono().lh(20.0))
    .on_input_change(|s: &mut App, _: &mut Tx| s.screens.models.endpoints.wrong = None)
    .on_submit(|s: &mut App, _: &mut Tx| save_size(s))
    .on_focus_change(|s: &mut App, on: bool, _: &mut Tx| {
        if !on {
            save_size(s);
        }
    })
    .on_mount(|_: &mut App, tx: &mut Tx| tx.focus(CONTEXT, true))
    .invalid(mine.wrong.is_some());
    let wrong = mine
        .wrong
        .clone()
        .map(|w| text(w).font(theme::sm()).color(t.danger).role("alert"));
    let out = row()
        .items_center()
        .gap(8.0)
        .children(wrong)
        .child(boxed(t, field).w(108.0));
    out.child(text("tokens").font(theme::md()).color(t.quiet))
}

/// An ID the endpoint doesn't list: what it reads at once, then one test that adds it, switched on.
fn add(s: &App, cx: &mut Cx<App>, at: &str, id: &str) -> Leaf {
    let t = theme::of(cx);
    let mine = &s.screens.models;
    let busy = mine
        .doing
        .iter()
        .any(|a| matches!(a, Act::AddEndpointModel(e, m, _) if e == at && m == id));
    let empty = mine.endpoints.context.text.trim().is_empty();
    let go = {
        let (at, id) = (at.to_owned(), id.to_owned());
        move |s: &mut App| {
            let typed = s.screens.models.endpoints.context.text.clone();
            if typed.trim().is_empty() || busy {
                return;
            }
            s.screens.models.endpoints.failed = None;
            match words::context(&typed) {
                Ok(size) => act(s, Act::AddEndpointModel(at.clone(), id.clone(), size)),
                Err(why) => {
                    s.screens.models.endpoints.failed = Some(Failure {
                        at: link::calls::models::FailedAt::Context,
                        text: why.into(),
                    });
                }
            }
        }
    };
    let failed = mine.endpoints.failed.as_ref();
    let sized = failed.filter(|f| f.at == link::calls::models::FailedAt::Context);
    let refused = mine
        .wrong(|a| matches!(a, Act::AddEndpointModel(e, m, _) if e == at && m == id))
        .map(said);
    let other = failed.filter(|_| sized.is_none()).map(|f| f.text.clone());
    let other = other.or_else(|| mine.endpoints.wrong.clone()).or(refused);
    let send = go.clone();
    let size = field(
        cx,
        "ai.add.context",
        "Context in tokens",
        &mine.endpoints.context,
        context,
    )
    .mono()
    .placeholder("128000")
    .error(sized.map(|f| f.text.clone()))
    .disabled(busy)
    .autofocus()
    .on_change(|s, _| {
        let mine = &mut s.screens.models;
        (mine.endpoints.failed, mine.endpoints.wrong) = (None, None);
        mine.failed
            .retain(|(a, _)| !matches!(a, Act::AddEndpointModel(..)));
    })
    .on_submit(move |s, _| send(s))
    .build();
    let label = if busy { "Testing…" } else { "Test and add" };
    let button = kit::button(cx, "ai.add.go", label, Kind::Primary, go);
    let button = button.busy(busy).disabled(empty || !live(s));
    let wrong = other.filter(|_| !busy);
    let wrong = wrong.map(|w| {
        text(w)
            .font(theme::sm())
            .color(t.danger)
            .wrap()
            .role("alert")
    });
    let foot = row()
        .w_full()
        .items_center()
        .gap(20.0)
        .min_h(32.0)
        .child(El::from(button));
    let foot = foot.children(wrong.map(|w| w.grow(1.0).min_w(0.0)));
    let body = col()
        .w_full()
        .py(4.0)
        .gap(20.0)
        .role("form")
        .label(format!("Add {id}"))
        .busy(busy);
    let card = plain_card(cx).child(body.child(size).child(foot));
    sub(s, leaf().title(id).child(card), SEARCH)
}
