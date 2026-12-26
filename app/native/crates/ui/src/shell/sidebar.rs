//! The column at the left: the workspace and what is new in it on top, the bots, and the person at its foot.

use rune::{ColorScheme, Cx, El, HasPopup, Tx, col, el, row, text};

use super::list;
use crate::State;
use crate::commands::{self, Command, On};
use crate::icons::{self, icon};
use crate::kit::{self, Item, Menu, dot, icon_button, item, submenu};
use crate::screens::updates::Ask;
use crate::screens::{self, Place, Screen, trouble};
use crate::theme::{self, QUICK, Theme, Weight, radius};

pub fn view(s: &State, cx: &mut Cx<State>) -> El {
    let t = theme::of(cx);
    s.shell.dark.set(t.dark);
    // The Mac's lights stand over the sidebar's first strip, which moves the window.
    let lights = cfg!(target_os = "macos").then(|| {
        el().w_full()
            .h(cx.chrome_insets().height.max(28.0))
            .window_drag()
    });
    let bots = if s.bots.is_empty() && !s.known {
        ghosts(t)
    } else {
        list::view(s, cx, t)
    };
    col()
        .key("sidebar")
        .w(s.shell.width)
        .h_full()
        .fill(t.sidebar)
        .role("navigation")
        .label("Bots")
        .children(lights)
        .child(head(s, cx, t))
        .children(trouble::banner(s, cx))
        .child(el().h(4.0).w_full())
        .child(bots)
        .child(foot(s, cx, t))
}

fn head(s: &State, cx: &mut Cx<State>, t: &'static Theme) -> El {
    let here = s.workspaces.iter().find(|w| w.id == s.workspace);
    let name = here.map_or("fleetd", |w| w.name.as_str());
    let open = s.menu.as_ref().is_some_and(|m| m.is_at("workspace"));
    let elsewhere = s
        .workspaces
        .iter()
        .any(|w| w.id != s.workspace && w.needs_you);
    let trouble = here.is_some_and(|w| w.trouble.is_some());
    let mut said = vec![name.to_string()];
    if elsewhere {
        said.push("another workspace needs you".into());
    }
    said.extend(here.and_then(|w| w.trouble.clone()));
    let switcher = row()
        .key("workspace")
        .role("button")
        .focusable(true)
        .has_popup(HasPopup::Menu)
        .expanded(open)
        .label(said.join(", "))
        .shrink()
        .min_w(0.0)
        .h(30.0)
        .pl(8.0)
        .pr(6.0)
        .gap(8.0)
        .items_center()
        .radius(radius::SM)
        .fill(if open {
            t.row_hover
        } else {
            t.row_hover.alpha(0.0)
        })
        .hover_fill(t.row_hover)
        .hover_motion(QUICK, QUICK)
        .on_press(|s: &mut State, _: &mut Tx| {
            s.menu = Some(Menu::under("workspace", "Workspaces", workspaces).min_w(248.0));
        })
        .child(kit::workspace(t, name, 20.0))
        .child(
            text(name.to_string())
                .font(tight(theme::body().strong(), name, -0.21))
                .color(t.text)
                .truncate()
                .min_w(0.0)
                .shrink(),
        )
        .child(icon(&icons::CHEVRON_DOWN, 14.0, t.quiet).ml(-3.0))
        .children(
            (elsewhere || trouble).then(|| dot(if trouble { t.danger } else { t.warning }, 6.0)),
        );
    let round = |el: El| el.fill(t.row_hover);
    let search = |s: &mut State, tx: &mut Tx| {
        commands::run(s, Command::Palette, tx);
    };
    let find = (commands::on(s, Command::Palette) != On::Hidden).then(|| {
        round(icon_button(
            cx,
            "search",
            &icons::SEARCH,
            "Search",
            30.0,
            search,
        ))
        .help("Search")
        .help_keys(keys(Command::Palette))
    });
    row()
        .w_full()
        .h(52.0)
        .px(8.0)
        .pb(4.0)
        .items_center()
        .child(row().grow(1.0).min_w(0.0).child(switcher))
        .child(
            row().gap(8.0).pl(8.0).children(find).child(
                round(icon_button(
                    cx,
                    "new-bot",
                    &icons::PLUS,
                    "New bot",
                    30.0,
                    |s: &mut State, tx: &mut Tx| screens::go(s, Place::NewBot, tx),
                ))
                .help("New bot"),
            ),
        )
}

