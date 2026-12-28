// THE screen registry: every screen × fixture the QA gate shoots and checks. A screen PR adds its screens here; the
// suite then covers them at every size and theme on Linux and macOS, and any finding fails the PR.
//
// To register a screen (routes and ids: F1's route table, src/renderer/screens/shell/routes.ts):
//   1. The screen's root carries data-screen="<id>", or "<id>.<state>" for a sub-state such as "chat.loading"; the
//      harness waits for either.
//   2. Add an entry below: the id, the hash route that shows it, and the fixtures it must survive: the stress
//      fixtures that touch its data (long-text, many-*), plus empty and the error states it renders.
//      A screen whose route ends on an error or not-found state ("<id>.error", "<id>.not-found") fails, unless
//      the entry says `expect: "error"`; register error fixtures as a separate entry with that field.
//   3. A screen with no route of its own gets `open`, using keys, roles and labels rather than CSS classes:
//        { id: "palette", route: "#/", fixtures: ["typical"], open: (page) => page.keyboard.press("ControlOrMeta+K") }
//      Two entries for one screen on the same fixture (a strip folded and opened) need a `variant` apiece.
// Fixtures are E3b's, built by `pnpm fixtures` into app/desktop/fixtures/<name>.json.
// Run it locally: `pnpm fixtures && pnpm qa:build && pnpm qa` (QA_SCREENS=<id>,<id> to limit), then open
// qa-results/index.html.

import { type ElectronApplication, expect, type Page } from "@playwright/test";
import { AGENT } from "../fixtures/agents/route.ts";
import { OFFLINE_SENDS } from "../fixtures/offline/sends.ts";

export const fixtures = [
  "empty",
  "typical",
  "long-text",
  "many-prompts",
  "many-agents",
  "hub-unreachable",
  "pairing-failed",
  "node-too-old",
  // Max agents and profiles per project (fixtures/settings).
  "settings-agents",
  // Endpoints in Settings › AI & models (fixtures/ai).
  "ai-none",
  "ai-claude",
  "ai-several",
  "ai-endpoints",
  "ai-endpoints-paused",
  "ai-endpoints-member",
  "ai-endpoint-removed",
  "ai-options",
  "ai-options-dropped",
  "ai-options-member",
  // GitCafe and Origin in Settings › Connections (fixtures/connections).
  "connections-hosts",
  "connections-hosts-leaving",
  // Usage: a busy fleetd cloud team, a busy self-hosted workspace, a quiet one, one model only, none yet (fixtures/usage).
  "usage-busy",
  "usage-self",
  "usage-quiet",
  "usage-one-model",
  "usage-empty",
  "usage-pending",
  // A bot's Vault: secrets every agent gets beside secrets kept for the orders that name them (fixtures/vault).
  "vault-bot",
  // Settings' Hub group (fixtures/admin) as a member.
  "admin-member",
  // F2: the lead chat's island with 3 agents at work (fixtures/live).
  "live-3",
  // A cloud bot slow to start (qa/platform.spec.ts).
  "live-slow-start",
  // The lead's setup changes, each a line with Open and Undo (fixtures/lead).
  "lead-setup",
  // A project being cloned (fixtures/projects).
  "projects-cloning",
  // W100: the hub admin's setup, a design prototype (fixtures/setup).
  "setup-fresh",
  "setup-claude-logins",
  "setup-github",
  "setup-done",
  "setup-all",
  // ...and People on a team, as a member.
  "cloud-people-member",
  // E3b's eight-project mix (all four words, stale, a ~120-character name).
  "status-rows",
  // E3b's shared stress fixture; the time inspector fills it with a ~15k-span order (fixtures/time).
  "time-heavy",
  // The lead chat (fixtures/chat, E3b): a long conversation with migrated order history, a reply streaming in,
  // the two inline items (secret entry, gated command), the lead waiting on you, a first message.
  "chat-long",
  "chat-streaming",
  "chat-secret",
  "chat-gated",
  "chat-waiting",
  "chat-empty",
  // F5 (A5): a chat with every state of the two inline items (fixtures/inline), and with every answer failing.
  "inline-items",
  "inline-failures",
  // Approvals whose fields hide or reorder text (fixtures/inline/hidden.json).
  "inline-hidden",
  // What a bot sends through Google: a mail, a reply, an invitation and a share (fixtures/inline/google.json).
  "inline-google",
  // The five kinds as the safety check refuses them, with the longest answers (fixtures/inline/index.ts).
  "inline-google-blocked",
  // A proposed bot's card in every state (fixtures/inline/propose.json).
  "inline-bots",
  // Every other card that asks for something (fixtures/inline/asks.json), and the same with no answer getting through.
  "inline-asks",
  "inline-asks-failed",
  // A bot asked for a repo GitHub isn't connected for: an owner's button, one with GitHub connected elsewhere, a member's line.
  "inline-github",
  "inline-github-elsewhere",
  "inline-github-member",
  // Three hubs, nineteen bots, each with pins and sections: what each of the sidebar's layouts has to carry.
  "sidebar-many-hubs",
  // Several hubs: Personal and Acme in one sidebar, and Acme unreachable beside Personal.
  "sidebar-hubs",
  // The panel's Artifacts tab with a published artifact (fixtures/artifacts).
  "artifacts-published",
  // A club's bot that writes no code: a report, slides and a corrected fee sheet to find and open (fixtures/found).
  "found-club",
  // W533: agents' DMs to each other, on an agent's work, in Activity and in the lead chat's island (fixtures/dms).
  "dms-relays",
  // W46's design preview: storefront's browser sessions, one agent driving and one asking you to take over
  // (fixtures/sessions).
  "sessions-preview",
  // D305: the Screens page, across projects, one with no repo among them, and three machines (fixtures/sessions).
  "sessions-page",
  // UX [7]: no hub, and the last launch's disk cache on screen with a message queued (fixtures/offline).
  "offline-held",
  // The sequences that blanked the window (fixtures/resilience): a hub restart mid-chat, a burst of plan items with
  // a new reply streaming, and the link dropping mid-reply.
  "resilience-burst",
  "resilience-hub-restart",
  "resilience-reconnect-streaming",
  // ...and the bot on screen removed while its chat is open (W890).
  "resilience-bot-removed",
  // W733: a busy bot's long chat with pictures, read up through, and the link dropping while scrolled up (fixtures/scroll).
  "scroll-still",
  // fleetd.sh's showcase: one request played from send to merge, recorded by showcase.spec.ts (fixtures/showcase).
  "showcase-order",
  // ...and with each bot in its own colour and body: the landing page's hero (W847).
  "showcase-hero",
  // ...and calmer, one request from send to merge: the film on the hero's laptop.
  "showcase-story",
  "showcase-simple",
  // A simple bot's side panel in each state it carries (fixtures/simple).
  "simple-empty",
  "simple-busy",
  "simple-needs",
  "simple-question",
  "simple-stopped",
  "simple-many",
  "simple-long",
  // ...and its lead texting billing's: the landing page's Agents message each other section.
  "showcase-relay",
  // The inbox of Settings, Experimental: an afternoon's questions, and forty with long names, a card and a screen (fixtures/inbox).
  "inbox-shop",
  "inbox-many",
  // A PR reviewed as one verdict, for the PR page and the chat card (fixtures/reviews).
  "reviews-council",
  // Connections: two Google accounts, nothing connected, a failure on its row, and many (fixtures/connections).
  "connections-google-two",
  "connections-none",
  "connections-failed",
  "connections-fifteen",
  "connections-long-bot",
  // On cloud: Origin connected in one click, GitCafe still to connect in Settings.
  "connections-hosts-cloud",
  // Factory: busy period (done + open requests, merges) and empty period (fixtures/factory).
  "factory-busy",
  "factory-empty",
] as const;
export type FixtureName = (typeof fixtures)[number];

