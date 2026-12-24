//! What was decided, in the History tab's place: what is in force, a search and a filter over it, one open at a time or
//! several, and the form that changes or revokes one.

use std::collections::HashSet;

use link::calls::plan::decisions::{Filter, Place, Thread, Who, fate, places, problem, who};
use link::calls::plan::{Ask, Got};
use link::model::BotId;
use rune::{Cx, El, Key, KeyEvent, TextEdit, Tx, col, el, row, text};

use super::super::panel::Tab;
use super::parts::{self, Look};
use super::{Read, held};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{At, Button, Item, Kind, Menu, item};
use crate::theme::{self, Weight, radius};

#[derive(Default)]
pub struct Held {
    pub read: Read<(Vec<Thread>, bool)>,
    search: TextEdit,
    filter: Filter,
    /// The ones that are open.
    opened: HashSet<String>,
    /// Whether the revoked ones are shown.
    revoked: bool,
    form: Option<Form>,
    /// One to be opened and brought in sight, by a decision's id, once it is read.
    goto: Option<String>,
    rows: Vec<Row>,
}

/// A change to one, or its revoking, as far as it is written.
#[derive(Default)]
struct Form {
    thread: String,
    change: bool,
    value: TextEdit,
    why: TextEdit,
    /// Sent once as it was: from then on what is missing is said at once.
    tried: bool,
    busy: bool,
    failed: Option<String>,
}

impl Form {
    /// What keeps it from being sent.
    fn problem(&self, now: &str) -> Option<&'static str> {
        problem(self.change.then_some(&*self.value.text), &self.why.text, now)
    }
}

pub enum Row {
    InForce(usize),
    /// Said once: whether it is open, and whether it can be folded at all.
    Revoked(usize, bool, bool),
    /// Where it is in the list, and whether its form is open.
    One(usize, String, bool),
    NoMatch,
    /// There are more than were read.
    More,
}

impl parts::Row for Row {
    fn key(&self) -> String {
        match self {
            Row::InForce(_) => "decided.live".into(),
            Row::Revoked(..) => "decided.revoked".into(),
            Row::One(_, id, _) => format!("decided.{id}"),
            Row::NoMatch => "decided.none".into(),
            Row::More => "decided.more".into(),
        }
    }

    fn typed(&self) -> bool {
        matches!(self, Row::One(_, _, true))
    }
}

impl Held {
    fn threads(&self) -> &[Thread] {
        self.read.got.as_ref().map_or(&[], |(all, _)| all)
    }

    /// How many are in force.
    pub fn live(&self) -> usize {
        self.threads().iter().filter(|t| t.live).count()
    }

    pub fn has(&self, id: &str) -> bool {
        self.threads().iter().any(|t| holds(t, id))
    }

    pub fn hear(&mut self, got: Got<(Vec<Thread>, bool)>) {
        self.read.hear(got);
    }

    /// What became of the change: the form goes once it is made.
    pub fn overturned(&mut self, id: &str, got: &Got<()>) {
        let Some(form) = &self.form else {
            return;
        };
        let ours = self.threads().iter().any(|t| t.id == form.thread && holds(t, id));
        if !ours || !form.busy {
            return;
        }
        match (got, &mut self.form) {
            (Err(why), Some(form)) => {
                form.busy = false;
                form.failed = Some(super::why(why));
            }
            _ => self.form = None,
        }
    }

    pub fn lay(&mut self) {
        let filter = &self.filter;
        let form = self.form.as_ref().map(|f| &*f.thread);
        let taken = self.threads().iter().enumerate();
        let taken: Vec<_> = taken.filter(|(_, t)| filter.takes(t)).collect();
        let live = taken.iter().filter(|(_, t)| t.live).count();
        let one = |(i, t): &(usize, &Thread)| Row::One(*i, t.id.clone(), form == Some(&*t.id));
        let mut rows = Vec::new();
        if live > 0 {
            rows.push(Row::InForce(live));
            rows.extend(taken[..live].iter().map(one));
        }
        if taken.len() > live {
            // What a search found, or all there is, is shown as it is.
            let folds = !filter.on() && live > 0;
            let open = self.revoked || !folds;
            rows.push(Row::Revoked(taken.len() - live, open, folds));
            if open {
                rows.extend(taken[live..].iter().map(one));
            }
        }
        if rows.is_empty() && !self.threads().is_empty() {
            rows.push(Row::NoMatch);
        }
        if self.read.got.as_ref().is_some_and(|(_, more)| *more) {
            rows.push(Row::More);
        }
        self.rows = rows;
    }

