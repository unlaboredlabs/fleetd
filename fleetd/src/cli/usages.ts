// Every command's usage, in one module so `fleetd help` and `--help` load no command. test/cli/fixtures hold the whole
// texts; docs/site's CLI reference is generated from `fleetd help`.

export const UPDATE_USAGE = `  update [--check] [--speed fast|steady] [--now]
             install the newest fleetd this machine should have, then restart it: the workspace
             restarts at once, and fleetd's agents restart once each finishes the step it is on
             (10 min at most; --now doesn't wait). Agents carry on with their work by themselves.
             The app's Update button does this for the workspace and every machine; use this
             command on a machine without the app. --check only says whether an update is waiting.
             --speed fast (each new version as soon as it reaches this workspace) or steady (each
             version once it has been out 2 days); default: the workspace's Update speed, Fast.
`;

export const SETUP_USAGE = `  init [--yes] [--listen <host:port>] [--url <url>]
       [--git-identity "Name <email>"] [--no-service]
             set up fleetd step by step in a terminal: the workspace on this machine (its files in
             ~/.fleetd/hub, kept running by a systemd or launchd user service), the address it
             listens on (your Tailscale network when there is one), the claude and gh logins, the
             machines that run agents, a first bot and the desktop app, then the workspace's setup
             steps. Run it again to check and repair; it keeps what works. --yes takes every default.
             Without a terminal and without --yes it only sets up the workspace. --url is the
             address devices use to reach the workspace (default http://<listen>); --git-identity is
             the commit author on every machine (the GitHub noreply address for public repos);
             --no-service prepares everything but leaves starting the workspace to you
  init --join <workspace url> [--code <code>] [--machine-id <id>] [--git-identity "Name <email>"]
       [--rejoin] [--claude-config-dir <dir>] [--mac] [--no-service]
             connect this machine to that workspace so it can run agents, without the workspace
             needing SSH to it: run the command fleetd pair --worker prints on the workspace's
             machine. Its one-time code comes in FLEETD_JOIN_CODE, which other users on this
             machine can't read, or in --code. Run it again to repair what broke while keeping the
             connection; --rejoin connects again with a new code; --mac joins the agents' Mac, from
             Terminal logged in at its screen (no claude there); --no-service connects but leaves
             running fleetd to you, and prints how
  init --step <address|machines|claude|github|onepassword|people|mac>
             open one of the workspace's setup steps: why it matters, the values to paste and the
             pages to open, then test it or put it off for later. The app's Settings › Setup guide
             has the same steps
  doctor
             run every setup check on the workspace now: the setup steps first, then any other
             problem with how to fix it
  uninstall [--purge]
             stop and remove what fleetd runs on this machine: the workspace, the service that runs
             agents, the agents still running and what setup installed as root. Your data stays
             unless --purge
`;

export const PAIR_USAGE = `  pair [--name <device>] [--role <read|operate|admin>] [--no-qr]
             print a one-time code (good for 15 min) that connects the fleetd app to this workspace,
             and a QR code for the phone app to scan (--no-qr leaves it out); the desktop app on this
             machine connects by itself. The device gets --role on every machine (default admin,
             which can change the workspace's settings)
  pair --worker <machine-id> [--mac]
             print the one command that connects another machine to this workspace to run agents,
             with a one-time code (good for 15 min): for a machine the workspace can't reach over
             SSH. A new code replaces that machine's earlier one, so only the newest works. --mac:
             the command and its code join the agents' Mac
  pair --worker-codes
             list the join codes that still work, the agents' Mac's 6-digit setup code among
             them: each one's id, machine, when it was made and until when it works, never the
             code itself
  pair --worker-revoke <id>
             cancel the unused join code with that id (from --worker-codes): a machine that
             tries it is refused. Used and expired codes are removed a day later
`;

