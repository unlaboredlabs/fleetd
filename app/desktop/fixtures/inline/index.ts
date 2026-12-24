
import fs from "node:fs";
import path from "node:path";
import { Fixture } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import { asText, type JsonObject, type JsonValue } from "../kit/json.ts";
import { arr } from "../kit/stress.ts";
import { botLookOf } from "../../src/shared/contracts/contracts.ts";
import asks from "./asks.json" with { type: "json" };
import data from "./items.json" with { type: "json" };
import google from "./google.json" with { type: "json" };
import hidden from "./hidden.json" with { type: "json" };
import propose from "./propose.json" with { type: "json" };

/** A real X25519 public key (the Rust seal sample's), so sealing works in a fixture run. */
const BOX_PUB_KEY = "Az+6kf/abi0V7SO+sn4h++sIgyPoNDAneLBDFaJf3TA=";

const inlineItems = (
  base: Fixture,
  name = "inline-items",
  note = "A bot's chat with every state of the two inline items: a secret to enter and a command to approve.",
  list: ReadonlyArray<unknown> = data.items,
  // What the person asked and what the lead said before its items.
  opening: ReadonlyArray<string> = ["Ship the share card to staging.", "On it. I need a couple of things from you on the way: a key, and your OK before anything risky runs."],
): Fixture => {
  const f = Fixture.from(base, name, note);
  const now = Date.parse(f.now);
  const iso = (ms: number) => new Date(ms).toISOString();
  const projects = f.snapshot?.["projects"];
  const first = Array.isArray(projects) ? (projects[0] as JsonObject | undefined) : undefined;
  const text = (v: JsonValue | undefined, fallback: string) => (typeof v === "string" ? v : fallback);
  const projectRef = { machineId: text(first?.["machineId"], "devbox"), projectId: text(first?.["projectId"], "storefront") };
  if (f.snapshot !== undefined) {
    f.snapshot["machines"] = arr(f.snapshot["machines"]).map((m) =>
      typeof m === "object" && m !== null && !Array.isArray(m) && m["machineId"] === "devbox" ? { ...m, boxPubKey: BOX_PUB_KEY } : m,
    );
  }
  const items = list as JsonObject[];
  const at = (i: number) => iso(now - (items.length + 2 - i) * 60_000);
  const messages: JsonObject[] = [
    { messageId: "m1", projectRef, seq: 1, author: "human", text: opening[0] ?? "", attachments: [], createdAt: at(0), state: "final" },
    {
      messageId: "m2",
      projectRef,
      seq: 2,
      author: "lead",
      text: opening[1] ?? "",
      attachments: [],
      createdAt: at(1),
      state: "final",
    },
    ...items.map((item, i): JsonObject => ({
      messageId: `m${String(i + 3)}`,
      projectRef,
      seq: i + 3,
      // A `line` is fleetd's own quiet line between the cards, no card of its own; an import is a system message's.
      ...(typeof item["line"] === "string"
        ? { author: "system", text: item["line"] }
        : item["vaultImport"] !== undefined
          ? { author: "system", text: "", vaultImport: item["vaultImport"] }
          : { author: "lead", text: "", item }),
      attachments: [],
      createdAt: at(i + 2),
      state: "final",
    })),
  ];
  // The same requests as the hub holds them (requests_list), which the items read their current state from.
  const requests = items.flatMap((item, i): JsonObject[] => (typeof item["line"] === "string" || item["vaultImport"] !== undefined ? [] : [request(item, i)]));
  function request(item: JsonObject, i: number): JsonObject {
    const secret = item["kind"] === "secret_request";
    const opt = (key: string, value: JsonValue | undefined): JsonObject => (value === undefined ? {} : { [key]: value });
    return {
      requestId: item["requestId"] ?? "",
      kind: secret ? "secret" : "approval",
      projectRef,
      state: item["state"] ?? "open",
      text: text(
        item["text"] ?? (item["purchase"] === undefined ? (item["secureInput"] === undefined ? undefined : "Fill it from 1Password") : "Pay at the checkout"),
        text((item["gated"] as JsonObject | undefined)?.["reason"], text((item["permission"] as JsonObject | undefined)?.["summary"], "A tool prompt")),
      ),
      createdAt: at(i + 2),
      ...opt("evidence", item["note"]),
      ...(secret
        ? {
            secret: { key: item["name"] ?? "", sink: item["sink"] ?? "", ...opt("envName", item["envName"]), ...opt("fingerprint", item["fingerprint"]), ...opt("sealTo", item["sealTo"]) },
            ...opt("secureInput", item["secureInput"]),
          }
        : { ...opt("gated", item["gated"]), ...opt("permission", item["permission"]), ...opt("purchase", item["purchase"]), ...opt("secureInput", item["secureInput"]), ...opt("exitCode", item["exitCode"]), ...opt("outputTail", item["outputTail"]) }),
      ...opt("answeredAt", item["answeredAt"]),
      ...opt("answeredBy", item["by"]),
      ...opt("finishedAt", item["finishedAt"]),
    };
  }
  f.answer("requests_list", { limit: 100 }, { requests });
  // As the hub answers: the request, now approved or denied (approval_answer's output is the request).
  for (const r of requests) {
    // A sign-in form's Dismiss, a secret's Skip: withdrawn by the person.
    if (r["kind"] === "secret" && r["state"] === "open") {
      f.answer("sign_in_dismiss", { requestId: r["requestId"] ?? "" }, { request: { ...r, state: "withdrawn", answeredBy: "human:ada" } });
    }
    // A value given: only its fingerprint comes back.
    if (r["kind"] === "secret" && r["state"] === "open") f.answer("secret_submit", { requestId: r["requestId"] ?? "" }, { requestId: r["requestId"] ?? "", fingerprint: "5c1e09ab" });
    if (r["kind"] !== "approval" || r["state"] !== "open") continue;
    for (const decision of ["approve", "deny"] as const) {
      f.answer("approval_answer", { requestId: r["requestId"] ?? "", decision }, { request: { ...r, state: decision === "approve" ? "approved" : "denied" } });
    }
  }
  f.answer("chat_history", { projectRef }, {
    messages,
    moreBefore: false,
    moreAfter: false,
    state: { projectRef, needsYou: true, leadWorking: false, lastSeq: messages.length, lastMessageAt: at(items.length + 1) },
  });
  return f;
};