    /// Opens the thread a decision is in, once it is read, and says the row to bring in sight.
    pub fn arrive(&mut self) -> Option<String> {
        self.read.got.as_ref()?;
        let id = self.goto.take()?;
        let one = self.threads().iter().find(|t| holds(t, &id))?;
        let (thread, live) = (one.id.clone(), one.live);
        self.opened.insert(thread.clone());
        self.revoked |= !live;
        Some(format!("decided.{thread}"))
    }

    pub fn arriving(&self) -> bool {
        self.goto.is_some() && self.read.got.is_some()
    }

    fn begin(&mut self, id: &str, change: bool) {
        let one = self.threads().iter().find(|t| t.id == id);
        let now = one.map_or("", |t| &t.head.value);
        self.form = Some(Form {
            thread: id.into(),
            change,
            value: TextEdit::new(if change { now } else { "" }),
            ..Form::default()
        });
    }

    fn unfilter(&mut self) {
        self.filter = Filter::default();
        self.search = TextEdit::default();
    }
}

/// For a picture.
impl Held {
    pub fn open_first(&mut self, change: bool) {
        let one = self.threads().iter().max_by_key(|t| (t.live, t.earlier.len()));
        let Some(id) = one.map(|t| t.id.clone()) else {
            return;
        };
        self.opened.insert(id.clone());
        self.revoked = true;
        if change {
            self.begin(&id, true);
        }
    }
}

fn holds(t: &Thread, id: &str) -> bool {
    t.head.id == id || t.earlier.iter().any(|d| d.id == id)
}

/// Shows the bot's decisions, at one when it is named.
pub fn open(s: &mut App, bot: &BotId, id: Option<&str>, tx: &mut Tx) {
    keys(tx);
    s.screens.plan.settled = true;
    if let Some(id) = id {
        s.screens.plan.decided(bot, |h| {
            h.unfilter();
            h.goto = Some(id.into());
        });
    }
}

fn change<T: Default>(s: &mut App, f: impl FnOnce(&mut Held) -> T) -> T {
    match s.open.clone() {
        Some(bot) => s.screens.plan.decided(&bot, f),
        None => T::default(),
    }
}

/// Where a field's text lives. What is typed isn't what rows are laid from.
fn mine(s: &mut App) -> &mut Held {
    let bot = s.open.clone().unwrap_or_default();
    &mut s.screens.plan.bots.entry(bot).or_default().decided
}

fn this(s: &App) -> Option<&Held> {
    held(s).map(|h| &h.decided)
}

fn rows(s: &App) -> &[Row] {
    this(s).map_or(&[], |h| &h.rows)
}

const SEARCH: &str = "decided.search";
const FILTER: &str = "decided.filter";
const NARROW: &str = "Who decided, and where it applies";
const VALUE: &str = "decided.value";
const WHY: &str = "decided.why";

fn back(s: &mut App, tx: &mut Tx) {
    s.screens.plan.settled = false;
    keys(tx);
}

/// What had the keyboard went with its page or its form: the panel has it, so that Escape is the panel's still.
fn keys(tx: &mut Tx) {
    tx.focus(format!("panel.{:?}", Tab::History), false);
}

/// Escape closes what is being changed, and then the decisions.
pub fn escape(s: &mut App, tx: &mut Tx) {
    if this(s).is_some_and(|h| h.form.is_some()) {
        cancel(s, tx);
    } else {
        back(s, tx);
    }
}

/// Escape closes what is being changed, and then the decisions. The panel has the keyboard still.
pub fn escape(s: &mut App, tx: &mut Tx) {
    if this(s).is_some_and(|h| h.form.is_some()) {
        cancel(s);
    } else {
        back(s, tx);
        tx.focus(format!("panel.{:?}", Tab::History), false);
    }
}

pub fn view(s: &App, cx: &mut Cx<App>, look: Look) -> El {
    let none = Held::default();
    let this = this(s).unwrap_or(&none);
    let some = !this.threads().is_empty();
    let body = if some {
        parts::list("decided.list", "Decisions", look, s, rows, draw)
    } else if this.read.got.is_some() {
        let line = "What the lead decides with you shows here.";
        parts::empty(&look, "Nothing decided yet", line)
    } else if !parts::live(s) {
        parts::page_note(cx, &look, "Decisions show once you’re connected.", None)
    } else if this.read.failed.is_some() {
        let words = "Couldn’t read the decisions.";
        parts::page_note(cx, &look, words, Some("decided.retry"))
    } else {
        parts::bones(&look, "Loading the decisions", &[1.0, 0.7, 0.55])
    };
    col()
        .w_full()
        .h_full()
        .child(bar(s, &look, this, some))
        .children(parts::stale(s, &look))
        .child(body)
}

