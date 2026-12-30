# The vault

## The master key

| Variable | Meaning |
| --- | --- |
| `MASTER_KEY_FILE` | The path of a file that holds the master key: 32 random bytes in base64, as `openssl rand -base64 32` writes them. Every instance is given the same one. The service never makes one: an instance refuses to start without it. |
| `MASTER_KEY_OLD_FILE` | Optional, only during a rotation: the file of the master key before. |

No value is ever printed or logged: an error names the variable only.

Each team has keys of its own, made the first time they are needed and kept in `vault_team_keys`, each wrapped by
the master key (AES-256-GCM, bound to the team, the key's purpose and its id): `vault` seals the team's vault items,
`seal` what other areas keep at rest for it, and `box` is the X25519 secret the apps seal values to (the hub's
`hubBoxKey`). The master key is in no table, no log and no error, and `src/vault/` is the only code that uses it or
any key it wraps: other areas call `seal`, `open`, `boxPublicKey`, `openBox` and `sealTo` of `src/vault/team_keys.ts`
inside the team's transaction and keep what they get in their own tables. Nothing is cached: a call unwraps the team's key
and drops it.

What a key or a kept secret is bound to, and what a master key's id is made with, starts with what the service seals
as: `fleetd` when self-hosted. A service that began with another text is handed it where it starts (`Fleet.sealedAs`
of src/config.ts, never the environment) and keeps it for good: nothing sealed under one text opens under another,
with the same master key or not.

A secret of the service itself, of no team, is wrapped by the master key itself through `sealOwn` and `openOwn` of the
same file, bound to what its caller names; the caller keeps the bytes and which master key wrapped them.

A team's deletion needs no more than its rows gone: `vault_team_keys` goes with the team (`dropTeamKeys` does the
same ahead of it), and without its keys nothing sealed for it opens again, in the tables or in a copy of them.

Rotating the master key wraps the teams' keys again and re-seals nothing: no vault item and nothing an area sealed
is read or written.

1. Write the new key to a file of its own (`openssl rand -base64 32`), point `MASTER_KEY_FILE` at it and
   `MASTER_KEY_OLD_FILE` at the one before, and restart the instances one after another.
2. An instance given both opens team keys under either. At its start and every ten minutes after, it wraps by the
   new key what is still under the one before and logs
   `vault: master key rotation: <n> team keys wrapped again by the new master key, <m> left under a key this instance wasn't given`.
   The service's own secrets are wrapped again in the same walk, and get a line of their own when there are any.
3. When an instance logs `0 … wrapped again, 0 left` (in the line of the service's own secrets too, where there is one)
   in a walk that began after the last instance restarted, remove `MASTER_KEY_OLD_FILE` and the old file, and restart
   once more.

An instance not restarted yet can't open a team key that is already wrapped again: until it restarts, a call on it
that needs one is refused with `failed` ("The vault key can't be used", to try again). To have no such call, restart
once beforehand with the two the other way round (`MASTER_KEY_OLD_FILE` the new key), so every instance opens both
before any wraps again.

An instance checks at start that it can open the kept keys: when teams have keys and none of them is under a master
key it was given, it doesn't start, and says so (`none of the kept team keys is under a master key this instance was
given …`). One key that is, is enough, so every step above starts as before. What doesn't start is an instance
given the wrong key file (a database restored beside another key, say), or one still given only the key before once
every key is wrapped again. The teams are read one after another up to the first key that fits, for ten seconds at
most: a walk not over by then is logged (`vault: at start, <n> of <m> teams' keys were read …`) and the instance
starts.

## Items

`vault_items` and `vault_audit` are the hub's tables with `team_id` and row security. An item's fields are one
envelope sealed under a data key of its own, which the team's `vault` key wraps; every write seals them again under
a fresh data key and a new version. The apps seal what they send to the team's `box` key (`vault_status` gives its
public half as `hubBoxKey`), and `vault_reveal` answers sealed to the one-time key the app sends, so no value
crosses or rests in the clear.

