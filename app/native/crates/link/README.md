# link

The app's connection to a workspace: sign-in and pairing, the live link, the calls, the local store. No interface and no
Rune in it. The app starts it once: `link::stored(dir)` gives what this computer kept, before the first frame, then
`link::start(dir, commands, emit)` takes `Command`s and answers with `Event`s (`model.rs`, plain data).

It speaks today's protocol and copies today's rules; each file's first lines name the ones it follows in
`app/desktop/src`. Change a rule there and it has to be changed here by hand; change a schema and a test here fails.

## How it runs

One thread for the live link, asleep in `poll` until a byte, a command or a deadline. There is no async runtime.
What waits for a person, a keyring or another address gets a thread that ends with it. Frames that arrive within 8 ms of
each other are read, applied and shown together. JSON is walked in place, in the frame it came in; only what is kept is
copied.

- `app.rs`: the thread, and which workspace is on show. `conn.rs`: one connection. `ws.rs`, `net.rs`, `http.rs`: its bytes.
- `space.rs`: what a workspace is now, from the store, then the hub. `outbox.rs`: what is on its way there.
- `shapes.rs`: the parts of the hub's data that are read; `wire.rs`: how. Unknown fields and kinds are skipped.
- `pair.rs`, `cloud.rs`, `leave.rs`: getting in and out. `address.rs`: which addresses are allowed.
- `store.rs`: the cache; its bounds are at its top. Signing out deletes the workspace's folder.
- `keys.rs`, `keyring.rs`: the Mac's keychain, or the Linux desktop's keyring. Only where there is no keyring at all is
  the key a file (0600), and `Event::Keys` says so.

## What each crate adds

To a small program with the shipped profile, stripped, Linux x86-64, in bytes. Measure a new one the same way.

| Crate | Adds | For |
| --- | ---: | --- |
| `rustls`, `ring`, `rustls-platform-verifier` | 928,000 | TLS 1.3, held against the system's certificates; `ring` also does the hashes, random bytes and update signatures |
| `rustls`'s `tls12` | 45,000 | a self-hosted hub behind a proxy that has only TLS 1.2 |
| `miniz_oxide` | 44,000 | the hub's compression, both ways |
| `rustix` | 7,600 | `poll`, and reads into memory that needs no zeroing; Rune has it already |
| `security-framework` | macOS only | the keychain; already there through the verifier |

## Run it

`fleetd-link <folder>` is the link in a terminal; the commands are in `main.rs`. A debug build signs in against
`FLEETD_NATIVE_ACCOUNTS=http://127.0.0.1:4801`; a release build has its two public addresses built in
(`FLEETD_NATIVE_ACCOUNTS_URL`, `FLEETD_NATIVE_WORKOS_CLIENT_ID`) and no other.

    bun scripts/net-app/hub.ts --history 300 --projects 24 > rig.json &      # a throwaway workspace
    bun app/native/qa/link.ts --rig rig.json --bin <fleetd-link>             # bad networks, a cut, a restart, a newer hub
    bun app/native/qa/bench.ts --rig rig.json --bin <fleetd-link>            # its costs beside today's client
    bun app/native/qa/accounts.ts 4801                                       # a stand-in for the cloud's sign-in

`bench.ts` runs on Linux and on a Mac; their memory numbers count different things, so compare within one system only.
On a Linux with a keyring, set `DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent` for a run that must not ask it.
`cargo test -p link` needs no hub; `tests/schema.rs` holds every shape and call against the hub's schemas.

## What only a real sign-in can show

The stand-in checks the whole exchange, but not:

- that the sign-in service accepts this app's loopback address, and its page's own steps (one-time codes, Google);
- the real certificates of the accounts service and of a team's address, on both systems;
- a team that answers slowly right after it is made;
- the name this device gets in the workspace's list, and that signing out there ends it here.