export const PEOPLE_USAGE = `  invite --name <name> [--role <member|admin|owner>]
  invite --person <personId>
             invite someone to this workspace: prints a link and a code (single use, good for 7
             days) that connect their app as a new person, a member unless --role; with --person,
             one more device for someone already here
  invite list
  invite revoke <inviteId>
             cancels an invite nobody has used yet; a person it added who never joined is removed
             with it
  people [--workspace <url> --key-file <path>]
             the workspace's people, with their role and devices
  people role <personId> <owner|admin|member> [--workspace <url> --key-file <path>]
  people remove <personId> [--workspace <url> --key-file <path>]
             signs out all their devices; to sign out one device: fleetd workspace key revoke
             <keyId>. The workspace always keeps an owner. After fleetd login, or on the
             workspace's machine, people needs no --workspace or --key-file
`;

export const AUDIT_USAGE = `  audit [--person <name|personId>] [--bot <name>] [--kind <kind|group>] [--since <7d|date>]
        [--until <date>] [--limit <n>] [--csv]
             the workspace's activity log, newest first: who did what, when, on which bot or item
             (people, invites, devices, bots' safety settings, the vault, approvals, merges, the
             workspace's settings and connections). It never shows secret values or chat messages.
             --kind takes a kind (vault.revealed) or a group (vault); --since and --until take 7d,
             24h, 30m, a date or a time. Shows the newest 50 unless --limit; --csv writes every
             matching row as CSV, the same file the app's Export writes. Rows are kept a year
`;

export const GITHUB_APP_USAGE = `  github-app
             the workspace's own GitHub App: where it is installed and how its last test went
  github-app create [--org <org>] [--name <name>] [--port <port>]
             connect GitHub in one trip: makes the workspace's App, installs it on the repos you
             pick and signs you in, opening the browser (or printing one link on this machine,
             127.0.0.1). The workspace keeps the App's keys, stored encrypted, and your account
             becomes the commit author unless you set one. From another computer, forward the
             port first: ssh -L <port>:127.0.0.1:<port> <this machine>
  github-app test
             check that the App can sign in to each place it is installed, and list the repos it
             reaches
  github-app remove
             forget the App; the workspace's gh goes back to this machine's own login
`;

