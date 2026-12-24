# fleetd native

An experimental fleetd desktop app in Rust on [Rune](https://github.com/anomalyco/rune), beside the Electron app in
`app/desktop`. Rust stays in this folder. Its workflow is `.github/workflows/native.yml`, which no merge waits for.

- `crates/link`: the connection to a workspace, sign-in, keys, the local store. No Rune.
- `crates/ui`: theme, components, screens. State in, elements out. No network, no files.
- `crates/app`: the program: windows, menus, wiring.
- `bench/`: how small and fast it is, measured beside the Electron app.

`link::model` holds what crosses between them: `Command` to the link, `Event` back. `ui::State` is the one state.

`cargo run -p fleetd-native` from this folder; rustup reads the pinned toolchain.
