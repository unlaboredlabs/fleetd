//! The menu bar, from the one list of commands (`ui::commands`). The Mac's has its standard App, Edit and Window items
//! from Rune; ours go beside them. On Linux the desktop shows it where it has a place for one (KDE's global menu), and
//! GNOME has none: there the keys, the palette and the You menu do.

use rune::MenuItem;
use ui::State;
use ui::commands::{self, ALL, Command, Menu, On};

const MAC: bool = cfg!(target_os = "macos");

/// Whether each command does something now: the menu is built again when this changes.
pub type Now = [On; ALL.len()];

pub fn now(s: &State) -> Now {
    std::array::from_fn(|i| commands::on(s, ALL[i].command))
}

/// What the desktop's menu has, in order: a command, or `None` for a line.
fn rows(now: &Now, mac: bool) -> Vec<(Menu, Option<usize>)> {
    let place = |i: usize| match (ALL[i].command, ALL[i].menu?) {
        // The Mac's own do these; elsewhere a window's Close needs no item, as in today's app.
        (Command::Close, _) => None,
        (Command::Quit, _) if mac => None,
        (_, Menu::App) if mac => Some(Menu::App),
        (Command::Settings | Command::Quit, Menu::App) => Some(Menu::File),
        (_, Menu::App) => Some(Menu::Help),
        (_, menu) => Some(menu),
    };
    let mut order: Vec<usize> = (0..ALL.len()).collect();
    if !mac {
        // Updates and About end Help.
        order.sort_by_key(|&i| match ALL[i].command {
            Command::CheckForUpdates => 1,
            Command::About => 2,
            _ => 0,
        });
    }
    let mut rows: Vec<(Menu, Option<usize>)> = Vec::new();
    let mut lines: Vec<Menu> = Vec::new();
    for i in order {
        let Some(menu) = place(i) else { continue };
        let line = ALL[i].line
            || !mac && matches!(ALL[i].command, Command::Quit | Command::CheckForUpdates);
        if line && !lines.contains(&menu) {
            lines.push(menu);
        }
        if now[i] == On::Hidden {
            continue;
        }
        // A line only between two items; Edit's goes under the system's own.
        let due = lines.iter().position(|m| *m == menu);
        if let Some(due) = due {
            lines.remove(due);
            if mac && menu == Menu::Edit || rows.iter().any(|(m, _)| *m == menu) {
                rows.push((menu, None));
            }
        }
        rows.push((menu, Some(i)));
    }
    rows
}

pub fn items(now: &Now) -> Vec<MenuItem<State>> {
    let rows = rows(now, MAC).into_iter();
    rows.map(|(menu, row)| {
        let item = match row {
            None => MenuItem::separator(),
            Some(i) => {
                let entry = &ALL[i];
                let run = |s: &mut State, tx: &mut rune::Tx| {
                    commands::run(s, Command::About, tx);
                };
                let mut item = if MAC && entry.command == Command::About {
                    MenuItem::about(entry.title, run)
                } else {
                    MenuItem::with_action(entry.title, move |s: &mut State, tx| {
                        super::raise_for(entry.command, tx);
                        commands::run(s, entry.command, tx);
                    })
                }
                .id(entry.id)
                .enabled(now[i] == On::Yes);
                if let Some(shortcut) = entry.shortcut() {
                    item = item.key_equivalent(shortcut);
                }
                item
            }
        };
        match menu {
            Menu::App => item,
            Menu::File => item.menu("File"),
            Menu::Edit => item.menu("Edit"),
            Menu::View => item.menu("View"),
            Menu::Bot => item.menu("Bot"),
            Menu::Help => item.menu("Help"),
        }
    })
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(now: &Now, mac: bool, menu: Menu) -> String {
        let titles: Vec<&str> = rows(now, mac)
            .into_iter()
            .filter(|(m, _)| *m == menu)
            .map(|(_, row)| row.map_or("-", |i| ALL[i].title))
            .collect();
        titles.join(", ")
    }

    #[test]
    fn the_menus_read_as_todays() {
        let all = [On::Yes; ALL.len()];
        let mac = |menu| read(&all, true, menu);
        assert_eq!(
            mac(Menu::App),
            "About fleetd native, Check for Updates…, -, Settings…"
        );
        assert_eq!(mac(Menu::File), "New Bot…, Focus Composer");
        assert_eq!(mac(Menu::Edit), "-, Find in Chat");
        assert_eq!(
            mac(Menu::View),
            "Factory, Agent Time, -, Command Palette, Keyboard Shortcuts, -, Toggle Sidebar, Toggle Panel, -, Previous Workspace, Next Workspace, -, Actual Size, Zoom In, Zoom Out, -, Toggle Full Screen"
        );
        let linux = |menu| read(&all, false, menu);
        assert_eq!(linux(Menu::App), "");
        assert_eq!(
            linux(Menu::File),
            "New Bot…, Focus Composer, -, Settings…, -, Quit"
        );
        assert_eq!(linux(Menu::Edit), "Find in Chat");
        assert_eq!(
            linux(Menu::Help),
            "fleetd on GitHub, Docs, -, Report a Problem…, Reveal Logs, Copy Diagnostics, -, Open Source Licences, -, Check for Updates…, About fleetd native"
        );
    }

    #[test]
    fn whats_missing_leaves_no_line_behind() {
        // Whatever the screens can do by now: only these two are there.
        let some = std::array::from_fn(|i| match ALL[i].command {
            Command::Quit | Command::FullScreen => On::Yes,
            _ => On::Hidden,
        });
        assert_eq!(read(&some, false, Menu::File), "Quit");
        assert_eq!(read(&some, false, Menu::View), "Toggle Full Screen");
        assert_eq!(read(&some, false, Menu::Edit), "");
    }
}
