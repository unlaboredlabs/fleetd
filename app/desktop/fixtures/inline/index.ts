
import { Fixture } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import type { JsonObject, JsonValue } from "../kit/json.ts";
import { arr } from "../kit/stress.ts";
import data from "./items.json" with { type: "json" };
import hidden from "./hidden.json" with { type: "json" };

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
      // A `line` is fleetd's own quiet line between the cards, no card of its own.
      ...(typeof item["line"] === "string" ? { author: "system", text: item["line"] } : { author: "lead", text: "", item }),
      attachments: [],
      createdAt: at(i + 2),
      state: "final",
    })),
  ];
  // The same requests as the hub holds them (requests_list), which the items read their current state from.
  const requests = items.flatMap((item, i): JsonObject[] => (typeof item["line"] === "string" ? [] : [request(item, i)]));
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
      ...opt("finishedAt", item["finishedAt"]),
    };
  }
  f.answer("requests_list", { limit: 100 }, { requests });
  // As the hub answers: the request, now approved or denied (approval_answer's output is the request).
  for (const r of requests) {
    // A sign-in form's Dismiss: withdrawn by the person.
    if (r["kind"] === "secret" && r["state"] === "open" && (r["secureInput"] as { signIn?: unknown } | undefined)?.signIn !== undefined) {
      f.answer("sign_in_dismiss", { requestId: r["requestId"] ?? "" }, { request: { ...r, state: "withdrawn", answeredBy: "human:ada" } });
    }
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

/** Every answer fails, each in its own way: the hub's raw message never shows, only one plain line and Retry. */
const inlineFailures = (base: Fixture): Fixture => {
  const f = inlineItems(base, "inline-failures", "The inline items' answers fail: the workspace errs on Approve and Deny, and a secret save gets no answer in time.");
  f.drop("approval_answer");
  f.fail("approval_answer", undefined, { code: "failed", message: 'tool approval_answer failed: {"requestId":"Q10","decision":"approve"}' });
  f.fail("secret_submit", undefined, { code: "timeout", message: "The workspace didn't answer secret_submit within 30 s." });
  return f;
};

export default defineGroup({
  fixtures: (base) => {
    const items = inlineItems(base("typical"));
    const marked = inlineItems(base("typical"), "inline-hidden", "A chat with approvals whose fields hide or reorder text, each shown as its mark, and an email in several languages shown as written.", hidden.items);
    return [items, inlineFailures(base("typical")), marked];
  },
});
