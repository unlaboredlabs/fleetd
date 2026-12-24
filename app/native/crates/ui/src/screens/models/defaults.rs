//! What leads and agents think with: the workspace's two picks, a bot's own, and the one menu both are chosen in. The
//! menu lists Auto, then the models switched on, each under whose it is. The row under the pointer or the keys shows
//! the levels and speeds its model takes: a level picks the model at it, a speed is picked with the row.

use link::calls::models::{Act, Effort, Lost, Model, Part as Which, Pick, Picks, Pin, Speed};
use link::model::BotId;
use rune::{
    Align, Cx, El, Key, KeyEvent, PointerPress, Side, TextEdit, Tx, TxHandler, col, el, row, text,
    text_input,
};

use super::row::{quiet, select};
use super::settings::parts::{Card, Tone, card as titled, live, loading, notice, said, setting};
use super::{act, admin, again, endpointed, words};
use crate::State as App;
use crate::icons::{self, icon};
use crate::theme::{self, QUICK, Theme, Weight, radius};

pub const LEAD_NOTE: &str = "The lead works best on Opus 5.6 right now. Big models like Fable or Astra are great as agents, \
                         but as lead they can miss requests and run slower.";
const LEADS: &str = "What every bot's lead thinks with. Auto runs them on the strongest model switched on below. A \
                     running lead switches at once and keeps its chat.";
const AGENTS: &str = "What the agents a lead starts think with. Auto lets the lead pick per task from the models \
                      switched on below: the strongest for design and subtle work, a faster one for small, clear \
                      changes. Running agents keep theirs.";
const BOT_LEAD: &str = "What this bot's lead thinks with. Workspace's follows Leads in Settings › AI & models. A running \
                        lead switches at once and keeps its chat.";
const BOT_AGENTS: &str = "What the agents this bot's lead starts think with. Workspace's follows Agents in Settings › AI \
                          & models. Tell the lead in chat which kind of work wants which; it keeps that in memory.";

/// The most models of one endpoint the menu lists at once; past it, they are one step in.
const FOLD: usize = 8;
const SEARCH: &str = "ai.menu.search";
const LIST: &str = "ai.menu.list";
const MENU: &str = "ai.menu";

/// The menu, while it is open.
#[derive(Default)]
pub struct Open(Option<Box<Menu>>);

struct Menu {
    bot: Option<BotId>,
    part: Which,
    typed: TextEdit,
    /// The endpoint whose models it shows alone.
    within: Option<String>,
    lit: usize,
    /// A level or a speed moved on a row, until the row is picked.
    draft: Option<Draft>,
}

#[derive(Default)]
struct Draft {
    row: String,
    level: Option<Effort>,
    /// `Some(None)`: Standard.
    speed: Option<Option<Speed>>,
}

enum Is {
    Workspace,
    Auto,
    Model(Box<Model>),
    /// The models of an endpoint that has many.
    More(String),
}

struct Row {
    key: String,
    name: String,
    /// Whose it is, for the heading over it.
    under: String,
    is: Is,
}

const WORKSPACE: &str = "workspace";
const AUTO: &str = "auto";

fn key_of(m: &Model) -> String {
    if m.fast {
        format!("{}+fast", m.id)
    } else {
        m.id.clone()
    }
}

fn more_of(group: &str) -> String {
    format!("more:{group}")
}

/// The row a pick stands on.
fn current(models: &[Model], pick: Option<&Pick>) -> String {
    match pick {
        None => WORKSPACE.into(),
        Some(Pick::Auto) => AUTO.into(),
        Some(Pick::Model(pin)) => {
            let row = words::listed_as(models, &pin.model, pin.speed.as_ref());
            row.map_or_else(|| pin.model.clone(), key_of)
        }
    }
}

/// What can't run now though nobody switched it off.
fn without(s: &App) -> Vec<String> {
    let read = &s.screens.models.read;
    let companies = read.available.last.iter().flat_map(|a| &a.companies);
    let mut out: Vec<String> = companies
        .filter(|c| !c.connected)
        .map(|c| c.company.clone())
        .collect();
    if endpointed(s) {
        for e in read.endpoints.last.iter().flat_map(|e| &e.all) {
            out.extend(
                e.models
                    .iter()
                    .filter(|m| m.on)
                    .map(|m| format!("@{}/{}", e.id, m.id)),
            );
        }
    }
    out
}

/// The open menu with what it chooses from.
struct Choice<'a> {
    menu: &'a Menu,
    models: &'a [Model],
    pick: Option<Pick>,
    current: String,
    /// Choosing the current row sends it again: a switch to it failed.
    again: bool,
}