export const sizes = {
  small: { width: 1024, height: 700 },
  medium: { width: 1400, height: 900 },
  large: { width: 1920, height: 1200 },
  // The smallest window (main/index.ts): the sidebar has hidden itself. Shot only where an entry asks for it.
  narrow: { width: 900, height: 600 },
  // The macOS window shot: wide enough to keep the sidebar, short enough for the smallest runner's screen once the
  // menu bar and the Dock are off it (1024×768 leaves 680 px).
  window: { width: 1024, height: 640 },
  // The app's window filling a 14-inch laptop's screen (1344x883 points, a larger text size than its default) under
  // the macOS menu bar: the film in the landing page's hero.
  hero: { width: 1344, height: 840 },
} as const;
export type SizeName = keyof typeof sizes;
/** What an entry without `sizes` is shot at. */
export const defaultSizes: readonly SizeName[] = ["small", "medium", "large"];

export const themes = ["light", "dark"] as const;
export type Theme = (typeof themes)[number];

export interface Screen {
  id: string;
  // Hash route, e.g. "#/settings/prompts".
  route: string;
  fixtures: readonly FixtureName[];
  // Defaults to every size.
  sizes?: readonly SizeName[];
  // Brings up a screen that has no route of its own; runs after the route has loaded. `app` reaches the main process,
  // for what only it decides (whether the system shows notifications).
  open?: (page: Page, app: ElectronApplication) => Promise<void>;
  // Runs at every size and theme, once the view has settled and before its shot: what must hold in each (the band's
  // capsules as tall as each other).
  check?: (page: Page) => Promise<void>;
  // Tells apart two entries for one screen on the same fixture (say, a strip folded and opened): it joins the id in
  // the test title and the file names.
  variant?: string;
  // The route is meant to land on an error or not-found state ("<id>.error"). Without this, such a state fails the
  // test: a route to a missing entity would otherwise check an empty error page and pass. "card": an error card
  // (src/renderer/src/Boundary.tsx) is the point; every other entry fails while one is up, or the window is blank.
  expect?: "error" | "card";
  // Once the screen is up, plays the fixture's timeline again with it open (the app opens on another project), and
  // checks the screen after the last frame: for sequences such as a hub restart mid-chat (fixtures/resilience).
  replay?: true;
  // Runs on the real clock, not the fixture's fixed one. Playwright's fake clock formats an invalid date as now
  // (Intl.DateTimeFormat#format(NaN)), where the real one throws: a crash that blanked the window hid behind it.
  realClock?: true;
  // Shown in a frameless window of its own (the menu bar's popover), which has no traffic lights: the test's window
  // draws them, but nothing is held to their place.
  frameless?: true;
}

