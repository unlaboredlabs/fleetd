// The chat composer's fixture (A3): storefront's lead chat, the lead mid-turn, and chat_send answers that leave a
// message refused, cut off by the link, unanswered, sent to a lead that can't take it yet, still sending, or unsent
// for want of a hub. QA types each (qa/registry.ts, CHAT_SENDS). The hub can stop the lead and its agents (chat_stop).
// The chat has a reply written from `fleetd chat` and a message from an agent's own key, so both labels are shot.
// The lead works, so ⌘Enter stops its step: QA's message lands in the chat like any other, its receipt saying so, as
// does an earlier one's.
import { Fixture } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import { at, uuid } from "../kit/ids.ts";
import { arr, obj } from "../kit/stress.ts";
import { asText, type JsonObject } from "../kit/json.ts";
import { CHAT_SENDS } from "./sends.ts";

const STOREFRONT = { machineId: "devbox", projectId: "dcffccea-c5a7-40a6-940d-7f70239ffa22" } as const;
const BILLING = { machineId: "buildbox", projectId: uuid("project billing") } as const;
const CHECKOUT = { machineId: "devbox", projectId: uuid("project checkout") } as const;

function composerSends(f: Fixture): void {
  const t = (s: number) => at(f.now, -s * 1000);
  const msg = (seq: number, author: "human" | "lead" | "agent", text: string, s: number, over: JsonObject = {}): JsonObject => ({
    messageId: `m${seq}`,
    projectRef: STOREFRONT,
    seq,
    author,
    text,
    createdAt: t(s),
    state: "final",
    ...(author === "human" ? { by: "laptop", clientRequestId: `seed-${seq}`, delivery: "turn" } : {}),
    ...over,
  });
  const messages = [
    msg(1, "human", "Make the share card show this week’s usage, and a public link for it.", 600),
    msg(
      2,
      "lead",
      "On it. Two calls first:\n\n1. Public link without a login? I recommend yes, read-only.\n2. Headline: the literal number, or a rounded one? I recommend literal.",
      560,
    ),
    msg(3, "human", "1 yes, 2 literal", 500, { delivery: "now", client: "cli" }),
    msg(4, "agent", "The nightly build on main is red: the checkout test times out. Logs are on the run.", 490, { by: "nightly-ci", delivery: "steer" }),
    msg(5, "lead", "Building it: the card, the public route, and tests. I’ll say when there’s a PR.", 480),
  ];
  const state = { projectRef: STOREFRONT, lastSeq: 5, leadWorking: true, needsYou: false, lastMessageAt: t(480) };
  f.answer("chat_history", { projectRef: STOREFRONT }, { messages, moreBefore: false, moreAfter: false, state });
  // The lead is mid-turn on the live feed too, so the box reads as a steer.
  f.live = f.live.map((frame) => ({
    ...frame,
    lanes: arr(frame["lanes"]).map((l) => (asText(obj(l)["laneId"]).startsWith(`lead:${STOREFRONT.machineId}/${STOREFRONT.projectId}`) ? { ...obj(l), status: "working" } : l)),
  }));

  const sent = (seq: number, text: string): JsonObject => msg(seq, "human", text, 0, { clientRequestId: `qa-${seq}`, delivery: "queued" });
  f.fail("chat_send", { text: CHAT_SENDS.refused }, { code: "forbidden", message: "This key can read the fleet but can’t send to its leads." });
  f.fail("chat_send", { text: CHAT_SENDS.cutOff }, { code: "disconnected", message: "The app disconnected from the workspace." });
  f.fail("chat_send", { text: CHAT_SENDS.unanswered }, { code: "timeout", message: "The workspace didn’t answer chat_send within 15 s." });
  f.fail("chat_send", { text: CHAT_SENDS.offline }, { code: "offline", message: "Not connected to the workspace." });
  f.answer("chat_send", { text: CHAT_SENDS.waiting }, { message: sent(6, CHAT_SENDS.waiting), leadWaiting: "devbox is offline; it starts when devbox is back." });
  f.answer("attachment_put", undefined, { attachmentId: "F1", bytes: 68, sha256: "0".repeat(64) });
  // Still on its way when the shot is taken; the screen doesn't wait for it.
  f.answer("chat_send", { text: CHAT_SENDS.sending }, { message: sent(7, CHAT_SENDS.sending) }, 600_000);
  // This hub can stop a lead: the app's empty-input check is refused as invalid. A real stop is still on its way
  // when the shot is taken, so Stop shows pressed.
  f.fail("chat_stop", undefined, { code: "invalid", message: "chat_stop: missing field `projectRef`." });
  f.answer("chat_stop", { projectRef: STOREFRONT }, { stopped: true, message: msg(8, "lead", "Stopped the lead and 2 agents.", 0, { author: "system" }) }, 600_000);
  f.answer("chat_send", { text: CHAT_SENDS.queued }, { message: sent(10, CHAT_SENDS.queued) }, 900);
  f.answer("chat_send", { text: CHAT_SENDS.now, now: true }, { message: msg(9, "human", CHAT_SENDS.now, 0, { clientRequestId: "qa-9", delivery: "now" }) });
  f.settleAt(f.settleMs ?? 0);
}