impl<'a> Choice<'a> {
    fn new(s: &'a App) -> Option<Self> {
        let mine = &s.screens.models;
        let menu = mine.menu.0.as_deref()?;
        let picks = mine.picks(menu.bot.as_ref())?.last.as_deref()?;
        let pick = mine.picked(menu.bot.as_ref(), menu.part);
        let failed =
            menu.bot.is_some() && menu.part == Which::Leads && picks.switch_error.is_some();
        Some(Choice {
            menu,
            models: &picks.models,
            current: current(&picks.models, pick.as_ref()),
            pick,
            again: failed && !choosing(s, menu.bot.as_ref()),
        })
    }

    /// Every row there is, in order.
    fn all(&self) -> Vec<Row> {
        let plain = |key: &str, name: &str, is| Row {
            key: key.into(),
            name: name.into(),
            under: String::new(),
            is,
        };
        let mut out = Vec::new();
        if self.menu.bot.is_some() {
            out.push(plain(WORKSPACE, "Workspace's", Is::Workspace));
        }
        out.push(plain(AUTO, "Auto", Is::Auto));
        // Every pick's model that is off is among them; only this one's own is offered.
        let mut listed: Vec<Model> = self
            .models
            .iter()
            .filter(|m| !m.off || key_of(m) == self.current)
            .cloned()
            .collect();
        // One nobody lists now still shows as what it is.
        if let Some(Pick::Model(pin)) = &self.pick
            && words::listed_as(self.models, &pin.model, pin.speed.as_ref()).is_none()
        {
            listed.push(Model {
                id: pin.model.clone(),
                name: words::unlisted(&pin.model).into(),
                company: words::group_of_id(&pin.model),
                on: None,
                level: pin.level.clone(),
                levels: Effort::ALL.to_vec(),
                fast: false,
                speeds: pin.speed.clone().into_iter().collect(),
                off: true,
                refused: None,
            });
        }
        // Those that are off come last: each goes under its own heading.
        let mut order: Vec<String> = Vec::new();
        for m in &listed {
            let group = words::group(m);
            if !order.contains(&group) {
                order.push(group);
            }
        }
        listed.sort_by_key(|m| order.iter().position(|g| *g == words::group(m)));
        out.extend(listed.into_iter().map(|m| Row {
            key: key_of(&m),
            name: words::name(&m, self.models).into(),
            under: words::group_name(&m).into(),
            is: Is::Model(m.into()),
        }));
        out
    }

    /// The rows shown.
    fn rows(&self) -> Vec<Row> {
        self.listed(self.menu.within.as_deref(), &self.menu.typed.text)
    }

    fn listed(&self, within: Option<&str>, typed: &str) -> Vec<Row> {
        let sought: Vec<String> = typed.split_whitespace().map(str::to_lowercase).collect();
        let mut all = self.all();
        if let Some(group) = within {
            all.retain(|r| {
                matches!(&r.is, Is::Model(m) if words::group(m) == group) && finds(r, &sought)
            });
            let headed = all.len() > words::FEW;
            for r in &mut all {
                let maker = if let Is::Model(m) = &r.is {
                    maker(m)
                } else {
                    ""
                };
                r.under = if headed { maker.into() } else { String::new() };
            }
            all.sort_by(|a, b| {
                words::by_name(&a.under, &b.under).then_with(|| words::by_name(&a.name, &b.name))
            });
            return all;
        }
        if !sought.is_empty() {
            all.retain(|r| finds(r, &sought));
            return all;
        }
        let group = |r: &Row| match &r.is {
            Is::Model(m) if m.on.is_some() => words::group(m),
            _ => String::new(),
        };
        let groups: Vec<String> = all.iter().map(group).collect();
        let mut out = Vec::new();
        for (i, r) in all.into_iter().enumerate() {
            let of = &groups[i];
            let many = groups.iter().filter(|g| *g == of).count();
            if of.is_empty() || many <= FOLD {
                out.push(r);
                continue;
            }
            let last = groups.get(i + 1) != Some(of);
            let more = last.then(|| Row {
                key: more_of(of),
                name: format!("{many} models"),
                under: r.under.clone(),
                is: Is::More(of.clone()),
            });
            out.extend(Some(r).filter(|r| r.key == self.current));
            out.extend(more);
        }
        out
    }

    fn at(&self, rows: &[Row], key: &str) -> usize {
        rows.iter().position(|r| r.key == key).unwrap_or(0)
    }

    fn draft(&self, m: &Model) -> Option<&Draft> {
        self.menu.draft.as_ref().filter(|d| d.row == key_of(m))
    }

