//! Where each thing of the list stands, and what a drag over it would do. In the list's own points, from its top.

use link::model::{Bot, BotId, Command, HIDDEN, Section};

use super::order::{self, BOTS, Line};
use crate::State;

const EDGE: f32 = 8.0;
pub const PIN_H: f32 = 72.0;
const PIN_GAP: f32 = 2.0;
pub const LABEL_H: f32 = 24.0;
pub const PINS_MAX: usize = 9;

/// What the hand holds: since when, where it stood, how far it has come, and what letting go would do.
#[derive(Clone, Debug, PartialEq)]
pub struct Lift {
    pub what: What,
    pub from: [f32; 2],
    pub by: [f32; 2],
    pub over: Over,
}

#[derive(Clone, Debug, PartialEq)]
pub enum What {
    Bot(BotId),
    Section(String),
}

#[derive(Clone, Debug, Default, PartialEq)]
pub enum Over {
    /// Back where it was.
    #[default]
    None,
    /// Among the pins, at this place.
    Pin(usize),
    /// Out of the pins.
    Unpin,
    /// Into this section; `BOTS` is out of its own.
    Section(String),
    /// A section's own new place among the person's.
    Order(usize),
}

pub struct Placed<'a> {
    pub at: [f32; 2],
    pub size: [f32; 2],
    pub what: Thing<'a>,
}

pub enum Thing<'a> {
    Pin(&'a Bot),
    Line(Line<'a>),
    /// Where a first pin would go, while a bot is in the hand.
    Zone,
}

pub struct Layout<'a> {
    pub things: Vec<Placed<'a>>,
    pub height: f32,
    /// Where the pins end.
    pub under_pins: f32,
}

pub fn row_h(compact: bool) -> f32 {
    if compact { 30.0 } else { 50.0 }
}

pub fn layout(s: &State) -> Layout<'_> {
    let width = s.shell.width - 2.0 * EDGE;
    let lift = s.shell.lift.as_ref();
    let mut things = Vec::new();
    let mut y = 0.0;

    let mut pins = order::pins(s);
    if let Some(Lift {
        what: What::Bot(id),
        over: Over::Pin(to),
        ..
    }) = lift
        && let Some(from) = pins.iter().position(|b| b.id == *id)
    {
        let held = pins.remove(from);
        pins.insert((*to).min(pins.len()), held);
    }
    let columns = order::columns(pins.len());
    let cell = width / columns as f32;
    for (i, bot) in pins.iter().enumerate() {
        let (line, at) = (i / columns, i % columns);
        // A short last line stands in the middle.
        let missing = (columns * (line + 1)).saturating_sub(pins.len()) as f32;
        let x = EDGE + cell * (at as f32 + missing / 2.0);
        things.push(Placed {
            at: [x + 1.0, line as f32 * (PIN_H + PIN_GAP)],
            size: [cell - 2.0, PIN_H],
            what: Thing::Pin(bot),
        });
    }
    if !pins.is_empty() {
        let lines = pins.len().div_ceil(columns) as f32;
        y = lines * (PIN_H + PIN_GAP) - PIN_GAP + 12.0;
    } else if matches!(
        lift,
        Some(Lift {
            what: What::Bot(_),
            ..
        })
    ) {
        things.push(Placed {
            at: [EDGE, 0.0],
            size: [width, 40.0],
            what: Thing::Zone,
        });
        y = 48.0;
    }
    let under_pins = y;

    let mut lines = order::lines(s);
    if let Some(Lift {
        what: What::Section(id),
        over: Over::Order(to),
        ..
    }) = lift
    {
        lines = moved(lines, id, *to);
    }
    let gap = if s.shell.compact { 1.0 } else { 2.0 };
    for (i, line) in lines.into_iter().enumerate() {
        let label = matches!(line, Line::Label { .. });
        if label && i > 0 {
            y += 10.0;
        }
        let h = if label {
            LABEL_H
        } else {
            row_h(s.shell.compact)
        };
        things.push(Placed {
            at: [EDGE, y],
            size: [width, h],
            what: Thing::Line(line),
        });
        y += h + gap;
    }
    Layout {
        things,
        height: y + 12.0,
        under_pins,
    }
}

/// The lines cut at their labels, a section with its bots each.
fn blocks(lines: Vec<Line<'_>>) -> Vec<Vec<Line<'_>>> {
    let mut out: Vec<Vec<Line>> = Vec::new();
    for line in lines {
        match (&line, out.last_mut()) {
            (Line::Bot { .. }, Some(block)) => block.push(line),
            _ => out.push(vec![line]),
        }
    }
    out
}

fn own(block: &[Line]) -> bool {
    matches!(block[0], Line::Label { id, .. } if id != BOTS && id != HIDDEN)
}

/// The section `id` as the `to`th of the person's own on show.
fn moved<'a>(lines: Vec<Line<'a>>, id: &str, to: usize) -> Vec<Line<'a>> {
    let mut blocks = blocks(lines);
    let is = |b: &Vec<Line>| matches!(b[0], Line::Label { id: x, .. } if x == id);
    if let Some(from) = blocks.iter().position(is) {
        let held = blocks.remove(from);
        let first = blocks.iter().position(|b| own(b)).unwrap_or(from);
        blocks.insert((first + to).min(blocks.len()), held);
    }
    blocks.into_iter().flatten().collect()
}

