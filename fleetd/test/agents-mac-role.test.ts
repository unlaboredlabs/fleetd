// Which machine is the workspace's agents' Mac (src/hub/link/server.ts `welcome`, machine_roles): a node's `agents_mac`
// says it can be; a join code made for that, or an owner's or admin's machine_roles_set, says it is. Real link sockets
// on a workspace of the test's own, with stand-in nodes.
import { expect, test } from "bun:test";
import { workerJoin } from "../src/cli/pair.ts";
import { executors } from "../src/hub/executor/index.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { leadCalls, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { macMachine } from "../src/hub/machine_roles/mac.ts";
import { registerLeadCalls } from "../src/hub/mac_tool/index.ts";
import { guides } from "../src/hub/setup/index.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import type { Caller } from "../src/hub/api/registry.ts";
import { FakeNode, type Frame } from "../fakes/node.ts";
import { hubHome, waitFor } from "./helpers.ts";
import { key, kit } from "./work-kit.ts";

const MAC = ["agents_mac", "mac_tool"];
const asks = (node: FakeNode, what: (f: Frame) => boolean) => node.frames.some(what);
const subscribe = (f: Frame) => f.t === "session_call" && (f.call as { op: string }).op === "subscribe";
const ended = (f: Frame) => f.t === "node_action" && f.action === "mac_ended";

test("a node that offers to be the agents' Mac is it by a code made for that or an admin's word, never by its hello, and the one in use stays it", async () => {
  const k = kit();
  const { hub } = k;
  registerLeadCalls(hub);
  const local = serve(hub, k.tools, 0);
  const url = `ws://127.0.0.1:${local.port}/node/link`;
  const nodes: FakeNode[] = [];
  /** Joins with a fresh code, `mac`: one made for the agents' Mac; `key`: the computer joins again. */
  const join = async (machineId: string, mac: boolean, capabilities = MAC, again?: FakeNode) => {
    const { token } = hub.auth.nodes.createEnrollToken(machineId, "test", mac);
    const node = new FakeNode(url, { machineId, enrollToken: token, capabilities, ...(again ? { key: again.key } : {}) });
    nodes.push(node);
    await node.tag("welcome");
    return node;
  };
  const is = (m: string) => store(hub).machineGet(m)?.agentsMac === true;
  const admin = key("admin", { human: true });
  const set = (m: string, as: Caller = admin) => k.call(as, "machine_roles_set", { machineId: m, macTool: true });
  const refusal = async (m: string, as: Caller = admin) => {
    const out = await set(m, as);
    return "error" in out && out.error.kind === "tool" ? [out.error.error.code, out.error.error.message] : out;
  };
  try {
    // A task ended lately: the agents' Mac is told as it links, so its folder there goes.
    const at = new Date(k.clock.now() - 60_000).toISOString();
    TaskRecords.create(hub.db.conn, {
      taskId: "", projectRef: { machineId: "devbox", projectId: "p1" }, workstreamId: "W1", kind: "write", state: "done",
      title: "t", prompt: "", attempt: 1, createdAt: at, endedAt: at, threadRef: { machineId: "devbox", threadId: "th" },
    } as never);

    // A code made for the agents' Mac, and no other machine is it: it is, at once.
    const first = await join("mac", true);
    expect(is("mac")).toBe(true);
    expect(macMachine(hub)).toBe("mac");
    await waitFor(() => asks(first, ended), 3000, "the agents' Mac told which tasks ended", 5);

    // Its hello alone, with an ordinary code: the machine offers, and isn't. Its link is live with no session stream
    // asked of it, and it isn't told which tasks ended.
    const offers = await join("claims", false);
    await executors(hub).awaitLive("claims");
    expect([is("claims"), asks(offers, subscribe), asks(offers, ended)]).toEqual([false, false, false]);
    // A code made for the Mac whose node doesn't offer, and one that does while another machine is the agents' Mac.
    await join("plain", true, []);
    await join("second", true);
    expect([is("plain"), is("second"), macMachine(hub)]).toEqual([false, false, "mac"]);

    // An owner's or admin's word, for Admin on every machine, while no other machine is the agents' Mac.
    const offer = `claims offers to be the agents' Mac and isn't yet: an owner or admin makes it that with machine_roles_set {"machineId": "claims", "macTool": true}.`;
    expect((await k.ok(admin, "machine_roles", {})).next).toBe(offer);
    expect(await refusal("claims", key("admin", { human: true, machines: ["claims"] }))).toEqual(["forbidden", "Making claims the agents' Mac is for the workspace's owners and admins."]);
    expect(await refusal("claims")).toEqual(["invalid", "This workspace has an agents' Mac already, so claims doesn't become one."]);
    expect(await refusal("plain")).toEqual(["invalid", "plain isn't the agents' Mac, so it has no Mac tool to turn on or off."]);
    expect(is("claims")).toBe(false);
    // One that offers is a tool either way: it takes no agents role.
    const runs = await k.call(admin, "machine_roles_set", { machineId: "claims", roles: ["agents"] });
    expect("error" in runs && runs.error.kind === "tool" && runs.error.error.message).toBe("claims is set up as a Mac for agents' commands, so it never runs agents or leads itself.");

    first.close();
    await first.closed;
    store(hub).machineRemove("mac");
    // No agents' Mac now: a bot's mac call says the one step that makes the offering machine it.
    const lead: LeadCaller = { projectRef: { machineId: "devbox", projectId: "p1" }, by: "lead:devbox/p1", agent: { kind: "lead" }, via: "devbox" };
    const where = await Promise.resolve().then(() => leadCalls(hub).handler("mac_where")!(lead, { op: "mac_where" } as never)).catch((e: unknown) => e as { code: string; fix: string });
    expect(where).toMatchObject({ code: "machine_offline", fix: `do without the Mac and say so in your result. ${offer}` });
    expect((await k.ok(admin, "machine_roles_set", { machineId: "claims", macTool: true })).next).toBe("claims is the agents' Mac now: agents' mac commands run there.");
    expect([is("claims"), macMachine(hub)]).toEqual([true, "claims"]);

    // The one in use stays it: its node links again with its key, and joins again with an ordinary code.
    const relinked = new FakeNode(url, { machineId: "claims", key: offers.key, capabilities: MAC });
    nodes.push(relinked);
    await relinked.tag("welcome");
    expect(is("claims")).toBe(true);
    await join("claims", false, MAC, offers);
    expect([is("claims"), is("second"), macMachine(hub)]).toEqual([true, false, "claims"]);
  } finally {
    for (const node of nodes) node.close();
    hub.shutdown.abort();
    await stop(local);
    hub.db.close();
  }
});

test("a join line for the agents' Mac carries a code made for it; any other line's code is an ordinary one", () => {
  const home = hubHome();
  try {
    HubDb.open(home.dir).close();
    const [mac, worker] = [workerJoin(home.dir, "mac", false, true), workerJoin(home.dir, "builder", false, false)];
    const db = HubDb.open(home.dir);
    try {
      expect(db.conn.query("SELECT machine_id, mac FROM enroll_tokens ORDER BY machine_id").all()).toEqual([
        { machine_id: "builder", mac: 0 },
        { machine_id: "mac", mac: 1 },
      ]);
    } finally {
      db.close();
    }
    expect([mac.line, worker.line].map((line) => / --mac( |$)/.test(line))).toEqual([true, false]);
    // The setup guide names that command for the workspace's machine.
    expect(JSON.stringify(guides("http://devbox:4790", "0.0.0"))).toContain("fleetd pair --worker mac --mac prints this line with its code.");
  } finally {
    home.done();
  }
});
