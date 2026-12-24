//! The one menu of the window: `s.menu = Some(Menu::under("switcher", "Workspaces", |s| vec![…]))` opens it, the root
//! draws it, a press outside, Escape or a choice closes it. Rune brings the arrows, typing to a row and the focus back.

use std::rc::Rc;
use std::time::Duration;

use rune::{Align, Cx, El, Icon, Key, PointerPress, Side, Tx, col, el, row, text};

use crate::State;
use crate::icons::{self, icon};
use crate::theme::{self, Theme, Weight, radius};

type Do = Rc<dyn Fn(&mut State, &mut Tx)>;
type Build = Rc<dyn Fn(&State) -> Vec<Item>>;

#[derive(Clone)]
pub enum At {
    /// Under the element of this key, their starts or their ends in line; over it when there is no room.
    Under(String),
    UnderEnd(String),
    /// Over it: a composer's own.
    Over(String),
    /// Where the pointer was, for a right-click.
    Point(f32, f32),
}

pub struct Menu {
    at: At,
    label: String,
    min: f32,
    build: Build,
    /// The submenu open now, by its row.
    sub: Option<usize>,
}

impl Menu {
    pub fn new(
        at: At,
        label: impl Into<String>,
        items: impl Fn(&State) -> Vec<Item> + 'static,
    ) -> Menu {
        Menu {
            at,
            label: label.into(),
            min: 192.0,
            build: Rc::new(items),
            sub: None,
        }
    }

    pub fn under(
        key: impl Into<String>,
        label: impl Into<String>,
        items: impl Fn(&State) -> Vec<Item> + 'static,
    ) -> Menu {
        Menu::new(At::Under(key.into()), label, items)
    }

    pub fn at(
        p: PointerPress,
        label: impl Into<String>,
        items: impl Fn(&State) -> Vec<Item> + 'static,
    ) -> Menu {
        Menu::new(At::Point(p.x, p.y), label, items)
    }

    pub fn min_w(mut self, width: f32) -> Menu {
        self.min = width;
        self
    }

    /// Open under this element, for its `expanded` and its pressed look.
    pub fn is_at(&self, key: &str) -> bool {
        matches!(&self.at, At::Under(k) | At::UnderEnd(k) | At::Over(k) if k == key)
    }
}

pub struct Entry {
    label: String,
    /// Quiet words under the label.
    more: Option<String>,
    icon: Option<&'static Icon>,
    mark: Option<El>,
    hint: Option<String>,
    end: Option<El>,
    checked: Option<bool>,
    danger: bool,
    disabled: bool,
    run: Option<Do>,
    sub: Vec<Item>,
}

// A menu holds a handful, for as long as it is open.
#[allow(clippy::large_enum_variant)]
pub enum Item {
    Entry(Box<Entry>),
    /// A group's quiet word over its rows.
    Label(String),
    Line,
    /// Anything that isn't a choice.
    Note(El),
}

pub fn item(label: impl Into<String>, run: impl Fn(&mut State, &mut Tx) + 'static) -> Entry {
    Entry {
        label: label.into(),
        more: None,
        icon: None,
        mark: None,
        hint: None,
        end: None,
        checked: None,
        danger: false,
        disabled: false,
        run: Some(Rc::new(run)),
        sub: Vec::new(),
    }
}

/// A row that opens more rows beside it.
pub fn submenu(label: impl Into<String>, items: Vec<Item>) -> Entry {
    Entry {
        run: None,
        sub: items,
        ..item(label, |_, _| {})
    }
}

impl Entry {
    pub fn icon(mut self, icon: &'static Icon) -> Self {
        self.icon = Some(icon);
        self
    }
    /// A mark of its own in the icon's place: a face, a workspace's letter.
    pub fn mark(mut self, mark: El) -> Self {
        self.mark = Some(mark);
        self
    }
    pub fn more(mut self, words: impl Into<String>) -> Self {
        self.more = Some(words.into());
        self
    }
    /// Its shortcut, as shown.
    pub fn hint(mut self, keys: impl Into<String>) -> Self {
        self.hint = Some(keys.into());
        self
    }
    pub fn end(mut self, end: El) -> Self {
        self.end = Some(end);
        self
    }
    /// One of a set: a tick when it is the one.
    pub fn checked(mut self, on: bool) -> Self {
        self.checked = Some(on);
        self
    }
    pub fn danger(mut self) -> Self {
        self.danger = true;
        self
    }
    pub fn disabled(mut self, off: bool) -> Self {
        self.disabled = off;
        self
    }
}

impl From<Entry> for Item {
    fn from(e: Entry) -> Item {
        Item::Entry(Box::new(e))
    }
}

/// The open menu, or nothing: the last child of the window's root.
/// The open menu, then the one beside it. That one stands outside: the first scrolls, and would cut it off.
pub(crate) fn layer(s: &State, cx: &mut Cx<State>) -> Vec<El> {
    let Some(menu) = s.menu.as_ref() else {
        return Vec::new();
    };
    let t = theme::of(cx);
    let still = cx.is_reduced_motion();
    let items = (menu.build)(s);
    let mut beside = None;
    let surface = surface(t, items, "menu", menu.sub, menu.min, &mut beside)
        .key("menu")
        .label(menu.label.clone())
        .modal(true, |s: &mut State| s.menu = None);
    let surface = match &menu.at {
        At::Under(k) => surface
            .anchored_fit(k.clone(), Side::Bottom, Align::Start, 4.0)
            .focus_return(k.clone()),
        At::UnderEnd(k) => surface
            .anchored_fit(k.clone(), Side::Bottom, Align::End, 4.0)
            .focus_return(k.clone()),
        At::Over(k) => surface
            .anchored_fit(k.clone(), Side::Top, Align::Start, 6.0)
            .focus_return(k.clone()),
        At::Point(x, y) => {
            surface.anchored_rect_fit([*x, *y, 0.0, 0.0], Side::Bottom, Align::Start, 2.0)
        }
    };
    let menu = surface.transition(theme::pop(still)).instant_changes();
    std::iter::once(menu).chain(beside).collect()
}