    /// The level a row stands at: the one moved there, else the nearest it takes to the pick's, else its own.
    fn level(&self, m: &Model) -> Effort {
        if let Some(level) = self.draft(m).and_then(|d| d.level.clone()) {
            return level;
        }
        match &self.pick {
            Some(Pick::Model(pin)) if m.levels.is_empty() => pin.level.clone(),
            Some(Pick::Model(pin)) => pin.level.nearest(&m.levels),
            _ => m.level.clone(),
        }
    }

    fn speed(&self, m: &Model) -> Option<Speed> {
        if let Some(speed) = self.draft(m).and_then(|d| d.speed.clone()) {
            return speed;
        }
        match &self.pick {
            Some(Pick::Model(pin)) if !m.fast && key_of(m) == self.current => pin.speed.clone(),
            _ => None,
        }
    }

    fn pick(&self, m: &Model, level: Option<Effort>) -> Pick {
        Pick::Model(Pin {
            model: m.id.clone(),
            level: level.unwrap_or_else(|| self.level(m)),
            speed: if m.fast {
                Some(Speed::Fast)
            } else {
                self.speed(m)
            },
        })
    }
}

fn maker(m: &Model) -> &str {
    m.on.as_ref()
        .and_then(|on| on.maker.as_deref())
        .unwrap_or_default()
}

fn finds(r: &Row, sought: &[String]) -> bool {
    let mut hay = r.name.clone();
    if let Is::Model(m) = &r.is {
        let own = m.on.as_ref().map_or(&m.id, |on| &on.model);
        hay = format!("{hay} {} {own} {}", words::group_name(m), maker(m));
    }
    let hay = hay.to_lowercase();
    sought.iter().all(|w| hay.contains(w))
}

fn row_key(r: &Row) -> String {
    format!("ai.menu.{}", r.key)
}

fn field_key(part: &Which) -> &'static str {
    match part {
        Which::Leads => "ai.leads.pick",
        Which::Agents => "ai.agents.pick",
    }
}

fn open(s: &mut App, bot: Option<BotId>, part: Which) {
    let menu = Menu {
        bot,
        part,
        typed: TextEdit::new(""),
        within: None,
        lit: 0,
        draft: None,
    };
    s.screens.models.menu.0 = Some(menu.into());
    let lit = Choice::new(s).map_or(0, |c| c.at(&c.rows(), &c.current));
    change(s, |m| m.lit = lit);
    s.screens.models.focus = Some(SEARCH.into());
}

fn shut(s: &mut App) {
    s.screens.models.menu.0 = None;
}

/// Shut, with the keyboard back on the field it hung from.
fn shut_to_field(s: &mut App) {
    if let Some(menu) = &s.screens.models.menu.0 {
        s.screens.models.focus = Some(field_key(&menu.part).into());
    }
    shut(s);
}

fn change(s: &mut App, how: impl FnOnce(&mut Menu)) {
    if let Some(menu) = &mut s.screens.models.menu.0 {
        how(menu);
    }
}

/// Into an endpoint's own list, or back out to all, on the row that opened it.
fn go(s: &mut App, to: Option<String>, tx: &mut Tx) {
    let Some(c) = Choice::new(s) else { return };
    let rows = c.listed(to.as_deref(), "");
    let from = c.menu.within.as_deref().map(more_of);
    let lit = c.at(
        &rows,
        if to.is_some() {
            &c.current
        } else {
            from.as_deref().unwrap_or(&c.current)
        },
    );
    let key = rows.get(lit).map(row_key);
    change(s, |m| {
        (m.within, m.typed, m.draft, m.lit) = (to, TextEdit::new(""), None, lit);
    });
    tx.focus(SEARCH, true);
    if let Some(key) = key {
        tx.scroll_into_view(key);
    }
}

fn choose(s: &mut App, at: usize, level: Option<Effort>, tx: &mut Tx) {
    let Some(c) = Choice::new(s) else { return };
    let rows = c.rows();
    let Some(r) = rows.get(at) else { return };
    let pick = match &r.is {
        Is::More(group) => {
            let group = group.clone();
            return go(s, Some(group), tx);
        }
        Is::Workspace => None,
        Is::Auto => Some(Pick::Auto),
        Is::Model(m) => Some(c.pick(m, level)),
    };
    let same = pick == c.pick && !c.again;
    let (bot, part) = (c.menu.bot.clone(), c.menu.part);
    shut_to_field(s);
    if !same {
        act(s, Act::Pick(bot, part, pick));
    }
}