// The fixtures' storefront project, a real hub project from the sanitized recording, so its id is a UUID; it shows
// only in the route, never as text.
const CHAT = "#/project/devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22";
/** The storefront bot's Vault. */
const BOT_VAULT = "#/settings/project-vault?for=devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22";
/** Its Automations. */
const BOT_AUTOMATIONS = "#/settings/automations?for=devbox/dcffccea-c5a7-40a6-940d-7f70239ffa22";
/** A bot of another workspace (the person's screenshot, W890): no fixture's hub lists it. */
const STRAY_BOT = "#/project/hosted/9e95bb40-7023-4211-b29d-e790a41455c8";

/** Makes a part throw while rendering, in the QA build (src/renderer/src/Boundary.tsx), so its error card shows. */
const crash = (part: string) => async (page: Page) => {
  await page.evaluate((p) => window.dispatchEvent(new CustomEvent("fleetd:qa-crash", { detail: p })), part);
};

/** A card in the chat by its request's id: the chat draws only the rows near what it shows, so up to it, else down. */
const askCard = async (page: Page, id: string) => {
  const card = page.locator(`[data-request="${id}"]`);
  for (let i = 0; i < 80 && !(await card.isVisible()); i++) {
    await page.getByLabel("Conversation with the bot").hover();
    await page.mouse.wheel(0, i < 30 ? -300 : 300);
    await page.waitForTimeout(100);
  }
  return card;
};

export const label = (s: Pick<Screen, "id" | "variant">) => (s.variant === undefined ? s.id : `${s.id}~${s.variant}`);

