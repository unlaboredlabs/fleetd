// The factory bridge: asks and their retries, the follow that wakes the asking lead, and project_asks.
import { expect, test } from "bun:test";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { answer, found } from "../src/hub/project_lead/bridge.ts";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { kit, project } from "./work-kit.ts";

const ref = (projectId: string): ProjectRef => ({ machineId: "devbox", projectId });

function setup() {
  const k = kit();
  for (const [id, title] of [
    ["inbox", "Home"],
    ["storefront", "Storefront"],
    ["checkout", "Checkout"],
  ]) {
    project(k.hub, ref(id!), { title: title! });
  }
  k.hub.db.conn.run(`INSERT INTO project_settings (machine_id, project_id, only_me, created_ms, created_by_key, created_by_name)
                     VALUES ('devbox', 'inbox', 1, 1792000000000, 'k1', 'desk')`);
  const posts: [string, string, string][] = [];
  const leads: unknown[] = [];
  found.sendAsAgent = async (_hub, to, by, body, _request, lead) => {
    posts.push([to.projectId, by, body]);
    leads.push(lead);
    return {};
  };
  const copies: [string, string, unknown][] = [];
  found.noteSent = async (_hub, r, _by, text, _request, lead) => {
    copies.push([r.projectId, text, lead]);
  };
  const woken: [string, Trigger][] = [];
  leadWakes(k.hub).trigger = (r, t) => woken.push([r.projectId, t]);
  return { ...k, posts, leads, copies, woken };
}

const message = (text: string) => ({ op: "project_message", project: "storefront", text });

test("a lead writes to another bot's lead as its bot, and a retry is the first ask", async () => {
  const { hub, posts, leads, copies, clock } = setup();
  const inbox = ref("inbox");
  const first = (await answer(hub, inbox, message("Gift cards, please."))) as Record<string, unknown>;
  expect(first).toMatchObject({ handle: "N1", projectRef: ref("storefront"), title: "Storefront" });
  // The words as the lead wrote them, its handle beside them; the sender's chat gets its copy.
  expect(posts[0]).toEqual(["storefront", "Home", "Gift cards, please."]);
  expect(leads[0]).toEqual({ handle: "N1" });
  expect(copies[0]).toEqual(["inbox", "Gift cards, please.", { handle: "N1", to: "Storefront" }]);
  expect(((await answer(hub, inbox, message("Gift cards, please."))) as { handle: string }).handle).toBe("N1");
  expect(((await answer(hub, inbox, message("And dark mode."))) as { handle: string }).handle).toBe("N2");
  clock.ms += 11 * 60 * 1000;
  expect(((await answer(hub, inbox, message("Gift cards, please."))) as { handle: string }).handle).toBe("N3");
  // Its own project, an unknown one, and an archived asker are refused.
  await expect(answer(hub, inbox, { op: "project_message", project: "Home", text: "x" })).rejects.toThrow("That is this lead's own bot.");
  await expect(answer(hub, inbox, { op: "project_message", project: "nope", text: "x" })).rejects.toThrow("No bot nope on this workspace.");
  hub.db.conn.run("UPDATE project_settings SET archived_ms = 1 WHERE project_id = 'inbox'");
  await expect(answer(hub, inbox, message("x"))).rejects.toThrow("This bot is archived");
});

