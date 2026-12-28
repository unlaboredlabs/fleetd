# fleetd

The hub, the node and the CLI, in TypeScript on Bun (D342). TypeScript runs directly on Bun; the release form is one
file from `bun build --compile`; type checking is tsc-rs, a Rust port of tsc 7.

```sh
cd fleetd
bun install                # tsc-rs and Bun's types, pinned in bun.lock
bun run gen                # src/gen/migrations.ts, the docs pages generated from the code, the app's setup steps
bun run typecheck          # tsc-rs -p tsconfig.json
bun run test               # every test file, one worker per core, slowest files first (test/timings.json)
bun run test:shard 1/3     # a third of them on 4 workers, as each of CI's `fleetd tests` runners does (1/3, 2/3, 3/3)
bun run compile            # dist/fleetd, one binary: fleetd hub start, fleetd node …, every other command
bun run smoke              # the binary end to end: version, hub start on a fresh home, /healthz, SIGTERM
bun run blackbox           # the binary as a user runs it (test/blackbox): closed pipes, homes, the installer, restarts
bun run check              # gen:check, typecheck, test, compile and smoke, as CI's `fleetd` jobs run them
bun src/main.ts hub start --home "$TMPDIR/hub" --listen 127.0.0.1:4795   # from source
```

Never point it at the live hub's home or database: tests and runs use a fresh `--home` under `$TMPDIR`, and set
`FLEETD_HOME` too, so nothing reads `~/.fleetd`.

## Worktree storage

New checkouts on APFS or a reflink-capable Linux filesystem share blocks, not writable files. Git still does
the checkout. The node replaces byte-identical tracked files (16 KiB–32 MiB) with private clones from a
per-project `.template`, keeping only the latest set of blobs. It never does this to an existing checkout.
The probe runs once per volume; unsupported volumes keep Git's files and Bun's private copies.

If the node home is on ext4, a separate clone-capable filesystem can be mounted at `<node home>/worktrees/.cow`.
Use a real mount, not a symlink. Only new sessions go there. Local Bun installs use a cache on that same volume
unless `BUN_INSTALL_CACHE_DIR` is set. Older sessions keep their original paths. Keep the mount available while
any sessions use it: if absent, the node refuses to recreate or remove those checkouts on the underlying disk.

## Layout