export const PROJECT_USAGE = `  project add [<path|github-url>] [--title <t>] [--dest <dir>]
         [--use-existing] [--yes] [--workspace <url>]
             add a bot: a checkout or a plain folder, or a GitHub repo cloned into the workspace,
             showing progress; then its CI, merge rules and what its lead will need. With no
             argument, pick one. Bots aren't tied to a machine: fleetd runs each lead wherever
             there's room. Everyone in the workspace sees and uses it, like every bot
  project add --new <name> [--dest <dir>] [--no-git] [--workspace <url>]
             start a new, empty bot: fleetd makes its folder (~/fleetd/projects/<name> by default,
             or --dest; a folder that already holds files is refused). It is a git repo with an
             empty first commit, or a plain folder with --no-git (its files sync with the
             workspace after each turn); to add a GitHub repo, use project repo add
  project list [--archived] [--ids] [--workspace <url>]
             each bot by name (and its folder); --ids adds each bot's id
  project archive <bot> [--workspace <url>]
             put the bot away: its lead stops and doesn't start again; its chat, memory and folder
             stay
  project unarchive <bot> [--workspace <url>]
             bring it back: its lead starts with your next message
  project stop <bot> [--key-file <human key>] [--yes] [--workspace <url>]
             stop what its lead and its agents are doing, as you; the lead and its chat stay, and
             the chat says what stopped
  project remove <bot> [--yes] [--workspace <url>]
             stop its agents and delete the bot: its chat, memory, skills, approvals, orders,
             automations and sign-ins. Its files, branches and agents' working copies stay
  project repo list <bot> [--workspace <url>]
  project repo add <bot> <path|github-url> [--name <n>] [--dest <dir>]
         [--use-existing | --copy] [--workspace <url>]
             add a repo to the bot: a checkout or a GitHub repo cloned for the bot, showing
             progress. Another bot's folder is never taken: its repo is copied into a free folder
             next to it. For a copy already there that no bot uses, add --use-existing or --copy
  project repo remove <bot> <name> [--yes] [--workspace <url>]
             take the repo out of the bot and stop the agents working in it; its files stay
  project set <bot> --max-agents <n>|default [--pause-extras] [--workspace <url>]
  project set --fleet-cap <n> [--workspace <url>]
             the most agents the bot runs at once (its lead not counted), or the most agents the
             whole workspace runs at once (admin key); more wait in line and start as others
             finish. default: the machine's limit, within the workspace's. Lowering it stops
             nothing; --pause-extras has the newest agents over the new limit save their work and
             wait
  project set <bot> --merges you|fleetd [--key-file <human key>] [--workspace <url>]
             who merges its PRs: you (fleetd's merge train, which tests and merges approved PRs one
             batch at a time, reviews them and keeps them up to date, merges only those its merge
             rules allow, and the lead tells you when each other one is ready) or fleetd (the merge
             train merges each one once it is reviewed and its checks pass)
  project set <bot> --merge-mode test|verify [--key-file <human key>] [--workspace <url>]
             how the merge train merges its PRs: test (ready PRs merge in batches once their
             changes together pass CI) or verify (each PR merges once its own CI passes, up to 4 at
             a time, and when main breaks the train finds the PR that broke it and reverts it)
  project models [<bot>] [--leads auto|workspace|<model>]
         [--agents auto|workspace|<model>] [--reasoning <level>] [--key-file <human key>]
         [--workspace <url>]
             the models leads and agents run on (Settings › AI & models), the bot's own or the workspace's,
             and the models a pick may name. auto: leads run on the strongest connected model and
             each lead picks one for each agent; a model (its short name or id) pins it at
             --reasoning or the level it starts at (owner or admin for the workspace's). On a bot,
             workspace puts it back on the workspace's pick. Leads switch automatically, even
             mid-turn; agents from their next start
`;

export const WORKSPACE_USAGE = `  workspace start [--home <dir>] [--listen <host:port>]
             run the workspace (its files in ~/.fleetd/hub, listening on 127.0.0.1:4790 by
             default; changes for a machine that is offline wait up to 24 h for it)
  workspace stop
             stop the workspace's service on this machine (systemd or launchd), as before fleetd
             import
  workspace restart
             restart the workspace's service on this machine, or start it when stopped
`;

export const WORKSPACE_KEY_USAGE = `  workspace key create --name <name> --role <read|operate|admin> --machines <'*'|id,id> [--out <file>]
             create a key that lets an agent use the workspace's tools; prints the key once, or with
             --out writes it to a new file only you can read and prints the file's path
  workspace key create --agent <name> [--machines <'*'|id,id>] [--out <file>]
             a key for a named agent to write in a bot's chat (fleetd chat --key-file): its
             messages show as that agent's, never yours. It can operate on every machine unless
             --machines. Written to a new file only you can read, <workspace home>/keys/<name>.key
             unless --out; prints only the file's path
  workspace key create --human --name <device> [--role <role>] [--machines <'*'|id,id>] [--out <file>]
             a key for a person's device (the desktop app): what it answers counts as the person's
             answer; it can operate on every machine unless --role or --machines
  workspace key list
  workspace key revoke <keyId>
             works at once, also while the workspace is running
`;

export const NODE_USAGE = `  node join --workspace <url> (--token <token> | --token-file <file|->) --machine <id>
            [--home <dir>] [--enroll-only] [--claude-config-dir <dir>]
             connect this machine to the workspace so it can run agents, then stay connected
             (fleetd's files for it in ~/.fleetd/node); --token-file - reads the token from stdin;
             --enroll-only exits once the workspace has accepted this machine. Agents use your own
             claude setup (~/.claude) unless --claude-config-dir names a separate one
  node run [--home <dir>]
             stay connected to the workspace, on a machine that has joined
  node restart
             restart the service that runs agents on this machine (launchd or systemd)
  node grants [--ask accessibility|screen_recording|screen_capture] [--wait <seconds>] [--home <dir>]
             on the agents' Mac: whether macOS lets fleetd use Accessibility and Screen Recording;
             --ask has fleetd ask macOS for one (waiting up to --wait seconds, default 30, for an
             answer), then opens its page in System Settings
  node leave [--home <dir>]
             stop being the agents' Mac: stops and removes fleetd's service here, asks the
             workspace to remove this machine once it answers, and deletes this machine's key
             and settings
`;