/// Letters sit a little closer in a name; not in scripts whose letters join.
fn tight(mut style: rune::TextStyle, content: &str, tracking: f32) -> rune::TextStyle {
    if content.chars().all(|c| c < '\u{590}') {
        style.tracking = tracking;
    }
    style
}

fn keys(command: Command) -> Vec<String> {
    let entry = commands::ALL.iter().find(|e| e.command == command);
    let shown = entry.and_then(commands::Entry::display).unwrap_or_default();
    if shown.is_empty() {
        Vec::new()
    } else {
        vec![shown]
    }
}

fn workspaces(s: &State) -> Vec<Item> {
    // A menu is built from the state alone.
    let t = theme::named(s.shell.dark.get());
    let mut out = vec![Item::Label("Workspaces".into())];
    for w in &s.workspaces {
        let (id, on) = (w.id.clone(), w.id == s.workspace);
        let mut entry = item(w.name.clone(), move |s, _| {
            s.send(link::model::Command::Switch(id.clone()));
        })
        .mark(kit::workspace(t, &w.name, 18.0))
        .checked(on);
        if let Some(trouble) = &w.trouble {
            entry = entry.more(trouble.clone());
        }
        if w.needs_you && !on {
            entry = entry.end(dot(t.warning, 6.0).role("image").label("A bot needs you"));
        }
        out.push(entry.into());
    }
    out.push(Item::Line);
    out.push(
        item("Add a workspace…", |s, _| s.turn(Screen::SignIn))
            .icon(&icons::PLUS)
            .into(),
    );
    out
}

fn foot(s: &State, cx: &mut Cx<State>, t: &'static Theme) -> El {
    let open = s.menu.as_ref().is_some_and(|m| m.is_at("you"));
    let known = !s.me.name.is_empty();
    let name = if known {
        s.me.name.clone()
    } else {
        "You".into()
    };
    let update = s.screens.updates.ready();
    let said = match update {
        Some(_) => format!("{name}, Update available"),
        None => name,
    };
    let me = row()
        .key("you")
        .role("button")
        .focusable(true)
        .has_popup(HasPopup::Menu)
        .expanded(open)
        .label(said.clone())
        .center()
        .size(34.0, 34.0)
        .ml(3.0)
        .radius(radius::SM)
        .fill(if open {
            t.row_hover
        } else {
            t.row_hover.alpha(0.0)
        })
        .hover_fill(t.row_hover)
        .on_press(|s: &mut State, _: &mut Tx| {
            s.menu = Some(Menu::new(kit::At::Over("you".into()), "You", you).min_w(232.0));
        })
        .help(said)
        .help_above()
        .child({
            let own = s
                .screens
                .chat
                .pictures
                .portrait(s.me.picture.as_ref(), 24.0);
            own.unwrap_or_else(|| kit::person(t, &s.me.name, 24.0))
        })
        // At the picture's lower right, in a ring of the sidebar's own colour.
        .children(update.map(|_| {
            let ring = row()
                .center()
                .size(9.0, 9.0)
                .radius(radius::PILL)
                .fill(t.sidebar);
            ring.key("you.update")
                .absolute(22.0, 22.0)
                .child(dot(t.link, 5.0))
        }));
    let connections = row()
        .key("connections")
        .role("button")
        .focusable(true)
        .label("Connections")
        .h(34.0)
        .ml(4.0)
        .px(8.0)
        .gap(8.0)
        .items_center()
        .radius(radius::SM)
        .hover_fill(t.row_hover)
        .on_press(|s: &mut State, tx: &mut Tx| screens::go(s, Place::Connections, tx))
        .child(icon(&icons::BLOCKS, 16.0, t.quiet))
        .child(text("Connections").font(theme::md()).color(t.text));
    let _ = cx;
    row()
        .w_full()
        .items_center()
        .pt(4.0)
        .px(8.0)
        .pb(8.0)
        .child(me)
        .child(connections)
}

