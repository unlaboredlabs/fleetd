# Contributing

**Models exercise judgment; software enforces guarantees.** Give the responsible agent the context and a typed
decision. Check permissions, evidence and state in code; don’t infer intent from prose or pick a substitute on failure.

## Layout

fleetd is TypeScript on Bun, and the desktop and phone apps. The shipped `fleetd` is one file from
`bun build --compile`: the hub, the node and the CLI.

- `fleetd/`: fleetd itself; its README says how to build, test and run it. `src/hub/` holds the MCP endpoint, app
  socket, leads, merge train, ledger and the rest; `src/node/` is the per-machine sidecar that runs the agents;
  `src/cli/` is setup, `update`, the human commands and `agent-mcp`, the agents' tools.
- `fleetd/src/node/runner`: drives the `claude` CLI over stream-json; each session runs under a host of its own
  (`fleetd session-host`, `runner/host/`) that outlives the node. Claude's stream-json output is not a stable public
  API, so the runner accepts a pinned `claude` version range, and fixture tests
  (`fleetd/test/fixtures/runner/claude-<version>-*.jsonl`) hold it to recorded output. Widening the range may mean
  re-recording the fixtures in the same PR. How a message joins a busy turn is held to the real one by
  `CLAUDE_TEST_BIN=/absolute/path/to/claude bun test test/node/claude_steer.test.ts` (from `fleetd/`, no key, a stand-in
  model); without it the test runs on `fake-claude.ts`. Antigravity and Grok Build speak ACP. For Grok Build, update the version
  and platform hashes together in `grok_spec.ts` and check `grok agent stdio` with `--no-subagents` and the xAI
  API key relay. OpenAI sessions use the official Codex
  app-server over stdio. The node installs `codex` and its sibling `codex-code-mode-host` in its own directory,
  never on the user's PATH. GPT-6 tool calls need both. Update the version and both sets of archive and binary
  hashes in `codex_release.ts` together and inspect `codex app-server generate-ts
  --experimental`. To exercise a pin against a local provider with synthetic credentials, from `fleetd/` run
  `CODEX_TEST_BIN=/absolute/path/to/codex bun test --parallel=3 test/node/{codex_host_live,codex_connection_ask_live,codex_kept_tools_live,codex_late_steer_live,sessions_codex,model_signin_codex}.test.ts`.
  Upgrade linked nodes before starting new OpenAI work: active hosts finish their turns, and a session's first
  Codex turn uses its original brief and recent settled messages. Full chat history stays in the node database.
  Subsequent starts resume the native thread under the session's own `CODEX_HOME`. Only the workspace renews
  ChatGPT credentials; sessions read the current access token through the host's provider relay.