An item is in one of three places: the team vault (scope `hub`: logins, cards and
addresses, which everyone on the team lists and whose work fills them; their creator or an admin changes and
reveals them), a project's variables, or an order's variable. Nothing is a person's own and nothing is shared. An
app from before that still adds a personal or team-level item, or imports into one, is told to update, in the hub's
words (`vault_update_app`).

The upgrade to one team vault moved each team's rows as the hub's own migration moves a hub's, sealing nothing
again: a moved row keeps its envelope, and `sealed_scope` names the scope it was sealed under until its next write.

- A project's logins, cards and addresses joined the team vault; so did a person's own on a team of one, and on a
  larger team those shared with a project or that a project paid with.
- A person's own variable became a variable of each project it reached (on a team of one, every project not
  archived). The row moved to the first; the others are listed in `vault_settings` `team_vault_copies` and copied by
  the team's next sweep (`copyTeamVars` of `src/vault/loops.ts`), which also makes the copies an export from an
  older hub brings.
- Whatever else was a person's own is set aside (scope `person`): listed only to its owner, never filled or
  delivered, until they move it to the team vault, or a variable to a project (`vault_move`), or delete it.
- `vault_shares` is read and written by nothing.

The service holds a team's key, so its vault has no passphrase and no recovery code and is never locked:
`vault_status` answers `file` mode and open, and `vault_unlock`, which an app may still send, checks the person as
the hub does and answers the status. `vault_reveal` keeps the hub's checks on the person and their device. Every
use and every write leaves its `vault_audit` row in the same transaction, as on the hub.

## Fills in a browser session

`src/vault/fills.ts`, the hub's vault/calls.ts: the lead calls a node makes for a browser session it hosts, answered
through the leads area's dispatch (`LEAD_CALLS` of `src/vault/lead_calls.ts`).

- `vault_items`: the team vault's logins, cards and addresses (labels, sites, the fields a login has) and the
  variables in the session's environment by name, its project's and its order's. Never a value.