/// What letting go at `point` would do.
pub fn over(s: &State, what: &What, point: [f32; 2]) -> Over {
    let [x, y] = point;
    let l = layout(s);
    let id = match what {
        What::Section(id) => {
            // The sections it has passed the middle of, itself not counted.
            let mut at = l.under_pins;
            let mut passed = 0;
            for block in blocks(order::lines(s)) {
                let rows = block.len() as f32 - 1.0;
                let h = LABEL_H + 12.0 + rows * (row_h(s.shell.compact) + 2.0);
                if own(&block) && !matches!(block[0], Line::Label { id: x, .. } if x == id) {
                    passed += usize::from(y > at + h / 2.0);
                    at += h;
                } else if !own(&block) {
                    at += h;
                }
            }
            return Over::Order(passed);
        }
        What::Bot(id) => id,
    };
    let pins = order::pins(s);
    let pinned = pins.iter().any(|b| b.id == *id);
    let end = if pins.is_empty() {
        44.0
    } else {
        l.under_pins - 6.0
    };
    if y < end {
        let count = pins.len() + usize::from(!pinned);
        let columns = order::columns(count);
        let cell = (s.shell.width - 2.0 * EDGE) / columns as f32;
        let line = (y / (PIN_H + PIN_GAP)).max(0.0) as usize;
        let at = ((x - EDGE) / cell).clamp(0.0, columns as f32 - 1.0) as usize;
        return Over::Pin((line * columns + at).min(count - 1));
    }
    if pinned {
        return Over::Unpin;
    }
    let mine = order::section_of(&s.sections, id);
    let under = l.things.iter().rev().find(|p| p.at[1] <= y);
    match under.map(|p| &p.what) {
        Some(Thing::Line(Line::Label { id, .. } | Line::Bot { section: id, .. }))
            if *id != mine =>
        {
            Over::Section((*id).into())
        }
        _ => Over::None,
    }
}

/// Lets go.
pub fn drop(s: &mut State) {
    let Some(lift) = s.shell.lift.take() else {
        return;
    };
    match (lift.what, lift.over) {
        (What::Bot(id), Over::Pin(at)) => pin(s, &id, at),
        (What::Bot(id), Over::Unpin) => unpin(s, &id),
        (What::Bot(id), Over::Section(to)) => join(s, &id, &to),
        (What::Section(id), Over::Order(at)) => reorder(s, &id, at),
        _ => {}
    }
}

fn pinned(s: &State) -> Vec<BotId> {
    order::pins(s).into_iter().map(|b| b.id.clone()).collect()
}

fn set_pins(s: &mut State, pins: Vec<BotId>) {
    for bot in &mut s.bots {
        bot.pin = pins.iter().position(|id| *id == bot.id).map(|i| i as u32);
    }
    s.send(Command::Pins(pins));
}

/// Pins it at this place, or moves its pin there.
pub fn pin(s: &mut State, id: &BotId, at: usize) {
    let mut pins = pinned(s);
    let was = pins.clone();
    pins.retain(|p| p != id);
    if pins.len() >= PINS_MAX {
        s.toast = Some(crate::kit::Toast::new(
            format!("Up to {PINS_MAX} chats can be pinned"),
            "Unpin one to pin this one.",
        ));
        return;
    }
    pins.insert(at.min(pins.len()), id.clone());
    if pins != was {
        set_pins(s, pins);
    }
}

/// Moves its pin on by a key; false when it is the first or last already.
pub fn step(s: &mut State, id: &BotId, by: isize) -> bool {
    let pins = pinned(s);
    let Some(at) = pins.iter().position(|p| p == id) else {
        return true;
    };
    let to = at.saturating_add_signed(by).min(pins.len() - 1);
    if to != at {
        pin(s, id, to);
    }
    to != at
}

pub fn unpin(s: &mut State, id: &BotId) {
    let mut pins = pinned(s);
    let was = pins.len();
    pins.retain(|p| p != id);
    if pins.len() != was {
        set_pins(s, pins);
    }
}