fn set_speed(s: &mut App, m: &Model, speed: Option<Speed>) {
    let row = key_of(m);
    change(s, |menu| {
        let level = menu
            .draft
            .take()
            .filter(|d| d.row == row)
            .and_then(|d| d.level);
        menu.draft = Some(Draft {
            row,
            level,
            speed: Some(speed),
        });
    });
}

fn set_level(s: &mut App, m: &Model, level: Effort) {
    let row = key_of(m);
    change(s, |menu| {
        let speed = menu
            .draft
            .take()
            .filter(|d| d.row == row)
            .and_then(|d| d.speed);
        menu.draft = Some(Draft {
            row,
            level: Some(level),
            speed,
        });
    });
}

/// One step along, stopping at the ends.
fn step<T: PartialEq + Clone>(all: &[T], from: &T, right: bool) -> Option<T> {
    let at = all.iter().position(|x| x == from).unwrap_or(0);
    let to = if right { at + 1 } else { at.saturating_sub(1) };
    all.get(to.min(all.len().checked_sub(1)?)).cloned()
}

fn keyed(s: &mut App, e: &KeyEvent, tx: &mut Tx) -> bool {
    if e.mods.alt || e.mods.cmd || e.mods.ctrl {
        return false;
    }
    let Some(c) = Choice::new(s) else {
        return false;
    };
    let (menu, rows) = (c.menu, c.rows());
    let empty = menu.typed.text.is_empty();
    match e.key {
        Key::Down | Key::Up if !e.mods.shift => {
            let n = rows.len();
            if n > 0 {
                let lit = (menu.lit + if e.key == Key::Down { 1 } else { n - 1 }) % n;
                tx.scroll_into_view(row_key(&rows[lit]));
                change(s, |m| m.lit = lit);
            }
            true
        }
        Key::Backspace if empty && menu.within.is_some() => {
            go(s, None, tx);
            true
        }
        Key::Left | Key::Right => {
            let right = e.key == Key::Right;
            let Some(Row {
                is: Is::Model(m), ..
            }) = rows.get(menu.lit)
            else {
                return false;
            };
            if e.mods.shift {
                if m.off || m.speeds.is_empty() {
                    return false;
                }
                let mut all = vec![None];
                all.extend(m.speeds.iter().cloned().map(Some));
                let to = step(&all, &c.speed(m), right).flatten();
                set_speed(s, m, to);
                return true;
            }
            // The caret moves only while there is a word to move in.
            let edit = &menu.typed;
            let end =
                edit.anchor == edit.focus && edit.focus == if right { edit.text.len() } else { 0 };
            if m.levels.len() < 2 || !(empty || end) {
                return false;
            }
            if let Some(level) = step(&m.levels, &c.level(m), right) {
                set_level(s, m, level);
            }
            true
        }
        _ => false,
    }
}

/// A few small choices beside each other in a lit row.
fn segment(t: &Theme, label: String, all: Vec<El>) -> El {
    let out = row()
        .gap(1.0)
        .padding(2.0)
        .radius(7.0)
        .fill(t.inset)
        .border(1.0, t.hairline);
    out.role("group").label(label).children(all)
}

fn bit(t: &Theme, words: &str, label: String, help: String, on: bool, press: TxHandler) -> El {
    let name = text(words.to_owned())
        .font(theme::xs().medium())
        .color(if on { t.text } else { t.quiet });
    let out = row()
        .center()
        .h(22.0)
        .px(7.0)
        .radius(radius::XS)
        .hover_group()
        .hover_motion(QUICK, QUICK);
    let out = if on {
        out.fill(t.raised)
            .box_shadow(theme::drop(1.0, 2.0, 0.0, t.shadow))
    } else {
        out
    };
    out.role("button")
        .label(label)
        .help(help)
        .checked(on)
        .tab_index(-1)
        .preserve_focus_on_press(true)
        .on_press(press)
        .child(name.group_color(t.text))
}