- `vault_fill`: who the fill is for comes from the browser session's row (its project, task, order and the person
  who started that order), never from the call, and only the machine hosting the session asks. The team vault alone
  fills: a person's set-aside item, another project's variable and another team's item are not found. A login fills
  only on its own sites, an address also at a checkout recorded in the session or on a site a team login is for,
  never over plain http; 30 fills an hour per item and project, 300 per host (the hub's `fill.ts`, imported). Every
  fill and every refusal leaves its audit row in the call's transaction, which commits before a refusal is answered;
  a session's third refusal in ten minutes puts one line in the project's chat. The value goes out sealed to the
  hosting machine's box key, nothing else.
- `vault_filled`: the node that filled reports how it went; the audit row is locked and settled once, so a report
  sent again, on either instance, answers the same and changes nothing.
- `vault_store` (`src/vault/agent_store.ts`, the hub's vault/agent_store.ts): a secret an agent holds, saved as its
  bot's variable. fleetd's tool server in the agent's session reads the agent's 0600 file and asks with no `sealed`:
  the answer is the team's `box` key, and nothing is stored. It then sends the value sealed to that key; it is opened
  here and saved through `saveItem` as a secret project variable, on behalf of the person who started the task's
  order (they or an admin reveal it; no agent does), audited with the task and its note. A name the bot has already
  is refused, never replaced. Answers the name, the fingerprint and the size, never the value.
- `sign_in_open` (`src/vault/sign_in.ts`, the hub's vault/sign_in.ts): a login page the vault can't fill. A team
  vault login on the site holding every asked field answers `vault`, and the node fills it with `vault_fill`; else, on
  a page of a service fleetd connects itself (Google while the workspace may connect it, Notion, Paper, Context.dev, treg), no form opens
  and the agent is told of the Connect card or the connection's tools (`connectInstead`); else a sign-in form opens in the chat, sealed to the team's `box` key. The person's box is opened at `secret_submit`,
  sealed again to the node hosting the page with only the page's fields, and, with "Save to Vault" ticked and a
  password or an authenticator secret given, kept as a team vault login for that site through `saveItem` (its audit
  row), so the next sign-in there fills with no form. The box may carry the login's authenticator (TOTP) secret: it
  never goes to the node; a code's form asked for and not typed is made from it (`signInFill`), and a secret alone is
  saved into the login that browser session signed in with there (`secretTarget`), never another account's on the
  same site. A login with a secret fills its codes at `vault_fill` with no ask, each use logged as any fill's.
  A 1Password pick goes through `vault_import` first. The sealed form names that team login by `onePasswordItemId`;
  the service checks its source, site and requested fields before opening it. Only the requested fields go to the
  node, and the request records the imported login without writing it a second time.
  The form's `secret_deliver` carries `hold: true`, so a node that took the fields but could not type them in (the
  page shows no field for them) answers `held` with why beside the fingerprint and keeps them sealed, where it
  refuses a hub that doesn't say so: the request is stored with `secureInput.signIn.held`, the person
  reads that nothing is left to do, and the agent is told to call request_sign_in again, which the node fills from
  what it holds with nobody asked. The person is never told to enter it again or to paste it in the chat.

## Variables on the nodes

The vault is where a variable lives; a node holds a copy. `src/vault/deliver.ts` works out what each project and
each open order of a machine should hold and sends what is missing or older, sealed to that machine's box key
(`secret_deliver`); `vault_deliveries` records the version each machine keeps, or why it didn't take it.

- A write that changes a variable queues a `vault.deliver` job for its machine in its own transaction. Any instance
  runs it: the node is asked over its link wherever that is held, and its `secret_result` comes back to the instance
  that asked. A full pass holds the machine's lease (`vault.deliver:<machine>` in `leases`); a linked launch takes
  its checkout's lease under the machine lease and releases the machine lease in the same transaction. Full passes
  defer to active checkout leases and retry in two seconds. A node gets ten seconds to answer; one that doesn't ends the pass, and what it
  missed is sent again by the next. No transaction is open while a pass waits for a node: it works out what to send,
  sealed, in one short transaction, asks the node with none open, and records each target's outcome (what the node
  kept or why not, the audit rows and events of what it sent) in a short one of its own, while the lease is still its
  own. A pass whose lease another took writes nothing more and queues a pass that starts from what is on record.
- `src/vault/carried.ts`: while an agent of a bot on the team's own computer runs on fleetd's computers (the hosted
  machine), what only that computer holds goes there too, sealed again by it (`bot_secrets_reseal`): a variable saved
  before the vault kept them (never moved into the vault) and a key typed in the app for one of its MCP servers.
  The service hands the sealed boxes on and keeps fingerprints only: a variable under `carried:<computer>/<bot>` in
  `vault_deliveries` (the vault's own pass leaves those alone), a key in its server's row. The pass after the bot's
  last agent there ends takes them back. Each carry leaves a `deliver` audit row of its names.
- `vault.sweep`, the hub's `vault` loop: every five minutes per team, a chain of jobs under a lease. It empties a
  30-day trash, drops audit rows past a year and a closed order's variables (but the bot's answer to a key, the value
  a person entered for it last: kept and delivered nowhere, for the bot's next order; it can't be changed there, and
  deleted it stays in the trash its 30 days, restored only while it is still that answer), makes the upgrade's
  copies still to make, and queues a pass for every machine. The first audit row starts the chain; it ends when the team's
  vault is empty.
- `vault.follow`: a machine that comes online (`machine.online`) gets a pass. A cursor per team (`vault_follow`)
  over the team's events, so each is acted on once, by whichever instance.
- `src/vault/launch.ts`: `beforeLaunch` brings a linked session's checkout and order up to date before it starts, so
  a slow delivery to another checkout can't hold up its variables. Hosted launches and background passes still cover
  the whole machine. A linked launch waits for a conflicting pass, requeuing the task if still busy after twenty
  seconds. `injected` leaves the audit row naming the variables the session
  starts with, once for a session however often its launch is asked. The tasks area's executor calls both at each
  launch, a task's and a lead's (`found` of `src/tasks/executor/sessions.ts`), with no transaction held: the pass opens
  its own short ones, and `injected` is written in one of its own.

A project's file is written by its node's own `project_env` call and an order's forgotten variable by
`order_env_drop`: session calls over the machine's link (`src/vault/node.ts`), as the hub's executor sends them.

Left out of the hub's `vault` loop, for good: its move from before the vault
(`adopt`, `migratePlain` and `migrateCards` of its vault/migrate.ts), where a linking node hands over the variables
it held in its own files. A hosted team starts on the vault, and a team that moves in brings its items in the
export. A machine that joins by a join line, with no team import, brings none: its old variables stay in its own
files until they are saved again in the vault.

## Variables shared with other bots

`src/vault/share.ts`, the hub's vault/share.ts. A bot's own variable has a "Used by": itself alone (no `usedBy` in
its metadata), all bots of the team (`"all"`), or the bots it names (their `{ machineId, projectId }`). An order's
variable and a sink's are never shared. Its rules are the hub's, imported from `fleetd/hub/vault/share`.

- Precedence: an order's variable, then the bot's own, then its repo holders', then those shared with it, then those
  shared with its repo holders (a bot's other repo gets what is shared with the bot); of two shared under one name, the oldest (`createdMs`, then its id). A bot's `vault_list` lists the variables shared with
  it, and marks one another wins the name of with `shadowedBy`.
- A change is the item's metadata alone (`updateMeta`): nothing is opened or sealed again and the version stays. The
  pass of every machine before and after is queued (every machine for all bots), and it sends the variable to a bot
  it newly reaches and takes it back from one it no longer does: the pass reads, per machine, the variables shared
  with a bot on it as well as its own, so its cost grows with the team's own variables, not with the number of teams.
- A person sets it with `vault_save`'s `usedBy` (who may change the variable may); a lead with its `vault_share`
  call, only on its own bot's variable and only to bots of its team. Each change leaves a `share` and/or `unshare`
  audit row naming the bots (`to`). A lead's change also posts one line in its chat and one in each bot it names,
  kept in `project_setup_changes` (kind `vault_shared`) for a person's Undo, which puts back who used it before and
  marks every line of the change undone; each named bot's lead hears it quietly.
- A lead's `request_secret` with an `envName` another bot of the team already has, not shared with it, posts no card:
  it answers those bots and the hub's hint to ask their lead to share it, unless it asks again with `anyway`.
- A lead's `request_secret` to an `order:` sink for a key its bot was given before posts no card either: the value
  the vault keeps of that answer (its order's variable, the order open or closed since, or its env: or file: sink's
  item) becomes the new order's variable too, under the name the call gives, and the order gets a stored request of
  its own, answered by nobody. It comes before the hint above. Never another bot's answer; a value the person changed
  or deleted since is asked for again, `anyway` asks for a new one, and a name the order has another value under is
  refused. An env: or file: sink still asks.

## Variables kept for the orders that name them

A bot's own secret variable reaches every agent of the bot (no `orders` in its metadata, as every variable was
before), or only the agents of the orders that name it (`orders`, the ids of the open orders that do; `[]` when none
does). The rule is the hub's, imported from `fleetd/hub/vault/share` (`forEveryAgent`, `namedFor`, `namedOnly`), and
`src/vault/deliver.ts` follows it wherever it works out a set: a project's file holds what every agent gets, an open
order's file also holds the ones it names, for a linked machine and for a bot's agents on fleetd's computers alike.

- A person picks it with `vault_save`'s `reach` (`"all"` or `"orders"`), with a change or alone. A lead narrows and
  never widens (`vault_share`): `ordersOnly` keeps its own bot's variable for named orders, `workstreamId` names a
  variable that reaches its bot for one of its open orders. A change is the item's metadata alone, one audit row
  (`kept_for_orders`, `for_every_agent`, `named_for_order`) and, for a lead's, one line in its chat; the pass takes
  the variable out of the bot's file and puts it in the named order's.
- A closed order's copy goes from its node as any order's variable does, and the sweep takes the closed order out of
  `orders`: opened again, it is named again or it doesn't have it.
- An agent that lacks one is told its name (`vault_items`' `orderOnly` and `next`, `vault_fill`, `job_run`), to pass on
  to its lead. A lead's `request_secret` to an `order:` sink for such a variable names it for that order and asks
  nobody, unless it asks again with `anyway`.
- An approved command (`gated_run`) reads one by name, entry key `vault.env` with the variable in `envName`
  (`src/vault/approved.ts`). On a linked machine the value goes in the frame of that one run, sealed to the machine's
  key for the request, its command and its folder (`fleetd/shared/gated_secret`), once a person approved it; a node
  without `gated_sealed` gets a refusal that says to update it. On fleetd's computers the service reads it as it
  starts the command, for an entry the approved request itself holds. Never in the request, its outcome, a job or a
  log; each use is one `deliver` audit row (`via` "gated_run").

## A project's card

`src/vault/cards.ts`, for the projects area's purchases (`src/projects/purchases.ts`): the card a project pays with
is shown by its label and last four digits, a person picks only a live card of the team vault, and a claimed
purchase gets the card's fields sealed to the box key of the node hosting the checkout, once, with a `purchase` audit
row that the node's report of the fill closes (`ok` or `failed`). No card's number or security code is kept outside
its sealed item, logged or answered.

## Claude accounts

Which Claude account an agent runs on is the hub's rule (`Setup.runsOn`, imported): a person's own plan first, then
the team's API key when members may use it, from the team's API configuration, each person's subscription and the
team-wide switch in `claude_accounts` and `claude_settings`. A Runs on choice an older app sends (`claude_choice_set`)
is accepted and read by nothing. A key or token never rests here in the clear: the app seals it to each machine's own box key, the
tool relays each box to its node (`claude_account_secret`, a session call over the machine's link) and keeps the
fingerprint the node answers. A tool that asks a node holds no transaction while it waits.

- Claude, ChatGPT, Google and Grok each keep one row per sign-in. Existing rows keep the person's id. A new sign-in on
  a computer supporting `claude_account_slots` gets the person's id followed by a dot and 32 lowercase hex digits.
  `model_signin_on` remembers the slot through the code step. Settings lists the oldest first. Removal names the
  exact slot, or the first when an older client gives none.
- **Where a sign-in is made**: on fleetd's computers, or for Claude and ChatGPT on a computer of the team's the person
  named. A team that has only computers of its own answers `machineSignins` (`src/plugs/own.ts`, filled by a
  self-hosted start): the one named, else one that already holds the person's
  sign-in, else the first online that can. The machine keeps it; the service keeps no copy of a Google, ChatGPT or
  Grok one, only which machines hold it and its fingerprint. From there `secret_spread.ts` brings it to the others,
  sealed by one that has it to the box key of the one that lacks it, as either links. A ChatGPT or Grok renewal works
  once, so every 5 minutes the service picks one machine per sign-in that is due, writes the pick into the row
  (`renewal`) before it asks, and asks no other until that machine has said what became of it.
- Usage and thread keys include the slot, prefixed with `openai:` or `google:` for those providers. `Setup.runsOn`
  keeps a usable current plan; otherwise it picks the person's available plan with the most room on the target
  computer. `account_room.ts` combines the latest readings of each window with capacity pauses across computers.
  A short throttle alone doesn't move work. With multiple plans the node never falls straight back to the key:
  the next turn first tries another plan, then the permitted workspace key. With neither, it waits for a reset.
- The hosted runner gets each account again every time it links (`src/vault/claude_runner.ts`, the hub's
  `claude_accounts/runner.ts`): its home and box key are new after another instance takes it over, and a team may have
  no other machine to seal it again. So the service keeps one copy of each account in `claude_account_copies`, which
  a node holding it seals to the team's box key (`claude_account_reseal`) at the first save or link that finds it
  missing, kept under the team's `seal` key with its fingerprint. At the runner's link the copy is sealed to the box
  key of that link and relayed with the endpoint; it goes with its account.

- A launch asks `src/vault/claude_accounts.ts` in its own transaction: a task's (`forTask`, the `claudeAccount` seam
  of `src/tasks/launch.ts`) and a lead's (`forLead`, `src/leads/start.ts`) get the account to send, none for the
  machine's own login, or the hub's refusal, which ends the start with the hub's sentence.
- The account a session was launched on is kept in `thread_accounts`, which the usage pauses read
  (`setThreadAccount`, `threadAccount`): the tasks executor's launch, which a task's and a lead's both go through,
  writes it before the node is asked. A linked task reserves that account (an empty key for the computer's own
  login). Retrying the same session cannot replace the reservation, since the node may already have launched it.
- A launch on a person's plan says `keyFallback` to a machine that can go on on the team's key when the plan hits
  its usage limit (`CAP_KEY_FALLBACK`), when the key is theirs to use and held there (`keyFallback` of
  `src/vault/model_accounts.ts`, any provider). The executor records a session that moved once
  (`src/vault/key_fallback.ts`): its `thread_accounts` row moves to the key, so a later limit pauses the key, and a
  `usage.key_fallback` event gives Usage its line.
- Writers, reviewers and order wakes use the order's starter. A lead reply uses the message's author. A turn that has
  neither uses the team key, then the owner's account. If a person's work can't run, it waits without using a teammate's
  account. The queue changes accounts only between turns, never inside a running turn.
- `taskAccountKey` and `leadAccountKey` name the account a usage pause holds at a start. A task's start asks its
  own (the `claudeAccountKey` seam of `src/tasks/launch.ts`), a lead's its own (`usageGate` of `src/leads/ports.ts`).
- A person removed from the team loses their subscription and choice in the removal's transaction (people's
  `FORGETS`), and a `vault.claude_forget` job has each node that held the token drop it, with no transaction held
  while a node answers (`outsideJob`).

## 1Password tokens

A person's 1Password service account token is theirs alone and is a source to import from, not where items live.
Like a Claude key it never rests here: the app seals it to each machine's box key, `onepassword_set` relays each
box to its node (`onepassword_token`) and `onepassword_tokens` keeps the fingerprint and the machines that hold it.
`onepassword_test` and `onepassword_cards` are answered by a machine holding it, with no transaction held while it
works.

- A task's launch names the person whose token its session falls back on, when the machine holds it (`forTask` of
  `src/vault/onepassword.ts`, through the `onepassword` seam of `src/tasks/launch.ts`): whoever started its order.
  One that can't be read launches without, as on the hub. A lead falls back on nobody's.