| Path | What |
|---|---|
| `src/main.ts` | the binary's entry: `src/cli/index.ts` dispatches `hub start`, `node …` and the rest |
| `src/shared/contracts.ts` | the wire types, re-exported from the desktop app's `contracts.ts` (app/desktop/src/shared/contracts, with its JSON Schemas); never copy a type by hand |
| `src/shared/managed/` | the messages between the side that holds an agent's record and the places its commands run, so that each runs once and no edit is lost; nothing uses them yet. Start at `operation.ts`; `test/fake-managed.ts` is a test pair for either end |
| `src/managed/server/` | the program on a server that runs workspaces' virtual machines for the service (`shared/managed/server.ts`): each on a permit that freezes it when it runs out, taken back after a restart, with true free room reported; nothing starts it yet. Start at `server.ts`; `cli.ts` has its commands, `link.ts` the dial out, `net.ts` the walls around the machines' network, `vmlink.ts` each machine's own stream to the service, carried blind. `main.ts` is the program with its real parts, and `bun src/managed/server/build.ts <folder>` makes it the one file a server gets, the machine's own program inside; in tests `test/fake-vms.ts` stands in for the part that starts the machines |
| `src/managed/hands/` | a place where such commands run, on those messages: `Place` runs each once in a cgroup of its own, keeps its output and end until they are saved, and keeps the folders in step both ways. `computer.ts` is the process that holds one on an agent's own computer (`fleetd managed-commands`, which nothing calls yet). Start at `place.ts`; Linux only, and its tests need a cgroup they may write (`test/cgroup.ts`) |
| `src/shared/errors.ts` | `ToolError` (the contracts' `{ code, message, fix }`) and `NotImplemented` |
| `src/hub/store/` | `HubDb` over bun:sqlite: the migrations in `migrations/` run in order (`migrations_applied` keeps each one's SHA-256), WAL, and `db.read()` on a worker thread for long reads |
| `src/hub/auth/` | key checking (`fld_` keys by SHA-256, revocation on the next call) and the HTTP bearer check |
| `src/hub/api/` | `Hub` (the shared context; areas keep their services with `hub.area(name, make)`), the tool `Registry`, each tool's role (`tool_roles.ts`), grant checks |
| `src/hub/http/` | `Bun.serve` and the hub's routes; websockets pick their handler when they upgrade (`route.ts`) |
| `src/hub/serve/` | `fleetd hub start`: flags, build, serve, loops (`loops.ts`), every module's tools (`areas.ts`), stop on SIGTERM |
| `src/hub/prompts/defaults/` | the default prompts, one Markdown file each |
| `src/node/runner/host/` | a session's host, `fleetd session-host`: owns the session's claude, maps its stream-json, runs the kill ladder and the transcript, and outlives the node |
| `src/node/place/` | where a session runs (`Place`): the node starts, adopts, stops and ends a session's host, runs its setup commands and reads its chat files only through it; `process` (a detached process on this machine) and `hosted` (a box of a hosted provider, on fleetd's cloud: `hosted.ts`); `left_vm.ts` ends what local VMs, removed, left behind |
| `src/gen/` | generated by `scripts/gen.ts`; don't edit |
| `src/pkg/`, `test/pkg/` | what another repository imports at a pinned commit (the repo's root `package.json`, docs/CONTRIBUTING.md "The package"): the tools' entry, and the checks that every export is pure and imports from outside the repo |
| `test/fixtures/` | recorded data the tests replay: claude's stream-json (`runner/`), sealed-box vectors, GitHub answers |

## How a module plugs in

- **Tools.** Every MCP tool in the contracts' `ToolMap` has its role and module in `src/hub/api/tool_roles.ts`, and is
  registered as a stub that answers `failed` until its module replaces it in `src/hub/<module>/tools.ts` (one only fleetd's
  cloud serves, `CLOUD`, isn't registered at all):
  `export function register(tools: Registry) { tools.add("project_get", async (hub, caller, input) => …) }`. Input and
  output are typed from `ToolMap`; the registry checks the tool's role and decodes the input against its schema
  (McpTools.json) first. Throw a `ToolError` to refuse. A new module adds its `register` to `src/hub/serve/areas.ts`.
- **Lead calls.** A module answers its lead calls in `src/hub/<module>/calls.ts`:
  `leadCalls(hub).register("task_spawn", (caller, call) => …)` from its `loops.ts` `start(hub)` (src/hub/lead_calls).
  The call arrives decoded against its contract (the schema dir's LeadCall.json, kept out of the app's contracts.ts):
  types, brand patterns and bounds checked, defaults filled, unnamed fields dropped. `caller` is
  `{ projectRef, by, agent, threadId? }`, already attributed and through the policy; return the result without its
  `op` (the dispatch adds it), or throw a `ToolError` to refuse. The link answers each `lead_call` frame with
  `onLeadCallFrame(hub, machineId, frame, send)`.
- **Loops.** `src/hub/<module>/loops.ts` `start(hub)` starts the module's background loops; stop them on
  `hub.shutdown.signal`. A new module adds its `start` to `src/hub/serve/loops.ts`.
- **Routes.** A websocket route calls `upgrade(req, ctx, handler, state)`.
- **The database.** `hub.db.conn` is the bun:sqlite `Database` (opened `strict`: named parameters bind without their
  `$`); `hub.db.transaction(fn)` is `BEGIN IMMEDIATE`; `await hub.db.read(sql, params)` for a read that can take long.
  A new table is a new migration (docs/CONTRIBUTING.md).
- **The node link.** Its frames are typed in `src/shared/node_link.ts`; `src/shared/wire_tags.ts` lists its tags,
  session call ops, lead call ops and agent-mcp's tools.
- **Contracts.** A wire type changes in both `contracts.ts` and its JSON Schema; `test/contracts.test.ts` fails while
  they disagree.

## Notes

- The CLI (`src/cli/`) loads each command with a dynamic import, and `bun run compile` builds with `--bytecode` (so
  `src/main.ts` has no top-level await): `fleetd version` starts in 4.4 ms against 9.3 ms for the eager, parsed
  binary; an empty compiled Bun binary takes 1.4 ms (`bun scripts/startup.ts <binary>`).
- The CLI's tests run it through `test/cli/fleet.ts`: every call gets a scratch `FLEETD_HOME`, `HOME` and hub URL.
- `fleetd build-slot` takes flock(2) locks (through bun:ffi), so builds started by any fleetd on the machine wait for
  each other.
- tsc-rs 0.8.0 checks the whole tree, Bun's types and the 9k-line contracts included, with no fallback to tsc 7 needed
  so far.
- In a compiled binary the read worker is a second entry point (`--root .` keeps its path); `bun run smoke` runs the
  binary outside the source tree, so a worker left out of the build fails there rather than loading from disk.
- `await expect(promise).rejects…` never settled for a rejected `db.read()` on Bun 1.4.3; tests catch the rejection
  instead.