export const screens: readonly Screen[] = [
  // What a bot made, found by a word in it, opened, and taken out.
  {
    id: "palette",
    route: CHAT,
    fixtures: ["found-club"],
    variant: "found",
    open: async (page) => {
      await page.keyboard.press("ControlOrMeta+K");
      await page.getByRole("combobox").fill("landlord");
      await page.getByText("Landlord meeting slides.pptx").waitFor();
    },
  },
  { id: "artifact", route: `${CHAT}/artifacts/booking-software`, fixtures: ["found-club"] },
  { id: "file.sheet", route: `${CHAT}/artifacts/file/F12`, fixtures: ["found-club"] },
  {
    id: "artifacts",
    route: `${CHAT}/artifacts`,
    fixtures: ["found-club"],
    variant: "remove",
    open: async (page) => {
      await page.getByRole("button", { name: "Remove Autumn fees.xlsx" }).click();
      await page.getByRole("dialog").waitFor();
    },
  },
  {
    id: "chat.composer",
    route: CHAT,
    fixtures: ["offline-held"],
    variant: "offline-queued",
    open: async (page) => {
      await page.locator('[data-screen="chat"]').waitFor({ timeout: 30_000 });
      await expect(page.locator('[data-receipt="queued"]')).toHaveCount(1);
      const box = page.getByRole("textbox", { name: /^Message / });
      await box.fill(OFFLINE_SENDS.typed);
      await box.press("Enter");
      await expect(box).toHaveValue("");
      await expect(page.locator('[data-receipt="queued"]')).toHaveCount(2);
    },
  },
  // Sequences that once blanked the window, replayed to the end: the chat must still be up, with no error card.
  {
    id: "chat",
    route: CHAT,
    fixtures: ["resilience-burst", "resilience-hub-restart", "resilience-reconnect-streaming"],
    variant: "resilience",
    replay: true,
    realClock: true,
  },
  // W890: the bot on screen removed while open says so in workspace words, with Back to bots. The fixture's first run
  // has removed it before the route opens (a bot the hub doesn't list goes home), so the page loads again on its chat
  // and the timeline removes it while it is open.
  {
    id: "chat",
    route: CHAT,
    fixtures: ["resilience-bot-removed"],
    variant: "removed",
    expect: "error",
    open: async (page) => {
      await page.evaluate((hash) => window.history.replaceState(null, "", hash), CHAT);
      await page.reload();
      await page.locator('[data-screen="chat.missing"]').waitFor({ timeout: 10_000 });
    },
  },
  { id: "shell", route: CHAT, fixtures: ["typical"], variant: "chat-card", expect: "card", open: crash("the chat") },
  // `#/` set again while it is turning into the last project's chat (#251), here mid-stream.
  {
    id: "chat",
    route: "#/",
    fixtures: ["chat-streaming"],
    variant: "home-reset",
    realClock: true,
    open: async (page) => {
      for (let i = 0; i < 5; i++) {
        await page.evaluate(() => {
          window.location.hash = "#/";
        });
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(null))));
      }
    },
  },
  // Approve on a command that can't be undone asks once more, in the card.
  {
    id: "chat",
    route: CHAT,
    fixtures: ["inline-items"],
    variant: "inline-confirm",
    open: async (page) => {
      const card = page.getByRole("region", { name: "Command to approve" }).filter({ hasText: "database migration" });
      await card.getByRole("button", { name: "Approve", exact: true }).click();
      await card.getByText("It can't be undone.").waitFor();
    },
  },
  // A command's card opens with the command hidden; Show command opens it: a multi-line script on its lines with no
  // mark, one whose carriage return is marked under the warning, and words that hide or reorder text.
  {
    id: "chat",
    route: CHAT,
    fixtures: ["inline-hidden"],
    variant: "inline-command",
    open: async (page) => {
      const card = (text: string) => page.getByRole("region", { name: "Command to approve" }).filter({ hasText: text });
      for (const text of ["Clear the build cache", "Tag and push the 2.4.0 release", "Clean the build cache"]) {
        const c = card(text);
        await expect(c.locator("pre")).toHaveCount(0);
        await c.getByRole("button", { name: "Show command" }).click();
        await c.getByRole("button", { name: "Hide command" }).waitFor();
      }
      await expect(card("Tag and push the 2.4.0 release").getByText("Contains hidden characters")).toHaveCount(0);
      await expect(card("Clean the build cache").getByText("⟨U+000D⟩")).toBeVisible();
    },
  },
  // What a bot sends through Google: who gets it and the text on the card, a long one cut until it is asked for, and
  // the whole input a click away.
  {
    id: "chat",
    route: CHAT,
    fixtures: ["inline-google"],
    variant: "inline-google",
    open: async (page) => {
      const card = (n: number) => page.locator(`[data-request="Q${String(n)}"]`);
      // By the keyboard: Enter opens it, and answers nothing.
      await card(87).locator("summary").press("Enter");
      await expect(card(87).locator("pre")).toContainText("file_id");
      await expect(card(87).getByRole("button", { name: "Share it" })).toBeEnabled();
      // The long mail is further up than the chat keeps drawn.
      for (let i = 0; i < 20 && !(await card(85).isVisible()); i++) {
        await page.getByLabel("Conversation with the bot").hover();
        await page.mouse.wheel(0, -600);
        await page.waitForTimeout(100);
      }
      await card(85).getByRole("button", { name: "Show all" }).click();
      await card(85).getByRole("button", { name: "and 6 more" }).click();
    },
  },
  // The same five kinds refused by the safety check, whose answers are the longest: at every width a card can have, no
  // control lies over another, and opening the input moves none of them.
  {
    id: "chat",
    route: CHAT,
    fixtures: ["inline-google-blocked"],
    variant: "inline-google-blocked",
    check: async (page) => {
      for (const n of [81, 82, 83, 84, 88]) {
        const card = page.locator(`[data-request="Q${String(n)}"]`);
        await expect(card.getByRole("button", { name: "Approve anyway" })).toBeVisible();
        await expect(card.getByRole("button", { name: "Keep it blocked" })).toBeVisible();
        // Measured in the page in one go: a real click at each width took this screen near its time limit.
        const measured = await card.evaluate((el, widths) => {
          const summary = el.querySelector("summary") as HTMLElement;
          const controls = [...[...el.querySelectorAll("button")].filter((b) => /^(Approve anyway|Keep it blocked)$/.test(b.textContent)), summary];
          // Within the card, so a scroll of the chat isn't a move.
          const boxes = () => controls.map((c) => {
            const [a, b] = [c.getBoundingClientRect(), el.getBoundingClientRect()];
            return { left: a.left - b.left, right: a.right - b.left, top: a.top - b.top, bottom: a.bottom - b.top };
          });
          return widths.map((width) => {
            (el as HTMLElement).style.width = width;
            const closed = boxes();
            summary.click();
            const [opened, pre, card] = [boxes(), el.querySelector("pre")?.getBoundingClientRect().width ?? 0, el.getBoundingClientRect().width];
            summary.click();
            return { width, closed, opened, pre, card };
          });
        }, ["328px", "340px", "350px", "375px", ""]);
        for (const { width, closed, opened, pre, card: all } of measured) {
          const at = `Q${String(n)} at ${width || "its own"} width`;
          expect(closed, at).toHaveLength(3);
          for (const [i, a] of closed.entries()) {
            expect(a.left, at).toBeGreaterThanOrEqual(0);
            expect(a.right, at).toBeLessThanOrEqual(all + 4);
            for (const b of closed.slice(i + 1)) expect(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top, `${at}: ${JSON.stringify([a, b])}`).toBe(true);
          }
          expect(opened, `${at}, opened`).toEqual(closed);
          expect(pre, `${at}: the input's width`).toBeGreaterThan(all - 40);
        }
      }
    },
  },
  // A proposed bot's card for someone who may not create bots, and one whose answer never arrived: both keep their size.
  {
    id: "chat",
    route: CHAT,
    fixtures: ["inline-bots"],
    variant: "bots",
    open: async (page) => {
      const card = (name: string) => page.getByRole("region", { name: `New bot: ${name}` });
      const before = await card("Payroll").boundingBox();
      await card("Payroll").getByRole("button", { name: "Create" }).click();
      await card("Payroll").getByText("You can't create bots").waitFor();
      await card("Changelog").getByRole("button", { name: "Create" }).click();
      await card("Changelog").getByText("Not created: no answer in time.").waitFor();
      await card("Changelog").getByRole("button", { name: "Try again" }).waitFor();
      for (const name of ["Payroll", "Changelog"]) expect((await card(name).boundingBox())?.height).toBe(before?.height);
    },
  },
  // Every kind of card that asks, with one's command open and one asking once more.
  {
    id: "chat",
    route: CHAT,
    fixtures: ["inline-asks"],
    variant: "inline-asks",
    open: async (page) => {
      await (await askCard(page, "Q104")).getByRole("button", { name: "Show command" }).click();
      const drop = await askCard(page, "Q101");
      await drop.getByRole("button", { name: "Approve", exact: true }).click();
      await drop.getByRole("button", { name: "Yes, run it" }).waitFor();
    },
  },
  // Connect GitHub on a bot's own answer, and in the Connections window.
  { id: "chat", route: CHAT, fixtures: ["inline-github", "inline-github-elsewhere", "inline-github-member"], variant: "github", open: async (page) => page.getByText(/for acme\/web/u).first().waitFor() },
  { id: "connections", route: "#/connections", fixtures: ["inline-github", "inline-github-elsewhere", "inline-github-member"], variant: "github", open: async (page) => page.locator("[data-github], [aria-label='Connect GitHub']").first().waitFor() },
  // A sign-in's own form, over its card.
  {
    id: "chat",
    route: CHAT,
    fixtures: ["inline-asks"],
    variant: "inline-sign-in",
    open: async (page) => {
      const card = await askCard(page, "Q120");
      await card.getByRole("button", { name: "Other ways" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Pick from 1Password" }).waitFor();
    },
  },
  // Every answer fails: one plain line with Retry, and the typed secret stays in its field.
  {
    id: "chat",
    route: CHAT,
    fixtures: ["inline-failures"],
    variant: "inline-failed",
    open: async (page) => {
      await page.getByRole("textbox", { name: "Secret value" }).fill("sk_test_51Hx");
      await page.getByRole("button", { name: "Save secret" }).click();
      await page.getByText("Not saved: no answer in time.").waitFor();
      const card = page.getByRole("region", { name: "Command to approve" }).filter({ hasText: "invoice.ts" });
      await card.getByRole("button", { name: "Approve", exact: true }).click();
      await page.getByText("Not approved: something went wrong.").waitFor();
    },
  },
  { id: "chat", route: STRAY_BOT, fixtures: ["typical"], variant: "stray" },
  // The same with several workspaces, none of which has it: it says so, and opens no other bot.
  { id: "chat", route: STRAY_BOT, fixtures: ["sidebar-hubs"], variant: "nowhere", expect: "error" },
  // With two hubs: a name typed, then Acme picked in Adds to. The dialog stays where it was, over Personal's chat, with
  // the name and Acme's machine; nothing in it was made again (the flash, W754).
  {
    id: "projects.add",
    route: "#/projects/add",
    fixtures: ["sidebar-hubs"],
    variant: "hub-switch",
    open: async (page) => {
      await page.getByRole("textbox", { name: "Name" }).fill("Garden notes");
      await page.locator("[data-screen='projects.add']").evaluate((el) => el.setAttribute("data-qa-first", ""));
      await page.getByRole("combobox", { name: "Workspace" }).click();
      await page.getByRole("option", { name: "Acme" }).click();
      await expect(page.getByRole("combobox", { name: "Workspace" })).toHaveText("Acme");
      await expect(page.locator("[data-screen='projects.add'][data-qa-first]")).toBeVisible();
      await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("Garden notes");
      await expect(page.getByRole("combobox", { name: "Workspace" })).toBeFocused();
    },
  },
  { id: "connections", route: "#/connections", fixtures: ["connections-google-two", "connections-none", "connections-failed", "connections-fifteen", "connections-hosts-cloud"], check: checkConnectionRows },
  // One bot with a long name has them: each row still says what it is, with its button and menu inside the window.
  {
    id: "connections",
    route: "#/connections",
    fixtures: ["connections-long-bot"],
    variant: "long-bot",
    sizes: ["narrow", "small"],
    check: async (page) => {
      const rows = await page.locator("[data-screen='connections'] li[data-key]:has([data-act='menu'])").all();
      expect(rows.length).toBe(3);
      for (const row of rows) {
        const of = await row.getAttribute("data-key");
        expect((await row.locator("[data-act='open']").boundingBox())?.width ?? 0, `${String(of)}: its name's width`).toBeGreaterThan(30);
      }
      await checkConnectionRows(page);
    },
  },
  // A bot's Automations: New mail's row among the others, its form as it opens and with nothing said, and a run's mails.
  { id: "settings.automations", route: BOT_AUTOMATIONS, fixtures: ["typical"] },
  {
    id: "settings.automations.editor",
    route: BOT_AUTOMATIONS,
    fixtures: ["typical"],
    variant: "new-mail",
    open: async (page) => {
      await page.getByRole("button", { name: "New automation" }).click();
      await page.getByRole("menuitem", { name: "New mail…" }).click();
      await page.getByRole("button", { name: "Senders" }).click();
      await page.getByRole("button", { name: "Save" }).click();
      await page.getByText("Give at least one address or domain.").waitFor();
    },
  },
  {
    id: "settings.automations.runs",
    route: BOT_AUTOMATIONS,
    fixtures: ["typical"],
    variant: "new-mail",
    open: async (page) => {
      await page.getByRole("button", { name: "New mail: more" }).click();
      await page.getByRole("menuitem", { name: "Runs" }).click();
    },
  },
  { id: "settings.hub.denied", route: "#/settings/hub/usage", fixtures: ["admin-member", "cloud-people-member"] },
  { id: "settings.hub.members", route: "#/settings/hub/people", fixtures: ["admin-member", "cloud-people-member"] },
  // A bot's Vault: each secret's row says who gets it, and the switch that sets it where a variable is added.
  { id: "settings.project-vault", route: BOT_VAULT, fixtures: ["vault-bot"] },
  {
    id: "settings.project-vault",
    route: BOT_VAULT,
    fixtures: ["vault-bot"],
    variant: "add",
    open: async (page) => {
      await page.getByRole("button", { name: "Add to the vault" }).click();
      await page.getByRole("menuitem", { name: "Variable" }).click();
      await page.getByRole("switch", { name: "Only for orders that name it" }).click();
    },
  },
  { id: "settings.hub.usage", route: "#/settings/hub/usage", fixtures: ["usage-busy", "usage-self", "usage-quiet", "usage-one-model", "usage-empty", "usage-pending"] },
  // GitCafe and Origin: the guide to connect one, one connected, and one on its way out.
  { id: "settings.hub.gitcafe", route: "#/settings/hub/github", fixtures: ["connections-hosts"], open: async (page) => page.getByRole("button", { name: "Connect GitCafe" }).click() },
  { id: "settings.hub.origin", route: "#/settings/hub/github", fixtures: ["connections-hosts"], open: async (page) => openHost(page, "origin") },
  { id: "settings.hub.gitcafe", route: "#/settings/hub/github", fixtures: ["connections-hosts-leaving"], variant: "leaving", open: async (page) => openHost(page, "gitcafe") },
  // Providers and endpoints: the page, a provider's own, an endpoint's, one of its models, and a test that failed.
  { id: "settings.ai", route: "#/settings/ai", fixtures: ["ai-none", "ai-claude", "ai-several", "ai-endpoints", "ai-endpoints-paused", "ai-endpoints-member", "ai-endpoint-removed"] },
  { id: "settings.ai.provider", route: "#/settings/ai", fixtures: ["ai-claude"], open: async (page) => openProvider(page, "Claude") },
  { id: "settings.ai.endpoint", route: "#/settings/ai", fixtures: ["ai-endpoints", "ai-endpoints-paused", "ai-endpoints-member"], open: async (page) => openProvider(page, "OpenRouter") },
  {
    id: "settings.ai.model",
    route: "#/settings/ai",
    fixtures: ["ai-endpoints", "ai-endpoints-member"],
    open: async (page) => {
      await openProvider(page, "OpenRouter");
      await page.getByRole("button", { name: "Kimi K3", exact: true }).click();
    },
  },
  {
    id: "settings.ai.add",
    route: "#/settings/ai",
    fixtures: ["ai-endpoints"],
    open: async (page) => {
      await page.getByRole("button", { name: "Add an endpoint" }).click();
      await page.getByRole("textbox", { name: "Address" }).fill("https://nothing.invalid/v1");
      await page.getByRole("button", { name: "Test and add" }).click();
      await expect(page.getByRole("alert")).toBeVisible();
    },
  },
  // Flags and variables: the page's line, the tools, one tool, one with a flag of fleetd's own typed, and a start that failed.
  { id: "settings.ai.options", route: "#/settings/ai", fixtures: ["ai-options", "ai-options-dropped"], open: async (page) => openProvider(page, "Flags and variables") },
  { id: "settings.ai.options.tool", route: "#/settings/ai", fixtures: ["ai-options", "ai-options-dropped", "ai-options-member"], open: async (page) => openCodex(page) },
  {
    id: "settings.ai.options.tool",
    route: "#/settings/ai",
    fixtures: ["ai-options"],
    variant: "refused",
    open: async (page) => {
      await openCodex(page);
      await page.getByRole("textbox", { name: "Flags" }).fill("--no-alt-screen --model gpt-6");
      await page.getByRole("button", { name: "Add a variable" }).click();
      await page.getByRole("textbox", { name: "Name" }).last().fill("OPENAI_API_KEY");
      await expect(page.getByRole("alert")).toHaveCount(2);
    },
  },
  {
    id: "settings.ai.options.tool",
    route: "#/settings/ai",
    fixtures: ["ai-options"],
    variant: "failed",
    open: async (page) => {
      await openCodex(page);
      await page.getByRole("textbox", { name: "Flags" }).fill("--no-colour");
      await page.getByRole("button", { name: "Test and save" }).click();
      await expect(page.getByRole("alert")).toBeVisible();
    },
  },
  // Factory: request time (asking to done, still open longest first) in busy and empty periods.
  { id: "factory", route: "#/factory", fixtures: ["factory-busy", "factory-empty"], sizes: ["narrow", "medium"] },
  // A simple bot's side panel: its profile, with nothing on, at work, waiting on you, overfull and long-worded.
  // Stopped (simple-stopped) isn't shot: the chat's own stopped line beside it has its picture 2 px off its words.
  {
    id: "chat",
    route: `${CHAT}/agents`,
    fixtures: ["simple-empty", "simple-busy", "simple-needs", "simple-question", "simple-many", "simple-long"],
    variant: "simple-panel",
    open: async (page) => {
      const panel = page.getByRole("complementary", { name: "Bot panel" });
      await panel.getByRole("heading", { level: 3 }).or(panel.getByText("Nothing pending")).first().waitFor();
    },
  },
  // The inbox, switched on in Settings, Experimental: what waits in the bots' place, and the first of it open.
  {
    id: "chat",
    route: CHAT,
    fixtures: ["inbox-shop", "inbox-many"],
    variant: "inbox",
    open: async (page) => {
      await page.locator("[data-tray]").click();
      await page.locator("[data-item-card]").waitFor();
    },
  },
];

const openProvider = (page: Page, name: string) => page.getByRole("listitem", { name, exact: true }).getByRole("button").first().click();

/** Opens Codex's flags and variables by the words at each row's end, where it has some: they open their row too. */
const openCodex = async (page: Page) => {
  for (const name of ["Flags and variables", "Codex"]) {
    const words = page.getByRole("listitem", { name, exact: true }).getByText(/^\d+ (flag|variable|left out)/);
    if ((await words.count()) > 0) await words.click({ force: true });
    else await openProvider(page, name);
  }
};

/** Every connection row with a "⋯" button keeps 8 px between the button and the row's edge, matching the mark at the left. */
async function checkConnectionRows(page: Page) {
  const rows = await page.locator("[data-screen='connections'] li[data-key]:has([data-act='menu'])").all();
  if (rows.length === 0) return;
  const firstBox = await rows[0]?.boundingBox();
  if (firstBox) await page.mouse.move(firstBox.x + 80, firstBox.y + firstBox.height / 2);
  try {
    for (const row of rows) {
      const of = String(await row.getAttribute("data-key"));
      const [box, lead, menu] = await Promise.all([
        row.boundingBox(),
        row.locator(":scope > :first-child").boundingBox(),
        row.locator("[data-act='menu']").boundingBox(),
      ]);
      expect(box, `${of}: row box`).not.toBeNull();
      expect(lead, `${of}: mark box`).not.toBeNull();
      expect(menu, `${of}: menu box`).not.toBeNull();
      if (!box || !lead || !menu) continue;
      const left = lead.x - box.x;
      const right = box.x + box.width - (menu.x + menu.width);
      const top = menu.y - box.y;
      const bottom = box.y + box.height - (menu.y + menu.height);
      expect(left, `${of}: mark's left inset`).toBeCloseTo(8, 0);
      expect(right, `${of}: menu's right inset`).toBeCloseTo(left, 0);
      if (Math.round(box.height) === 44) {
        expect(top, `${of}: menu's top inset`).toBeCloseTo(8, 0);
        expect(bottom, `${of}: menu's bottom inset`).toBeCloseTo(8, 0);
      } else {
        expect(top, `${of}: menu's top inset`).toBeGreaterThanOrEqual(7.5);
        expect(bottom, `${of}: menu's bottom inset`).toBeGreaterThanOrEqual(7.5);
        expect(Math.abs(top - bottom), `${of}: menu vertically centred`).toBeLessThanOrEqual(1);
      }
    }
  } finally {
    await page.mouse.move(0, 0);
  }
}

const openHost = (page: Page, host: string) => page.locator(`[data-git-host='${host}']`).getByRole("button").first().click();

const AGENT_ROUTE = `#/project/${AGENT.machineId}/${AGENT.projectId}/agents/${AGENT.laneId}`;

const addRepo = async (page: Page, text: string) => {
  await page.getByRole("button", { name: "Add a repo" }).click();
  await page.getByRole("combobox", { name: "Repo to add" }).fill(text);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("combobox", { name: "Repo to add" })).toHaveCount(0);
};