fn bar(s: &App, look: &Look, this: &Held, some: bool) -> El {
    let t = look.t;
    let bar = row().w_full().items_center().gap(4.0).pt(8.0).px(8.0);
    if !some {
        let to = Button::new(t, look.still, "decided.back", "History", Kind::Quiet, back);
        return bar.child(to.icon(&icons::CHEVRON_LEFT).build());
    }
    let to = "Back to History".to_string();
    let to = parts::tool(look, "decided.back".into(), &icons::CHEVRON_LEFT, to, back);
    let search = parts::typing(look, &this.search, SEARCH, "Search decisions")
        .single_line()
        .placeholder("Search decisions", t.faint)
        .h(28.0)
        .pl(28.0)
        .pr(8.0)
        .py(4.0)
        .radius(radius::SM)
        .on_edit(|s: &mut App| &mut mine(s).search)
        .on_input_change(|s: &mut App, _: &mut Tx| {
            change(s, |h| h.filter.query = h.search.text.clone());
        })
        .on_input_key(|s: &mut App, e: &KeyEvent, tx: &mut Tx| {
            let out = e.key == Key::Escape;
            if out && mine(s).search.text.is_empty() {
                // A field would keep the key to itself.
                escape(s, tx);
            } else if out {
                change(s, |h| {
                    h.search = TextEdit::default();
                    h.filter.query.clear();
                });
            }
            out
        });
    let filter = parts::tool(
        look,
        FILTER.into(),
        &icons::LIST_FILTER,
        NARROW.into(),
        |s, _| s.menu = Some(Menu::new(At::UnderEnd(FILTER.into()), NARROW, narrow)),
    )
    .expanded(s.menu.as_ref().is_some_and(|m| m.is_at(FILTER)));
    let filter = match this.filter.narrowed() {
        true => filter.fill(t.selected),
        false => filter,
    };
    bar.child(to.help("Back to History"))
        .child(
            row()
                .grow(1.0)
                .min_w(0.0)
                .child(search)
                .child(icon(&icons::SEARCH, 14.0, t.faint).absolute(9.0, 7.0)),
        )
        .child(filter.help(NARROW))
}

fn narrow(s: &App) -> Vec<Item> {
    let Some(this) = this(s) else {
        return Vec::new();
    };
    let by = |label: &str, who: Who| {
        item(label, move |s, _| change(s, |h| h.filter.who = who))
            .checked(this.filter.who == who)
            .into()
    };
    let at = |label: String, place: Option<Place>| {
        let on = this.filter.place == place;
        item(label, move |s, _| {
            change(s, |h| h.filter.place.clone_from(&place));
        })
        .checked(on)
        .into()
    };
    let mut out = vec![
        by("Anyone", Who::Anyone),
        by("The lead", Who::Lead),
        by("You", Who::You),
        Item::Line,
        at("Everywhere".into(), None),
        at("This bot".into(), Some(Place::Bot)),
    ];
    let orders = places(this.threads()).into_iter();
    out.extend(orders.map(|(place, label)| at(label, Some(place))));
    out
}

fn draw(s: &App, row: &Row, key: &str, look: &Look) -> El {
    match row {
        Row::InForce(n) => parts::group(look, "In force", Some(*n)),
        Row::Revoked(n, _, false) => parts::group(look, "Revoked", Some(*n)),
        Row::Revoked(n, open, true) => {
            parts::fold(look, "decided.revoked/fold", "Revoked", *n, *open, |s, _| {
                change(s, |h| h.revoked = !h.revoked);
            })
        }
        Row::NoMatch => {
            let clear = Button::new(
                look.t,
                look.still,
                "decided.clear",
                "Clear search and filters",
                Kind::Secondary,
                |s: &mut App, _: &mut Tx| change(s, Held::unfilter),
            );
            parts::empty(look, "No decision matches.", "")
                .pt(48.0)
                .child(clear.build().mt(8.0))
        }
        Row::More => parts::note(look, "Only the most recent decisions are here."),
        Row::One(i, ..) => {
            let one = this(s).and_then(|h| Some((h, h.threads().get(*i)?)));
            one.map_or(el(), |(h, one)| thread(s, look, key, h, one))
        }
    }
}

