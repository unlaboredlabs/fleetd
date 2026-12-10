
import { Fixture } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import { at } from "../kit/ids.ts";
import { setChatState } from "../kit/chat.ts";
import { obj } from "../kit/stress.ts";
import type { JsonObject } from "../kit/json.ts";

const STOREFRONT = { machineId: "devbox", projectId: "dcffccea-c5a7-40a6-940d-7f70239ffa22" } as const;

/** The night's refresh of storefront's memory, as its chat line carries it (the showcase's too). */
export const MEMORY_REFRESHED: JsonObject = {
  items: [
    {
      scope: "project",
      text: "PR screenshots live in the private repo storefront-shots (main branch, one folder per task branch, embedded via blob/main/...?raw=true). Never push extra branches to storefront: Vercel deploys every branch, and each images-only branch failed a deployment.",
      replaced: "PR screenshots live in the private repo storefront-shots (main branch, one folder per task branch); never push -shots branches to storefront, as Vercel builds them and fails.",
    },
    {
      scope: "project",
      text: "Never push extra branches to storefront: Vercel deploys every branch, and images-only `-shots` branches each failed a deployment.",
      forgotten: true,
      reason: "Merged into the storefront-shots entry.",
    },
    {
      scope: "project",
      topic: "deploys",
      text: "The checkout rewrite plan is in /tmp/checkout-plan.md on devbox; copy it into docs/design if it's still needed.",
      forgotten: true,
      reason: "Every checkout stage has merged; the plan is no longer needed.",
      undone: true,
    },
    { scope: "project", text: "`pnpm deploy` does nothing when staging already runs the newest build: restart it with `systemctl --user restart storefront`." },
    { scope: "project", text: "Agents can't run real Stripe payments: those flows are tested against fakes. Say so when they land." },
    { scope: "project", text: "Main's branch protection treats a skipped required check as passing." },
  ],
  undone: 1,
};

/** storefront's lead set the project up as asked: a repo added, the project renamed, and a variable the person undid. */
function setupChanged(f: Fixture): Fixture {
  const t = (s: number) => at(f.now, -s * 1000);
  const msg = (seq: number, author: "human" | "lead" | "system", text: string, s: number, extra: JsonObject = {}): JsonObject => ({
    messageId: `m${seq}`,
    projectRef: STOREFRONT,
    seq,
    author,
    text,
    attachments: [],
    createdAt: t(s),
    state: "final",
    ...(author === "human" ? { by: "laptop", clientRequestId: `seed-${seq}`, delivery: "turn" } : {}),
    ...extra,
  });
  const messages = [
    msg(1, "human", "Add our API repo to this bot, call the bot Storefront, and point agents at the staging API.", 600),
    msg(2, "system", "Added the repo api", 540, { setupChanged: { kind: "repo_added", names: ["api"] } }),
    msg(3, "system", "Renamed the bot to Storefront", 530, { setupChanged: { kind: "title" } }),
    // Long enough to fill the row: Undone keeps its one line beside it.
    msg(4, "system", "Set the variables API_BASE, STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET, SENTRY_DSN and FEATURE_FLAGS_URL for the bot's agents", 520, {
      setupChanged: { kind: "env", names: ["API_BASE", "STRIPE_PUBLISHABLE_KEY", "STRIPE_WEBHOOK_SECRET", "SENTRY_DSN", "FEATURE_FLAGS_URL"], undone: true },
    }),
    msg(5, "lead", "The api repo is cloned and part of the bot, and the bot is called Storefront. Agents get the staging variables.", 500),
  ];
  const state = setChatState(f, STOREFRONT, { needsYou: false, leadWorking: false, lastSeq: 5, lastMessageAt: t(500) });
  for (const { input } of f.answers("chat_history")) if (obj(input?.["projectRef"])["projectId"] === STOREFRONT.projectId) f.drop("chat_history", input);
  f.answer("chat_history", { projectRef: STOREFRONT }, { messages, moreBefore: false, moreAfter: false, state });
  if (f.state.phase === "live") {
    const feats = f.state.features ?? [];
    if (!feats.includes("chat_activity")) f.state = { ...f.state, features: [...feats, "chat_activity"] };
  }
  f.drop("events_list");
  f.answer("events_list", { projectRef: STOREFRONT }, {
    events: [
      {
        seq: 103,
        at: t(520),
        type: "chat.activity",
        machineId: STOREFRONT.machineId,
        projectId: STOREFRONT.projectId,
        summary: "Set the variables API_BASE, STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET, SENTRY_DSN and FEATURE_FLAGS_URL for the bot's agents",
        data: {
          projectRef: STOREFRONT,
          kind: "setup",
          label: "Set the variables API_BASE, STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET, SENTRY_DSN and FEATURE_FLAGS_URL for the bot's agents",
          setupId: "m4",
          setupKind: "env",
          undone: true,
        },
      },
      {
        seq: 102,
        at: t(530),
        type: "chat.activity",
        machineId: STOREFRONT.machineId,
        projectId: STOREFRONT.projectId,
        summary: "Renamed the bot to Storefront",
        data: { projectRef: STOREFRONT, kind: "setup", label: "Renamed the bot to Storefront", setupId: "m3", setupKind: "title" },
      },
      {
        seq: 101,
        at: t(540),
        type: "chat.activity",
        machineId: STOREFRONT.machineId,
        projectId: STOREFRONT.projectId,
        summary: "Added the repo api",
        data: { projectRef: STOREFRONT, kind: "setup", label: "Added the repo api", setupId: "m2", setupKind: "repo_added" },
      },
    ],
    more: false,
  });
  f.answer("project_setup_undo", undefined, { ok: true });
  return f;
}

export default defineGroup({
  fixtures: (base) => [
    setupChanged(Fixture.from(base("typical"), "lead-setup", "storefront's chat with its lead's setup changes: a repo added, the bot renamed, a variable undone.")),
  ],
});