fn option(cx: &Cx<App>, c: &Choice, r: &Row, at: usize, gone: &[String]) -> El {
    let t = theme::of(cx);
    let (lit, chosen) = (at == c.menu.lit, r.key == c.current);
    let mut off = false;
    let mut ends = Vec::new();
    let mut note = None;
    if let Is::Model(m) = &r.is {
        off = m.off;
        let speeds: &[Speed] = if m.off { &[] } else { &m.speeds };
        let (level, sped) = (c.level(m), c.speed(m));
        note = match &m.refused {
            _ if m.off => Some((words::off(m, gone), t.quiet)),
            Some(_) => Some(("Refused for this workspace".into(), t.danger)),
            None if lit && !speeds.is_empty() => {
                Some((words::costs_more(speeds).to_owned(), t.quiet))
            }
            None => None,
        };
        if lit && !speeds.is_empty() {
            let one = |it: &Speed| {
                let (word, on) = (words::speed(it), sped.as_ref() == Some(it));
                let (label, help) = if on {
                    let more = "press again for Standard";
                    (
                        format!("{} at {word}, {more}", r.name),
                        format!("{word}: {more}"),
                    )
                } else {
                    (
                        format!("{} at {word}", r.name),
                        format!("{word}: quicker replies, costs more"),
                    )
                };
                let (m, to) = (m.clone(), (!on).then(|| it.clone()));
                let press =
                    TxHandler::new(move |s: &mut App, _: &mut Tx| set_speed(s, &m, to.clone()));
                bit(t, word, label, help, on, press)
            };
            ends.push(segment(
                t,
                format!("{}'s speed", r.name),
                speeds.iter().map(one).collect(),
            ));
        }
        if lit && m.levels.len() > 1 {
            let one = |it: &Effort| {
                let (word, on, to) = (it.as_str(), *it == level, it.clone());
                let label = format!("{} at {word} reasoning", r.name);
                let press = TxHandler::new(move |s: &mut App, tx: &mut Tx| {
                    choose(s, at, Some(to.clone()), tx)
                });
                bit(t, word, label, format!("{word} reasoning"), on, press)
            };
            ends.push(segment(
                t,
                format!("{}'s reasoning", r.name),
                m.levels.iter().map(one).collect(),
            ));
        } else if chosen {
            let mut says: Vec<&str> = sped.iter().map(words::speed).collect();
            says.extend((!m.levels.is_empty()).then(|| level.as_str()));
            if !says.is_empty() {
                ends.push(text(says.join(" · ")).font(theme::xs()).color(t.quiet));
            }
        }
    }
    let name = text(r.name.clone())
        .font(theme::md())
        .color(if off { t.quiet } else { t.text })
        .truncate();
    let note_el = note
        .clone()
        .map(|(w, color)| text(w).font(theme::xs()).color(color).truncate());
    let tick = match r.is {
        Is::More(_) => Some(icon(&icons::CHEVRON_RIGHT, 14.0, t.quiet)),
        _ => chosen.then(|| icon(&icons::CHECK, 14.0, t.text)),
    };
    let label = note.map_or(r.name.clone(), |(w, _)| format!("{}, {w}", r.name));
    let mut out = row()
        .key(row_key(r))
        .role("option")
        .label(label)
        .a11y_selected(chosen)
        .w_full()
        .min_h(34.0)
        .py(4.0)
        .px(8.0)
        .gap(12.0)
        .items_center()
        .radius(radius::SM)
        .tab_index(-1)
        .preserve_focus_on_press(true)
        .on_pointer_move(move |s: &mut App, _: PointerPress| change(s, |m| m.lit = at))
        .on_press(move |s: &mut App, tx: &mut Tx| choose(s, at, None, tx))
        .child(
            col()
                .grow(1.0)
                .w(0.0)
                .gap(1.0)
                .child(name)
                .children(note_el),
        )
        .children(ends)
        .child(row().size(14.0, 14.0).center().children(tick));
    if let Is::Model(m) = &r.is
        && let Some(why) = &m.refused
    {
        out = out.help(why.clone());
    }
    if lit { out.fill(t.selected) } else { out }
}