/** storefront's lead chat with `@` mentions: a teammate mentioning you, your `@billing` mention, and billing's mirrored reply. */
function composerMentions(f: Fixture): void {
  if (f.state.phase === "live") {
    f.state = { ...f.state, features: [...(f.state.features ?? []), "chat_mentions"] };
  }
  const t = (s: number) => at(f.now, -s * 1000);
  const SAM = { personId: "p_aaaaaaaa", name: "Sam Ortiz" };
  const PRIYA = { personId: "p_bbbbbbbb", name: "Priya Nair" };
  const ADA = { personId: "p_cccccccc", name: "Ada Chen" };

  const me = { ...SAM, role: "member", createdAt: t(86_400) };
  f.answer("hub_info", undefined, { version: "0.9.0", protocol: 1, busy: [], admin: false, me, people: 3 });
  f.answer("people_list", undefined, {
    people: [
      me,
      { ...PRIYA, role: "member", createdAt: t(86_400) },
      { ...ADA, role: "admin", createdAt: t(86_400) },
    ],
    devices: [],
    invites: [],
    me: SAM.personId,
  });
  f.answer("chat_mentions", { projectRef: STOREFRONT }, {
    bots: [
      { ...BILLING, title: "billing" },
      { ...CHECKOUT, title: "checkout" },
    ],
    people: [ADA, PRIYA, SAM],
  });

  const msg = (seq: number, author: "human" | "lead" | "agent", text: string, s: number, over: JsonObject = {}): JsonObject => ({
    messageId: `m${seq}`,
    projectRef: STOREFRONT,
    seq,
    author,
    text,
    createdAt: t(s),
    state: "final",
    ...(author === "human" ? { by: "laptop", clientRequestId: `seed-${seq}`, delivery: "turn" } : {}),
    ...over,
  });

  const messages = [
    msg(1, "human", "Hey @Sam Ortiz, did the invoice webhook payload change before we ship the share card?", 420, {
      person: PRIYA,
      mentions: [{ kind: "person", personId: SAM.personId, name: SAM.name }],
    }),
    msg(2, "human", "@billing did the invoice webhook change shape this week? @Priya Nair is wiring the share card.", 360, {
      person: SAM,
      mentions: [
        { kind: "bot", machineId: BILLING.machineId, projectId: BILLING.projectId, title: "billing" },
        { kind: "person", personId: PRIYA.personId, name: PRIYA.name },
      ],
    }),
    msg(3, "agent", "One field changed: period total replaced the old amount field in PR #184. Everything else on invoice webhooks is unchanged.", 320, {
      by: "billing",
      mentionFrom: { machineId: BILLING.machineId, projectId: BILLING.projectId, title: "billing", messageId: "m12" },
    }),
    msg(4, "lead", "Got it — I’ll read the new period total in the share card and update the webhook fixture.", 300),
  ];

  const state = { projectRef: STOREFRONT, lastSeq: messages.length, leadWorking: false, needsYou: false, lastMessageAt: t(300) };
  for (const { input } of f.answers("chat_history")) if (obj(input?.["projectRef"])["projectId"] === STOREFRONT.projectId) f.drop("chat_history", input);
  f.answer("chat_history", { projectRef: STOREFRONT }, { messages, moreBefore: false, moreAfter: false, state });
  f.answer("chat_send", undefined, {
    message: msg(5, "human", "@checkout please re-run the webhook test", 0, {
      person: SAM,
      clientRequestId: "qa-mention-5",
      mentions: [{ kind: "bot", machineId: CHECKOUT.machineId, projectId: CHECKOUT.projectId, title: "checkout" }],
    }),
  });
  f.settleAt(f.settleMs ?? 0);
}

export default defineGroup({
  fixtures: (base) => [
    (() => {
      const f = Fixture.from(base("typical"), "composer-sends", "storefront's lead chat with the lead mid-turn, and a chat_send answer for every way a message can fail to reach it.");
      composerSends(f);
      return f;
    })(),
    (() => {
      const f = Fixture.from(base("typical"), "composer-mentions", "storefront's lead chat with @ mentions: teammate mentioning you, @bot mention and mirrored reply, and the @ picker.");
      composerMentions(f);
      return f;
    })(),
  ],
});