- OpenCode runs the endpoints a person adds by address and key. It speaks ACP: `runner/host/opencode.ts` puts its words
  into the ACP driver's, `runner/host/opencode_relay.ts` holds the endpoint's key and is all it can call, and
  `runner/opencode_spec.ts` is the fence that keeps a repo's, a home's and the computer's own settings out. To move the
  pin, change the version and both sets of hashes in `opencode_release.ts` (the archive's, and that of the `opencode` in
  it), then from `fleetd/` run
  `OPENCODE_TEST_BIN=/absolute/path/to/opencode bun test test/node/{opencode_live,sessions_opencode}.test.ts`: they run
  the real one, without a key, against a stand-in endpoint of each kind. The hostile repo in `opencode_live` proves the
  fence, `opencode-1.19.6.sql` that a conversation of the version before 2.x goes on, and a third test that fleetd's own
  small plugin (`FOREGROUND` in the spec) keeps commands in the foreground; CI's `fleetd build` runs those three on the
  pin, fetched by its sums, and the rest are yours to run. The fence is `OPENCODE_DISABLE_PROJECT_CONFIG`, a home of its
  own that holds only fleetd's settings, and permissions that deny every tool not named: when the hostile repo's test
  fails, a new release looks for settings another way (its `config/discovery.ts`). Two more things to compare by hand in
  a new release: how it asks for a summary (`SUMMARIZE` and `HEADING` in the relay) and its tables (`opencode_db.ts`,
  which makes a conversation's copy). A conversation it can't open goes on in a new one with the messages so far, and the
  chat says so. Without `OPENCODE_TEST_BIN`, `sessions_opencode` runs on `fake-opencode.ts`; keep its frames as the real
  one sends them.
  A turn on an endpoint costs what its answers say it billed (`usage.cost`), but only from a host whose own docs say that
  is in US dollars (`DOLLARS` in `shared/connections.ts`), else its list's price. A call that told neither leaves the turn
  without a cost, which no reader makes up from the tokens it did tell, and an explicit 0 is a known cost.
- `engine/`: the service on Postgres that holds many teams' work, moving here area by area. The self-hosted hub doesn't
  use it yet. It has its own license (FSL-1.1-MIT, `engine/LICENSE`; everything else here is MIT), its own README, which
  says how to run its checks, and its tests run in CI's `fleetd tests` jobs, which the `fleetd` check waits for. `scripts/check.sh`
  runs its type checks after a change there, not its tests, so run those near the change by hand.
  Issues about it are welcome, but pull requests to it from outside aren't taken yet.
- `app/desktop/src/shared/contracts/`: the wire contract, everything that crosses a wire between fleetd's parts and the
  apps: the TypeScript types (`contracts.ts`), which the hub, the node and both apps import, and the JSON Schemas
  (`schema/`), which the hub decodes calls with and the app's fixtures are checked against. Both are kept by hand: a
  change edits both, and `fleetd/test/contracts.test.ts` fails while they disagree. A definition more than one schema
  file uses is kept once, in `schema/defs.json`, and the files `$ref` it there (`"defs.json#/$defs/<Name>"`); a reader
  joins the two with `schema/defs.ts` (the hub, with `fleetd/src/shared/contract_schema.ts`), and the hub serves the
  joined, self-contained schema. An enum a newer hub may extend is
  `"x-open": true` in its schema and `Known<Name> | (string & {})` in TypeScript, so an app also admits values it
  doesn't know yet.
- `app/desktop`: the desktop app, Electron + React (see below). Its own pnpm workspace.
- `app/mobile`: the phone app (Expo); its README says how to try it on the agents' Mac's simulator, and
  `scripts/phone-lab.sh up` gives it a seeded throwaway hub to pair with.
- `tests/lab`: the factory lab (`factory/`, offline, in CI), and the tools that record claude's fixtures, the site's
  captures and the demo. `tests/compare` checks the wire contract and isolation between teams.
- `site/` and `.github/release/`: the `fleetd.sh` installer and site, and the release pipeline. `docs/site/` is
  the docs' Starlight site, built into `site/docs/` by the Cloudflare site workflow; `fleetd/scripts/docs.ts` writes its generated
  pages.

## The desktop app

`app/desktop` needs Node 24 and pnpm (the version in its `package.json`). In that directory: `pnpm install`, then
`pnpm dev` (hot reload), `pnpm build` and `pnpm start` (the built app), and `pnpm typecheck`, `pnpm lint` and
`pnpm test`, which CI's `desktop` job runs. Electron downloads its binary on first launch.

`FLEETD_HUB_URL` + `FLEETD_AGENT_KEY` connect for one run without saving anything; `FLEETD_HOME` moves every file the
app keeps (the saved key, the migration marker) and keeps it off the OS keychain; `FLEETD_FIXTURE=<name>` replaces the
hub with `fixtures/<name>.json` (or an absolute path; `FLEETD_FIXTURE_DIR` moves the directory) and shows a
"Sample data" banner; a release build ignores it.

`pnpm build` makes the release build, which refuses to start with `--remote-debugging-*` or `--inspect*`.
`pnpm build:test` (and `pnpm qa:build`) set `MAIN_VITE_FLEETD_TEST_BUILD=1`, which is inlined at build time, for
DevTools-driven tests; never ship one. `pnpm debug-guard-check` checks both.

- `src/main`: the Electron main process. It holds the one hub connection and the saved key; the renderer has no
  network (its CSP has `connect-src 'none'`).
- `src/preload`: `window.fleetd`, the only bridge. `src/preload/api.d.ts` is its type.
- `src/shared`: the IPC channels (`channels.ts`) and the schema main checks every renderer request against
  (`ipc.ts`). A new channel goes in both, then in `src/main/ipc.ts` and the preload.
- `src/renderer`: the React app.
- Releases: `electron-builder.yml` packs the built app (a universal, Developer ID-signed `fleetd.app`, an AppImage and
  a deb) in `build-release.yml`'s `desktop-*` jobs. The app updates itself from `latest-mac.yml` / `latest-linux.yml`
  on the release (`src/main/updater.ts`), and `fleetd update` reads the same feed.

## Checks

Before every push, run `scripts/check.sh`; its header says what each check runs, and `ci.yml`'s comments say what
CI runs. Run it after your last commit: it checks the worktree against `origin/main` as it fetches it then,
so a migration main gained since, a stale generated file, a fixture with no answer for a screen's new call, or the
host name in a new file fails there instead of in CI.

A fleetd writer can't push a tree it hasn't passed on (`.fleetd/pre-push.json`): a pass records the tree it checked,
so commit exactly that. Its last line says how it went: `check.sh: pushable <tree>`, or `check.sh: failed <checks>`.
Too long for one command: start `scripts/check.sh --background`, then wait with Claude's Monitor tool running
`scripts/check.sh --wait`, which prints that last line once the run ends (never a sleep loop). The tree passes once
every check its changes touch has passed on it, in one run or several, so after a fix run `scripts/check.sh` again.
It runs what the change most likely broke (`fleetd/scripts/check_scope.ts` picks the parts, and fleetd's tests nearest
the change), so it takes minutes on a small computer too: a type error, a stale generated file, a migration or a test
next to the change fails there. On a slow computer it runs fewer tests at once, and a test file that failed only on
bun's time limit runs again by itself before it counts. CI's required checks run every test, the whole lint and every screen on each pull
request before it merges; `scripts/check.sh <check>` runs one part in full, 10 minutes and more on 4 CPUs, which is
rarely worth the wait. A check's pass still holds after a clean merge of a newer main
whose new commits touch none of the change's files; otherwise only what the pass hasn't seen runs again, so a desktop
fix on a branch whose fleetd check passed doesn't run it again.

In CI a test file of `fleetd/` or `engine/` runs only when something it read has changed since it last passed
(`fleetd/scripts/reuse/`). Each runs under a trace that sees every file it and the programs it starts open, look for or
list; the result is kept with all of those, Bun's version, the runner's image and the job's own lines in `ci.yml`. The
`Scope` job says how many run. What this asks of a test:

- It reaches no other computer: CI runs it on a network that leads nowhere.
- What it gets of the environment is named in `suites.ts`, and one that starts `sudo` is too.
- Reading `.git`, or running git in this repository, makes the whole tree its input, so it runs on every change. Make a
  repository under `$TMPDIR` instead.
- A folder the run listed or searched counts with all its names and what each one is: a folder, a file, a program, or a
  link and where it leads. Bun finds a module by its name in such a list, and nothing shows which name it would take
  instead, so no rule here guesses it: when any name comes, goes or changes its kind, the test runs again. If such a folder
  holds a file that git doesn't have and the run didn't make, nothing is kept.
- What many tests import has a folder of its own, as `fleetd/fakes/`: beside the tests, each new test file would run them all.

A failure is kept too: a file that both passed and failed on the same inputs runs every time until one of them changes.

While GitHub brings in a new version of the runner's image, its computers have either. A test file's pass on the newer one
counts on the older one too, never the other way round, and a failure on either makes it run. The risk we take with this: a
test that passes with the newer image's programs and would fail with the older one's isn't seen by day, only in a nightly run
that gets the older image. Whole jobs (below), the speed budgets among them, take a pass from the same version alone.

Nor does a whole job (the build, the compiled program, the site, the desktop and phone apps' checks) start again on files it passed on:
its folders in `fleetd/scripts/reuse/jobs.ts`, every file outside them that their sources name by a relative path, all of `.github`,
Bun's version and the runner's image. That list alone says whether a job runs. A job that reads a file in another way needs its folder there. So main starts nothing on the tree its
pull request just passed on. A run started by hand and each night's (`fresh.yml`) take no kept result.

The repository variable `TEST_REUSE=off` turns all of it off at once.

## The site

`site/` is fleetd.sh and its docs: `site/README.md` says how to build, capture and check them.

## The merge train's checks

The train waits for the checks `main` requires and the jobs `.fleetd/train.json` lists; `ci.yml`'s and `mac.yml`'s
comments say which run where.

## Hub migrations

Each change to the hub's database is one new SQL file in `fleetd/src/hub/store/migrations/`, named for the
current UTC time: `YYYYMMDDHHMM_snake_case_name.sql` (`date -u +%Y%m%d%H%M`), opening with `--` comment lines on
what it does. `bun run gen` lists them in prefix order in `src/gen/migrations.ts`, and fails on two with one prefix. A hub records each one it ran by
name with its file's SHA-256 (`migrations_applied`) and runs every one it hasn't, so a file that sorts before one a hub
already ran still runs there; one that changed after it ran never runs again, and the hub warns at its start. Never
edit, rename or remove a file that is on main: CI checks that a PR only adds files, each sorting after every one on
main, so every hub runs them in the order a fresh one does; `scripts/check.sh` runs the same check on your worktree merged
onto a fresh `origin/main`. After a rebase onto a newer migration, rename yours to a later time (the merge train does it
for you).

## The package

Another Bun and TypeScript repository, such as the private one for fleetd hosted, can import parts of this one at a
commit it pins. The repo's root `package.json` is that package, and its `exports` is the whole list: each entry is a
TypeScript source Bun runs as it is, so nothing is published or built, and a file `exports` doesn't name can't be
imported.

| Entry | What |
|---|---|
| `fleetd/shared/model_chips` | The composer model catalogue, validation, lead instructions and exact matching of agents and reviewers against message chips. |
| `fleetd/shared/jobs` | Model-free jobs: `JobInput`, `JobRecord`, `JobResult`, `validateJob` and `JOB_RUNNER`. Run the latter as root on a fresh Linux guest (`python3 -I runner.py`); stdin is the validated job with `secretBase64` instead of `sealedSecret` or `secretName`, and `setupSecretBase64` instead of `sealedSetupSecret` or `setupSecretName`. With `--spool <input.json` in a root-owned 0700 directory it unlinks the input, updates `heartbeat` and atomically replaces `ack` (pass the parsed object to `decodeJobAck`). Only trust this file or the runner's result, never command output. Process closure and each spool acknowledgment have separate 250 ms limits. For `runtime: "podman"` use `hostedDockerfile(fleetd, "podman")`, `hostedCheck("podman")` and a delegated cgroup v2 scope with the job's CPU quota (100 ms period), memory in GiB and 2048 tasks. Stdout is one result; release the guest on exit, cancel or deadline without waiting for acknowledgments. |
| `fleetd/contracts`, `fleetd/contracts/schema/<Name>.json`, `fleetd/contracts/schema/defs` | the wire contract: `contracts.ts` and its JSON Schemas, with `selfContained`, which joins a schema file to the definitions the files share (`defs.json`) |
| `fleetd/apps/pairing`, `fleetd/apps/pair_link` | the apps' own reading of a pairing or invite code (`normalizeCode`, `hubOrigin`: `app/desktop/src/shared/pairing.ts`) and of a `fleetd://pair` link (`parsePairLink`, `pastedPair`: `app/mobile/src/hub/pairLink.ts`) |
| `fleetd/apps/accounts` | the apps' own reading of fleetd cloud's accounts answers (`app/desktop/src/shared/accounts.ts`): the sign-in's (`readSignIn`: teams, and invitations apart) and the accept's (`readAccepted`), whether the person made a team (`madeTeam`), and which team addresses they connect to (`teamOrigin`, `cloudDomain`, `inCloud`) |
| `fleetd/apps/analytics` | `allowedEvent` checks the cloud and app events and their fields before sending them to PostHog. |
| `fleetd/apps/billing` | the apps' own reading of a cloud team's billing (`app/desktop/src/shared/billing.ts`): `GET /billing/v1`'s answer (`BillingState`, `readBilling`), checkout's and the portal's page (`readPage`), the cap, a limit and the warnings (`readCap`, `readLimit`, `readWarningsOn`), and the page's words in each state (`topLine`, `money`, `hours`), so the cloud tests its answers through them |
| `fleetd/apps/artifact_page` | an HTML report's page as its frame gets it (`app/desktop/src/shared/artifactPage.ts`): the CSP it is served with (`ARTIFACT_CSP`), its fence (`first`) and the page with the fence put first (`framedPage`) |
| `fleetd/apps/report_blocks` | a Markdown report's ```chart, ```stats, ```heatmap, ```diagram and ```checks blocks (`app/desktop/src/shared/reportBlocks`): each kind's spec and its check (`parseReportBlock`), a report's blocks (`reportFences`) and the warnings `artifact_publish` returns for the bad ones (`reportBlockWarnings`) |
| `fleetd/apps/chat_unseen`, `fleetd/apps/chat_unseen_cases` | the number on the app's icon (`app/desktop/src/shared/chatUnseen.ts`): whether a chat adds one to it (`countsOnIcon`), and whether a message is the person's own, which moves their read mark (`wroteHere`); and chats with whether each counts, for the tests of every place that counts them (`app/desktop/src/shared/chatUnseenCases.ts`) |
| `fleetd/apps/push` | the phone's own reading of a notification (`app/mobile/src/pushPayload.ts`): a sealed payload opened with a given `open` (`openPayload`; `fleetd/shared/sealed_box_core`'s `openSealed` opens it outside the phone), what shows for it (`shownOf`: title, channel, buttons) and where tapping it goes (`routeOf`), the `devices` route among them |
| `fleetd/shared/<module>` | `src/shared`'s pure modules: the node link's frames (`node_link`) and tags (`wire_tags`), `ToolError` (`errors`), the Settings group fleetd's lines name (`settings_path`: fleetd cloud calls `setSettingsFlavour("team")` as it starts), the rest |
| `fleetd/tools` | the MCP tools (`src/pkg/tools.ts`): `TOOL_LIST`, each with its description, role and schemas in tools/list's order, `SCHEMAS` (McpTools.json, parsed), `decodeInput` and `AUDITED_TOOLS` (the calls the audit log records) |
| `fleetd/update/signed` | a release's signed files (`src/update/signed.ts`): `verifySigned` gives the JSON of a `release.signed` or `rollout.signed` once a certificate of `RELEASE_CERTS` signed it, the list built into the programs (`release-certs.pem`), so a server reads a rollout as `fleetd update` does |
| `fleetd/engine/<path>` | the engine's files, each at its own path under `engine/`, extension included (`fleetd/engine/src/db.ts`). They use a database and the network, so the rule that an exported module is pure doesn't hold there. Under FSL-1.1-MIT, not MIT |
| `fleetd/shared/managed/<module>` | the messages for running a coding program's commands somewhere other than the program, each with the check of what comes in: one numbered operation (`operation`), the files both sides keep in step (`files`), what the program's driver says (`driver`), what a server is asked and reports (`server`), and how they travel, with every size and the protocol's number (`wire`) |
| `fleetd/fakes/app`, `fleetd/fakes/node` | the stand-in app and node the hub's tests drive (`fleetd/fakes`: not in `fleetd/test`, where each new test file would make every test that uses them run again) |
| `fleetd/fakes/managed` | both ends of `fleetd/shared/managed` in memory, on a link that can drop, repeat, delay or cut any message (`test/fake-managed.ts`) |
| `fleetd/gen/migrations` | the hub's migrations in order, each with its SQL |
| `fleetd/hub/<area>/<module>` | the hub's pure modules, each at its own path under `src/hub` |
| `fleetd/node/<area>/<module>` | a node module the service shares, pure as the hub's are: the agents' Mac's sealed steps (`mac_tool/protocol`: `sealStep`, `openAnswer`, `Step`, `Done`) and its line's pace (`mac_tool/queue`: `ASK_EVERY`), which fleetd cloud uses to start a person's iPhone simulator |
| `fleetd/box/mux`, `fleetd/box/host_link`, `fleetd/box/box` | box side: the link to a box's guest (`Mux`, its frames, `GUEST_PROTOCOL`: `src/node/sandbox/mux.ts`), the lines to its session host (`HostLink.open`, `nextWithSeq`, `PROTOCOL`, `RunnerEvent`, `SessionCommand`: `src/node/runner/host_link.ts`) and a whole box over that link (`Box`: `src/node/sandbox/box.ts`, with its node.sock and build-slot connections answered by the `lead` and `slots` it's given) |
| `Box.relay` with `admit` | For one request per connection. Return a callback to dial: it runs when both ends close (including the guest's end over the link), or on a broken connection. Return `false` during handoff to leave a new channel waiting, without dialing or answering, until the link drops and the guest can retry on its next link. |
| `fleetd/box/providers` | box side: the hosted providers' clients (`provider`, `ProviderError`, `GUEST_PORT`, `SECRET_HEADER`: `src/sandbox/providers`) and the template's recipe (`hostedDockerfile`, `templateName`, `CLAUDE_TESTED`) |
| `fleetd/box/bootstrap`, `fleetd/box/files` | box side: fleetd handed to a fresh box (`bootArgv`, `firstWord`, `deliver`, and `Delivered`, the way it got there), or started by the box's image (`guestService`, `GUEST_SERVICE`, `secretFile`, `greeting`, the guest's protocol and build, and `stageArgv`, a build staged for its next boot: `src/node/sandbox/remote/bootstrap.ts`) and what runs in a box for its files (`BoxFs`, `sh`, `prepare`, `unpack`, and `snapshotScript` to stage a worktree on a private index: `src/node/sandbox/remote/box_files.ts`) |
| `fleetd/box/lead`, `fleetd/box/mask`, `fleetd/box/claude`, `fleetd/box/antigravity`, `fleetd/box/codex`, `fleetd/box/grok`, `fleetd/box/opencode`, `fleetd/box/session_state`, `fleetd/box/agent_tools` | box side: a box's node.sock calls answered (`leadChannel`, `answerLine`, `LeadRelay`, `LeadSocketHooks`: `src/node/lead/channel.ts`) with its session's secrets masked (`Masker`: `src/node/mask.ts`), its claude's launch (`SessionSpec`, `args`, `spawnEnv`, the role's tools: `src/node/runner/claude_spec.ts`), its agy's (`agyModel`, `authOf`, `args`, `spawnEnv`, `compactEnv`, `spec`, `ACP_ENV`, `loginArgv`, `loginEnv`: `src/node/runner/antigravity_spec.ts`), its Codex launch (`codexModel`, `authOf`, `args`, `spawnEnv`, `spec`, `SPEC_ENV`, `classify`, and `withoutBrokenMedia`, for a request after its masking: `src/node/runner/codex_spec.ts`), its OpenCode (`RELEASE` to install, `args`, `spawnEnv`, `spec`, `TRANSCRIPT_PATHS`, `MEMORY`: `src/node/runner/opencode_spec.ts`) and how its session's runs settle (`settle`, `closeOut`, `runEnd`, `bounded`: `src/node/sessions/state.ts`), and fleetd's own tools as its agent-mcp lists them, with the marks a claude's start keeps of them and whether one it has changed since (`BUILT_IN`, `toolList`, `toolMarks`, `toolsChanged`: `src/cli/agent_mcp/tools.ts`) |
| `fleetd/box/mac` | box side: where a session's `mac` and its forwarding `agent-device` go and what each says (`binDir`, `forwarderDir`, `shim`, `forwarder`, `launchEnv`: `src/node/mac_tool/paths.ts`), so a hosted box's session gets them first on its PATH, as the node's do; in the box, `fleetd mac` runs the node's half itself when its session names `FLEETD_MAC_HOME` (`src/cli/mac_tool.ts`), sending only `mac_where` and `mac_send` up node.sock |
| `fleetd/box/hook_scripts`, `fleetd/box/setup_words` | box side: a writer's git hooks as the files to write (`trailerFiles`, `gateFiles`, the scripts and names: `src/node/worktree/hook_scripts.ts`, which the node's `hooks.ts` writes) and the words an agent hears about its worktree's setup (`note`, `how`, `timeoutOf`, `SETUP_TIMEOUT_SEC`: `src/node/worktree/setup_words.ts`) |
| `fleetd/box/onepassword`, `fleetd/box/onepassword_fields`, `fleetd/box/kept`, `fleetd/box/tailnet_fetch` | box side: the 1Password SDK helper run in a box as the node runs it on its machine: its script (`HELPER`, `src/node/actions/onepassword_helper.mjs`), the SDK it installs beside it (`SDK_PACKAGE`, `SDK_VERSION`), its lines (`tokenLine`, `requestLine`, `answerOf`, `HelperRequest`, `HelperAnswer`, `OnePasswordError`) and its questions over a given `exchange` (`HelperAsks`: `src/node/actions/onepassword_helper.ts`); an item it read as the vault's fields before they are sealed to the hub (`importKind`, `importedFields`, a card's `expiry`, `ReadItem`: `src/node/actions/onepassword_fields.ts`); and how long a box whose work didn't come back is kept and how often it is tried again (`KEPT_FOR_MS`, `KEPT_EVERY_MS`: `src/node/place/kept.ts`); and `fetch` over a given dial, as a box reaches the team's tailnet (`dialFetch`, `Fetcher`: `src/node/sandbox/tailnet_fetch.ts`) |
| `fleetd/box/mcp_probe` | box side: an MCP server's Test as the node runs it (`mcp_test`): `probe` starts or reaches a resolved server (`Resolved`) over stdio, streamable HTTP or SSE with the `fetch` and `spawn` it is given (`ProbeIo`, `Spawn`, `Child`), initializes it and lists its tools within `TIMEOUT_MS`, and answers the node's McpTestResult with the server's secrets masked (`src/node/actions/mcp_probe.ts`; the node's `spawn` is `mcp_spawn.ts`, and `fleetd mcp-probe` runs it in a box) |
| `fleetd/browser/broker`, `fleetd/browser/box_chrome`, `fleetd/browser/recording` | box side: an agent's browser in its box, driven from outside it (`BrowserBroker`: sessions, the vault and 1Password fills, cards, addresses, secure input, live view and takeover; its `BrokerHost` gives the hub calls, the recording store, the proxy's key and the box; `snapshot`, `adopt` and `letGo` hand a session to another holder). Chrome in the box, outliving a dropped connection for `GRACE_MS` (`boxChrome`, `reattachChrome`: `src/node/place/box_chrome.ts`), and the recording's seam and video stream (`RecordingStore`, `MkvVideo`, `report`) |
| `fleetd/browser/agent_browser_policy`, `fleetd/browser/agent_browser` | box side: agent-browser's pin and policy (`VERSION`, `policy`, `sessionEnv`) and its skill as a Claude Code plugin (`pluginFiles`: `src/node/browser/agent_browser_plugin.ts`) |
| `fleetd/desktop/desktops` | box side: an agent's Linux desktop in its box, driven from outside it (`DesktopSessions`: the session calls, the `desktop` actions, live view and takeover, recording; its `DesktopHost` gives the hub calls, the secrets, the box and the recording store; `snapshot`, `adopt` and `letGo` hand a session to another holder, a person's takeover with it). Xvfb, openbox and socat in the box, outliving a dropped connection (`BoxDisplay`: `src/node/place/box_screens.ts`); its picture read and encoded in the box by the box's own fleetd, `fleetd box-frames` (`BoxDisplay.picture`: `src/node/desktop/box_frames.ts`), so only frames cross, and an app's screen peer answered there (`DesktopSessions.rtc`) |
| `fleetd/device/devices`, `fleetd/device/box_emulator` | box side: an agent's Android screen in its box, driven from outside it (`AndroidSessions`: session_start and session_end, the agent's agent-device steps, live view and takeover, idle end; its `DeviceHost` gives the hub calls, the recording store and the box; `snapshot`, `adopt` and `letGo` hand a session to another holder). The emulator, adb, scrcpy's server, the ffmpeg that decodes it and agent-device all run in the box, fetched there by digest, and a part run by the box's Bun streams JPEGs out and takes input in, outliving a dropped connection for `GRACE_MS` (`bootIn`, `startPart`, `dialPart`, `toolsIn`, `boxAgentEnv`, `BOX_PLUGIN_DIR`: `src/node/place/box_emulator.ts`, its part `src/node/device/android_part.mjs`) |