fn thread(s: &App, look: &Look, key: &str, this: &Held, one: &Thread) -> El {
    let t = look.t;
    let open = this.opened.contains(&one.id);
    let bot = s.open.clone().unwrap_or_default();
    let quiet = theme::xs();
    let line = row()
        .gap(8.0)
        .child(parts::cut(&*one.words, quiet, t.quiet).grow(1.0))
        .child(
            text(look.short(one.at()))
                .font(parts::figures(quiet))
                .color(t.faint)
                .help(look.whole(one.at())),
        );
    let mut value = match one.live {
        true => parts::said(s, &bot, &one.head.value, theme::md(), t.text),
        false => {
            let words = super::plain(s, &one.head.value);
            let end = words.len();
            text(words).font(theme::md()).color(t.quiet).strike(0, end, None)
        }
    };
    value = value
        .wrap_anywhere()
        .max_lines(if open { 0 } else { 2 });
    let id = one.id.clone();
    let head = parts::seat(look, key)
        .label(format!(
            "{}: {}, {}",
            one.words,
            super::plain(s, &one.head.value),
            one.line()
        ))
        .help(one.line())
        .expanded(open)
        .padding(8.0)
        .on_press(move |s: &mut App, _: &mut Tx| {
            change(s, |h| {
                if h.opened.remove(&id) {
                    h.form.take_if(|f| f.thread == id && !f.busy);
                } else {
                    h.opened.insert(id.clone());
                }
            });
        })
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(2.0)
                .child(line)
                .child(value),
        );
    if !open {
        return head.hover(t.hover);
    }
    let form = this.form.as_ref().filter(|f| f.thread == one.id);
    col()
        .radius(radius::ROW)
        .fill(t.hover)
        .child(head)
        .child(details(s, look, key, &bot, one, form))
}

/// Why it is as it is, what it was before, and what can be done about it.
fn details(s: &App, look: &Look, key: &str, bot: &BotId, one: &Thread, form: Option<&Form>) -> El {
    let t = look.t;
    let said = |words: &str| parts::said(s, bot, words, theme::sm(), t.text).wrap_anywhere();
    let label = |words: String| text(words).font(theme::xs()).color(t.quiet);
    let mut all = Vec::new();
    if let Some(gone) = &one.head.retired {
        let by = format!("You revoked it · {}", look.short(gone.at.0));
        let part = col().gap(2.0).child(label(by).help(look.whole(gone.at.0)));
        all.push(part.children(gone.why.as_deref().map(said)));
    }
    let at = one.head.at.0;
    let by = format!("Why · {} · {}", who(&one.head), look.short(at));
    let why = match one.head.why.as_deref().filter(|w| !w.trim().is_empty()) {
        Some(why) => said(why),
        None => label("No reason was given.".into()),
    };
    all.push(col().gap(2.0).child(label(by).help(look.whole(at))).child(why));
    if !one.earlier.is_empty() {
        let before = one.earlier.iter().map(|d| {
            let line = format!("{} · {} · {}", who(d), look.short(d.at.0), fate(d));
            let small = |words: String| text(words).font(theme::xs()).color(t.faint);
            col()
                .role("listitem")
                .gap(2.0)
                .child(parts::said(s, bot, &d.value, theme::sm(), t.quiet).wrap_anywhere())
                .child(small(line).help(look.whole(d.at.0)))
                .children(d.why.as_ref().map(|w| small(super::plain(s, w)).wrap_anywhere()))
        });
        all.push(
            col().gap(4.0).child(label("Before".into())).child(
                row()
                    .gap(8.0)
                    .child(el().w(1.0).fill(t.hairline))
                    .child(col().role("list").label("Before").grow(1.0).min_w(0.0).gap(8.0).children(before)),
            ),
        );
    }
    match form {
        Some(form) => all.push(fields(look, one, form)),
        None if one.live => {
            let press = |change: bool, id: String| {
                move |s: &mut App, tx: &mut Tx| begin(s, &id, change, tx)
            };
            let one_of = |label: &str, kind, change| {
                let key = format!("{key}/{label}");
                Button::new(t, look.still, key, label, kind, press(change, one.id.clone()))
                    .build()
                    .focus_group_item(false)
            };
            all.push(
                row()
                    .justify_end()
                    .gap(8.0)
                    .child(one_of("Change…", Kind::Secondary, true))
                    .child(one_of("Revoke…", Kind::Quiet, false)),
            );
        }
        None => {}
    }
    col().gap(12.0).px(8.0).pb(12.0).children(all)
}

fn begin(s: &mut App, id: &str, change_it: bool, tx: &mut Tx) {
    let first = if change_it { VALUE } else { WHY };
    change(s, |h| h.begin(id, change_it));
    tx.focus(first, true);
}