export const PROMPTS_USAGE = `  prompts list [--project <machine>/<bot>]
             every prompt fleetd sends a model, which text is in use, and "update" where a release
             changed the default you edited
  prompts show <id> [--project <machine>/<bot>] [--default]
  prompts show --session <machine>/<thread>
             the text in use (or the one fleetd ships), or exactly what a session was told
  prompts edit <id> [--project <machine>/<bot>]
             edit it in $VISUAL or $EDITOR; warns when a placeholder or a safety rule is gone
  prompts reset <id> [--project <machine>/<bot>]
  prompts diff <id> [--project <machine>/<bot>]
             fleetd's text against yours; after a release changed it, what changed in each
`;

export const PUSH_RELAY_USAGE = `  push-relay [--listen 127.0.0.1:4795]
             run your own service that passes workspaces' encrypted phone notifications on to Apple
             (APNs) and Google (FCM) with your own credentials: FLEETD_APNS_KEY_FILE (a .p8),
             FLEETD_APNS_KEY_ID, FLEETD_APNS_TEAM_ID, FLEETD_APNS_TOPIC (the app's bundle id),
             FLEETD_APNS_SANDBOX=1 for development builds; FLEETD_FCM_SERVICE_ACCOUNT (a Firebase
             service account's JSON key). FLEETD_PUSH_RELAY_KEY_FILE (a file holding a key): accept
             only workspaces that send that key; set one when the service can be reached from
             beyond this machine. It never reads, keeps or logs a notification. Run your own only
             for an app you build yourself
  push-relay set <url|off> [--relay-key-file <path>] [--workspace <url> --key-file <path>]
             where the workspace sends phone notifications: by default through
             https://push.fleetd.sh, the service for the published app, without a key. <url> sends
             them through your own service instead, with the key in --relay-key-file when it needs
             one, stored encrypted in the workspace; https://push.fleetd.sh goes back to the
             default; off sends none (admin key on every machine)
`;

export const LOGIN_USAGE = `  login [<workspace address>]
             sign this computer in to your workspace once: opens the workspace's sign-in page in
             the browser (and prints its link); allow it there and every workspace command on this
             computer (usage, status, chat, project, metrics, …) uses it, with no --workspace or
             --key-file. Without an address it signs in to fleetd cloud, whose page lets you pick
             the workspace; a self-hosted workspace is allowed from the fleetd app signed in to it.
             --workspace and --key-file still win when given. The key is kept in
             ~/.fleetd/login.json, readable by you alone
`;

export const LOGOUT_USAGE = `  logout
             sign this computer out: its key is revoked on the workspace and removed here
`;

export const TIME_USAGE = `  time [<order>|<bot>] [--since 7d] [--json] [--workspace <url> --key-file <path>]
             where agents' time went: the steps that held up an order the longest, agent time by
             kind of work, the slowest commands and what could be faster; a bot by id or title
             (<machine>/<bot> when two machines have one), or the whole workspace with neither.
             --since takes 1h to 400d, a date or an ISO time. Timelines are kept 30 days, daily
             totals 400. After fleetd login, or on the workspace's machine, it needs no --workspace or
             --key-file
`;

