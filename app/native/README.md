# fleetd native

An experimental fleetd desktop app in Rust on [Rune](https://github.com/anomalyco/rune), beside the Electron app in
`app/desktop`. Rust stays in this folder. Its workflow is `.github/workflows/native.yml`, which no merge waits for;
`native-mac.yml` checks main on a Mac, at most once an hour and only while no other build waits for one.

- `crates/link`: the connection to a workspace, sign-in, keys, the local store. No Rune.
  The hub's calls for a screen are one file in `src/calls` and one line in `src/calls/mod.rs`: it keeps what it read,
  takes an `Ask` from the window and answers with a `Heard`. `calls::trial` tests it without a hub.
- `crates/ui`: theme, components, screens. State in, elements out. No network, no files.
  A screen, or a part of one, is one folder in `src/screens` and one line in `src/screens/mod.rs`. It takes part in the
  window through `impl Part for State` (`src/screens/part.rs`): its commands, the places it opens, a sheet over the
  window, what it offers the palette, a wake of its own. To open what another part shows, use `screens::go`.
  `src/screens/cards` is what a message carries besides words: approvals, asks, secrets.
- `crates/app`: the program: windows and wiring; `desktop` (menus, shortcuts, notifications, links), `update`, `crash`.
- `crates/pages`: draws a PDF's pages in a second run of the program, which can open no file and no connection.
- `release/`: installers, and [how a release is made](release/README.md).
- `bench/`: how small and fast it is, measured beside the Electron app.

The first frame is drawn from the local store (`link::stored`); the link starts after it (`link::start`).

`link::model` holds what crosses between them: `Command` to the link, `Event` back. `ui::State` is the one state.

`./rune.sh`, then `cargo run -p fleetd-native`, from this folder; rustup reads the pinned toolchain. `rune.sh` fetches
Rune at the one commit it names and puts our changes to it (`patches/`) on top. Run it again after a merge that moved
either: it does nothing when all is as it should be, and stops when a patch no longer applies.