/// The menu that is open.
pub fn menu(s: &App, cx: &mut Cx<App>) -> Option<El> {
    let c = Choice::new(s)?;
    let t = theme::of(cx);
    let (w, h) = cx.window_size();
    let (menu, rows, gone) = (c.menu, c.rows(), without(s));
    let label = label(&menu.part);
    let from = menu.within.as_ref().map(|group| {
        let of = |m: &&Model| words::group(m) == *group;
        c.models.iter().find(of).map_or("", words::group_name)
    });
    let close = |s: &mut App, _: &mut Tx| shut(s);
    let hint = from.map_or("Search models".into(), |from| format!("Search {from}"));
    let mut search = text_input(&menu.typed, theme::md())
        .key(SEARCH)
        .label(format!("Search {}", label.to_lowercase()))
        .placeholder(hint, t.faint)
        .single_line()
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .on_edit(typed)
        .on_input_change(|s: &mut App, tx: &mut Tx| {
            change(s, |m| (m.draft, m.lit) = (None, 0));
            let Some(c) = Choice::new(s) else { return };
            let rows = c.rows();
            let lit = if c.menu.typed.text.trim().is_empty() {
                c.at(&rows, &c.current)
            } else {
                0
            };
            if let Some(r) = rows.get(lit) {
                tx.scroll_into_view(row_key(r));
            }
            change(s, |m| m.lit = lit);
        })
        .on_submit(|s: &mut App, tx: &mut Tx| {
            let lit = s.screens.models.menu.0.as_ref().map_or(0, |m| m.lit);
            choose(s, lit, None, tx);
        })
        .on_input_key(keyed)
        .autofocus()
        .controls(LIST)
        .grow(1.0)
        .min_w(0.0);
    if let Some(r) = rows.get(menu.lit) {
        search = search.active_descendant(row_key(r));
    }
    let glyph = match from {
        None => icon(&icons::SEARCH, 15.0, t.quiet),
        Some(_) => row()
            .key("ai.menu.back")
            .role("button")
            .label("All providers")
            .help("All providers")
            .center()
            .size(24.0, 24.0)
            .ml(-5.0)
            .mr(-4.0)
            .radius(radius::SM)
            .hover(t.hover)
            .tab_index(-1)
            .preserve_focus_on_press(true)
            .on_press(|s: &mut App, tx: &mut Tx| go(s, None, tx))
            .child(icon(&icons::CHEVRON_LEFT, 16.0, t.quiet)),
    };
    let search = row()
        .h(40.0)
        .px(12.0)
        .gap(8.0)
        .items_center()
        .border_sides([0.0, 0.0, 1.0, 0.0], t.menu_edge)
        .child(glyph)
        .child(search);

    // What is chosen is in view as it opens, with the row that opens the rest of its endpoint.
    let shown = c.at(&rows, &c.current);
    let next = rows.get(shown + 1).filter(|r| matches!(r.is, Is::More(_)));
    let keys: Vec<String> = next
        .into_iter()
        .chain(rows.get(shown))
        .map(row_key)
        .collect();
    let mut list = col()
        .key(LIST)
        .role("listbox")
        .label(label)
        .shrink()
        .min_h(0.0)
        .padding(4.0)
        .scroll(rune::ScrollSpec::default())
        .on_mount(move |_: &mut App, tx: &mut Tx| {
            for key in &keys {
                tx.scroll_into_view(key.clone());
            }
        });
    if rows.is_empty() {
        let says = format!("No model matches “{}”", menu.typed.text.trim());
        let says = text(says).font(theme::xs()).color(t.quiet).wrap();
        list = list.child(
            row()
                .w_full()
                .justify_center()
                .px(12.0)
                .py(20.0)
                .child(says),
        );
    }
    let mut under = "";
    for (at, r) in rows.iter().enumerate() {
        if r.under != under && !r.under.is_empty() {
            let top = if at == 0 { 6.0 } else { 10.0 };
            let head = text(r.under.clone())
                .font(theme::xs().medium())
                .color(t.quiet);
            list = list.child(head.px(8.0).pt(top).pb(4.0));
        }
        under = &r.under;
        list = list.child(option(cx, &c, r, at, &gone));
    }
    let anchor = field_key(&menu.part);
    let over = el()
        .key("ai.menu-out")
        .role("none")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .hover_passes_below()
        .wheel_dismiss_below(true)
        .anchored_backdrop(anchor)
        .on_press(close);
    let card = col()
        .key(MENU)
        .role("dialog")
        .label(label)
        .w(550.0_f32.min(w - 16.0))
        .max_h(480.0_f32.min(h - 16.0))
        .radius(radius::ROW)
        .fill(t.raised)
        .hit()
        .on_press(TxHandler::any(|tx: &mut Tx| tx.live_only()))
        .preserve_focus_on_press(true)
        .on_escape_handler(TxHandler::new(|s: &mut App, _: &mut Tx| shut_to_field(s)))
        .anchored_fit(anchor, Side::Bottom, Align::End, 6.0)
        .transition(theme::pop(cx.is_reduced_motion()))
        .child(search)
        .child(list);
    Some(
        el().absolute(0.0, 0.0)
            .w(w)
            .h(h)
            .hover_passes_below()
            .child(over)
            .child(t.menu_lift(card)),
    )
}

fn typed(s: &mut App) -> &mut TextEdit {
    &mut s
        .screens
        .models
        .menu
        .0
        .get_or_insert_with(|| {
            Menu {
                bot: None,
                part: Which::Leads,
                typed: TextEdit::new(""),
                within: None,
                lit: 0,
                draft: None,
            }
            .into()
        })
        .typed
}

fn label(part: &Which) -> &'static str {
    match part {
        Which::Leads => "Leads think with",
        Which::Agents => "Agents think with",
    }
}

// The rows.

