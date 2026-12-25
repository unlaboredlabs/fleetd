//! Adding an endpoint, or changing one: its address, its key, its name, and a model to test it with where it lists
//! none. The key stands in a field that hides it and leaves only as a `Secret` for the link to seal.

use link::calls::models::keys::{Ask as Send, Typed};
use link::calls::models::{Act, FailedAt, Failure, ProblemKind};
use link::seal::Secret;
use rune::{Cx, El, TextEdit, Tx, col, row, text};

use super::row::quiet;
use super::{At, boxes, connect, open, typed, words};
use crate::State as App;
use crate::kit::{self, Kind, field::field};
use crate::screens::settings::parts::{live, plain_card};
use crate::theme;

pub const ADDRESS: &str = "ai.at.address";
const KEY: &str = "ai.at.key";
const NAME: &str = "ai.at.name";
const MODEL: &str = "ai.at.model";
const CONTEXT: &str = "ai.at.context";
pub const NO_LIST: &str = "This address doesn't list its models. Type one to test it with.";

/// Where something is wrong.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Spot {
    Address,
    Key,
    Model,
    Context,
    /// It asks for a model, which is nobody's mistake.
    NoList,
    Other,
}

pub struct State {
    address: TextEdit,
    key: TextEdit,
    /// Empty: the address's.
    name: TextEdit,
    /// Asked for only once a test finds no list of models.
    model: Option<TextEdit>,
    context: TextEdit,
    failed: Option<(Spot, String)>,
}

impl Default for State {
    fn default() -> Self {
        State {
            address: TextEdit::new(""),
            key: TextEdit::new("").secure(),
            name: TextEdit::new(""),
            model: None,
            context: TextEdit::new(""),
            failed: None,
        }
    }
}

fn form(s: &mut App) -> &mut State {
    &mut s.screens.models.endpoints.form
}

/// The one being changed.
fn saved(s: &App) -> Option<String> {
    match s.screens.models.at.last() {
        Some(At::Edit(id)) => Some(id.clone()),
        _ => None,
    }
}

/// Opens the form on one there is; `no_list`: its last test found no list of models.
pub fn edit(s: &mut App, id: &str, no_list: bool) {
    let Some(e) = s.screens.models.endpoint(id) else {
        return;
    };
    let (address, name) = (e.address.clone(), e.name.clone());
    let key = e
        .problem
        .as_ref()
        .is_some_and(|p| p.kind == ProblemKind::Key);
    open(s, At::Edit(id.into()));
    let mine = form(s);
    mine.address = TextEdit::new(address);
    mine.name = TextEdit::new(name);
    if no_list {
        needs_model(s);
    } else if key {
        s.screens.models.focus = Some(KEY.into());
    }
}

pub fn needs_model(s: &mut App) {
    let mine = form(s);
    mine.model.get_or_insert_with(|| TextEdit::new(""));
    mine.failed = Some((Spot::NoList, NO_LIST.into()));
    s.screens.models.focus = Some(MODEL.into());
}

/// What a test says, at its field, which has the keyboard then.
pub fn failed(s: &mut App, Failure { at, text }: Failure) {
    let mine = form(s);
    let (spot, key) = match at {
        FailedAt::Key => (Spot::Key, Some(KEY)),
        FailedAt::Model if mine.model.is_some() => (Spot::Model, Some(MODEL)),
        // None was asked for: what is wrong with all of them is wrong with the address.
        FailedAt::Address | FailedAt::Model => (Spot::Address, Some(ADDRESS)),
        FailedAt::Context => (Spot::Context, Some(CONTEXT)),
        _ => (Spot::Other, None),
    };
    mine.failed = Some((spot, text));
    s.screens.models.focus = key.map(Into::into);
}

pub fn refused(s: &mut App, text: String) {
    form(s).failed = Some((Spot::Other, text));
}

/// What was said of a field goes as it is typed in, and so does what was said of none.
fn clear(s: &mut App, spots: &[Spot]) {
    let mine = form(s);
    let gone = |(at, _): &mut (Spot, String)| *at == Spot::Other || spots.contains(at);
    mine.failed.take_if(gone);
}

/// The name it gets: the person's, or the address's.
fn name(mine: &State) -> String {
    let own = mine.name.text.trim();
    if own.is_empty() {
        words::name_for(&mine.address.text)
    } else {
        own.into()
    }
}

/// The saved key isn't for this address: whose it would be.
fn moved(s: &App) -> Option<String> {
    let id = saved(s)?;
    let e = s.screens.models.endpoint(&id).filter(|e| e.has_key)?;
    words::moved_to(&e.address, &s.screens.models.endpoints.form.address.text)
}

fn ready(mine: &State) -> bool {
    let empty = |t: &TextEdit| t.text.trim().is_empty();
    let model = mine
        .model
        .as_ref()
        .is_none_or(|m| !empty(m) && !empty(&mine.context));
    !empty(&mine.address) && !name(mine).is_empty() && model
}