/// Moves a bot into a section, or out of its own (`BOTS`). A section goes with its last bot; Hidden is made with its
/// first, and a hidden bot has no pin.
pub fn join(s: &mut State, id: &BotId, to: &str) {
    if order::section_of(&s.sections, id) == to {
        return;
    }
    if to == HIDDEN {
        unpin(s, id);
    }
    let mut all = s.sections.clone();
    for section in &mut all {
        section.bots.retain(|b| b != id);
        if section.id == to {
            section.bots.push(id.clone());
        }
    }
    if to == HIDDEN && !all.iter().any(|x| x.id == HIDDEN) {
        all.push(Section {
            id: HIDDEN.into(),
            name: "Hidden".into(),
            bots: vec![id.clone()],
        });
    }
    all.retain(|x| !x.bots.is_empty());
    set_sections(s, all);
}

pub fn set_sections(s: &mut State, all: Vec<Section>) {
    if s.sections != all {
        s.sections = all.clone();
        s.send(Command::Sections(all));
    }
}

/// The person's own sections that show, in order.
pub fn own_shown(s: &State) -> Vec<String> {
    blocks(order::lines(s))
        .iter()
        .filter(|b| own(b))
        .filter_map(|b| match b[0] {
            Line::Label { id, .. } => Some(id.to_string()),
            Line::Bot { .. } => None,
        })
        .collect()
}

/// Makes `id` the `at`th of the person's own sections that show, past any between that don't.
pub fn reorder(s: &mut State, id: &str, at: usize) {
    let shown = own_shown(s);
    let Some(from) = shown.iter().position(|x| x == id) else {
        return;
    };
    let onto = &shown[at.min(shown.len() - 1)];
    if onto == id {
        return;
    }
    let mut all = s.sections.clone();
    let place = |all: &[Section], id: &str| all.iter().position(|x| x.id == id);
    if let (Some(a), Some(b)) = (place(&all, id), place(&all, onto)) {
        let held = all.remove(a);
        let to = place(&all, onto).unwrap_or(b) + usize::from(at > from);
        all.insert(to, held);
        set_sections(s, all);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> State {
        let id = |p: &str| BotId {
            machine: "devbox".into(),
            project: p.into(),
        };
        let bots = ["a", "b", "c", "d"].iter().enumerate().map(|(i, p)| Bot {
            id: id(p),
            title: (*p).into(),
            at: 100 - i as i64,
            ..Bot::default()
        });
        let section = |x: &str, p: &str| Section {
            id: x.into(),
            name: x.into(),
            bots: vec![id(p)],
        };
        State {
            bots: bots.collect(),
            sections: vec![section("one", "c"), section("two", "d")],
            ..State::default()
        }
    }

    fn lift(s: &mut State, what: What, point: [f32; 2]) {
        s.shell.lift = Some(Lift {
            what: what.clone(),
            from: [0.0, 0.0],
            by: [0.0, 0.0],
            over: Over::None,
        });
        let over = over(s, &what, point);
        s.shell.lift.as_mut().unwrap().over = over;
        drop(s);
    }

    fn at(s: &State, project: &str) -> f32 {
        let l = layout(s);
        let of = |p: &&Placed| matches!(&p.what, Thing::Line(Line::Bot { bot, .. }) if bot.id.project == project);
        l.things.iter().find(of).map_or(-1.0, |p| p.at[1])
    }

    #[test]
    fn a_drag_pins_joins_a_section_and_moves_one() {
        let mut s = state();
        let a = What::Bot(s.bots[0].id.clone());
        // Up onto the place for a first pin, then down out of the pins.
        lift(&mut s, a.clone(), [60.0, 10.0]);
        assert_eq!(s.bots[0].pin, Some(0));
        let (first, second) = (s.bots[0].id.clone(), s.bots[1].id.clone());
        pin(&mut s, &second, 1);
        assert!(step(&mut s, &second, -1) && !step(&mut s, &second, -1));
        assert_eq!((s.bots[0].pin, s.bots[1].pin), (Some(1), Some(0)));
        unpin(&mut s, &second);
        assert_eq!(pinned(&s), [first]);
        let under = layout(&s).under_pins + 20.0;
        lift(&mut s, a.clone(), [60.0, under]);
        assert_eq!(s.bots[0].pin, None);
        // Onto a bot of a section; its own leaves nothing changed.
        let point = [60.0, at(&s, "c") + 50.0 + 20.0];
        lift(&mut s, a, point);
        assert_eq!(s.sections[0].bots.len(), 2);
        // A section by its label, down past the other.
        lift(&mut s, What::Section("one".into()), [60.0, 400.0]);
        assert_eq!(own_shown(&s), ["two", "one"]);
        reorder(&mut s, "one", 0);
        assert_eq!(own_shown(&s), ["one", "two"]);
        // The last bot takes its section with it.
        let d = s.bots[3].id.clone();
        join(&mut s, &d, HIDDEN);
        assert_eq!(own_shown(&s), ["one"]);
        assert_eq!(at(&s, "d"), -1.0);
    }
}
