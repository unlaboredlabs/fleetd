# fleetd.sh

The static site behind `curl -fsSL https://fleetd.sh | sh`. The Cloudflare Worker serves `install.sh` at `/` to curl, Wget and
fetch user agents and `home.html` to everyone else. `install.sh` is also at `/install.sh` for reading first, and `/download/mac` (the hero's Download for Mac) redirects to the Mac app's disk image (`.github/release/macos-dmg.sh`) in its build's own release, where nothing is replaced, or to the edge release's while that has none (`cloudflare/download-mac.mjs`). Each page carries a Content-Security-Policy (`cloudflare/worker.mjs`): scripts and styles from the site itself
(inline ones too), clips and posters from media.unlabored.net, pricing's plans from accounts.fleetd.dev, Pagefind's
WebAssembly; a page that loads from anywhere else needs that origin added there. `home.html` is the landing page: a hero
with the bot beside the headline and the install line, then the desktop and phone apps on a MacBook Pro and an iPhone Duo, what a software factory is (two sentences for a reader who
doesn't know the term, then one request played from the asking to the answer in the app's own pieces), why it stays simple (the app in a small window closing its sidebar and panel), how it compares with seven other apps, what fleetd is (two lines set big and a paragraph), then four
short sections, each with its own clip or still of the app (`showcase-*`), and two last ones in words: the models
agents run on, and self-hosted or fleetd cloud, linking to `pricing.html` (`/pricing`). The header's Sign in and Sign up
go to the cloud's web app, app.fleetd.dev, at `/?sign-in` or `/?sign-up`: signed out, it goes straight on to that page of accounts.fleetd.dev (app/desktop/src/web,
session.ts's doorOf); signed in, the app opens. The models section's marks are each company's own (Anthropic's press kit, Google's own
sites, OpenAI's brand kit), unaltered but for a crop to the mark: the colour ones in `brand/models/`, the one-colour ones
inline in the text colour. The pricing page's estimate and its per-hour or per-month prices run on the same live
plans as the rest of it. That page holds the cloud's plans (Free, for agents on your own machines, first), computer time and credits, and
self-hosted and cloud side by side; its prices are fleetd-cloud's (`src/billing/stripe/prices.ts`, `src/billing/rates.ts`)
and the docs' Billing page, so change the three together. It is dark until
the reader picks Light with the small icon at the footer's end; the choice is kept under the docs' `starlight-theme` key, where anything but
`light` (the docs' Auto included) reads as dark. `fleetd.txt` is its plain-text twin for agents, and `fonts/`
holds the self-hosted Geist and Geist Mono (Vercel's, SIL OFL, the licence alongside), each one variable woff2 from the `geist` npm package.

The bot is the app's own: `pebble.js` is `app/desktop`'s bot code (`src/shared/bot.ts`, the rig, and
`src/renderer/ui/lib/botLife.ts`, its canvas and clock) bundled by `pnpm site:pebble` in `app/desktop`.
Run that command after changing either file. The hero's bot changes within
a second of load, then every 2.4 s or so, through the bots' colours, their five bodies and their states (thinking,
working, needs you, done, a glance); a new colour or body pops in on the rig's own springs. It waits off screen or in a
hidden tab, and stays still, grey and idle, with reduced motion. The bots beside the sections are still poses.

Under the hero, the stage shows the desktop app at work on a MacBook Pro with an iPhone Duo in front of it. The
screens are the actual apps: a film of the desktop app (`showcase-hero.mp4`), and `hero/duo-open-1376.webp` and
`hero/duo-closed-672.webp`. The Mac's menu bar above the desktop app is `scripts/hero/menu.png`, drawn with the Mac's
own font and symbols by `swift scripts/hero/menu.swift <file>`. To update the captures:

- The desktop app: `QA_SCALE=2.3125 pnpm exec playwright test -c qa/playwright.config.ts --project=showcase -g
  "showcase hero"` in `app/desktop` (after `pnpm fixtures && pnpm qa:build`) records the app's window as on a Mac
  (traffic lights, ⌘ shortcuts) at 1344x840 points: the screen under the menu bar, at twice the pixels the page shows
  it at. The `showcase-story` fixture (`fixtures/showcase/story.ts`, its clock at 9:41 as on every device of the stage)
  plays two requests of one long conversation: each is typed and sent, the lead answers, writers join the panel, their
  PRs go up, a reviewer reads them and they merge. The chat already holds the same two from the round before, so once
  the second is done the window looks exactly as it did at the start, and the film goes round with no cut: `STORY` has
  the beats, `LOOP` a round's length. Its timers, the app's clock and its animations all step 1/60 s a frame, so the
  film is even however slow the recorder is. The frames, 26 s of PNGs and the next round's first, are in the test's
  output directory. `HERO_EVERY=30` shoots two a second instead, to judge the pace first.
- The phone app: on an iPhone Duo simulator on the agents' Mac (`mac sim start --device "iPhone Duo"`), paired with
  `node tests/lab/heroLab.ts <dir> <tailnet address>` run under libfaketime with its clock at 08:40 UTC (09:40 on the
  Mac, in Amsterdam: `FAKETIME_TIMESTAMP_FILE=<file holding -<seconds>s> LD_PRELOAD=<libfaketime.so.1>`, the file set
  to `+0` once it is seeded, so pairing runs on the real clock), so the chats read 09:40 under the status bar's 09:41
  (`xcrun simctl status_bar … override --time 9:41`), the app a Release build from the Mac's own Xcode (a simulator
  build linked against an older iOS SDK runs letterboxed on the Duo open) with `EXPO_PUBLIC_FLEETD_SCREENS=1` (no
  notification prompt, which the simulator's driver can't answer on the Duo). Open: storefront's chat beside Chats
  (`mac sim fold open`); shut: Chats (`mac sim fold closed`), each `mac sim screenshot`, 2853x2007 and 1398x2034.

Render the hardware and motion offline from the repo root, after replacing the captures at their original sizes.
This needs Python 3 with NumPy, Pillow and opencv-python-headless, g++ with OpenMP (`CXX`), and FFmpeg with
libx264 (`FFMPEG`). The site build doesn't need any of them. Inspect the result, then copy `showcase-hero.mp4` into
`site/` and the other nine files into `site/hero/`, together:

```sh
python3 scripts/hero/render.py "$TMPDIR/devices" app/desktop/test-results/showcase-showcase-hero-showcase/frames
```

The renderer refuses a recording whose round doesn't end as it began, but for the bots, who come to rest a fraction
of a pixel off, and the working mark: those take their first look again as the round ends. It draws the laptop after
Apple's pictures of the 14-inch MacBook Pro, in proportion to its 3024x1964 screen: the notch, 185x32 of its
1512x982 points and one piece with the bezel, the menu bar a little taller, the lid's lit edge, the base and its
feet.

`back.webp` holds the laptop, the film's first frame on its screen. The `fold-{wide,phone}-{closed,open}.webp`
stills and the four `fold-{wide,phone}-{dark,light}.mp4` films share the same camera. The right half stays still;
the other turns around the spine, showing its edge before the inner screen wakes. The film includes the shadow on
the laptop. Only this crop changes: 976×752 on desktop, 1220×940 on a phone where the Duo stands alone. The 58
frames at 60 fps are H.264 with sRGB transfer, BT.709 primaries and matrix, and limited range.

The page loads only the film for the current width and theme as the devices approach. It plays once after 500 ms
in view, measuring the phone alone if the pair won't fit vertically. **Leave the ended video in place.** Replacing
it with the open still can flash even when the two images align: the browser composites video and stills differently.
The open still is for no script, reduced motion, playback failure and a change of layout or theme. The layout check
verifies that the video stays visible after ending and compares it with that fallback at 2×.

The laptop's film doesn't wait for the phone. It is fetched as soon as the hero's stills are in (after the phone's film,
if that is about to play), starts with about a third of the screen in view, at load too, and goes on while any of it is.
It plays round after round, its last frame the same picture as its first; scrolled away, it pauses and later
carries on. It is the screen alone (1554×974 of the plate), one film for both themes and served from R2 like the other
clips. It has the open phone in its corner, so the page puts it under the phone's crop and cuts it short of that corner,
where nothing in the app moves: keep that corner still when recording again. Until it plays, with reduced motion and
when it can't play, the laptop's still shows. A phone's width shows no laptop and loads no film of it.