export const METRICS_USAGE = `  metrics [--project <p>] [--days 30] [--json] [--workspace <url> --key-file <path>]
             what got done: PRs merged per day and how they got there, time from order to merge,
             your minutes per merged PR and the share fleetd merged, over the last --days calendar
             days (1-400, today included) in this machine's time zone; one bot by id or title
             (<machine>/<bot> when two machines have one), or the whole workspace without one.
             Merged changes are kept 400 days. After fleetd login, or on the workspace's machine,
             it needs no --workspace or --key-file
`;

export const STATUS_USAGE = `  status [<bot>] [--watch] [--json] [--ids] [--workspace <url> --key-file <path>]
             one row per bot, as the app's Status screen shows it: what it is doing (working,
             waiting on you, blocked and why, idle), its work in groups (waiting on you, in review,
             working, merging, idle, done), agents running and the last merge; one bot by id or
             title (<machine>/<bot> when two machines have one). --watch prints the rows again
             after each change; a row that may be out of date says so. --ids adds each bot's and
             agent's id. After fleetd login, or on the workspace's machine, it needs no --workspace
             or --key-file
`;

export const USAGE_USAGE = `  usage [<machine>] [--json] [--workspace <url> --key-file <path>]
             whether each machine's agents are paused because its Claude plan hit a usage limit:
             why, until when, and how many agents are waiting
  usage resume <machine> [--json] [--workspace <url> --key-file <path>]
             end the machine's usage pause now and tell every waiting agent to continue, like
             Resume in the app; an agent whose Claude login is still limited waits again until the
             real reset. --json adds pauseLifted (null when the pause couldn't be read first).
             After fleetd login, or on the workspace's machine, neither needs --workspace or
             --key-file
`;

export const STEER_USAGE = `  steer T<n> "<text>" [--now] [--wait] [--key-file <human key>] [--workspace <url>]
             send a message to one agent (T88) while it works. It reads it after the tool it is
             running finishes. --now stops that tool and delivers the message at once. --wait waits
             for the agent to read it: exit 0 read, 1 not read, taken back or failed. Without
             --key-file it is sent as you with this computer's fleetd login. To write to a bot's
             lead, use fleetd chat
  steer withdraw S<n> [--key-file <human key>] [--workspace <url>]
             take back a message the agent has not read yet
  steers <W|T> [--key-file <human key>] [--workspace <url>]
             the messages recently sent to an order's agents (or one agent) and whether they were
             read
`;

export const CHAT_USAGE = `  chat <machine>/<bot> "<text>" [--now] [--wait | --follow] [--key-file <key>] [--workspace <url>]
             write to a bot's lead, as the app does: it starts the lead's next turn, or the lead
             reads it after its current step while it works; --now (a human key) stops that step
             and delivers it at once. --wait or --follow prints the lead's reply when its turn
             ends. Replies require a connected model (fleetd init --step claude).
             Exit 0 it replied, 1 its turn ended without a reply. A human key writes as you;
             an agent key as that agent, by its name; without --key-file, this computer's fleetd
             login writes as you
  chat history <bot> [--page <n>] [--key-file <key>] [--workspace <url>]
             the bot's chat: who wrote each message, when, and what; the newest page, older ones
             with --page
`;