/// The field that opens the menu.
fn field(s: &App, cx: &Cx<App>, bot: Option<&BotId>, part: Which, picks: &Picks) -> El {
    let mine = &s.screens.models;
    let (chosen, more) = match mine.picked(bot, part) {
        None => ("Workspace's".into(), String::new()),
        Some(Pick::Auto) => ("Auto".into(), words::auto(picks, part)),
        Some(Pick::Model(pin)) => {
            let level = words::level(&picks.models, &pin);
            let level = level.map_or(String::new(), |l| l.as_str().to_owned());
            (
                words::model(&picks.models, &pin.model, pin.speed.as_ref()),
                level,
            )
        }
    };
    let opened = mine
        .menu
        .0
        .as_ref()
        .is_some_and(|m| m.part == part && m.bot.as_ref() == bot);
    let (of, at) = (bot.cloned(), part);
    let press = move |s: &mut App, _: &mut Tx| open(s, of.clone(), at);
    let out = select(
        cx,
        field_key(&part),
        label(&part),
        chosen,
        more,
        opened,
        press,
    );
    if live(s) {
        out
    } else {
        out.disabled(true).opacity(0.5)
    }
}

/// What it was on before that was removed.
fn lost(picks: &Picks, part: Which, bot: bool) -> Option<&str> {
    let word = if part == Which::Leads {
        "leads"
    } else {
        "agents"
    };
    let of = |l: &&Lost| l.part == word && l.bot == bot;
    picks.lost.iter().find(of).map(|l| l.was.as_str())
}

fn refused(s: &App, bot: Option<&BotId>, part: Which) -> Option<String> {
    let of = |a: &Act| matches!(a, Act::Pick(b, p, _) if b.as_ref() == bot && *p == part);
    // Another choice is on its way: how that ends is what counts.
    let why = s.screens.models.wrong(of)?;
    Some(format!("Not changed: {}", said(why)))
}

/// Why its model isn't offered, or runs otherwise than chosen.
fn aside(s: &App, picks: &Picks, bot: Option<&BotId>, part: Which) -> Option<String> {
    let pick = s.screens.models.picked(bot, part);
    let Some(Pick::Model(pin)) = pick else {
        return lost(picks, part, bot.is_some()).map(|was| format!("{was} was removed"));
    };
    let m = words::listed_as(&picks.models, &pin.model, pin.speed.as_ref())?;
    if m.off {
        return Some(words::off(m, &without(s)));
    }
    let slower = pin.speed == Some(Speed::Ultrafast) && !m.speeds.contains(&Speed::Ultrafast);
    slower.then(|| words::ULTRAFAST_AS_FAST.into())
}

/// Whether a choice of the lead's model is on its way.
fn choosing(s: &App, bot: Option<&BotId>) -> bool {
    let of = |a: &Act| matches!(a, Act::Pick(b, Which::Leads, _) if b.as_ref() == bot);
    s.screens.models.doing.iter().any(of)
}

/// How a bot's lead stands: why it couldn't switch, that it is switching, or what it runs on.
fn stands(s: &App, picks: &Picks, bot: &BotId) -> (Option<String>, bool) {
    let own = s.screens.models.picked(Some(bot), Which::Leads);
    let target = match own.as_ref().unwrap_or(&picks.leads) {
        Pick::Model(pin) => Some((pin.model.clone(), pin.speed.clone())),
        Pick::Auto => picks
            .auto_lead
            .as_ref()
            .map(|r| (r.model.clone(), r.speed())),
    };
    let running = picks.running.as_ref().map(|r| (r.model.clone(), r.speed()));
    let say =
        |(id, speed): &(String, Option<Speed>)| words::model(&picks.models, id, speed.as_ref());
    let to = target
        .as_ref()
        .map_or(String::new(), |it| format!(" to {}", say(it)));
    let choosing = choosing(s, Some(bot));
    if let Some(why) = picks.switch_error.as_ref().filter(|_| !choosing) {
        return (Some(format!("Couldn't switch{to}: {why}")), true);
    }
    if choosing || picks.restarting {
        let from = running.as_ref().filter(|_| running != target);
        let from = from.map_or(String::new(), |r| {
            format!(" · {} answers until then", say(r))
        });
        return (Some(format!("Switching{to}…{from}")), false);
    }
    let runs = running.as_ref().map(|r| format!("Runs on {}", say(r)));
    let all: Vec<String> = runs
        .into_iter()
        .chain(aside(s, picks, Some(bot), Which::Leads))
        .collect();
    ((!all.is_empty()).then(|| all.join(" · ")), false)
}

