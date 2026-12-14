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
import { SESSION } from "../fixtures/sessions/ids.ts";
import { CHAT_SENDS } from "../fixtures/composer/sends.ts";
import { OFFLINE_SENDS } from "../fixtures/offline/sends.ts";
import { notches, scrollMoves, watchScroll } from "./scroll.ts";

/** A 1×1 PNG, for the composer's attach step. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");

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
  "settings-local",
  // Settings' Hub group (fixtures/admin) as a member.
  "admin-member",
  // Connections (fixtures/connections, D653): a custom MCP on the tailnet, added and tested through Tailscale.
  "connections-tailnet",
  // F2: the lead chat's island with 3 agents at work (fixtures/live).
  "live-3",
  // F4: the chat composer's sends (fixtures/composer).
  "composer-sends",
  "composer-mentions",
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
  // F10: the connect screen's states (fixtures/onboarding).
  "onboarding-code-refused",
  "onboarding-app-too-old",
  "onboarding-hub-too-old",
  // fleetd cloud's Sign in, on a build that has it (fixtures/cloud): the first screen, and back with an invitation.
  "cloud-first-screen",
  // ...in two workspaces, one new and empty: fleetd's own workspace picker after the sign-in.
  "cloud-invited",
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
  // UX-1 [23]: a long lead reply streaming in, in small deltas (fixtures/stream).
  "stream-long",
  // F5 (A5): a chat with every state of the two inline items (fixtures/inline), and with every answer failing.
  "inline-items",
  "inline-failures",
  // Approvals whose fields hide or reorder text (fixtures/inline/hidden.json).
  "inline-hidden",
  // Three hubs, nineteen bots, each with pins and sections: what each of the sidebar's layouts has to carry.
  "sidebar-many-hubs",
  // Several hubs: Personal and Acme in one sidebar, and Acme unreachable beside Personal.
  "sidebar-hubs",
  // Hidden (W1358): a section and three hidden bots, one waiting on you.
  "sidebar-hidden",
  // The panel's Artifacts tab with a published artifact (fixtures/artifacts).
  "artifacts-published",
  // A Markdown report drawn with every report block, and a bad one as a table (fixtures/artifacts).
  "artifacts-report",
  // W533: agents' DMs to each other, on an agent's work, in Activity and in the lead chat's island (fixtures/dms).
  "dms-relays",
  // W46's design preview: storefront's browser sessions, one agent driving and one asking you to take over
  // (fixtures/sessions).
  "sessions-preview",
  // D305: the Screens page, across projects, one with no repo among them, and three machines (fixtures/sessions).
  "sessions-page",
  // The Phone tab: the agents' Mac lends its real iPhone to an agent, with a line (fixtures/sessions).
  "sessions-phone",
  // A lead reply streaming in after a send (fixtures/stream).
  "stream-reply",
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
  "showcase-simple",
  // ...and its lead texting billing's: the landing page's Agents message each other section.
  "showcase-relay",
  // ...and its three PRs reviewed by three models, each at its own time: the landing page's What is a software factory?
  "showcase-factory",
  // A PR reviewed as one verdict, for the PR page and the chat card (fixtures/reviews).
  "reviews-council",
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
  // A 14-inch laptop's screen in points (1512x993) under its 37 pt macOS menu bar: the landing page's hero shows the
  // app's window filling the rest.
  hero: { width: 1512, height: 956 },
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
/** A bot of another workspace (the person's screenshot, W890): no fixture's hub lists it. */
const STRAY_BOT = "#/project/hosted/9e95bb40-7023-4211-b29d-e790a41455c8";
/** One of storefront's browser sessions, open in the panel (fixtures/sessions). */
const SESSION_ROUTE = (id: string) => `${CHAT}/sessions/${id}`;

/** Makes a part throw while rendering, in the QA build (src/renderer/src/Boundary.tsx), so its error card shows. */
const crash = (part: string) => async (page: Page) => {
  await page.evaluate((p) => window.dispatchEvent(new CustomEvent("fleetd:qa-crash", { detail: p })), part);
};