export const JOB_USAGE = `  job run --size <cpu/gb> --setup <path> --setup-sha256 <hex> --command <bash>
        [--timeout <seconds>] [--input <path>[:sha256]]... [--secret-file <path> | --secret-name <variable>]
        [--setup-secret-file <path> | --setup-secret-name <variable>] [--runtime podman] [--ref <attempt>]
        [--bot <machine>/<bot> --workspace <url> --key-file <key>]
             start a command without a model on a fresh fleetd computer or return the original
             job if this bot already used --ref. Return JSON with job.jobId and job.attemptRef.
             Give --ref before launch to recover a lost response (1-128 ASCII letters, digits,
             _ or -; otherwise generated). Use a fresh one per attempt.
             Pin the root setup script and inputs (16 MiB total); setup reads them
             in $FLEETD_INPUT_DIR and puts what the command needs in $FLEETD_WORK_DIR. The command
             runs there unprivileged. A local 0600 file (1 MiB max, original kept) is sealed here;
             it or a bot variable arrives only as a file at $FLEETD_SECRET_FILE. A separate
             --setup-secret-file or --setup-secret-name arrives at $FLEETD_SETUP_SECRET_FILE for
             root setup only, then is deleted. Opt into rootless Podman with --runtime podman; use podman run
             --cgroup-parent "$FLEETD_CGROUP_PARENT" for container limits. Timeout includes
             setup: default 7200 seconds, maximum 86400. All job commands use the current bot via
             the node, or --bot with fleetd login or --key-file and an optional --workspace
  job show (<id> | --ref <attempt>) [--bot <machine>/<bot>] [--workspace <url>] [--key-file <key>]
             look up a job by id or --ref even after release, including available execution
             acknowledgments and cleanup receipts. Show state, exit code, output tail, times,
             computer size and cost. job.ack reports
             verified setup, command start and exit, last contact, stop cause, process cleanup
             and the runner's final acknowledgment when observed. Missing fields are unknown,
             not proof of exit. Hosted job.receipts separates allocation, release, billing end
             and physical status: a delete acknowledgment does not confirm absence
  job list [--bot <machine>/<bot>] [--workspace <url>] [--key-file <key>]
             list the bot's recent jobs, newest first
  job cancel <id> [--bot <machine>/<bot>] [--workspace <url>] [--key-file <key>]
             stop a job and release its computer
`;

export const WORK_USAGE = `  work [list] [--key-file <key>] [--workspace <url>]
             what is being worked on in this checkout's repo and base branch: fleetd's agents, PRs
             in the merge train, and what people have claimed
  work claim "<intent>" [--issue <key>]... [--paths <a,b>] [--anyway]
        [--not-duplicate-of <ids> --why "<reason>"] [--key-file <key>] [--workspace <url>]
             check what you mean to do against the work already going on and claim it, with the
             repo, branch, user.email and changed files read from this checkout. Exit 0 claimed (or
             already yours: a fleetd agent on its own task's branch), 1 taken or likely the same as
             other work (it says which). Run again on the same branch, it renews the claim.
             --anyway (a human key only) claims work someone else has taken
  work done [C<n>] [--landing <sha>] [--key-file <key>] [--workspace <url>]
             end your claim as merged (by default the one on this branch); --landing: the commit
             on the base branch. --key-file defaults to $FLEETD_KEY_FILE, else this computer's fleetd
             login
  work drop [C<n>] [--key-file <key>] [--workspace <url>]
             end your claim as dropped (by default the one on this branch): you stop, or leave it
             to someone else
`;

export const MACHINE_SET_USAGE = `  machine set <id> --max-agents <n>|auto [--workspace <url>]
             the most agents the machine runs at once (admin key), up to the workspace's limit,
             instead of what fleetd measured it can handle; auto: what it can handle again.
             Raising it starts waiting agents at once; lowering it stops nothing
  machine set <id> --roles agents,sessions [--max-sessions <n>|auto] [--workspace <url>]
             what the machine is for (admin key): agents, sessions (screens: browsers and
             devices) or both, and the most screens it runs at once (1 to 64; auto: what it can
             handle). A screen an agent opens runs on the agent's own machine when it can, else on
             another that can, through the workspace. Without agents, running agents finish and new
             ones wait
`;

export const MACHINE_ADD_USAGE = `  machine add <ssh-host> | --local [--machine-id <id>] [--dry-run] [--no-service]
            [--workspace-url <url>] [--ssh-config <file>]
            [--claude-config-dir <dir>]
             set up a machine to run agents, over SSH (--local: this machine): copies this fleetd
             there (for another OS or processor, this version's release build for it, checked
             against its signed release: Linux and macOS, x64 or arm64), checks its claude
             (installed, version >=2.1.300, <2.2.0, logged in), connects it to the workspace and
             runs fleetd there as a user service, then waits until the machine is online. It
             prints every command first; --dry-run only prints them (for a fresh machine, without
             connecting); --no-service connects it but writes no service and prints how to run
             fleetd; safe to run again
  machine remove <id> [--purge]
             stop and remove fleetd's service on the machine, cancel its key in the workspace and
             forget it there (run it again to clear what an older remove left); --purge also
             deletes ~/.fleetd/node and ~/.fleetd/claude.env there. Any bot whose lead ran there
             stays in the workspace and carries on on another machine
`;

