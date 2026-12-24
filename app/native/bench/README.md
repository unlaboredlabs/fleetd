# How small and how fast

What is measured here, on one machine and with the same made-up data as today's app. The numbers live in the report
"Native app: the limits", not here, so they can't go stale.

- `bun bench/size.ts [steps|features|<name>…]`: builds the program once per step (the release profile, then Rune's
  features off one by one) and prints its bytes, plain and packed with xz and zstd. A full run takes about an hour.
- `bun bench/run.ts [--electron] [--rounds N] [--only <scene>]`: start (cold and warm), memory, work at rest, keys,
  scrolling, and a long chat while its bot works and while whole answers come (neither app shows words before that).
  On Linux run it under X11, or headless with `xvfb-run -a -s "-screen 0 1920x1200x24"`, with nothing else busy on the
  machine. `--electron` needs `app/desktop` built with `pnpm build:test`.
- `window/`: the smallest window with fleetd's list and the long chat (1,550 messages), and the almost empty windows
  that show the floor. Its Rune features can be turned off one by one.
- `probe/`: starts any X11 program and looks at it only from outside, so both apps are measured alike: when its first
  picture shows, when the last known chat does, when a pressed key changes the box, how often it draws.
- `answers.ts`: writes that long chat from today's app's `stream-in-long` fixture, for both apps.
- `report.ts`: writes a long report full of every block, for both apps (`probe click:… down`).
- `files.ts <folder> [picture…]`: starts a throwaway hub on this machine with made-up files, everyday ones and very big
  ones (a 20 MB table and log, long reports, the pictures given), and gives a pairing code to each GET, for both apps.
  `probe open:<x>,<y>:<name>` then presses a file and counts until the window settles; `wheel:<x>,<y>:<name>` scrolls
  over that spot.
- `fixture.ts`: writes `chat.txt` from today's app's `stream-in-long` fixture.

A key counts from the press sent to the X server until the letter is in the window's picture. Nothing here reaches a
hub.