export const label = (s: Pick<Screen, "id" | "variant">) => (s.variant === undefined ? s.id : `${s.id}~${s.variant}`);

export const screens: readonly Screen[] = [
  {
    id: "chat.composer",
    route: CHAT,
    fixtures: ["composer-sends"],
    open: async (page) => {
      await page.locator('[data-screen="chat"]').waitFor({ timeout: 30_000 });
      const box = page.getByRole("textbox", { name: "Message the lead" });
      for (const text of [CHAT_SENDS.refused, CHAT_SENDS.cutOff, CHAT_SENDS.unanswered, CHAT_SENDS.sending]) {
        await box.fill(text);
        await box.press("Enter");
        await expect(box).toHaveValue("");
      }
      await expect(page.locator('[data-receipt="failed"]')).toHaveCount(1);
      await expect(page.locator('[data-receipt="unanswered"]')).toHaveCount(1);
      await box.fill(CHAT_SENDS.offline);
      await box.press("Enter");
      await expect(page.locator('[data-receipt="queued"]')).toHaveCount(1);
      await page.locator('[data-composer] input[type="file"]').setInputFiles({ name: "checkout-error.png", mimeType: "image/png", buffer: PNG });
      // A picture shows as its thumbnail once drawn, and drops its dimming once uploaded.
      await expect(page.locator('[data-attached="checkout-error.png"]:not([data-uploading])')).toBeVisible();
      // The receipts at rest: off the bubbles, whose hover strip would show beside them.
      await page.mouse.move(0, 0);
    },
  },
  {
    id: "chat.composer",
    route: CHAT,
    fixtures: ["composer-mentions"],
    variant: "mentions",
    open: async (page) => {
      await page.locator('[data-screen="chat"]').waitFor({ timeout: 30_000 });
      await expect(page.locator("[data-mentioned]")).toHaveCount(1);
      await expect(page.locator("[data-sent-to]")).toHaveCount(1);
      const box = page.getByRole("textbox", { name: "Message the lead" });
      await box.click();
      await box.pressSequentially("Ping @ch");
      await expect(page.locator("[data-mention-picker]")).toBeVisible();
      await box.press("Enter");
      await expect(page.locator('[data-composer-mention="bot"]')).toHaveText("@checkout");
      await box.pressSequentially("and @");
      await expect(page.locator("[data-mention-picker]")).toBeVisible();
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
      const box = page.getByRole("textbox", { name: "Message the lead" });
      await box.fill(OFFLINE_SENDS.typed);
      await box.press("Enter");
      await expect(box).toHaveValue("");
      await expect(page.locator('[data-receipt="queued"]')).toHaveCount(2);
    },
  },
  {
    id: "chat",
    route: "#/project/buildbox/558dc655-fbca-48f0-abf1-6977a0709ea9?at=h2",
    fixtures: ["sidebar-hubs"],
    variant: "other-hub",
  },
  // Hidden (W1358): last, folded until opened, its dot for mobile, which waits on you; a bot's menu offers Hide.
  {
    id: "chat",
    route: CHAT,
    fixtures: ["sidebar-hidden"],
    variant: "hidden",
    open: async (page) => {
      const hidden = page.locator("[data-section-label='~hidden']");
      await expect(hidden).toHaveAttribute("aria-expanded", "false");
      await expect(hidden.locator("[data-section-dot]")).toHaveCount(1);
    },
  },
  {
    id: "chat",
    route: CHAT,
    fixtures: ["sidebar-hidden"],
    variant: "hide-menu",
    open: async (page) => {
      await page.getByRole("button", { name: /^billing/ }).first().click({ button: "right" });
      await expect(page.getByRole("menuitem", { name: "Hide", exact: true })).toBeVisible();
    },
  },
  // The bot on screen hidden from its menu: out of sight, Hidden still folded.
  {
    id: "chat",
    route: "#/project/buildbox/23bd779f-79e8-4cf9-a1ac-789afec612e4",
    fixtures: ["sidebar-hidden"],
    variant: "hide-open-bot",
    open: async (page) => {
      await page.getByRole("button", { name: /^inventory/ }).first().click({ button: "right" });
      await page.getByRole("menuitem", { name: "Hide", exact: true }).click();
      const hidden = page.locator("[data-section-label='~hidden']");
      await expect(hidden).toHaveText(/Hidden.*4/);
      await expect(hidden).toHaveAttribute("aria-expanded", "false");
      await expect(page.locator("section[aria-label='Bots']").getByRole("button", { name: /^inventory/ })).toHaveCount(0);
    },
  },
  // ...and the pinned bot on screen hidden from its pin's menu: unpinned and out of sight, Hidden still folded.
  {
    id: "chat",
    route: CHAT,
    fixtures: ["sidebar-hidden"],
    variant: "hide-pinned-open-bot",
    open: async (page) => {
      const bots = page.locator("section[aria-label='Bots']");
      await bots.getByRole("button", { name: /^storefront/ }).click({ button: "right" });
      await page.getByRole("menuitem", { name: "Hide", exact: true }).click();
      const hidden = page.locator("[data-section-label='~hidden']");
      await expect(hidden).toHaveText(/Hidden.*4/);
      await expect(hidden).toHaveAttribute("aria-expanded", "false");
      await expect(bots.getByRole("button", { name: /^storefront/ })).toHaveCount(0);
    },
  },
  // ...and a hidden bot unhidden from its menu: back in its place among the bots at once, though the pointer, still
  // over the list, holds the rows where they were drawn; nothing moves once it leaves.
  {
    id: "chat",
    route: CHAT,
    fixtures: ["sidebar-hidden"],
    variant: "unhide",
    open: async (page) => {
      await page.locator("[data-section-label='~hidden']").click();
      await page.getByRole("button", { name: /^docs/ }).first().click({ button: "right" });
      await page.getByRole("menuitem", { name: "Unhide", exact: true }).click();
      const bots = page.locator("section[aria-label='Bots']");
      await expect(bots.locator("[data-section='~hidden']").getByRole("button", { name: /^docs/ })).toHaveCount(0);
      const order = () => bots.locator("[data-reorder-row]:not([data-section]):not([data-section-bots])").allInnerTexts();
      const held = await order();
      expect(held.some((t) => t.startsWith("docs"))).toBe(true);
      const box = await bots.boundingBox();
      if (box === null) throw new Error("the sidebar's list isn't drawn");
      await page.mouse.move(box.x + box.width + 200, box.y + 10);
      await expect.poll(order).toEqual(held);
    },
  },
  // ...opened: its bots, and a hidden bot's menu offers Unhide.
  {
    id: "chat",
    route: CHAT,
    fixtures: ["sidebar-hidden"],
    variant: "hidden-open",
    open: async (page) => {
      await page.locator("[data-section-label='~hidden']").click();
      await page.getByRole("button", { name: /^docs/ }).first().click({ button: "right" });
      await expect(page.getByRole("menuitem", { name: "Unhide", exact: true })).toBeVisible();
    },
  },
  // UX-1 [23]: a long reply streams in with the chat open, the typing bubble standing in for it; checked after its last
  // delta.
  { id: "chat", route: CHAT, fixtures: ["stream-long"], variant: "stream", replay: true },
  // The lead writes a moment, then its reply arrives whole: the typing cells give way to the reply's bubble. Replayed
  // with the chat open, so the reply reaches it.
  { id: "chat", route: CHAT, fixtures: ["stream-reply"], variant: "reply-arrives", replay: true },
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
  // W733: the conversation moves only by the wheel. Read up through a history of pictures and image blocks, each
  // loading as it comes near: what is on screen never jumps (a picture growing above it, or in view).
  {
    id: "chat",
    route: CHAT,
    fixtures: ["scroll-still"],
    variant: "read-up",
    sizes: ["large"],
    realClock: true,
    open: async (page) => {
      await page.getByLabel("Conversation with the lead").waitFor({ timeout: 30_000 });
      await watchScroll(page);
      await notches(page, -40);
      await page.waitForTimeout(1500);
      expect(await scrollMoves(page)).toEqual([]);
    },
  },
  // ...and a fold the reader opens in a row the view's top cuts through (a long diff's Show all) opens under what they
  // read: the lines shown before stay where they were on screen, the lines opened below them.
  {
    id: "chat",
    route: CHAT,
    fixtures: ["scroll-still"],
    variant: "fold",
    sizes: ["large"],
    realClock: true,
    open: async (page) => {
      await page.getByLabel("Conversation with the lead").waitFor({ timeout: 30_000 });
      await notches(page, -9);
      const more = page.getByRole("button", { name: /^Show all \d+ lines$/u });
      await more.waitFor({ timeout: 10_000 });
      // Scrolled up by the wheel so the button sits a third down the view, the diff's first lines and its message's top
      // above it, away from the end (where the list follows the end as rows grow).
      const by = await more.evaluate((b) => {
        const list = b.closest("[role=list]");
        return list === null ? 0 : b.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientHeight / 3;
      });
      const log = await page.getByLabel("Conversation with the lead").boundingBox();
      if (!log) throw new Error("no conversation");
      await page.mouse.move(log.x + log.width / 2, log.y + log.height / 2);
      await page.mouse.wheel(0, by);
      await page.waitForTimeout(500);
      // A line of the diff shown before, by its words (syntax colour splits a line into pieces).
      const lineTop = (n: number) =>
        page.evaluate((words) => {
          const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          for (let t = walk.nextNode(); t !== null; t = walk.nextNode()) {
            if (t.textContent?.trim() === words) {
              const range = document.createRange();
              range.selectNodeContents(t);
              return range.getBoundingClientRect().top;
            }
          }
          return null;
        }, `line${String(n)}`);
      const was = await lineTop(20);
      expect(was).not.toBeNull();
      await more.click();
      await expect.poll(() => lineTop(120)).not.toBeNull();
      await page.waitForTimeout(500);
      expect(await lineTop(20)).toBe(was);
    },
  },
  // The error card itself, in place of the chat (the frame around it still works) and of the sidebar (the chat still
  // works). The QA build's probe makes the part throw.
  { id: "shell", route: CHAT, fixtures: ["typical"], variant: "chat-card", expect: "card", open: crash("the chat") },
  { id: "chat", route: CHAT, fixtures: ["typical"], variant: "sidebar-card", expect: "card", open: crash("the sidebar") },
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
  // F1: the frame (top bar, sidebar of projects) around #/, which opens the last project's chat (the first one on a
  // fresh install), and the connection states it shows. With no projects, #/ opens Get started for an admin.
  {
    id: "shell",
    route: "#/",
    fixtures: ["empty", "typical", "hub-unreachable"],
  },
  { id: "chat", route: STRAY_BOT, fixtures: ["typical"], variant: "stray" },
  {
    id: "onboarding",
    route: "#/onboarding",
    fixtures: ["cloud-first-screen"],
    variant: "signing-in",
    open: async (page) => {
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.getByText("Continue in your browser").waitFor({ timeout: 10_000 });
    },
  },
  // Back from the browser: straight to each invitation, Join or Not now, before anything connects (the browser already
  // named the account).
  {
    id: "onboarding",
    route: "#/onboarding",
    fixtures: ["cloud-invited"],
    variant: "invited",
    open: async (page) => {
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.getByText("eve@example.com invited you to security").waitFor({ timeout: 10_000 });
    },
  },
  // UX-1 [22]: a code typed in lower case with no dash shows as ABCD-2345, and pressing Connect moves nothing above
  // the hub's answer: the field and the button stay where they were.
  {
    id: "onboarding",
    route: "#/onboarding",
    fixtures: ["onboarding-code-refused"],
    variant: "refused",
    open: async (page) => {
      await page.getByRole("textbox", { name: "Workspace address" }).fill("http://buildbox:4790");
      const code = page.getByRole("textbox", { name: "Pairing code" });
      await code.fill("wxyz6789");
      await expect(code).toHaveValue("WXYZ-6789");
      const connect = page.getByRole("button", { name: "Connect", exact: true });
      const before = await connect.boundingBox();
      await code.press("Enter");
      await page.getByRole("alert").getByText("unknown or was already used").waitFor({ timeout: 10_000 });
      expect(await connect.boundingBox()).toEqual(before);
    },
  },
  {
    id: "mac-setup",
    route: "#/mac-setup",
    fixtures: ["typical"],
    sizes: ["narrow"],
    realClock: true,
    variant: "joining",
    open: async (page) => {
      await page.getByRole("textbox").first().fill("482913");
      await page.getByRole("heading", { name: "Joining devbox" }).waitFor({ timeout: 10_000 });
    },
  },
  // A hub on another protocol, either way round.
  { id: "onboarding.mismatch", route: "#/onboarding", fixtures: ["onboarding-app-too-old", "onboarding-hub-too-old"] },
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
  // The bot wasn't made: its folder holds files, or the link dropped before the hub answered. Back keeps the form.
  {
    id: "projects.add.error",
    route: "#/projects/add",
    fixtures: ["typical"],
    variant: "new",
    expect: "error",
    open: async (page) => {
      await page.getByRole("textbox", { name: "Name" }).fill("Old notes");
      await page.keyboard.press("Enter");
    },
  },
  // ...taken over, ⌘⇧↩ (Ctrl+Shift+Enter) hands it back: the keymap takes the keys before the page does.
  {
    id: "sessions",
    route: SESSION_ROUTE(SESSION.payouts),
    fixtures: ["sessions-preview"],
    variant: "handed-back",
    open: async (page) => {
      // The screen's own Take over, in the panel: the chat's card of it and the strip over the composer have one too.
      await page.getByRole("tabpanel", { name: "Agents" }).getByRole("button", { name: "Take over", exact: true }).click();
      await page.getByRole("application").focus();
      await page.keyboard.press("ControlOrMeta+Shift+Enter");
      await expect(page.getByRole("tabpanel", { name: "Agents" }).getByText("handed back", { exact: true })).toBeVisible();
    },
  },
  // The agents' Mac lends its real iPhone: the Phone tab, and the switch with its setup checklist on the Mac's page.
  { id: "phone", route: `${CHAT}/phone`, fixtures: ["sessions-phone"] },
  { id: "sessions", route: `${CHAT}/phone/${SESSION.lend}`, fixtures: ["sessions-phone"], variant: "phone" },
  { id: "settings.hub.machine", route: "#/settings/hub/machines/mac", fixtures: ["sessions-phone"] },
  { id: "settings.accounts", route: "#/settings/accounts", fixtures: ["connections-tailnet"] },
  { id: "settings.hub.denied", route: "#/settings/hub/people", fixtures: ["admin-member", "cloud-people-member"] },
  // A Markdown report drawn with every report block: charts, tiles, a heatmap, a diagram, checks, a bad block's table.
  { id: "artifact", route: `${CHAT}/artifacts/checkout-week-49`, fixtures: ["artifacts-report"] },
];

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
      const log = page.getByLabel("Conversation with the lead");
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
  // Made: the bot's chat opens behind, and the dialog shows each repo coming in: a clone at git's 42%, and one whose
  // folder already holds that repo, offering to use that copy or make a separate one.
  {
    id: "projects.add.cloning",
    route: "#/projects/add",
    fixtures: ["projects-cloning"],
    open: async (page) => {
      await page.getByRole("textbox", { name: "Name" }).fill("Checkout");
      await addRepo(page, "acme/checkout-v2");
      await addRepo(page, "acme/ledger-ui");
      await page.getByRole("button", { name: "Create", exact: true }).click();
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