export const machineUsage = () => `${MACHINE_ADD_USAGE}${MACHINE_SET_USAGE}`;

/** `mac --help`. */
export const MAC_HELP = `mac: the agents' Mac, from wherever you run (fleetd's shared Mac for builds and iOS simulators).
On a Mac that runs agents, mac is that same Mac: no push needed, mac run runs in your worktree, and mac sim start
gives you one of its own simulators. mac run, mac push and mac sim start say on stderr which Mac they use.

  mac push                         your worktree as it is now (commits, changes, new files) becomes your folder on
                                   the Mac; only what changed goes across
  mac run [--bg] [--env NAME]... [--] <command line>
                                   runs it in your folder there with the Mac's shell, as ssh would; prints its output
                                   and exits with its exit code. --bg runs it on and prints its job number.
                                   A job runs on through a restart of the workspace or a node (an update), and
                                   mac run follows it again once the Mac is back. Its HOME is a home of your own in
                                   your folder, not the Mac's person's: their developer tools' folders (Xcode, the
                                   keychain, toolchains) are linked into it, and what a program keeps under ~ is yours
  mac logs <job> [-f]              a job's output so far (-f: follow it to its end)
                                   In fleetd's Monitor use exactly mac logs <job> -f with no shell wrapper:
                                   the session reports the exit code and output tail once, when the job ends.
  mac ps                           your jobs
  mac kill <job>                   ends a job
  mac pull <path> [to]             a file or folder from your folder on the Mac into your worktree
  mac sim start [--device <type>] [--no-wait]
                                   an iOS simulator of your own on the Mac, booted (a plain iPhone; --device "iPad
                                   Pro 13-inch (M5)" another type, as xcrun simctl list devicetypes names it). The
                                   Mac keeps the types agents start booted ahead: a second or two; another type
                                   boots in seconds, or a minute its first time. While none is free, or the Mac
                                   is short of disk space, it waits its turn: agents get simulators in the order
                                   they asked. It says once what it waits for and who has it, then nothing until
                                   yours is booted, so run it with your longest timeout, or in fleetd's monitor
                                   with timeout_ms 1800000, which wakes you then. Cut off, run it again within
                                   2 minutes to keep your place; mac sim end leaves the line. --no-wait says why
                                   there is none instead. From then on agent-device drives it, running on
                                   the Mac (its files land in your folder there: mac pull them). It is your screen:
                                   the person can watch it live in Screens and take it over (agent-device refuses
                                   until they hand it back); it never uses the Mac's own screen. In
                                   mac run, $FLEETD_MAC_SIM is its udid and $FLEETD_MAC_SIM_SET its device set, Xcode's
                                   default: xcrun simctl --set "$FLEETD_MAC_SIM_SET" <command> "$FLEETD_MAC_SIM".
                                   Other agents' simulators are booted there too: in mac run, simctl's booted is
                                   yours, and refused while you hold none.
                                   Instruments profiles its app with any template (Time Profiler, Allocations): xcrun
                                   xctrace record --template Allocations --device "$FLEETD_MAC_SIM" --attach <pid>
                                   --time-limit 10s --output app.trace (simctl launch prints the pid), then
                                   xcrun xctrace export --input app.trace --toc. Start Instruments' service in it
                                   first, or the first attach may say "Cannot find process": xcrun simctl --set
                                   "$FLEETD_MAC_SIM_SET" spawn "$FLEETD_MAC_SIM" launchctl start
                                   com.apple.instruments.deviceservice
  mac sim rotate left|right        turns it a quarter, its screenshots with it
  mac sim shake | home | lock      shakes it (an app's shake-to-undo), presses Home, presses the side button
  mac sim appearance [light|dark]  sets light or dark (no word: the other one)
  mac sim text-size <size>         Dynamic Type's size: extra-small … extra-extra-extra-large, accessibility-medium …
                                   accessibility-extra-extra-extra-large (large is the default)
  mac sim location <lat>,<lon>     moves its location (48.8584,2.2945)
  mac sim fold closed|half-open|open|laptop
                                   an iPhone Duo's pose: closed lights the outer panel, half-open, open and laptop
                                   (half-open on its side) the inner; take a new agent-device snapshot after it
                                   (refs and coordinates change)
  mac sim screenshot [to]          the lit panel's PNG, into your worktree (an iPhone Duo's too, which agent-device
                                   screenshot can't pick)
  mac sim end                      ends it, or leaves the line (30 minutes with no mac command ends it too)
  mac phone start [--app <bundle id>] [--no-wait]
                                   the real iPhone plugged into the Mac, where a person turned that on for it: one
                                   agent holds it at a time, in the order they asked (a person using it comes
                                   first). It waits its turn and prints its place as it changes; while the
                                   phone is locked or unplugged it waits too, saying so. --no-wait says why not
                                   instead. While you hold it agent-device drives the phone, not your simulator (the
                                   first use builds its test runner: a few minutes); in mac run, $FLEETD_MAC_PHONE is
                                   its udid (xcodebuild -destination "id=$FLEETD_MAC_PHONE"). It is a real person's
                                   phone: touch nothing outside the app you test (--app names it). The person watches
                                   it live in the Phone tab and may take it over (agent-device refuses until they
                                   hand it back)
  mac phone end                    gives it back at once, or leaves the line; your task's end, or 10 minutes with
                                   no mac command, ends it too

Your folder there is $FLEETD_MAC_DIR, the pushed worktree $FLEETD_MAC_REPO; xcodebuild builds into your own
$FLEETD_MAC_DERIVED_DATA, and $FLEETD_MAC_CACHE is shared by every agent; pod (CocoaPods) and the Mac's other
Homebrew commands are on the PATH there. The Mac's Tailscale is the person's: in mac run, tailscale (the app's
command too) only reads it (status, ip, version, whois, ping, netcheck), and only while it is connected.
None of your secrets go to the Mac unless you name them with --env NAME. Every mac run lands in your action log.
`;