/** Two screens asking for you after the cards, an agent's and the lead's, and one that ended while it asked. */
const withTakeovers = (f: Fixture): Fixture => {
  if (f.state.phase !== "live") throw new Error("typical's workspace isn't live");
  f.state = { ...f.state, features: [...(f.state.features ?? []), "browser_sessions", "screen_thumbs", "secret_skip"] };
  const iso = (agoMs: number) => new Date(Date.parse(f.now) - agoMs).toISOString();
  const projectRef = { machineId: "devbox", projectId: "dcffccea-c5a7-40a6-940d-7f70239ffa22" };
  const screen = (sessionId: string, threadId: string, agoMs: number, reason: string, more: JsonObject = {}): JsonObject => ({
    sessionId,
    projectRef,
    threadId,
    purpose: "Set up the payouts account",
    state: "live",
    control: "agent",
    startedAt: iso(agoMs + 20_000),
    takeoverReason: reason,
    asked: { at: iso(agoMs), reason },
    ...more,
  });
  const captcha = "The sign-up shows a captcha. Solve it, then hand back.";
  const gone = "The bank wants you to approve the sign-in on your phone.";
  const rows = [
    screen("B10a4c6e8f0a2b4c6d8e0f1a2b3c4d5e6", "lead", 40_000, captcha),
    screen("B20a4c6e8f0a2b4c6d8e0f1a2b3c4d5e6", "lead", 30_000, "Pick the address the parcel goes to.", { kind: "android" }),
    screen("B30a4c6e8f0a2b4c6d8e0f1a2b3c4d5e6", "lead", 20_000, gone, { state: "expired", endedAt: iso(10_000), endedAsking: { at: iso(10_000) } }),
  ];
  const taken = rows.slice(0, 2).map(({ takeoverReason: _, ...r }): JsonObject => ({ ...r, control: "human" }));
  const again: JsonObject = { ...rows[2], endedAsking: { at: iso(10_000), askedAgain: iso(0) } };
  f.answer("browser_sessions", { projectRef }, { sessions: [...rows, ...taken], retention: { retentionDays: 30, maxGbPerProject: 20 } });
  const as = (r: JsonObject) => ({ tool: "browser_sessions", field: "sessions", where: { sessionId: asText(r["sessionId"]), control: asText(r["control"]) } });
  f.hidden.push(...taken.map(as));
  for (const [i, r] of taken.entries()) {
    const input = { sessionId: asText(r["sessionId"]), control: "human" };
    f.answer("browser_control", input, { session: r });
    f.then("browser_control", input, { hide: [as(rows[i] ?? {})], show: [as(r)], frames: [] });
  }
  f.answer("browser_ask_again", { sessionId: asText(again["sessionId"]) }, { session: again });
  const jpegB64 = fs.readFileSync(path.join(import.meta.dirname, "../sessions/media/signIn.jpg")).toString("base64");
  f.later(0, "screen_thumb", { sessionId: asText(rows[0]?.["sessionId"]), jpegB64, width: 960, height: 600, at: iso(3_000) });
  f.answer("vault_import", undefined, {
    items: [{ itemId: "Vc1a4c6e8f0a2b4c6d8e0f1a2b3c4d5e6", kind: "login", scope: "hub", label: "Linen House", canEdit: true, canReveal: true, createdMs: Date.parse(f.now), updatedMs: Date.parse(f.now), updatedBy: "human:ada", version: 1, meta: { source: { kind: "typed" }, sites: ["linenhouse.example"], fields: ["username", "password"] } }],
    errors: [],
  });
  return f;
};

