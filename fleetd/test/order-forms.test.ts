// A form for one order's variables, and the order ending under it: a person typed a password for eight minutes into one
// whose order the lead had closed meanwhile, and it wasn't saved. Closing waits for the form, an order that ends anyway
// takes its form with it, and the chat no longer waits on the person for one nobody can fill.
import { expect, test } from "bun:test";
import { approvals } from "../src/hub/approvals/index.ts";
import { showRequest } from "../src/hub/chat/flow.ts";
import { chat } from "../src/hub/chat/index.ts";
import { leadBy } from "../src/hub/lead_calls/index.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { labelBrief } from "../src/hub/train/label.ts";
import type { Workstream } from "../src/shared/contracts.ts";
import { AT, kit, project, workstream } from "./work-kit.ts";

const bot = { machineId: "lab-a", projectId: "bakery" };

function setup() {
  const { hub } = kit();
  project(hub, bot);
  const w = workstream(hub, bot, "Reorder from the supplier");
  const a = approvals(hub);
  const form = (sink: string, workstreamId: string | null = w.workstreamId) =>
    a.create({
      projectRef: bot,
      ...(workstreamId !== null ? { workstreamId } : {}),
      kind: "secret",
      text: "The supplier's password",
      secret: { key: "supplier.password", sink },
      at: AT,
      atMs: Date.parse(AT),
    });
  const put = (extra: Partial<Workstream>) =>
    hub.db.conn.query("UPDATE workstreams SET data = ?, state = ? WHERE n = ?").run(JSON.stringify({ ...w, ...extra }), extra.state ?? w.state, Number(w.workstreamId.slice(1)));
  /** Whether the chat waits on the person, once its follower has read the requests. */
  const waits = async () => {
    for (const r of a.list({ projectRef: bot, limit: 100 })) await showRequest(hub, r.requestId);
    return chat(hub).state(bot, false).needsYou;
  };
  return { hub, a, id: w.workstreamId, form, put, waits };
}

test("the lead can't close an order while a form for its variables waits on the person", async () => {
  const { hub, a, id, form, waits } = setup();
  const r = form(`order:lab-a:${id}`);
  expect(await waits()).toBe(true);
  const close = () => workstreams(hub).close(bot, id, "delivered", leadBy(bot));
  await expect(close()).rejects.toThrow(`${id} still has a secret form open in front of the person: ${r.requestId} (supplier.password).`);
  expect([a.get(r.requestId)?.state, hub.db.conn.query("SELECT state FROM workstreams").get()]).toEqual(["open", { state: "open" }]);
  // Taken back, nothing waits, and it closes.
  await a.withdraw(bot, leadBy(bot), r.requestId);
  expect((await close()).state).toBe("done");
  expect(await waits()).toBe(false);
});

test("a form for the bot itself stays open past its order: it can still be saved", async () => {
  const { hub, a, id, form } = setup();
  const r = form("env:lab-a:/srv/bakery/.env", null);
  expect((await workstreams(hub).close(bot, id, "delivered", leadBy(bot))).state).toBe("done");
  expect(a.get(r.requestId)?.state).toBe("open");
});

test("a pull request's own order takes its form with it as it ends", async () => {
  const { hub, a, id, form, put, waits } = setup();
  put({ brief: labelBrief({ title: "Bump", body: "" }, "https://github.com/acme/shop/pull/7") });
  const r = form(`order:lab-a:${id}`);
  await workstreams(hub).close(bot, id, "merged", "train");
  expect([a.get(r.requestId)?.state, await waits()]).toEqual(["withdrawn", false]);
});

test("a hub that starts withdraws the forms of orders that ended before, and no others", async () => {
  const { hub, a, id, form, put, waits } = setup();
  const dead = form(`order:lab-a:${id}`);
  const live = workstream(hub, bot, "Still going").workstreamId;
  const kept = form(`order:lab-a:${live}`);
  put({ state: "done" });
  await a.closeDeadForms((order) => order === live);
  expect([a.get(dead.requestId)?.state, a.get(kept.requestId)?.state, await waits()]).toEqual(["withdrawn", "open", true]);
});
