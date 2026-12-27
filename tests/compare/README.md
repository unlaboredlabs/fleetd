# tests/compare

Use Node 24 and Bun. Run `npm ci` here and in `tests/lab`. For a local hub, run `bun run compile` in
`fleetd/` first. The default binary is `fleetd/dist/fleetd`. Override it with `--bin` or `FLEETD_BIN`.

- `node contract.ts` checks app frames and tool answers against `app/desktop/src/shared/contracts/schema`.
- `node isolation.ts --two-hubs` checks the two-team cases by calling tools with one team's key and the
  other team's ids. Use `--target` for a service that hosts both teams.

Each local hub has its own home, port and data under `$TMPDIR/fc/`. The suite stops each process by the PID
it captured at launch. Both checks accept `--json <file>` to save their results.

## Targets

A target (`target.ts`) is a name, how many teams it can make, and `team(dir)`, which gives a team: its address, `key`
(a new key of the team, of a role, a person's or not), `enrol` (a join code for a machine) and, for `--areas`, an
optional `seed`. That is all the suites ask of what they run against: the factory kit's node joins the team with
`enrol`, and every call is made with a key from `key`.

- `hubBuild.ts` is the target the scripts always had: a hub of the build on a home of its own. It makes one team.
- `--target <module>` (or `COMPARE_TARGET`) runs `contract.ts` and `isolation.ts` against
  what the module makes instead. Its default export is given the build under test and returns the target:

  ```ts
  // hosted.ts, in the service's own repo. The scripts run from a checkout of this one:
  //   node tests/compare/contract.ts --impl hosted --target ../hosted/hosted.ts
  import type { MakeTarget } from "../fleetd/tests/compare/hubBuild.ts";
  const make: MakeTarget = ({ name, bin }) => ({ name: "hosted", teams: Infinity, team: async (dir) => …, close: async () => … });
  export default make;
  ```

  The node that joins a team and the CLI still come from the local binary.

### Areas only

`--areas` is for a target that serves some areas of the hub, not all of it, and takes no machine (a service built a
module at a time). It is a flag, not read from a short tool list, so a hub that stops listing a tool still fails the
full run. With it, `isolation.ts` and `contract.ts` start no node and add no project (`areas.ts`):

- each team is seeded through the tools the target lists (`areas.ts`'s SEEDS: a global decision, an invited person, a
  file and the caller's picture made of it, the caller's name, its pins, chat sections and sidebar order (empty
  lists), a prompt's hub-wide text, a claim on a repo, the agents cap, a login in the team vault and the vault's
  unlock, each sealed to `vault_status`'s `hubBoxKey`, and a phone after pushes are turned off, and a profile on the
  first model `profiles_list` offers), then by the team's own `seed(mark, times)`, if it has one, for rows no listed
  tool makes (a task, whose start is a lead call; a project, on a machine the team knows that is offline, as one that
  joined once is). Team A once, team B twice with the canary as `mark`;
- the two-team cases are made of exactly the tools the target lists, and reads that take words besides ids
  (`decisions_search` for "decision", `work_list` for the seeded repo, the time reads and `metrics_get` for the day
  before the run's clock, which the caller may inject) are made beside the generated ones;
- the contract checks `/healthz`, that every listed tool is in `McpTools.json`, and each listed tool's answer as its
  `<tool>.output`: the seeds' writes, each read-only tool as the team's own reads call it (a tool a seed calls is a
  write, whatever its annotation), then the other writes with the team's own ids, then the ones that take away what
  others need (`automation_delete`, `push_device_remove`, `profile_delete` on the seed's profile, never the default,
  `project_archive`, `project_remove`, `person_remove`, `invite_revoke`, `device_revoke`, and last of all
  `machine_remove`), each only on what the run made: what the target seeded, the phone, the invited person and invite,
  and a spare device key (`areas-spare`: `key` makes the same person more than one), never the caller or the key it
  calls with. A write a machine does (`project_add`, `project_repo_add`, and `project_remove` while the machine is
  known, `lead_start`, `project_files`, and `claude_subscription_set`
  and `onepassword_set` with a real sealed box, whose answer may be the hub's failed "No machine took it.") is called
  on the machine the reads turn up and may answer `machine_offline`, or is skipped when there is none; `skill_install`
  is called on a source at a host that never resolves, and must refuse the fetch (`failed` or `invalid`);
  `vault_reveal` reveals the seeded login's `password` to a 32-byte reply key; `machine_add_plan` and `machine_add`
  are given an SSH host that never resolves, never no host (that is the hub's own computer), and may answer `failed`
  or `invalid` (a hub not set up with `fleetd init` adds no machine); `pair_code_create` may answer `failed` (a hub
  only on loopback has no address a phone reaches), `github_app_create` and `github_connect` `failed` (GitHub refuses
  a made-up code), `github_app_test` and `github_app_remove` `not_found` (only `github_app_create` makes an App),
  `host_app_test` and `host_app_disconnect` `not_found` (only `host_app_key_set` makes a GitCafe or Origin app),
  `doctor_fix` `invalid` (the hub fixes nothing itself), `project_avatar_get` `not_found` (read before
  `project_avatar_set`), `machine_claude_login` `failed` (no node joins) and `project_image_rebuild` `invalid` or
  `machine_offline` (a run's bots have no setup commands, and no node joins to build an image); `claude_hub_api_set`
  (machines take the key), `claude_account_test`, `gemini_key_test`,
  `onepassword_test`, `onepassword_cards` and `vault_import` (a machine holding the account or token does their work),
  `screen_open` and `screen_end` (a node hosts screens), the reads `pr_get`, `pr_files` and `pr_diff` (GitHub, which a
  run doesn't reach), `skill_update` (it fetches from outside), `vault_move` (it moves an item set aside at the
  upgrade, which no tool makes) and `hub_restart` (it drops every connection the run holds) are skipped, saying why,
  as is a tool whose seed needs a tool the team doesn't list (`vault_status` for the vault's, `push_relay_set` for the
  phone). The vault's seeds seal with fleetd's sealed box, from this checkout or from the fleetd package installed in
  a node_modules directory above a copy of tests/compare (not one in the system's temp directory). Then `/app` on that
  team, with no machine: `ready` and `snapshot`, every event the hub keeps (asked from cursor 0, up to the
  snapshot's), a call of a listed read-only tool (`fleetd_status`, `hub_info` or `people_list` first), and a call of a
  name the team doesn't list, which must come back as an `error` with the call's id; each frame decoded as
  `AppServerMessage`. The CLI's rows are skipped.

A team needs only `url` and `key` (`enrol` is never called), `teams` at least 2 for the cases, and no binary is needed
unless `--bin` gives one:

```sh
cd tests/compare && npm ci && (cd ../lab && npm ci)
node isolation.ts --target ../../../service/target.ts --areas
node contract.ts --target ../../../service/target.ts --areas
```

`fleetd/test/compare/areas.test.ts` proves the mode on stand-ins listing only the decisions tools, and only the people tools.
`fleetd/test/compare/areas_hub.test.ts` runs the seeds and the whole contract on the open hub itself (every module's
tools over `/mcp`, in fleetd's own test run, with stand-ins for the hub's own `gh` and for GitHub), so a seed the hub refuses, a tool
the run calls wrongly or an answer that doesn't decode fails CI, and checks the vault seed's mark shows only in a reveal.

## Two-team cases

`twoTeams.ts` makes the cases from the target's own `tools/list`, so a tool added to the list is covered with no case
written for it. An input schema says where an id goes: a named string type called `…Id`, `…Name`, `…Key`, `…Topic` or
`…Ref`, or a plain string property called `…Id`. For each input a tool allows there is a case with every id team B's,
and one per kind of id with the rest team A's own. Each team's ids are read with its own key, through the read-only
tools, typed by the contract's output schemas.

A case calls the tool three times with team A's key: with an id nobody holds, with team B's, with another nobody
holds. B's must get the answer the unknown ones get, once the ids sent are masked: the same error, the same shape, the
same message. What differs between the two unknown ids (a time, a number the call drew) is not held against it. And
nothing team A is told, in the cases or in its own reads, may hold a canary: a string the run puts in team B's rows.
What A sent itself is not held against it: a canary inside an id of B's that the case sent, in that call or the one
after it (a profile renamed to one of B's names), or in an id of B's that a write of A's kept. The canary anywhere else,
in any of the three calls, fails the case.

An id is team B's while team A doesn't hold it too, and what A holds is not taken from its reads on trust: a list that
shows A team B's rows would make every id in it look shared. So team A's ids are read before team B is made
(`readIds`), and what it held then is its own. An id of B's that A's reads return afterwards fails the tool that
returned it, and is still asked about as B's. One thing is allowed for: after a call of A's that wrote, A may have
counted up to a number B also has (its own second decision is `D2`), which is A's own from then on. The read-only
tools' cases run first, before any such write.

The run prints the counts, then each failure:

- `pass`, `FAIL`;
- `weak`: the case proved little, and says why: the unknown id was itself refused as invalid input, before any
  lookup;
- not probed: tools whose ids are of kinds team B holds none of that team A lacks. `isolation.ts` gives each team a
  fleet, an order, a writer, a decision, an automation and an invite, team B two of each; a kind it seeds nothing of
  (a vault item, a browser session, an upload) is listed here, by name;
- tools that take no id;
- the ids both teams hold, team A's its own (a number each team counts, a built-in name), which tell nothing apart.

Not covered: an id that is an integer (`profile_update`'s and `profile_delete`'s `id`), and what a key of a lesser
role may do inside its own team.

They need a target that makes two teams. On one that makes one, as a self-hosted hub does, the row is skipped and says
how many cases were made and not run. Two things stand in for the missing second team here:

- `fleetd/test/compare/two_teams.test.ts` (in fleetd's own test run) proves the cases on `standIn.ts`, a small
  service with many teams at one address: they pass when it keeps its teams apart, and fail when it is told to leak (a
  row of B's returned, `forbidden` where an unknown id gets `not_found`, a list holding B's rows, a list holding B's
  ids and none of its texts). It also holds the
  cases to the hub's real tool list: every tool with an id gets one, and each input is one the hub's decoder takes.
- `node isolation.ts --two-hubs` runs them on two hubs of the build. Neither hub has heard of the other's ids, so every
  case must pass: one that fails is a fault in the cases, not in the hub.

`isolation.ts` also names a hosted service's other isolation checks (its database's policies, events across two
instances, stored vault items and objects) as rows skipped with what they need: more than a target gives.

`results/bun/behaviour.json` is a run of the hub build on main `a91b5b914`: every suite passes, 57 rows pass and 4 are
skipped (the two-team cases, 507 of them over 168 of 213 tools, and the three checks above).