- A project pays only with a token of its own (`OP_SERVICE_ACCOUNT_TOKEN` among its variables).
- A person removed from the team loses the row in the removal's transaction, and a `vault.onepassword_forget` job
  has each node that held the token drop it, with no transaction held while a node answers.

## Imports from 1Password

`src/vault/import.ts`. A search (`vault_import_search`, a person's own or their lead's) is answered by a machine
holding the person's token: titles, kinds and sites by `op://` reference, never a value. On `vault_import` that
node reads the items and seals their fields to the team's box key, so no value crosses the service in the clear or
reaches an agent; each is stored under the team's key with its reference as its source, and one imported again is
the same item at a new version. A node is asked with no transaction held.

- What a person's searches found is kept in `vault_import_seen`, 500 a person, the oldest dropped first, and goes
  with their token: a lead's proposal names its items on whichever instance it is made.
- A lead's `vault_import_propose` puts an import card in the project's chat (`vault_imports`, the hub's table).
  The person's Import or Dismiss locks the proposal and looks at it again once the node has answered, so a card
  tapped on two devices at once stores its items once; the card in the chat says how it ended and the lead is
  woken.
- `LEAD_CALLS` of `src/vault/import.ts` are the lead's two calls, for the leads area's dispatch.

`src/vault/ports.ts` holds what the vault asks of the projects area, each one function: whether a project has a
1Password token of its own, and a machine's projects. The `project_env` and `order_env` rows are written by the projects area's own
functions.