The Worker serves `docs/index.html` at `/docs` and `docs/<page>.html` at `/docs/<page>`.
It serves `404.html`, with a 404, for any address it has no file for, `/docs` ones included (the docs turn off
their own); it shows at the missing address, so its links and assets are absolute. `robots.txt` names `sitemap.xml`
and the docs' own sitemap. The Cloudflare build lists each top-level page and built doc at its canonical URL,
excluding pages marked `noindex`. Dates come from the last Git commit that touched the HTML or Markdown source.
A shallow local checkout omits dates. The production deploy compares the new pages with the live HTML.
After release it checks the changed pages and sitemaps again and submits just the live changes to Bing via IndexNow.
The matching text file at the site root is public proof of ownership. A notification failure never blocks deployment. Add one link from an existing page so a reader can reach a new one.
`llms.txt` points assistants to the plain-text overview and a short list of guides. `favicon.ico` and `apple-touch-icon.png` come from `npm run icons` in
`app/mobile`, with `icon.svg`. `card.jpg` is the link card (og:image) of home, pricing and the docs: the page's own hero
at 1200x630 and 2x, shot in Chrome from `node .github/docs-serve.mjs` with the header's nav, the stage, the facts
line and everything under the hero hidden and the hero 75 px lower, once the bot has its first colour: Pebble in blue
(the hero's plan starts there), never a later step, whose body may be another (a kitty, a bunny). Shoot it again when
the hero changes.

The legal pages, `terms.html`, `privacy.html`, `refunds.html` and `imprint.html` (`/terms`, `/privacy`, `/refunds`,
`/imprint`), and `support.html` (`/support`, the App Store's Support URL) share `legal.css`: pricing's header and footer,
then the text set plain like the docs, beside a list of the five. Every page's footer links them. Opened from the phone app
with `?app=1`, a page shows the policy alone: no site header or footer, the five linking each other with the flag kept,
and every other link of the site as plain text (`legal.js`), so App Review finds no way to pricing or sign-up from
inside the app. Their text is Unlabored Labs, Inc.'s, as the person approved it: change it only on
their word, and move a page's Effective date when its text changes.

`security.html` and `subprocessors.html` (`/security`, `/subprocessors`) share the layout too, listed after the five
in every list and footer (and with them under `?app=1`), and in `sitemap.xml`; `privacy.html` points to the list under
its providers, and `.well-known/security.txt`'s Policy is `/security`'s report section. `dpa.html` (`/dpa`) is still a
draft for the person's review: `noindex`, out of `sitemap.xml`, linked from no other page, opening with a "Draft for
review" note, `<mark class="confirm">` marking a feature still being built. It stays so until a lawyer has read it and
the Terms bring it in; then take off the note, the marks and `noindex`, and add it to the lists, the footers,
`sitemap.xml` and the security page's Certifications and paperwork.

## Counting visits

`visit.js`, on every page and the docs, counts visits, where they came from, six clicks (sign up, sign in, download,
pricing, docs, copying the install command) and errors in the site's own code, in PostHog (EU). It stores nothing on the
device for that, and its `ALLOWED` list names every event and field: anything else is dropped in the browser. It posts to
`/visit/count`, which the Worker passes on, so the page talks to no other address and the Content-Security-Policy names
none. It isn't on `/phone`, whose address can hold a pairing grant, nor on the DPA's draft, and does nothing under
`?app=1`, on a preview or for a robot. A link within the site, and to sign up or in, takes the visit's source along
(`utm_*`, and the site they came from as `from`); the next page takes it off the address. `from` counts only on the way
from another page of the site: anywhere else it is something the link's author typed, and the browser's referrer decides.
A referring site goes by its registered name only (`example.com`; of shared hosting, `github.io`), as a subdomain can
hold a private id; ours are `fleetd`, and a name that looks like an id or has an unknown ending is `other`.

Home and pricing ask one question, in the page's flow and below what is on screen: may we replay the visit and know the
browser again. Everyone is asked, wherever they are, so nobody's country has to be guessed. A no (or Global Privacy
Control) leaves only the plain count. After a yes the events go to `/visit/event` under a random id kept in local storage
and with `consented: true` (the yes itself is `replays_accepted`, not another `$pageview`), sign-up links take that id along as `vid`, and `replay.js` loads PostHog's recorder:
`posthog-js`, pinned in `docs/site/package.json` and copied into `dist/posthog/` by the build. It sends replays and
nothing else, through `/visit/s/`, with every text, input, picture and attribute that could say something masked in the
browser. PostHog records only for the addresses on its project's list of replay domains (each written with `https://`); the
Worker names `https://fleetd.sh` when it asks. `/privacy` shows the answer and changes it. After a new version of `posthog-js`, run the check below: it unpacks
a replay and looks for the page's words.

Tag a post's link `https://fleetd.sh/?utm_source=x&utm_medium=post&utm_campaign=launch-1`. Only the names on the lists at
the top of `visit.js` count, as a free word could be an id, a repo or a branch: add a new place or kind of post there
first. A source that isn't listed counts as `other`; another unlisted tag is dropped.
`utm_source=test` marks a visit as a test (`test: true`), which the dashboard leaves out.
`node .github/site-visit-check.mjs --print` (CI's `site` job) proves all of this in Chrome and prints a visit's fields;
`--pictures <dir>` takes the question's pictures.
`/privacy#analytics` says what is counted in words: change `visit.js` and the page together.

## A page that answers a search

A comparison, a use case or a guide that answers one search is a page of its own, such as `conductor-alternatives.html`
(`/conductor-alternatives`) and `run-multiple-claude-code-agents.html`. They share `page.css` and `page.js`. To write one:

1. Copy the closest of the two. Name the file after the search, and change the comment at the top, the title,
   description, canonical and og tags, the JSON-LD and its dates.
2. Make the one `h1` the search in plain words, and answer it whole in the `.answer` lines under it. Then a `.sec` per
   question, using the parts there are: `.points`, `.code`, `.tree`, `.grid` in a `.sec.wide` (each cell's `data-label`
   is its column's name on a phone), `.qa`, and a `.shot` of the app: `showcase-ask-*`,
   `-phone-*` or `-answers-*` (below). End with `.src` and `.end`. Add no styles for one page alone.
3. Read every fact on its own source that day, link it under Sources and put the date under the answer. Say what fleetd
   doesn't do, and who another product suits better.
4. Link to it from `home.html` or another page where a reader would want it. The build adds it to the sitemap. Check it at
   390 and 1440 px, dark and light.

When a fact changes, change the page's text, its visible date and `dateModified` together.

## The comparison

"What fleetd does, and who else does it" lists six plain claims beside T3 Code, Orca, Conductor, Cursor (now Grok Build), Devin, Capy and Factory, with no script: three capabilities only fleetd has (each marked "Only fleetd"), then three shared with some (each listing the matching logos under "Also"), and any partial support named in words on a "Partly" line underneath. Every claim was read on each product's own page, docs or repository: read them again, and change the month under the section and `fleetd.txt`, when you edit one. The logos are each product's own, inline and unaltered: T3 Code and Orca from their repositories, Conductor, Cursor and Devin from their brand pages, Capy and Factory from their sites. Orca publishes a white mark only, so on light it stays white on a small dark rounded backing.

## Refreshing the clips

Each section of `home.html` has its own clip, a few seconds of the app on the `showcase-order` fixture
(`app/desktop/fixtures/showcase`), its takes cut together tight and its end fading into its start, so it loops without
a cut:

| clip | section | shows |
|---|---|---|
| `lead` | Ask the lead; it readies or lands the PRs | you ask storefront's lead, it splits the request between three writers and #231 opens; then the merge line as four PRs merge as one batch |
| `team` | Your team in one chat | checkout's chat: Bob's earlier request, Sam's ask, Alice's beside it under her name, and the lead answering both |
| `screens` | Watch an agent's screen, and take over | a writer's live browser; then the iPhone simulator's sign-in asking for you, Take over, the code, Hand back |

The sections without a clip have stills, each a part of a registered QA screen (`app/desktop/qa/registry.ts`) on its
fixture, `showcase-<still>-<theme>.jpg` at 2x with a `-small` twin at 1x, in `light` and `dark`:

| still | section | shows |
|---|---|---|
| `relay` | Agents message each other, in the open | storefront's chat: you ask for Apple Pay, its lead texts billing's lead and billing answers, each text one small centred "Message to/from" line (`showcase-relay`, "showcase still relay") |

The pages that answer a search have three stills of the whole window, named and sized the same way: `ask` (the lead has
split a request between its writers, Claude writes and GPT reviews), `phone` (an iPhone simulator's sign-in, taken over)
and `answers` (a morning of short asks, twelve agents at work). `-g "showcase still (ask|phone|answers)"` takes them.

"What is a software factory?", under the hero, plays one request whole: what you ask, how the lead splits it, three
agents' work open at the same time (a change to the code, a browser, an iPhone), the review's finding fixed, each pull
request's checks passed and merged, and the lead's one answer. It is all HTML, CSS and SVG in `home.html`, drawn to the
app's own colours and words and the showcase's sample data, so there is nothing to record; its one picture is the
shop's shirt, `factory/linen.webp`. The markup as written is the end of the story, which is what reduced motion and no
script show. The page's script plays how it got there as keyframes on one 15 s clock (`LOOP`), from the moment the
agents' work is in view until the picture is out of it. Phones have a layout of their own, one column.

"Other tools make you manage agents. Here, you just chat.", after it, shows the app in a small window of its own
(1024x640 points, a Mac's frame and traffic lights) as it closes its sidebar (⌘B), then its panel (⌥⌘B), with the app's
own slides: `showcase-simple-<theme>.webm` (VP9) and `.mp4` (H.264, level 5.1) at 2x, 60 fps, its first frame
`showcase-simple-open-<theme>.jpg` (the poster) and its last `showcase-simple-folded-<theme>.jpg` (what reduced motion
shows). `QA_SCALE=2 pnpm exec playwright test -c qa/playwright.config.ts --project=showcase -g "showcase simple"` in
`app/desktop` records them on the `showcase-simple` fixture (storefront with a morning of short asks, one for each order
at work): the slides are held still and stepped to each frame's time, so every frame is the app drawn exactly then. The
page plays it once, 500 ms after the whole window is in view.

Each is `showcase-<clip>-<theme>.webm` (VP9, 2800x1800, 60 fps) with an H.264 `.mp4` twin for browsers without VP9
(1792x1152 at 60 fps, level 4.2 at most, which older iPhones and iPads decode; encoded frame by frame by the app's WebCodecs,
so nothing is dropped), its poster `showcase-<clip>-<theme>.jpg`, and a half-size `-small` twin of each for small
screens, in `light` and `dark`. `pnpm fixtures && pnpm qa:build && pnpm site:showcase` in `app/desktop` records them in
place (`app/desktop/qa/showcase.spec.ts`, one test per clip or still and theme, `-g "showcase team"` for one,
`-g "showcase still"` for the stills; it needs
Playwright's ffmpeg, `pnpm exec playwright install ffmpeg` in `app/desktop`); the screens' pages are
`fixtures/showcase/media/`, drawn by `node fixtures/showcase/media.ts`. The page shows each poster first and plays its
clip once the frame is near the screen, the half-size one on a small screen; with reduced motion it keeps the poster
until Play. Record a clip again when what it shows changes, and keep its section's words and alt text true to it.

### Cursor and camera

A clip's cursor and camera come from what its scene does, not from keyframes. The scene in `showcase.spec.ts` clicks
with `press(page, target)`, types with `ask(...)`, and can `look(page, from, until, target)` at a part of the window
while the app moves on its own; each notes a step (when, and where on the page) in the recording's timeline.
`app/desktop/qa/camera.ts` works out, for every frame at 60 fps, a macOS-style cursor that heads for each click along a
gentle arc on a spring and dips as it clicks, and a camera on a critically damped spring that sets off as the cursor
does and pushes in on the typing, on each click together with what it changed (found by comparing the frames before
and after), and on each look, then eases back out to the whole window. Steps close together share one move in.
`press(page, target, { zoom: false })` keeps the camera still for a step; `{ zoom: 1.3 }` sets its zoom. The window is
recorded at 3x (4200x2700) and the clip is the window at 2x (2800x1800), so the camera's most zoom (1.5) still has a
recorded pixel for each pixel of the clip. Each take opens and ends on the whole window, and the clip ends with the
cursor where it starts, so cuts and the loop join up. The run logs each clip's frame pacing.

### Quality

The full-size clips are VP9 at CRF 22 in two passes, the `-small` ones CRF 30; the `.mp4` is H.264 at a variable rate
of up to 12 Mbps (5 for `-small`). Only the clip near the screen loads (`preload="none"`, then an
IntersectionObserver).

The app shots in the docs (`docs/site/public/img/`) are the app's screens on E3b's fixtures, which are sanitized lab
workspace traffic (`app/desktop/fixtures`), at 1400x900@2x, without the sample-data banner. `app/desktop/qa/site.ts` lists
them; `pnpm fixtures && pnpm qa:build && pnpm site:shots` in `app/desktop` writes them in place. Re-shoot them when what
those screens show changes, and keep the captions and alt texts true to the picture.

The docs' setup transcripts, a `console` block named `capture=init` or `capture=machine-add`, come from one command,
run from the repo root:

```sh
(cd fleetd && bun install && bun run compile) && npm ci --prefix tests/lab
node tests/lab/site-capture.ts
```

It runs the `fleetd init --yes --no-service` wizard and `fleetd machine add builder-1 --dry-run` in a throwaway HOME
with your claude and gh logins copied in. This machine's tailnet name and addresses become `fleetd.your-tailnet.ts.net` and `<tailnet-ip>`, the gh login
`demo`, and it refuses to write text that still names this machine, its home or lab paths, a non-loopback address or
a key. Review the result with `git diff docs/site`.

## Docs (fleetd.sh/docs)

The docs are an [Astro Starlight](https://starlight.astro.build) site in `docs/site/`. Its build, `site/docs/`, and
its search index, `site/docs/pagefind`, are not committed: git ignores them, and the Cloudflare site workflow builds both. After editing a page, commit only the sources; to build them
locally:

```sh
(cd fleetd && bun run docs)             # only when the CLI or the prompt registry changed
npm ci --prefix docs/site
npm run build --prefix docs/site
node docs/site/search.mjs
```

Before opening a PR that touches `docs/site/` or `site/`, run the `site` job's checks too: the merge train waits for
that job (`.fleetd/train.json`), so a red one sends the PR back.

```sh
(cd fleetd && bun src/main.ts help) > "$TMPDIR/fleetd-help.txt"
node .github/site-check.mjs "$TMPDIR/fleetd-help.txt"   # stale terms, commands fleetd help doesn't list
node .github/personal-check.mjs                          # no maintainer's host, login or home directory
node .github/docs-links.mjs                              # every internal link and anchor resolves
```

CI fails while the generated pages are out of date. To read the docs locally with clean URLs, run `node .github/docs-serve.mjs` and open http://127.0.0.1:4791/docs (search
works once a build has written the ignored index), or `npm run dev --prefix docs/site` while writing.

### Where

- One file per page: `docs/site/src/content/docs/<slug>.md`, or `.mdx` when the page uses tabs. Lowercase,
  `-` separated. The page lives at `/docs/<slug>`.
- The sidebar is the `sidebar` list in `docs/site/astro.config.mjs`. A new page needs an entry there.
- Generated, don't edit: `reference/cli.md` (from `fleetd help`), `reference/agent-tools.md` (from the agent tools),
  and the prompt table between `<!-- prompt-table -->` markers in `what-agents-are-told.md`. `bun run docs` in
  `fleetd/` writes them; `fleetd/scripts/docs.ts` lists them.
- Images: `docs/site/public/img/<name>.png`, referenced as `/docs/img/<name>.png`.

### Frontmatter

```markdown
---
title: Quick start
description: Install fleetd, open a bot and chat with its lead.
---
```

`title` is the page's `<h1>` and sidebar label: short, "Machines", not "Managing your machines". `description` is one
plain sentence for search and link previews; quote it when it contains `: `.

### Writing

- Start with one sentence on what the reader will do, or what the page is.
- Example first, then explanation. Numbered steps with the exact command, then its expected output in a ` ```text `
  block.
- Options, fields and states as tables. Troubleshooting as symptom, cause, fix.
- Short sentences, plain words, no paragraph over about three lines.
- Link a fleetd term to the [Glossary](https://fleetd.sh/docs/glossary) the first time a page uses it.
- No time estimates in text or examples: measured durations only.
- Links between pages are absolute: `[Machines](/docs/machines#remove)`. CI checks every link and anchor.
- Pin an anchor that other pages or fleetd's output use: `## Remove a machine {#remove}`.
- Inline `code` for machine text only (commands, paths, ids, keys). A `fleetd <cmd>` written as code must be a
  command in `fleetd help` (CI checks it, like the landing page).
- Callouts: `:::note`, `:::tip`, `:::caution`. Tabs (`.mdx` only): `<Tabs syncKey="os">` with `macOS` and `Linux`
  items, as in `install.mdx`.

### Code blocks

| fence | for |
|---|---|
| ` ```sh ` | commands to run, one per line, no `$ ` |
| ` ```text ` | output, or file content without a language |
| ` ```console capture=<name> ` | a transcript the capture script fills from the real binary (below) |
| ` ```yaml `, ` ```ini `, ` ```json ` | file content |

Every block gets a copy button and syntax highlighting.

### Captured output (real output, recaptured by script)

Mark a `console` block whose output must come from the real binary with `capture=<name>` in the info string. It may
be indented as a step of a numbered list:

````markdown
```console capture=doctor-fresh
$ fleetd doctor
(output goes here; the capture script rewrites it)
```
````

- `<name>`: `[a-z0-9-]+`, unique across all pages.
- `node tests/lab/site-capture.ts --docs` (no lab, no claude turns; needs the release build or `FLEETD_BIN`) runs
  each marked block's `$ ` lines in order, in a fresh throwaway HOME (user `demo`, shown as `~`) where `fleetd init
  --listen 127.0.0.1:4778 --git-identity "Demo <demo@users.noreply.github.com>" --no-service` has already run (unless
  the block's first command is `fleetd init` itself), writes each command's output under it, keeps a nonzero exit as
  a final `[exit N]` line. It refuses to write a hostname, a real `/home` path, a
  non-loopback IP or a key.
- Output that needs a live workspace, a node or claude can't be captured that way. Paste real output from a lab run into a
  ` ```text ` block instead.
- Never invent or edit output by hand inside a capture block.

## Cloudflare deployment

`site/cloudflare/worker.mjs` serves fleetd.sh and redirects www to the apex. Cloudflare routes `fleetd.sh/*` and
`www.fleetd.sh/*` to `fleetd-site` in the zone, not in Wrangler. Leave the wildcard alone and keep the push relay DNS-only.
The `Cloudflare site` workflow builds on changes in `site/` or `docs/site/`, and main deploys production. A same-repo
PR only builds there: when its run ends, the `Site preview` workflow, which always runs main's own file, uploads the
built artifact as an undeployed version with an alias, linked from the PR's `site preview` status and the run's
summary. Forks build without publishing. Both need the secrets `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`
(Workers Scripts Edit), kept in the environments `site-production` and `site-preview`, which take jobs from main only.
Configure Cloudflare Access on this Worker for **Previews only**, with the team's existing allow policy. The preview
job checks for the login redirect on the current version before uploading, then again on the alias. Only the
publishing runner receives the Worker token; it runs main's scripts and Wrangler configuration, not the PR's, and
uploads an already bundled Worker and assets, taken from the artifact as data.

From the repo root, with Node 24:

```sh
npm ci --prefix docs/site --no-audit --no-fund
npm run build --prefix docs/site
node docs/site/search.mjs
node site/build.mjs
node --test site/site.test.mjs site/cloudflare/worker.test.mjs
npm exec --yes -- wrangler@4.173.1 dev --local --config site/cloudflare/wrangler.json
```

The search builder indexes in page-name order, not filesystem order. The clip map sorts keys instead of recording
the order R2 requests completed in. Both make byte comparisons reproducible. In another terminal, compare the built
pages, docs, search index, installer, redirects and live feeds with production (no redirects followed):

```sh
node site/cloudflare/parity.mjs http://127.0.0.1:8787 --save /tmp/fleetd-before.json
```

Only a completely matching run writes the baseline. After a routing change compare against the saved fingerprints:

```sh
node site/cloudflare/parity.mjs https://fleetd.sh --baseline /tmp/fleetd-before.json
```

Recheck any moving rollout against the release's `served.txt` and validate the phone manifest IDs before proceeding.
The desktop updater itself reads GitHub Releases (`app/desktop/src/main/update-feed.ts`), not `/updates`.

## Media on R2

The clips and posters (`showcase-*`) are served from Cloudflare R2 (the `fleetd-media` bucket at
`https://media.unlabored.net`, `BASE` in `media.mjs`). Each file
is the object `<name>.<16 hex of its sha256>.<ext>`, with `Cache-Control: public, max-age=31536000, immutable`, so a
new recording gets new names and no cache serves a stale clip. Each page names the repo's files, which a local preview loads.
The build (`build.mjs`) rewrites poster paths on all pages and fills `fleetdMedia`, the clips' map,
with the R2 URL of each file that `BASE` already answers for, and keeps the rest in the Worker's static assets.

On main the Cloudflare site workflow runs `node site/media.mjs upload` before building, in a job of its own. It
uploads only missing objects over R2's S3 API with the runner's `aws`. The upload skips until it has:

| name | kind | value |
|---|---|---|
| `R2_ACCOUNT_ID` | Actions variable | the Cloudflare account ID |
| `R2_ACCESS_KEY_ID` | secret of the `release` environment | an R2 API token's access key ID, Object Read & Write on `fleetd-media` |
| `R2_SECRET_ACCESS_KEY` | secret of the `release` environment | that token's secret access key |

The bucket needs `media.unlabored.net` as its custom domain (R2 › the bucket › Settings › Custom Domains). The page
loads the media without `crossorigin`, so the bucket needs no CORS rule. Run the workflow by hand (Actions › Cloudflare site
› Run workflow) after setting them, or after emptying the bucket. `.github/site-check.mjs` (CI's `site` job) runs `node
site/media.mjs check`: it fails when the page names a media file that isn't in `site/`, so it wouldn't be uploaded, or
one a build would leave in the static assets. To check the live page:

```sh
curl -fsS -A Mozilla https://fleetd.sh/ | grep -o 'https://media.unlabored.net/showcase-[^" ]*' | sort -u   # every file, on R2
curl -fsSI "$(curl -fsS -A Mozilla https://fleetd.sh/ | grep -o 'https://media.unlabored.net/showcase-[^" ]*webm' | head -1)"
# 200, content-type: video/webm, cache-control: public, max-age=31536000, immutable
```

## Phone app updates

`/updates` serves the phone app's over-the-air update manifests (fleetd.sh/docs/mobile#updates) straight from
Cloudflare R2 (`fleetd-media`, under `media.unlabored.net/updates/<channel>/`), so OTA bundles never enter Worker
deployments and OTA releases or rollout ticks never redeploy the site. Each release still publishes
`mobile-updates.tar.gz` on its GitHub release (`rollout.ts` for `edge`, `build-release.yml` for `stable`), and uploads
the channel's content-addressed assets (immutable, skipped when already in R2), signed manifests, and
`served.txt` / `updates.txt` (all `no-store`) to R2 with `site/mobile-updates.mjs upload`. Run the Site media workflow
(`site-media.yml`, `node site/mobile-updates.mjs sync`) to re-sync R2 from GitHub releases if needed.

In `cloudflare/worker.mjs`, the Worker routes `GET /updates` (by `expo-channel-name`, `eas-client-id`,
`expo-runtime-version`, and `expo-platform`) to `media.unlabored.net/updates/<channel>/[stage10/|stage50/]<runtime>/<platform>`
with the multipart boundary and `expo-updates` protocol headers; `/updates/<channel>/assets/<file>` redirects (302) to
R2 so asset downloads bypass the Worker; and `/updates/<channel>/*` proxies `served.txt` and `updates.txt`
from R2. A runtime version without a manifest gets a 404, and the app keeps the bundle it has.
`app/mobile/scripts/updates.test.ts` checks the routes against the files a release writes.

```sh
curl -sD - -o /dev/null https://<deployment>/updates -H 'expo-channel-name: edge' -H 'expo-platform: ios' \
  -H "expo-runtime-version: $(curl -fsS https://<deployment>/updates/edge/served.txt | awk '$2 == "ios" { print $3; exit }')"
```

## Check a deployment

Use the live hostname below. Private preview URLs require a Cloudflare Access session.

```sh
curl -fsSL https://<deployment>/ | head -3     # the installer: "#!/bin/sh" ...
curl -fsSI https://<deployment>/install.sh      # content-type: text/plain
```

A browser at the same URL should show the landing page, and a search on `https://<deployment>/docs` should list
results. The deployment's build log shows Pagefind's `Indexed <n> pages`.

## Testing the installer without a release

`FLEETD_BASE_URL` points the installer at any directory of release assets, e.g. a local `python3 -m http.server`
serving `SHA256SUMS`, `fleetd-linux-x64` and `fleetd-desktop-linux-x86_64.AppImage`:

```sh
FLEETD_BASE_URL=http://127.0.0.1:8000 HOME=/tmp/fleetd-home sh site/install.sh
```