/// What the person can go to or change from their own menu; what this app hasn't yet stays out.
fn you(s: &State) -> Vec<Item> {
    let mut out = Vec::new();
    if !s.me.name.is_empty() {
        out.push(Item::Label(s.me.name.clone()));
        out.push(Item::Line);
    }
    if let Some(version) = s.screens.updates.ready() {
        let t = theme::named(s.shell.dark.get());
        let mark = row().center().size(15.0, 15.0).child(dot(t.link, 7.0));
        let take = item(format!("Update to {version}"), |s, _| {
            s.screens.updates.ask(Ask::Restart)
        });
        out.push(take.mark(mark).into());
    }
    let at = |command: Command, label: &str, i: &'static rune::Icon| {
        let shown = commands::on(s, command) == On::Yes;
        shown.then(|| {
            let hint = keys(command).pop().unwrap_or_default();
            item(label.to_string(), move |s, tx| {
                commands::run(s, command, tx);
            })
            .icon(i)
            .hint(hint)
            .into()
        })
    };
    let before = out.len();
    if screens::has(&Place::Screens) {
        let every = item("Screens", |s, tx| screens::go(s, Place::Screens, tx));
        out.push(every.icon(&icons::MONITOR).into());
    }
    out.extend(at(Command::Factory, "Factory", &icons::FACTORY));
    if out.len() > before {
        out.push(Item::Line);
    }
    if screens::start::offered(s) {
        let on = item("Finish setting up", |s, _| screens::start::open(s));
        out.push(on.icon(&icons::LIST_CHECKS).into());
    }
    out.extend(at(Command::Settings, "Settings", &icons::SETTINGS));
    let look = |label: &str, scheme: ColorScheme, i: &'static rune::Icon| {
        item(label.to_string(), move |s, tx| {
            s.shell.look = scheme;
            tx.set_color_scheme(scheme);
        })
        .icon(i)
        .checked(s.shell.look == scheme)
        .into()
    };
    out.push(
        submenu(
            "Appearance",
            vec![
                look("System", ColorScheme::System, &icons::MONITOR),
                look("Light", ColorScheme::Light, &icons::SUN),
                look("Dark", ColorScheme::Dark, &icons::MOON),
            ],
        )
        .icon(&icons::SUN_MOON)
        .into(),
    );
    let sort = |label: &str, by_name: bool| {
        item(label.to_string(), move |s, tx| {
            s.shell.by_name = by_name;
            tx.animated();
        })
        .checked(s.shell.by_name == by_name)
        .into()
    };
    out.push(
        submenu(
            "Sidebar",
            vec![
                Item::Label("Sort by".into()),
                sort("Recent", false),
                sort("Name", true),
                Item::Line,
                item("Compact rows", |s, tx| {
                    s.shell.compact = !s.shell.compact;
                    tx.animated();
                })
                .icon(&icons::ROWS_3)
                .checked(s.shell.compact)
                .into(),
            ],
        )
        .icon(&icons::PANEL_LEFT)
        .into(),
    );
    out.extend(at(
        Command::Shortcuts,
        "Keyboard shortcuts",
        &icons::KEYBOARD,
    ));
    out.extend(at(Command::Docs, "Help & docs", &icons::LIFE_BUOY));
    out.extend(at(
        Command::ReportProblem,
        "Report a problem…",
        &icons::MESSAGE_SQUARE_WARNING,
    ));
    // Where no menu bar shows Help, all of it is here.
    if !cfg!(target_os = "macos") {
        out.extend(at(Command::RevealLogs, "Reveal logs", &icons::FILE_TEXT));
        out.extend(at(
            Command::CopyDiagnostics,
            "Copy diagnostics",
            &icons::COPY,
        ));
        out.push(Item::Line);
        out.extend(at(
            Command::CheckForUpdates,
            "Check for updates…",
            &icons::DOWNLOAD,
        ));
        out.extend(at(Command::About, "About fleetd native", &icons::INFO));
    }
    out
}

/// Where the rows will be, still, until the bots are known.
fn ghosts(t: &Theme) -> El {
    let line = |w: f32| el().w(w).h(8.0).radius(4.0).fill(t.row_on);
    col()
        .grow(1.0)
        .w_full()
        .px(8.0)
        .label("Loading bots")
        .role("group")
        .children([140.0, 108.0, 124.0].map(|w| {
            row()
                .items_center()
                .gap(10.0)
                .h(52.0)
                .px(8.0)
                .child(el().size(34.0, 34.0).radius(radius::PILL).fill(t.row_on))
                .child(col().gap(8.0).child(line(w - 24.0)).child(line(w)))
        }))
}
