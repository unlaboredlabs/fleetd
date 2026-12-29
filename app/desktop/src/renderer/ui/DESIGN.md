# The app's design rules

The desktop app follows these rules. The values live in `tokens.css`; this page says how to use them. A change that
breaks a rule changes this page in the same PR and says why.

## Layout and separation

- **Type is one scale** (`--text-*` in `tokens.css`): 13 px for times, counts and labels, 14 px for controls and
  lists, 15 px for reading (the chat's words, the sidebar's names). Size a thing by its role's token, never a px of
  its own, so a step of the scale moves the whole app together and the hierarchy keeps its proportions.
- **Spacing and type come first.** A list's rows (the sidebar's, the panel's) are separated by space, never a line
  between them; groups by a quiet label with room above it. The title is the row's one line in full voice. Everything
  under it is smaller and `--quiet`. Rows that have ended (merged, closed, done) step back to `--quiet`. A line between
  every row of a list reads as clutter, Settings' included (below), where a quiet card holds what belongs together.
- **Settings have one index** (`screens/settings/SettingsSheet.tsx`). Small section headings group the pages in a
  text-only sidebar. A list item opens its own page with Back, never another strip of tabs.
  - **One card per coherent group**, not one per row (`screens/settings/parts.tsx`, `groups.module.css`). Put the
    title and its rows, list, form or empty state together on the card (`--settings-card`, `--settings-card-edge`)
    against the quieter page (`--settings-canvas`). Leave room between groups, no lines between rows. A table
    (Usage's per-bot spend, the Audit log) keeps one hairline under its head; Usage's figures share a card. A flow
    inside a page (Add machine, an invite) is built of the same sections, never loose rows;
  - a row is a title in regular weight and **one control at its right end** (`SettingsRow`); a row that holds a list
    or a form puts it under its title, full width;
  - **at rest a row is its title and its control; what explains it is its `hint`.** The hint shows under the title, in
    the app's tooltip as a soft raised surface (`Tooltip`, `prose`), while the pointer rests on the row's title or
    control, a section's label or a list's row, and while keyboard focus is inside it; a screen reader reads the same
    words from the page. No question-mark or info icon marks it, and a page has no line of description under its
    title: what there is to explain belongs to the section or row it is about, or is cut;
  - **the quiet line under a title is only for state the person needs now**: a current value, an error, a warning
    before something that can't be undone, or why a control is off and how to turn it on. The same goes for a
    section's line, a group's note and the line that opens a page. A line that would read the same tomorrow and for
    everyone is a hint;
  - a switch's own words are its row (`SwitchRow`), so nothing is said twice; three short choices are a segmented control;
  - a list row is the name with a quiet word beside it, quiet lines under it for what it is now, and its controls,
    with a glyph before it only where the glyph tells rows apart; its state is the word itself, coloured
    (`SettingsListRow`). A row that
    opens a page trails a chevron, and when all it has to say is that it needs someone, it says so with one dot at
    its end in the warning's colour, why in its tooltip (`needs`: a machine that is offline or wants a login), never
    a dot and a word;
  - **add is a plus** (`AddButton`), at the end of its row or section label, a second way to add in the plus's menu,
    so a row keeps one control; a page whose list is the thing to add to says it in words at its title (**Add
    machine**, **Invite someone**), and its empty list holds that button itself, never a line pointing at a control
    elsewhere; **danger is one red pill**
    (`DangerButton`, `--danger-fill`), and what it does is confirmed in a dialog;
  - **Save shows once there is something to save**, and a control that can't be used says why in its row's line;
  - buttons and fields on a group are `--raised`; the page's column is 624 px, its title on the column's left edge.
- **The panel has one row of navigation** (`screens/panel`): its tabs, and a list under them. No tab has tabs of its
  own: where a second row once chose between two views (agents or screens, pull requests or the merge line, this
  project or all), the list holds both, what is over or elsewhere folded at its end (`panel/folds.tsx`). A list takes at
  most one small control that changes what it lists, and only where that earns its place (History's filter). No
  sentence says what a tab or a group is: that is the tab's tooltip, which focus and a screen reader get too. A row is
  its title and where it stands; an id, a branch or a repo is its tooltip's or the opened view's. An empty list is the
  app's one empty state (below). Three stacked rows of switches read as menus to work through before the list (D439).
- **A simple bot's panel is its profile** (`screens/panel/SimplePanel.tsx`), 320 px wide: its bot at 88 px and its name
  centred, settings and Close as round icon buttons in the top row, and one column of groups under quiet labels. Only
  what waits on you is a card, one for each thing asked, and a live screen's picture; everything else is open rows. All
  of it stands on one left edge, 20 px in. The groups show together once the page's first read is in, so none pushes
  another down, and with nothing on it says so in two quiet words.
- **One empty state** (`EmptyState`), wherever a list, a tab or a page has nothing yet, and for an error in the same
  place: centred a third of the way down, a mark (the list's open ring on a tile, or the bot), one headline, one quiet
  line of what will show there (never only "nothing"), and at most the one action that gets out of it. The chat's own
  empty state is the same column, the bot as its mark and the lead's question as its headline.
- **Flush, not floating:** the window is three columns, sidebar, chat and panel, meeting at hairlines. No grey frame
  with rounded sheets set into it, no card around a column. What floats over the app (a dialog, the Settings sheet,
  the palette, the composer island, the top row's glass capsules) is the only thing with lift.
- **One sidebar** (`shell/Sidebar.tsx`, 256 px by default): one hub at a time, its switcher on a line of its own under
  the traffic lights (the web's first line, as tall as the top row beside it) with Search and New bot at its end, two
  round icon buttons in the faint row tint (never a search field: ⌘K opens the same search), then the pins, the bots,
  your sections under quiet labels. A section's label folds it (no chevron at rest, a count and a dot when folded);
  hubs never fold, so folds never stack. A row is its picture, its name in `--text-body` medium and one plain
  `--quiet` line under it, whatever the line says: what waits on you is the dot alone, never a coloured line. The open
  row is a faint tint a step off the sidebar's own tone (`--row-on`), the hovered one half that (`--row-hover`), no
  edge or shadow. The foot is one compact line: your picture, and Connections beside it with a row's look. Your
  picture's menu holds Screens, the Factory, Settings and the sidebar's own view options, and a screen that needs you
  marks your picture. Hubs switch from the switcher, a swipe across the list or ⇧⌘[ / ⇧⌘], so the foot has no marks
  for them. Rows that glide stay transparent: on macOS the sidebar is the window's see-through material, and a solid fill shows as a black box.
- **Menus are one kind** (`Menu`, `ContextMenu`, a `Select`'s list): a hairline and a soft close shadow, compact
  rows with a muted icon, a rounded box under the pointer or the keys, a quiet label over a group, thin separators, a
  shortcut or a tick at a row's end; keys and typeahead move through them.
- **Fields are one kind** (`Input`, `Textarea`, `Select`, a sealed field, a search): 36 px, `field` corners, a clear 1 px
  edge (`--field-border`) and a breath of shadow; focused, the edge darkens and a soft 3 px neutral ring grows round
  it; an error is the danger's edge and ring; disabled is half opacity. Never a fill with a firmer bottom edge.
- **Corners come from one scale** (`--radius-*`, tokens.css), by what a thing is and so how big, never chosen per screen
  (`corners.test.ts` refuses any other value): `xs` 5 px for marks inside text and a checkbox; `sm` 8 px for a button, a
  tab, a menu's row (`item`); `field` 10 px; `md` 10 px for a block inside a card or a bubble; `row` 12 px for a list
  row's hover and selected box; `menu` 12 px; `composer` 14 px; `card` and `group` 16 px for a card in the chat and in
  Settings; `lg` 20 px for a dialog; `sheet` 24 px for the Settings window, and nothing rounder. Nested corners share a
  centre: inner = outer − the gap. From a block up they follow a smoother curve in Chromium, and are plain arcs
  elsewhere. The one exception is a chat bubble (`bubble`, 19 px, its run's inner corners 6 px): the human's call, so a
  one-line bubble is near a capsule and reads as speech. Pills (`pill`) only for what is one by nature: a capsule, a
  pin, an avatar, a dot; never a row, a button or the message box. `bar` 2 px is for what is too small for a step.
- **Cards only where they earn it:** one thing that stands apart from the list around it (what merges now, a PR's
  summary, a floating surface, a Settings list or set of rows by its rule above). Never a card per row, and never a
  card for a lone row.
- **No coloured left edge** on a card, row or callout. A quote or indent rule is a neutral `--hairline`.
  `leftEdges.test.ts` fails on a coloured `border-left`, `border-inline-start` or left-stripe `box-shadow`.
- **Colour is for meaning only:** danger for failure, warning for waiting on you, success for done and at work. A
  state is said in words, coloured and weighted, before it is said with a mark. The accent is neutral (near-black in
  light, the light ink in dark), a switch that's on included (`--switch-on`, `--switch-thumb`); only links are blue.

## Marks

- **Few dots.** A state is a word first. Where a mark helps, use the state glyph (`primitives/StateGlyph`): a 3×3
  dither cell whose shape is the state.
  - working: grain
  - thinking: one lit cell walking the ring
  - waiting on you: a solid block
  - queued: an open ring
  - paused: two bars
  - done: settled to the floor (the bottom row lit)
  - failed: a cross
- One dot is fine where it is the whole message (an unread chat, or one that waits on you in the warning's colour, why
  in its tooltip: the sidebar's rows; a Settings list row whose page has the rest, as a machine's does). Never a dot
  beside a word that already says it.
- A sent message's receipt is a mark beside the bubble, its words in the tooltip: the open ring while the lead hasn't
  taken it, a plain check once it has. Never a sentence under the bubble unless there is something to do.
- **No halo, pulse or glow** on any mark.

## Controls

- **Compact:** segmented controls are 22–28 px tall, `--radius-sm` segments in a `--radius-track` track, the selected
  one `--raised` with a hairline ring and weight 500. The panel's tabs have no track: words, the open one a soft
  `--selected` box.
- **Aligned:** an icon sits beside its word, never above it, and both are centred in the control. An icon's middle is
  on the middle of the line of words beside it (halfway between its x-height and cap height), within 1 px: a row's
  tile on its name's line, an end control on a one-line row's line. Desktop QA's `align` check measures it on every
  screen. A picture (a person's or bot's Avatar) is no icon: its middle is on the middle of the whole block of words
  beside it, one line or several, within 1 px (the `avatar` check); a row's notices sit apart, under the block. A count is bare figures in `--faint` with tabular numerals, on the word's baseline at the same size. No pill.
  A count of agents is the agents at work, the same number on the sidebar's row and the panel's tab; the list under the
  tab has every agent. The chat's band says its agents in words, at work and waiting apart ("5 working 6 waiting"), and
  its card lists every agent still in play, waiting ones too, each with what it does or waits on in a few grey words
  and its live mark (`live/PixelStrip.tsx`): the same two 3×3 marks as in the band, a sweep of light for work and
  two calm bars for a wait, replaced by the agent's recent activity or checks progress when there's data to show.
- **One clock:** a time of day is said as the person's own locale says it (`shared/clock.ts`), "9:02 AM" on a US Mac
  and "09:02" on a British one, the same in the sidebar, the chat and every panel. A Mac's own 24-hour or 12-hour
  switch wins over its locale. Nothing else formats a time.
- **Keys:** a list as long as a conversation is one Tab stop: ↑/↓ move through it, → reaches a row's own actions (a
  bubble's reply and receipt), so Tab never walks every message on its way to the panel (`chat/keys.ts`).

## Motion

- **Snappy:** things arrive fast and stop dead, and nothing floats.
  - `--ease-snap` (`cubic-bezier(0.2, 0, 0, 1)`) for every transition and entrance.
  - `--dur-quick` 140 ms for state changes and hovers.
  - Entrances:
    - a list row: `--dur-row-in` 160 ms, rising `--row-rise` 3 px
    - a chat bubble glides in (`screens/chat/glide.ts`): the conversation moves as one sheet, the new bubble rising
      from behind the composer's island with the rows above it on a critically damped spring (a reply: stiffness 500,
      damping 44.7, mass 1; your send: 650, 51; the last message growing, as a streamed reply's text takes its dots'
      place: 700, 53). One glide at a time, no farther than the rows kept above the viewport. Even during the
      stagger each bubble is readable: it fades from 60% to full opacity over its first
      `--dur-enter` 100 ms (`--ease-out`), a reply's bubbles 50 ms apart; it never moves or scales on its own. A
      streamed reply enters once, as the lead starts writing. The list runs on behind the glass island to the
      window's edge. The island growing with your words doesn't glide: the last message moves up with the pill in
      the same frame. Scrolled up, nothing glides.
  - Never scale text.
- **Loops step on one beat, except for the bot below.** While something live is on screen, `ui/lib/beat` advances
  every 120 ms (24 beats) and hands each loop the beat to write onto its own elements, so every loop steps together
  and the page draws only on a beat. A running CSS animation would draw a frame every vsync, which keeps a key press
  waiting for the next one.
  - A beat restyles only what changes: a glyph sets `data-lit` on the cells whose light changes, a scan or band takes
    the beat as `data-step`. Nothing on `:root` changes per beat (it carries `data-beat` while the beat runs), so a
    beat's frame with 20 agents at work is about 1 ms of main thread, not 5.
  - Grain (working): each cell of the glyph flicks on a beat or two at a time, in one of four phases.
  - Walk (thinking): one cell steps round the ring, a beat a step (960 ms round).
  - Sweep (the agents pill's working mark, `live/PixelStrip.tsx` `AgentMark`): a band of light two diagonals wide
    crosses the glyph's cells, a diagonal a beat (720 ms). This mark alone eases between beats: a cell lights over one
    beat and fades over two, on the compositor, so the light glides. Its waiting twin is paused's two bars, one row of
    them dipping top to bottom once a loop (2.9 s). Neither restarts when a count changes, and at zero each keeps its place, dim and still.
  - Scan (words being made, `[data-sweep]` in `base.css`): a narrow band of 2 px dither steps across the words, then
    rests. The train's CI band is the same.
  - Dots (the lead writing): three square cells lit in turn, two beats each.
  - The beat **keeps its tempo while you type, click or scroll.** It steps on the clock; a step a long task held late
    lands on the beat the clock is on, so the loops never slow down. A key, click or wheel within 30 ms of a step,
    before or after, takes the step onto its own frame: while you type, the beat draws no frame of its own for a key to wait out.
  - A new loop is CSS keyed on `data-step` plus `useBeatRef(live)` on its element, or `useBeat(live, step)` writing
    only what changes; never `animation: … infinite`.
- **The bot also moves off the beat** (D377, `primitives/Bot`, `lib/botLife`): one character for every
  project without a picture, whose motion says its state (idle, thinking, working, needs you, done, an error). Its
  channels are springs at the display's rate, so a state change blends from wherever it is. It draws frames only while
  it's on screen, the window is visible and focused, and it moves: idle bots in a list take turns for a blink or a
  glance, one every 1.6 to 3.6 s, and only a bot in a live state keeps moving. A frame is drawn only once its outline
  has moved a quarter of a device pixel: the clock looks ahead on a copy of the rig and sleeps until then, rather than
  waking every display frame (a 60 fps loop for six bots was 15% of a core at rest). Out of focus every bot settles into
  its still pose, as with reduced motion, and so does the beat. While you type every bot holds still (its clock stops) until
  1.2 s after the last key, so a key press never waits on its frame. With reduced motion each state settles into its
  still pose. It has no circle: the body alone, in one calm slate, is the picture, cropped to fill its box, and its hops
  and slumps reach past it, so nothing that holds it clips it (pictures and initials stay round). Below 44 px as drawn
  (a 36 px box draws it at 45) it uses larger eyes, 0.8 of the body motion and no glow.
  It's drawn on a canvas, never as SVG rewritten each frame: every new transform or path left style garbage that
  only a major GC frees, 60 MB of the renderer for three moving bots.
- **The working row's words also move off the beat** (`chat/Shimmer`): a light passes through "Thinking" and the row's
  other words while the bot is at it, from the row's `--quiet` up to `--text` and back, never fainter than at rest. It is
  a gap in a veil of the page's colour over the words, so one `transform` moves, 30 steps a second, on the compositor.
  Each pass takes about 0.9 s and they come 2.7 s apart, all on one clock: new words come in under the light
  where it is, nothing restarts, and between lights no frame is drawn. None starts while you type, with the window out
  of focus, with reduced motion, under a modal, or where Chromium composites without a GPU (each step would draw the
  window again on the CPU): there the words are still, in `--quiet`. Only what the row does shimmers: never a time, a
  reason it is held or failed, the bot, or a loading outline.
- **Only what is live moves, and only while it is live:** an agent at work, the lead thinking, a PR in CI, the lead
  writing.
  - Waiting, queued, paused, done and failed are still (but for the slow dip of the agents pill's waiting mark).
  - An ending wipes its shape in once, cell by cell, and only when it happens while you look (`lib/arrival`): not on
    first showing, and not when a virtual list mounts a row on scroll.
  - A glyph morphs, cell by cell, when its state changes.
- **Only `transform` and `opacity` change**, so nothing reflows (and the clip and mask of a sidebar row mid-glide,
  below, which only repaint it). Closing a menu, popover or dialog is instant. A row leaving a list fades in place for 140 ms
  (`lib/leaving`), then the gap closes.
- **The sidebar and the panel slide** from the window's edge as their toggle opens or closes them, already at their
  own width, as a transition, so a toggle mid-way turns back from where it is. The sidebar comes in over `--dur-base`
  (180 ms) and goes over `--dur-fast` (120 ms), `--ease-out`. The panel takes its own spring, `--ease-panel` (no
  overshoot), 280 ms in and 220 ms out, and the chat beside glides on the same curve from where it was. The frame lays
  out once, at the toggle: the chat's text rewraps once, in that frame, and nothing lays out mid-way; a side going out
  is drawn over its edge until it has gone (`AppFrame`). Another screen bringing or taking one swaps it at once.
- **A row you drag** (`lib/reorder`) lifts after 4 px: raised a step with a small soft shadow, never scaled, it rides
  the pointer. The rows it passes slide aside over `--dur-base` to open its gap; let go, the list takes the order in
  that frame and the row glides from where it was let go into its slot over the same, `--ease-out`, its shadow fading as
  it lands (FLIP: every row is put back where it was on screen and glides to its new place, so none is ever anywhere
  else; another desktop's move mid-glide turns them toward their newer places). Near a scrolling list's top or bottom
  (48 px) the list scrolls, easing in (squared) to 14 px a frame at the edge, and the lifted row stays under the
  pointer. As on iOS and macOS it waits for the pointer to head 6 px for that edge, or rest near it 500 ms. Esc glides
  it back. ⌥↑ / ⌥↓ move a focused row, gliding the same way. A grid (the sidebar's pins) works the same both ways: the
  cell drops on the one nearest its centre, the cells it passes step one place back in reading order, and ⌥← / ⌥→
  move a focused cell, ⌥↑ / ⌥↓ a row. With reduced motion nothing glides: the rows step aside and the drop lands at
  once.
- **The sidebar's one kinetic moment:** a chat with new activity glides to its place on `--ease-spring` over
  `--dur-spring` (360 ms), a critically damped spring sampled into `linear()`: from rest, settling without overshoot.
  A row climbing passes over the rows it overtakes on the sidebar's own tone (`data-gliding="up"`); over the window's
  material on macOS, which no tone of the page's matches, it paints none. No frame draws two rows' words on each other
  either way, because the glide cuts what is under (`lib/reorder`, `cuts`): of any two rows that cross, the one drawn
  under is masked where the other is (a row let go is over every other, a climbing one over the rest, and of two alike
  the lower in the list), however many cross in one place; and a section's rows unfolding (or a new chat) are clipped
  under the upper edge of the rows going down to make room, the space above those kept. The cuts run on the glide's
  own spring and time, so they stay on their rows, and are gone when it lands; nothing fades and a row at rest is never
  cut. Nothing moves while the pointer is over the list; what changed takes its place once it leaves. A pin dragged
  or moved with the keyboard lands on the same spring.
- **Reduced motion:** no beat, so no loops, and entrances are a plain fade (a chat bubble 200 ms on `--ease-snap`,
  your send 140 ms, the list taking its new place at once). Each state keeps a still shape of its own
  (working is a diamond on a dim field, thinking the ring's top row).
- **Cost:** no beat while the window is hidden or with reduced motion. Check a change that adds a loop with `pnpm perf`
  against main.
- **Never:** gradient blobs, rainbow or soft shimmer (but for the working row's words, above; loading outlines stay
  still), confetti, sparkles, bouncing or overshooting easings.
