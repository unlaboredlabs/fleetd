# How small and how fast

What is measured here, on one machine and with the same made-up data as today's app. The numbers live in the report
"Native app: the limits", not here, so they can't go stale.

- `bun bench/size.ts [steps|features|<name>…]`: builds the program once per step (the release profile, then Rune's
  features off one by one) and prints its bytes, plain and packed with xz and zstd. A full run takes about an hour.
- `bun bench/run.ts [--electron] [--rounds N] [--only <scene>]`: start (cold and warm), memory, work at rest, keys,
  scrolling, and a long chat while its bot works and while whole answers come (neither app shows words before that).
  On Linux run it under X11, or headless with `xvfb-run -a -s "-screen 0 1920x1200x24 -noreset"`, with nothing else busy on the
  machine. `--electron` needs `app/desktop` built with `pnpm build:test`.
- `bun bench/pages.ts [--rounds N] [--only ours|today]`: Factory and Time on 120 days of merges and an order with 15,000
  steps, both apps through the same presses: how long until a page is as it stays, and the pictures while it is
  scrolled and pointed at. Needs `app/desktop` built with `pnpm build:test` and
  `cargo build --release -p probe -p ui --example scenes --bin probe`. `clock.cjs` gives today's app the data's date.
- `window/`: the smallest window with fleetd's list and the long chat (1,550 messages), and the almost empty windows
  that show the floor. Its Rune features can be turned off one by one.
- `probe/`: starts any X11 program and looks at it only from outside, so both apps are measured alike: when its first
  picture shows, when the last known chat does, when a pressed key changes the box, how often it draws.
- `answers.ts`: writes that long chat from today's app's `stream-in-long` fixture, for both apps.
- `fixture.ts`: writes `chat.txt` from today's app's `stream-in-long` fixture.

A key counts from the press sent to the X server until the letter is in the window's picture. Nothing here reaches a
hub.