fn surface(
    t: &'static Theme,
    items: Vec<Item>,
    path: &str,
    open: Option<usize>,
    min: f32,
    beside: &mut Option<El>,
) -> El {
    let rows = items
        .into_iter()
        .enumerate()
        .map(|(i, item)| match item {
            Item::Label(words) => row()
                .pt(6.0)
                .pb(4.0)
                .px(8.0)
                .child(text(words).font(theme::xs().medium()).color(t.quiet)),
            Item::Line => el()
                .h(1.0)
                .my(4.0)
                .mx(-4.0)
                .fill(t.menu_edge)
                .role("separator"),
            Item::Note(el) => el,
            Item::Entry(e) => entry(
                t,
                *e,
                format!("{path}-{i}"),
                i,
                path == "menu",
                open == Some(i),
                beside,
            ),
        })
        .collect::<Vec<_>>();
    let el = col()
        .role("menu")
        .focus_group()
        .min_w(min)
        .max_w(452.0)
        .padding(4.0)
        .radius(radius::ROW)
        .fill(t.raised)
        .children(rows)
        .scroll(rune::ScrollSpec::default())
        .hit()
        .on_press(|_: &mut State, tx: &mut Tx| tx.live_only())
        .preserve_focus_on_press(true);
    t.menu_lift(el)
}

fn entry(
    t: &'static Theme,
    e: Entry,
    key: String,
    at: usize,
    top: bool,
    open: bool,
    beside: &mut Option<El>,
) -> El {
    let ink = match (e.disabled, e.danger) {
        (true, _) => t.faint,
        (_, true) => t.danger,
        _ => t.text,
    };
    let quiet = if e.danger || e.disabled { ink } else { t.quiet };
    // As wide as they are, for the widest row to set the menu's width.
    let mut words = col().shrink().min_w(0.0).child(
        text(e.label.clone())
            .font(theme::md())
            .color(ink)
            .truncate(),
    );
    if let Some(more) = e.more {
        words = words.child(text(more).font(theme::xs()).color(t.quiet));
    }
    let mut el = row()
        .items_center()
        .gap(8.0)
        .min_h(28.0)
        .py(4.0)
        .px(8.0)
        .radius(radius::SM)
        .key(key.clone())
        .label(e.label);
    if let Some(mark) = e.mark {
        el = el.child(mark);
    } else if let Some(i) = e.icon {
        el = el.child(icon(i, 15.0, quiet));
    }
    el = el.child(words).child(row().grow(1.0).ml(-8.0));
    if let Some(hint) = e.hint {
        el = el.child(
            row()
                .pl(12.0)
                .child(text(hint).font(theme::xs()).color(t.quiet)),
        );
    }
    if let Some(end) = e.end {
        el = el.child(end);
    }
    if let Some(on) = e.checked {
        el = el.checked(on).child(
            row()
                .size(14.0, 14.0)
                .center()
                .children(on.then(|| icon(&icons::CHECK, 14.0, t.text))),
        );
    }
    el = el.role(if e.checked.is_some() {
        "menuitemradio"
    } else {
        "menuitem"
    });
    if e.disabled {
        return el.disabled(true);
    }
    el = el.focusable(true).focus_highlight(if e.danger {
        t.danger.alpha(0.1)
    } else {
        t.selected
    });
    if let Some(run) = e.run {
        el = el.on_press(move |s: &mut State, tx: &mut Tx| {
            s.menu = None;
            run(s, tx);
        });
        // Resting on another row folds the submenu that is open.
        if top {
            el = el
                .hover_delays(Duration::from_millis(100), Duration::ZERO)
                .on_hover_change(move |s: &mut State, over, _| {
                    if let Some(m) = s.menu.as_mut().filter(|_| over) {
                        m.sub = None;
                    }
                });
        }
        return el;
    }
    let show = move |s: &mut State, on: bool| {
        if let Some(m) = s.menu.as_mut() {
            m.sub = on.then_some(at);
        }
    };
    el = el
        .child(icon(&icons::CHEVRON_RIGHT, 14.0, t.quiet))
        .expanded(open)
        .on_press(move |s: &mut State, _: &mut Tx| show(s, true))
        .hover_delays(Duration::from_millis(80), Duration::ZERO)
        .on_hover_change(move |s: &mut State, over, _| {
            if over {
                show(s, true);
            }
        })
        .on_key({
            let first = format!("{key}-0");
            move |s: &mut State, e: &rune::KeyEvent, tx: &mut Tx| {
                let opens = e.key == Key::Right || !open && e.key == Key::Enter;
                if opens {
                    show(s, true);
                    tx.focus_when_shown(first.clone(), true);
                }
                opens
            }
        });
    if open {
        let sub = surface(t, e.sub, &key, None, 192.0, &mut None)
            .key(format!("{key}-sub"))
            .anchored_fit(key.clone(), Side::Right, Align::Start, 2.0)
            .on_key({
                let parent = key.clone();
                move |s: &mut State, e: &rune::KeyEvent, tx: &mut Tx| {
                    let back = matches!(e.key, Key::Left | Key::Escape);
                    if back {
                        show(s, false);
                        tx.focus(parent.clone(), true);
                    }
                    back
                }
            })
            .transition(rune::Transition::none());
        el = el.fill(t.selected);
        *beside = Some(sub);
    }
    el
}