export const EXPORT_USAGE = `  export [--out <file>] [--no-secrets] [--passphrase-file <file|->]
             save this workspace's data to one file (default fleetd-export-<time>.tar here) while
             the workspace keeps running: bots, chats, orders, tasks, decisions, checklists,
             memory, skills, artifacts, attachments, recordings, automations, people and settings.
             The vault and the other secrets go in encrypted with a passphrase you type (12
             characters or more; for a script, --passphrase-file or FLEETD_EXPORT_PASSPHRASE), or
             stay out with --no-secrets. Machines' keys and devices' sign-ins are never in it
  import <file> [--no-secrets] [--passphrase-file <file|->]
             load an export into this workspace, which must be new (no bots yet) and stopped. The
             whole file is checked first, and it loads everything or nothing. Afterwards machines
             join again under their old names and people sign in again; it prints the commands. An
             export from a newer fleetd is refused: update fleetd first
`;

export const VAULT_USAGE = `  vault key --store <file|keyring|passphrase>
             choose where the key that unlocks the vault is kept: a file next to the workspace's
             data (the default), this machine's keychain, or a file locked with a passphrase (read
             from stdin; the vault then stays locked after each restart until an owner or admin
             unlocks it in the app)
  vault recovery-code
             print the vault key's recovery code, to keep somewhere other than the workspace
  vault restore-key
             get the vault key back from its recovery code (read from stdin)
`;