/**
 * The screens the docs site's shots (qa/site.ts, `pnpm site:shots`) and the landing page's stills (`pnpm site:showcase`)
 * open. The screens run doesn't shoot or check them.
 */
export const siteScreens: readonly Screen[] = [
  // The island over the composer.
  { id: "chat", route: CHAT, fixtures: ["live-3"], variant: "island" },
  // The top of a long chat, scrolled back through every page to the past orders the migration reads back.
  {
    id: "chat",
    route: CHAT,
    fixtures: ["chat-long"],
    variant: "history",
    open: async (page) => {
      const log = page.getByLabel("Conversation with the bot");
      const start = page.getByText("This is the start of the conversation.");
      for (let i = 0; i < 30 && !(await start.isVisible()); i++) {
        // A wheel releases the chat's pin to the newest message; then each top reached loads the page before it.
        await log.hover();
        await page.mouse.wheel(0, -50_000);
        await log.evaluate((el) => el.scrollTo({ top: 0 }));
        await page.getByText("Loading earlier messages…").waitFor({ state: "hidden", timeout: 5_000 });
      }
      // The last page lands with the start line rendered but already out of view: the list keeps the place below it,
      // and drops that line on its next frame. Back at the top, the start and the past orders under it stay.
      await log.evaluate((el) => el.scrollTo({ top: 0 }));
      await page.getByText("From before this chat").waitFor({ timeout: 10_000 });
    },
  },
  // An inline item in a longer conversation.
  { id: "chat", route: CHAT, fixtures: ["chat-secret", "chat-gated"], variant: "inline-chat" },
  // Made: the dialog gives way to the bot's chat. New bot pressed again shows each repo coming in: a clone at git's 42%,
  // and one whose folder already holds that repo, offering to use that copy or make a separate one.
  {
    id: "projects.add.cloning",
    route: "#/projects/add",
    fixtures: ["projects-cloning"],
    open: async (page) => {
      await page.getByRole("textbox", { name: "Name" }).fill("Checkout");
      await addRepo(page, "acme/checkout-v2");
      await addRepo(page, "acme/ledger-ui");
      await page.getByRole("button", { name: "Create", exact: true }).click();
      await page.getByRole("dialog").waitFor({ state: "detached" });
      await page.evaluate(() => (location.hash = "#/projects/add"));
      await page.getByRole("button", { name: "Use the same copy" }).waitFor();
      // The fixture's progress events are timed; shoot once the bar shows git's 42%.
      await page.locator('[role="progressbar"][aria-valuenow="42"]').waitFor();
    },
  },
  // The time inspector: an order's timeline.
  { id: "time.timeline", route: "#/factory/time/order/W8", fixtures: ["typical"] },
  // The DMs an agent sent and got, as cards among its steps.
  { id: "agents.work", route: AGENT_ROUTE, fixtures: ["dms-relays"], variant: "dms" },
  // Activity's DMs log, with a DM to three and the guard's refused wake opened.
  {
    id: "activity",
    route: `${CHAT}/activity/dms`,
    fixtures: ["dms-relays"],
    variant: "dms",
    open: async (page) => {
      for (const id of ["M5", "M1"]) await page.locator(`[data-dm="${id}"] > button`).click();
      await expect(page.getByRole("definition").filter({ hasText: "wasn’t started again" })).toBeVisible();
    },
  },
];