/** The hub's word on an approved command that couldn't run comes with the answer: its card says so and stays as high. */
const notRun = (f: Fixture, requestId: string): Fixture => {
  const projectRef = { machineId: "devbox", projectId: "dcffccea-c5a7-40a6-940d-7f70239ffa22" };
  const list = f.calls.find((c) => c.tool === "requests_list" && Object.keys(c.input ?? {}).length === 1)?.output as { requests: JsonObject[] };
  const failed: JsonObject = { ...list.requests.find((r) => r["requestId"] === requestId), state: "failed", evidence: "not run on devbox: the folder /srv/storefront isn't there any more, and nothing was changed on the machine or in the repository" };
  list.requests.push(failed);
  const row = (state: string) => ({ tool: "requests_list", field: "requests", where: { requestId, state } });
  const input = { requestId, decision: "approve" };
  f.hidden.push(row("failed"));
  f.answer("approval_answer", input, { request: failed });
  f.then("approval_answer", input, {
    hide: [row("open")],
    show: [row("failed")],
    frames: [{ ms: 50, kind: "event", payload: { seq: 900, at: f.now, type: "request.updated", summary: `${requestId} failed`, ...projectRef, data: { requestId, projectRef, state: "failed" } } }],
  });
  return f;
};

/** Every answer fails, each in its own way: the hub's raw message never shows, only one plain line and Retry. */
const inlineFailures = (base: Fixture): Fixture => {
  const f = inlineItems(base, "inline-failures", "The inline items' answers fail: the workspace errs on Approve and Deny, and a secret save gets no answer in time.");
  f.drop("approval_answer");
  f.drop("secret_submit");
  f.fail("approval_answer", undefined, { code: "failed", message: 'tool approval_answer failed: {"requestId":"Q10","decision":"approve"}' });
  f.fail("secret_submit", undefined, { code: "timeout", message: "The workspace didn't answer secret_submit within 30 s." });
  return f;
};

/** A proposed bot's id, as its card reserves it. */
const reserved = (item: JsonObject): string =>
  (JSON.parse(((item["permission"] as JsonObject)["preview"] as JsonObject)["input"] as string) as { projectId?: string }).projectId ?? "";

/**
 * A lead's proposals for new bots, one card per state (propose.json): Recipes is there, Docs site's clone is counted,
 * Payroll isn't this person's to answer, Changelog's answer never arrives, and any other Create makes its bot's card wait.
 */