An exported module is pure: neither it nor anything it imports, a type included, touches the database, the
filesystem, a process, the network, the machine's environment, the `Hub` or an npm package (the fakes open sockets,
nothing else). Pure isn't stateless: `Board` or `Breakers` keep state in the object, and a second server holds one per
process as the hub does. In `fleetd/`, `bun test/pkg/purity.ts` prints where every module of `src/hub`, `src/shared`
and `src/gen` stands: exported, pure and left out with why (`LEFT_OUT`), pure but for a type it imports, impure only
through an import.

A box-side module (`fleetd/box/…`, `fleetd/browser/…`, `fleetd/desktop/…`, `fleetd/device/…`) is the second kind: box side, sockets and fetch only, no fs,
process or env. It
drives a sandbox box, and a service with no node (fleetd hosted) runs it just as the node does, so the code is shared,
never forked. It may open sockets and WebSockets and call `fetch`, and otherwise holds to the same rule: no
filesystem, process, environment, database or `Hub`. So what it needs of the node (the answer to a node.sock call, a
build slot) comes in as an option, and the node passes its own.

- **Peer dependencies.** The browser's guard checks the agent's scripts with acorn, the one npm package an entry may
  import: the root `package.json` names it in `peerDependencies` (optional, so an install that doesn't take the
  browser fetches nothing), and an importer of `fleetd/browser/…` adds it at that version to its own dependencies.