fn submit(s: &mut App) {
    let id = saved(s);
    let done = Act::Endpoint(id.clone());
    let mine = &s.screens.models.endpoints.form;
    if !ready(mine) || s.screens.models.busy(&done) || !live(s) {
        return;
    }
    if connect::waits(s) && !mine.key.text.trim().is_empty() {
        form(s).failed = Some((Spot::Key, connect::NOT_READY.into()));
        return;
    }
    let model = match &mine.model {
        None => None,
        Some(model) => match words::context(&mine.context.text) {
            Ok(size) => Some((model.text.trim().to_owned(), size)),
            Err(why) => {
                form(s).failed = Some((Spot::Context, why.into()));
                s.screens.models.focus = Some(CONTEXT.into());
                return;
            }
        },
    };
    let ask = Typed {
        id,
        name: name(mine),
        address: words::address(&mine.address.text),
        key: Secret::new(&mine.key.text),
        no_key: moved(s).is_some(),
        model,
        boxes: boxes(s),
    };
    form(s).failed = None;
    typed(s, &done, Send::Endpoint(ask));
}

pub fn card(s: &App, cx: &mut Cx<App>) -> El {
    let t = theme::of(cx);
    let (id, mine) = (saved(s), &s.screens.models.endpoints.form);
    let was = id.as_deref().and_then(|id| s.screens.models.endpoint(id));
    let busy = s.screens.models.busy(&Act::Endpoint(id.clone()));
    let error = |at: Spot| {
        mine.failed
            .as_ref()
            .filter(|f| f.0 == at)
            .map(|f| f.1.clone())
    };
    let go = |s: &mut App, _: &mut Tx| submit(s);

    let mut address = field(cx, ADDRESS, "Address", &mine.address, |s| {
        &mut form(s).address
    })
    .mono()
    .placeholder("https://")
    .error(error(Spot::Address))
    .disabled(busy)
    .on_change(|s, _| {
        // Another address may list its models.
        form(s).model = None;
        clear(
            s,
            &[
                Spot::Address,
                Spot::Key,
                Spot::NoList,
                Spot::Model,
                Spot::Context,
            ],
        );
    })
    .on_submit(go);
    if was.is_none() {
        address = address.autofocus();
    }
    let address = address.build();
    let key = match (moved(s), was) {
        (Some(host), _) => format!("The key for {host}"),
        (None, Some(e)) if e.has_key => "Leave empty to keep the saved key".into(),
        _ => "None".into(),
    };
    let key = field(cx, KEY, "API key", &mine.key, |s| &mut form(s).key)
        .mono()
        .placeholder(&key)
        .error(error(Spot::Key))
        .disabled(busy)
        .on_change(|s, _| clear(s, &[Spot::Key]))
        .on_submit(go);
    let named = field(cx, NAME, "Name", &mine.name, |s| &mut form(s).name)
        .placeholder(&words::name_for(&mine.address.text))
        .disabled(busy)
        .on_change(|s, _| clear(s, &[]))
        .on_submit(go);
    let mut fields = vec![address];
    fields.extend(connect::tailnet(s, cx, &mine.address.text));
    fields.extend([key.build(), named.build()]);
    if let Some(model) = &mine.model {
        let id = field(cx, MODEL, "Model ID", model, |s| {
            form(s).model.get_or_insert_default()
        })
        .mono()
        .error(error(Spot::Model))
        .disabled(busy)
        .on_change(|s, _| clear(s, &[Spot::Model]))
        .on_submit(go);
        let size = field(cx, CONTEXT, "Context in tokens", &mine.context, |s| {
            &mut form(s).context
        })
        .mono()
        .placeholder("128000")
        .error(error(Spot::Context))
        .disabled(busy)
        .on_change(|s, _| clear(s, &[Spot::Context]))
        .on_submit(go);
        let two = row()
            .w_full()
            .items_start()
            .gap(16.0)
            .child(col().grow(2.0).w(0.0).child(id.build()))
            .child(col().grow(1.0).w(0.0).child(size.build()));
        let why = error(Spot::NoList).map(|why| quiet(cx, why).role("status"));
        fields.push(col().w_full().gap(6.0).child(two).children(why));
    }
    let label = match (busy, was.is_some()) {
        (true, _) => "Testing…",
        (false, true) => "Test and save",
        (false, false) => "Test and add",
    };
    let send = kit::button(cx, "ai.at.send", label, Kind::Primary, submit);
    let send = send.busy(busy).disabled(!ready(mine) || !live(s));
    let wrong = error(Spot::Other).map(|w| {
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
        .child(El::from(send));
    let foot = foot.children(wrong.map(|w| w.grow(1.0).min_w(0.0)));
    let name = was.map_or("Add an endpoint".into(), |e| format!("Edit {}", e.name));
    let body = col()
        .w_full()
        .pt(4.0)
        .pb(13.0)
        .gap(20.0)
        .role("form")
        .label(name)
        .busy(busy);
    let body = body
        .child(col().w_full().gap(16.0).children(fields))
        .child(foot);
    plain_card(cx).child(body).into()
}
