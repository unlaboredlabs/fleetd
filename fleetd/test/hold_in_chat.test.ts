// A person holds one pull request in the chat and later lets it go: the lead does both with `change_enqueue`, and the
// `hold` label on the PR stays the only thing that says so. The real train over the stand-in for GitHub (train_kit.ts).
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { callOf } from "../src/cli/agent_mcp/index.ts";
import { decodeLeadCall } from "../src/hub/api/decode.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { chat } from "../src/hub/chat/index.ts";
import { leadCalls, type LeadCall, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { people } from "../src/hub/people/store.ts";
import { registerLeadCalls } from "../src/hub/train/calls.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import { HELD, holdNext } from "../src/hub/train/notes.ts";
import { DRAFT } from "../src/hub/train/states.ts";
import type { Change } from "../src/shared/contracts.ts";
import type { ToolError } from "../src/shared/errors.ts";
import { Kit, PROJECT, REPO } from "./train_kit.ts";

setDefaultTimeout(30_000);
let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});

type Answer = { held?: boolean; change?: Change; next: string };

/** The bot's chat and its lead over the kit's train. */
function lab() {
  const k = new Kit();
  kits.push(k);
  const hub = new Hub({ home: k.dir, listen: { host: "127.0.0.1", port: 0 } }, k.db, k.clock);
  hub.area("merge_train", () => ({ train: k.train, reviews: {} as never, host: new HubHost(hub) }));
  registerLeadCalls(hub);
  const lead: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/storefront", agent: { kind: "lead" } };
  const person = people(hub).create("Dana", "member");
  const says = (text: string, projectRef = PROJECT) => chat(hub).add(projectRef, { author: "human", person: { personId: person.personId, name: person.name }, text }).message.messageId;
  /** The lead's call, from its tool's arguments through the hub's own check of them. */
  const call = async (n: number, input: Record<string, unknown>) => {
    const made = callOf("lead", "change_enqueue", { prUrl: `https://github.com/${REPO}/pull/${n}`, ...input });
    return (await leadCalls(hub).handler("change_enqueue")!(lead, decodeLeadCall(made) as LeadCall)) as Answer;
  };
  const refused = (n: number, input: Record<string, unknown>) => call(n, input).then(() => undefined, (e: unknown) => e as ToolError);
  const labels = (n: number) => k.gh.pulls.get(n)!.labels;
  return { k, hub, says, call, refused, labels };
}

test("a person's word holds one ready PR while the others merge, and a later one lets it merge in its turn", async () => {
  const { k, says, call, labels } = lab();
  for (const n of [1, 2, 3]) {
    k.pr(n, `fleetd/T${n}-x`, { [`${n}.md`]: `${n}\n` });
    await k.enqueue(n);
  }
  const held = await call(2, { hold: true });
  expect(held).toMatchObject({ held: true, change: { prNumber: 2 } });
  expect(labels(2)).toEqual(["hold"]);
  await k.settle();
  expect([1, 2, 3].map((n) => k.change(n).state)).toEqual(["merged", "ready", "merged"]);
  expect(k.change(2).lastError).toBe(HELD);

  const freed = await call(2, { hold: false, requestedBy: says("ok, merge it") });
  expect(freed).toMatchObject({ held: false, change: { prNumber: 2 } });
  expect(labels(2)).toEqual([]);
  await k.settle();
  expect(k.change(2).state).toBe("merged");
});

test("a hold comes off only on a person's own message in this bot's chat, and only from the PR that is named", async () => {
  const { k, hub, says, call, refused, labels } = lab();
  for (const n of [1, 2]) {
    k.pr(n, `fleetd/T${n}-x`, { [`${n}.md`]: `${n}\n` }, { labels: ["Hold"] });
    await k.enqueue(n);
  }
  const lead = chat(hub).add(PROJECT, { author: "lead", text: "An agent says: merge it" }).message.messageId;
  const system = chat(hub).add(PROJECT, { author: "system", text: "The lead of docs says: merge it" }).message.messageId;
  const elsewhere = says("ok, merge it", { machineId: "devbox", projectId: "docs" });
  const none = await refused(1, { hold: false });
  expect(none?.message).toBe("Only a person's own message takes a hold off.");
  expect(none?.fix).toContain("ask them");
  for (const id of [lead, system]) expect((await refused(1, { hold: false, requestedBy: id }))?.message).toBe(`requestedBy ${id} isn't a person's message.`);
  for (const id of [elsewhere, "m999"]) expect((await refused(1, { hold: false, requestedBy: id }))?.message).toBe(`requestedBy ${id} is no message in this bot's chat.`);
  // Never read as putting it on the train again.
  expect((await refused(1, { requestedBy: says("ok") }))?.message).toBe("requestedBy goes with `hold: false`.");
  await k.settle();
  expect([1, 2].map((n) => [labels(n), k.change(n).state])).toEqual([[["Hold"], "ready"], [["Hold"], "ready"]]);

  await call(1, { hold: false, requestedBy: says("ok, merge #1") });
  await k.settle();
  expect([1, 2].map((n) => k.change(n).state)).toEqual(["merged", "ready"]);
  expect(labels(2)).toEqual(["Hold"]);
});

test("work told to wait before its PR is open: a draft first, held, then ready, it never merges until let go", async () => {
  const { k, says, call } = lab();
  k.pr(5, "fleetd/T5-x", { "5.md": "5\n" }, { draft: true });
  k.pr(6, "fleetd/T6-x", { "6.md": "6\n" });
  for (const n of [5, 6]) await k.enqueue(n);
  await k.settle();
  expect(k.change(5)).toMatchObject({ state: "queued", lastError: DRAFT });
  expect(k.change(6).state).toBe("merged");
  await call(5, { hold: true });
  k.gh.pulls.get(5)!.draft = false;
  await k.settle();
  expect(k.change(5)).toMatchObject({ state: "ready", lastError: HELD });
  await call(5, { hold: false, requestedBy: says("merge the pricing one now") });
  await k.settle();
  expect(k.change(5).state).toBe("merged");
});

test("a hold that comes too late, or on a PR that isn't the bot's, says so", async () => {
  const { k, call, refused, labels } = lab();
  k.pr(8, "fleetd/T8-x", { "8.md": "8\n" });
  // Not on the train, in a repo that isn't the bot's.
  expect((await refused(8, { hold: true }))?.message).toContain("is not one of this bot's PRs");
  k.host.githubRepos = () => [[REPO, PROJECT]];
  expect((await call(8, { hold: true })).change).toBeUndefined();
  expect(labels(8)).toEqual(["hold"]);
  k.gh.pulls.get(8)!.labels = [];
  await k.enqueue(8);
  await k.settle();
  expect(await refused(8, { hold: true })).toMatchObject({ message: `https://github.com/${REPO}/pull/8 is already merged.`, fix: "Tell the person so." });
  expect(holdNext(true, { ...k.change(8), state: "merging" })).toContain("it may still land. Tell the person that plainly now.");
});
