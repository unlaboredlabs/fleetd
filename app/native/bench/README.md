# How small and how fast

What is measured here, on one machine and with the same made-up data as today's app. The numbers live in the report
"Native app: the limits", not here, so they can't go stale.

- `bun bench/size.ts [steps|features|<name>…]`: builds the program once per step (the release profile, then Rune's
  features off one by one) and prints its bytes, plain and packed with xz and zstd. A full run takes about an hour.
- `bun bench/run.ts [--electron] [--rounds N] [--only <scene>]`: start (cold and warm), memory, work at rest, keys,
  scrolling, and a long chat while its bot works and while whole answers come (neither app shows words before that).
  On Linux run it under X11, or headless with `xvfb-run -a -s "-screen 0 1920x1200x24"`, with nothing else busy on the
  machine. `--electron` needs `app/desktop` built with `pnpm build:test`. On a Mac it reads start, memory,
  work at rest, keys and scrolling (the last two with `mac.swift`, and only with `--electron`);
  `gh workflow run native.yml --ref <branch> -f today=true` does that for both apps on one of GitHub's.
- `bun bench/pages.ts [--rounds N] [--only ours|today]`: Factory and Time on 120 days of merges and an order with 15,000
  steps, both apps through the same presses: how long until a page is as it stays, and the pictures while it is
  scrolled and pointed at. Needs `app/desktop` built with `pnpm build:test` and
  `cargo build --release -p probe -p ui --example scenes --bin probe`. `clock.cjs` gives today's app the data's date.
- `bun bench/cards.ts [--rounds N] [--only ours|today]`: turning through a chat of cards up and down, that chat at rest,
  and three new bots' cards while they are made, both apps in turns on the same made-up data. A run the machine's
  host took more than 5 % of the processor from is done again (`--steal`, `--tries`). Needs what `pages.ts` needs.
- `bun bench/setup.ts [--rounds N] [--only ours|today] [--page start|newbot|automations|skills|skill]`: New bot, 60
  automations and 80 skills, the same way: opened, scrolled and left alone; Get started only left alone.
- `bun bench/chat.ts [--rounds N] [--only ours|today] [--part steps|relays|models|idle|working]`: what opens inside a chat
  (a turn's last steps, messages between bots, the list of models), the same way, and that chat left alone.
- `window/`: the smallest window with fleetd's list and the long chat (1,550 messages), and the almost empty windows
  that show the floor. Its Rune features can be turned off one by one.
- `probe/`: starts any X11 program and looks at it only from outside, so both apps are measured alike: when its first
  picture shows, when the last known chat does, when a pressed key changes the box, how often it draws.
- `bun bench/screens.ts [--rounds N] [--only ours|today] [--part live|wall]`: a bot's browser watched and held, and a
  wall of twelve live ones, over a made-up workspace that sends both apps the same pictures: how many land and how
  evenly, processor and memory, and how long a key and a click take to reach the workspace and to show. Needs both apps
  built (`cargo build --release -p probe -p fleetd-native`, `pnpm build:test` in `app/desktop`).
- `reach.ts`: a search over months of work, in both apps. `bun bench/reach.ts $PWD/target/reach.json`, then for this one
  `xvfb-run -a -s "-screen 0 1920x1200x24" env FLEETD_FIXTURE=$PWD/target/reach.json target/release/probe
  search:k:checkout:385,110,620,700 -- target/release/examples/scenes --scene find-months --size 1400x900`;
  `search:f:checkout:552,10,410,400` is find in the chat. The same probe starts today's app as `run.ts` does; its menu bar
  puts everything 27 lower, and `click:130,213` opens the chat with months in it first. Both answer a find at once from
  the file: a real hub's time comes on top, in both.
- `answers.ts`: writes that long chat from today's app's `stream-in-long` fixture, for both apps.
- `report.ts`: writes a long report full of every block, for both apps (`probe click:… down`).
- `files.ts <folder> [picture…]`: starts a throwaway hub on this machine with made-up files, everyday ones and very big
  ones (a 20 MB table and log, long reports, the pictures given), and gives a pairing code to each GET, for both apps.
  `probe open:<x>,<y>:<name>` then presses a file and counts until the window settles; `wheel:<x>,<y>:<name>` scrolls
  over that spot.
- `fixture.ts`: writes `chat.txt` from today's app's `stream-in-long` fixture.
- `agents.ts`: writes months of a bot's agents for the panel beside the chat, for both apps: 240 at work, an order of
  1,200 and an agent of 5,000 steps. `bun bench/agents.ts <file>`, then the probe with `FLEETD_FIXTURE=<file>` and
  `beside:1130,62:agent` or `up:1190,500:steps` before `-- target/release/examples/scenes --scene panel-live --size
  1400x900`. Agents' marks never stand still, so a change counts once 1,500 pixels moved.
- `vault.ts`: writes a fixture for today's app with the made-up vault of the scene `vault` (or `vault-many`).

A key counts from the press sent to the X server until the letter is in the window's picture. Nothing here reaches a
real hub.
