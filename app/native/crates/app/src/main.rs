//! The program: windows, menus, wiring. Each other concern is a file of its own, with one line in `main`.

// Five files may: the handler that writes down a crash in a driver or a system library (crash/signal.rs), the one that
// opens Linux's keyboard libraries (keyboard.rs), and the three that ask a Mac for a finger (touch_id.rs), for a decoder
// (films.rs) and for a web view (report.rs).
#![deny(unsafe_code)]

mod crash;
mod desktop;
mod dirs;
#[cfg(target_os = "macos")]
mod films;
#[cfg(target_os = "linux")]
mod keyboard;
#[cfg(target_os = "macos")]
mod report;
#[cfg(target_os = "macos")]
mod touch_id;
mod update;

use std::path::Path;
use std::sync::Arc;
use std::sync::mpsc::{Sender, channel};

use link::Command;
use rune::{AppSpec, CpuFirst};
use ui::State;

/// Not today's app's (`sh.fleetd.app`): both can be installed and run side by side.
pub const APP_ID: &str = "sh.fleetd.native";

/// The release's, set by its build.
pub const VERSION: &str = match option_env!("FLEETD_NATIVE_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

fn main() {
    if pages::first() || update::first(&dirs::data()) {
        return;
    }
    crash::start(&dirs::data());
    rune::set_app_id(APP_ID);
    rune::text::set_pretty_wrap(true);
    if !desktop::only_one() {
        return;
    }
    rune::fast_exit(last);
    #[cfg(target_os = "linux")]
    keyboard::prepare();
    // Made before the first frame, so a screen can already ask; the link takes what waits once it runs.
    let (tell, commands) = channel();
    let mut commands = Some(commands);
    let app = AppSpec {
        min_size: Some((900.0, 560.0)),
        on_key: Some(desktop::on_key),
        poll: Some(desktop::poll),
        fonts: ui::FONTS,
        families: ui::FAMILIES,
        ..AppSpec::new("fleetd native", (1180.0, 780.0), State::default, ui::view)
    }
    .with_init(move || first(tell))
    .cpu_first(drawn())
    // Buttons too, whatever macOS's keyboard navigation setting says, as in today's app.
    .tab_visits_controls(true)
    .on_modifiers(ui::shell::modifiers);
    // A Mac's window draws under its title bar, the lights where today's app has them (its shared/frame.ts).
    #[cfg(target_os = "macos")]
    let app = app.titlebar(rune::Titlebar::new(48.0).traffic_lights(20.0, 16.0));
    let app = desktop::add(app);
    let handle = app.handle();
    app.on_ready(move |window| {
        desktop::ready(window);
        // Once for the program: a Mac's window can close and come back.
        let Some(commands) = commands.take() else {
            return;
        };
        // A picture is read off the thread; the window then draws once more to show it.
        let drawn = handle.clone();
        handle.update(move |s: &mut State, _| {
            s.screens.chat.pictures.waker =
                Some(Arc::new(move || drawn.update(|_: &mut State, _| {})));
        });
        // Before the link takes its first ask, as a value of the vault is shown only after this one's yes.
        #[cfg(target_os = "macos")]
        link::calls::vault::check_with(touch_id::ask);
        #[cfg(not(target_os = "macos"))]
        link::calls::vault::check_with(ui::screens::vault::check);
        #[cfg(target_os = "macos")]
        films::prepare();
        let events = handle.clone();
        link::start(dirs::data(), commands, move |event| {
            events.update(move |s: &mut State, tx| desktop::heard(s, event, tx))
        });
        update::start(&handle);
        crash::on_purpose(&handle);
    })
    .run();
}

/// How the window is drawn. A computer without a graphics card draws on the processor either way, but would load the
/// graphics driver to find that out and keep it: half of the program's memory (the same rule is in bench/run.ts).
fn drawn() -> CpuFirst {
    match cfg!(target_os = "linux") && !card(Path::new("/dev")) {
        true => CpuFirst::Only,
        false => CpuFirst::Auto,
    }
}

/// Whether a graphics card is there that this person may use. A virtual machine's or a server's screen has only a
/// `card0`, which draws nothing, and a `renderD128` can be closed to them; the driver would end on the processor.
fn card(dev: &Path) -> bool {
    let nodes = std::fs::read_dir(dev.join("dri")).into_iter().flatten();
    let nodes = nodes.flatten().map(|node| node.path()).filter(|node| {
        let name = node.file_name().unwrap_or_default();
        name.to_string_lossy().starts_with("renderD")
    });
    let mut all = [dev.join("nvidiactl"), dev.join("dxg")]
        .into_iter()
        .chain(nodes);
    all.any(|node| {
        let mut how = std::fs::OpenOptions::new();
        how.read(true).write(true).open(node).is_ok()
    })
}

/// A quit's last word: one line for each part that needs one.
fn last() {
    update::quitting();
}

/// The first frame's state: what the last run left in the store, before any thread or network.
fn first(tell: Sender<Command>) -> State {
    let mut s = State {
        link: Some(tell),
        ..State::default()
    };
    #[cfg(target_os = "macos")]
    ui::screens::files::web_with(&mut s, report::view);
    desktop::restore(&mut s);
    link::stored(&dirs::data())
        .into_iter()
        .for_each(|event| s.apply(event));
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_graphics_card_counts_only_when_it_can_be_opened() {
        let dev = std::env::temp_dir().join(format!("fleetd-native-card-{}", std::process::id()));
        let dri = dev.join("dri");
        let _ = std::fs::remove_dir_all(&dev);
        assert!(!card(&dev), "nothing there");
        std::fs::create_dir_all(&dri).unwrap();
        assert!(!card(&dev), "an empty folder");
        std::fs::write(dri.join("card0"), "").unwrap();
        assert!(!card(&dev), "only a screen");
        // A folder is there but doesn't open for writing, for root neither.
        std::fs::create_dir(dri.join("renderD128")).unwrap();
        assert!(!card(&dev), "a card closed to this person");
        std::fs::write(dri.join("renderD129"), "").unwrap();
        assert!(card(&dev), "a second card that opens");
        std::fs::remove_dir_all(&dri).unwrap();
        for other in ["nvidiactl", "dxg"] {
            std::fs::write(dev.join(other), "").unwrap();
            assert!(card(&dev), "{other}");
            std::fs::remove_file(dev.join(other)).unwrap();
        }
        std::fs::remove_dir_all(&dev).unwrap();
    }
}