type Edit = fn(&mut App) -> &mut TextEdit;

fn value_of(s: &mut App) -> &mut TextEdit {
    &mut mine(s).form.get_or_insert_default().value
}

fn why_of(s: &mut App) -> &mut TextEdit {
    &mut mine(s).form.get_or_insert_default().why
}

/// The form's own part of the row it is in.
fn fields(look: &Look, one: &Thread, form: &Form) -> El {
    let t = look.t;
    let problem = form.problem(&one.head.value).filter(|_| form.tried);
    let about = |words: &str, bad: bool| {
        text(words.to_string())
            .role(if bad { "alert" } else { "text" })
            .font(theme::xs())
            .color(if bad { t.danger } else { t.quiet })
            .wrap()
    };
    let field = |key: &'static str, label: &str, edit: &TextEdit, at: Edit, under: Option<El>| {
        col()
            .gap(4.0)
            .child(
                text(label.to_string())
                    .font(theme::md().medium())
                    .color(t.text)
                    .a11y_hidden(),
            )
            .child(
                parts::typing(look, edit, key, label)
                    .fill(t.bg)
                    .min_h(36.0)
                    .max_h(180.0)
                    .px(12.0)
                    .py(8.0)
                    .radius(radius::MD)
                    .disabled(form.busy)
                    .on_edit(at)
                    .on_input_change(|s: &mut App, _: &mut Tx| {
                        if let Some(form) = &mut mine(s).form {
                            form.failed = None;
                        }
                    })
                    .on_input_key(typed),
            )
            .children(under)
    };
    // Said under the field it is about.
    let of_value = problem.filter(|p| !p.contains("why"));
    let of_why = problem.filter(|p| p.contains("why"));
    let value = form.change.then(|| {
        let under = of_value.map(|p| about(p, true));
        field(VALUE, "New value", &form.value, value_of, under)
    });
    let hint = "A few words on why; the lead reads them the next time it runs.";
    let under = of_why.map_or_else(|| about(hint, false), |p| about(p, true));
    let why = field(WHY, "Why", &form.why, why_of, Some(under));
    let revoking = "The lead stops relying on it, and asks you again when it comes up.";
    let (send, sending) = match form.change {
        true => ("Save change", "Saving…"),
        false => ("Revoke", "Revoking…"),
    };
    let kind = if form.change { Kind::Primary } else { Kind::Danger };
    let label = if form.busy { sending } else { send };
    let button = |key: &str, label: &str, kind, press: fn(&mut App, &mut Tx)| {
        Button::new(t, look.still, key, label, kind, press)
    };
    col()
        .role("form")
        .label(if form.change { "Change this decision" } else { "Revoke this decision" })
        .gap(12.0)
        .child(el().h(1.0).fill(t.hairline))
        .children((!form.change).then(|| about(revoking, false)))
        .children(value)
        .child(why)
        .children(form.failed.as_ref().map(|f| about(f, true)))
        .child(
            row()
                .justify_end()
                .gap(8.0)
                .child(
                    button("decided.cancel", "Cancel", Kind::Quiet, cancel)
                        .disabled(form.busy)
                        .build(),
                )
                .child(
                    button("decided.send", label, kind, |s, _| send_it(s))
                        .busy(form.busy)
                        .build(),
                ),
        )
}

fn cancel(s: &mut App, tx: &mut Tx) {
    if change(s, |h| h.form.take_if(|f| !f.busy).is_some()) {
        keys(tx);
    }
}

/// Enter begins a new line; with Ctrl or Cmd it sends. Escape closes the form.
fn typed(s: &mut App, e: &KeyEvent, tx: &mut Tx) -> bool {
    match e.key {
        Key::Escape => cancel(s, tx),
        Key::Enter if e.mods.ctrl || e.mods.cmd => send_it(s),
        _ => return false,
    }
    true
}

fn send_it(s: &mut App) {
    let ask = change(s, |h| {
        let form = h.form.as_ref().filter(|f| !f.busy)?;
        let head = &h.read.got.as_ref()?.0.iter().find(|t| t.id == form.thread)?.head;
        let ready = form.problem(&head.value).is_none();
        // What is in force now, which may be newer than what stood there when the form was opened.
        let ask = ready.then(|| Ask::Overturn {
            decision: head.id.clone(),
            value: form.change.then(|| form.value.text.trim().into()),
            why: form.why.text.trim().into(),
        });
        let form = h.form.as_mut()?;
        form.tried = true;
        form.busy = ready;
        form.failed = None;
        ask
    });
    if let Some(ask) = ask {
        super::ask(s, ask);
    }
}