const inlineBots = (base: Fixture): Fixture => {
  const f = inlineItems(base, "inline-bots", propose.note, propose.items, propose.opening);
  const card = (title: string) => {
    const item = (propose.items as unknown as JsonObject[]).find((i) => ((i["permission"] as JsonObject)["preview"] as JsonObject)["title"] === `Create the bot “${title}”`);
    if (item === undefined) throw new Error(`no card for ${title}`);
    return item;
  };
  const projects = arr(f.snapshot?.["projects"]) as JsonObject[];
  const recipes = reserved(card("Recipes"));
  const look = botLookOf(recipes);
  if (f.snapshot !== undefined && projects[0] !== undefined) f.snapshot["projects"] = [...projects, { ...projects[0], projectId: recipes, title: "Recipes", avatarColor: look.color, avatarShape: look.shape }];
  // Past every event the fixture already plays: the store drops an event older than the last it applied.
  const seqs = [f.snapshot?.["cursor"], ...f.events.map((e) => e["seq"]), ...f.timeline.map((t) => t.payload["seq"])].filter((n) => typeof n === "number");
  f.events.push({
    seq: Math.max(0, ...seqs) + 1,
    at: f.now,
    type: "project.clone_progress",
    machineId: "devbox",
    summary: "cloning acme/docs on devbox: receiving 52%",
    data: { addId: reserved(card("Docs site")), repo: "acme/docs", path: "/home/dev/src/docs", phase: "receiving", percent: 52 },
  });
  for (const decision of ["approve", "deny"]) {
    const refused = { requestId: card("Payroll")["requestId"] ?? "", decision };
    const unheard = { requestId: card("Changelog")["requestId"] ?? "", decision };
    f.drop("approval_answer", refused);
    f.drop("approval_answer", unheard);
    f.fail("approval_answer", refused, { code: "forbidden", message: "This key can't add a bot." });
    f.fail("approval_answer", unheard, { code: "timeout", message: "The workspace didn't answer approval_answer within 30 s." });
  }
  return f;
};

export default defineGroup({
  fixtures: (base) => {
    const items = inlineItems(base("typical"));
    const marked = inlineItems(base("typical"), "inline-hidden", "A chat with approvals whose fields hide or reorder text, each shown as its mark, and an email in several languages shown as written.", hidden.items);
    const sends = inlineItems(base("typical"), "inline-google", google.note, google.items, ["Sort out Tuesday's lunch with Ana, and tell everyone about the move.", "On it. Each of these waits for your OK."]);
    // The five kinds, each refused by the safety check: the longest answers a card has.
    const refused = google.items
      .filter((i) => ["Q81", "Q82", "Q83", "Q88", "Q84"].includes(i.requestId))
      .map((i) => ({ ...i, permission: { ...i.permission, checker: { verdict: "block", reason: "You didn't ask for anything to go to this address." } } }));
    const blocked = inlineItems(base("typical"), "inline-google-blocked", "Google sends the safety check refused: a mail, a reply, an invitation, a shared file and a changed event.", refused, ["Sort out Tuesday's lunch with Ana.", "The safety check stopped these. Each waits for you."]);
    const every = notRun(withTakeovers(inlineItems(base("typical"), "inline-asks", asks.note, asks.items, asks.opening)), "Q103");
    // The page a final click is on; the failed one's doesn't load.
    const table = fs.readFileSync(new URL("../sessions/media/tableBooking.jpg", import.meta.url));
    every.answer("attachment_get", { attachmentId: "F907" }, { attachmentId: "F907", name: "table.jpg", mime: "image/jpeg", bytes: table.length, dataB64: table.toString("base64") });
    // The same, and no answer gets through.
    const everyFails = withTakeovers(inlineItems(base("typical"), "inline-asks-failed", "Every other card that asks for something, and no answer gets through.", asks.items, asks.opening));
    for (const tool of ["approval_answer", "secret_submit", "sign_in_dismiss", "vault_import", "browser_control", "browser_ask_again"]) {
      everyFails.drop(tool);
      everyFails.fail(tool, undefined, { code: "failed", message: tool === "vault_import" ? "1Password didn't answer." : `${tool} failed` });
    }
    return [items, every, everyFails, inlineFailures(base("typical")), marked, sends, blocked, inlineBots(base("typical"))];
  },
});
