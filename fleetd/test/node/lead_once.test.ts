// A lead call from a box that survives its link moving (src/shared/lead_once.ts): the guest (src/node/sandbox/guest.ts)
// holds a node.sock connection made while no link is up until the next one, the CLI (src/cli/agent_mcp/socket.ts) sends
// a call cut before its answer again under the same id, and the node's relay (src/node/lead/channel.ts) sends a repeat
// on only to a hub that answers it once. The node's side of each link here is the test's own Mux.
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { sendToNode } from "../../src/cli/agent_mcp/socket.ts";
import { handle } from "../../src/cli/agent_mcp/index.ts";
import { leadChannel, LeadRelay, type LeadSocketHooks } from "../../src/node/lead/index.ts";
import { Masker } from "../../src/node/mask.ts";
import { Guest } from "../../src/node/sandbox/guest.ts";
import { Mux } from "../../src/node/sandbox/mux.ts";

const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-once-"));
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const CALL_ID = "cli-7-0b5e6a2c-3f1d-4e7a-9c2b-5d8e7f6a1b2c";
const FRAME = { t: "lead_call", id: CALL_ID, cwd: "/w", threadId: "s1", call: { op: "ask_lead", question: "which DB?" } };
const ANSWER = { t: "lead_result", id: CALL_ID, result: { op: "ask_lead", asked: true } };

let n = 0;
/** A guest beside the test, listening for its node at a socket of its own. */
async function guest(holdMs?: number) {
  const dir = join(root, `g${++n}`);
  mkdirSync(dir);
  const g = new Guest({ listen: join(dir, "link.sock"), dir: join(dir, "hosts"), loopback: "127.0.0.1", ...(holdMs ? { holdMs } : {}) });
  await g.serve();
  cleanups.push(() => g.stop());
  return { linkSock: join(dir, "link.sock"), nodeSock: join(dir, "node.sock") };
}

/** One node link to the guest: the lines each node.sock channel sent, answered with `answer` when it gives one. */
async function link(linkSock: string, answer?: (frame: Record<string, unknown>) => unknown, hooks?: LeadSocketHooks) {
  const s = connect(linkSock);
  await new Promise<void>((r, j) => s.once("connect", () => r()).once("error", j));
  const lines: Record<string, unknown>[] = [];
  const answers = new Map<unknown, (m: Record<string, unknown>) => void>();
  const mux: Mux = new Mux(s, {
    control: (m) => answers.get(m.id)?.(m),
    open: (_channel, target) => {
      if (!("unix" in target)) return undefined;
      if (hooks) return leadChannel("s1", hooks, true);
      let buf = "";
      const end: Duplex = new Duplex({
        read() {},
        write(chunk: Buffer, _e, cb) {
          buf += chunk.toString();
          const nl = buf.indexOf("\n");
          if (nl >= 0) {
            const frame = JSON.parse(buf.slice(0, nl));
            lines.push(frame);
            const reply = answer?.(frame);
            if (reply) (end.push(`${JSON.stringify(reply)}\n`), end.push(null));
          }
          cb();
        },
      });
      return end;
    },
    closed: () => {},
  });
  cleanups.push(() => mux.close("the test ended"));
  const ask = (m: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve) => {
      answers.set(m.id, resolve);
      mux.control(m);
    });
  return { mux, lines, ask };
}

test("a call in flight when the guest's link is replaced is answered once, on the new link", async () => {
  const { linkSock, nodeSock } = await guest();
  const old = await link(linkSock);
  expect(await old.ask({ id: 1, op: "listen", unix: nodeSock })).toEqual({ id: 1, ok: { unix: nodeSock } });
  const answered = sendToNode(nodeSock, FRAME, 5000);
  for (let i = 0; i < 500 && old.lines.length === 0; i++) await Bun.sleep(5);
  expect(old.lines).toEqual([FRAME]);
  // A new holder dials, as one does after the old one stops: the old link and its channels go.
  const next = await link(linkSock, () => ANSWER);
  expect(await answered).toEqual(ANSWER);
  expect(next.lines).toEqual([{ ...FRAME, resent: true }]);
  expect(old.lines).toHaveLength(1);
}, 10_000);

test.each([
  ["fill_credential", { target: "#password", item: "Shop", field: "password" }],
  ["desktop", { action: "left_click", coordinate: [10, 10] }],
])("a %s cut before its answer is told as one that may have run, never to be tried again unseen", async (name, args) => {
  const { linkSock, nodeSock } = await guest();
  const ran: unknown[] = [];
  /** A holder of the box's link whose own goes before its step's answer does. */
  const holder: LeadSocketHooks = {
    relay: new LeadRelay(),
    identify: () => ({ kind: "outside" }),
    maskFor: () => new Masker([]),
    browser: (_session, frame) => (ran.push((frame.call as { op: string }).op), new Promise(() => {})),
  };
  const old = await link(linkSock, undefined, holder);
  await old.ask({ id: 1, op: "listen", unix: nodeSock });
  const deps = { pwd: "/w", cwd: "/w", tmp: root, thread: "s1", sock: nodeSock, send: (sock: string, frame: unknown) => sendToNode(sock, frame, 5000) };
  const answered = handle("worker", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, deps);
  for (let i = 0; i < 500 && ran.length === 0; i++) await Bun.sleep(5);
  await link(linkSock, undefined, holder);
  const { isError, content } = (await answered)!.result as { isError: boolean; content: { text: string }[] };
  expect(isError).toBe(true);
  expect(content[0]!.text).toContain("It may have run: look at the screen");
  expect(content[0]!.text).not.toContain("try again");
  expect(ran).toEqual([name]);
}, 10_000);
