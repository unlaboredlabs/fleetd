# The engine

The service that holds a team's work, on Postgres: the frame every area runs in (database access, jobs, events, calls,
the start) and, area by area, what fleetd does with it: bots, orders, agents, chat, the merge train and the rest.
fleetd cloud runs it. The self-hosted hub (`fleetd/src/hub`) doesn't use it yet.

- `src/`: `service.ts` is what an area gets, `instance.ts` starts one, `plugs.ts` lists what a setup may hand in. An
  area is a folder with an `area.ts` that says what it brings: its calls, its jobs, its events and its abilities.
- `migrations/start/shared_start.sql`: every table, from an empty database. Later changes are added in
  `src/frame_migrations.ts`, or in their area's `area.ts`.
- `test/`: `harness.ts` starts the service on a database of its own per test file.

**What it may refer to.** Its own files, and what the root `package.json` exports (`fleetd/shared/…`, `fleetd/tools`).
A setup's own parts, such as who may sign in or where its computers come from, plug in from outside: nothing here names
one.

**Every team apart.** One database holds many teams, and Postgres' row security keeps them apart. The tests run twice:
with one team (`ENGINE_TEAMS=1`), as a self-hosted setup has, and with two (`ENGINE_TEAMS=2`, the default), where a
neighbour with the same names and numbers sits in every database and a test fails if any of its rows changed.

**Who is looking.** A bot may be limited to chosen people. `viewer.ts` carries who the work runs for, and every way in
names them: a call runs as its caller, and a bot it names is looked up before the tool runs (`named.ts`). What no person
asked for says what it sees where it is declared, `sees: "bot"` or `sees: "system"` with why (`sees.ts`): a job, a route
without a key, a call between instances, a computer's frame. One that doesn't say finds no limited bot.

## Checks

```sh
cd fleetd && bun install && cd ../engine   # the compilers and types are fleetd/'s
../fleetd/node_modules/.bin/tsc-rs -p tsconfig.json
bun scripts/testdb.ts -- bun test --parallel=2 --timeout=20000                  # two teams
ENGINE_TEAMS=1 bun scripts/testdb.ts -- bun test --parallel=2 --timeout=20000   # one
```

`scripts/testdb.ts` fetches a Postgres 18 once per machine and runs a throwaway server for the command. Install
`pgbouncer` too: without it the tests connect straight to the server. On a fleetd machine a `bun test` of more than
two files waits its turn for one of its heavy-run slots (`fleetd-heavy`). CI's `fleetd engine` job runs all of this.

CI splits the test files over its jobs by `test/timings.json`, milliseconds a file. Name each new long file there:
`bun test --timings=test/timings.json --update-timings <file>` measures it and writes it in.

## Contributing

Issues about the engine are welcome. We don't take pull requests to this folder from outside yet. The rest of the
repository does ([CONTRIBUTING](../docs/CONTRIBUTING.md)).

## License

This folder is under the [Functional Source License 1.1, MIT future license](LICENSE) (FSL-1.1-MIT): use, change and
share it for anything but a competing product, and two years after a version is published it is MIT. The rest of the
repository is MIT ([LICENSE](../LICENSE)).
