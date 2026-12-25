//! Every shortcut this app has, read from the one list of commands.

use rune::{Cx, El, Shortcut, Tx, col, row, text};

use super::{close, float};
use crate::State;
use crate::commands::{self, Command, On, Section};
use crate::icons;
use crate::kit::{self, icon_button};
use crate::theme::{self, Theme, Weight};

const WIDTH: f32 = 720.0;

struct Part {
    name: &'static str,
    rows: Vec<(String, Vec<String>)>,
}

/// The key is Return on a Mac alone.
fn enter(keys: String) -> String {
    if cfg!(target_os = "macos") {
        keys
    } else {
        keys.replace("Return", "Enter")
    }
}

fn parts(s: &State) -> Vec<Part> {
    let named = [
        (Section::General, "General"),
        (Section::Bots, "Bots"),
        (Section::GoTo, "Go to"),
        (Section::Composer, "Composer"),
        (Section::Screens, "Screens"),
    ];
    let mut out: Vec<Part> = Vec::new();
    for (section, name) in named {
        let mut rows = Vec::new();
        for e in &commands::ALL {
            if e.section != Some(section) {
                continue;
            }
            // Those of a screen this app doesn't have yet aren't promised; the nine of the sidebar are one line.
            let there = commands::on(s, e.command) != On::Hidden;
            let (title, keys) = (e.title.trim_end_matches('…'), e.display().map(enter));
            let Some(keys) = keys.filter(|_| there) else {
                continue;
            };
            match e.command {
                Command::OpenBot(1) => rows.push((
                    title.replacen('1', "1–9", 1),
                    vec![keys.replacen('1', "1–9", 1)],
                )),
                Command::OpenBot(_) => {}
                _ => rows.push((title.into(), vec![keys])),
            }
        }
        out.push(Part { name, rows });
    }
    let own = |title: &str, keys: &[&str]| {
        // "mod+enter" as this system writes it; "↑" as it is.
        let show = |k: &&str| {
            k.parse::<Shortcut>()
                .map_or(k.to_string(), |s| enter(s.menu_display()))
        };
        (title.to_string(), keys.iter().map(show).collect())
    };
    if let Some(composer) = out.iter_mut().find(|p| p.name == "Composer") {
        let now = own("Stop the Agent’s Step and Send Now", &["mod+enter"]);
        composer.rows.push(now);
    }
    out.push(Part {
        name: "Sidebar",
        rows: vec![own("Move the Bot Up or Down", &["alt+up", "alt+down"])],
    });
    out.push(Part {
        name: "Messages",
        rows: vec![
            own("Message to Message", &["↑", "↓"]),
            own("Into Its Code and Answers", &["←", "→"]),
            own("What It Can Do", &["Enter"]),
        ],
    });
    out.push(Part {
        name: "Command Palette",
        rows: vec![
            own("Move the Selection", &["↑", "↓"]),
            own("Run It", &["Enter"]),
            own("Show Its Other Actions", &["mod+k"]),
            own("Back From the Actions", &["Esc", "Backspace"]),
        ],
    });
    out.push(Part {
        name: "Find in Chat",
        rows: vec![own("Older One, Newer One", &["Enter", "shift+enter"])],
    });
    out.push(Part {
        name: "Anywhere",
        rows: vec![own("Close the Menu, Panel or Sheet", &["Esc"])],
    });
    out.retain(|p| !p.rows.is_empty());
    out
}

fn part(t: &'static Theme, p: Part, wide: f32) -> El {
    let head = text(p.name)
        .font(theme::xs().strong())
        .color(t.quiet)
        .role("heading")
        .mb(4.0);
    let rows = p.rows.into_iter().map(|(title, keys)| {
        let caps = keys.iter().map(|k| kit::keycap(t, k));
        row()
            .w_full()
            .py(4.0)
            .gap(12.0)
            .items_center()
            .justify_between()
            .border_sides([0.0, 0.0, 1.0, 0.0], t.hairline)
            .child(text(title).font(theme::md()).color(t.text).wrap().shrink())
            .child(row().gap(4.0).children(caps))
    });
    col().w(wide).child(head).children(rows)
}

pub fn view(s: &State, cx: &Cx<State>) -> El {
    let t = theme::of(cx);
    let wide = WIDTH.min(cx.window_size().0 - 32.0) - 32.0;
    // Two columns, each filled in turn: a section stands under the shorter of the two.
    let two = wide >= 584.0;
    let one = if two { (wide - 24.0) / 2.0 } else { wide };
    let mut columns: [(usize, Vec<El>); 2] = Default::default();
    for p in parts(s) {
        let at = usize::from(two && columns[1].0 < columns[0].0);
        // A head and the gap under a section take the room of two lines.
        columns[at].0 += p.rows.len() + 2;
        columns[at].1.push(part(t, p, one));
    }
    let columns = columns.map(|(_, parts)| col().gap(16.0).children(parts));
    let shut = |s: &mut State, _: &mut Tx| close(s);
    let head = row()
        .pt(16.0)
        .px(16.0)
        .pb(8.0)
        .items_center()
        .child(
            text("Keyboard shortcuts")
                .font(theme::md().strong())
                .color(t.text)
                .role("heading")
                .grow(1.0),
        )
        .child(icon_button(cx, "shortcuts.close", &icons::X, "Close", 28.0, shut).autofocus());
    let body = row()
        .key("shortcuts.list")
        .shrink()
        .min_h(0.0)
        .items_start()
        .gap(24.0)
        .pt(8.0)
        .px(16.0)
        .pb(16.0)
        .scroll(rune::ScrollSpec::default())
        .children(columns);
    float(
        cx,
        "shortcuts",
        "Keyboard shortcuts",
        WIDTH,
        vec![head, body],
    )
}