fn line(s: &App, cx: &Cx<App>, picks: &Picks, bot: Option<&BotId>, part: Which) -> Option<El> {
    let (words, bad) = match (refused(s, bot, part), bot) {
        (Some(why), _) => (Some(why), true),
        (None, Some(bot)) if part == Which::Leads => stands(s, picks, bot),
        _ => (aside(s, picks, bot, part), false),
    };
    let t = theme::of(cx);
    words.map(|w| {
        if bad {
            quiet(cx, w).color(t.danger).role("alert")
        } else {
            quiet(cx, w).role("status")
        }
    })
}

/// Why nothing newer is there, and again.
fn unread(s: &App, cx: &Cx<App>, bot: Option<&BotId>) -> Option<El> {
    let why = s
        .screens
        .models
        .picks(bot)?
        .trouble
        .as_ref()
        .filter(|_| live(s))?;
    let retry = crate::kit::button(
        cx,
        "ai.picks.again",
        "Try again",
        crate::kit::Kind::Secondary,
        again,
    );
    let words = format!("Couldn't read the models: {}", said(why));
    Some(notice(cx, Tone::Danger, words, Some(retry.into())))
}

/// "Default models": the workspace's Leads and Agents.
pub fn card(s: &App, cx: &mut Cx<App>) -> Card {
    let t = theme::of(cx);
    let out = titled(cx, "Default models")
        .reveal("hub.profiles")
        .hint(LEAD_NOTE)
        .children(unread(s, cx, None));
    let kept = s.screens.models.picks(None);
    let picks = kept.and_then(|k| k.last.as_deref());
    if picks.is_none() && kept.is_some_and(|k| k.trouble.is_some()) {
        return out;
    }
    let half = |part: Which| {
        let (key, title, hint) = match part {
            Which::Leads => ("ai.leads", "Leads", LEADS),
            Which::Agents => ("ai.agents", "Agents", AGENTS),
        };
        let name = text(title)
            .font(theme::md())
            .color(t.text)
            .help(hint)
            .help_side(Side::Bottom);
        let name = name
            .focusable(true)
            .radius(radius::XS)
            .focus_ring(2.0, 2.0, t.focus)
            .self_start();
        let control = match picks {
            // Their room is kept until it is known what they are on.
            None => select(cx, field_key(&part), title, "", "", false, |_, _| {})
                .w_full()
                .disabled(true)
                .opacity(0.5),
            Some(picks) if admin(s) => field(s, cx, None, part, picks).w_full(),
            Some(picks) => {
                let pick = s.screens.models.picked(None, part).unwrap_or(Pick::Auto);
                text(words::pick(picks, part, &pick))
                    .font(theme::md())
                    .color(t.quiet)
                    .wrap()
            }
        };
        let out = col()
            .key(key)
            .role("group")
            .label(title)
            .grow(1.0)
            .w(0.0)
            .gap(6.0);
        out.child(name)
            .child(control)
            .children(picks.and_then(|p| line(s, cx, p, None, part)))
    };
    out.child(
        row()
            .w_full()
            .items_start()
            .gap(20.0)
            .pt(6.0)
            .pb(10.0)
            .child(half(Which::Leads))
            .child(half(Which::Agents)),
    )
}

/// A bot's Lead and Agents, for a card of its own page.
pub fn of_bot(s: &App, cx: &mut Cx<App>, bot: &BotId) -> Vec<El> {
    let mut out: Vec<El> = unread(s, cx, Some(bot)).into_iter().collect();
    let kept = s.screens.models.picks(Some(bot));
    let Some(picks) = kept.and_then(|k| k.last.as_deref()) else {
        out.extend(
            kept.is_none_or(|k| k.trouble.is_none())
                .then(|| loading(cx)),
        );
        return out;
    };
    for part in [Which::Leads, Which::Agents] {
        let (title, hint) = match part {
            Which::Leads => ("Lead", BOT_LEAD),
            Which::Agents => ("Agents", BOT_AGENTS),
        };
        let row = setting(cx, title);
        let mut row = if admin(s) {
            row.hint(hint)
                .control(field(s, cx, Some(bot), part, picks).w(260.0))
        } else {
            let words = match s.screens.models.picked(Some(bot), part) {
                Some(own) => words::pick(picks, part, &own),
                None => {
                    let theirs = if part == Which::Leads {
                        &picks.leads
                    } else {
                        &picks.agents
                    };
                    format!("Workspace's · {}", words::pick(picks, part, theirs))
                }
            };
            let words = text(words).font(theme::md()).color(theme::of(cx).quiet);
            row.hint(format!("{hint} Only admins can change this."))
                .control(words)
        };
        if let Some(line) = line(s, cx, picks, Some(bot), part) {
            row = row.below(line.mt(-6.0));
        }
        out.push(row.into());
    }
    out
}