- **Adding one.** One line in `exports`, the module at its own path. `test/pkg/purity.test.ts` fails while it or
  anything it imports isn't pure (a box-side one: does more than the network). Don't export a module by copying it: split what is pure into its own
  file, which the hub then imports too.
- **Changing one.** An exported module that needs the database or the `Hub` loses its line, and one that moves gets
  its new path; say so in the PR. The other repository meets either at its next bump, where its typecheck fails.
- **Pinning.** The other repository's `package.json` has `"fleetd": "github:unlaboredlabs/fleetd#<full commit sha>"`
  and its `bun.lock` records it; a bump changes the sha and runs `bun install`. Bun fetches the whole repo at that
  commit, about 190 MB in `node_modules`, most of it the site's media. Its tsconfig takes `fleetd/tsconfig.json`'s
  compiler options, since the package's sources are checked under the importer's, and it typechecks with tsc-rs, which
  types a `with { type: "text" }` import by itself. It reads `McpTools.json` and `LeadCall.json` as text too, as the
  package's modules do (a bundle keeps one loader per file), or takes `SCHEMAS` from `fleetd/tools`.

## Conventions

- TypeScript on Bun, checked with tsc-rs and then TypeScript's own tsc (`bun run typecheck`), which flags what tsc-rs lets through.
- fleetd never calls a model or usage API directly; Claude runs only through the `claude` CLI.
- Tests cover real logic and observable behaviour, not wiring, and don't sleep or poll.
- Conventional commit titles in plain language (`feat(hub): ...`, `fix(node): ...`), one branch per PR.
- No secrets in commits, logs or PR text.
